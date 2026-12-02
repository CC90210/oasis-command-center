/**
 * lib/email/auto-reply.ts - the email a person's own public submission gets
 * back at once (2026-12-01): the website check's "your report is saved"
 * (lib/site-scan/report-email.ts) and a public form's opt-in "got it, here is
 * what happens next" (lib/forms/auto-reply.ts).
 *
 * ONE PIPELINE, so no caller can skip a step:
 *   1. the kill switch: BRAVO_FORCE_DRY_RUN=1 sends nothing (and writes nothing);
 *   2. ONE ROW per thing answered: a lead_interactions row keyed by a
 *      deterministic provider_message_id and inserted with upsert-ignore, as
 *      lib/forms/transactional-outbox.ts does. A retry, a double click or a
 *      second Worker finds the row and sends nothing;
 *   3. AT MOST ONE A DAY PER ADDRESS, counted in the database (pair_attempts,
 *      lib/pair-rate-limit.ts claimCappedSlot, which every isolate shares; the
 *      in-memory rateLimit would not), so a stranger cannot use OASIS's public
 *      forms to mail someone else over and over. Fail closed: when it cannot
 *      count, nothing is sent and the row says so;
 *   4. the opt-out lists, as support mail reads them (oasisOptOutGate: the
 *      workspace's, the global ones and OASIS's own, fail closed);
 *   5. Cloudflare Email Sending as "OASIS AI" <support@oasisai.work>, replies to
 *      CC's own mailbox (OASIS_FOUNDER_MAILBOX), with the support footer and
 *      its opt-out link;
 *   6. the outcome written on the row, sent or not and why: never silent.
 *
 * No Gmail fallback: a refusal is written on the row and the caller reports it
 * (the website check's Telegram alert names it), and a place in the daily
 * allowance is given back whenever nothing left.
 */
import "server-only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { composeOasisMessage, oasisOptOutGate } from "@/lib/integrations/oasis-shared-gmail-send";
import { claimCappedSlot, type CappedSlot } from "@/lib/pair-rate-limit";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";
import {
  OASIS_FOUNDER_MAILBOX,
  provesNotSent,
  sendWithCloudflare,
  type CloudflareEmailBinding,
} from "@/lib/email/cloudflare-mail";

/** lead_interactions.provider of every auto-reply row; its provider_message_id is the caller's key. */
export const AUTO_REPLY_PROVIDER = "oasis_auto_reply";
/** One auto-reply per address in this window, across every surface that sends one. */
export const AUTO_REPLY_WINDOW_SECONDS = 24 * 60 * 60;
/** The display name on an auto-reply. */
export const AUTO_REPLY_FROM_NAME = "OASIS AI";

const ADDRESS = /^[^\s@<>,;:"\\()[\]]+@[^\s@<>,;:"\\()[\]]+\.[^\s@<>,;:"\\()[\]]+$/;

/** A deterministic key: sha256 over the parts, as transactional-outbox.ts keys its rows. */
export function autoReplyKey(...parts: string[]): string {
  return createHash("sha256").update(parts.join(":"), "utf8").digest("hex");
}

/** The daily-allowance key for an address: hashed, so no address sits in the limiter's table. */
export function autoReplySlotKey(address: string): string {
  return `auto-reply:${createHash("sha256").update(address.trim().toLowerCase(), "utf8").digest("hex").slice(0, 40)}`;
}

export type AutoReplyInput = {
  db: SupabaseClient;
  tenantId: string;
  leadId: string | null;
  to: string | null | undefined;
  /** The deterministic idempotency key (autoReplyKey). */
  key: string;
  /** lead_interactions.agent_source: which surface this answers. */
  source: string;
  subject: string;
  /** Plain text, before the support footer. Never the visitor's own free text. */
  body: string;
  metadata?: Record<string, unknown>;
  /** The log prefix. */
  label: string;
};

export type AutoReplyStatus = "sent" | "already_handled" | "skipped" | "failed" | "delivery_unknown" | "dry_run" | "invalid";
export type AutoReplyResult = { status: AutoReplyStatus; reason?: string; messageId?: string };

export type AutoReplyDeps = {
  binding?: CloudflareEmailBinding | null;
  /** Take a place in the daily allowance; claimCappedSlot otherwise. */
  slot?: (key: string, windowSeconds: number, cap: number) => Promise<CappedSlot>;
  now?: Date;
};

/** What an auto-reply's outcome reads as, for an alert or a log line. */
export function autoReplyOutcome(r: AutoReplyResult): string {
  switch (r.status) {
    case "sent":
      return "sent";
    case "already_handled":
      return "already handled earlier";
    case "dry_run":
      return "not sent (sending is switched off: dry run)";
    case "invalid":
      return "not sent (no usable email address)";
    case "skipped":
      return `not sent (${r.reason === "throttled" ? "this address already got an automatic email in the last 24 hours" : r.reason === "opted_out" ? "the address opted out of email" : r.reason ?? "skipped"})`;
    case "delivery_unknown":
      return `NOT CONFIRMED (${r.reason ?? "unknown"}; it may have gone, so it is not sent again)`;
    default:
      return `NOT sent (${r.reason ?? "unknown"})`;
  }
}

/**
 * Answer one public submission, once. Never throws; every outcome is in the
 * result, and (from the reservation on) on the row.
 */
export async function sendPublicAutoReply(input: AutoReplyInput, deps: AutoReplyDeps = {}): Promise<AutoReplyResult> {
  const to = String(input.to ?? "").trim().toLowerCase();
  if (!ADDRESS.test(to)) return { status: "invalid", reason: "no_usable_email" };
  if ((process.env.BRAVO_FORCE_DRY_RUN || "").trim() === "1") return { status: "dry_run" };
  const now = deps.now ?? new Date();
  const at = now.toISOString();

  // 2. The row first: whoever inserts it is the one who may send.
  const reserved = await input.db
    .from("lead_interactions")
    .upsert(
      {
        tenant_id: input.tenantId,
        lead_id: input.leadId,
        type: "email_queued",
        channel: "email",
        direction: "outbound",
        agent_source: input.source,
        provider: AUTO_REPLY_PROVIDER,
        provider_message_id: input.key,
        subject: input.subject.slice(0, 200),
        content: input.body,
        content_preview: input.body.slice(0, 1024),
        to_email: to,
        metadata: { ...(input.metadata ?? {}), status: "sending", intent: "transactional", reserved_at: at },
      },
      { onConflict: "provider,provider_message_id", ignoreDuplicates: true },
    )
    .select("id");
  if (reserved.error) {
    console.error(`[${input.label}] auto-reply not reserved; nothing sent`, { error: reserved.error.message });
    return { status: "failed", reason: "reserve_failed" };
  }
  const rowId = Array.isArray(reserved.data) && reserved.data[0] ? String((reserved.data[0] as { id: unknown }).id) : "";
  if (!rowId) return { status: "already_handled" };

  const finish = async (r: AutoReplyResult): Promise<AutoReplyResult> => {
    const sent = r.status === "sent";
    const write = await input.db
      .from("lead_interactions")
      .update({
        type: sent ? "email_sent" : "email_queued",
        ...(sent ? { sent_at: at } : {}),
        metadata: {
          ...(input.metadata ?? {}),
          status: r.status === "skipped" ? "skipped" : r.status,
          intent: "transactional",
          reserved_at: at,
          ...(sent ? { sent_at: at, sent_via: "cloudflare_email", message_id: r.messageId ?? null } : { send_error: r.reason ?? null }),
        },
      })
      .eq("id", rowId)
      .eq("tenant_id", input.tenantId);
    if (write.error) console.error(`[${input.label}] auto-reply outcome not recorded`, { status: r.status, error: write.error.message });
    if (r.status !== "sent") console.error(`[${input.label}] auto-reply ${r.status}`, { reason: r.reason ?? null });
    return r;
  };

  // 3. The daily allowance for this address. Fail CLOSED: an allowance that
  // cannot be counted is not a reason to let a stranger's address be mailed.
  const slot = await (deps.slot ?? ((k, w, c) => claimCappedSlot(k, null, w, c, { failClosed: true })))(autoReplySlotKey(to), AUTO_REPLY_WINDOW_SECONDS, 1);
  if (!slot.allowed) {
    await slot.release();
    return finish(slot.failedClosed ? { status: "failed", reason: "throttle_unavailable" } : { status: "skipped", reason: "throttled" });
  }

  // 4. The opt-out lists, fail closed: the workspace's own, the global ones, and
  // OASIS's own (where this email's footer link files an opt-out), as every
  // support mail reads them (oasisOptOutGate, purpose "support").
  const refused = await oasisOptOutGate({ tenantId: input.tenantId, to, purpose: "support" });
  if (refused) {
    await slot.release();
    return finish(refused.reason === "suppressed" ? { status: "skipped", reason: "opted_out" } : { status: "failed", reason: "suppression_check_failed" });
  }

  // 5. The support footer and its one-click opt-out, as every OASIS support mail carries.
  let composed: ReturnType<typeof composeOasisMessage>;
  try {
    composed = composeOasisMessage({
      to,
      subject: input.subject,
      body: input.body,
      fromAddress: OASIS_SUPPORT_EMAIL,
      purpose: "support",
      idempotencyKey: input.key,
      autoSubmitted: "auto-replied",
    });
  } catch (err) {
    await slot.release();
    return finish({ status: "failed", reason: `compose_failed: ${err instanceof Error ? err.message.slice(0, 120) : "error"}` });
  }
  const sent = await sendWithCloudflare(
    {
      from: { email: OASIS_SUPPORT_EMAIL, name: AUTO_REPLY_FROM_NAME },
      to,
      replyTo: OASIS_FOUNDER_MAILBOX,
      subject: composed.subject,
      text: composed.text,
      headers: composed.headers,
    },
    { ...("binding" in deps ? { binding: deps.binding ?? null } : {}), label: input.label },
  );
  if (sent.ok) return finish({ status: "sent", messageId: sent.messageId });
  if (!provesNotSent(sent.code)) return finish({ status: "delivery_unknown", reason: `cloudflare ${sent.code}` });
  await slot.release();
  return finish({ status: "failed", reason: `cloudflare ${sent.code}` });
}
