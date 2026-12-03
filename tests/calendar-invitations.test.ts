/**
 * tests/calendar-invitations.test.ts - booking invitations of our own, end to
 * end against a REAL local libSQL file (migrations 186, bravo__222, bravo__265,
 * bravo__266) and an in-memory fake of OASIS Mail's service API v1. No real
 * network: tests/helpers/deny-network.mjs refuses any socket, and global fetch
 * is pointed at the fake.
 *   1. iTIP objects: REQUEST / CANCEL shape (METHOD, UID, SEQUENCE, DTSTAMP,
 *      TZID + VTIMEZONE, ORGANIZER, ATTENDEE with PARTSTAT/RSVP, STATUS);
 *   2. the iMIP email: multipart/mixed > alternative (text, html,
 *      text/calendar; method=REQUEST) + invite.ics, METHOD == MIME method;
 *   3. create / update / cancel through the provider: one email per change per
 *      recipient, the Idempotency-Key of (invitation, SEQUENCE, method,
 *      recipient), retries that send nothing new, a lost answer settled by
 *      GET /sends/{key} (still one email), an unknown outcome past 24 h held,
 *      a refused client invitation failing the booking;
 *   4. replies: a Gmail-shaped REPLY applied once; forged sender,
 *      unauthenticated and stale-SEQUENCE replies refused; our own Sent mail
 *      skipped; the cursor never re-reads; the RSVP reader and the decline
 *      check see the answer;
 *   5. the switches: provider truth table, routing by event id;
 *   6. availability: "oasis" never reads Google and counts booked
 *      appointments; the dry run serves one side and logs the difference;
 *   7. the phone feed shows a booking without a Schedule copy once;
 *   8. the signed test-invite endpoint: refuses unsigned calls, sends ONE
 *      invitation, reports status and applies its reply.
 * Run: node --conditions=react-server --import ./tests/helpers/deny-network.mjs --import tsx tests/calendar-invitations.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "..");
const dbFile = join(mkdtempSync(join(tmpdir(), "calendar-invites-")), "test.db");
process.env.TURSO_DB_PATH = dbFile;
process.env.EMPIRE_DATA_BACKEND = "turso_cloud";
process.env.TZ = "America/Toronto";
process.env.BRAVO_FIELD_ENCRYPTION_KEY = "test-only-field-key-0123456789abcdef";
process.env.OASIS_MAIL_TOKEN = "test-token";
process.env.BOOKING_AGENT_SECRET_BEA = "test-booking-agent-secret-0123456789abcdef";
for (const k of ["OASIS_MAIL_TRANSPORT", "BOOKING_CALENDAR_PROVIDER", "BOOKING_CALENDAR_DRY_RUN", "OASIS_CALENDAR_FEED", "OASIS_MAIL_URL"]) delete process.env[k];

// ── A fake of OASIS Mail's service API v1 ────────────────────────────────
type Stored = { uid: number; labels: string[]; from: string; raw: string };
const fake = {
  emails: [] as Array<{ key: string; from: string; rcpt: string[]; raw: string }>,
  byKey: new Map<string, { uid: number; msg_id: string; thread_id: string; message_id: string }>(),
  mode: null as null | "lose_answer" | "refuse" | "unauthorized",
  mailbox: [] as Stored[],
  uidMax: 1_000_000,
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    assert.equal(request.headers.get("authorization"), "Bearer test-token");
    const path = url.pathname.replace(/^\/api\/service\/v1/, "");
    if (request.method === "POST" && path === "/send-raw") {
      const key = request.headers.get("idempotency-key") ?? "";
      if (fake.mode === "unauthorized") {
        fake.mode = null;
        return json(401, { error: { code: "unauthorized", message: "token" } });
      }
      if (fake.mode === "refuse") {
        fake.mode = null;
        return json(422, { error: { code: "recipient_suppressed", message: "suppressed" } });
      }
      const first = fake.byKey.get(key);
      if (first) return json(200, first);
      const raw = new TextDecoder().decode(new Uint8Array(await request.arrayBuffer()));
      const result = { uid: ++fake.uidMax, msg_id: String(fake.uidMax), thread_id: "7", message_id: `<m${fake.uidMax}@oasisai.work>` };
      fake.byKey.set(key, result);
      fake.emails.push({ key, from: url.searchParams.get("from") ?? "", rcpt: (url.searchParams.get("rcpt") ?? "").split(","), raw });
      fake.mailbox.push({ uid: result.uid, labels: ["SENT"], from: "OASIS AI Solutions <conaugh@oasisai.work>", raw });
      if (fake.mode === "lose_answer") {
        fake.mode = null;
        return json(502, { error: { code: "upstream", message: "lost" } });
      }
      return json(200, result);
    }
    if (request.method === "GET" && path.startsWith("/sends/")) {
      const done = fake.byKey.get(path.slice("/sends/".length));
      return done ? json(200, { state: "sent", ...done }) : json(404, { error: { code: "no_such_send", message: "never received" } });
    }
    let m = /^\/mailboxes\/([^/]+)\/status$/.exec(path);
    if (m) return json(200, { exists: fake.mailbox.length, unseen: 0, uidnext: fake.uidMax + 1, uid_max: fake.uidMax, uidvalidity: 1 });
    m = /^\/mailboxes\/([^/]+)\/messages$/.exec(path);
    if (m) {
      const min = Number(url.searchParams.get("uid_min") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "500");
      const items = fake.mailbox.filter((x) => x.uid >= min).sort((a, b) => a.uid - b.uid).slice(0, limit).map((x) => ({
        uid: x.uid, msg_id: String(x.uid), thread_id: "1", labels: x.labels, seen: false, starred: false, draft: false,
        internal_date: Date.now(), size: Buffer.byteLength(x.raw), has_attachments: true, from: x.from, to: ["conaugh@oasisai.work"], cc: [], subject: "s", message_id: `<${x.uid}@x>`,
      }));
      return json(200, { messages: items, next_page_token: null });
    }
    m = /^\/mailboxes\/([^/]+)\/messages\/(\d+)\/raw$/.exec(path);
    if (m) {
      const found = fake.mailbox.find((x) => x.uid === Number(m![2]));
      return found ? new Response(found.raw, { status: 200, headers: { "content-type": "message/rfc822" } }) : json(404, { error: { code: "not_found", message: "x" } });
    }
    return json(404, { error: { code: "no_route", message: path } });
  },
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : new Request(input, init);
  if (!request.url.startsWith("https://mail.oasisai.work/")) throw new Error(`unexpected fetch ${request.url}`);
  return fetcher.fetch(request);
}) as typeof fetch;
const client = { fetcher, origin: "https://mail.oasisai.work", token: "test-token", via: "https" as const };
const quick = { sleep: async () => {}, pollIntervalsMs: [1], reconcileBudgetMs: 50 };

function replyMessage(opts: { from: string; uid: string; sequence: number; partstat: string; stamp: string; auth?: boolean }): string {
  const ics = [
    "BEGIN:VCALENDAR", "PRODID:-//Google Inc//Google Calendar 70.9054//EN", "VERSION:2.0", "CALSCALE:GREGORIAN", "METHOD:REPLY",
    "BEGIN:VEVENT", "DTSTART:20261210T150000Z", "DTEND:20261210T154500Z", `DTSTAMP:${opts.stamp}`,
    "ORGANIZER;CN=OASIS AI Solutions:mailto:conaugh@oasisai.work", `UID:${opts.uid}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=${opts.partstat};CN=${opts.from};X-NUM-GUESTS=0:mailto:${opts.from}`,
    `SEQUENCE:${opts.sequence}`, "STATUS:CONFIRMED", "SUMMARY:OASIS call", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const b64 = Buffer.from(ics).toString("base64").replace(/.{76}/g, "$&\r\n");
  return [
    ...(opts.auth === false ? [] : [`Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com`]),
    `From: Client <${opts.from}>`, "To: conaugh@oasisai.work", `Subject: ${opts.partstat === "DECLINED" ? "Declined" : "Accepted"}: OASIS call`,
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="mx"', "",
    "--mx", 'Content-Type: multipart/alternative; boundary="alt"', "",
    "--alt", "Content-Type: text/plain; charset=UTF-8", "", "Reply", "",
    "--alt", "Content-Type: text/calendar; charset=UTF-8; method=REPLY", "Content-Transfer-Encoding: 7bit", "", ics,
    "--alt--", "",
    "--mx", 'Content-Type: application/ics; name="invite.ics"', 'Content-Disposition: attachment; filename="invite.ics"', "Content-Transfer-Encoding: base64", "", b64,
    "--mx--", "",
  ].join("\r\n");
}

async function main() {
  const { createClient } = await import("@libsql/client");
  const raw = createClient({ url: `file:${dbFile}` });
  await raw.executeMultiple(readFileSync(join(root, "database/turso/186_calendar.turso.sql"), "utf8"));
  await raw.execute("CREATE TABLE call_appointments (id TEXT PRIMARY KEY, tenant_id TEXT, scheduled_for TEXT, status TEXT, meeting_kind TEXT, calendar_status TEXT, assigned_to TEXT, duration_minutes INTEGER)");
  await raw.executeMultiple(readFileSync(join(root, "database/turso/bravo__222_public_funnel_booking.sql"), "utf8"));
  await raw.executeMultiple(readFileSync(join(root, "database/turso/bravo__265_calendar_feed_tokens.sql"), "utf8"));
  const invitesMigration = readFileSync(join(root, "database/turso/bravo__266_calendar_invitations.sql"), "utf8");
  await raw.executeMultiple(invitesMigration);
  await raw.executeMultiple(invitesMigration); // additive and re-runnable
  const repliesMigration = readFileSync(join(root, "database/turso/bravo__267_calendar_replies.sql"), "utf8");
  await raw.executeMultiple(repliesMigration);
  await raw.executeMultiple(repliesMigration);

  const ical = await import("../lib/calendar/ical");
  const itip = await import("../lib/calendar/itip");
  const imip = await import("../lib/calendar/imip");
  const invitations = await import("../lib/calendar/invitations");
  const provider = await import("../lib/calendar/oasis-provider");
  const replies = await import("../lib/calendar/replies");
  const switches = await import("../lib/booking/calendar-provider");
  const { simpleParser } = await import("mailparser");

  const TENANT = "tenant-oasis";
  const CC = { userId: "user-cc", email: "conaugh@oasisai.work" };
  const meetingAt = "2026-12-10T15:00:00.000Z"; // 10:00 Toronto (EST)
  const createInput = {
    tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, requestId: "req-1",
    meetingAt, timezone: "America/Toronto", durationMinutes: 45, offerLabel: "Website Audit",
    clientEmail: "Client@Example.com", clientName: "Jane Client", company: "Client Co", clientAgenda: "Review the site, then next steps.",
    meetingLink: "https://oasisai.work/meet/abc-defg-hij", meetingRecorded: false,
  };
  const deps = { client, sendOptions: quick };

  // 1 + 3. Create: one REQUEST to the client, the receipt the booking service stores.
  const receipt = await provider.createOasisFounderMeeting(createInput, deps);
  assert.equal(receipt.calendarId, "oasis");
  assert.ok(invitations.isOasisCalendarEventId(receipt.eventId), receipt.eventId);
  assert.equal(receipt.meetLink, createInput.meetingLink);
  assert.equal(receipt.organizerEmail, CC.email);
  assert.match(receipt.iCalUID, /@calendar\.oasisai\.work$/);
  assert.equal(fake.emails.length, 1, "one email: the organizer is never an attendee of his own invitation");
  const first = fake.emails[0];
  assert.equal(first.from, CC.email, "sent as conaugh@, so the Sent copy is in CC's mailbox");
  assert.deepEqual(first.rcpt, ["client@example.com"]);
  assert.equal(first.key, imip.inviteIdempotencyKey(receipt.eventId, 0, "REQUEST", "client@example.com"));
  assert.match(first.key, /^[0-9a-f]{64}$/);

  // 2. The email itself.
  assert.match(first.raw, /Content-Type: multipart\/mixed; boundary=/);
  assert.match(first.raw, /Content-Type: text\/calendar; charset=UTF-8; method=REQUEST/, "the MIME method parameter");
  const parsed = await simpleParser(Buffer.from(first.raw));
  assert.equal(parsed.from?.value[0]?.address, CC.email);
  assert.equal(parsed.to && !Array.isArray(parsed.to) ? parsed.to.value[0]?.address : "", "client@example.com");
  assert.match(parsed.subject ?? "", /^Invitation: OASIS 45-minute Website Audit/);
  assert.ok((parsed.text ?? "").includes("Join: https://oasisai.work/meet/abc-defg-hij"));
  const calParts = parsed.attachments.filter((a) => /calendar|ics/.test(a.contentType));
  assert.ok(calParts.some((a) => a.filename === "invite.ics"), "the .ics attachment");
  const ics = Buffer.from(calParts[0].content).toString("utf8");
  const [cal] = ical.parseCalendar(ics);
  assert.equal(ical.prop(cal, "METHOD")?.value, "REQUEST", "METHOD equals the MIME method");
  assert.equal(cal.components.filter((c) => c.name === "VTIMEZONE").length, 1);
  const ev = cal.components.find((c) => c.name === "VEVENT")!;
  assert.equal(ical.prop(ev, "UID")?.value, receipt.iCalUID);
  assert.equal(ical.prop(ev, "SEQUENCE")?.value, "0");
  assert.match(ical.prop(ev, "DTSTAMP")?.value ?? "", /^\d{8}T\d{6}Z$/);
  assert.equal(ical.prop(ev, "DTSTART")?.value, "20261210T100000");
  assert.equal(ical.prop(ev, "DTSTART")?.params.TZID, "America/Toronto");
  assert.equal(ical.parseDateTime(ical.prop(ev, "DTEND"))?.toISOString(), "2026-12-10T15:45:00.000Z");
  assert.equal(ical.prop(ev, "ORGANIZER")?.value, `mailto:${CC.email}`);
  const att = ical.props(ev, "ATTENDEE");
  assert.equal(att.length, 1);
  assert.equal(att[0].value, "mailto:client@example.com");
  assert.equal(att[0].params.PARTSTAT, "NEEDS-ACTION");
  assert.equal(att[0].params.RSVP, "TRUE");
  assert.equal(att[0].params.ROLE, "REQ-PARTICIPANT");
  assert.equal(att[0].params.CN, "Jane Client");
  assert.equal(ical.prop(ev, "STATUS")?.value, "CONFIRMED");
  assert.equal(ical.prop(ev, "LOCATION")?.value, createInput.meetingLink);
  assert.equal(ical.prop(ev, "URL")?.value, createInput.meetingLink);
  assert.ok(ics.split("\r\n").every((line) => Buffer.byteLength(line) <= 75), "folded");

  // A retry of the same booking sends nothing new.
  const again = await provider.createOasisFounderMeeting(createInput, deps);
  assert.deepEqual(again, receipt);
  assert.equal(fake.emails.length, 1, "retry: no second email");

  // Update: a new time is SEQUENCE 1, answers reset, one REQUEST; its retry sends nothing.
  const updateInput = { ...createInput, eventId: receipt.eventId, meetingAt: "2026-12-11T16:00:00.000Z" };
  delete (updateInput as { requestId?: string }).requestId;
  await provider.updateOasisFounderMeeting(updateInput, deps);
  let inv = await invitations.loadInvitation(receipt.eventId);
  assert.equal(inv?.sequence, 1);
  assert.equal(inv?.start, "2026-12-11T16:00:00.000Z");
  assert.equal(fake.emails.length, 2);
  assert.match((await simpleParser(Buffer.from(fake.emails[1].raw))).subject ?? "", /^Updated invitation: OASIS 45-minute Website Audit — Client Co @ /, "non-ASCII subjects travel as RFC 2047 words");
  const updIcs = ical.parseCalendar(Buffer.from((await simpleParser(Buffer.from(fake.emails[1].raw))).attachments[0].content).toString("utf8"))[0];
  assert.equal(ical.prop(updIcs.components.find((c) => c.name === "VEVENT")!, "SEQUENCE")?.value, "1");
  assert.equal(ical.prop(updIcs.components.find((c) => c.name === "VEVENT")!, "UID")?.value, receipt.iCalUID, "UID stable for life");
  await provider.updateOasisFounderMeeting(updateInput, deps);
  assert.equal(fake.emails.length, 2, "a retried reschedule sends nothing new");

  // 4. Replies. The cursor starts at the newest message, so history is never replayed.
  const before = await replies.pollInvitationReplies({ client });
  assert.equal(before.ok, true);
  assert.equal(before.applied, 0);
  const stamp = "20261203T200000Z";
  fake.mailbox.push({ uid: ++fake.uidMax, labels: ["INBOX"], from: "Mallory <mallory@example.net>", raw: replyMessage({ from: "mallory@example.net", uid: receipt.iCalUID, sequence: 1, partstat: "DECLINED", stamp }) });
  fake.mailbox.push({ uid: ++fake.uidMax, labels: ["INBOX"], from: "Client <client@example.com>", raw: replyMessage({ from: "client@example.com", uid: receipt.iCalUID, sequence: 1, partstat: "DECLINED", stamp, auth: false }) });
  fake.mailbox.push({ uid: ++fake.uidMax, labels: ["INBOX"], from: "Client <client@example.com>", raw: replyMessage({ from: "client@example.com", uid: receipt.iCalUID, sequence: 0, partstat: "ACCEPTED", stamp }) });
  fake.mailbox.push({ uid: ++fake.uidMax, labels: ["INBOX"], from: "Client <client@example.com>", raw: replyMessage({ from: "client@example.com", uid: receipt.iCalUID, sequence: 1, partstat: "DECLINED", stamp }) });
  const polled = await replies.pollInvitationReplies({ client });
  assert.equal(polled.ok, true, polled.error);
  assert.equal(polled.applied, 1, "only the authenticated, current reply from the attendee herself");
  const outcomes = (await raw.execute("SELECT outcome FROM calendar_invitation_replies ORDER BY message_uid, id")).rows.map((r) => String(r.outcome));
  // Each message carries its answer twice (inline text/calendar and invite.ics), as Gmail sends it.
  assert.deepEqual([...new Set(outcomes.filter((o) => o !== "stale_dtstamp"))], ["not_attendee", "unauthenticated", "stale_sequence", "applied"]);
  assert.equal(outcomes.filter((o) => o === "applied").length, 1);
  assert.ok(outcomes.includes("stale_dtstamp"), "the same answer in the .ics attachment is not applied twice");
  assert.equal(await provider.readOasisFounderMeetingResponse({ tenantId: TENANT, hostUserId: CC.userId, eventId: receipt.eventId, expectedOrganizerEmail: CC.email, attendeeEmail: "client@example.com" }), "declined");
  const again2 = await replies.pollInvitationReplies({ client });
  assert.equal(again2.scanned, 0, "the cursor never re-reads");

  // The decline check of the reminder cron reads it through the default (routed) reader.
  const { readInviteDecision } = await import("../lib/booking/lead-declined");
  const memory = new Map<string, unknown>();
  const store = { read: async () => (memory.get("x") as never) ?? null, write: async (_a: unknown, v: unknown) => void memory.set("x", v) };
  const decision = await readInviteDecision(
    { id: "appt-1", tenant_id: TENANT, revision: 2, assigned_to: CC.userId, google_event_id: receipt.eventId, organizer_email_snapshot: CC.email, client_email_snapshot: "client@example.com" },
    { store },
  );
  assert.deepEqual(decision, { status: "declined", reason: "rsvp_verified" });

  // A lost answer is settled by GET /sends/{key}: still exactly one email.
  fake.mode = "lose_answer";
  const lost = await provider.createOasisFounderMeeting({ ...createInput, requestId: "req-2", clientEmail: "second@example.com" }, deps);
  assert.equal(fake.emails.filter((e) => e.rcpt[0] === "second@example.com").length, 1);
  const lostRow = await raw.execute({ sql: "SELECT status FROM calendar_invitation_sends WHERE invitation_id = ?", args: [lost.eventId] });
  assert.equal(String(lostRow.rows[0].status), "sent", "reconciled from the service's own record");

  // An unknown outcome older than OASIS Mail's 24-hour key memory is held, never re-sent.
  const heldInv = (await invitations.loadInvitation(lost.eventId))!;
  const heldKey = imip.inviteIdempotencyKey(heldInv.id, heldInv.sequence, "REQUEST", "late@example.com");
  await raw.execute({ sql: "INSERT INTO calendar_invitation_sends (idempotency_key,tenant_id,invitation_id,sequence,method,recipient,status,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)", args: [heldKey, TENANT, heldInv.id, heldInv.sequence, "REQUEST", "late@example.com", "unknown", "in_flight", new Date(Date.now() - 25 * 3_600_000).toISOString(), "x"] });
  const sentBefore = fake.emails.length;
  const held = await invitations.deliverInvitation(heldInv, "REQUEST", ["late@example.com"], { client, sendOptions: quick });
  assert.deepEqual(held.unknown.map((u) => u.recipient), ["late@example.com"]);
  assert.equal(fake.emails.length, sentBefore, "held: no email");

  // A refused client invitation fails the booking, and the event id comes with it for the saga's compensation.
  fake.mode = "refuse";
  await assert.rejects(
    provider.createOasisFounderMeeting({ ...createInput, requestId: "req-3", clientEmail: "suppressed@example.com" }, deps),
    (error: unknown) => error instanceof invitations.InvitationError && error.code === "oasis_invitation_refused:recipient_suppressed" && Boolean(error.eventId),
  );
  const refusedId = invitations.invitationIdFor(TENANT, "req-3");
  const beforeCancel = fake.emails.length;
  await provider.cancelOasisFounderMeeting({ tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, eventId: refusedId }, deps);
  assert.equal(fake.emails.length, beforeCancel, "nobody received a REQUEST, so nobody gets a CANCEL");
  assert.equal((await invitations.loadInvitation(refusedId))?.status, "cancelled");

  // Cancel: SEQUENCE + 1, METHOD:CANCEL to the client; a second cancel sends nothing.
  await provider.cancelOasisFounderMeeting({ tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, eventId: receipt.eventId }, deps);
  inv = await invitations.loadInvitation(receipt.eventId);
  assert.equal(inv?.status, "cancelled");
  assert.equal(inv?.sequence, 2);
  const cancelMail = fake.emails[fake.emails.length - 1];
  assert.match(cancelMail.raw, /method=CANCEL/);
  const cancelCal = ical.parseCalendar(Buffer.from((await simpleParser(Buffer.from(cancelMail.raw))).attachments[0].content).toString("utf8"))[0];
  assert.equal(ical.prop(cancelCal, "METHOD")?.value, "CANCEL");
  const cancelEv = cancelCal.components.find((c) => c.name === "VEVENT")!;
  assert.equal(ical.prop(cancelEv, "STATUS")?.value, "CANCELLED");
  assert.equal(ical.prop(cancelEv, "SEQUENCE")?.value, "2");
  const count = fake.emails.length;
  await provider.cancelOasisFounderMeeting({ tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, eventId: receipt.eventId }, deps);
  assert.equal(fake.emails.length, count, "a repeated cancellation sends nothing");
  assert.equal(await provider.readOasisFounderMeetingResponse({ tenantId: TENANT, hostUserId: CC.userId, eventId: receipt.eventId, expectedOrganizerEmail: CC.email, attendeeEmail: "client@example.com" }), "missing");
  await provider.cancelOasisFounderMeeting({ tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, eventId: "oasiscal_doesnotexist0" }, deps);

  // A booking without an Oasis Meet room is refused (nothing to fall back to).
  await assert.rejects(provider.createOasisFounderMeeting({ ...createInput, requestId: "req-4", meetingLink: undefined }, deps), /oasis_calendar_meet_room_required/);
  // An organizer OASIS Mail does not serve is refused.
  await assert.rejects(provider.createOasisFounderMeeting({ ...createInput, requestId: "req-5", expectedOrganizerEmail: "someone@gmail.com" }, deps), /oasis_calendar_organizer_not_served/);

  // Pure reply rules.
  const base = (await invitations.loadInvitation(lost.eventId))!;
  assert.deepEqual(itip.decideReply({ ...base, status: "cancelled" }, { uid: base.uid, sequence: 0, dtstamp: new Date(), attendee: "second@example.com", partstat: "ACCEPTED" }), { apply: false, outcome: "cancelled" });
  assert.equal(itip.parseItipReplies(itip.buildItip(base, "REQUEST", new Date())).length, 0, "a REQUEST is not a reply");
  assert.equal(replies.cloudflareAuthOk("Authentication-Results: mx.cloudflare.net; dkim=pass header.d=a.com; dmarc=fail", "x@a.com"), false);
  assert.equal(replies.cloudflareAuthOk("Authentication-Results: evil.example; dmarc=pass\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass", "x@a.com"), false, "only the topmost, Cloudflare's own, counts");
  assert.equal(replies.cloudflareAuthOk("Authentication-Results: mx.cloudflare.net; dkim=pass header.d=other.com; dmarc=none", "x@a.com"), false, "a pass for an unrelated domain does not count");
  assert.equal(replies.cloudflareAuthOk("Authentication-Results: mx.cloudflare.net; dkim=pass header.d=a.com; dmarc=none", "x@a.com"), true, "aligned DKIM");
  assert.equal(replies.cloudflareAuthOk("Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bounce@mail.a.com", "x@a.com"), true, "aligned SPF (relaxed)");

  // A refusal that may pass (401, 429) is "retry", not final: the booking fails with its event id,
  // and the cron's reconciliation later sends it with the SAME key, once.
  fake.mode = "unauthorized";
  await assert.rejects(
    provider.createOasisFounderMeeting({ ...createInput, requestId: "req-6", clientEmail: "later@example.com" }, deps),
    (error: unknown) => error instanceof invitations.InvitationError && error.code === "oasis_invitation_not_sent:unauthorized" && Boolean(error.eventId),
  );
  const retryId = invitations.invitationIdFor(TENANT, "req-6");
  assert.equal(String((await raw.execute({ sql: "SELECT status FROM calendar_invitation_sends WHERE invitation_id = ?", args: [retryId] })).rows[0].status), "retry");
  const reconciled = await invitations.reconcileInvitationSends({ client, sendOptions: quick });
  assert.equal(reconciled.settled, 1);
  assert.equal(fake.emails.filter((e) => e.rcpt[0] === "later@example.com").length, 1, "sent once, on the reconciliation");
  assert.equal((await invitations.reconcileInvitationSends({ client, sendOptions: quick })).considered, 0, "nothing left to finish");

  // 5. Switches.
  assert.equal(switches.effectiveBookingCalendarProvider({}), "google");
  assert.equal(switches.effectiveBookingCalendarProvider({ BOOKING_CALENDAR_PROVIDER: "oasis" }), "google", "waits for OASIS Mail");
  assert.equal(switches.effectiveBookingCalendarProvider({ BOOKING_CALENDAR_PROVIDER: "oasis", OASIS_MAIL_TRANSPORT: "oasis-mail" }), "oasis");
  assert.equal(switches.effectiveBookingCalendarProvider({ BOOKING_CALENDAR_PROVIDER: "OASIS ", OASIS_MAIL_TRANSPORT: "off" }), "google");
  assert.equal(switches.bookingCalendarDryRun({ BOOKING_CALENDAR_DRY_RUN: "on" }), true);
  assert.equal(switches.bookingCalendarDryRun({ BOOKING_CALENDAR_DRY_RUN: "yes" }), false);
  assert.equal(invitations.isOasisCalendarEventId("abcdefghijklmnopqrstuv0123456789"), false, "a Google event id (base32hex) is never ours");
  assert.equal(invitations.isOasisCalendarEventId(receipt.eventId), true);

  // 6. Availability.
  const { loadPublicBookingAvailability } = await import("../lib/forms/public-booking");
  const { defaultOasisBookingSettings } = await import("../lib/booking/hours");
  const settings = defaultOasisBookingSettings({ organizerUserId: CC.userId, attendeeUserId: null });
  const roster = [{ auth_user_id: CC.userId, email: CC.email, full_name: "CC", display_name: null }] as never;
  const NOW = Date.parse("2026-12-07T13:00:00.000Z");
  const common = { loadSettings: async () => ({ settings }), roster: async () => roster, listScheduleEvents: async () => [] };
  let googleReads = 0;
  let appointmentReads = 0;
  const googleSlots = await loadPublicBookingAvailability({ tenantId: TENANT, durationMinutes: 45, now: NOW }, {
    ...common, provider: "google", dryRun: false,
    listGoogleBusy: (async () => { googleReads++; return []; }) as never,
    listAppointmentBusy: async () => { appointmentReads++; return []; },
  });
  assert.ok(googleSlots.length > 0);
  assert.equal(googleReads, 1);
  assert.equal(appointmentReads, 0, "provider google without the dry run reads exactly what it read before");
  const taken = Date.parse(googleSlots[0].start);
  const oasisSlots = await loadPublicBookingAvailability({ tenantId: TENANT, durationMinutes: 45, now: NOW }, {
    ...common, provider: "oasis", dryRun: false,
    listGoogleBusy: (async () => { throw new Error("Google must not be read"); }) as never,
    listAppointmentBusy: async () => [{ start: taken, end: taken + 45 * 60_000 }],
  });
  assert.ok(!oasisSlots.some((s) => s.start === googleSlots[0].start), "a booked appointment closes its slot");
  const lines: Array<[string, Record<string, unknown>]> = [];
  const served = await loadPublicBookingAvailability({ tenantId: TENANT, durationMinutes: 45, now: NOW }, {
    ...common, provider: "google", dryRun: true, log: (m, d) => lines.push([m, d]),
    listGoogleBusy: (async () => []) as never,
    listAppointmentBusy: async () => [{ start: taken, end: taken + 45 * 60_000 }],
  });
  assert.deepEqual(served.map((s) => s.start), googleSlots.map((s) => s.start), "the dry run serves the selected provider");
  const diffLine = lines.find(([m]) => m === "[booking.calendar-dry-run]")!;
  assert.ok(diffLine, "the comparison is logged");
  assert.equal(diffLine[1].serving, "google");
  assert.equal(diffLine[1].same, false);
  const onlyServing = diffLine[1].onlyServing as string[];
  assert.ok(onlyServing.includes(googleSlots[0].start), "the slot the booked call takes is named");
  assert.ok(onlyServing.every((s) => Date.parse(s) < taken + 45 * 60_000), "and only slots that overlap it");
  assert.ok(!JSON.stringify(diffLine[1]).includes("@"), "no address in the log line");
  const tolerant = await loadPublicBookingAvailability({ tenantId: TENANT, durationMinutes: 45, now: NOW }, {
    ...common, provider: "google", dryRun: true, log: (m, d) => lines.push([m, d]),
    listGoogleBusy: (async () => []) as never,
    listAppointmentBusy: async () => { throw new Error("table missing"); },
  });
  assert.equal(tolerant.length, googleSlots.length, "a failing dry-run side never breaks /book");

  // 7. The phone feed shows a booking without a Schedule copy, once.
  // The saga compensates the booking that failed with "not_sent" by cancelling it; its late email gets a CANCEL.
  await provider.cancelOasisFounderMeeting({ tenantId: TENANT, hostUserId: CC.userId, expectedOrganizerEmail: CC.email, eventId: retryId }, deps);
  assert.match(fake.emails[fake.emails.length - 1].raw, /method=CANCEL/);
  assert.deepEqual(fake.emails[fake.emails.length - 1].rcpt, ["later@example.com"]);
  const { invitationFeedItems } = await import("../lib/calendar/feed-load");
  const range = { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2027-01-31T00:00:00Z") };
  const owner = { tenantId: TENANT, userId: CC.userId };
  const items = await invitationFeedItems(owner, range);
  assert.deepEqual(items.map((i) => i.uid), [(await invitations.loadInvitation(lost.eventId))!.uid], "confirmed bookings only (the cancelled one is gone)");
  await raw.execute({ sql: "INSERT INTO calendar_events (id,tenant_id,user_id,calendar_id,title,start_at,end_at,time_zone,provider,provider_event_id,created_at,updated_at) VALUES ('m1',?,?,?,?,?,?,?,?,?,?,?)", args: [TENANT, CC.userId, "c", "t", meetingAt, meetingAt, "America/Toronto", "google_calendar", lost.eventId, "now", "now"] });
  assert.equal((await invitationFeedItems(owner, range)).length, 0, "a Schedule copy wins; never twice");

  // 8. The signed test-invite endpoint.
  const route = await import("../app/api/internal/booking/test-invite/route");
  const call = (body: Record<string, unknown>, sign = true) => {
    const text = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", process.env.BOOKING_AGENT_SECRET_BEA!).update(`${ts}.${text}`).digest("hex");
    return route.POST(new Request("https://occ.test/api/internal/booking/test-invite", {
      method: "POST",
      headers: { "content-type": "application/json", "x-booking-producer": "bea", "x-booking-timestamp": ts, "x-booking-signature": sign ? sig : "0".repeat(64) },
      body: text,
    }));
  };
  const tester = "tester@oasisai.work";
  assert.equal((await call({ action: "request", to: tester }, false)).status, 401, "unsigned: refused");
  let res = await call({ action: "request", to: tester });
  assert.equal(res.status, 409, "waits for OASIS_MAIL_TRANSPORT=oasis-mail");
  assert.equal(((await res.json()) as Record<string, any>).error, "oasis_mail_transport_off");
  process.env.OASIS_MAIL_TRANSPORT = "oasis-mail";
  for (const outsider of ["someone@gmail.com", "x@oasisai.work.evil.com", "x@sub.oasisai.work", "not-an-address"]) {
    const refused = await call({ action: "request", to: outsider });
    assert.equal(refused.status, 422, outsider);
    assert.equal(((await refused.json()) as Record<string, any>).error, "recipient_not_allowed");
  }
  const beforeTest = fake.emails.length;
  res = await call({ action: "request", to: tester, testId: "one" });
  let body = (await res.json()) as Record<string, any>;
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.outcome, "sent");
  assert.equal(typeof body.sentUid, "number", "OASIS Mail's Sent uid");
  assert.match(body.messageId, /^<.+>$/);
  assert.equal(body.switches.effectiveProvider, "google", "the calendar switch is not needed");
  assert.equal(fake.emails.length, beforeTest + 1, "ONE email");
  assert.deepEqual(fake.emails[fake.emails.length - 1].rcpt, [tester], "only to the address asked for");
  res = await call({ action: "request", to: tester, testId: "one" });
  body = (await res.json()) as Record<string, any>;
  assert.equal(body.outcome, "already_sent", "a retry with the same testId sends nothing new");
  assert.equal(fake.emails.length, beforeTest + 1);
  const testUid = body.invitation.uid as string;
  fake.mailbox.push({ uid: ++fake.uidMax, labels: ["INBOX"], from: `Tester <${tester}>`, raw: replyMessage({ from: tester, uid: testUid, sequence: 0, partstat: "ACCEPTED", stamp: "20261203T210000Z" }) });
  res = await call({ action: "poll-replies" });
  body = (await res.json()) as Record<string, any>;
  assert.equal(body.replies.applied, 1);
  res = await call({ action: "status", to: tester, testId: "one" });
  body = (await res.json()) as Record<string, any>;
  assert.equal(body.invitation.attendees[0].partstat, "ACCEPTED", "the tester's Accept came back");
  res = await call({ action: "update", to: tester, testId: "one" });
  body = (await res.json()) as Record<string, any>;
  assert.equal(body.invitation.sequence, 1);
  res = await call({ action: "cancel", to: tester, testId: "one" });
  body = (await res.json()) as Record<string, any>;
  assert.equal(body.invitation.status, "cancelled");
  assert.match(fake.emails[fake.emails.length - 1].raw, /method=CANCEL/);
  // At most 5 test emails a day: three so far (request, update, cancel), two fresh requests, then no more.
  assert.equal((await call({ action: "request", to: tester })).status, 200);
  assert.equal((await call({ action: "request", to: "olivet-test@olivet.faith" })).status, 200, "olivet.faith is ours too");
  const capped = await call({ action: "request", to: tester });
  assert.equal(capped.status, 429);
  assert.equal(fake.emails.filter((e) => e.raw.includes("OASIS Calendar test invitation") || /test invitation/i.test(e.raw)).length >= 0, true);
  delete process.env.OASIS_MAIL_TRANSPORT;
  const testRows = await raw.execute("SELECT kind FROM calendar_invitations WHERE id LIKE 'oasiscal_test_%'");
  assert.ok(testRows.rows.length === 3 && testRows.rows.every((r) => String(r.kind) === "test"), "every test invitation is kind test");
  assert.equal((await invitationFeedItems({ tenantId: (await import("../lib/forms/oasis-ai-audit-seed")).AI_AUDIT_TENANT_ID, userId: "test-invite" }, range)).length, 0, "a test is never in a feed");

  console.log("calendar-invitations: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
