/**
 * iMIP (RFC 6047): one invitation email per recipient, built as raw RFC 5322
 * bytes for OASIS Mail's POST /send-raw. The same shape Google Calendar sends,
 * which Gmail, Outlook and Apple Mail all recognise:
 *
 *   multipart/mixed
 *     multipart/alternative
 *       text/plain
 *       text/html
 *       text/calendar; method=REQUEST|CANCEL; charset=UTF-8
 *     application/ics; name="invite.ics"   (attachment, the same object)
 *
 * The MIME "method" parameter always equals the object's METHOD (RFC 6047
 * §2.4). Every part is base64 (line length and 8-bit safety); headers with
 * non-ASCII text are RFC 2047 encoded words. Date and Message-ID are left to
 * OASIS Mail, which stamps them (INTEGRATION.md §2). Pure.
 */

import { createHash } from "node:crypto";
import { buildItip, type Invitation, type ItipMethod } from "./itip";

export const INVITE_FILENAME = "invite.ics";

const CRLF = "\r\n";

function b64Lines(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return (b64.match(/.{1,76}/g) ?? [""]).join(CRLF);
}

/** An RFC 2047 encoded word when the value is not plain printable ASCII. */
export function encodeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  return /^[\x20-\x7E]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function mailbox(email: string, name?: string): string {
  const n = (name ?? "").replace(/["\\\r\n]/g, "").trim();
  if (!n) return `<${email}>`;
  return /^[\x20-\x7E]*$/.test(n) ? `"${n}" <${email}>` : `${encodeHeader(n)} <${email}>`;
}

/** "Thursday, December 10, 2026, 10:00 - 10:45 AM Eastern Time" in the invitation's zone. */
export function whenText(inv: Pick<Invitation, "start" | "end" | "timeZone">): string {
  const start = new Date(inv.start);
  const end = new Date(inv.end);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: inv.timeZone, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(start);
  const time = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: inv.timeZone, hour: "numeric", minute: "2-digit" }).format(d);
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: inv.timeZone, timeZoneName: "long" }).formatToParts(start).find((p) => p.type === "timeZoneName")?.value ?? inv.timeZone;
  return `${day}, ${time(start)} - ${time(end)} ${zone}`;
}

export function inviteSubject(inv: Invitation, method: ItipMethod): string {
  const when = new Intl.DateTimeFormat("en-US", { timeZone: inv.timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(inv.start));
  if (method === "CANCEL") return `Cancelled: ${inv.summary} @ ${when}`;
  return `${inv.sequence > 0 ? "Updated invitation" : "Invitation"}: ${inv.summary} @ ${when}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function bodies(inv: Invitation, method: ItipMethod): { text: string; html: string } {
  const who = inv.organizerName || inv.organizerEmail;
  const when = whenText(inv);
  const link = /^https:\/\/\S+$/.test(inv.location) ? inv.location : "";
  const lead = method === "CANCEL"
    ? `${who} cancelled this meeting.`
    : inv.sequence > 0 ? `${who} moved this meeting. Please confirm the new time.` : `${who} invited you to a meeting.`;
  const text = [
    lead,
    "",
    inv.summary,
    `When: ${when}`,
    ...(link && method !== "CANCEL" ? [`Join: ${link}`] : []),
    ...(inv.description && method !== "CANCEL" ? ["", inv.description] : []),
    "",
    method === "CANCEL" ? "Your calendar removes it when you open this email." : "Accept or decline from your calendar. The invitation is attached (invite.ics).",
  ].join("\n");
  const p = (s: string) => `<p style="margin:0 0 12px">${escapeHtml(s).replace(/\n/g, "<br>")}</p>`;
  const html = [
    '<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2328">',
    p(lead),
    `<p style="margin:0 0 4px;font-size:16px;font-weight:bold">${escapeHtml(inv.summary)}</p>`,
    p(`When: ${when}`),
    link && method !== "CANCEL" ? `<p style="margin:0 0 12px">Join: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>` : "",
    inv.description && method !== "CANCEL" ? p(inv.description) : "",
    p(method === "CANCEL" ? "Your calendar removes it when you open this email." : "Accept or decline from your calendar. The invitation is attached (invite.ics)."),
    "</body></html>",
  ].join("");
  return { text, html };
}

/** The complete message for one recipient, as bytes for /send-raw. */
export function buildInviteMessage(inv: Invitation, method: ItipMethod, recipient: string, now: Date): Uint8Array {
  const attendee = inv.attendees.find((a) => a.email.toLowerCase() === recipient.toLowerCase());
  const ics = buildItip(inv, method, now, [recipient]);
  const { text, html } = bodies(inv, method);
  const seed = createHash("sha256").update(`${inv.id}|${inv.sequence}|${method}|${recipient}`).digest("hex").slice(0, 24);
  const mixed = `mixed_${seed}`;
  const alt = `alt_${seed}`;
  const lines = [
    `From: ${mailbox(inv.organizerEmail, inv.organizerName)}`,
    `To: ${mailbox(recipient, attendee?.name)}`,
    `Subject: ${encodeHeader(inviteSubject(inv, method))}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    "",
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(text),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(html),
    `--${alt}`,
    `Content-Type: text/calendar; charset=UTF-8; method=${method}`,
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(ics),
    `--${alt}--`,
    "",
    `--${mixed}`,
    `Content-Type: application/ics; name="${INVITE_FILENAME}"`,
    `Content-Disposition: attachment; filename="${INVITE_FILENAME}"`,
    "Content-Transfer-Encoding: base64",
    "",
    b64Lines(ics),
    `--${mixed}--`,
    "",
  ];
  return new TextEncoder().encode(lines.join(CRLF));
}

/**
 * The Idempotency-Key of one logical send: the invitation, its SEQUENCE, the
 * method and the recipient. Never the bytes (DTSTAMP changes between attempts),
 * so a retry of the same change can never become a second email.
 */
export function inviteIdempotencyKey(invitationId: string, sequence: number, method: ItipMethod, recipient: string): string {
  return createHash("sha256").update(`oasis-calendar:v1|${invitationId}|${sequence}|${method}|${recipient.trim().toLowerCase()}`, "utf8").digest("hex");
}
