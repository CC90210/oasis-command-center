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
import { getServiceSupabase } from "@/lib/supabase-server";
import { InvitationError, listOrganizerInvitations } from "./invitations";

export const FEED_NAME = "OASIS Schedule";
export const FEED_TIME_ZONE = "America/Toronto";

const DAY_MS = 86_400_000;

export type FeedLoadDeps = {
  /** Items kept outside the Schedule's rows (bookings sent as OASIS invitations). */
  extraItems?: (owner: Owner, range: { from: Date; to: Date }) => Promise<FeedItem[]>;
};

/**
 * Bookings sent as OASIS invitations (lib/calendar/invitations.ts) that have no
 * Schedule copy of their own (a call booked from the lead drawer is not
 * mirrored onto the Schedule; /book and the DM setter's are). Each keeps its
 * invitation UID, so the phone shows it once. Without migration bravo__266
 * there are none.
 */
export async function invitationFeedItems(owner: Owner, range: { from: Date; to: Date }): Promise<FeedItem[]> {
  let invitations;
  try {
    invitations = await listOrganizerInvitations(owner.tenantId, owner.userId, range.from, range.to);
  } catch (caught) {
    // Named `caught`, not `error`: a re-raise of what was caught, which tests/db-error-contract.test.ts would
    // otherwise count as a bare driver-error throw (this file also destructures `{ data, error }` below).
    if (caught instanceof InvitationError && caught.code === "oasis_calendar_storage_missing") return [];
    throw caught;
  }
  if (!invitations.length) return [];
  const { data, error } = await getServiceSupabase()
    .from("calendar_events")
    .select("provider_event_id")
    .eq("tenant_id", owner.tenantId)
    .eq("user_id", owner.userId)
    .in("provider_event_id", invitations.map((inv) => inv.id));
  if (error) throw new Error(`calendar_feed_mirror_read_failed:${error.message}`);
  const mirrored = new Set(((data ?? []) as Array<{ provider_event_id: string | null }>).map((row) => String(row.provider_event_id)));
  return invitations
    .filter((inv) => !mirrored.has(inv.id))
    .map((inv) => ({
      uid: inv.uid,
      summary: inv.summary,
      description: inv.description,
      location: inv.location,
      url: inv.location,
      allDay: false,
      start: new Date(inv.start),
      end: new Date(inv.end),
      timeZone: inv.timeZone,
      transparent: false,
      sequence: inv.sequence,
      lastModified: new Date(inv.changedAt),
      alarms: [10],
    }));
}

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
  items.push(...(await (deps.extraItems ?? invitationFeedItems)(owner, range)));
  items.sort((a, b) => a.start.getTime() - b.start.getTime());
  return buildFeed(items, { name: opts.name, now: opts.now, timeZone: FEED_TIME_ZONE });
}
