/**
 * lib/booking/agent-schedule-deps.ts - the real dependencies of the booking agent's Schedule route
 * (lib/booking/agent-schedule.ts): the organizer from the booking settings, his calendars and events (the calendar
 * store's tables), and the Oasis Meet room port. Kept apart so the tests drive every path with fakes.
 */
import "server-only";
import { loadBookingSettings } from "@/lib/booking/settings-store";
import { bookingMeetRoomDeps } from "@/lib/booking/meet-room";
import { listCalendars, listEventsBetween, toEvent } from "@/lib/calendar/store";
import { getServiceSupabase } from "@/lib/supabase-server";
import { BRAVO_SCHEDULE_PROVIDER, type AgentScheduleDeps, type ScheduleOwner } from "./agent-schedule";

async function organizerSchedule(tenantId: string): Promise<ScheduleOwner> {
  const { settings } = await loadBookingSettings(tenantId);
  const organizer = settings.hosts.find((host) => host.role === "organizer");
  if (!organizer) throw new Error("schedule_organizer_missing");
  const calendars = await listCalendars({ tenantId, userId: organizer.userId });
  const calendar =
    (organizer.targetCalendarId ? calendars.find((item) => item.id === organizer.targetCalendarId) : undefined) ||
    calendars.find((item) => item.isDefault) ||
    calendars[0];
  if (!calendar) throw new Error("schedule_calendar_missing");
  return { tenantId, userId: organizer.userId, calendarId: calendar.id };
}

export function liveAgentScheduleDeps(
  db: ReturnType<typeof getServiceSupabase> = getServiceSupabase(),
  meetRooms: AgentScheduleDeps["meetRooms"] = bookingMeetRoomDeps().meetRooms,
): AgentScheduleDeps {
  return {
    env: process.env,
    now: () => new Date(),
    owner: organizerSchedule,
    listBetween: (owner, from, to) => listEventsBetween({ tenantId: owner.tenantId, userId: owner.userId }, from, to),
    findBravoEvent: async (owner, id) => {
      const { data, error } = await db
        .from("calendar_events")
        .select("*")
        .eq("tenant_id", owner.tenantId)
        .eq("user_id", owner.userId)
        .eq("id", id)
        .eq("provider", BRAVO_SCHEDULE_PROVIDER)
        .maybeSingle();
      if (error) throw new Error(`schedule_read_failed:${error.message}`);
      if (!data) return null;
      const row = data as Record<string, unknown>;
      return { event: toEvent(row), roomId: row.provider_event_id ? String(row.provider_event_id) : null };
    },
    insertBravoEvent: async (row) => {
      const { error } = await db.from("calendar_events").insert(row);
      if (!error) return "inserted";
      // Only a taken id is a conflict; a NOT NULL or CHECK failure is a real error and must say so.
      if (/unique|primary key|duplicate/i.test(error.message || "")) return "conflict";
      throw new Error(`schedule_write_failed:${error.message}`);
    },
    deleteBravoEvent: async (owner, id) => {
      const { error } = await db
        .from("calendar_events")
        .delete()
        .eq("tenant_id", owner.tenantId)
        .eq("user_id", owner.userId)
        .eq("id", id)
        .eq("provider", BRAVO_SCHEDULE_PROVIDER);
      if (error) throw new Error(`schedule_write_failed:${error.message}`);
      return true;
    },
    meetRooms,
  };
}
