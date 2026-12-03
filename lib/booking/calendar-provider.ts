/**
 * Which calendar a booking uses: Google (today) or our own (lib/calendar/
 * oasis-provider.ts), and the dry run that compares the two.
 *
 * THE SWITCHES (all off by default; anything but the exact value is off, and
 * a value that is neither on nor a plain off is logged once as ignored):
 *   BOOKING_CALENDAR_PROVIDER=oasis   new bookings become OASIS invitations and
 *                                     /book's free time comes from our own data
 *                                     (the Schedule + booked appointments)
 *                                     instead of Google free/busy;
 *   BOOKING_CALENDAR_DRY_RUN=on       /book computes its free times BOTH ways on
 *                                     every read, serves the selected one, and
 *                                     logs where they differ (slot instants and
 *                                     counts only), so the switch can be flipped
 *                                     with evidence.
 * "oasis" takes effect only together with OASIS_MAIL_TRANSPORT=oasis-mail: our
 * invitations travel through OASIS Mail, so until OASIS's mail has moved there
 * new bookings stay on Google (and the dry run still compares).
 *
 * ROUTING BY EVENT. A booking keeps the provider it was made with: its stored
 * event id says which ("oasiscal_..." = ours). Updates, cancellations and RSVP
 * reads go by that id, never by the switch, so flipping the switch either way
 * never sends a Google booking's change to OASIS or the reverse.
 */

import "server-only";
import {
  cancelGoogleFounderMeeting,
  createGoogleFounderMeeting,
  readGoogleFounderMeetingResponse,
  updateGoogleFounderMeeting,
  type CancelGoogleFounderMeetingInput,
  type CreateGoogleFounderMeetingInput,
  type GoogleCalendarDependencies,
  type ReadFounderMeetingResponseInput,
  type UpdateGoogleFounderMeetingInput,
} from "@/lib/integrations/google-calendar";
import { oasisMailSelected } from "@/lib/email/oasis-mail";
import { exactSwitchOn } from "@/lib/env-switch";
import { getServiceSupabase } from "@/lib/supabase-server";
import { isOasisCalendarEventId } from "@/lib/calendar/invitations";
import {
  cancelOasisFounderMeeting,
  createOasisFounderMeeting,
  readOasisFounderMeetingResponse,
  updateOasisFounderMeeting,
} from "@/lib/calendar/oasis-provider";
import type { BusyInterval } from "./hours";

export const BOOKING_CALENDAR_PROVIDER_ENV = "BOOKING_CALENDAR_PROVIDER";
export const BOOKING_CALENDAR_DRY_RUN_ENV = "BOOKING_CALENDAR_DRY_RUN";
export type BookingCalendarProvider = "google" | "oasis";

type Env = Record<string, string | undefined>;

/**
 * What the switch asks for: "oasis" only for exactly `oasis` (spaces around it
 * forgiven, case not). "google" or unset is Google; any other value is Google
 * too, with one warning in the log (lib/env-switch.ts).
 */
export function selectedBookingCalendarProvider(env: Env = process.env): BookingCalendarProvider {
  return exactSwitchOn(env, BOOKING_CALENDAR_PROVIDER_ENV, "oasis", ["google"]) ? "oasis" : "google";
}

/** What new bookings and /book's free time actually use: "oasis" only with OASIS Mail switched on too. */
export function effectiveBookingCalendarProvider(env: Env = process.env): BookingCalendarProvider {
  return selectedBookingCalendarProvider(env) === "oasis" && oasisMailSelected(env) ? "oasis" : "google";
}

/** On only for exactly `on` ("off" or unset is off; anything else is off with one warning). */
export function bookingCalendarDryRun(env: Env = process.env): boolean {
  return exactSwitchOn(env, BOOKING_CALENDAR_DRY_RUN_ENV, "on", ["off"]);
}

/** New bookings: by the switch. */
export const routedCreateFounderMeeting = ((input: CreateGoogleFounderMeetingInput, overrides?: Partial<GoogleCalendarDependencies>) =>
  effectiveBookingCalendarProvider() === "oasis"
    ? createOasisFounderMeeting(input)
    : createGoogleFounderMeeting(input, overrides ?? {})) as typeof createGoogleFounderMeeting;

/** Existing bookings: by the provider their event id belongs to. */
export const routedUpdateFounderMeeting = ((input: UpdateGoogleFounderMeetingInput, overrides?: Partial<GoogleCalendarDependencies>) =>
  isOasisCalendarEventId(input.eventId)
    ? updateOasisFounderMeeting(input)
    : updateGoogleFounderMeeting(input, overrides ?? {})) as typeof updateGoogleFounderMeeting;

export const routedCancelFounderMeeting = ((input: CancelGoogleFounderMeetingInput, overrides?: Partial<GoogleCalendarDependencies>) =>
  isOasisCalendarEventId(input.eventId)
    ? cancelOasisFounderMeeting(input)
    : cancelGoogleFounderMeeting(input, overrides ?? {})) as typeof cancelGoogleFounderMeeting;

export function routedReadFounderMeetingResponse(input: ReadFounderMeetingResponseInput) {
  return isOasisCalendarEventId(input.eventId) ? readOasisFounderMeetingResponse(input) : readGoogleFounderMeetingResponse(input);
}

/**
 * A host's booked calls as busy time, from our own appointments table (any
 * provider): every founder meeting that is scheduled and not cancelled, so a
 * call booked from the lead drawer (which has no Schedule copy) still blocks
 * its time once Google free/busy is no longer read.
 */
export async function listAppointmentBusy(
  tenantId: string,
  hostUserId: string,
  range: { timeMin: number; timeMax: number },
): Promise<BusyInterval[]> {
  const { data, error } = await getServiceSupabase()
    .from("call_appointments")
    .select("scheduled_for,duration_minutes")
    .eq("tenant_id", tenantId)
    .eq("assigned_to", hostUserId)
    .eq("status", "scheduled")
    .in("calendar_status", ["creating", "verified"])
    // No call is longer than 8 hours, so one that starts that long before the window cannot reach into it.
    .gte("scheduled_for", new Date(range.timeMin - 8 * 3_600_000).toISOString())
    .lt("scheduled_for", new Date(range.timeMax).toISOString())
    .limit(2000);
  if (error) throw new Error(`appointment_busy_read_failed:${error.message}`);
  return ((data ?? []) as Array<{ scheduled_for: string; duration_minutes: number | null }>).flatMap((row) => {
    const start = Date.parse(row.scheduled_for);
    const minutes = Number(row.duration_minutes) || 45;
    return Number.isFinite(start) ? [{ start, end: start + minutes * 60_000 }] : [];
  });
}

/** Where two slot lists differ, for the dry run's log line. Pure. */
export function compareSlotStarts(selected: readonly string[], other: readonly string[]): { onlySelected: string[]; onlyOther: string[] } {
  const a = new Set(selected);
  const b = new Set(other);
  return { onlySelected: selected.filter((s) => !b.has(s)), onlyOther: other.filter((s) => !a.has(s)) };
}
