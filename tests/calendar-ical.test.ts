/**
 * tests/calendar-ical.test.ts - the iCalendar rules lib/calendar/ical.ts and
 * lib/calendar/feed.ts rely on (RFC 5545), checked on their output:
 *   1. TEXT escaping and its inverse (§3.3.11);
 *   2. line folding at 75 octets, CRLF, never inside a UTF-8 sequence (§3.1);
 *   3. UTC DATE-TIME, DATE, and TZID local times for America/Toronto, with the
 *      VTIMEZONE's DST rules checked against the runtime's zone data, 2026-2032;
 *   4. parameters with ":" ";" "," quoted, and read back (§3.2);
 *   5. the phone feed: one VEVENT per instance, stable UIDs (an edited
 *      occurrence keeps its slot's UID), DTSTAMP on each, TRANSP from "busy",
 *      VTIMEZONE written once, hidden calendars left out.
 * Pure: no network, no database.
 * Run: node --conditions=react-server --import tsx tests/calendar-ical.test.ts
 */
import assert from "node:assert/strict";

process.env.TZ = "America/Toronto";

async function main() {
  const ical = await import("../lib/calendar/ical");
  const { buildFeed, scheduleFeedItems, FEED_UID_DOMAIN } = await import("../lib/calendar/feed");
  type EventRecord = import("../lib/calendar/types").EventRecord;

  // 1. Escaping.
  assert.equal(ical.escapeText("a\\b;c,d\ne\r\nf"), "a\\\\b\\;c\\,d\\ne\\nf");
  assert.equal(ical.unescapeText(ical.escapeText("Lead 7; call, then\nnotes \\ end")), "Lead 7; call, then\nnotes \\ end");
  assert.equal(ical.escapeText("bell\u0007tab\tok"), "belltab\tok", "control characters other than tab are dropped");

  // 2. Folding: no physical line over 75 octets, continuation lines start with one space,
  // each physical line is valid UTF-8 on its own, and unfolding restores the line.
  const samples = [
    `DESCRIPTION:${"x".repeat(400)}`,
    `SUMMARY:${"é".repeat(120)}`,
    `SUMMARY:${"日本語".repeat(60)}`,
    `DESCRIPTION:${"🙂".repeat(50)}a${"🙂".repeat(50)}`,
  ];
  for (const line of samples) {
    const folded = ical.foldLine(line);
    const physical = folded.split("\r\n");
    physical.forEach((p, i) => {
      const bytes = Buffer.from(p, "utf8");
      assert.ok(bytes.length <= 75, `physical line ${i} is ${bytes.length} octets`);
      assert.equal(bytes.toString("utf8"), p, "no fold splits a UTF-8 sequence");
      if (i > 0) assert.ok(p.startsWith(" "), "a continuation line starts with one space");
    });
    assert.deepEqual(ical.unfold(folded), [line], "unfolding restores the logical line");
  }
  assert.equal(ical.foldLine("SHORT:1"), "SHORT:1");
  const stream = ical.serialize(["BEGIN:VCALENDAR", `X-LONG:${"y".repeat(100)}`, "END:VCALENDAR"]);
  assert.ok(stream.endsWith("\r\n"), "the stream ends with CRLF");
  assert.equal(/[^\r]\n/.test(stream), false, "no bare LF anywhere");

  // 3. Times.
  assert.equal(ical.utcStamp(new Date("2026-12-04T15:00:00.789Z")), "20261204T150000Z");
  assert.equal(ical.dateValue("2026-12-04"), "20261204");
  assert.equal(ical.dateTimeLine("DTSTART", new Date("2026-12-04T15:00:00Z"), "America/Toronto"), "DTSTART;TZID=America/Toronto:20261204T100000", "EST: UTC-5");
  assert.equal(ical.dateTimeLine("DTSTART", new Date("2026-07-02T14:00:00Z"), "America/Toronto"), "DTSTART;TZID=America/Toronto:20260702T100000", "EDT: UTC-4");
  assert.equal(ical.dateTimeLine("DTSTART", new Date("2026-07-02T14:00:00Z"), "Europe/Berlin"), "DTSTART:20260702T140000Z", "a zone without a VTIMEZONE here is written in UTC");
  assert.equal(ical.dateLine("DTSTART", "2026-12-25"), "DTSTART;VALUE=DATE:20261225");
  assert.equal(ical.triggerBefore(10), "-PT10M");
  assert.equal(ical.triggerBefore(120), "-PT2H");
  assert.equal(ical.triggerBefore(1440), "-P1D");

  // The VTIMEZONE's rules (2nd Sunday of March 02:00 -> EDT, 1st Sunday of November
  // 02:00 -> EST) must match the runtime's own America/Toronto data, year after year.
  const vt = ical.VTIMEZONES["America/Toronto"].join("\n");
  assert.match(vt, /TZOFFSETTO:-0400[\s\S]*RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU/);
  assert.match(vt, /TZOFFSETTO:-0500[\s\S]*RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU/);
  const offsetMinutes = (instant: Date) => {
    const local = ical.localStamp(instant, "America/Toronto");
    const asUtc = Date.UTC(+local.slice(0, 4), +local.slice(4, 6) - 1, +local.slice(6, 8), +local.slice(9, 11), +local.slice(11, 13));
    return Math.round((asUtc - Math.floor(instant.getTime() / 60_000) * 60_000) / 60_000);
  };
  const nthSunday = (year: number, month: number, n: number) => {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return 1 + ((7 - first) % 7) + (n - 1) * 7;
  };
  for (let year = 2026; year <= 2032; year++) {
    // 02:00 EST = 07:00Z; 02:00 EDT = 06:00Z.
    const spring = Date.UTC(year, 2, nthSunday(year, 2, 2), 7);
    const fall = Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
    assert.equal(offsetMinutes(new Date(spring - 60_000)), -300, `${year}: EST just before the spring change`);
    assert.equal(offsetMinutes(new Date(spring + 60_000)), -240, `${year}: EDT just after the spring change`);
    assert.equal(offsetMinutes(new Date(fall - 60_000)), -240, `${year}: EDT just before the fall change`);
    assert.equal(offsetMinutes(new Date(fall + 60_000)), -300, `${year}: EST just after the fall change`);
  }

  // A TZID local time reads back to the same instant, on both sides of a change.
  for (const iso of ["2026-03-07T15:00:00.000Z", "2026-03-09T14:00:00.000Z", "2026-10-31T14:00:00.000Z", "2026-11-02T15:00:00.000Z"]) {
    const line = ical.dateTimeLine("DTSTART", new Date(iso), "America/Toronto");
    const parsed = ical.parseDateTime(ical.parseLine(line)!);
    assert.equal(parsed?.toISOString(), iso, `round trip of ${line}`);
  }
  assert.equal(ical.parseDateTime(ical.parseLine("DTSTART;TZID=Mars/Olympus:20261204T100000")!), null, "an unknown TZID is refused, never guessed");
  assert.equal(ical.parseDateTime(ical.parseLine("DTSTAMP:20261204T150000Z")!)?.toISOString(), "2026-12-04T15:00:00.000Z");

  // 4. Parameters.
  const attendee = ical.contentLine("ATTENDEE", "mailto:jane@example.com", { CN: 'Doe, Jane: "CEO"', PARTSTAT: "NEEDS-ACTION", RSVP: "TRUE" });
  assert.equal(attendee, 'ATTENDEE;CN="Doe, Jane: CEO";PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:jane@example.com', "quoted, DQUOTE removed");
  const back = ical.parseLine(attendee)!;
  assert.equal(back.params.CN, "Doe, Jane: CEO");
  assert.equal(back.params.PARTSTAT, "NEEDS-ACTION");
  assert.equal(back.value, "mailto:jane@example.com");
  assert.equal(ical.calAddress(back.value), "jane@example.com");
  assert.equal(ical.calAddress("MAILTO:Jane@Example.COM"), "jane@example.com");
  assert.equal(ical.calAddress("mailto:not-an-address"), null);
  assert.equal(ical.contentLine("SUMMARY", "a\r\nX-INJECTED:1"), "SUMMARY:aX-INJECTED:1", "a raw value can never start a new property");

  // 5. The phone feed.
  const base = (p: Partial<EventRecord>): EventRecord => ({
    id: "e1", calendarId: "cal-on", title: "t", description: "", location: "", allDay: false,
    start: "2026-12-07T15:00:00.000Z", end: "2026-12-07T16:00:00.000Z", timeZone: "America/Toronto",
    recurrence: null, exdates: [], recurringEventId: null, originalStart: null, color: null,
    reminders: [10], guests: [], busy: true, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z", ...p,
  });
  const events: EventRecord[] = [
    base({ id: "oneoff", title: "Call, with; punctuation", description: "Line 1\nLine 2" }),
    base({ id: "free", title: "Gym", busy: false, start: "2026-12-08T12:00:00.000Z", end: "2026-12-08T13:00:00.000Z" }),
    base({ id: "allday", title: "Holiday", allDay: true, start: "2026-12-25", end: "2026-12-26", reminders: [] }),
    base({ id: "series", title: "Standup", start: "2026-12-07T14:00:00.000Z", end: "2026-12-07T14:15:00.000Z", recurrence: { freq: "WEEKLY", interval: 1, byWeekday: [1, 3], count: 4 } }),
    // The Wednesday 2026-12-09 instance moved an hour later.
    base({ id: "moved", title: "Standup (moved)", recurringEventId: "series", originalStart: "2026-12-09T14:00:00.000Z", start: "2026-12-09T15:00:00.000Z", end: "2026-12-09T15:15:00.000Z" }),
    base({ id: "hidden", calendarId: "cal-off", title: "Private" }),
  ];
  const range = { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2027-01-31T00:00:00Z") };
  const items = scheduleFeedItems(events, range, new Set(["cal-on"]));
  const feed = buildFeed(items, { name: "OASIS Schedule", now: new Date("2026-12-03T12:00:00Z"), timeZone: "America/Toronto" });
  const [cal] = ical.parseCalendar(feed);
  assert.equal(cal.name, "VCALENDAR");
  assert.equal(ical.prop(cal, "VERSION")?.value, "2.0");
  assert.equal(ical.prop(cal, "METHOD")?.value, "PUBLISH");
  assert.equal(cal.components.filter((c) => c.name === "VTIMEZONE").length, 1, "one VTIMEZONE for the one zone used");
  const vevents = cal.components.filter((c) => c.name === "VEVENT");
  assert.equal(vevents.length, 1 + 1 + 1 + 4, "one-off, free, all-day, and four instances of the series (one moved)");
  const uids = vevents.map((v) => ical.prop(v, "UID")!.value);
  assert.equal(new Set(uids).size, uids.length, "every instance has its own UID");
  assert.ok(uids.every((u) => u.endsWith(`@${FEED_UID_DOMAIN}`)));
  assert.ok(!feed.includes("Private"), "a calendar switched off in the Schedule is not in the feed");
  for (const v of vevents) assert.ok(ical.prop(v, "DTSTAMP"), "every VEVENT has a DTSTAMP");
  const byTitle = (t: string) => vevents.find((v) => ical.unescapeText(ical.prop(v, "SUMMARY")!.value) === t)!;
  assert.equal(ical.unescapeText(ical.prop(byTitle("Call, with; punctuation"), "DESCRIPTION")!.value), "Line 1\nLine 2");
  assert.equal(ical.prop(byTitle("Gym"), "TRANSP")?.value, "TRANSPARENT", "shown as free on the Schedule = free on the phone");
  assert.equal(ical.prop(byTitle("Call, with; punctuation"), "TRANSP")?.value, "OPAQUE");
  const holiday = byTitle("Holiday");
  assert.equal(ical.prop(holiday, "DTSTART")?.value, "20261225");
  assert.equal(ical.prop(holiday, "DTSTART")?.params.VALUE, "DATE");
  assert.equal(ical.prop(holiday, "DTEND")?.value, "20261226", "all-day end stays exclusive");
  const moved = byTitle("Standup (moved)");
  assert.equal(ical.prop(moved, "UID")?.value, `series-20261209T140000000Z@${FEED_UID_DOMAIN}`, "an edited occurrence keeps its slot's UID, so phones update it in place");
  assert.equal(ical.parseDateTime(ical.prop(moved, "DTSTART"))?.toISOString(), "2026-12-09T15:00:00.000Z");
  assert.equal(ical.prop(moved, "DTSTART")?.params.TZID, "America/Toronto");
  const alarms = byTitle("Call, with; punctuation").components.filter((c) => c.name === "VALARM");
  assert.equal(alarms.length, 1);
  assert.equal(ical.prop(alarms[0], "TRIGGER")?.value, "-PT10M");
  // The same input always gives the same UIDs (phones update instead of duplicating).
  const again = scheduleFeedItems(events, range, new Set(["cal-on"])).map((i) => i.uid);
  assert.deepEqual(again, items.map((i) => i.uid));

  console.log("calendar-ical: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
