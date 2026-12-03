/**
 * Attendees' answers (RFC 5546 REPLY) to our invitations, read from the
 * organizer's mailbox on OASIS Mail and applied to the invitation.
 *
 * HOW. A cursor per mailbox (calendar_reply_cursor.last_uid); each run lists the
 * messages above it (uid ascending, mailbox ALL = everything but spam and
 * trash), skips our own sent mail and anything too large to be a reply, reads
 * the rest (at most REPLY_MAX_BYTES each) and looks for a text/calendar or .ics
 * part whose METHOD is REPLY. The cursor moves past every message looked at,
 * and stops BEFORE one that could not be read, so it is retried next run.
 * The first run starts from the mailbox's newest uid: history is not replayed.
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
};

async function readCursor(identity: string): Promise<number | null> {
  const result = await getTursoClient().execute({ sql: "SELECT last_uid FROM calendar_reply_cursor WHERE identity = ?", args: [identity] });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? Number(row.last_uid) : null;
}

async function writeCursor(identity: string, uid: number, now: Date): Promise<void> {
  await getTursoClient().execute({
    sql: `INSERT INTO calendar_reply_cursor (identity, last_uid, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(identity) DO UPDATE SET last_uid = excluded.last_uid, updated_at = excluded.updated_at
          WHERE calendar_reply_cursor.last_uid < excluded.last_uid`,
    args: [identity, uid, now.toISOString()],
  });
}

/** Starts the cursor at the mailbox's newest message if it has none yet (so a test reply arriving next is read). */
export async function ensureReplyCursor(client: OasisMailClient, identity = REPLY_IDENTITY, now = new Date()): Promise<number | null> {
  const existing = await readCursor(identity);
  if (existing !== null) return existing;
  const status = await oasisMailStatus(client, identity);
  if (!status.ok) return null;
  await writeCursor(identity, status.uidMax, now);
  return status.uidMax;
}

async function record(identity: string, uid: number, index: number, fields: { invitationId?: string | null; attendee?: string | null; partstat?: string | null; sequence?: number | null; outcome: string }, now: Date): Promise<boolean> {
  const result = await getTursoClient().execute({
    sql: `INSERT INTO calendar_invitation_replies (id, identity, message_uid, invitation_id, attendee_email, partstat, reply_sequence, outcome, received_at)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    args: [`${identity}:${uid}:${index}`, identity, uid, fields.invitationId ?? null, fields.attendee ?? null, fields.partstat ?? null, fields.sequence ?? null, fields.outcome, now.toISOString()],
  });
  return result.rowsAffected === 1;
}

/** One pass over the new messages. Never throws: { ok:false, error } on a failure, cursor kept. */
export async function pollInvitationReplies(deps: {
  client: OasisMailClient;
  identity?: string;
  now?: () => Date;
  maxMessages?: number;
  parse?: (bytes: Uint8Array) => Promise<ParsedMail>;
}): Promise<ReplyPollResult> {
  const identity = (deps.identity ?? REPLY_IDENTITY).toLowerCase();
  const nowOf = deps.now ?? (() => new Date());
  const parse = deps.parse ?? parseMailForReplies;
  const result: ReplyPollResult = { ok: true, scanned: 0, replies: 0, applied: 0, cursor: null };
  try {
    let cursor = await ensureReplyCursor(deps.client, identity, nowOf());
    if (cursor === null) return { ...result, ok: false, error: "reply_cursor_unavailable" };
    result.cursor = cursor;
    const max = Math.max(1, Math.min(500, deps.maxMessages ?? 100));
    while (result.scanned < max) {
      const page = await oasisMailListMessages(deps.client, identity, { mailbox: "ALL", uidMin: cursor + 1, limit: Math.min(PAGE, max - result.scanned) });
      if (!page.ok) return { ...result, ok: false, error: `list_${page.reason}` };
      const items = page.messages.filter((m) => m.uid > cursor!).sort((a, b) => a.uid - b.uid);
      if (!items.length) break;
      for (const item of items) {
        result.scanned++;
        const own = item.labels.some((l) => l.toUpperCase() === "SENT") || item.from.toLowerCase().includes(`<${identity}>`) || item.from.trim().toLowerCase() === identity;
        // A message read again (after a failed run) is harmless: an applied answer reads back as stale_dtstamp.
        if (!own && item.size > 0 && item.size <= REPLY_MAX_BYTES) {
          const raw = await oasisMailRaw(deps.client, identity, item.uid, { maxBytes: REPLY_MAX_BYTES });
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
            if (!inv) await record(identity, item.uid, index++, { ...base, outcome: "unknown_uid" }, now);
            else if (!mail.authOk) await record(identity, item.uid, index++, { ...base, outcome: "unauthenticated" }, now);
            else if (mail.from !== reply.attendee) await record(identity, item.uid, index++, { ...base, outcome: "sender_not_attendee" }, now);
            else {
              const decision = decideReply(inv, reply);
              if (!decision.apply) await record(identity, item.uid, index++, { ...base, outcome: decision.outcome }, now);
              else if (await saveInvitation(inv, { ...inv, attendees: decision.attendees }, now)) {
                await record(identity, item.uid, index++, { ...base, outcome: "applied" }, now);
                result.applied++;
              } else {
                // Changed under us (a reschedule or another reply): next run re-reads this message.
                return { ...result, ok: false, error: "invitation_changed_retry" };
              }
            }
          }
        }
        cursor = item.uid;
        await writeCursor(identity, cursor, nowOf());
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
