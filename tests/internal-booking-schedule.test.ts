/**
 * The booking agent's Schedule route (lib/booking/agent-schedule.ts): Bravo's calendar verbs (list / create / delete)
 * on the organizer's own Schedule, so Bravo stops calling Google Calendar. Every dependency is a fake, so each path
 * runs without Turso or Oasis Meet:
 *   - unsigned or wrongly signed calls are refused before anything is read;
 *   - list expands repeating series inside the window and caps the answer;
 *   - create is idempotent on request_id (a repeat makes nothing), makes a Meet room only when asked, stores
 *     nothing when the room cannot be made, and drops its room when a concurrent create won;
 *   - delete removes only events this route made, with their room; anything else answers deleted:false.
 * Run: node --conditions=react-server --import tsx tests/internal-booking-schedule.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  bravoScheduleEventId,
  handleAgentSchedule,
  type AgentScheduleDeps,
  type BravoScheduleRow,
  type ScheduleOwner,
} from "../lib/booking/agent-schedule";
import type { EventRecord } from "../lib/calendar/types";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-03T15:00:00.000Z");
const TENANT = "ef8d389e-3f15-43f2-ae00-3660f69a1452";
const OWNER: ScheduleOwner = { tenantId: TENANT, userId: "cc", calendarId: "meetings" };
const MEET = "https://oasisai.work/meet/abc-defg-hjk";

function signed(body: unknown, opts: { secret?: string; producer?: string; ts?: number; unsigned?: boolean } = {}): Request {
  const raw = JSON.stringify(body);
  const ts = String(opts.ts ?? Math.floor(NOW.getTime() / 1000));
  const sig = createHmac("sha256", opts.secret ?? SECRET).update(`${ts}.${raw}`).digest("hex");
  const headers: Record<string, string> = { "content-type": "application/json", "x-booking-producer": opts.producer ?? "bea", "x-booking-timestamp": ts };
  if (!opts.unsigned) headers["x-booking-signature"] = sig;
  return new Request("https://oasisai.work/api/internal/booking/schedule", { method: "POST", headers, body: raw });
}

function event(over: Partial<EventRecord>): EventRecord {
  return {
    id: "e1", calendarId: "meetings", title: "Event", description: "", location: "", allDay: false,
    start: "2026-12-04T15:00:00.000Z", end: "2026-12-04T16:00:00.000Z", timeZone: "America/Toronto", recurrence: null,
    exdates: [], recurringEventId: null, originalStart: null, color: null, reminders: [], guests: [], busy: true,
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
  };
}

type World = {
  deps: AgentScheduleDeps;
  rows: Map<string, BravoScheduleRow>;
  others: EventRecord[];
  rooms: Array<{ id: string; removed: boolean }>;
  reads: number;
  roomReady: boolean;
  conflictOnce: boolean;
};

function world(): World {
  const w: World = { rows: new Map(), others: [], rooms: [], reads: 0, roomReady: true, conflictOnce: false } as World;
  const asEvent = (row: BravoScheduleRow): EventRecord => event({
    id: row.id, title: row.title, description: row.description, location: row.location, start: row.start_at, end: row.end_at,
    timeZone: row.time_zone, guests: JSON.parse(row.guests) as string[],
  });
  w.deps = {
    env: { BOOKING_AGENT_SECRET_BEA: SECRET },
    now: () => NOW,
    owner: async (tenantId) => {
      w.reads++;
      assert.equal(tenantId, TENANT);
      return OWNER;
    },
    listBetween: async () => ({ events: [...w.others, ...[...w.rows.values()].map(asEvent)], truncated: false }),
    findBravoEvent: async (_owner, id) => {
      const row = w.rows.get(id);
      return row ? { event: asEvent(row), roomId: row.provider_event_id } : null;
    },
    insertBravoEvent: async (row) => {
      if (w.conflictOnce) {
        w.conflictOnce = false;
        w.rows.set(row.id, { ...row, title: "made by the other request", provider_event_id: null });
        return "conflict";
      }
      if (w.rows.has(row.id)) return "conflict";
      w.rows.set(row.id, row);
      return "inserted";
    },
    deleteBravoEvent: async (_owner, id) => w.rows.delete(id),
    meetRooms: {
      ready: () => w.roomReady,
      create: async () => {
        const room = { id: `room${w.rooms.length + 1}`, removed: false };
        w.rooms.push(room);
        return { id: room.id, url: MEET, recorded: false };
      },
      find: async () => null,
      reschedule: async () => true,
      remove: async (_tenant, roomId) => {
        const room = w.rooms.find((r) => r.id === roomId);
        if (room) room.removed = true;
      },
    },
  };
  return w;
}

async function call(w: World, body: unknown, opts?: { secret?: string; producer?: string; ts?: number; unsigned?: boolean }) {
  const res = await handleAgentSchedule(signed(body, opts), w.deps);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const CREATE = {
  action: "create", request_id: "bdc-abc", title: "Discovery call", start: "2026-12-04T19:00:00.000Z",
  end: "2026-12-04T19:30:00.000Z", time_zone: "America/Toronto", description: "Lead: Jo", guests: ["Lead@X.com"], meet: true,
};

async function main() {
  // ── auth comes first
  {
    const w = world();
    let r = await call(w, { action: "list" }, { secret: "x".repeat(40) });
    assert.equal(r.status, 401);
    r = await call(w, { action: "list" }, { producer: "maven" });
    assert.equal(r.status, 401);
    r = await call(w, { action: "list" }, { unsigned: true });
    assert.equal(r.status, 401);
    r = await call(w, { action: "list" }, { ts: Math.floor(NOW.getTime() / 1000) - 3600 });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "stale_timestamp");
    assert.equal(w.reads, 0, "nothing is read before the signature passes");
    r = await call(w, { action: "drop" });
    assert.equal(r.status, 422);
    assert.equal(r.body.field, "action");
  }

  // ── list: one-offs and an expanded weekly series, inside the window, capped
  {
    const w = world();
    w.others.push(event({ id: "one", title: "Client call", location: MEET, start: "2026-12-04T15:00:00.000Z", end: "2026-12-04T15:30:00.000Z" }));
    w.others.push(event({ id: "old", title: "Past", start: "2026-11-01T15:00:00.000Z", end: "2026-11-01T16:00:00.000Z" }));
    w.others.push(event({ id: "gym", title: "Gym", start: "2026-12-01T12:00:00.000Z", end: "2026-12-01T13:00:00.000Z", recurrence: { freq: "DAILY", interval: 1 } }));
    w.others.push(event({ id: "day", title: "Conference", allDay: true, start: "2026-12-05", end: "2026-12-06" }));
    let r = await call(w, { action: "list", to: "2026-12-06T00:00:00.000Z", limit: 10 });
    assert.equal(r.status, 200);
    const titles = (r.body.events as Array<Record<string, any>>).map((e) => `${e.title}@${e.start}`);
    assert.deepEqual(titles, [
      "Client call@2026-12-04T15:00:00.000Z",
      "Gym@2026-12-04T12:00:00.000Z",
      "Conference@2026-12-05",
      "Gym@2026-12-05T12:00:00.000Z",
    ].sort((a, b) => a.split("@")[1].localeCompare(b.split("@")[1])));
    const call1 = (r.body.events as Array<Record<string, any>>).find((e) => e.id === "one")!;
    assert.equal(call1.meet_url, MEET);
    const gym = (r.body.events as Array<Record<string, any>>).find((e) => e.id === "gym")!;
    assert.equal(gym.recurring, true);
    assert.match(gym.key, /^gym@/);
    r = await call(w, { action: "list", to: "2026-12-06T00:00:00.000Z", limit: 2 });
    assert.equal(r.body.events.length, 2);
    assert.equal(r.body.truncated, true);
    for (const bad of [{ limit: 0 }, { limit: 251 }, { from: "yesterday" }, { from: "2026-12-04T00:00:00" }, { to: "2026-12-01T00:00:00.000Z" }, { to: "2028-12-01T00:00:00.000Z" }]) {
      r = await call(w, { action: "list", ...bad });
      assert.equal(r.status, 422, JSON.stringify(bad));
    }
  }

  // ── create: a room, a row, the view; a repeat makes nothing
  {
    const w = world();
    let r = await call(w, CREATE);
    assert.equal(r.status, 200);
    assert.equal(r.body.replayed, false);
    const id = bravoScheduleEventId(TENANT, "bdc-abc");
    assert.equal(r.body.event.id, id);
    assert.equal(r.body.event.meet_url, MEET);
    assert.deepEqual(r.body.event.guests, ["lead@x.com"]);
    const row = w.rows.get(id)!;
    assert.equal(row.provider, "bravo");
    assert.equal(row.provider_event_id, "room1");
    assert.equal(row.calendar_id, "meetings");
    assert.equal(row.user_id, "cc");
    r = await call(w, CREATE);
    assert.equal(r.body.replayed, true);
    assert.equal(w.rooms.length, 1, "a repeat makes no second room");
    assert.equal(w.rows.size, 1);
  }

  // ── create without meet makes no room; validation refuses before anything is made
  {
    const w = world();
    const r = await call(w, { ...CREATE, request_id: "plain", meet: false });
    assert.equal(r.body.event.meet_url, null);
    assert.equal(w.rooms.length, 0);
    for (const [field, bad] of [
      ["request_id", { request_id: "has space" }],
      ["title", { title: "" }],
      ["start", { start: "tomorrow" }],
      ["end", { end: "2026-12-04T18:00:00.000Z" }],
      ["end", { end: "2026-12-06T19:00:00.000Z" }],
      ["time_zone", { time_zone: "Mars/Olympus" }],
      ["time_zone", { time_zone: 5 }],
      ["start", { start: "2026-12-04T14:00:00" }],
      ["end", { end: "2026-12-04T19:30:00" }],
      ["guests", { guests: ["not-an-email"] }],
      ["guests", { guests: Array.from({ length: 21 }, (_, i) => `g${i}@x.com`) }],
      ["meet", { meet: "yes" }],
    ] as const) {
      const res = await call(w, { ...CREATE, request_id: `v-${field}`, ...bad });
      assert.equal(res.status, 422, JSON.stringify(bad));
      assert.equal(res.body.field, field);
    }
    assert.equal(w.rooms.length, 0);
  }

  // ── no room, nothing stored
  {
    const w = world();
    w.roomReady = false;
    const r = await call(w, CREATE);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "meet_unavailable");
    assert.equal(w.rows.size, 0);
    const none = world();
    delete none.deps.meetRooms;
    assert.equal((await call(none, CREATE)).status, 503);
  }

  // ── a concurrent create won: answer its event, drop our room
  {
    const w = world();
    w.conflictOnce = true;
    const r = await call(w, CREATE);
    assert.equal(r.status, 200);
    assert.equal(r.body.replayed, true);
    assert.equal(r.body.event.title, "made by the other request");
    assert.equal(w.rooms[0].removed, true);
  }

  // ── a failed insert drops the room it made
  {
    const w = world();
    w.deps.insertBravoEvent = async () => {
      throw new Error("schedule_write_failed:disk");
    };
    await assert.rejects(() => handleAgentSchedule(signed(CREATE), w.deps), /schedule_write_failed/);
    assert.equal(w.rooms[0].removed, true);
  }

  // ── delete: ours with its room; anything else is deleted:false
  {
    const w = world();
    await call(w, CREATE);
    const id = bravoScheduleEventId(TENANT, "bdc-abc");
    let r = await call(w, { action: "delete", id });
    assert.deepEqual(r.body, { ok: true, deleted: true, room_removed: true });
    assert.equal(w.rows.size, 0);
    r = await call(w, { action: "delete", id });
    assert.deepEqual(r.body, { ok: true, deleted: false });
    w.others.push(event({ id: "11111111-2222-5333-a444-555555555555" }));
    r = await call(w, { action: "delete", id: "11111111-2222-5333-a444-555555555555" });
    assert.equal(r.body.deleted, false, "an event this route did not make is never removed");
    r = await call(w, { action: "delete", id: "routine-1" });
    assert.equal(r.status, 422);
  }

  // ── a room that cannot be removed keeps its event, so the delete can be retried
  {
    const w = world();
    await call(w, CREATE);
    const id = bravoScheduleEventId(TENANT, "bdc-abc");
    w.deps.meetRooms!.remove = async () => {
      throw new Error("recording_not_deleted");
    };
    const r = await call(w, { action: "delete", id });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "meet_room_not_removed");
    assert.equal(w.rows.size, 1);
  }

  await liveDepsAgainstLibsql();
  console.log("internal-booking-schedule: ok");
}

/** The live deps' own queries, on a real in-memory libSQL database with the calendar_events schema. */
async function liveDepsAgainstLibsql() {
  const { createClient } = await import("@libsql/client");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createTursoPostgrest } = await import("../lib/turso-postgrest");
  const { liveAgentScheduleDeps } = await import("../lib/booking/agent-schedule-deps");
  const client = createClient({ url: ":memory:" });
  const migrations = join(__dirname, "..", "database", "turso");
  const create = readFileSync(join(migrations, "186_calendar.turso.sql"), "utf8").match(/CREATE TABLE IF NOT EXISTS calendar_events \([\s\S]*?\);/);
  assert.ok(create, "migration 186 defines calendar_events");
  await client.execute(create[0]);
  for (const column of ["lead_id", "appointment_id", "provider", "provider_event_id"]) {
    await client.execute(`ALTER TABLE calendar_events ADD COLUMN ${column} TEXT`);
  }
  const deps = liveAgentScheduleDeps(createTursoPostgrest(client) as never, undefined as never);
  const row = (id: string, over: Partial<BravoScheduleRow> = {}): BravoScheduleRow => ({
    id, tenant_id: TENANT, user_id: "cc", calendar_id: "meetings", title: "T", description: "", location: MEET, all_day: 0,
    start_at: "2026-12-04T19:00:00.000Z", end_at: "2026-12-04T19:30:00.000Z", time_zone: "America/Toronto", recurrence: null,
    exdates: "[]", recurring_event_id: null, original_start: null, color: null, reminders: "[10]", guests: "[]", busy: 1,
    lead_id: null, appointment_id: null, provider: "bravo", provider_event_id: "room9", created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), ...over,
  });
  const ours = "11111111-2222-5333-a444-000000000001";
  assert.equal(await deps.insertBravoEvent(row(ours)), "inserted");
  assert.equal(await deps.insertBravoEvent(row(ours)), "conflict");
  await assert.rejects(() => deps.insertBravoEvent(row("11111111-2222-5333-a444-000000000002", { start_at: null as never })), /schedule_write_failed/);
  const found = await deps.findBravoEvent(OWNER, ours);
  assert.equal(found?.roomId, "room9");
  assert.equal(found?.event.location, MEET);
  // Someone else's rows: another provider, another user, another workspace. None is found or deleted.
  const mirror = "11111111-2222-5333-a444-000000000003";
  await client.execute({ sql: "INSERT INTO calendar_events (id, tenant_id, user_id, calendar_id, start_at, end_at, time_zone, created_at, updated_at, provider) VALUES (?, ?, 'cc', 'meetings', '2026-12-04T19:00:00.000Z', '2026-12-04T19:30:00.000Z', 'UTC', 'x', 'x', 'google_calendar')", args: [mirror, TENANT] });
  assert.equal(await deps.findBravoEvent(OWNER, mirror), null);
  await deps.deleteBravoEvent(OWNER, mirror);
  assert.equal(await deps.findBravoEvent({ ...OWNER, userId: "adon" }, ours), null);
  assert.equal(await deps.findBravoEvent({ ...OWNER, tenantId: "other" }, ours), null);
  await deps.deleteBravoEvent({ ...OWNER, tenantId: "other" }, ours);
  const left = await client.execute("SELECT id FROM calendar_events ORDER BY id");
  assert.deepEqual(left.rows.map((r) => String(r.id)), [ours, mirror]);
  assert.equal(await deps.deleteBravoEvent(OWNER, ours), true);
  const after = await client.execute("SELECT id FROM calendar_events ORDER BY id");
  assert.deepEqual(after.rows.map((r) => String(r.id)), [mirror]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
