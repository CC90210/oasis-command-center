/**
 * founder-meeting-reminders-calendar-pass.test.ts - the reminder cron and its
 * calendar step (lib/calendar/mail-pass.ts: clients' Accept / Decline read from
 * OASIS Mail, unfinished invitation sends), 2026-12-03 review:
 *   1. the step gets the run deadline minus the time reserved for the sends,
 *      and runs BEFORE the due reminders;
 *   2. a failed reply poll or send step counts against the run: failed, 409,
 *      the worker's health row degraded with the reason, so the existing
 *      alerting sees a dead reader; the reminder itself still goes out;
 *   3. a healthy or skipped step changes nothing (switches off = as before).
 * Drives GET /api/cron/dispatch-founder-meeting-reminders for real against a
 * local libSQL file, with the senders, the alert writer, the saga reconciler
 * and the calendar step itself replaced by recorders (the step's own time
 * budget is tested in tests/calendar-invitations.test.ts §12).
 *
 * Run: node --conditions=react-server --import ./tests/helpers/deny-network.mjs --import tsx tests/founder-meeting-reminders-calendar-pass.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "@libsql/client";

const dbFile = join(mkdtempSync(join(tmpdir(), "founder-reminders-calendar-")), "test.db");
process.env.EMPIRE_DATA_BACKEND = "turso_cloud";
process.env.TURSO_DB_PATH = dbFile;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_DB_URL;
process.env.CRON_SECRET = "founder-reminders-calendar-cron-secret";
delete process.env.CRON_ALLOW_LOCAL;
delete process.env.BRAVO_FORCE_DRY_RUN;
for (const k of ["BOOKING_CALENDAR_PROVIDER", "OASIS_MAIL_TRANSPORT"]) delete process.env[k];

function stubModule(path: string, exports: Record<string, unknown>) {
  require.cache[path] = { id: path, filename: path, path: dirname(path), loaded: true, children: [], paths: [], exports } as unknown as NodeModule;
}

const events: string[] = [];
const gmailSends: Array<{ userId: string; to: string }> = [];
stubModule(require.resolve("../lib/integrations/gmail-oauth-send"), {
  sendGmailAsOperator: async (args: { userId: string; to: string; expectedFromAddress: string }) => {
    events.push("reminder_sent");
    gmailSends.push({ userId: args.userId, to: args.to });
    return { ok: true, provider: "gmail_oauth", gmail_message_id: `gm-${gmailSends.length}`, thread_id: "th", from_address: args.expectedFromAddress };
  },
});
stubModule(require.resolve("../lib/integrations/quo"), {
  quoCredentialsOrNull: async () => null,
  quoSender: async () => ({ ok: false }),
  quoStopIntakeReadiness: () => ({ ready: false, reason: "test" }),
  sendQuoSms: async () => { throw new Error("no SMS in this test"); },
});
stubModule(require.resolve("../lib/tcpa-window"), {
  checkTcpaWindow: () => ({ usedFallback: false, withinWindow: true }),
  dispatchByTcpaWindow: async (_check: unknown, effects: { send: () => unknown }) => effects.send(),
  nextTcpaWindowStart: (_phone: unknown, from: Date) => from,
});
stubModule(require.resolve("../lib/notify/agent-alert"), { writeAgentAlert: async () => ({ stored: true }) });
stubModule(require.resolve("../lib/leads/canonical-touch"), { persistCanonicalLeadTouch: async () => undefined });
stubModule(require.resolve("../lib/website-sales-founder-meeting"), {
  reconcileFounderMeetingSagas: async () => ({ considered: 0, activated: 0, cancelled: 0, compensated: 0, released: 0, failed: 0, errors: [] }),
  backfillFounderMeetingNotifications: async () => ({ considered: 0, repaired: 0, failed: 0, errors: [] }),
});
type PassResult = { replies: unknown; sends: unknown; failures: number; problem: string | null };
let passResult: PassResult = { replies: { skipped: "no_oasis_invitations" }, sends: null, failures: 0, problem: null };
const passCalls: Array<{ deadline: number; at: number }> = [];
stubModule(require.resolve("../lib/calendar/mail-pass"), {
  runCalendarMailPass: async (input: { deadline: number }) => {
    events.push("calendar_pass");
    passCalls.push({ deadline: input.deadline, at: Date.now() });
    return passResult;
  },
});

const OASIS = "ef8d389e-3f15-43f2-ae00-3660f69a1452";
const AVA = "6f6f6f6f-0000-4000-8000-000000000001";

async function main() {
  const seed = createClient({ url: `file:${dbFile}` });
  await seed.executeMultiple(`
    CREATE TABLE call_appointments (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, lead_id TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT 'lead', scheduled_for TEXT NOT NULL, assigned_to TEXT,
      status TEXT NOT NULL DEFAULT 'scheduled', pre_call_note TEXT, outcome_note TEXT,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT
    );
    CREATE TABLE lead_interactions (id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      tenant_id TEXT, lead_id TEXT, type TEXT, channel TEXT, direction TEXT, agent_source TEXT,
      to_phone TEXT, to_email TEXT, subject TEXT, content TEXT, content_preview TEXT,
      actor_user_id TEXT, metadata TEXT, created_at TEXT);
    CREATE TABLE meet_participants (id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))), tenant_id TEXT NOT NULL,
      room_id TEXT NOT NULL, role TEXT NOT NULL, user_id TEXT, joined_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, left_at TEXT, removed_at TEXT);
    CREATE TABLE tenant_records (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, entity_type TEXT NOT NULL, data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, auth_user_id TEXT, email TEXT, tenant_id TEXT,
      team_role TEXT, is_owner INTEGER DEFAULT 0, admin_access INTEGER DEFAULT 0, full_name TEXT,
      display_name TEXT, invited_by TEXT, joined_at TEXT, manager_user_id TEXT,
      deactivated_at TEXT, deactivated_by TEXT, deactivation_reason TEXT);
    ${readFileSync("database/turso/167_founder_meeting_closed_loop.turso.sql", "utf8")}
    ${readFileSync("database/turso/169_founder_meeting_reminder_tiers.turso.sql", "utf8")}
    ${readFileSync("database/turso/bravo__250_founder_meeting_reminder_ladder.sql", "utf8")}
    ${readFileSync("database/turso/bravo__224_public_booking_offer_label.sql", "utf8")}
    ${readFileSync("database/turso/bravo__214_consent_events.sql", "utf8")}
    ${readFileSync("database/turso/bravo__232_booking_meet_room.sql", "utf8")}
  `);
  await seed.execute({
    sql: `INSERT INTO user_profiles (id, auth_user_id, email, tenant_id, team_role, full_name, joined_at)
          VALUES ('p-ava', ?, 'ava@oasisai.work', ?, 'closer', 'Ava', '2026-09-01T00:00:00Z')`,
    args: [AVA, OASIS],
  });
  const meetingAt = new Date(Date.now() + 2 * 864e5).toISOString();
  let n = 0;
  const queueReminder = async () => {
    n += 1;
    const appt = `appt-${n}`;
    await seed.execute({
      sql: `INSERT INTO call_appointments (
        id, tenant_id, lead_id, scheduled_for, assigned_to, status, created_by, meeting_kind,
        timezone, client_name_snapshot, company_snapshot, client_phone_snapshot, client_agenda,
        google_meet_link, calendar_status, organizer_email_snapshot, revision, workflow_status, sms_consent
      ) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, 'founder_audit', 'America/Toronto', 'Taylor Smith',
        'North Star Dental', NULL, 'Review the site.', 'https://meet.google.com/abc-defg-hij', 'verified',
        'ava@oasisai.work', 1, 'active', 0)`,
      args: [appt, OASIS, `lead-${appt}`, meetingAt, AVA, AVA],
    });
    await seed.execute({
      sql: `INSERT INTO website_sales_meeting_notifications (
        id, tenant_id, appointment_id, lead_id, kind, reminder_minutes_before, channel, due_at,
        recipient, sender_user_id, subject, body, status, attempts, appointment_revision, dedupe_key
      ) VALUES (?, ?, ?, ?, 'confirmation', NULL, 'email', ?, 'taylor@example.com', ?, 'Your OASIS audit',
        'Your OASIS audit is confirmed.', 'pending', 0, 1, ?)`,
      args: [`n-${n}`, OASIS, appt, `lead-${appt}`, new Date(Date.now() - 60_000).toISOString(), AVA, `dedupe-${n}`],
    });
    return `n-${n}`;
  };
  const statusOf = async (id: string) =>
    String((await seed.execute({ sql: "SELECT status FROM website_sales_meeting_notifications WHERE id = ?", args: [id] })).rows[0]?.status);
  const health = async () =>
    (await seed.execute("SELECT status, failed, last_error FROM website_sales_meeting_worker_health WHERE id = 1")).rows[0];

  const { GET } = await import("../app/api/cron/dispatch-founder-meeting-reminders/route");
  const { NextRequest } = await import("next/server");
  const dispatch = async () => {
    events.length = 0;
    gmailSends.length = 0;
    passCalls.length = 0;
    const errored: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => void errored.push(args.map(String).join(" "));
    try {
      const startedAt = Date.now();
      const res = await GET(new NextRequest("http://localhost/api/cron/dispatch-founder-meeting-reminders", {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}`, "x-vercel-cron": "1" },
      }));
      return { startedAt, status: res.status, body: (await res.json()) as Record<string, unknown>, errored };
    } finally {
      console.error = originalError;
    }
  };

  // 1 + 2. The reply reader failed (OASIS Mail timing out): the reminder still goes, the run is degraded.
  passResult = {
    replies: { ok: false, error: "list_timeout", scanned: 0, replies: 0, applied: 0, cursor: 7 },
    sends: { considered: 0, settled: 0, errors: [] },
    failures: 1,
    problem: "replies list_timeout",
  };
  const first = await queueReminder();
  const failed = await dispatch();
  assert.equal(passCalls.length, 1);
  // The route's run deadline is 45 s from its start; 20 s of it are the sends'.
  const { deadline, at } = passCalls[0];
  assert.ok(
    deadline - failed.startedAt >= 25_000 && deadline - at <= 25_000 && deadline - at > 20_000,
    `deadline = run deadline - the sends' reserve (${deadline - failed.startedAt} ms after the request, ${deadline - at} ms after the call)`,
  );
  assert.deepEqual(events, ["calendar_pass", "reminder_sent"], "declines are read before any reminder goes out");
  assert.equal(await statusOf(first), "sent", "a failed reader never holds back the reminders");
  assert.equal(failed.body.failed, 1, "the failed reader counts against the run");
  assert.equal(failed.body.ok, false);
  assert.equal(failed.status, 409);
  assert.deepEqual(failed.body.calendar_replies, passResult.replies);
  assert.deepEqual(failed.body.invitation_sends, passResult.sends);
  let row = await health();
  assert.equal(row.status, "degraded", "the health row the alerting reads");
  assert.equal(Number(row.failed), 1);
  assert.equal(row.last_error, "1 notification(s) failed this run; calendar: replies list_timeout");
  assert.ok(failed.errored.some((line) => line.includes("calendar degraded") && line.includes("replies list_timeout")), "and logged");

  // The send step failing too counts once more.
  passResult = { ...passResult, sends: { considered: 1, settled: 0, errors: ["oasis_calendar_storage_failed"] }, failures: 2, problem: "replies list_timeout; invitation sends oasis_calendar_storage_failed" };
  const both = await dispatch();
  assert.equal(both.body.failed, 2);
  row = await health();
  assert.equal(row.last_error, "2 notification(s) failed this run; calendar: replies list_timeout; invitation sends oasis_calendar_storage_failed");

  // 3. Healthy and skipped steps change nothing.
  passResult = { replies: { ok: true, scanned: 3, replies: 1, applied: 1, cursor: 10 }, sends: { considered: 0, settled: 0, errors: [] }, failures: 0, problem: null };
  const second = await queueReminder();
  const healthy = await dispatch();
  assert.deepEqual([healthy.status, healthy.body.failed, healthy.body.ok, await statusOf(second)], [200, 0, true, "sent"]);
  row = await health();
  assert.deepEqual([row.status, Number(row.failed), row.last_error], ["healthy", 0, null]);
  passResult = { replies: { skipped: "no_oasis_invitations" }, sends: null, failures: 0, problem: null };
  const third = await queueReminder();
  const skipped = await dispatch();
  assert.deepEqual([skipped.status, skipped.body.failed, await statusOf(third)], [200, 0, "sent"]);
  assert.deepEqual(skipped.body.calendar_replies, { skipped: "no_oasis_invitations" }, "switches off: the same report as before");
  assert.equal(skipped.body.invitation_sends, null);
  assert.equal(skipped.errored.some((line) => line.includes("calendar degraded")), false);

  seed.close();
  console.log("founder-meeting-reminders-calendar-pass: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
