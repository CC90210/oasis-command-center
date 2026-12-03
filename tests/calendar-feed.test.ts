/**
 * tests/calendar-feed.test.ts - the phone feed and the Google import against a
 * REAL local libSQL file with migrations 186, bravo__222 and bravo__265
 * applied, through the same Supabase-compatible shim production uses:
 *   1. links: issue, show again, rotate (old one dead at once, one live row),
 *      revoke, malformed secrets refused before any query;
 *   2. the public route: 404 for everything while OASIS_CALENDAR_FEED is off;
 *      when on, the owner's Schedule as text/calendar, never another owner's,
 *      404 for unknown or revoked links, ".ics" accepted, no caching; 404 once
 *      the owner is deactivated or removed (checked on every request), 503 when
 *      the roster cannot be read; membership end revokes the person's links;
 *   3. the import: mapping rules on synthetic events shaped like the real
 *      export (Toronto/Berlin zones, weekday series, transparent, declined,
 *      cancelled, an unsupported rule), the cutoff, the dry run writing
 *      nothing, the apply, a second apply adding nothing, and a booked call
 *      that already has its Schedule copy never doubled.
 * Run: node --conditions=react-server --import tsx tests/calendar-feed.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "..");
const dbFile = join(mkdtempSync(join(tmpdir(), "calendar-feed-")), "test.db");
process.env.TURSO_DB_PATH = dbFile;
process.env.EMPIRE_DATA_BACKEND = "turso_cloud";
process.env.TZ = "America/Toronto";
process.env.BRAVO_FIELD_ENCRYPTION_KEY = "test-only-field-key-0123456789abcdef";
delete process.env.OASIS_CALENDAR_FEED;

async function main() {
  const { createClient } = await import("@libsql/client");
  const raw = createClient({ url: `file:${dbFile}` });
  await raw.executeMultiple(readFileSync(join(root, "database/turso/186_calendar.turso.sql"), "utf8"));
  // bravo__222 also indexes call_appointments; a stub with the indexed columns is enough here.
  await raw.execute("CREATE TABLE call_appointments (id TEXT PRIMARY KEY, tenant_id TEXT, scheduled_for TEXT, status TEXT, meeting_kind TEXT, calendar_status TEXT)");
  await raw.executeMultiple(readFileSync(join(root, "database/turso/bravo__222_public_funnel_booking.sql"), "utf8"));
  const feedMigration = readFileSync(join(root, "database/turso/bravo__265_calendar_feed_tokens.sql"), "utf8");
  await raw.executeMultiple(feedMigration);
  await raw.executeMultiple(feedMigration); // additive and re-runnable
  // The roster the feed route checks on every request (lib/team memberStanding).
  await raw.executeMultiple(`
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, auth_user_id TEXT, email TEXT, tenant_id TEXT,
      team_role TEXT, is_owner INTEGER DEFAULT 0, admin_access INTEGER DEFAULT 0, full_name TEXT,
      display_name TEXT, invited_by TEXT, joined_at TEXT, manager_user_id TEXT,
      deactivated_at TEXT, deactivated_by TEXT, deactivation_reason TEXT);
    INSERT INTO user_profiles (id, auth_user_id, email, tenant_id, team_role, joined_at) VALUES
      ('p-cc', 'user-cc', 'cc@example.test', 'tenant-oasis', 'owner', '2026-01-01T00:00:00Z'),
      ('p-other', 'user-other', 'other@example.test', 'tenant-oasis', 'member', '2026-01-01T00:00:00Z');
  `);

  const tokens = await import("../lib/calendar/feed-tokens");
  const store = await import("../lib/calendar/store");
  const { DEFAULT_PREFS } = await import("../lib/calendar/types");
  const route = await import("../app/api/calendar/feed/[token]/route");
  const ical = await import("../lib/calendar/ical");

  const cc = { tenantId: "tenant-oasis", userId: "user-cc" };
  const other = { tenantId: "tenant-oasis", userId: "user-other" };

  // 1. Links.
  assert.equal(await tokens.getLiveFeedToken(cc), null);
  const first = await tokens.rotateFeedToken(cc);
  assert.match(first.secret, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, base64url");
  assert.equal((await tokens.getLiveFeedToken(cc))?.secret, first.secret, "the owner can see the link again");
  const stored = await raw.execute("SELECT token_hash, token_enc FROM calendar_feed_tokens");
  assert.equal(String(stored.rows[0].token_hash), tokens.hashFeedSecret(first.secret));
  assert.ok(!String(stored.rows[0].token_enc).includes(first.secret), "the secret is never stored in the clear");
  assert.deepEqual(await tokens.resolveFeedSecret(first.secret), cc);
  const second = await tokens.rotateFeedToken(cc);
  assert.notEqual(second.secret, first.secret);
  assert.equal(await tokens.resolveFeedSecret(first.secret), null, "a rotated link stops working at once");
  assert.deepEqual(await tokens.resolveFeedSecret(second.secret), cc);
  const live = await raw.execute("SELECT COUNT(*) AS n FROM calendar_feed_tokens WHERE tenant_id='tenant-oasis' AND user_id='user-cc' AND revoked_at IS NULL");
  assert.equal(Number(live.rows[0].n), 1, "one live link per owner");
  await assert.rejects(
    raw.execute({ sql: "INSERT INTO calendar_feed_tokens (id,tenant_id,user_id,token_hash,token_enc,created_at) VALUES ('x','tenant-oasis','user-cc','h','e','now')" }),
    /UNIQUE/i,
    "the database itself refuses a second live link",
  );
  for (const bad of ["", "short", `${second.secret}x`, "../../etc/passwd", null, 42]) {
    assert.equal(await tokens.resolveFeedSecret(bad), null, `refused: ${String(bad)}`);
  }
  const otherLink = await tokens.rotateFeedToken(other);

  // Some Schedule data for both owners.
  const [ccCal] = await store.listCalendars(cc);
  const [otherCal] = await store.listCalendars(other);
  const event = (calendarId: string, title: string, start: string, end: string) => ({
    calendarId, title, description: "", location: "", allDay: false, start, end, timeZone: "America/Toronto",
    recurrence: null, exdates: [], recurringEventId: null, originalStart: null, color: null, reminders: [], guests: [], busy: true,
  });
  const soon = new Date(Date.now() + 3 * 86_400_000);
  soon.setUTCHours(15, 0, 0, 0);
  const iso = (d: Date, plusMin = 0) => new Date(d.getTime() + plusMin * 60_000).toISOString();
  await store.applyOps(cc, [{ op: "create", event: event(ccCal.id, "CC call", iso(soon), iso(soon, 60)) }], DEFAULT_PREFS);
  await store.applyOps(other, [{ op: "create", event: event(otherCal.id, "Someone else", iso(soon), iso(soon, 30)) }], DEFAULT_PREFS);

  // 2. The route.
  const get = (secret: string) => route.GET(new Request(`https://example.test/api/calendar/feed/${secret}`), { params: Promise.resolve({ token: secret }) });
  let res = await get(`${second.secret}.ics`);
  assert.equal(res.status, 404, "switch off: even a valid link answers 404");
  process.env.OASIS_CALENDAR_FEED = "on";
  res = await get(`${second.secret}.ics`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/calendar; charset=utf-8");
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  const body = await res.text();
  const [cal] = ical.parseCalendar(body);
  const titles = cal.components.filter((c) => c.name === "VEVENT").map((v) => ical.prop(v, "SUMMARY")?.value);
  assert.deepEqual(titles, ["CC call"], "the owner's events and nobody else's");
  assert.ok(body.includes("\r\n") && !/[^\r]\n/.test(body), "CRLF line endings");
  res = await get(otherLink.secret);
  assert.ok((await res.text()).includes("Someone else"));
  assert.equal((await get(first.secret)).status, 404, "a rotated link is dead");
  assert.equal((await get("not-a-secret")).status, 404);
  await tokens.revokeFeedToken(cc);
  assert.equal((await get(second.secret)).status, 404, "a revoked link is dead");
  assert.deepEqual(await tokens.revokeFeedToken(cc), { revoked: 0 }, "revoking twice is harmless");

  // A link outlives nobody's membership (2026-12-03 review): checked on every
  // request, whether or not the revoke at deactivation/removal ran.
  assert.equal((await get(otherLink.secret)).status, 200);
  await raw.execute("UPDATE user_profiles SET deactivated_at = '2026-12-03T12:00:00Z' WHERE id = 'p-other'");
  assert.equal((await get(otherLink.secret)).status, 404, "a deactivated member's link answers 404");
  await raw.execute("UPDATE user_profiles SET deactivated_at = NULL, tenant_id = NULL WHERE id = 'p-other'");
  assert.equal((await get(otherLink.secret)).status, 404, "so does a removed member's");
  await raw.execute("UPDATE user_profiles SET tenant_id = 'tenant-oasis' WHERE id = 'p-other'");
  assert.equal((await get(otherLink.secret)).status, 200, "an active member's link works");
  await raw.execute("ALTER TABLE user_profiles RENAME TO user_profiles_offline");
  const unreadable = await get(otherLink.secret);
  await raw.execute("ALTER TABLE user_profiles_offline RENAME TO user_profiles");
  assert.equal(unreadable.status, 503, "an unreadable roster never serves the feed");
  assert.match(unreadable.headers.get("cache-control") ?? "", /no-store/);
  // Membership end revokes every live link of the person in that workspace, and only there.
  const elsewhere = await tokens.rotateFeedToken({ tenantId: "tenant-elsewhere", userId: "user-other" });
  assert.deepEqual(await tokens.revokeMemberFeedTokens("tenant-oasis", ["user-other", "user-other"]), { revoked: 1 });
  assert.equal(await tokens.resolveFeedSecret(otherLink.secret), null);
  assert.deepEqual(await tokens.resolveFeedSecret(elsewhere.secret), { tenantId: "tenant-elsewhere", userId: "user-other" }, "another workspace's link is not touched");
  assert.deepEqual(await tokens.revokeMemberFeedTokens("tenant-oasis", ["user-other"]), { revoked: 0 }, "idempotent");
  assert.deepEqual(await tokens.revokeMemberFeedTokens("tenant-oasis", []), { revoked: 0 });
  await raw.execute("ALTER TABLE calendar_feed_tokens RENAME TO calendar_feed_tokens_offline");
  assert.deepEqual(await tokens.revokeMemberFeedTokens("tenant-oasis", ["user-cc"]), { revoked: 0 }, "no feed table yet: no links to revoke");
  await raw.execute("ALTER TABLE calendar_feed_tokens_offline RENAME TO calendar_feed_tokens");
  delete process.env.OASIS_CALENDAR_FEED;

  // 3. The Google import.
  const { planGoogleImport, googleEventToInput, googleImportEventId } = await import("../lib/calendar/google-import");
  const { applyGoogleImport } = await import("../lib/calendar/google-import-apply");
  const self = "conaugh@oasisai.work";
  const future = new Date(Date.now() + 10 * 86_400_000);
  const day = future.toISOString().slice(0, 10);
  const g = [
    { id: "g-timed", status: "confirmed", summary: "Client call", start: { dateTime: `${day}T10:00:00-05:00`, timeZone: "America/Toronto" }, end: { dateTime: `${day}T11:00:00-05:00`, timeZone: "America/Toronto" }, attendees: [{ email: self, self: true, responseStatus: "accepted" }, { email: "Client@Example.com", responseStatus: "needsAction" }], reminders: { useDefault: true } },
    { id: "g-berlin", status: "confirmed", summary: "Berlin sync", start: { dateTime: `${day}T16:00:00+01:00`, timeZone: "Europe/Berlin" }, end: { dateTime: `${day}T17:00:00+01:00`, timeZone: "Europe/Berlin" }, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] } },
    { id: "g-series", status: "confirmed", summary: "Deep work", start: { dateTime: "2026-09-01T09:00:00-04:00", timeZone: "America/Toronto" }, end: { dateTime: "2026-09-01T11:00:00-04:00", timeZone: "America/Toronto" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"], reminders: { useDefault: true } },
    { id: "g-free", status: "confirmed", summary: "Optional webinar", transparency: "transparent", start: { dateTime: `${day}T13:00:00-05:00` }, end: { dateTime: `${day}T14:00:00-05:00` } },
    { id: "g-declined", status: "confirmed", summary: "Declined invite", organizer: { email: "x@vendor.example" }, attendees: [{ email: self, self: true, responseStatus: "declined" }], start: { dateTime: `${day}T15:00:00-05:00` }, end: { dateTime: `${day}T15:30:00-05:00` } },
    { id: "g-cancelled", status: "cancelled", start: { dateTime: `${day}T08:00:00-05:00` }, end: { dateTime: `${day}T09:00:00-05:00` } },
    { id: "g-instance", status: "confirmed", recurringEventId: "g-series", start: { dateTime: `${day}T08:00:00-05:00` }, end: { dateTime: `${day}T09:00:00-05:00` } },
    { id: "g-odd-rule", status: "confirmed", summary: "Odd", start: { dateTime: `${day}T08:00:00-05:00` }, end: { dateTime: `${day}T09:00:00-05:00` }, recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=-1"] },
    { id: "g-past", status: "confirmed", summary: "Old meeting", start: { dateTime: "2025-01-10T10:00:00-05:00" }, end: { dateTime: "2025-01-10T11:00:00-05:00" } },
    { id: "g-allday", status: "confirmed", summary: "Trip", start: { date: day }, end: { date: new Date(future.getTime() + 2 * 86_400_000).toISOString().slice(0, 10) } },
    { id: "g-booked", status: "confirmed", summary: "Founder audit (already mirrored)", start: { dateTime: `${day}T12:00:00-05:00` }, end: { dateTime: `${day}T12:45:00-05:00` } },
  ];
  const mapped = (id: string) => googleEventToInput(g.find((e) => e.id === id)!, "cal-x", self);
  const timed = mapped("g-timed");
  assert.ok(timed.ok);
  if (timed.ok) {
    assert.equal(timed.input.start, new Date(`${day}T15:00:00Z`).toISOString(), "kept as a UTC instant");
    assert.deepEqual(timed.input.guests, [self, "client@example.com"], "guests recorded, lower-cased");
    assert.deepEqual(timed.input.reminders, [10], "the calendar's default reminder");
    assert.equal(timed.input.busy, true);
  }
  const berlin = mapped("g-berlin");
  assert.ok(berlin.ok && berlin.input.timeZone === "Europe/Berlin" && berlin.input.reminders[0] === 30);
  const series = mapped("g-series");
  assert.ok(series.ok && series.input.recurrence?.freq === "WEEKLY");
  if (series.ok) assert.deepEqual(series.input.recurrence?.byWeekday, [1, 2, 3, 4, 5]);
  assert.ok(mapped("g-free").ok && (mapped("g-free") as { input: { busy: boolean } }).input.busy === false, "transparent = free");
  assert.ok(mapped("g-declined").ok && (mapped("g-declined") as { input: { busy: boolean } }).input.busy === false, "declined by CC = free");
  assert.deepEqual(mapped("g-cancelled"), { ok: false, googleId: "g-cancelled", reason: "cancelled" });
  assert.deepEqual(mapped("g-instance"), { ok: false, googleId: "g-instance", reason: "instance_without_series" });
  assert.deepEqual(mapped("g-odd-rule"), { ok: false, googleId: "g-odd-rule", reason: "recurrence_unsupported" }, "never approximated");
  const allDay = mapped("g-allday");
  assert.ok(allDay.ok && allDay.input.allDay && allDay.input.start === day);

  const plan = planGoogleImport(g, { owner: cc, calendarId: "cal-x", selfEmail: self, cutoff: new Date() });
  assert.equal(plan.skipped.ended_before_cutoff, 1, "the past is left out by default");
  assert.equal(plan.rows.length, 7);
  assert.equal(planGoogleImport(g, { owner: cc, calendarId: "cal-x", selfEmail: self, cutoff: null }).rows.length, 8, "--include-past keeps it");
  assert.equal(googleImportEventId(cc, "g-timed"), googleImportEventId(cc, "g-timed"), "ids are stable");
  assert.notEqual(googleImportEventId(cc, "g-timed"), googleImportEventId(other, "g-timed"), "and per owner");

  // A booked call that already has its Schedule copy.
  await raw.execute({
    sql: "INSERT INTO calendar_events (id,tenant_id,user_id,calendar_id,title,start_at,end_at,time_zone,provider,provider_event_id,created_at,updated_at) VALUES ('mirror-1',?,?,?,?,?,?,?,?,?,?,?)",
    args: [cc.tenantId, cc.userId, ccCal.id, "Founder audit", `${day}T17:00:00.000Z`, `${day}T17:45:00.000Z`, "America/Toronto", "google_calendar", "g-booked", "now", "now"],
  });
  const count = async () => Number((await raw.execute({ sql: "SELECT COUNT(*) AS n FROM calendar_events WHERE tenant_id=? AND user_id=?", args: [cc.tenantId, cc.userId] })).rows[0].n);
  const before = await count();
  const dry = await applyGoogleImport(cc, g, { selfEmail: self, cutoff: new Date(), dryRun: true });
  assert.equal(await count(), before, "the dry run writes nothing");
  assert.equal(dry.inserted, 6);
  assert.equal(dry.alreadyOnSchedule, 1);
  assert.equal((await store.listCalendars(cc)).some((c) => c.name === "Imported from Google"), false, "not even the calendar");
  const applied = await applyGoogleImport(cc, g, { selfEmail: self, cutoff: new Date(), dryRun: false });
  assert.equal(applied.inserted, 6);
  assert.equal(await count(), before + 6);
  const importCal = (await store.listCalendars(cc)).find((c) => c.name === "Imported from Google");
  assert.ok(importCal && importCal.id === applied.calendarId, "its own calendar");
  const again = await applyGoogleImport(cc, g, { selfEmail: self, cutoff: new Date(), dryRun: false });
  assert.equal(again.inserted, 0, "a second run adds nothing");
  assert.equal(again.alreadyImported, 6);
  assert.equal(await count(), before + 6);
  // An event CC edited after the import is never overwritten by a re-run.
  const editedId = googleImportEventId(cc, "g-timed");
  await raw.execute({ sql: "UPDATE calendar_events SET title='Renamed by CC' WHERE id=?", args: [editedId] });
  await applyGoogleImport(cc, g, { selfEmail: self, cutoff: new Date(), dryRun: false });
  const kept = await raw.execute({ sql: "SELECT title, provider, provider_event_id FROM calendar_events WHERE id=?", args: [editedId] });
  assert.equal(String(kept.rows[0].title), "Renamed by CC");
  assert.equal(String(kept.rows[0].provider), "google_import");
  assert.equal(String(kept.rows[0].provider_event_id), "g-timed");
  // The imported series reads back through the store and expands.
  const { events } = await store.listEvents(cc);
  const deep = events.find((e) => e.title === "Deep work");
  assert.ok(deep?.recurrence && deep.busy);

  console.log("calendar-feed: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
