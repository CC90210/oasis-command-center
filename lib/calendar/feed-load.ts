/**
 * Loads one owner's phone feed: their calendars and the events that can reach
 * the feed window, through the same owner-filtered store the Schedule uses
 * (lib/calendar/store.ts), then lib/calendar/feed.ts builds the file.
 *
 * The calendars that are switched on in the Schedule are the ones the phone
 * shows ("what my Schedule shows"). A read that may be cut short (more rows
 * than the store returns) fails instead of serving a partial feed: a phone
 * that receives a feed without an event deletes that event from its copy.
 */

import "server-only";
import { buildFeed, feedWindow, scheduleFeedItems, type FeedItem } from "./feed";
import { listCalendars, listEventsBetween, type Owner } from "./store";

export const FEED_NAME = "OASIS Schedule";
export const FEED_TIME_ZONE = "America/Toronto";

const DAY_MS = 86_400_000;

export type FeedLoadDeps = {
  /** Items kept outside the Schedule's rows (bookings sent as OASIS invitations). */
  extraItems?: (owner: Owner, range: { from: Date; to: Date }) => Promise<FeedItem[]>;
};

export async function loadOwnerFeed(owner: Owner, opts: { now: Date; name: string }, deps: FeedLoadDeps = {}): Promise<string> {
  const range = feedWindow(opts.now);
  const calendars = await listCalendars(owner, { create: false });
  const visible = new Set(calendars.filter((c) => c.visible).map((c) => c.id));
  // Widened by a day each side: all-day rows store dates, compared as text (store.ts).
  const { events, truncated } = await listEventsBetween(
    owner,
    new Date(range.from.getTime() - DAY_MS).toISOString(),
    new Date(range.to.getTime() + DAY_MS).toISOString(),
  );
  if (truncated) throw new Error("calendar_feed_truncated");
  const items = scheduleFeedItems(events, range, visible);
  if (deps.extraItems) items.push(...(await deps.extraItems(owner, range)));
  items.sort((a, b) => a.start.getTime() - b.start.getTime());
  return buildFeed(items, { name: opts.name, now: opts.now, timeZone: FEED_TIME_ZONE });
}
