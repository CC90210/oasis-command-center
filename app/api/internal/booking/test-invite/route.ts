/**
 * POST /api/internal/booking/test-invite - ONE test invitation through the real
 * path (lib/calendar/invitations.ts -> lib/email/oasis-mail.ts -> OASIS Mail
 * /send-raw, from conaugh@oasisai.work), to one of our own addresses, so the
 * first real proof of OASIS invitations (and of OASIS_MAIL_TRANSPORT) is a
 * controlled test and not a client.
 *
 * AUTH: the booking agent's HMAC (lib/booking/agent-auth.ts): headers
 * x-booking-producer: bea, x-booking-timestamp, x-booking-signature = hex
 * HMAC-SHA256 of "<timestamp>.<raw body>" with BOOKING_AGENT_SECRET_BEA, 5-minute
 * window. /api/internal/booking/ is already public in middleware for exactly
 * this kind of route; nothing here runs without a valid signature.
 * scripts/calendar-test-invite.mjs signs and sends for you.
 *
 * REQUIRES OASIS_MAIL_TRANSPORT=oasis-mail (409 otherwise) and OASIS Mail's
 * token. Never the calendar provider switch: this is the check before it.
 *
 * LIMITS: the address must be @oasisai.work or @olivet.faith, or exactly one of
 * the addresses in BOOKING_TEST_INVITE_EXTRA_RECIPIENTS (comma-separated, case
 * ignored: e.g. the owner's own Gmail, so the test is read in a real Gmail
 * inbox) (422 otherwise); one recipient per call; at most 5 test emails a day
 * (429).
 *
 * BODY: {"action": "...", "to": "support@oasisai.work", "testId": "..."}
 *   request       (default) a NEW test invitation, exactly one email. With a
 *                 testId already used, nothing new is sent: the answer reports
 *                 the first send (a safe retry).
 *   status        the invitation, each attendee's answer and every send.
 *   update        move it one hour later (SEQUENCE + 1, answers reset).
 *   cancel        cancel it (SEQUENCE + 1, METHOD:CANCEL).
 *   poll-replies  read conaugh@'s new mail once for replies, as the cron does.
 * The answer says what happened: outcome sent / already_sent / refused /
 * not_sent / unknown, OASIS Mail's Sent uid and the Message-ID when known.
 * Test invitations are kind 'test': never busy time, never in a feed.
 */

import { authenticateBookingAgentRequest, bookingAgentJson, bookingAgentRefuse } from "@/lib/booking/agent-auth";
import { effectiveBookingCalendarProvider, selectedBookingCalendarProvider } from "@/lib/booking/calendar-provider";
import { oasisMailSelected, resolveOasisMailClient } from "@/lib/email/oasis-mail";
import { getTursoClient } from "@/lib/turso";
import {
  InvitationError,
  deliverInvitation,
  insertInvitation,
  invitationIdFor,
  invitationUidFor,
  listInvitationSends,
  loadInvitation,
  possibleRecipients,
  saveInvitation,
  type DeliveryReport,
} from "@/lib/calendar/invitations";
import { ensureReplyCursor, pollInvitationReplies, REPLY_IDENTITY } from "@/lib/calendar/replies";
import type { Invitation } from "@/lib/calendar/itip";

export const dynamic = "force-dynamic";

const TEST_INVITE_MAX_PER_DAY = 5;
const TEST_INVITE_DOMAINS = ["oasisai.work", "olivet.faith"] as const;
const EMAIL = /^[^\s@<>()",;:]{1,64}@([a-z0-9.-]{1,190})$/i;

/** The exact outside addresses BOOKING_TEST_INVITE_EXTRA_RECIPIENTS allows (comma-separated, case ignored). */
function extraTestRecipients(): Set<string> {
  const listed = String(process.env.BOOKING_TEST_INVITE_EXTRA_RECIPIENTS ?? "").split(",").map((s) => s.trim().toLowerCase());
  return new Set(listed.filter((s) => EMAIL.test(s)));
}

/** One of our own addresses (exact domain, case ignored) or an exact listed address, or null. */
function testInviteRecipient(value: unknown): string | null {
  const to = String(value ?? "").trim().toLowerCase();
  const domain = EMAIL.exec(to)?.[1];
  if (!domain) return null;
  return (TEST_INVITE_DOMAINS as readonly string[]).includes(domain) || extraTestRecipients().has(to) ? to : null;
}

async function testSendsToday(now: Date): Promise<number> {
  const result = await getTursoClient().execute({
    sql: "SELECT COUNT(*) AS n FROM calendar_invitation_sends WHERE invitation_id LIKE 'oasiscal_test_%' AND created_at > ?",
    args: [new Date(now.getTime() - 86_400_000).toISOString()],
  });
  return Number((result.rows[0] as Record<string, unknown>).n) || 0;
}

function view(inv: Invitation | null) {
  if (!inv) return null;
  return {
    id: inv.id,
    uid: inv.uid,
    sequence: inv.sequence,
    status: inv.status,
    start: inv.start,
    end: inv.end,
    attendees: inv.attendees.map((a) => ({ email: a.email, partstat: a.partstat, respondedAt: a.respondedAt ?? null })),
  };
}

/** The one recipient's fate in plain words, with OASIS Mail's Sent uid when there is one. */
function outcomeOf(report: DeliveryReport, to: string) {
  const receipt = report.receipts.find((r) => r.recipient === to) ?? null;
  const refused = report.refused.find((r) => r.recipient === to);
  const retry = report.retry.find((r) => r.recipient === to);
  const unknown = report.unknown.find((r) => r.recipient === to);
  const outcome = report.sent.includes(to) ? "sent" : report.alreadySent.includes(to) ? "already_sent" : refused ? "refused" : retry ? "not_sent" : unknown ? "unknown" : "nothing_to_send";
  return {
    ok: outcome === "sent" || outcome === "already_sent" || outcome === "nothing_to_send",
    outcome,
    sentUid: receipt?.uid ?? null,
    messageId: receipt?.messageId ?? null,
    code: refused?.code ?? retry?.code ?? unknown?.code ?? null,
  };
}

export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateBookingAgentRequest(req, process.env, new Date());
  if (!auth.ok) return auth.response;
  const action = String(auth.body.action ?? "request");
  if (!["request", "update", "cancel", "poll-replies", "status"].includes(action)) return bookingAgentRefuse(422, "invalid_payload", { field: "action" });
  const to = testInviteRecipient(auth.body.to);
  if (action !== "poll-replies" && !to) {
    return bookingAgentRefuse(422, "recipient_not_allowed", { detail: `only @${TEST_INVITE_DOMAINS.join(" or @")} addresses, or one listed in BOOKING_TEST_INVITE_EXTRA_RECIPIENTS` });
  }
  const rawTestId = String(auth.body.testId ?? "").trim();
  if (rawTestId && !/^[A-Za-z0-9_-]{1,40}$/.test(rawTestId)) return bookingAgentRefuse(422, "invalid_payload", { field: "testId" });
  if (action !== "request" && action !== "poll-replies" && !rawTestId) return bookingAgentRefuse(422, "invalid_payload", { field: "testId" });

  const switches = {
    oasisMailTransport: oasisMailSelected() ? "oasis-mail" : "off",
    bookingCalendarProvider: selectedBookingCalendarProvider(),
    effectiveProvider: effectiveBookingCalendarProvider(),
  };
  if (!oasisMailSelected()) return bookingAgentRefuse(409, "oasis_mail_transport_off", { switches });
  const mail = await resolveOasisMailClient();
  if (!mail.ok) return bookingAgentRefuse(503, "not_installed", { detail: `oasis_mail_${mail.reason}`, switches });
  const now = new Date();
  const testId = rawTestId || `t${now.getTime().toString(36)}`;
  const id = invitationIdFor(auth.tenantId, `test:${to}:${testId}`, "test");

  try {
    if (action === "poll-replies") {
      const polled = await pollInvitationReplies({ client: mail.client, maxMessages: 200 });
      return bookingAgentJson(polled.ok ? 200 : 502, { ok: polled.ok, replies: polled, switches });
    }
    if (action === "status") {
      return bookingAgentJson(200, { ok: true, testId, invitation: view(await loadInvitation(id)), sends: await listInvitationSends(id), switches });
    }
    let inv = await loadInvitation(id);
    const fresh = action === "request" && !inv;
    if ((fresh || action === "update") && (await testSendsToday(now)) >= TEST_INVITE_MAX_PER_DAY) {
      return bookingAgentRefuse(429, "rate_limited", { detail: `at most ${TEST_INVITE_MAX_PER_DAY} test emails a day`, switches });
    }
    if (action === "request") {
      if (!inv) {
        const start = new Date(Math.ceil((now.getTime() + 26 * 3_600_000) / 3_600_000) * 3_600_000);
        inv = await insertInvitation({
          id,
          tenantId: auth.tenantId,
          kind: "test",
          uid: invitationUidFor(id),
          sequence: 0,
          status: "confirmed",
          organizerUserId: "test-invite",
          organizerEmail: REPLY_IDENTITY,
          organizerName: "OASIS AI Solutions",
          requestId: `test:${to}:${testId}`,
          summary: "OASIS Calendar test invitation",
          description: "A test of OASIS's own calendar invitations. Please Accept or Decline it from your calendar. No meeting will take place.",
          location: "https://oasisai.work",
          start: start.toISOString(),
          end: new Date(start.getTime() + 30 * 60_000).toISOString(),
          timeZone: "America/Toronto",
          attendees: [{ email: to!, partstat: "NEEDS-ACTION", respondedAt: null }],
          changedAt: now.toISOString(),
        }, now);
      }
      if (inv.status === "cancelled") return bookingAgentRefuse(409, "test_invitation_cancelled", { detail: "use a new testId", switches });
      // So the answer to this invitation is read by the next poll, not skipped as history.
      await ensureReplyCursor(mail.client, REPLY_IDENTITY, now).catch(() => null);
      const delivery = await deliverInvitation(inv, "REQUEST", [to!], { client: mail.client });
      return bookingAgentJson(200, { ...outcomeOf(delivery, to!), to, testId, invitation: view(inv), switches });
    }
    if (!inv) return bookingAgentRefuse(404, "test_invitation_missing", { detail: "send action=request first", switches });
    if (inv.status === "cancelled") return bookingAgentRefuse(409, "test_invitation_cancelled", { switches });
    const next: Invitation = action === "update"
      ? {
          ...inv,
          start: new Date(Date.parse(inv.start) + 3_600_000).toISOString(),
          end: new Date(Date.parse(inv.end) + 3_600_000).toISOString(),
          sequence: inv.sequence + 1,
          attendees: inv.attendees.map((a) => ({ ...a, partstat: "NEEDS-ACTION" as const, respondedAt: null })),
          changedAt: now.toISOString(),
        }
      : { ...inv, status: "cancelled", sequence: inv.sequence + 1, changedAt: now.toISOString() };
    if (!(await saveInvitation(inv, next, now))) return bookingAgentRefuse(409, "test_invitation_changed", { detail: "try again", switches });
    const recipients = action === "update" ? next.attendees.map((a) => a.email) : await possibleRecipients(inv.id);
    const delivery = await deliverInvitation(next, action === "update" ? "REQUEST" : "CANCEL", recipients, { client: mail.client });
    return bookingAgentJson(200, { ...outcomeOf(delivery, to!), to, testId, invitation: view(next), switches });
  } catch (error) {
    if (error instanceof InvitationError) {
      return bookingAgentRefuse(error.code === "oasis_calendar_storage_missing" ? 503 : 500, error.code, { switches });
    }
    console.error("[test-invite]", error instanceof Error ? error.message : "unknown");
    return bookingAgentRefuse(500, "test_invite_failed", { switches });
  }
}
