import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hasTickedConsent } from "@/lib/consent/ledger";
import { normalizeConsentSubject } from "@/lib/consent/ledger-disclosure";
import { publishAgentEvent } from "@/lib/manifest/events";
import { resolveSignerForOperator } from "@/lib/config/agents";
import { composeOasisMessage, oasisOptOutGate } from "@/lib/integrations/oasis-shared-gmail-send";
import { isDryRun } from "@/lib/integrations/send-mode";
import {
  OASIS_FOUNDER_MAILBOX,
  cloudflareEmailBinding,
  provesNotSent,
  sendWithCloudflare,
  type CloudflareEmailBinding,
} from "@/lib/email/cloudflare-mail";
import {
  DASHBOARD_EMAIL_CLAIM_LEASE_MS,
  dashboardEmailContent,
  dashboardEmailIdempotencyKey,
  dashboardEmailLane,
  dashboardEmailMetadata,
  isDashboardEmailLane,
  sentMetadata,
  terminalMetadata,
  withoutLiveLease,
  type DashboardEmailQueueRow,
} from "@/lib/leads/dashboard-email-sender";
import { SupabaseDashboardEmailSenderStore } from "@/lib/leads/dashboard-email-sender-store";

export const TRANSACTIONAL_OUTBOX_SOURCE = "ai_audit_transactional";
export const TRANSACTIONAL_OUTBOX_PROVIDER = "oasis_transactional_outbox";

type Channel = "email" | "sms";

export type QueueChannelResult = {
  queued: boolean;
  interactionId?: string;
  reason?: string;
  /** Email only: what the send at submit did (sendQueuedConfirmationNow). */
  immediate?: ImmediateSendResult;
};

/** The display name on the confirmation, from CC's own mailbox. */
export const CONFIRMATION_FROM_NAME = "Conaugh McKenna";

export type ImmediateSendResult = {
  /** sent | left_for_drain (the cron retries it) | delivery_unknown | suppressed | raced (someone else had it). */
  status: "sent" | "left_for_drain" | "delivery_unknown" | "suppressed" | "raced";
  reason?: string;
  messageId?: string;
};

export type ImmediateSendDeps = {
  /** The Worker's EMAIL binding, or null for "not bound"; looked up when absent. */
  binding?: CloudflareEmailBinding | null;
  now?: Date;
  claimToken?: () => string;
  optOut?: typeof oasisOptOutGate;
};

const QUEUE_COLUMNS =
  "id,tenant_id,lead_id,type,channel,direction,agent_source,provider,provider_message_id,subject,content,content_preview,to_email,metadata,created_at,sent_at";

/**
 * THE CONFIRMATION LEAVES AT SUBMIT (2026-12-01). The row queueOne just wrote
 * used to wait for the cron drain (app/api/cron/dashboard-email-sender), and
 * the drain waits on switches nobody can see from here. This tries it at once,
 * through Cloudflare Email Sending from CC's own mailbox (OASIS_FOUNDER_MAILBOX, the drain's OASIS_MAIL_FROM), with exactly the
 * message the drain would send (dashboardEmailContent + composeOasisMessage:
 * subject, body, signature, footer, List-Unsubscribe).
 *
 * The drain's own rules, so the two can never both send it: the row is claimed
 * by compare-and-set (queued -> sending, a claim token and a lease) before
 * anything leaves; on success the canonical email_sent receipt is written
 * first, then the row is marked sent with Cloudflare's message id. A refusal
 * that proves nothing left puts the row back as "retry" for the drain's next
 * pass (Gmail); a send that may have gone is delivery_unknown, as the drain
 * parks an ambiguous SMTP failure, never sent twice. No binding (local dev, a
 * deploy without it) leaves the row exactly as queued.
 *
 * THE DASHBOARD'S SEND MODE STILL DECIDES, as it does for the drain this
 * short-cuts: isDryRun("email") (BRAVO_FORCE_DRY_RUN, LIVE_SEND_EMAIL,
 * DASHBOARD_LIVE_SEND). In dry run the row is left queued and the AI-audit
 * alert says so ("not sent at once: dry_run"); the drain's own job switch
 * (OASIS_DASHBOARD_EMAIL_SENDER_FORWARD) is not needed for a send made here.
 */
export async function sendQueuedConfirmationNow(
  db: SupabaseClient,
  input: { tenantId: string; interactionId: string },
  deps: ImmediateSendDeps = {},
): Promise<ImmediateSendResult> {
  if (isDryRun("email")) return { status: "left_for_drain", reason: "dry_run" };
  const binding = "binding" in deps ? (deps.binding ?? null) : await cloudflareEmailBinding();
  if (!binding) return { status: "left_for_drain", reason: "not_bound" };

  const read = await db
    .from("lead_interactions")
    .select(QUEUE_COLUMNS)
    .eq("id", input.interactionId)
    .eq("tenant_id", input.tenantId)
    .maybeSingle();
  const row = (read.data as DashboardEmailQueueRow | null) ?? null;
  if (read.error || !row) return { status: "left_for_drain", reason: read.error ? "row_read_failed" : "row_missing" };
  const metadata = dashboardEmailMetadata(row.metadata);
  if (!isDashboardEmailLane(row) || dashboardEmailLane(row) !== "ai_audit_transactional" || metadata.status !== "queued") {
    return { status: "raced", reason: `status ${String(metadata.status ?? "unknown")}` };
  }

  const now = deps.now ?? new Date();
  const at = now.toISOString();
  const store = new SupabaseDashboardEmailSenderStore(db);
  const claimToken = (deps.claimToken ?? randomUUID)();
  const claimed: DashboardEmailQueueRow = {
    ...row,
    metadata: {
      ...metadata,
      status: "sending",
      claim_token: claimToken,
      claimed_at: at,
      lease_expires_at: new Date(now.getTime() + DASHBOARD_EMAIL_CLAIM_LEASE_MS).toISOString(),
    },
  };
  if (!(await store.compareAndSet(row, { status: "queued", claimedAt: null }, { metadata: claimed.metadata as Record<string, unknown> }))) {
    return { status: "raced" };
  }
  const attempts = Number(metadata.attempts ?? 0) + 1;
  const transition = async (write: Record<string, unknown>, sentAt?: string) => {
    const ok = await store
      .compareAndSet(claimed, { status: "sending", claimToken }, { metadata: write, ...(sentAt ? { sentAt } : {}) })
      .catch((error: unknown) => {
        console.error("[transactional-outbox] state write failed", { id: row.id, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
        return false;
      });
    if (!ok) console.error("[transactional-outbox] the claimed row changed under the send at submit", { id: row.id });
  };
  const backToDrain = (reason: string) =>
    transition({
      ...withoutLiveLease(dashboardEmailMetadata(claimed.metadata)),
      status: "retry",
      attempts,
      last_attempt_at: at,
      next_attempt_at: at,
      send_error: reason.slice(0, 500),
    });

  const message = dashboardEmailContent(row);
  // The same opt-out lists the drain's Gmail send reads, before anything leaves.
  const refused = await (deps.optOut ?? oasisOptOutGate)({ tenantId: row.tenant_id, to: message.to });
  if (refused?.reason === "suppressed") {
    await transition(terminalMetadata(claimed, "suppressed", at, `${refused.reason}: ${refused.error}`, attempts));
    return { status: "suppressed" };
  }
  if (refused) {
    await backToDrain(`${refused.reason}: ${refused.error}`);
    return { status: "left_for_drain", reason: refused.reason };
  }
  // A copy to a requesting rep is the Gmail path's (this send carries no Cc).
  if (message.copy) {
    await backToDrain("copied to a rep: left for the drain");
    return { status: "left_for_drain", reason: "has_copy" };
  }

  const composed = composeOasisMessage({
    to: message.to,
    subject: message.subject,
    body: message.body,
    signer: resolveSignerForOperator("", { brand: "oasis" }),
    fromAddress: OASIS_FOUNDER_MAILBOX,
    idempotencyKey: dashboardEmailIdempotencyKey(row),
  });
  const sent = await sendWithCloudflare(
    {
      from: { email: OASIS_FOUNDER_MAILBOX, name: CONFIRMATION_FROM_NAME },
      to: message.to,
      ...(composed.replyTo ? { replyTo: composed.replyTo } : {}),
      subject: composed.subject,
      text: composed.text,
      headers: composed.headers,
    },
    { binding, label: "ai-audit-confirmation" },
  );
  if (sent.ok) {
    // A receipt that cannot be written is said on the row itself: the email went,
    // and nothing scans a sent row to write one later.
    let receiptError: string | null = null;
    try {
      await store.recordReceipt(claimed, { at, via: "cloudflare_email", messageId: sent.messageId, fromAddress: OASIS_FOUNDER_MAILBOX });
    } catch (error) {
      receiptError = error instanceof Error ? error.message.slice(0, 200) : String(error);
      console.error("[transactional-outbox] receipt not recorded", { id: row.id, error: receiptError });
    }
    await transition(
      {
        ...sentMetadata(claimed, at),
        sent_via: "cloudflare_email",
        message_id: sent.messageId,
        from_address: OASIS_FOUNDER_MAILBOX,
        attempts,
        last_attempt_at: at,
        ...(receiptError ? { receipt_error: receiptError } : {}),
      },
      at,
    );
    return { status: "sent", messageId: sent.messageId };
  }
  if (!provesNotSent(sent.code)) {
    await transition(terminalMetadata(claimed, "delivery_unknown", at, `cloudflare ${sent.code}: it may have gone, so it is not sent again`, attempts));
    return { status: "delivery_unknown", reason: sent.code };
  }
  await backToDrain(`cloudflare ${sent.code}`);
  return { status: "left_for_drain", reason: sent.code };
}

export type QueueAiAuditConfirmationResult = {
  email: QueueChannelResult;
  sms: QueueChannelResult;
};

function deliveryKey(tenantId: string, leadId: string, channel: Channel): string {
  return createHash("sha256")
    .update(`ai-audit-confirmation:v1:${tenantId}:${leadId}:${channel}`, "utf8")
    .digest("hex");
}

async function queueOne(input: {
  db: SupabaseClient;
  tenantId: string;
  leadId: string;
  formId: string;
  channel: Channel;
  destination: string;
  subject?: string;
  body: string;
  consentBasis: "requested_service" | "explicit_sms_consent";
}): Promise<QueueChannelResult> {
  const providerMessageId = deliveryKey(input.tenantId, input.leadId, input.channel);
  const now = new Date().toISOString();
  const row = {
    tenant_id: input.tenantId,
    lead_id: input.leadId,
    type: input.channel === "email" ? "email_queued" : "sms_queued",
    channel: input.channel,
    direction: "outbound",
    agent_source: TRANSACTIONAL_OUTBOX_SOURCE,
    provider: TRANSACTIONAL_OUTBOX_PROVIDER,
    provider_message_id: providerMessageId,
    subject: input.subject?.slice(0, 200) || null,
    content: input.body,
    content_preview: input.body.slice(0, 1024),
    to_email: input.channel === "email" ? input.destination : null,
    to_phone: input.channel === "sms" ? input.destination : null,
    metadata: {
      status: "queued",
      attempts: 0,
      next_attempt_at: now,
      max_attempts: 5,
      outbox_kind: "ai_audit_confirmation",
      form_id: input.formId,
      intent: "transactional",
      consent_basis: input.consentBasis,
      queued_at: now,
    },
  };

  const inserted = await input.db
    .from("lead_interactions")
    .upsert(row, {
      onConflict: "provider,provider_message_id",
      ignoreDuplicates: true,
    })
    .select("id");
  if (inserted.error) {
    console.error("[transactional-outbox] queue failed", {
      tenant_id: input.tenantId,
      lead_id: input.leadId,
      channel: input.channel,
      error: inserted.error.message,
    });
    return { queued: false, reason: `queue_failed: ${inserted.error.message}` };
  }

  const saved = await input.db
    .from("lead_interactions")
    .select("id, metadata")
    .eq("tenant_id", input.tenantId)
    .eq("lead_id", input.leadId)
    .eq("provider", TRANSACTIONAL_OUTBOX_PROVIDER)
    .eq("provider_message_id", providerMessageId)
    .maybeSingle();
  if (saved.error || !saved.data) {
    const reason = saved.error?.message || "queued_row_not_found";
    console.error("[transactional-outbox] queue readback failed", {
      tenant_id: input.tenantId,
      lead_id: input.leadId,
      channel: input.channel,
      error: reason,
    });
    return { queued: false, reason };
  }

  const savedRow = saved.data as { id: string; metadata?: { status?: string } | string | null };
  let metadata: { status?: string } | null | undefined;
  if (typeof savedRow.metadata === "string") {
    try {
      const parsed: unknown = JSON.parse(savedRow.metadata);
      metadata = parsed && typeof parsed === "object"
        ? parsed as { status?: string }
        : null;
    } catch {
      console.error("[transactional-outbox] queued row has invalid metadata", {
        tenant_id: input.tenantId,
        lead_id: input.leadId,
        interaction_id: savedRow.id,
      });
      return { queued: false, interactionId: savedRow.id, reason: "invalid_queue_metadata" };
    }
  } else {
    metadata = savedRow.metadata;
  }
  const status = metadata?.status;
  const created = Array.isArray(inserted.data) && inserted.data.length > 0;
  if (!created) {
    return {
      queued: false,
      interactionId: savedRow.id,
      reason: status === "sent" ? "already_sent" : status === "queued" ? "already_queued" : status,
    };
  }
  return { queued: true, interactionId: savedRow.id };
}

/**
 * Queue the AI-audit receipt through the single Python send_gateway chokepoint.
 * Email is the requested-service receipt. SMS is queued only when the durable
 * consent ledger authorises the exact number that will receive it.
 */
export async function queueAiAuditConfirmation(input: {
  db: SupabaseClient;
  tenantId: string;
  leadId: string;
  formId: string;
  email: unknown;
  phone: unknown;
  emailSubject: string;
  emailBody: string;
  smsBody: string;
  /** Tests replace the binding, the clock and the opt-out read of the send at submit. */
  immediate?: ImmediateSendDeps;
}): Promise<QueueAiAuditConfirmationResult> {
  const email = normalizeConsentSubject("email", input.email);
  const phone = normalizeConsentSubject("sms", input.phone);

  const emailResult: QueueChannelResult = email
    ? await queueOne({
        ...input,
        channel: "email",
        destination: email,
        subject: input.emailSubject,
        body: input.emailBody,
        consentBasis: "requested_service",
      })
    : { queued: false, reason: "no_usable_email" };
  // The row this call wrote is sent now, not on the drain's next pass. A row
  // that was already there (a repeat submission) is the drain's: it may be
  // waiting on a retry this must not jump.
  if (emailResult.queued && emailResult.interactionId) {
    emailResult.immediate = await sendQueuedConfirmationNow(
      input.db,
      { tenantId: input.tenantId, interactionId: emailResult.interactionId },
      input.immediate ?? {},
    ).catch((error: unknown): ImmediateSendResult => {
      console.error("[transactional-outbox] send at submit threw; the drain has the row", error instanceof Error ? error.message.slice(0, 200) : String(error));
      return { status: "left_for_drain", reason: "threw" };
    });
  }

  let smsResult: QueueChannelResult = { queued: false, reason: "no_usable_phone" };
  if (phone) {
    const smsAllowed = await hasTickedConsent(input.db, {
      tenantId: input.tenantId,
      channel: "sms",
      destination: phone,
    });
    smsResult = smsAllowed
      ? await queueOne({
          ...input,
          channel: "sms",
          destination: phone,
          body: input.smsBody,
          consentBasis: "explicit_sms_consent",
        })
      : { queued: false, reason: "sms_consent_required" };
  }

  const queued = [emailResult, smsResult].filter((result) => result.queued && result.interactionId);
  for (const result of queued) {
    await publishAgentEvent({
      eventType: "BRAVO_TRANSACTIONAL_OUTBOUND_QUEUED",
      tenantId: input.tenantId,
      publisher: "dept:sales",
      targetAgent: "send_gateway",
      payload: {
        lead_id: input.leadId,
        interaction_id: result.interactionId,
        reason: "ai_audit_confirmation",
      },
    });
  }

  return { email: emailResult, sms: smsResult };
}
