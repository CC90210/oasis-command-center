/**
 * tests/calendar-test-invite.test.ts - POST /api/internal/booking/test-invite,
 * the controlled first send of an OASIS invitation, against a REAL local
 * libSQL file (migration bravo__266) and an in-memory fake of OASIS Mail's
 * service API v1 (global fetch points at it; tests/helpers/deny-network.mjs
 * refuses any real socket):
 *   - unsigned calls are refused; OASIS_MAIL_TRANSPORT must be "oasis-mail";
 *   - only @oasisai.work / @olivet.faith, exact domains, plus the exact
 *     addresses listed in BOOKING_TEST_INVITE_EXTRA_RECIPIENTS;
 *   - exactly ONE email per request, to that address only, from conaugh@, with
 *     the Idempotency-Key of (invitation, SEQUENCE, method, recipient); the
 *     answer carries OASIS Mail's Sent uid and Message-ID;
 *   - a retry with the same testId sends nothing and says already_sent;
 *     a lost answer is settled from GET /sends/{key} (still one email);
 *   - the email: multipart/mixed > alternative (text, html, text/calendar;
 *     method=REQUEST) + invite.ics; METHOD:REQUEST, UID, SEQUENCE:0, DTSTAMP,
 *     TZID=America/Toronto with its VTIMEZONE, ORGANIZER, ATTENDEE with
 *     PARTSTAT=NEEDS-ACTION and RSVP=TRUE, every line at most 75 octets;
 *   - at most 5 a day; status reports the ledger.
 * Run: node --conditions=react-server --import ./tests/helpers/deny-network.mjs --import tsx tests/calendar-test-invite.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "..");
const dbFile = join(mkdtempSync(join(tmpdir(), "calendar-test-invite-")), "test.db");
process.env.TURSO_DB_PATH = dbFile;
process.env.EMPIRE_DATA_BACKEND = "turso_cloud";
process.env.TZ = "America/Toronto";
process.env.OASIS_MAIL_TOKEN = "test-token";
process.env.BOOKING_AGENT_SECRET_BEA = "test-booking-agent-secret-0123456789abcdef";
for (const k of ["OASIS_MAIL_TRANSPORT", "OASIS_MAIL_URL"]) delete process.env[k];

const emails: Array<{ key: string; from: string; rcpt: string[]; raw: string }> = [];
const byKey = new Map<string, { uid: number; msg_id: string; thread_id: string; message_id: string }>();
let uidMax = 1_000_000;
let loseNextAnswer = false;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== "https://mail.oasisai.work") throw new Error(`unexpected fetch ${url.origin}`);
  assert.equal(request.headers.get("authorization"), "Bearer test-token");
  const path = url.pathname.replace(/^\/api\/service\/v1/, "");
  if (request.method === "POST" && path === "/send-raw") {
    const key = request.headers.get("idempotency-key") ?? "";
    const first = byKey.get(key);
    if (first) return json(200, first);
    const result = { uid: ++uidMax, msg_id: String(uidMax), thread_id: "7", message_id: `<m${uidMax}@oasisai.work>` };
    byKey.set(key, result);
    emails.push({ key, from: url.searchParams.get("from") ?? "", rcpt: (url.searchParams.get("rcpt") ?? "").split(","), raw: new TextDecoder().decode(new Uint8Array(await request.arrayBuffer())) });
    if (loseNextAnswer) {
      loseNextAnswer = false;
      return json(502, { error: { code: "upstream", message: "lost" } });
    }
    return json(200, result);
  }
  if (request.method === "GET" && path.startsWith("/sends/")) {
    const done = byKey.get(path.slice("/sends/".length));
    return done ? json(200, { state: "sent", ...done }) : json(404, { error: { code: "no_such_send", message: "never received" } });
  }
  return json(404, { error: { code: "no_route", message: path } });
}) as typeof fetch;

async function main() {
  const { createClient } = await import("@libsql/client");
  const raw = createClient({ url: `file:${dbFile}` });
  const migration = readFileSync(join(root, "database/turso/bravo__266_calendar_invitations.sql"), "utf8");
  await raw.executeMultiple(migration);
  await raw.executeMultiple(migration); // additive and re-runnable

  const route = await import("../app/api/internal/booking/test-invite/route");
  const ical = await import("../lib/calendar/ical");
  const { inviteIdempotencyKey } = await import("../lib/calendar/imip");
  const { simpleParser } = await import("mailparser");
  type Answer = { ok?: boolean; outcome?: string; sentUid?: number | null; messageId?: string | null; error?: string; testId?: string; invitation?: { id: string; uid: string; sequence: number }; sends?: Array<{ status: string }> };

  const call = async (body: Record<string, unknown>, sign = true): Promise<{ status: number; body: Answer }> => {
    const text = JSON.stringify(body);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", process.env.BOOKING_AGENT_SECRET_BEA!).update(`${ts}.${text}`).digest("hex");
    const res = await route.POST(new Request("https://occ.test/api/internal/booking/test-invite", {
      method: "POST",
      headers: { "content-type": "application/json", "x-booking-producer": "bea", "x-booking-timestamp": ts, "x-booking-signature": sign ? sig : "0".repeat(64) },
      body: text,
    }));
    return { status: res.status, body: (await res.json()) as Answer };
  };

  const to = "support@oasisai.work";
  assert.equal((await call({ to }, false)).status, 401, "unsigned: refused");
  let res = await call({ to });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "oasis_mail_transport_off", "waits for OASIS_MAIL_TRANSPORT=oasis-mail");
  assert.equal(emails.length, 0);
  process.env.OASIS_MAIL_TRANSPORT = "oasis-mail";
  for (const outsider of ["someone@gmail.com", "x@oasisai.work.evil.com", "x@sub.oasisai.work", "x@olivet.faith.example", "not-an-address", ""]) {
    res = await call({ to: outsider });
    assert.equal(res.status, 422, outsider);
    assert.equal(res.body.error, "recipient_not_allowed");
  }
  assert.equal(emails.length, 0, "nothing left for a refused address");

  // One request, one email, to that address only.
  res = await call({ to, testId: "first" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.outcome, "sent");
  assert.equal(res.body.sentUid, uidMax, "OASIS Mail's Sent uid");
  assert.equal(res.body.messageId, `<m${uidMax}@oasisai.work>`);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].from, "conaugh@oasisai.work", "sent as conaugh@: the Sent copy is in CC's mailbox");
  assert.deepEqual(emails[0].rcpt, [to]);
  assert.equal(emails[0].key, inviteIdempotencyKey(res.body.invitation!.id, 0, "REQUEST", to));

  // The email.
  const mail = emails[0].raw;
  assert.match(mail, /Content-Type: multipart\/mixed; boundary=/);
  assert.match(mail, /Content-Type: text\/calendar; charset=UTF-8; method=REQUEST/);
  const parsed = await simpleParser(Buffer.from(mail));
  assert.equal(parsed.subject?.startsWith("Invitation: OASIS Calendar test invitation @ "), true);
  const ics = Buffer.from(parsed.attachments.find((a) => a.filename === "invite.ics")!.content).toString("utf8");
  assert.ok(ics.split("\r\n").every((line) => Buffer.byteLength(line) <= 75), "folded at 75 octets");
  assert.ok(ics.endsWith("\r\n") && !/[^\r]\n/.test(ics), "CRLF");
  const [cal] = ical.parseCalendar(ics);
  assert.equal(ical.prop(cal, "METHOD")?.value, "REQUEST");
  assert.equal(cal.components.filter((c) => c.name === "VTIMEZONE").length, 1);
  const ev = cal.components.find((c) => c.name === "VEVENT")!;
  assert.equal(ical.prop(ev, "UID")?.value, res.body.invitation!.uid);
  assert.equal(ical.prop(ev, "SEQUENCE")?.value, "0");
  assert.match(ical.prop(ev, "DTSTAMP")?.value ?? "", /^\d{8}T\d{6}Z$/);
  assert.equal(ical.prop(ev, "DTSTART")?.params.TZID, "America/Toronto");
  assert.equal(ical.prop(ev, "ORGANIZER")?.value, "mailto:conaugh@oasisai.work");
  const attendee = ical.prop(ev, "ATTENDEE")!;
  assert.equal(attendee.value, `mailto:${to}`);
  assert.equal(attendee.params.PARTSTAT, "NEEDS-ACTION");
  assert.equal(attendee.params.RSVP, "TRUE");
  assert.equal(ical.prop(ev, "STATUS")?.value, "CONFIRMED");

  // A retry of the same test sends nothing.
  res = await call({ to, testId: "first" });
  assert.equal(res.body.outcome, "already_sent");
  assert.equal(res.body.sentUid, uidMax);
  assert.equal(emails.length, 1);

  // A lost answer is settled from OASIS Mail's own record: still one email.
  loseNextAnswer = true;
  res = await call({ to: "test@olivet.faith" });
  assert.equal(res.body.outcome, "sent", JSON.stringify(res.body));
  assert.equal(emails.length, 2);
  assert.match(res.body.testId ?? "", /^t[0-9a-z]+$/, "a fresh test id when none is given");

  // An exact address listed in BOOKING_TEST_INVITE_EXTRA_RECIPIENTS is allowed (a real Gmail inbox); its neighbours are not.
  process.env.BOOKING_TEST_INVITE_EXTRA_RECIPIENTS = " Tester@Gmail.com , not-an-address ";
  for (const outsider of ["someone@gmail.com", "xtester@gmail.com", "tester@gmail.com.evil.com", "not-an-address"]) {
    res = await call({ to: outsider });
    assert.equal(res.status, 422, `${outsider} is not listed`);
    assert.equal(res.body.error, "recipient_not_allowed");
  }
  res = await call({ to: "TESTER@gmail.com", testId: "listed" });
  assert.equal(res.body.outcome, "sent", JSON.stringify(res.body));
  assert.equal(emails.length, 3);
  assert.deepEqual(emails[2].rcpt, ["tester@gmail.com"], "case ignored, exact address");
  delete process.env.BOOKING_TEST_INVITE_EXTRA_RECIPIENTS;
  res = await call({ to: "tester@gmail.com", testId: "listed-again" });
  assert.equal(res.status, 422, "refused again once the setting is gone");
  assert.equal(emails.length, 3);

  // Status reports the ledger.
  res = await call({ action: "status", to, testId: "first" });
  assert.equal(res.body.invitation?.sequence, 0);
  assert.deepEqual(res.body.sends?.map((s) => s.status), ["sent"]);

  // At most five a day.
  for (let i = 0; i < 2; i++) assert.equal((await call({ to })).body.outcome, "sent");
  res = await call({ to });
  assert.equal(res.status, 429);
  assert.equal(emails.length, 5);
  const kinds = await raw.execute("SELECT DISTINCT kind FROM calendar_invitations");
  assert.deepEqual(kinds.rows.map((r) => String(r.kind)), ["test"]);

  console.log("calendar-test-invite: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
