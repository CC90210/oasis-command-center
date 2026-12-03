/**
 * The OASIS calendar provider for bookings: the same four operations the
 * booking service asks of Google (lib/integrations/google-calendar.ts), done
 * with our own invitations (lib/calendar/invitations.ts) and OASIS Mail.
 *
 *   create  -> an invitation row (UID fixed for life, SEQUENCE 0) + a REQUEST
 *              to each attendee. Idempotent on the booking request id.
 *   update  -> SEQUENCE + 1, every answer back to NEEDS-ACTION when the time
 *              moved, a REQUEST to each attendee. A retry of the same change
 *              sends nothing new (the ledger already holds it).
 *   cancel  -> SEQUENCE + 1, STATUS:CANCELLED, a CANCEL to everyone who may
 *              have received a REQUEST. An unknown or already-cancelled
 *              invitation is a successful retry, as a Google 404/410 is.
 *   read    -> the attendee's answer as last applied from their REPLY.
 *
 * The receipt has the shape the booking service stores for Google
 * (calendarId "oasis", eventId "oasiscal_..."), so updates, cancellations and
 * RSVP reads of this booking route back here by its event id
 * (lib/booking/calendar-provider.ts), whatever the switch says later.
 *
 * A booking needs an Oasis Meet room here (Google could fall back to Google
 * Meet; we have nothing to fall back to), and the organizer must be a mailbox
 * OASIS Mail serves (conaugh@oasisai.work), so replies come back to it.
 */

import "server-only";
import {
  eventTitle,
  founderMeetingInviteList,
  publicEventDescription,
  type CancelGoogleFounderMeetingInput,
  type CreateGoogleFounderMeetingInput,
  type FounderMeetingAttendeeResponse,
  type GoogleCalendarReceipt,
  type ReadFounderMeetingResponseInput,
  type UpdateGoogleFounderMeetingInput,
} from "@/lib/integrations/google-calendar";
import { isOasisMailIdentity, resolveOasisMailClient, type OasisMailClient, type OasisMailSendOptions } from "@/lib/email/oasis-mail";
import { teamInviteOrigin } from "@/lib/team-invite-email";
import {
  InvitationError,
  OASIS_CALENDAR_ID,
  deliverInvitation,
  insertInvitation,
  invitationIdFor,
  invitationUidFor,
  loadInvitation,
  possibleRecipients,
  saveInvitation,
  type DeliveryReport,
} from "./invitations";
import { attendeeResponseOf, type Invitation, type InvitationAttendee } from "./itip";

export const OASIS_CALENDAR_ORGANIZER_NAME_ENV = "OASIS_CALENDAR_ORGANIZER_NAME";
const DEFAULT_ORGANIZER_NAME = "OASIS AI Solutions";
const DEFAULT_OFFER_LABEL = "call";

export type OasisProviderDeps = {
  client?: OasisMailClient;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  sendOptions?: OasisMailSendOptions;
};

async function mailClient(deps: OasisProviderDeps): Promise<OasisMailClient> {
  if (deps.client) return deps.client;
  const resolved = await resolveOasisMailClient({ env: deps.env });
  if (!resolved.ok) throw new InvitationError(`oasis_mail_${resolved.reason}`);
  return resolved.client;
}

function organizerName(env: Record<string, string | undefined> = process.env): string {
  return (env[OASIS_CALENDAR_ORGANIZER_NAME_ENV] ?? "").replace(/[\r\n"]/g, "").trim().slice(0, 80) || DEFAULT_ORGANIZER_NAME;
}

function meetLinkOf(value: string | undefined, eventId?: string): string {
  const link = value?.trim() ?? "";
  if (!/^https:\/\/\S+$/.test(link)) throw new InvitationError("oasis_calendar_meet_room_required", eventId);
  return link;
}

function attendeesFor(input: { clientEmail: string; clientName?: string; openerEmail?: string; openerDisplayName?: string }, organizer: string): InvitationAttendee[] {
  return founderMeetingInviteList({
    clientEmail: input.clientEmail,
    clientName: input.clientName,
    openerEmail: input.openerEmail,
    openerDisplayName: input.openerDisplayName,
  })
    .filter((a) => a.email !== organizer)
    .map((a) => ({ email: a.email, ...(a.displayName ? { name: a.displayName } : {}), partstat: "NEEDS-ACTION" as const, respondedAt: null }));
}

function eventFields(input: CreateGoogleFounderMeetingInput | UpdateGoogleFounderMeetingInput, meetLink: string) {
  if (typeof input.clientAgenda !== "string" || !input.clientAgenda.trim()) throw new InvitationError("invalid_request");
  const start = Date.parse(input.meetingAt);
  const minutes = Number(input.durationMinutes);
  if (!Number.isFinite(start) || !Number.isInteger(minutes) || minutes < 5 || minutes > 480) throw new InvitationError("invalid_request");
  const label = input.offerLabel?.trim() || DEFAULT_OFFER_LABEL;
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + minutes * 60_000).toISOString(),
    timeZone: input.timezone || "America/Toronto",
    summary: eventTitle(minutes, label, input.company),
    description: publicEventDescription(minutes, label, input.clientAgenda, input.website, meetLink, input.meetingRecorded === true),
    location: meetLink,
  };
}

function receiptOf(inv: Invitation): GoogleCalendarReceipt {
  return {
    calendarId: OASIS_CALENDAR_ID,
    eventId: inv.id,
    htmlLink: `${teamInviteOrigin()}/schedule`,
    meetLink: inv.location,
    iCalUID: inv.uid,
    organizerEmail: inv.organizerEmail,
  };
}

/**
 * A REQUEST the client certainly did not get fails the booking, with the event
 * id attached so the booking saga cancels what was made. An unknown outcome
 * does not: the reminders cron finishes it with the same key
 * (reconcileInvitationSends), so it can never become a second email.
 */
function assertClientReached(report: DeliveryReport, clientEmail: string, eventId: string): void {
  const client = clientEmail.trim().toLowerCase();
  const refused = report.refused.find((r) => r.recipient === client);
  if (refused) throw new InvitationError(`oasis_invitation_refused:${refused.code}`, eventId);
  const retry = report.retry.find((r) => r.recipient === client);
  if (retry) throw new InvitationError(`oasis_invitation_not_sent:${retry.code}`, eventId);
  if (report.unknown.length) console.error("[oasis-calendar] invitation outcome unknown; the cron finishes it with the same key", { eventId, count: report.unknown.length });
}

/** Any failure after the invitation exists carries its id, so the booking saga can compensate. */
function withEventId(error: unknown, eventId: string): never {
  if (error instanceof InvitationError) throw error.eventId ? error : new InvitationError(error.code, eventId);
  throw new InvitationError(`oasis_calendar_failed:${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`, eventId);
}

export async function createOasisFounderMeeting(input: CreateGoogleFounderMeetingInput, deps: OasisProviderDeps = {}): Promise<GoogleCalendarReceipt> {
  const organizer = input.expectedOrganizerEmail.trim().toLowerCase();
  if (!isOasisMailIdentity(organizer)) throw new InvitationError("oasis_calendar_organizer_not_served");
  const id = invitationIdFor(input.tenantId, input.requestId);
  const fields = eventFields(input, meetLinkOf(input.meetingLink, id));
  const now = (deps.now ?? (() => new Date()))();
  // Before anything is stored: without a mail client there is nothing to undo.
  const client = await mailClient(deps);
  let inv = await insertInvitation({
    id,
    tenantId: input.tenantId,
    kind: "booking",
    uid: invitationUidFor(id),
    sequence: 0,
    status: "confirmed",
    organizerUserId: input.hostUserId,
    organizerEmail: organizer,
    organizerName: organizerName(deps.env),
    requestId: input.requestId,
    ...fields,
    attendees: attendeesFor(input, organizer),
    changedAt: now.toISOString(),
  }, now);
  try {
    if (inv.status === "cancelled") throw new InvitationError("oasis_invitation_cancelled", id);
    // A replay of this booking with a different time or room (the saga's takeover made a new room):
    // the stored invitation follows it, as a new SEQUENCE once anyone may have received the old one.
    if (inv.start !== fields.start || inv.end !== fields.end || inv.location !== fields.location || inv.description !== fields.description) {
      const sentBefore = (await possibleRecipients(inv.id)).length > 0;
      const next: Invitation = { ...inv, ...fields, sequence: sentBefore ? inv.sequence + 1 : inv.sequence, changedAt: now.toISOString() };
      if (!(await saveInvitation(inv, next, now))) throw new InvitationError("oasis_invitation_busy", id);
      inv = next;
    }
    const report = await deliverInvitation(inv, "REQUEST", inv.attendees.map((a) => a.email), { client, now: deps.now, sendOptions: deps.sendOptions });
    assertClientReached(report, input.clientEmail, id);
    return receiptOf(inv);
  } catch (error) {
    withEventId(error, id);
  }
}

export async function updateOasisFounderMeeting(input: UpdateGoogleFounderMeetingInput, deps: OasisProviderDeps = {}): Promise<GoogleCalendarReceipt> {
  const client = await mailClient(deps);
  const nowOf = deps.now ?? (() => new Date());
  for (let attempt = 0; attempt < 3; attempt++) {
    const inv = await loadInvitation(input.eventId);
    if (!inv || inv.tenantId !== input.tenantId) throw new InvitationError("oasis_invitation_missing", input.eventId);
    if (inv.status === "cancelled") throw new InvitationError("oasis_invitation_cancelled", inv.id);
    const fields = eventFields(input, meetLinkOf(input.meetingLink || inv.location, inv.id));
    const wanted = attendeesFor(input, inv.organizerEmail);
    const timeMoved = fields.start !== inv.start || fields.end !== inv.end;
    const sameText = fields.summary === inv.summary && fields.description === inv.description && fields.location === inv.location;
    const sameAttendees = wanted.map((a) => a.email).sort().join(",") === inv.attendees.map((a) => a.email).sort().join(",");
    if (!timeMoved && sameText && sameAttendees) {
      // A retry of a change already made: finish its sends (the ledger skips what went out).
      const report = await deliverInvitation(inv, "REQUEST", inv.attendees.map((a) => a.email), { client, now: deps.now, sendOptions: deps.sendOptions });
      assertClientReached(report, input.clientEmail, inv.id);
      return receiptOf(inv);
    }
    const previous = new Map(inv.attendees.map((a) => [a.email, a]));
    const attendees = wanted.map((a) => {
      const before = previous.get(a.email);
      // A new time asks everyone again (RFC 5546 §2.1.5); a text-only change keeps their answers.
      return before && !timeMoved ? { ...a, partstat: before.partstat, respondedAt: before.respondedAt ?? null } : a;
    });
    const now = nowOf();
    const next: Invitation = { ...inv, ...fields, attendees, sequence: inv.sequence + 1, changedAt: now.toISOString() };
    if (!(await saveInvitation(inv, next, now))) continue; // lost a race with a reply or another change: re-read
    const removed = inv.attendees.map((a) => a.email).filter((e) => !attendees.some((a) => a.email === e));
    if (removed.length) await deliverInvitation({ ...next, attendees: inv.attendees }, "CANCEL", removed, { client, now: deps.now, sendOptions: deps.sendOptions });
    const report = await deliverInvitation(next, "REQUEST", attendees.map((a) => a.email), { client, now: deps.now, sendOptions: deps.sendOptions });
    assertClientReached(report, input.clientEmail, next.id);
    return receiptOf(next);
  }
  throw new InvitationError("oasis_invitation_busy", input.eventId);
}

export async function cancelOasisFounderMeeting(input: CancelGoogleFounderMeetingInput, deps: OasisProviderDeps = {}): Promise<void> {
  const nowOf = deps.now ?? (() => new Date());
  for (let attempt = 0; attempt < 3; attempt++) {
    const inv = await loadInvitation(input.eventId);
    if (!inv || inv.tenantId !== input.tenantId) return; // already absent: a successful retry
    const recipients = await possibleRecipients(inv.id);
    if (inv.status === "cancelled") {
      if (recipients.length) await deliverInvitation(inv, "CANCEL", recipients, { client: await mailClient(deps), now: deps.now, sendOptions: deps.sendOptions });
      return;
    }
    const now = nowOf();
    const next: Invitation = { ...inv, status: "cancelled", sequence: inv.sequence + 1, changedAt: now.toISOString() };
    if (!(await saveInvitation(inv, next, now))) continue;
    // Only people who may have received a REQUEST are told; nobody else knows of the meeting.
    if (recipients.length) {
      const report = await deliverInvitation(next, "CANCEL", recipients, { client: await mailClient(deps), now: deps.now, sendOptions: deps.sendOptions });
      if (report.refused.length || report.unknown.length) console.error("[oasis-calendar] cancellation not confirmed for every recipient", { eventId: inv.id, refused: report.refused.length, unknown: report.unknown.length });
    }
    return;
  }
  throw new InvitationError("oasis_invitation_busy", input.eventId);
}

export async function readOasisFounderMeetingResponse(input: ReadFounderMeetingResponseInput): Promise<FounderMeetingAttendeeResponse> {
  const inv = await loadInvitation(input.eventId);
  if (inv && inv.tenantId !== input.tenantId) return "missing";
  return attendeeResponseOf(inv, input.attendeeEmail);
}
