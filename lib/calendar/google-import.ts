/**
 * Google Calendar export -> the Schedule (migration 186), for CC leaving
 * Google Workspace. The export is the Calendar API's own event JSON (one array
 * per calendar, written 2026-12-03 to OASIS-Mail-Archive\gmail-export\
 * conaugh@oasisai.work\calendar\conaugh@oasisai.work.json).
 *
 * MAPPING (googleEventToInput, pure):
 *   - timed events keep their instants (stored UTC) and their own zone; all-day
 *     events keep their dates (end exclusive, as both sides use);
 *   - RRULE FREQ/INTERVAL/BYDAY/BYMONTHDAY/UNTIL/COUNT map onto the Schedule's
 *     Recurrence; anything it cannot express (BYSETPOS, several months, RDATE,
 *     an hourly rule ...) is SKIPPED and reported, never approximated;
 *   - EXDATE lines become the series' exdates;
 *   - shown-as-free ("transparent") and events CC himself declined do not
 *     block time (busy=false), as Google's own free/busy treats them;
 *   - attendees become the Schedule's guests (recorded, never invited).
 *
 * WHAT IS LEFT OUT: cancelled events, single instances of a series that is
 * not in the export, and (by default) everything that ended before the cutoff:
 * the brief is the future. A booked call that already has its Schedule copy
 * (calendar_events.provider_event_id = the Google event id, written by
 * mirrorPublicBookingToSchedules) is left out too, so it is never doubled.
 *
 * IDEMPOTENT: each row's id is derived from the owner and the Google event id
 * (gcal-<sha256 prefix>), and rows are inserted only when absent, so a second
 * run adds nothing and never overwrites an event CC has edited since.
 */

import { createHash } from "node:crypto";
import { instantOf, isTimeZone, wallDateKey } from "./zone";
import { LIMITS, validateEventInput } from "./validate";
import type { EventInput, Recurrence } from "./types";

export const GOOGLE_IMPORT_PROVIDER = "google_import";
export const GOOGLE_IMPORT_CALENDAR_NAME = "Imported from Google";
export const GOOGLE_IMPORT_ID_PREFIX = "gcal-";
const DEFAULT_ZONE = "America/Toronto";
/** Google's default popup reminder when the event uses the calendar's defaults. */
const DEFAULT_REMINDERS = [10];

export type GoogleDateTime = { dateTime?: string; date?: string; timeZone?: string };
export type GoogleAttendee = { email?: string; self?: boolean; resource?: boolean; responseStatus?: string; organizer?: boolean };
export type GoogleEvent = {
  id?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: GoogleDateTime;
  end?: GoogleDateTime;
  recurrence?: string[];
  recurringEventId?: string;
  transparency?: string;
  attendees?: GoogleAttendee[];
  reminders?: { useDefault?: boolean; overrides?: Array<{ method?: string; minutes?: number }> };
  iCalUID?: string;
};

export type MappedGoogleEvent =
  | { ok: true; googleId: string; input: EventInput }
  | { ok: false; googleId: string; reason: string };

const WEEKDAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** RRULE + EXDATE lines to the Schedule's Recurrence, or a reason it cannot be expressed. */
export function recurrenceFromGoogle(
  lines: readonly string[],
  ctx: { timeZone: string; allDay: boolean; startDay: number },
): { ok: true; recurrence: Recurrence | null; exdates: string[] } | { ok: false; reason: string } {
  let rule: Recurrence | null = null;
  const exdates: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const upper = line.toUpperCase();
    if (upper.startsWith("EXDATE")) {
      const [head, values = ""] = line.split(/:(.*)/s);
      const tz = /TZID=([^;:]+)/i.exec(head)?.[1] ?? ctx.timeZone;
      for (const v of values.split(",").map((s) => s.trim()).filter(Boolean)) {
        const key = exdateKey(v, tz, ctx.allDay);
        if (!key) return { ok: false, reason: "exdate_unreadable" };
        exdates.push(key);
      }
      continue;
    }
    if (!upper.startsWith("RRULE:")) return { ok: false, reason: "recurrence_unsupported" };
    if (rule) return { ok: false, reason: "recurrence_unsupported" };
    const parts = new Map(
      line.slice(6).split(";").map((p) => {
        const [k, v = ""] = p.split("=");
        return [k.trim().toUpperCase(), v.trim().toUpperCase()] as const;
      }),
    );
    const freq = parts.get("FREQ");
    if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return { ok: false, reason: "recurrence_unsupported" };
    const known = new Set(["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "UNTIL", "COUNT", "WKST"]);
    for (const k of parts.keys()) if (!known.has(k)) return { ok: false, reason: "recurrence_unsupported" };
    const interval = parts.has("INTERVAL") ? Number(parts.get("INTERVAL")) : 1;
    if (!Number.isInteger(interval) || interval < 1 || interval > 99) return { ok: false, reason: "recurrence_unsupported" };
    const next: Recurrence = { freq, interval };
    const byday = parts.get("BYDAY");
    if (freq === "WEEKLY") {
      if (parts.has("BYMONTHDAY") || parts.has("BYMONTH")) return { ok: false, reason: "recurrence_unsupported" };
      if (byday) {
        const days = byday.split(",").map((d) => WEEKDAYS[d]);
        if (days.some((d) => d === undefined)) return { ok: false, reason: "recurrence_unsupported" };
        next.byWeekday = [...new Set(days)].sort((a, b) => a - b);
      }
    } else if (freq === "MONTHLY") {
      if (parts.has("BYMONTH")) return { ok: false, reason: "recurrence_unsupported" };
      if (byday) {
        const m = /^(-1|[1-4])(SU|MO|TU|WE|TH|FR|SA)$/.exec(byday);
        if (!m || WEEKDAYS[m[2]] !== ctx.startDay || parts.has("BYMONTHDAY")) return { ok: false, reason: "recurrence_unsupported" };
        next.monthlyMode = "nth";
        next.nth = Number(m[1]);
      } else {
        next.monthlyMode = "day";
      }
    } else if (byday || (freq === "DAILY" && (parts.has("BYMONTHDAY") || parts.has("BYMONTH")))) {
      return { ok: false, reason: "recurrence_unsupported" };
    }
    const until = parts.get("UNTIL");
    if (until) {
      const key = untilKey(until, ctx.timeZone);
      if (!key) return { ok: false, reason: "recurrence_unsupported" };
      next.until = key;
    }
    if (parts.has("COUNT")) {
      const count = Number(parts.get("COUNT"));
      if (!Number.isInteger(count) || count < 1 || count > 999 || next.until) return { ok: false, reason: "recurrence_unsupported" };
      next.count = count;
    }
    rule = next;
  }
  return { ok: true, recurrence: rule, exdates };
}

function untilKey(value: string, timeZone: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  if (!m) return null;
  // A UTC UNTIL is the last instant; the Schedule's `until` is the last local START date.
  if (m[7]) return wallDateKey(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])), timeZone);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function exdateKey(value: string, timeZone: string, allDay: boolean): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  if (!m) return null;
  if (allDay || !m[4]) return `${m[1]}-${m[2]}-${m[3]}`;
  if (m[7]) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toISOString();
  if (!isTimeZone(timeZone)) return null;
  // A local EXDATE in the series' zone: the instance key is the UTC instant.
  return instantOf({ y: +m[1], m: +m[2] - 1, d: +m[3], h: +m[4], mi: +m[5], s: +m[6] }, timeZone).toISOString();
}

/** The Schedule row id of an imported Google event: stable per owner and Google event id. */
export function googleImportEventId(owner: { tenantId: string; userId: string }, googleId: string): string {
  const digest = createHash("sha256").update(`${owner.tenantId}|${owner.userId}|google:${googleId}`, "utf8").digest("hex");
  return `${GOOGLE_IMPORT_ID_PREFIX}${digest.slice(0, 40)}`;
}

/** One Google event as a Schedule EventInput for `calendarId`, or why it is left out. */
export function googleEventToInput(event: GoogleEvent, calendarId: string, selfEmail: string): MappedGoogleEvent {
  const googleId = String(event.id ?? "");
  if (!googleId) return { ok: false, googleId, reason: "no_id" };
  if (event.status === "cancelled") return { ok: false, googleId, reason: "cancelled" };
  if (event.recurringEventId) return { ok: false, googleId, reason: "instance_without_series" };
  const allDay = Boolean(event.start?.date && !event.start?.dateTime);
  const zone = [event.start?.timeZone, event.end?.timeZone, DEFAULT_ZONE].find((z) => isTimeZone(z)) as string;
  let start: string;
  let end: string;
  if (allDay) {
    start = String(event.start?.date ?? "");
    end = String(event.end?.date ?? "");
  } else {
    const s = Date.parse(String(event.start?.dateTime ?? ""));
    // An event with no end time ("endTimeUnspecified") has end = start in the API; give it a minute.
    let e = Date.parse(String(event.end?.dateTime ?? ""));
    if (!Number.isFinite(s)) return { ok: false, googleId, reason: "times_invalid" };
    if (!Number.isFinite(e) || e <= s) e = s + 60_000;
    start = new Date(s).toISOString();
    end = new Date(e).toISOString();
  }
  const startDay = allDay ? new Date(`${start}T12:00:00Z`).getUTCDay() : new Date(wallDateKey(new Date(start), zone) + "T12:00:00Z").getUTCDay();
  const rec = recurrenceFromGoogle(event.recurrence ?? [], { timeZone: zone, allDay, startDay });
  if (!rec.ok) return { ok: false, googleId, reason: rec.reason };

  const self = selfEmail.trim().toLowerCase();
  const attendees = event.attendees ?? [];
  const declinedBySelf = attendees.some((a) => (a.self || a.email?.toLowerCase() === self) && a.responseStatus === "declined");
  const guests = [...new Set(
    attendees
      .filter((a) => !a.resource && typeof a.email === "string")
      .map((a) => String(a.email).trim().toLowerCase())
      .filter((email) => /^[^\s@<>()",;]{1,64}@[^\s@<>()",;]{1,190}\.[A-Za-z]{2,24}$/.test(email)),
  )].slice(0, LIMITS.guests);
  const reminders = event.reminders?.useDefault === false
    ? [...new Set((event.reminders.overrides ?? [])
        .map((r) => Number(r.minutes))
        .filter((m) => Number.isInteger(m) && m >= 0 && m <= LIMITS.reminderMaxMinutes))].slice(0, LIMITS.reminders)
    : DEFAULT_REMINDERS;

  const checked = validateEventInput({
    calendarId,
    title: (event.summary ?? "").trim().slice(0, LIMITS.title) || "(No title)",
    description: (event.description ?? "").slice(0, LIMITS.description),
    location: (event.location ?? "").slice(0, LIMITS.location),
    allDay,
    start,
    end,
    timeZone: zone,
    recurrence: rec.recurrence,
    exdates: rec.exdates.slice(0, LIMITS.exdates),
    recurringEventId: null,
    originalStart: null,
    color: null,
    reminders,
    guests,
    busy: event.transparency !== "transparent" && !declinedBySelf,
  });
  if (!checked.ok) return { ok: false, googleId, reason: checked.error };
  return { ok: true, googleId, input: checked.value };
}

/**
 * Still on the calendar at `cutoff`: a one-off that ends after it, or a series
 * whose rule has no end or ends on/after the cutoff's date. A series with a
 * COUNT is kept (cheap to keep; its expansion decides what is left).
 */
export function isCurrentOrFuture(input: EventInput, cutoff: Date): boolean {
  if (input.recurrence) {
    if (!input.recurrence.until) return true;
    return input.recurrence.until >= wallDateKey(cutoff, input.timeZone);
  }
  const end = input.allDay ? Date.parse(`${input.end}T00:00:00Z`) + 14 * 3_600_000 : Date.parse(input.end);
  return end > cutoff.getTime();
}

export type ImportPlan = {
  rows: Array<{ id: string; googleId: string; input: EventInput }>;
  skipped: Record<string, number>;
};

/** Maps a whole export and applies the cutoff. Pure. */
export function planGoogleImport(
  events: readonly GoogleEvent[],
  opts: { owner: { tenantId: string; userId: string }; calendarId: string; selfEmail: string; cutoff: Date | null },
): ImportPlan {
  const plan: ImportPlan = { rows: [], skipped: {} };
  const skip = (reason: string) => {
    plan.skipped[reason] = (plan.skipped[reason] ?? 0) + 1;
  };
  const seen = new Set<string>();
  for (const event of events) {
    const mapped = googleEventToInput(event, opts.calendarId, opts.selfEmail);
    if (!mapped.ok) {
      skip(mapped.reason);
      continue;
    }
    if (seen.has(mapped.googleId)) {
      skip("duplicate_in_export");
      continue;
    }
    seen.add(mapped.googleId);
    if (opts.cutoff && !isCurrentOrFuture(mapped.input, opts.cutoff)) {
      skip("ended_before_cutoff");
      continue;
    }
    plan.rows.push({ id: googleImportEventId(opts.owner, mapped.googleId), googleId: mapped.googleId, input: mapped.input });
  }
  return plan;
}
