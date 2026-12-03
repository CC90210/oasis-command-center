/**
 * iCalendar (RFC 5545) writing and reading, shared by the phone feed
 * (lib/calendar/feed.ts) and the invitations sent through OASIS Mail
 * (lib/calendar/itip.ts: RFC 5546 iTIP carried by RFC 6047 iMIP).
 *
 * The rules this module relies on, each pinned by tests/calendar-ical.test.ts:
 *   - every content line ends in CRLF (RFC 5545 §3.1);
 *   - a line longer than 75 octets is folded with CRLF + one space, and a fold
 *     never splits a UTF-8 sequence (§3.1);
 *   - TEXT values escape backslash, semicolon, comma and newline (§3.3.11);
 *   - a UTC DATE-TIME ends in "Z" (§3.3.5 form 2); a local DATE-TIME carries a
 *     TZID parameter, and the object then holds a VTIMEZONE with that TZID
 *     (§3.2.19, §3.6.5). Only zones defined in VTIMEZONES below are written as
 *     local times; every other zone is written in UTC;
 *   - a parameter value holding ":", ";" or "," is quoted, and can never hold
 *     a DQUOTE (§3.2).
 *
 * Pure: no I/O, no clock (callers pass "now"). ASCII source.
 */

import { instantOf, isTimeZone, wallParts } from "./zone";

export const CRLF = "\r\n";

/** The longest a physical line may be, in octets, CRLF excluded (RFC 5545 §3.1). */
export const MAX_LINE_OCTETS = 75;

/** The PRODID every object we write carries (RFC 5545 §3.7.3). */
export const OASIS_PRODID = "-//OASIS AI//OASIS Calendar 1.0//EN";

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** TEXT value escaping (§3.3.11). Newlines of any kind become the two characters "\n". */
export function escapeText(value: string): string {
  return String(value ?? "")
    .replace(CONTROL, "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** The inverse of escapeText: "\n" or "\N" is a newline, "\x" is x. */
export function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

/** A parameter value: DQUOTE and control characters removed, quoted when it holds ":" ";" or ",". */
export function paramValue(value: string): string {
  const clean = String(value ?? "").replace(CONTROL, "").replace(/[\r\n"]/g, "");
  return /[:;,]/.test(clean) ? `"${clean}"` : clean;
}

function utf8Length(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/**
 * Folds one unfolded content line so no physical line exceeds 75 octets
 * (continuation lines start with one space, which counts toward their 75).
 * Folds only between whole characters, never inside a UTF-8 sequence.
 */
export function foldLine(line: string): string {
  const parts: string[] = [];
  let current = "";
  let octets = 0;
  let limit = MAX_LINE_OCTETS;
  for (const ch of line) {
    const size = utf8Length(ch.codePointAt(0) ?? 0);
    if (octets + size > limit) {
      parts.push(current);
      current = "";
      octets = 0;
      // The leading space of a continuation line is one of its 75 octets.
      limit = MAX_LINE_OCTETS - 1;
    }
    current += ch;
    octets += size;
  }
  parts.push(current);
  return parts.join(`${CRLF} `);
}

export type Params = Record<string, string | undefined>;

/** One unfolded content line: NAME;PARAM=value:value. Parameters left undefined are omitted. */
export function contentLine(name: string, value: string, params: Params = {}): string {
  const p = Object.entries(params)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .map(([key, v]) => `;${key.toUpperCase()}=${paramValue(v)}`)
    .join("");
  return `${name.toUpperCase()}${p}:${String(value).replace(/[\r\n]/g, "")}`;
}

/** Joins unfolded lines into an iCalendar stream: each folded, each ending in CRLF. */
export function serialize(lines: readonly string[]): string {
  return lines.map(foldLine).join(CRLF) + CRLF;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** A UTC DATE-TIME (§3.3.5 form 2), whole seconds: 20261204T150000Z. */
export function utcStamp(instant: Date | number): string {
  const d = new Date(instant);
  if (!Number.isFinite(d.getTime())) throw new Error("ical_invalid_instant");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** A DATE value (§3.3.4) from a YYYY-MM-DD key: 20261204. */
export function dateValue(key: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error("ical_invalid_date");
  return key.replace(/-/g, "");
}

/** The wall-clock DATE-TIME of an instant in `timeZone`, without a zone suffix (§3.3.5 form 3). */
export function localStamp(instant: Date | number, timeZone: string): string {
  const p = wallParts(new Date(instant), timeZone);
  return `${p.y}${pad(p.m + 1)}${pad(p.d)}T${pad(p.h)}${pad(p.mi)}${pad(p.s)}`;
}

/**
 * VTIMEZONE definitions for the zones we write as local times. America/Toronto
 * follows the Canada/US rules in force since 2007: daylight time from the
 * second Sunday of March at 02:00, standard time from the first Sunday of
 * November at 02:00. tests/calendar-ical.test.ts checks these rules against
 * the runtime's own zone data across several years.
 */
export const VTIMEZONES: Readonly<Record<string, readonly string[]>> = {
  "America/Toronto": [
    "BEGIN:VTIMEZONE",
    "TZID:America/Toronto",
    "X-LIC-LOCATION:America/Toronto",
    "BEGIN:DAYLIGHT",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0400",
    "TZNAME:EDT",
    "DTSTART:19700308T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "TZNAME:EST",
    "DTSTART:19701101T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
  ],
};

/** True when instants in this zone are written as TZID local times (a VTIMEZONE exists for it). */
export function hasVtimezone(timeZone: string | null | undefined): timeZone is string {
  return typeof timeZone === "string" && Object.prototype.hasOwnProperty.call(VTIMEZONES, timeZone);
}

/**
 * DTSTART / DTEND / RECURRENCE-ID style line for a timed instant: local with
 * TZID when the zone has a VTIMEZONE here, UTC otherwise.
 */
export function dateTimeLine(name: string, instant: Date | number, timeZone?: string | null): string {
  if (hasVtimezone(timeZone)) return contentLine(name, localStamp(instant, timeZone), { TZID: timeZone });
  return contentLine(name, utcStamp(instant));
}

/** DTSTART / DTEND line for an all-day date (exclusive end, as RFC 5545 and the Schedule both use). */
export function dateLine(name: string, key: string): string {
  return contentLine(name, dateValue(key), { VALUE: "DATE" });
}

/** A DURATION for an alarm trigger before the start: -PT10M, -PT2H, -P1D (§3.3.6). */
export function triggerBefore(minutes: number): string {
  const m = Math.max(0, Math.floor(minutes));
  if (m === 0) return "PT0M";
  if (m % 1440 === 0) return `-P${m / 1440}D`;
  if (m % 60 === 0) return `-PT${m / 60}H`;
  return `-PT${m}M`;
}

// ── Reading ──────────────────────────────────────────────────────────────

export type Property = { name: string; params: Record<string, string>; value: string };
export type Component = { name: string; properties: Property[]; components: Component[] };

/** Physical lines to logical lines: CRLF or bare LF, continuation lines start with a space or tab. */
export function unfold(text: string): string[] {
  const physical = text.replace(/\r\n|\r/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of physical) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && out.length) out[out.length - 1] += line.slice(1);
    else if (line.length) out.push(line);
  }
  return out;
}

/** One logical line to name, parameters (names upper-cased, quotes removed) and the raw value. */
export function parseLine(line: string): Property | null {
  let i = 0;
  let inQuote = false;
  let nameEnd = -1;
  let valueStart = -1;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (!inQuote && c === ";" && nameEnd < 0) nameEnd = i;
    else if (!inQuote && c === ":") {
      valueStart = i + 1;
      if (nameEnd < 0) nameEnd = i;
      break;
    }
  }
  if (valueStart < 0 || nameEnd <= 0) return null;
  const name = line.slice(0, nameEnd).trim().toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(name)) return null;
  const params: Record<string, string> = {};
  const rawParams = line.slice(nameEnd, valueStart - 1);
  // ;KEY=value;KEY="quoted;value"
  const re = /;([A-Za-z0-9-]+)=("([^"]*)"|[^;]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawParams))) params[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[2];
  return { name, params, value: line.slice(valueStart) };
}

/** Parses an iCalendar stream into its component tree. Lines outside any component are ignored. */
export function parseCalendar(text: string): Component[] {
  const roots: Component[] = [];
  const stack: Component[] = [];
  for (const line of unfold(text)) {
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      const component: Component = { name: prop.value.trim().toUpperCase(), properties: [], components: [] };
      if (stack.length) stack[stack.length - 1].components.push(component);
      else roots.push(component);
      stack.push(component);
    } else if (prop.name === "END") {
      const name = prop.value.trim().toUpperCase();
      // Close up to the matching BEGIN; a stray END is ignored.
      const at = stack.map((c) => c.name).lastIndexOf(name);
      if (at >= 0) stack.length = at;
    } else if (stack.length) {
      stack[stack.length - 1].properties.push(prop);
    }
  }
  return roots;
}

export function prop(component: Component, name: string): Property | undefined {
  return component.properties.find((p) => p.name === name);
}

export function props(component: Component, name: string): Property[] {
  return component.properties.filter((p) => p.name === name);
}

/**
 * A DATE-TIME or DATE value to an instant. UTC ("Z") as is; a TZID local time
 * through the runtime's zone data (a TZID it does not know is refused, never
 * guessed); a floating time or a DATE in `fallbackZone`.
 */
export function parseDateTime(property: Property | undefined, fallbackZone = "UTC"): Date | null {
  if (!property) return null;
  const v = property.value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const [h, mi, s] = m[4] ? [Number(m[4]), Number(m[5]), Number(m[6])] : [0, 0, 0];
  if (m[7]) {
    const t = Date.UTC(y, mo, d, h, mi, s);
    return Number.isFinite(t) ? new Date(t) : null;
  }
  const tz = property.params.TZID ? property.params.TZID.replace(/^\//, "") : fallbackZone;
  if (tz === "UTC") return new Date(Date.UTC(y, mo, d, h, mi, s));
  if (!isTimeZone(tz)) return null;
  return instantOf({ y, m: mo, d, h, mi, s }, tz);
}

/** "mailto:Someone@Example.com" (any case of the scheme) to "someone@example.com"; null when it is not an address. */
export function calAddress(value: string | undefined): string | null {
  const v = (value ?? "").trim().replace(/^mailto:/i, "").trim().toLowerCase();
  return /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(v) ? v : null;
}
