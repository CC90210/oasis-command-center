/**
 * Booking invitations of our own (migration bravo__266): the stored iTIP state
 * of each invitation, and its exactly-once delivery through OASIS Mail.
 *
 * DELIVERY goes only through lib/email/oasis-mail.ts (the Command Center's one
 * OASIS Mail client): POST /send-raw, one message per recipient, from the
 * organizer's own mailbox (CC's, on OASIS Mail), so the Sent copy is in his
 * mailbox. Every message carries an Idempotency-Key derived from (invitation,
 * SEQUENCE, method, recipient) - never from the bytes - and the same key is
 * the primary key of calendar_invitation_sends:
 *   sent     -> never sent again, whatever happens later;
 *   refused  -> nothing went out (OASIS Mail's own word); not retried;
 *   unknown  -> may have gone out: retried ONLY with the same key and only
 *               inside OASIS Mail's 24-hour idempotency window, so a retry can
 *               never become a second email; after it, held as unknown.
 *   sending  -> a crash between the ledger row and the answer: treated as
 *               unknown (same rule).
 */

import "server-only";
import { createHash } from "node:crypto";
import { getTursoClient } from "@/lib/turso";
import {
  isOasisMailIdentity,
  oasisMailSendRaw,
  type OasisMailClient,
  type OasisMailSendOptions,
} from "@/lib/email/oasis-mail";
import { buildInviteMessage, inviteIdempotencyKey } from "./imip";
import type { Invitation, InvitationAttendee, ItipMethod, PartStat } from "./itip";

export const OASIS_EVENT_ID_PREFIX = "oasiscal_";
/** Stored in call_appointments.google_calendar_id for a booking that is an OASIS invitation. */
export const OASIS_CALENDAR_ID = "oasis";
export const OASIS_UID_DOMAIN = "calendar.oasisai.work";
/** A same-key retry of an unknown send is safe only while OASIS Mail still remembers the key (24 h). */
const SAME_KEY_RETRY_WINDOW_MS = 23 * 60 * 60_000;

export class InvitationError extends Error {
  constructor(readonly code: string, readonly eventId?: string) {
    super(code);
    this.name = "InvitationError";
  }
}

/**
 * True for a provider event id that is an OASIS invitation. Google event ids
 * use only a-v and 0-9 (base32hex), so the underscore can never collide.
 */
export function isOasisCalendarEventId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith(OASIS_EVENT_ID_PREFIX) && /^oasiscal_[a-z0-9_]{8,80}$/.test(id);
}

export function invitationIdFor(tenantId: string, requestId: string, kind: Invitation["kind"] = "booking"): string {
  const digest = createHash("sha256").update(`${kind}|${tenantId}|${requestId}`, "utf8").digest("hex").slice(0, 40);
  return `${OASIS_EVENT_ID_PREFIX}${kind === "test" ? "test_" : ""}${digest}`;
}

export function invitationUidFor(id: string): string {
  return `${id.slice(OASIS_EVENT_ID_PREFIX.length)}@${OASIS_UID_DOMAIN}`;
}

const PARTSTATS = new Set<PartStat>(["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE"]);

function attendeesFrom(raw: unknown): InvitationAttendee[] {
  let list: unknown;
  try {
    list = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const r = a as Record<string, unknown>;
    const email = typeof r.email === "string" ? r.email.trim().toLowerCase() : "";
    if (!email) return [];
    const partstat = PARTSTATS.has(r.partstat as PartStat) ? (r.partstat as PartStat) : "NEEDS-ACTION";
    return [{
      email,
      ...(typeof r.name === "string" && r.name ? { name: r.name } : {}),
      partstat,
      respondedAt: typeof r.respondedAt === "string" ? r.respondedAt : null,
    }];
  });
}

function toInvitation(r: Record<string, unknown>): Invitation {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    kind: r.kind === "test" ? "test" : "booking",
    uid: String(r.ical_uid),
    sequence: Number(r.sequence) || 0,
    status: r.status === "cancelled" ? "cancelled" : "confirmed",
    organizerUserId: String(r.organizer_user_id),
    organizerEmail: String(r.organizer_email),
    organizerName: String(r.organizer_name ?? ""),
    requestId: String(r.request_id),
    summary: String(r.summary ?? ""),
    description: String(r.description ?? ""),
    location: String(r.location ?? ""),
    start: String(r.start_at),
    end: String(r.end_at),
    timeZone: String(r.time_zone),
    attendees: attendeesFrom(r.attendees),
    changedAt: String(r.changed_at),
  };
}

function storageFailure(error: unknown, eventId?: string): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (/no such table/i.test(msg)) throw new InvitationError("oasis_calendar_storage_missing", eventId);
  throw new InvitationError("oasis_calendar_storage_failed", eventId);
}

export async function loadInvitation(id: string): Promise<Invitation | null> {
  try {
    const result = await getTursoClient().execute({ sql: "SELECT * FROM calendar_invitations WHERE id = ? LIMIT 1", args: [id] });
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toInvitation(row) : null;
  } catch (error) {
    storageFailure(error);
  }
}

export async function loadInvitationByUid(uid: string): Promise<Invitation | null> {
  try {
    const result = await getTursoClient().execute({ sql: "SELECT * FROM calendar_invitations WHERE ical_uid = ? LIMIT 1", args: [uid] });
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toInvitation(row) : null;
  } catch (error) {
    storageFailure(error);
  }
}

/** Inserts the invitation unless its id exists; returns what is stored (the existing row on a retry). */
export async function insertInvitation(inv: Invitation, now: Date): Promise<Invitation> {
  const at = now.toISOString();
  try {
    await getTursoClient().execute({
      sql: `INSERT INTO calendar_invitations
              (id, tenant_id, kind, organizer_user_id, organizer_email, organizer_name, request_id, ical_uid, sequence, status,
               summary, description, location, start_at, end_at, time_zone, attendees, changed_at, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO NOTHING`,
      args: [
        inv.id, inv.tenantId, inv.kind, inv.organizerUserId, inv.organizerEmail, inv.organizerName, inv.requestId, inv.uid,
        inv.sequence, inv.status, inv.summary, inv.description, inv.location, inv.start, inv.end, inv.timeZone,
        JSON.stringify(inv.attendees), inv.changedAt, at, at,
      ],
    });
  } catch (error) {
    storageFailure(error);
  }
  const stored = await loadInvitation(inv.id);
  if (!stored || stored.tenantId !== inv.tenantId || stored.requestId !== inv.requestId) throw new InvitationError("oasis_invitation_conflict", inv.id);
  return stored;
}

/**
 * Saves `next` over `prev` only if nobody changed it since `prev` was read
 * (compare-and-set on SEQUENCE and the attendee answers). False = lost the race.
 */
export async function saveInvitation(prev: Invitation, next: Invitation, now: Date): Promise<boolean> {
  try {
    const result = await getTursoClient().execute({
      sql: `UPDATE calendar_invitations
               SET sequence = ?, status = ?, summary = ?, description = ?, location = ?, start_at = ?, end_at = ?,
                   time_zone = ?, attendees = ?, changed_at = ?, updated_at = ?
             WHERE id = ? AND tenant_id = ? AND sequence = ? AND attendees = ?`,
      args: [
        next.sequence, next.status, next.summary, next.description, next.location, next.start, next.end, next.timeZone,
        JSON.stringify(next.attendees), next.changedAt, now.toISOString(),
        prev.id, prev.tenantId, prev.sequence, JSON.stringify(prev.attendees),
      ],
    });
    return result.rowsAffected === 1;
  } catch (error) {
    storageFailure(error);
  }
}

/** Everyone who may have received a REQUEST for this invitation (sent, or an unknown outcome). */
export async function possibleRecipients(invitationId: string): Promise<string[]> {
  try {
    const result = await getTursoClient().execute({
      sql: "SELECT DISTINCT recipient FROM calendar_invitation_sends WHERE invitation_id = ? AND method = 'REQUEST' AND status IN ('sent','unknown','sending')",
      args: [invitationId],
    });
    return result.rows.map((r) => String((r as Record<string, unknown>).recipient));
  } catch (error) {
    storageFailure(error);
  }
}

export type DeliveryReceipt = { recipient: string; uid: number | null; messageId: string | null };

export type DeliveryReport = {
  sent: string[];
  alreadySent: string[];
  /** OASIS Mail's Sent copy (uid) and the Message-ID the recipient saw, for sent and already-sent recipients. */
  receipts: DeliveryReceipt[];
  /** May have gone out: held, retried only with the same key inside the 24-hour window. */
  unknown: Array<{ recipient: string; code: string }>;
  /** Certainly not sent, for a reason that may pass (rate limit, credentials): retried with the same key. */
  retry: Array<{ recipient: string; code: string }>;
  /** Certainly not sent, and OASIS Mail says it never will be (INTEGRATION.md §2 refusals). */
  refused: Array<{ recipient: string; code: string }>;
};

/** The contract's own refusals (and ours before anything leaves): final, never retried. */
const FINAL_REFUSALS = new Set([
  "recipient_refused", "recipient_suppressed", "from_not_allowed", "too_many_recipients", "too_large", "invalid_message", "invalid_idempotency_key",
]);

export type DeliveryDeps = { client: OasisMailClient; now?: () => Date; sendOptions?: OasisMailSendOptions };

/**
 * Sends `method` for the invitation's current SEQUENCE to each recipient,
 * exactly once per (invitation, SEQUENCE, method, recipient). Never throws for
 * a refusal or an unknown outcome: the report says what happened to whom.
 */
export async function deliverInvitation(inv: Invitation, method: ItipMethod, recipients: readonly string[], deps: DeliveryDeps): Promise<DeliveryReport> {
  const report: DeliveryReport = { sent: [], alreadySent: [], receipts: [], unknown: [], retry: [], refused: [] };
  if (!isOasisMailIdentity(inv.organizerEmail)) throw new InvitationError("oasis_calendar_organizer_not_served", inv.id);
  const db = getTursoClient();
  const nowOf = deps.now ?? (() => new Date());
  for (const raw of [...new Set(recipients.map((r) => r.trim().toLowerCase()).filter(Boolean))]) {
    const key = inviteIdempotencyKey(inv.id, inv.sequence, method, raw);
    let existing: Record<string, unknown> | undefined;
    try {
      existing = (await db.execute({ sql: "SELECT status, error, message_id, provider_uid, created_at FROM calendar_invitation_sends WHERE idempotency_key = ?", args: [key] })).rows[0] as Record<string, unknown> | undefined;
    } catch (error) {
      storageFailure(error, inv.id);
    }
    const status = existing ? String(existing.status) : null;
    if (status === "sent") {
      report.alreadySent.push(raw);
      report.receipts.push({ recipient: raw, uid: existing?.provider_uid == null ? null : Number(existing.provider_uid), messageId: existing?.message_id ? String(existing.message_id) : null });
      continue;
    }
    if (status === "refused") {
      report.refused.push({ recipient: raw, code: String(existing?.error ?? "refused") });
      continue;
    }
    if ((status === "unknown" || status === "sending") && nowOf().getTime() - Date.parse(String(existing?.created_at)) > SAME_KEY_RETRY_WINDOW_MS) {
      // Past OASIS Mail's memory of the key: another attempt could be a second email. Held.
      report.unknown.push({ recipient: raw, code: String(existing?.error ?? "held_unknown") });
      continue;
    }
    const at = nowOf().toISOString();
    try {
      await db.execute({
        sql: `INSERT INTO calendar_invitation_sends (idempotency_key, tenant_id, invitation_id, sequence, method, recipient, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?, 'sending', ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`,
        args: [key, inv.tenantId, inv.id, inv.sequence, method, raw, at, at],
      });
    } catch (error) {
      storageFailure(error, inv.id);
    }
    const outcome = await oasisMailSendRaw(
      deps.client,
      { from: inv.organizerEmail, rcpt: [raw], raw: buildInviteMessage(inv, method, raw, nowOf()), idempotencyKey: key },
      deps.sendOptions,
    );
    const final = outcome.status === "refused" && FINAL_REFUSALS.has(outcome.code);
    const next = outcome.status === "sent" ? "sent" : final ? "refused" : outcome.status === "refused" ? "retry" : "unknown";
    const code = outcome.status === "sent" ? null : outcome.code;
    try {
      await db.execute({
        sql: "UPDATE calendar_invitation_sends SET status = ?, message_id = ?, provider_uid = ?, error = ?, updated_at = ? WHERE idempotency_key = ? AND status <> 'sent'",
        args: [next, outcome.status === "sent" ? outcome.messageId : null, outcome.status === "sent" ? outcome.uid : null, code, nowOf().toISOString(), key],
      });
    } catch (error) {
      // The send happened (or not) regardless; the next attempt re-reads the service with the same key.
      console.error("[oasis-calendar] send ledger write failed", error instanceof Error ? error.message : "unknown");
    }
    if (outcome.status === "sent") {
      report.sent.push(raw);
      report.receipts.push({ recipient: raw, uid: outcome.uid, messageId: outcome.messageId });
    } else if (next === "refused") report.refused.push({ recipient: raw, code: code ?? "refused" });
    else if (next === "retry") report.retry.push({ recipient: raw, code: code ?? "retry" });
    else report.unknown.push({ recipient: raw, code: code ?? "unknown" });
  }
  return report;
}

/** A send is not started with less than this left before the caller's deadline. */
export const MIN_SEND_WINDOW_MS = 4_000;

const SEND_DEFAULTS = { postTimeoutMs: 20_000, lookupTimeoutMs: 5_000, reconcileBudgetMs: 10_000, maxRetryAfterWaitMs: 5_000 };

/**
 * Send options that fit one send inside `leftMs`. A send is at most two POSTs,
 * each followed by at most one record lookup or one 429 wait (oasisMailSendRaw),
 * so a quarter each keeps the whole send inside the time left. Shorter waits
 * only make an "unknown" outcome likelier, which is held and finished later
 * with the same key, never sent twice. Pure.
 */
export function boundedSendOptions(options: OasisMailSendOptions | undefined, leftMs: number): OasisMailSendOptions {
  const quarter = Math.max(1, Math.floor(leftMs / 4));
  const cap = (given: number | undefined, dflt: number) => Math.min(given ?? dflt, quarter);
  return {
    ...options,
    postTimeoutMs: cap(options?.postTimeoutMs, SEND_DEFAULTS.postTimeoutMs),
    lookupTimeoutMs: cap(options?.lookupTimeoutMs, SEND_DEFAULTS.lookupTimeoutMs),
    reconcileBudgetMs: cap(options?.reconcileBudgetMs, SEND_DEFAULTS.reconcileBudgetMs),
    maxRetryAfterWaitMs: cap(options?.maxRetryAfterWaitMs, SEND_DEFAULTS.maxRetryAfterWaitMs),
  };
}

/**
 * Finishes sends a run could not settle: "retry" (certainly not sent) and
 * "unknown"/"sending" still inside OASIS Mail's 24-hour key memory, always
 * with the SAME key, so none can become a second email. A send for a SEQUENCE
 * the invitation has moved past is left alone (the newer change has its own).
 * With `deadline` (epoch ms) no send starts with less than MIN_SEND_WINDOW_MS
 * left and each one is fitted into the time left (boundedSendOptions); what is
 * not reached (`deferred`) waits for the next run, still with the same key.
 */
export async function reconcileInvitationSends(deps: DeliveryDeps & { limit?: number; deadline?: number }): Promise<{ considered: number; settled: number; errors: string[]; deferred?: number }> {
  const nowOf = deps.now ?? (() => new Date());
  const now = nowOf();
  const out: { considered: number; settled: number; errors: string[]; deferred?: number } = { considered: 0, settled: 0, errors: [] };
  const deadline = typeof deps.deadline === "number" && Number.isFinite(deps.deadline) ? deps.deadline : null;
  const left = () => (deadline === null ? Number.POSITIVE_INFINITY : deadline - nowOf().getTime());
  // No time to send anything: nothing is looked at (the caller skips this step then).
  if (left() < MIN_SEND_WINDOW_MS) return out;
  let rows: Array<Record<string, unknown>>;
  try {
    rows = (await getTursoClient().execute({
      sql: `SELECT invitation_id, sequence, method, recipient FROM calendar_invitation_sends
             WHERE (status = 'retry' AND created_at > ?) OR (status IN ('unknown','sending') AND created_at > ? AND updated_at < ?)
             ORDER BY created_at LIMIT ?`,
      args: [
        new Date(now.getTime() - 7 * 86_400_000).toISOString(),
        new Date(now.getTime() - SAME_KEY_RETRY_WINDOW_MS).toISOString(),
        new Date(now.getTime() - 2 * 60_000).toISOString(),
        Math.max(1, Math.min(100, deps.limit ?? 25)),
      ],
    })).rows as Array<Record<string, unknown>>;
  } catch (error) {
    storageFailure(error);
  }
  for (const [i, row] of rows.entries()) {
    const remaining = left();
    if (remaining < MIN_SEND_WINDOW_MS) {
      out.deferred = rows.length - i;
      break;
    }
    out.considered++;
    try {
      const inv = await loadInvitation(String(row.invitation_id));
      if (!inv || inv.sequence !== Number(row.sequence)) continue;
      const sendDeps = deadline === null ? deps : { ...deps, sendOptions: boundedSendOptions(deps.sendOptions, remaining) };
      const report = await deliverInvitation(inv, String(row.method) === "CANCEL" ? "CANCEL" : "REQUEST", [String(row.recipient)], sendDeps);
      if (report.sent.length || report.alreadySent.length || report.refused.length) out.settled++;
    } catch (error) {
      out.errors.push(error instanceof Error ? error.message.slice(0, 120) : "reconcile_failed");
    }
  }
  return out;
}

/** True while any booking invitation is still ahead: its answers and unfinished sends still matter. */
export async function hasOpenInvitations(now: Date): Promise<boolean> {
  try {
    const result = await getTursoClient().execute({
      sql: "SELECT 1 FROM calendar_invitations WHERE kind = 'booking' AND status = 'confirmed' AND end_at > ? LIMIT 1",
      args: [now.toISOString()],
    });
    return result.rows.length > 0;
  } catch {
    return false; // no table yet: there are none
  }
}

/** The sends of one invitation, for the test endpoint and for support (no message bodies). */
export async function listInvitationSends(invitationId: string): Promise<Array<{ sequence: number; method: string; recipient: string; status: string; error: string | null }>> {
  try {
    const result = await getTursoClient().execute({
      sql: "SELECT sequence, method, recipient, status, error FROM calendar_invitation_sends WHERE invitation_id = ? ORDER BY sequence, created_at",
      args: [invitationId],
    });
    return result.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return { sequence: Number(row.sequence), method: String(row.method), recipient: String(row.recipient), status: String(row.status), error: row.error ? String(row.error) : null };
    });
  } catch (error) {
    storageFailure(error);
  }
}

/** Confirmed booking invitations of one organizer overlapping [from, to), for the phone feed and busy time. */
export async function listOrganizerInvitations(tenantId: string, organizerUserId: string, from: Date, to: Date): Promise<Invitation[]> {
  try {
    const result = await getTursoClient().execute({
      sql: `SELECT * FROM calendar_invitations
             WHERE tenant_id = ? AND organizer_user_id = ? AND kind = 'booking' AND status = 'confirmed'
               AND end_at > ? AND start_at < ?
             ORDER BY start_at LIMIT 2000`,
      args: [tenantId, organizerUserId, from.toISOString(), to.toISOString()],
    });
    return result.rows.map((r) => toInvitation(r as Record<string, unknown>));
  } catch (error) {
    storageFailure(error);
  }
}
