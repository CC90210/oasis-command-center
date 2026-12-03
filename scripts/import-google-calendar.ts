/**
 * scripts/import-google-calendar.ts - copy CC's Google Calendar export into
 * his Schedule (the calendar of record once Google Workspace is cancelled).
 *
 * DRY RUN BY DEFAULT: reports what it would write and writes nothing. --apply
 * writes. Idempotent: a second --apply adds nothing (lib/calendar/
 * google-import.ts derives each row id from the owner and the Google event id
 * and inserts only absent rows), and never overwrites an event edited since.
 * Prints counts and reasons only: never a title, a guest or a description.
 *
 *   node --conditions=react-server --import tsx scripts/import-google-calendar.ts \
 *     --file "C:\Users\User\OASIS-Mail-Archive\gmail-export\conaugh@oasisai.work\calendar\conaugh@oasisai.work.json" \
 *     [--self conaugh@oasisai.work] [--tenant <tenant id>] [--user <user id>] \
 *     [--include-past] [--calendar-name "Imported from Google"] [--apply]
 *
 * --tenant defaults to the OASIS workspace; --user to the organizer of that
 * workspace's booking calendar (CC). --include-past also copies events that
 * ended before now (the default copies what is still current or ahead).
 * Database: the same TURSO_DATABASE_URL + TURSO_AUTH_TOKEN (or TURSO_DB_PATH)
 * the app uses, from the environment. The export file is only read.
 */

import { readFileSync } from "node:fs";

process.env.EMPIRE_DATA_BACKEND ||= "turso_cloud";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const file = arg("file");
  if (!file) throw new Error("--file <export json> is required");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const events = Array.isArray(parsed) ? parsed : (parsed as { items?: unknown[] })?.items;
  if (!Array.isArray(events)) throw new Error("the export is neither an event array nor {items: [...]}");

  const { OASIS_HOME_TENANT_ID } = await import("../lib/calendar/types");
  const tenantId = arg("tenant") ?? OASIS_HOME_TENANT_ID;
  let userId = arg("user");
  if (!userId) {
    const { loadBookingSettings } = await import("../lib/booking/settings-store");
    const { settings } = await loadBookingSettings(tenantId);
    userId = settings.hosts.find((h) => h.role === "organizer")?.userId;
    if (!userId) throw new Error("no booking organizer for this workspace: pass --user <user id>");
  }
  const { applyGoogleImport } = await import("../lib/calendar/google-import-apply");
  const apply = flag("apply");
  const result = await applyGoogleImport({ tenantId, userId }, events as never[], {
    selfEmail: arg("self") ?? "conaugh@oasisai.work",
    cutoff: flag("include-past") ? null : new Date(),
    calendarName: arg("calendar-name"),
    dryRun: !apply,
  });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry_run", exportEvents: events.length, ...result }, null, 2));
  if (!apply) console.log("Nothing was written. Re-run with --apply to write.");
}

main().catch((error) => {
  console.error(`import-google-calendar: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
