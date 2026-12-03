/**
 * The phone feed: a read-only iCalendar subscription of one person's Schedule
 * (RFC 5545, METHOD:PUBLISH), for iPhone "Add Subscribed Calendar" and for
 * Android through ICSx5 or calendar.google.com "From URL".
 *
 * WHAT IS IN IT. Every event on the calendars that are switched on in the
 * Schedule, between FEED_PAST_DAYS ago and FEED_FUTURE_DAYS ahead. Repeating
 * series are expanded here by the Schedule's own expander (lib/calendar/
 * recurrence.ts), the same one booking availability uses, so the phone shows
 * exactly the instances the Schedule shows; no client ever interprets one of
 * our rules differently. Each instance keeps a stable UID across fetches (an
 * edited occurrence keeps its unedited instance's UID), so a phone updates an
 * entry in place instead of duplicating it.
 *
 * Callers may add items that live outside the Schedule's rows (bookings sent
 * as OASIS invitations, lib/calendar/invitations.ts) through `extra`.
 *
 * Pure. ASCII only.
 */

import { expandOccurrences } from "./recurrence";
import type { EventRecord } from "./types";
import {
  OASIS_PRODID,
  contentLine,
  dateLine,
  dateTimeLine,
  escapeText,
  serialize,
  triggerBefore,
  utcStamp,
  VTIMEZONES,
  hasVtimezone,
} from "./ical";

export const FEED_PAST_DAYS = 60;
export const FEED_FUTURE_DAYS = 400;
/** The domain on the right of every UID this feed writes. */
export const FEED_UID_DOMAIN = "schedule.oasisai.work";
/** How often clients are asked to refresh (they decide; Apple and Google publish no promise). */
export const FEED_REFRESH = "PT15M";

const DAY_MS = 86_400_000;

export type FeedItem = {
  uid: string;
  summary: string;
  description: string;
  location: string;
  /** Timed: instants. All-day: startKey/endKey (YYYY-MM-DD, end exclusive). */
  allDay: boolean;
  start: Date;
  end: Date;
  startKey?: string;
  endKey?: string;
  timeZone: string;
  transparent: boolean;
  status?: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
  sequence?: number;
  url?: string;
  lastModified?: Date;
  /** Minutes before the start. */
  alarms?: number[];
};

export function feedWindow(now: Date): { from: Date; to: Date } {
  return { from: new Date(now.getTime() - FEED_PAST_DAYS * DAY_MS), to: new Date(now.getTime() + FEED_FUTURE_DAYS * DAY_MS) };
}

const compactKey = (key: string) => key.replace(/[^0-9A-Za-z]/g, "");

/** The local-calendar date key of a Date built from a date key (all-day expansion uses local midnights). */
function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * The Schedule's events as feed items: occurrences in [from, to) of the events
 * whose calendar is in `calendarIds` (null = every calendar).
 */
export function scheduleFeedItems(
  events: EventRecord[],
  range: { from: Date; to: Date },
  calendarIds: ReadonlySet<string> | null,
): FeedItem[] {
  const shown = calendarIds ? events.filter((e) => calendarIds.has(e.calendarId)) : events;
  const out: FeedItem[] = [];
  for (const occ of expandOccurrences(shown, range.from, range.to)) {
    const e = occ.event;
    const seriesId = occ.master?.id ?? null;
    const uid = seriesId && occ.originalStart
      ? `${seriesId}-${compactKey(occ.originalStart)}@${FEED_UID_DOMAIN}`
      : `${e.id}@${FEED_UID_DOMAIN}`;
    const item: FeedItem = {
      uid,
      summary: e.title || "(No title)",
      description: e.description,
      location: e.location,
      allDay: occ.allDay,
      start: occ.start,
      end: occ.end,
      timeZone: e.timeZone,
      transparent: !e.busy,
      lastModified: Number.isFinite(Date.parse(e.updatedAt)) ? new Date(e.updatedAt) : undefined,
      alarms: e.reminders,
    };
    if (occ.allDay) {
      item.startKey = localDateKey(occ.start);
      item.endKey = localDateKey(occ.end);
    }
    out.push(item);
  }
  return out;
}

function eventLines(item: FeedItem, now: Date): string[] {
  const lines = [
    "BEGIN:VEVENT",
    contentLine("UID", item.uid),
    contentLine("DTSTAMP", utcStamp(now)),
  ];
  if (item.allDay && item.startKey && item.endKey) {
    lines.push(dateLine("DTSTART", item.startKey), dateLine("DTEND", item.endKey));
  } else {
    lines.push(dateTimeLine("DTSTART", item.start, item.timeZone), dateTimeLine("DTEND", item.end, item.timeZone));
  }
  lines.push(contentLine("SUMMARY", escapeText(item.summary)));
  if (item.description) lines.push(contentLine("DESCRIPTION", escapeText(item.description)));
  if (item.location) lines.push(contentLine("LOCATION", escapeText(item.location)));
  if (item.url && /^https:\/\//.test(item.url)) lines.push(contentLine("URL", item.url, { VALUE: "URI" }));
  lines.push(contentLine("TRANSP", item.transparent ? "TRANSPARENT" : "OPAQUE"));
  lines.push(contentLine("STATUS", item.status ?? "CONFIRMED"));
  if (item.sequence !== undefined) lines.push(contentLine("SEQUENCE", String(Math.max(0, Math.floor(item.sequence)))));
  if (item.lastModified) lines.push(contentLine("LAST-MODIFIED", utcStamp(item.lastModified)));
  for (const minutes of (item.alarms ?? []).slice(0, 5)) {
    lines.push(
      "BEGIN:VALARM",
      contentLine("ACTION", "DISPLAY"),
      contentLine("DESCRIPTION", escapeText(item.summary)),
      contentLine("TRIGGER", triggerBefore(minutes)),
      "END:VALARM",
    );
  }
  lines.push("END:VEVENT");
  return lines;
}

/** The whole feed as an iCalendar stream (CRLF, folded). */
export function buildFeed(items: FeedItem[], opts: { name: string; now: Date; timeZone?: string }): string {
  const zones = new Set(items.filter((i) => !i.allDay && hasVtimezone(i.timeZone)).map((i) => i.timeZone));
  const lines = [
    "BEGIN:VCALENDAR",
    contentLine("VERSION", "2.0"),
    contentLine("PRODID", OASIS_PRODID),
    contentLine("CALSCALE", "GREGORIAN"),
    contentLine("METHOD", "PUBLISH"),
    contentLine("X-WR-CALNAME", escapeText(opts.name)),
    contentLine("NAME", escapeText(opts.name)),
    contentLine("REFRESH-INTERVAL", FEED_REFRESH, { VALUE: "DURATION" }),
    contentLine("X-PUBLISHED-TTL", FEED_REFRESH),
  ];
  if (opts.timeZone) lines.push(contentLine("X-WR-TIMEZONE", opts.timeZone));
  for (const tz of zones) lines.push(...VTIMEZONES[tz]);
  for (const item of items) lines.push(...eventLines(item, opts.now));
  lines.push("END:VCALENDAR");
  return serialize(lines);
}
