/**
 * The reminder cron's calendar step (app/api/cron/dispatch-founder-meeting-
 * reminders): clients' Accept / Decline read from conaugh@ on OASIS Mail
 * (./replies.ts) and invitation emails whose outcome was unknown finished
 * (./invitations.ts), BEFORE the due reminders, so a decline that just arrived
 * stops this run's reminders.
 *
 * WHEN. While new bookings are OASIS invitations, and for as long as any OASIS
 * invitation is still ahead (a booking keeps its provider after a switch back
 * to Google). Otherwise nothing is called and nothing counts.
 *
 * TIME (2026-12-03 review). The cron hands it a deadline: its run deadline
 * minus the time reserved for the sends. Both steps get it, so their loops stop
 * early and every OASIS Mail call is cut off at it; each step is also capped
 * (settleBy at deadline + CAP_GRACE_MS, room for a last database write), so not
 * even a hung call can eat the reminders' window. The send step runs only with
 * MIN_SEND_WINDOW_MS left; otherwise it waits for the next run (same keys).
 *
 * FAILURES. A poll that failed (ok:false: an OASIS Mail error, no client, no
 * time to start, or the cap) and a send step that threw or reported errors
 * each count once against the run, with one line saying why for the worker's
 * health row. A dead reader means declines go unread and a client who declined
 * would still be reminded, so it must show where the alerting looks.
 */

import "server-only";
import { effectiveBookingCalendarProvider } from "@/lib/booking/calendar-provider";
import { resolveOasisMailClient, type OasisMailClientResolution } from "@/lib/email/oasis-mail";
import { hasOpenInvitations, MIN_SEND_WINDOW_MS, reconcileInvitationSends } from "./invitations";
import { pollInvitationReplies, type ReplyPollResult } from "./replies";

/** How long past the deadline a step may take to finish its last database write before it is abandoned. */
export const CAP_GRACE_MS = 1_500;

export type InvitationSendsResult =
  | { considered: number; settled: number; errors: string[]; deferred?: number }
  | { skipped: string };

export type CalendarMailPassResult = {
  replies: ReplyPollResult | { skipped: string };
  /** null when the step did not apply (pass skipped, or no OASIS Mail client). */
  sends: InvitationSendsResult | null;
  /** 0, 1 or 2: a failed poll and a failed send step each count once against the run. */
  failures: number;
  /** One line for the worker's health row, or null. */
  problem: string | null;
};

export type CalendarMailPassInput = {
  /** Epoch ms by which both steps must be done. */
  deadline: number;
  now?: () => number;
  shouldRun?: () => Promise<boolean>;
  resolveClient?: () => Promise<OasisMailClientResolution>;
  poll?: typeof pollInvitationReplies;
  reconcile?: typeof reconcileInvitationSends;
  graceMs?: number;
};

async function oasisInvitationsInPlay(): Promise<boolean> {
  return effectiveBookingCalendarProvider() === "oasis" || (await hasOpenInvitations(new Date()));
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message.slice(0, 120) : fallback;
}

/**
 * `work`, or `fallback()` once `atMs` (epoch) has passed, whichever comes
 * first. The timer never outlives the race, and an abandoned `work` that fails
 * later is swallowed rather than surfacing as an unhandled rejection.
 */
export async function settleBy<T>(work: Promise<T>, atMs: number, fallback: () => T, now: () => number = Date.now): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback()), Math.max(0, atMs - now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

/**
 * Never throws: whatever happens in here, the cron goes on to the reminders.
 * Nothing inside is expected to throw (each step catches its own failures);
 * if something does, it counts once against the run and says why.
 */
export async function runCalendarMailPass(input: CalendarMailPassInput): Promise<CalendarMailPassResult> {
  try {
    return await calendarMailPass(input);
  } catch (error) {
    const why = message(error, "calendar_pass_failed");
    return {
      replies: { ok: false, error: `calendar_pass_failed: ${why}`, scanned: 0, replies: 0, applied: 0, cursor: null },
      sends: null,
      failures: 1,
      problem: `calendar step threw: ${why}`,
    };
  }
}

async function calendarMailPass(input: CalendarMailPassInput): Promise<CalendarMailPassResult> {
  const now = input.now ?? Date.now;
  const capAt = input.deadline + (input.graceMs ?? CAP_GRACE_MS);
  if (!(await (input.shouldRun ?? oasisInvitationsInPlay)())) {
    return { replies: { skipped: "no_oasis_invitations" }, sends: null, failures: 0, problem: null };
  }
  const mail = await (input.resolveClient ?? resolveOasisMailClient)();
  let replies: ReplyPollResult;
  let sends: InvitationSendsResult | null = null;
  if (!mail.ok) {
    replies = { ok: false, error: `oasis_mail_${mail.reason}`, scanned: 0, replies: 0, applied: 0, cursor: null };
  } else {
    const poll = input.poll ?? pollInvitationReplies;
    replies = await settleBy(
      poll({ client: mail.client, maxMessages: 100, deadline: input.deadline }).catch(
        (error: unknown): ReplyPollResult => ({ ok: false, error: message(error, "reply_poll_failed"), scanned: 0, replies: 0, applied: 0, cursor: null }),
      ),
      capAt,
      (): ReplyPollResult => ({ ok: false, error: "reply_poll_timed_out", scanned: 0, replies: 0, applied: 0, cursor: null }),
      now,
    );
    if (input.deadline - now() < MIN_SEND_WINDOW_MS) {
      sends = { skipped: "no_time_left" };
    } else {
      const reconcile = input.reconcile ?? reconcileInvitationSends;
      sends = await settleBy<InvitationSendsResult>(
        reconcile({ client: mail.client, deadline: input.deadline }).catch((error: unknown) => ({
          considered: 0, settled: 0, errors: [message(error, "reconcile_failed")],
        })),
        capAt,
        () => ({ considered: 0, settled: 0, errors: ["invitation_sends_timed_out"] }),
        now,
      );
    }
  }
  const problems: string[] = [];
  if (!replies.ok) problems.push(`replies ${replies.error ?? "failed"}`);
  if (sends && "errors" in sends && sends.errors.length) {
    problems.push(`invitation sends ${sends.errors[0]}${sends.errors.length > 1 ? ` (+${sends.errors.length - 1} more)` : ""}`);
  }
  return { replies, sends, failures: problems.length, problem: problems.length ? problems.join("; ") : null };
}
