/**
 * Attendees' answers (RFC 5546 REPLY) to our invitations, read from the
 * organizer's mailbox on OASIS Mail and applied to the invitation.
 *
 * HOW. A cursor per mailbox (calendar_reply_cursor_v2: last_uid and the
 * mailbox's uidvalidity, bravo__268); each run checks the uidvalidity (GET
 * status), lists the messages above the cursor (uid ascending, mailbox ALL =
 * everything but spam and trash), skips our own sent mail and anything too
 * large to be a reply, reads the rest (at most REPLY_MAX_BYTES each) and looks
 * for a text/calendar or .ics part whose METHOD is REPLY. The cursor moves past
 * every message looked at, and stops BEFORE one that could not be read, so it
 * is retried next run. The first run starts from the mailbox's newest uid:
 * history is not replayed. If the uids are ever renumbered (uidvalidity
 * changes), the cursor starts again by time, not by the old uid (syncCursor).
 *
 * WHAT IS TRUSTED. A reply changes an answer only when:
 *   - its UID is one of our invitations and the replying ATTENDEE is on it;
 *   - the message's From address is that attendee;
 *   - Cloudflare's own Authentication-Results on the stored message (the
 *     topmost, authserv-id mx.cloudflare.net, which OASIS Mail guarantees is
 *     its own) does not say dmarc=fail and says dkim=pass or spf=pass;
 *   - its SEQUENCE is the invitation's current one and it is newer (DTSTAMP)
 *     than the answer on file (lib/calendar/itip.ts decideReply).
 * Every message considered gets one row in calendar_invitation_replies with its
 * outcome, so nothing is applied twice.
 *
 * READ-ONLY on the mailbox: no label, no seen flag, no move. Nothing else in
 * the mailbox is touched or stored.
 */

import "server-only";
import { getTursoClient } from "@/lib/turso";
import {
  oasisMailListMessages,
  oasisMailRaw,
  oasisMailStatus,
  type OasisMailClient,
} from "@/lib/email/oasis-mail";
import { loadInvitationByUid, saveInvitation } from "./invitations";
import { decideReply, parseItipReplies } from "./itip";

export const REPLY_IDENTITY = "conaugh@oasisai.work";
export const REPLY_MAX_BYTES = 512 * 1024;
const PAGE = 50;

export type ParsedMail = { from: string | null; calendars: string[]; authOk: boolean };

/** a.example.com is aligned with example.com (relaxed alignment, RFC 7489 §3.1). */
function aligned(domain: string | undefined, fromDomain: string): boolean {
  const d = (domain ?? "").toLowerCase();
  return Boolean(d) && (d === fromDomain || fromDomain.endsWith(`.${d}`) || d.endsWith(`.${fromDomain}`));
}

/**
 * The topmost Authentication-Results by mx.cloudflare.net says the From domain
 * is genuine: dmarc=pass, or a DKIM or SPF pass for a domain aligned with the
 * From domain. A pass for some unrelated domain does not count. Pure.
 */
export function cloudflareAuthOk(headerBlock: string, fromAddress: string | null): boolean {
  const fromDomain = (fromAddress ?? "").split("@")[1]?.toLowerCase();
  if (!fromDomain) return false;
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const first = unfolded.split(/\r?\n/).find((line) => /^authentication-results:/i.test(line));
  if (!first) return false;
  const value = first.slice(first.indexOf(":") + 1).trim().toLowerCase();
  if (!value.startsWith("mx.cloudflare.net")) return false;
  if (/\bdmarc=fail\b/.test(value)) return false;
  if (/\bdmarc=pass\b/.test(value)) return true;
  const dkim = /\bdkim=pass\b[^;]*?\bheader\.d=([^\s;]+)/.exec(value)?.[1];
  const spf = /\bspf=pass\b[^;]*?\bsmtp\.mailfrom=(?:[^\s;@]*@)?([^\s;]+)/.exec(value)?.[1];
  return aligned(dkim, fromDomain) || aligned(spf, fromDomain);
}

/** Sender, calendar parts and the authentication verdict of one raw message. */
export async function parseMailForReplies(bytes: Uint8Array): Promise<ParsedMail> {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd >= 0 ? text.slice(0, headerEnd) : text;
  // Cheap gate before a full parse: an iMIP reply names text/calendar or an .ics part.
  if (!/text\/calendar|application\/ics|\.ics/i.test(text)) return { from: null, calendars: [], authOk: false };
  const { simpleParser } = await import("mailparser");
  const parsed = await simpleParser(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const from = parsed.from?.value?.[0]?.address?.trim().toLowerCase() ?? null;
  const calendars = (parsed.attachments ?? [])
    .filter((a) => /^(text\/calendar|application\/ics)$/i.test(a.contentType ?? "") || /\.ics$/i.test(a.filename ?? ""))
    .map((a) => Buffer.from(a.content).toString("utf8"));
  return { from, calendars, authOk: cloudflareAuthOk(headerBlock, from) };
}

export type ReplyPollResult = {
  ok: boolean;
  error?: string;
  scanned: number;
  replies: number;
  applied: number;
  cursor: number | null;
  /** Stopped at the caller's deadline with messages still to read; the next run goes on from the cursor. */
  partial?: boolean;
  /** The mailbox's uids were renumbered (uidvalidity changed) and the cursor started again at startUid. */
  reset?: { from: number; to: number; startUid: number };
};

/** No OASIS Mail call starts with less than this left before the caller's deadline. */
export const REPLY_MIN_CALL_MS = 1_000;
/**
 * After a renumbering the cursor starts again below the first message received
 * this long before it last moved. Reading a message twice is harmless (an
 * applied answer reads back as stale_dtstamp); missing a Decline is not.
 */
export const REPLY_REWIND_MS = 60 * 60_000;
const STATUS_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 15_000;
const RAW_TIMEOUT_MS = 15_000;

/**
 * The cursor (calendar_reply_cursor_v2, bravo__268): the last uid looked at AND
 * the uidvalidity it belongs to, since a uid means nothing across a renumbering.
 * uidValidity null = not known yet (a cursor carried over from bravo__267, or a
 * mailbox that did not say).
 */
type Cursor = { lastUid: number; uidValidity: number | null; updatedAt: string };

function knownUidValidity(value: unknown): number | null {
  const n = value == null ? Number.NaN : Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function readCursor(identity: string): Promise<Cursor | null> {
  const result = await getTursoClient().execute({
    sql: "SELECT last_uid, uid_validity, updated_at FROM calendar_reply_cursor_v2 WHERE identity = ?",
    args: [identity],
  });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? { lastUid: Number(row.last_uid), uidValidity: knownUidValidity(row.uid_validity), updatedAt: String(row.updated_at ?? "") } : null;
}

/** Creates the cursor unless one exists; returns what is stored. */
async function createCursor(identity: string, uid: number, uidValidity: number | null, now: Date): Promise<Cursor> {
  await getTursoClient().execute({
    sql: `INSERT INTO calendar_reply_cursor_v2 (identity, uid_validity, last_uid, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(identity) DO NOTHING`,
    args: [identity, uidValidity, uid, now.toISOString()],
  });
  return (await readCursor(identity)) ?? { lastUid: uid, uidValidity, updatedAt: now.toISOString() };
}

/** Forward only, and only within the numbering the run started with. */
async function advanceCursor(identity: string, uid: number, uidValidity: number | null, now: Date): Promise<void> {
  await getTursoClient().execute({
    sql: `UPDATE calendar_reply_cursor_v2 SET last_uid = ?, updated_at = ?
           WHERE identity = ? AND last_uid < ? AND uid_validity IS ?`,
    args: [uid, now.toISOString(), identity, uid, uidValidity],
  });
}

/** Starts the cursor at the mailbox's newest message if it has none yet (so a test reply arriving next is read). */
export async function ensureReplyCursor(client: OasisMailClient, identity = REPLY_IDENTITY, now = new Date()): Promise<number | null> {
  const existing = await readCursor(identity);
  if (existing) return existing.lastUid;
  const status = await oasisMailStatus(client, identity);
  if (!status.ok) return null;
  return (await createCursor(identity, status.uidMax, knownUidValidity(status.uidValidity), now)).lastUid;
}

type CursorSync =
  | { ok: true; cursor: Cursor; uidMax: number; reset?: ReplyPollResult["reset"] }
  | { ok: false; error: string };

/**
 * The cursor this run reads from, checked against the mailbox's uidvalidity
 * (GET status). None yet: the newest message, so history is not replayed.
 * Same numbering, or not known: unchanged (a carried-over cursor adopts the
 * mailbox's value). Renumbered: the old uid points nowhere, so the cursor
 * starts again just below the first message received since REPLY_REWIND_MS
 * before it last moved (since_ms), an answer that arrived meanwhile is still
 * read, and the change is logged once (the stored value then matches).
 */
async function syncCursor(client: OasisMailClient, identity: string, now: Date, timeoutMs: (dflt: number) => number): Promise<CursorSync> {
  const status = await oasisMailStatus(client, identity, { timeoutMs: timeoutMs(STATUS_TIMEOUT_MS) });
  if (!status.ok) return { ok: false, error: `status_${status.reason}` };
  const current = knownUidValidity(status.uidValidity);
  const stored = await readCursor(identity);
  if (!stored) return { ok: true, cursor: await createCursor(identity, status.uidMax, current, now), uidMax: status.uidMax };
  if (current === null || stored.uidValidity === current) return { ok: true, cursor: stored, uidMax: status.uidMax };
  if (stored.uidValidity === null) {
    await getTursoClient().execute({
      sql: "UPDATE calendar_reply_cursor_v2 SET uid_validity = ? WHERE identity = ? AND uid_validity IS NULL",
      args: [current, identity],
    });
    const adopted = await readCursor(identity);
    if (!adopted || adopted.uidValidity !== current) return { ok: false, error: "reply_cursor_changed" };
    return { ok: true, cursor: adopted, uidMax: status.uidMax };
  }
  const movedAt = Date.parse(stored.updatedAt);
  const sinceMs = Math.max(0, (Number.isFinite(movedAt) ? Math.min(movedAt, now.getTime()) : now.getTime()) - REPLY_REWIND_MS);
  const first = await oasisMailListMessages(client, identity, { mailbox: "ALL", sinceMs, limit: 1, uidsOnly: true }, { timeoutMs: timeoutMs(LIST_TIMEOUT_MS) });
  if (!first.ok) return { ok: false, error: `rewind_list_${first.reason}` };
  const startUid = first.messages.length ? Math.max(0, Math.min(...first.messages.map((m) => m.uid)) - 1) : status.uidMax;
  const restarted = await getTursoClient().execute({
    sql: `UPDATE calendar_reply_cursor_v2 SET last_uid = ?, uid_validity = ?, updated_at = ?
           WHERE identity = ? AND uid_validity = ? AND last_uid = ?`,
    args: [startUid, current, now.toISOString(), identity, stored.uidValidity, stored.lastUid],
  });
  if (restarted.rowsAffected !== 1) return { ok: false, error: "reply_cursor_changed" };
  const reset = { from: stored.uidValidity, to: current, startUid };
  console.warn("[calendar.replies] mailbox uids renumbered (uidvalidity changed): reply cursor restarted by time", { ...reset, previousUid: stored.lastUid, sinceMs });
  return { ok: true, cursor: { lastUid: startUid, uidValidity: current, updatedAt: now.toISOString() }, uidMax: status.uidMax, reset };
}

async function record(identity: string, uidValidity: number | null, uid: number, index: number, fields: { invitationId?: string | null; attendee?: string | null; partstat?: string | null; sequence?: number | null; outcome: string }, now: Date): Promise<boolean> {
  const result = await getTursoClient().execute({
    sql: `INSERT INTO calendar_invitation_replies (id, identity, message_uid, invitation_id, attendee_email, partstat, reply_sequence, outcome, received_at)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    // The uidvalidity is part of the key: after a renumbering a new message may reuse an old uid.
    args: [`${identity}:v${uidValidity ?? 0}:${uid}:${index}`, identity, uid, fields.invitationId ?? null, fields.attendee ?? null, fields.partstat ?? null, fields.sequence ?? null, fields.outcome, now.toISOString()],
  });
  return result.rowsAffected === 1;
}

/**
 * One pass over the new messages. Never throws: { ok:false, error } on a
 * failure, cursor kept. With `deadline` (epoch ms), every OASIS Mail call is
 * cut off at it and none starts with less than REPLY_MIN_CALL_MS left; a run
 * that stops there keeps what it read (partial) and fails only if it read
 * nothing at all (no_time_left), so a starved reader shows up as a failure.
 */
export async function pollInvitationReplies(deps: {
  client: OasisMailClient;
  identity?: string;
  now?: () => Date;
  maxMessages?: number;
  parse?: (bytes: Uint8Array) => Promise<ParsedMail>;
  deadline?: number;
}): Promise<ReplyPollResult> {
  const identity = (deps.identity ?? REPLY_IDENTITY).toLowerCase();
  const nowOf = deps.now ?? (() => new Date());
  const parse = deps.parse ?? parseMailForReplies;
  const result: ReplyPollResult = { ok: true, scanned: 0, replies: 0, applied: 0, cursor: null };
  const deadline = typeof deps.deadline === "number" && Number.isFinite(deps.deadline) ? deps.deadline : null;
  const left = () => (deadline === null ? Number.POSITIVE_INFINITY : deadline - nowOf().getTime());
  const timeoutMs = (dflt: number) => Math.max(1, Math.min(dflt, left()));
  const outOfTime = (): ReplyPollResult =>
    result.scanned > 0 ? { ...result, partial: true } : { ...result, ok: false, partial: true, error: "no_time_left" };
  try {
    if (left() < REPLY_MIN_CALL_MS) return outOfTime();
    const sync = await syncCursor(deps.client, identity, nowOf(), timeoutMs);
    if (!sync.ok) return { ...result, ok: false, error: sync.error };
    if (sync.reset) result.reset = sync.reset;
    const uidValidity = sync.cursor.uidValidity;
    let cursor = sync.cursor.lastUid;
    result.cursor = cursor;
    // Nothing above the cursor in the mailbox: no list call needed.
    if (sync.uidMax <= cursor) return result;
    const max = Math.max(1, Math.min(500, deps.maxMessages ?? 100));
    while (result.scanned < max) {
      if (left() < REPLY_MIN_CALL_MS) return outOfTime();
      const page = await oasisMailListMessages(deps.client, identity, { mailbox: "ALL", uidMin: cursor + 1, limit: Math.min(PAGE, max - result.scanned) }, { timeoutMs: timeoutMs(LIST_TIMEOUT_MS) });
      if (!page.ok) return { ...result, ok: false, error: `list_${page.reason}` };
      const items = page.messages.filter((m) => m.uid > cursor).sort((a, b) => a.uid - b.uid);
      if (!items.length) break;
      for (const item of items) {
        const own = item.labels.some((l) => l.toUpperCase() === "SENT") || item.from.toLowerCase().includes(`<${identity}>`) || item.from.trim().toLowerCase() === identity;
        const wanted = !own && item.size > 0 && item.size <= REPLY_MAX_BYTES;
        if (wanted && left() < REPLY_MIN_CALL_MS) return outOfTime();
        result.scanned++;
        // A message read again (after a failed run) is harmless: an applied answer reads back as stale_dtstamp.
        if (wanted) {
          const raw = await oasisMailRaw(deps.client, identity, item.uid, { maxBytes: REPLY_MAX_BYTES, timeoutMs: timeoutMs(RAW_TIMEOUT_MS) });
          // Unreadable now: stop here so this message is read next run.
          if (!raw.ok) return { ...result, ok: false, error: `raw_${raw.reason}` };
          const mail = await parse(raw.bytes);
          const replies = mail.calendars.flatMap((ics) => parseItipReplies(ics));
          let index = 0;
          for (const reply of replies) {
            result.replies++;
            const now = nowOf();
            const inv = await loadInvitationByUid(reply.uid);
            const base = { invitationId: inv?.id ?? null, attendee: reply.attendee, partstat: reply.partstat, sequence: reply.sequence };
            if (!inv) await record(identity, uidValidity, item.uid, index++, { ...base, outcome: "unknown_uid" }, now);
            else if (!mail.authOk) await record(identity, uidValidity, item.uid, index++, { ...base, outcome: "unauthenticated" }, now);
            else if (mail.from !== reply.attendee) await record(identity, uidValidity, item.uid, index++, { ...base, outcome: "sender_not_attendee" }, now);
            else {
              const decision = decideReply(inv, reply);
              if (!decision.apply) await record(identity, uidValidity, item.uid, index++, { ...base, outcome: decision.outcome }, now);
              else if (await saveInvitation(inv, { ...inv, attendees: decision.attendees }, now)) {
                await record(identity, uidValidity, item.uid, index++, { ...base, outcome: "applied" }, now);
                result.applied++;
              } else {
                // Changed under us (a reschedule or another reply): next run re-reads this message.
                return { ...result, ok: false, error: "invitation_changed_retry" };
              }
            }
          }
        }
        cursor = item.uid;
        await advanceCursor(identity, cursor, uidValidity, nowOf());
        result.cursor = cursor;
        if (result.scanned >= max) break;
      }
      if (!page.nextPageToken && items.length < PAGE) break;
    }
    return result;
  } catch (error) {
    return { ...result, ok: false, error: error instanceof Error ? error.message.slice(0, 200) : "reply_poll_failed" };
  }
}
