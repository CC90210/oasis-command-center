/**
 * lib/booking/agent-schedule.ts - Bravo's calendar verbs on the organizer's own Schedule, so Bravo (BEA
 * scripts/integrations/google_tool.py `calendar list | create | delete`) stops calling Google Calendar once CC
 * cancels Google Workspace (December 2026). BEA switches to it with BRAVO_CALENDAR_PROVIDER=oasis.
 *
 * POST /api/internal/booking/schedule, signed exactly like the other booking agent routes (lib/booking/agent-auth.ts:
 * producer bea, BOOKING_AGENT_SECRET_BEA, 5-minute window), so it acts for the OASIS workspace only. The Schedule it
 * reads and writes is the booking organizer's (CC's), on the calendar his booking settings name ("Meetings"), else
 * his default calendar.
 *
 *   {"action":"list","from"?,"to"?,"limit"?}
 *       Every occurrence between from (default now) and to (default 60 days on), repeating series expanded, at most
 *       `limit` (default 50, at most 250) -> {"ok":true,"events":[view],"truncated":bool}
 *   {"action":"create","request_id","title","start","end","time_zone"?,"description"?,"guests"?,"meet"?}
 *       One event on the Schedule; with "meet":true it gets its own Oasis Meet room (made first; with no room
 *       nothing is stored: 503 meet_unavailable). Idempotent on request_id: the event id is derived from it, so a
 *       repeat answers the event already made ("replayed":true) and makes nothing.
 *       -> {"ok":true,"replayed":bool,"event":view}
 *   {"action":"delete","id"}
 *       Only an event this route made (provider "bravo"); its Meet room goes with it. Unknown or someone else's
 *       event: {"ok":true,"deleted":false}, so a repeat is safe and nothing else on the Schedule can be removed here.
 *
 * Guests are recorded on the event and NOT emailed: invitations belong to the booking engine (/book and
 * /api/internal/booking/book), which has the consent, alert and pipeline steps a meeting with a prospect needs.
 *
 * view: {"id","key","title","start","end","all_day","time_zone","location","description","meet_url","guests",
 *        "busy","recurring","calendar_id"}. Timed start/end are UTC ISO instants; all-day are YYYY-MM-DD (end
 *        exclusive), as the Schedule stores them.
 */
import { createHash } from "node:crypto";
import type { EventRecord } from "@/lib/calendar/types";
import { expandOccurrences } from "@/lib/calendar/recurrence";
import { toDateKey } from "@/lib/calendar/dates";
import { authenticateBookingAgentRequest, bookingAgentJson, bookingAgentRefuse } from "./agent-auth";
import type { BookingMeetRooms } from "./meet-room";

export const BRAVO_SCHEDULE_PROVIDER = "bravo";
export const SCHEDULE_LIST_DEFAULT = 50;
export const SCHEDULE_LIST_MAX = 250;
export const SCHEDULE_DEFAULT_DAYS = 60;
export const SCHEDULE_RANGE_MAX_DAYS = 400;
export const SCHEDULE_EVENT_MAX_HOURS = 24;
export const SCHEDULE_GUESTS_MAX = 20;
const DAY_MS = 86_400_000;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@<>()",;:]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Whose Schedule this is: the booking organizer, and the calendar new events go on. */
export type ScheduleOwner = { tenantId: string; userId: string; calendarId: string };

/** The row a new event is stored as (calendar_events, the columns the booking mirror writes too). */
export type BravoScheduleRow = {
  id: string;
  tenant_id: string;
  user_id: string;
  calendar_id: string;
  title: string;
  description: string;
  location: string;
  all_day: 0;
  start_at: string;
  end_at: string;
  time_zone: string;
  recurrence: null;
  exdates: string;
  recurring_event_id: null;
  original_start: null;
  color: null;
  reminders: string;
  guests: string;
  busy: 1;
  lead_id: null;
  appointment_id: null;
  provider: typeof BRAVO_SCHEDULE_PROVIDER;
  provider_event_id: string | null;
  created_at: string;
  updated_at: string;
};

export type AgentScheduleDeps = {
  env: Record<string, string | undefined>;
  now: () => Date;
  owner: (tenantId: string) => Promise<ScheduleOwner>;
  listBetween: (owner: ScheduleOwner, from: string, to: string) => Promise<{ events: EventRecord[]; truncated: boolean }>;
  /** A row this route made (provider "bravo"), with its Meet room id; null for anything else. */
  findBravoEvent: (owner: ScheduleOwner, id: string) => Promise<{ event: EventRecord; roomId: string | null } | null>;
  /** "conflict" when the id is already taken (a concurrent create of the same request). */
  insertBravoEvent: (row: BravoScheduleRow) => Promise<"inserted" | "conflict">;
  deleteBravoEvent: (owner: ScheduleOwner, id: string) => Promise<boolean>;
  meetRooms?: BookingMeetRooms;
};

/** The event id for one request: stable, uuid-shaped like the booking mirror's ids. */
export function bravoScheduleEventId(tenantId: string, requestId: string): string {
  const d = createHash("sha256").update(`bravo-schedule:${tenantId}:${requestId}`, "utf8").digest("hex");
  return `${d.slice(0, 8)}-${d.slice(8, 12)}-5${d.slice(13, 16)}-a${d.slice(17, 20)}-${d.slice(20, 32)}`;
}

function meetUrlOf(location: string): string | null {
  const text = location.trim();
  return /^https:\/\/\S+$/.test(text) && (/\/meet\/[a-z0-9-]+\/?$/i.test(text) || /^https:\/\/meet\.google\.com\//.test(text)) ? text : null;
}

export function scheduleView(event: EventRecord, occurrence?: { key: string; start: Date; end: Date; recurring: boolean }) {
  const allDay = event.allDay;
  const start = occurrence ? (allDay ? toDateKey(occurrence.start) : occurrence.start.toISOString()) : event.start;
  const end = occurrence ? (allDay ? toDateKey(occurrence.end) : occurrence.end.toISOString()) : event.end;
  return {
    id: event.recurringEventId || event.id,
    key: occurrence?.key ?? event.id,
    title: event.title,
    start,
    end,
    all_day: allDay,
    time_zone: event.timeZone,
    location: event.location,
    description: event.description.slice(0, 2000),
    meet_url: meetUrlOf(event.location || ""),
    guests: event.guests,
    busy: event.busy,
    recurring: occurrence?.recurring ?? Boolean(event.recurrence),
    calendar_id: event.calendarId,
  };
}

function text(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const clean = value.replace(CONTROL, " ").trim();
  return clean.length <= max ? clean : null;
}

/** An instant with its offset (Z or ±hh:mm), as the Schedule stores them. A wall time without one is refused:
 * Date.parse would read it in the server's zone (UTC on Workers) and move the event by hours without a word. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function instant(value: unknown): number | null {
  if (typeof value !== "string" || !INSTANT.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

async function list(body: Record<string, unknown>, owner: ScheduleOwner, deps: AgentScheduleDeps): Promise<Response> {
  const now = deps.now().getTime();
  const from = body.from === undefined ? now : instant(body.from);
  const to = body.to === undefined ? (from ?? now) + SCHEDULE_DEFAULT_DAYS * DAY_MS : instant(body.to);
  if (from === null) return bookingAgentRefuse(422, "invalid_payload", { field: "from" });
  if (to === null || to <= from || to - from > SCHEDULE_RANGE_MAX_DAYS * DAY_MS) return bookingAgentRefuse(422, "invalid_payload", { field: "to" });
  const limit = body.limit === undefined ? SCHEDULE_LIST_DEFAULT : Number(body.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > SCHEDULE_LIST_MAX) return bookingAgentRefuse(422, "invalid_payload", { field: "limit" });
  // The store compares bounds as text (UTC instants and YYYY-MM-DD dates), so widen by a day each side.
  const rows = await deps.listBetween(owner, new Date(from - DAY_MS).toISOString(), new Date(to + DAY_MS).toISOString());
  const occurrences = expandOccurrences(rows.events, new Date(from), new Date(to));
  const events = occurrences.slice(0, limit).map((o) => scheduleView(o.event, { key: o.key, start: o.start, end: o.end, recurring: Boolean(o.master) }));
  return bookingAgentJson(200, { ok: true, events, truncated: rows.truncated || occurrences.length > limit });
}

async function create(body: Record<string, unknown>, owner: ScheduleOwner, deps: AgentScheduleDeps): Promise<Response> {
  const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
  if (!REQUEST_ID.test(requestId)) return bookingAgentRefuse(422, "invalid_payload", { field: "request_id" });
  const title = text(body.title, 200);
  if (!title) return bookingAgentRefuse(422, "invalid_payload", { field: "title" });
  const start = instant(body.start);
  const end = instant(body.end);
  if (start === null) return bookingAgentRefuse(422, "invalid_payload", { field: "start" });
  if (end === null || end <= start || end - start > SCHEDULE_EVENT_MAX_HOURS * 3_600_000) return bookingAgentRefuse(422, "invalid_payload", { field: "end" });
  const zoneText = body.time_zone === undefined ? "" : text(body.time_zone, 64);
  if (zoneText === null) return bookingAgentRefuse(422, "invalid_payload", { field: "time_zone" });
  const zone = zoneText || "America/Toronto";
  if (!validZone(zone)) return bookingAgentRefuse(422, "invalid_payload", { field: "time_zone" });
  const description = text(body.description, 3000);
  if (description === null) return bookingAgentRefuse(422, "invalid_payload", { field: "description" });
  const rawGuests = body.guests === undefined ? [] : body.guests;
  if (!Array.isArray(rawGuests) || rawGuests.length > SCHEDULE_GUESTS_MAX) return bookingAgentRefuse(422, "invalid_payload", { field: "guests" });
  const guests = [...new Set(rawGuests.map((g) => (typeof g === "string" ? g.trim().toLowerCase() : "")))];
  if (guests.some((g) => !EMAIL.test(g))) return bookingAgentRefuse(422, "invalid_payload", { field: "guests" });
  if (body.meet !== undefined && typeof body.meet !== "boolean") return bookingAgentRefuse(422, "invalid_payload", { field: "meet" });
  const wantsRoom = body.meet === true;

  const id = bravoScheduleEventId(owner.tenantId, requestId);
  const existing = await deps.findBravoEvent(owner, id);
  if (existing) return bookingAgentJson(200, { ok: true, replayed: true, event: scheduleView(existing.event) });

  let room: { id: string; url: string } | null = null;
  if (wantsRoom) {
    if (!deps.meetRooms || !deps.meetRooms.ready()) return bookingAgentRefuse(503, "meet_unavailable");
    room = await deps.meetRooms.create({ tenantId: owner.tenantId, hostUserId: owner.userId, leadId: null, startsAt: new Date(start).toISOString(), title });
  }
  const now = deps.now().toISOString();
  const row: BravoScheduleRow = {
    id,
    tenant_id: owner.tenantId,
    user_id: owner.userId,
    calendar_id: owner.calendarId,
    title,
    description,
    location: room?.url ?? "",
    all_day: 0,
    start_at: new Date(start).toISOString(),
    end_at: new Date(end).toISOString(),
    time_zone: zone,
    recurrence: null,
    exdates: "[]",
    recurring_event_id: null,
    original_start: null,
    color: null,
    reminders: "[10]",
    guests: JSON.stringify(guests),
    busy: 1,
    lead_id: null,
    appointment_id: null,
    provider: BRAVO_SCHEDULE_PROVIDER,
    provider_event_id: room?.id ?? null,
    created_at: now,
    updated_at: now,
  };
  let outcome: "inserted" | "conflict";
  try {
    outcome = await deps.insertBravoEvent(row);
  } catch (error) {
    if (room) await removeRoom(deps, owner, room.id);
    throw error;
  }
  if (outcome === "conflict") {
    // A concurrent create of the same request won: answer its event, and drop the room made here for nothing.
    if (room) await removeRoom(deps, owner, room.id);
    const winner = await deps.findBravoEvent(owner, id);
    if (!winner) return bookingAgentRefuse(409, "event_id_taken");
    return bookingAgentJson(200, { ok: true, replayed: true, event: scheduleView(winner.event) });
  }
  const event: EventRecord = {
    id,
    calendarId: owner.calendarId,
    title,
    description,
    location: row.location,
    allDay: false,
    start: row.start_at,
    end: row.end_at,
    timeZone: zone,
    recurrence: null,
    exdates: [],
    recurringEventId: null,
    originalStart: null,
    color: null,
    reminders: [10],
    guests,
    busy: true,
    createdAt: now,
    updatedAt: now,
  };
  return bookingAgentJson(200, { ok: true, replayed: false, event: scheduleView(event) });
}

async function removeRoom(deps: AgentScheduleDeps, owner: ScheduleOwner, roomId: string): Promise<boolean> {
  try {
    await deps.meetRooms?.remove(owner.tenantId, roomId, owner.userId);
    return Boolean(deps.meetRooms);
  } catch (error) {
    console.error("[booking-agent.schedule] meet room not removed", error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function remove(body: Record<string, unknown>, owner: ScheduleOwner, deps: AgentScheduleDeps): Promise<Response> {
  const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
  if (!EVENT_ID.test(id)) return bookingAgentRefuse(422, "invalid_payload", { field: "id" });
  const found = await deps.findBravoEvent(owner, id);
  if (!found) return bookingAgentJson(200, { ok: true, deleted: false });
  const roomRemoved = found.roomId ? await removeRoom(deps, owner, found.roomId) : null;
  // The event row is the only link to its room: while the room (and any recording) cannot be removed, the event
  // stays, so a retry can finish the job instead of leaving a room nobody can find.
  if (roomRemoved === false) return bookingAgentRefuse(503, "meet_room_not_removed");
  const deleted = await deps.deleteBravoEvent(owner, id);
  return bookingAgentJson(200, { ok: true, deleted, room_removed: roomRemoved });
}

export async function handleAgentSchedule(req: Request, deps: AgentScheduleDeps): Promise<Response> {
  const auth = await authenticateBookingAgentRequest(req, deps.env, deps.now());
  if (!auth.ok) return auth.response;
  const action = String(auth.body.action ?? "");
  if (!["list", "create", "delete"].includes(action)) return bookingAgentRefuse(422, "invalid_payload", { field: "action" });
  const owner = await deps.owner(auth.tenantId);
  if (action === "list") return list(auth.body, owner, deps);
  if (action === "create") return create(auth.body, owner, deps);
  return remove(auth.body, owner, deps);
}
