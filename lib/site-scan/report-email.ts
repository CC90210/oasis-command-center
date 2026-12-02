/**
 * lib/site-scan/report-email.ts - what happens the moment a visitor's details
 * are attached to their website check (POST /api/scan/:id/claim, after
 * lib/site-scan/claim.ts claimScan succeeds), 2026-12-01:
 *
 *   1. THEY GET AN EMAIL, at once: "Your website check for <domain>", from
 *      "OASIS AI" <support@oasisai.work>, replies to CC (OASIS_FOUNDER_MAILBOX), with
 *      the link to their report (/scan/<id>, the page that showed it) and
 *      nothing they did not ask for. Seven visitors left their details between
 *      2026-11-28 and 12-01 and none got anything. One per scan, at most one a
 *      day per address, opt-outs honoured, outcome recorded: the shared
 *      pipeline, lib/email/auto-reply.ts.
 *   2. CC IS TOLD, on the sales desk's Telegram (lib/notify/alert-route.ts).
 *      No alert fired for a scan lead before this: the claim's form submit
 *      (free-scan) has no alert of its own, and the generic offer-page alert
 *      skips it (the scan has no offer-page document; hasOwnFunnelAlert now
 *      names it, so the two can never both fire). A claim made through the AI
 *      audit's form (free-scan switched off) already pages through
 *      notifyAiAuditStarted, so it is not paged twice. The alert says what
 *      became of the email.
 *
 * NEVER FOR A PARTNER'S SCAN. A partner site (Kelly McKenna Consulting, PR
 * #830) runs scans through a service binding with SCAN_PARTNER_KEY_*; those
 * leads are the partner's and live in its own database. A partner request
 * never gets a claim key (app/api/scan/route.ts), so it cannot claim; a claim
 * request that carries the partner headers anyway gets no email and no alert.
 *
 * The canary address (lib/email/mail-canary.ts) never pages CC.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SITE_ORIGIN } from "@/lib/marketing/routes";
import { safeGreetingName } from "@/lib/delivery/rules";
import { pipelineLeadUrl } from "@/lib/forms/lead-link";
import { recordAlertFailure } from "@/lib/forms/alert-failure";
import { clipAndEscape, escapeTelegramHtml } from "@/lib/notify/telegram-format";
import { pushWorkspaceAlert, type AlertDesk, type AlertPush } from "@/lib/notify/alert-route";
import { isMailCanaryAddress } from "@/lib/email/mail-canary";
import {
  autoReplyKey,
  autoReplyOutcome,
  sendPublicAutoReply,
  type AutoReplyDeps,
  type AutoReplyResult,
} from "@/lib/email/auto-reply";
import { PARTNER_HEADER, PARTNER_KEY_HEADER } from "@/lib/site-scan/partner";
import { SCAN_OFFER_SLUG } from "@/lib/site-scan/offer";

/** lead_interactions.agent_source of the report email. */
export const SCAN_REPORT_EMAIL_SOURCE = "site_scan_report";
/** recordAlertFailure's source when the scan's Telegram alert could not be delivered. */
export const SCAN_ALERT_SOURCE = "site_scan_alert";

/** The report's own page, the one the visitor watched it run on. */
export function scanReportUrl(scanId: string): string {
  return `${SITE_ORIGIN}/scan/${encodeURIComponent(scanId)}`;
}

/** One email per scan: the key every retry and every Worker computes the same. */
export function scanReportEmailKey(tenantId: string, scanId: string): string {
  return autoReplyKey("site-scan-report-email:v1", tenantId, scanId);
}

/** A request that came from a partner site's server, verified or not. */
export function isPartnerScanRequest(headers: { get(name: string): string | null }): boolean {
  return !!(headers.get(PARTNER_HEADER) ?? "").trim() || !!(headers.get(PARTNER_KEY_HEADER) ?? "").trim();
}

/** The email: plain, short, and only what they asked for. */
export function composeScanReportEmail(input: { domain: string; contactName: string | null; reportUrl: string }): { subject: string; body: string } {
  const domain = input.domain.replace(/[\r\n]+/g, " ").trim().slice(0, 150);
  return {
    subject: `Your website check for ${domain}`,
    body: [
      `Hi ${safeGreetingName(input.contactName)},`,
      "",
      `Your website check for ${domain} is saved. You can open the full report any time here:`,
      input.reportUrl,
      "",
      "A founder at OASIS reads every report, prices the fixes and emails you. If you have a question before then, reply to this email.",
      "",
      "The OASIS team",
    ].join("\n"),
  };
}

/** The sales desk's alert, Telegram HTML with every visitor-typed value escaped. */
export function scanLeadAlert(input: {
  domain: string;
  score: number | null;
  name: string | null;
  company: string | null;
  email: string | null;
  reportUrl: string;
  leadUrl: string;
  emailOutcome: string;
}): string {
  const e = escapeTelegramHtml;
  // clipAndEscape cuts whole characters, then escapes (tests/telegram-safe-cut.test.ts).
  const who = [input.name, input.company].filter(Boolean).map((v) => clipAndEscape(String(v), 200)).join(" · ") || "Someone";
  return [
    "🟢 New lead from the free website scan",
    "",
    who,
    input.email ? `✉️ ${e(input.email)}` : "",
    `🔗 ${e(input.domain)}${input.score === null ? "" : ` · score ${input.score}/100`}`,
    `<a href="${input.reportUrl}">Open their report</a>`,
    `Report email to them: ${e(input.emailOutcome)}`,
    "",
    "Meeting: unbooked - needs follow-up",
    `<a href="${input.leadUrl}">Open the lead in Command Center →</a>`,
  ]
    .filter((line, i, all) => line !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n");
}

export type ScanClaimFollowUp = {
  db: SupabaseClient;
  tenantId: string;
  headers: { get(name: string): string | null };
  claim: {
    alreadyClaimed: boolean;
    leadId: string;
    formSlug: string;
    scan: { id: string; domain: string; score: number | null };
    contact: { name: string | null; email: string | null; company: string | null };
  };
};

export type ScanClaimFollowUpDeps = AutoReplyDeps & {
  push?: (tenantId: string, text: string, opts?: { desk?: AlertDesk }) => Promise<AlertPush>;
};

export type ScanClaimFollowUpResult = {
  email: AutoReplyResult | { status: "partner" };
  alert: "sent" | "not_sent" | "skipped_repeat" | "skipped_audit_form" | "skipped_canary" | "skipped_partner";
};

/** The email, then the alert that names its outcome. Never throws. */
export async function followUpScanClaim(input: ScanClaimFollowUp, deps: ScanClaimFollowUpDeps = {}): Promise<ScanClaimFollowUpResult> {
  if (isPartnerScanRequest(input.headers)) {
    console.info("[site-scan.report-email] a partner's claim: no email and no alert, the lead is the partner's", { scanId: input.claim.scan.id });
    return { email: { status: "partner" }, alert: "skipped_partner" };
  }
  const { claim } = input;
  const reportUrl = scanReportUrl(claim.scan.id);
  const mail = composeScanReportEmail({ domain: claim.scan.domain, contactName: claim.contact.name, reportUrl });
  const email = await sendPublicAutoReply(
    {
      db: input.db,
      tenantId: input.tenantId,
      leadId: claim.leadId,
      to: claim.contact.email,
      key: scanReportEmailKey(input.tenantId, claim.scan.id),
      source: SCAN_REPORT_EMAIL_SOURCE,
      subject: mail.subject,
      body: mail.body,
      metadata: { scan_id: claim.scan.id, domain: claim.scan.domain, report_url: reportUrl },
      label: "site-scan.report-email",
    },
    deps,
  ).catch((err: unknown): AutoReplyResult => {
    console.error("[site-scan.report-email] threw", err instanceof Error ? err.message : String(err));
    return { status: "failed", reason: "threw" };
  });

  // One alert per claim: a retry of it (the same lead again, or the scan's email
  // already handled) pages nobody.
  if (claim.alreadyClaimed || email.status === "already_handled") return { email, alert: "skipped_repeat" };
  if (claim.formSlug !== SCAN_OFFER_SLUG) return { email, alert: "skipped_audit_form" };
  if (isMailCanaryAddress(claim.contact.email)) return { email, alert: "skipped_canary" };

  const text = scanLeadAlert({
    domain: claim.scan.domain,
    score: claim.scan.score,
    name: claim.contact.name,
    company: claim.contact.company,
    email: claim.contact.email,
    reportUrl,
    leadUrl: pipelineLeadUrl(claim.leadId),
    emailOutcome: autoReplyOutcome(email),
  });
  const pushed = await (deps.push ?? pushWorkspaceAlert)(input.tenantId, text, { desk: "sales" }).catch(
    (err: unknown): AlertPush => ({ delivered: false, outcome: `Not sent: ${err instanceof Error ? err.message : "error"}` }),
  );
  if (pushed.delivered) return { email, alert: "sent" };
  await recordAlertFailure({
    db: input.db,
    tenantId: input.tenantId,
    leadId: claim.leadId,
    source: SCAN_ALERT_SOURCE,
    label: "free website scan",
    reason: pushed.outcome,
    extra: `The report email to them: ${autoReplyOutcome(email)}.`,
    tag: "site-scan.report-email",
  });
  return { email, alert: "not_sent" };
}
