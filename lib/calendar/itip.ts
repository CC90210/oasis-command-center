/**
 * iTIP (RFC 5546) for booking invitations: the REQUEST and CANCEL objects we
 * send, and the REPLY objects attendees send back. Carried by email per RFC
 * 6047 (lib/calendar/imip.ts). Pure; ASCII only.
 *
 * The rules relied on (tests/calendar-itip.test.ts):
 *   - METHOD on the VCALENDAR equals the MIME "method" parameter (RFC 6047 §2.4);
 *   - one VEVENT, UID stable for the life of the booking; SEQUENCE starts at 0
 *     and is incremented for every reschedule and for the cancellation
 *     (RFC 5546 §2.1.4: a change to DTSTART/DTEND/STATUS MUST increment it);
 *   - DTSTAMP is the instant the object was created (UTC);
 *   - ORGANIZER is the mailbox replies must reach (conaugh@oasisai.work);
 *     each ATTENDEE carries ROLE, PARTSTAT and RSVP=TRUE so Gmail, Outlook and
 *     Apple show Accept / Decline;
 *   - a reschedule asks again: every attendee's PARTSTAT goes back to
 *     NEEDS-ACTION (RFC 5546 §2.1.5);
 *   - CANCEL carries STATUS:CANCELLED and the attendees being cancelled;
 *   - a REPLY is applied only when its SEQUENCE is the invitation's current
 *     one and it is newer (DTSTAMP) than the answer already recorded.
 */

import {
  OASIS_PRODID,
  VTIMEZONES,
  calAddress,
  contentLine,
  dateTimeLine,
  escapeText,
  hasVtimezone,
  parseCalendar,
  parseDateTime,
  prop,
  props,
  serialize,
  utcStamp,
} from "./ical";

export type PartStat = "NEEDS-ACTION" | "ACCEPTED" | "DECLINED" | "TENTATIVE";

export type InvitationAttendee = {
  email: string;
  name?: string;
  partstat: PartStat;
  /** DTSTAMP of the reply that set partstat (ISO), null until one is applied. */
  respondedAt?: string | null;
};

export type Invitation = {
  id: string;
  tenantId: string;
  kind: "booking" | "test";
  uid: string;
  sequence: number;
  status: "confirmed" | "cancelled";
  organizerUserId: string;
  organizerEmail: string;
  organizerName: string;
  requestId: string;
  summary: string;
  description: string;
  location: string;
  start: string;
  end: string;
  timeZone: string;
  attendees: InvitationAttendee[];
  /** The instant of the last change sent (ISO). */
  changedAt: string;
};

export type ItipMethod = "REQUEST" | "CANCEL";

function attendeeLine(a: InvitationAttendee, method: ItipMethod): string {
  return contentLine("ATTENDEE", `mailto:${a.email}`, {
    CUTYPE: "INDIVIDUAL",
    ROLE: "REQ-PARTICIPANT",
    PARTSTAT: method === "CANCEL" ? undefined : a.partstat,
    RSVP: method === "REQUEST" ? "TRUE" : undefined,
    CN: a.name?.trim() || undefined,
  });
}

/**
 * The iCalendar object for one invitation and method, to `recipients` (the
 * attendees this message is for; all of them when omitted). `now` is DTSTAMP.
 */
export function buildItip(inv: Invitation, method: ItipMethod, now: Date, recipients?: readonly string[]): string {
  const wanted = recipients ? new Set(recipients.map((r) => r.toLowerCase())) : null;
  const attendees = inv.attendees.filter((a) => !wanted || wanted.has(a.email.toLowerCase()));
  const zoned = hasVtimezone(inv.timeZone);
  const lines = [
    "BEGIN:VCALENDAR",
    contentLine("PRODID", OASIS_PRODID),
    contentLine("VERSION", "2.0"),
    contentLine("CALSCALE", "GREGORIAN"),
    contentLine("METHOD", method),
    ...(zoned ? VTIMEZONES[inv.timeZone] : []),
    "BEGIN:VEVENT",
    contentLine("UID", inv.uid),
    contentLine("SEQUENCE", String(inv.sequence)),
    contentLine("DTSTAMP", utcStamp(now)),
    dateTimeLine("DTSTART", new Date(inv.start), inv.timeZone),
    dateTimeLine("DTEND", new Date(inv.end), inv.timeZone),
    contentLine("SUMMARY", escapeText(inv.summary)),
  ];
  if (inv.description) lines.push(contentLine("DESCRIPTION", escapeText(inv.description)));
  if (inv.location) lines.push(contentLine("LOCATION", escapeText(inv.location)));
  if (/^https:\/\/\S+$/.test(inv.location)) lines.push(contentLine("URL", inv.location, { VALUE: "URI" }));
  lines.push(contentLine("ORGANIZER", `mailto:${inv.organizerEmail}`, { CN: inv.organizerName || undefined }));
  for (const a of attendees) lines.push(attendeeLine(a, method));
  lines.push(
    contentLine("STATUS", method === "CANCEL" ? "CANCELLED" : "CONFIRMED"),
    contentLine("TRANSP", "OPAQUE"),
    contentLine("CLASS", "PUBLIC"),
    "END:VEVENT",
    "END:VCALENDAR",
  );
  return serialize(lines);
}

export type ParsedReply = {
  uid: string;
  sequence: number;
  dtstamp: Date | null;
  attendee: string;
  partstat: string;
};

/**
 * Every attendee answer in an iCalendar text whose METHOD is REPLY. Anything
 * else (a REQUEST, a CANCEL, a PUBLISH, junk) gives an empty list.
 */
export function parseItipReplies(text: string): ParsedReply[] {
  const out: ParsedReply[] = [];
  for (const cal of parseCalendar(text)) {
    if (cal.name !== "VCALENDAR") continue;
    if ((prop(cal, "METHOD")?.value ?? "").trim().toUpperCase() !== "REPLY") continue;
    for (const ev of cal.components.filter((c) => c.name === "VEVENT")) {
      const uid = prop(ev, "UID")?.value.trim();
      if (!uid) continue;
      const seqRaw = Number(prop(ev, "SEQUENCE")?.value ?? "0");
      const sequence = Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : 0;
      const dtstamp = parseDateTime(prop(ev, "DTSTAMP"));
      for (const a of props(ev, "ATTENDEE")) {
        const email = calAddress(a.value);
        const partstat = (a.params.PARTSTAT ?? "").trim().toUpperCase();
        if (email && partstat) out.push({ uid, sequence, dtstamp, attendee: email, partstat });
      }
    }
  }
  return out;
}

export type ReplyDecision =
  | { apply: true; attendees: InvitationAttendee[] }
  | { apply: false; outcome: "stale_sequence" | "stale_dtstamp" | "not_attendee" | "cancelled" | "unsupported_partstat" | "unchanged" };

/** Whether a parsed reply changes the invitation, and the attendee list after it. Pure. */
export function decideReply(inv: Invitation, reply: ParsedReply): ReplyDecision {
  if (inv.status === "cancelled") return { apply: false, outcome: "cancelled" };
  const at = inv.attendees.findIndex((a) => a.email.toLowerCase() === reply.attendee);
  if (at < 0) return { apply: false, outcome: "not_attendee" };
  // An answer to an earlier version (the old time) says nothing about this one.
  if (reply.sequence < inv.sequence) return { apply: false, outcome: "stale_sequence" };
  const partstat = reply.partstat as PartStat;
  if (!["ACCEPTED", "DECLINED", "TENTATIVE", "NEEDS-ACTION"].includes(partstat)) return { apply: false, outcome: "unsupported_partstat" };
  const current = inv.attendees[at];
  const stamp = reply.dtstamp ? reply.dtstamp.toISOString() : null;
  if (current.respondedAt && stamp && stamp <= current.respondedAt) return { apply: false, outcome: "stale_dtstamp" };
  if (current.partstat === partstat && current.respondedAt && !stamp) return { apply: false, outcome: "unchanged" };
  const attendees = inv.attendees.map((a, i) => (i === at ? { ...a, partstat, respondedAt: stamp ?? new Date(0).toISOString() } : a));
  return { apply: true, attendees };
}

/** The booking code's word for an attendee's answer (lib/integrations/google-calendar.ts). */
export function attendeeResponseOf(inv: Invitation | null, email: string): "accepted" | "declined" | "tentative" | "needsAction" | "missing" {
  if (!inv || inv.status === "cancelled") return "missing";
  const a = inv.attendees.find((x) => x.email.toLowerCase() === email.trim().toLowerCase());
  if (!a) return "needsAction";
  return a.partstat === "ACCEPTED" ? "accepted" : a.partstat === "DECLINED" ? "declined" : a.partstat === "TENTATIVE" ? "tentative" : "needsAction";
}
