/**
 * Writes a Google import plan (lib/calendar/google-import.ts) into one owner's
 * Schedule. Used by scripts/import-google-calendar.ts and its tests.
 *
 *   - The events go into their own calendar, "Imported from Google" (created on
 *     first use), so CC can hide it or remove the whole import in one action.
 *   - A Google event that already has a Schedule copy (a booked call mirrored
 *     by mirrorPublicBookingToSchedules: provider_event_id = the Google event
 *     id) is left out, so no call appears twice.
 *   - Rows are inserted only when their id is absent: a second run adds
 *     nothing and never overwrites an event edited since the first.
 * Every query filters tenant_id + user_id (the store's authorization rule).
 */

import "server-only";
import { getServiceSupabase } from "@/lib/supabase-server";
import { createCalendar, listCalendars, type Owner } from "./store";
import {
  GOOGLE_IMPORT_CALENDAR_NAME,
  GOOGLE_IMPORT_PROVIDER,
  planGoogleImport,
  type GoogleEvent,
  type ImportPlan,
} from "./google-import";

const CHUNK = 100;

export type GoogleImportResult = {
  calendarId: string;
  planned: number;
  inserted: number;
  alreadyImported: number;
  alreadyOnSchedule: number;
  skipped: Record<string, number>;
};

/** The owner's import calendar, created on first use. */
export async function ensureImportCalendar(owner: Owner, name = GOOGLE_IMPORT_CALENDAR_NAME): Promise<string> {
  const calendars = await listCalendars(owner);
  const found = calendars.find((c) => c.name === name);
  if (found) return found.id;
  return (await createCalendar(owner, { name, color: "slate" })).id;
}

async function existing(owner: Owner, column: "id" | "provider_event_id", values: string[]): Promise<Set<string>> {
  const db = getServiceSupabase();
  const out = new Set<string>();
  for (let i = 0; i < values.length; i += CHUNK) {
    const { data, error } = await db
      .from("calendar_events")
      .select(column)
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", owner.userId)
      .in(column, values.slice(i, i + CHUNK));
    if (error) throw new Error(`google_import_read_failed:${error.message}`);
    for (const row of (data ?? []) as Array<Record<string, unknown>>) if (row[column]) out.add(String(row[column]));
  }
  return out;
}

export async function applyGoogleImport(
  owner: Owner,
  events: readonly GoogleEvent[],
  opts: { selfEmail: string; cutoff: Date | null; calendarName?: string; dryRun: boolean; now?: Date },
): Promise<GoogleImportResult> {
  const calendarId = opts.dryRun
    ? (await listCalendars(owner, { create: false })).find((c) => c.name === (opts.calendarName ?? GOOGLE_IMPORT_CALENDAR_NAME))?.id ?? "dry-run-calendar"
    : await ensureImportCalendar(owner, opts.calendarName);
  const plan: ImportPlan = planGoogleImport(events, { owner, calendarId, selfEmail: opts.selfEmail, cutoff: opts.cutoff });
  const mirrored = await existing(owner, "provider_event_id", plan.rows.map((r) => r.googleId));
  const imported = await existing(owner, "id", plan.rows.map((r) => r.id));
  const fresh = plan.rows.filter((r) => !mirrored.has(r.googleId) && !imported.has(r.id));
  const result: GoogleImportResult = {
    calendarId,
    planned: plan.rows.length,
    inserted: 0,
    alreadyImported: plan.rows.filter((r) => imported.has(r.id)).length,
    alreadyOnSchedule: plan.rows.filter((r) => mirrored.has(r.googleId) && !imported.has(r.id)).length,
    skipped: plan.skipped,
  };
  if (opts.dryRun) return { ...result, inserted: fresh.length };

  const db = getServiceSupabase();
  const now = (opts.now ?? new Date()).toISOString();
  for (let i = 0; i < fresh.length; i += CHUNK) {
    const rows = fresh.slice(i, i + CHUNK).map(({ id, googleId, input }) => ({
      id,
      tenant_id: owner.tenantId,
      user_id: owner.userId,
      calendar_id: input.calendarId,
      title: input.title,
      description: input.description,
      location: input.location,
      all_day: input.allDay ? 1 : 0,
      start_at: input.start,
      end_at: input.end,
      time_zone: input.timeZone,
      recurrence: input.recurrence ? JSON.stringify(input.recurrence) : null,
      exdates: JSON.stringify(input.exdates),
      recurring_event_id: null,
      original_start: null,
      color: null,
      reminders: JSON.stringify(input.reminders),
      guests: JSON.stringify(input.guests),
      busy: input.busy ? 1 : 0,
      provider: GOOGLE_IMPORT_PROVIDER,
      provider_event_id: googleId,
      created_at: now,
      updated_at: now,
    }));
    const { error } = await db.from("calendar_events").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`google_import_write_failed:${error.message} (${result.inserted} rows written before this failed)`);
    result.inserted += rows.length;
  }
  return result;
}
