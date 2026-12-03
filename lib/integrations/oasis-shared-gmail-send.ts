/**
 * lib/integrations/oasis-shared-gmail-send.ts — send an OASIS rep's email from
 * ONE shared mailbox, with the rep CC'd.
 *
 * WHY THIS SHAPE (CC, 2026-09-08): "use my app password, then just CC/forward
 * the reps with their emails, and make this as easy as possible." One mailbox
 * for the whole team, not a Gmail connection per rep. A rep never has to set
 * anything up, and a new rep works on day one.
 *
 * WHAT IT REPLACES. Every OASIS rep email was going out through the bridge to
 * send_gateway on CC's own machine. That path is brand-correct and it works,
 * but it is only alive while that machine is. Five emails have sat queued since
 * 2026-08-20 because of it, and a rep sending into that silence cannot tell a
 * slow send from a dead one. This path runs from Vercel and does not care
 * whether any particular computer is switched on.
 *
 * THE REP IS CC'd, ALWAYS. Sending from a shared mailbox means the message
 * lands in nobody's personal Sent folder, so without the CC a rep has no copy
 * anywhere and a successful send is indistinguishable from a failure. That is
 * exactly what happened on 2026-09-08: a send the ledger recorded as delivered
 * was reported as never sent, and the rep pressed the button again.
 *
 * OASIS FOOTER, NOT THE DEFAULT. appendSignatureAndFooter defaults to SunBiz's
 * legal footer, which is correct for that portal and false on an OASIS lead
 * (wrong company, wrong country, and it tells a cold prospect they submitted a
 * funding inquiry). `brand: "oasis"` is not optional here.
 *
 * NEVER THROWS. Returns a typed result so the route can fall back to the bridge
 * exactly as it does today. Until the credential is stored this returns
 * `not_configured` on every call and the existing path carries on unchanged.
 *
 * SUPPORT MAIL (2026-10-01). `purpose: "support"` is OASIS's system mail to its
 * clients and its desk (lib/email/support-mailbox.ts lists the callers). It
 * leaves from support@oasisai.work once SUPPORT_GMAIL_USER +
 * SUPPORT_GMAIL_APP_PASSWORD are on the Worker, and from the shared mailbox
 * below until then (one log line says so). Either way its Reply-To is
 * support@, so a client's answer lands where the desk works, and it carries
 * the support footer. Its opt-out is the recipient's own link to
 * /unsubscribe (the one-click List-Unsubscribe header and the footer), never a
 * reply: support@ is read by a person and nothing there records an opt-out.
 * Sales mail (the default) never reads the support credential and is
 * unchanged.
 *
 * OASIS MAIL (2026-12-03). The name says Gmail; the transport may not be. With
 * OASIS_MAIL_TRANSPORT=oasis-mail, createSmtpTransport hands this sender's
 * mail (the Worker's own credential for conaugh@ / support@) to OASIS Mail's
 * /send-raw instead of smtp.gmail.com: same composed message, the
 * Idempotency-Key from `idempotencyKey` (via the Message-ID derived from it),
 * the Sent copy kept by OASIS Mail. An outcome it cannot confirm comes back as
 * reason "delivery_unknown", never as a refusal, and nothing here retries it
 * through Gmail. lib/email/oasis-mail-transport.ts has the rules.
 */

import "server-only";
import { getTenantIntegrationBundle } from "@/lib/tenant-integration-store";
import { checkEmailSuppressed } from "@/lib/lead-interactions-queries";
import { appendSignatureAndFooter, type EmailSigner } from "@/lib/config/email-signature";
import { finalizeCopyList } from "@/lib/leads/lead-copy-recipients";
import { mailboxBrandConflict } from "@/lib/email/brand-for-tenant";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";
import { OASIS_PIPELINE_ASSIGNMENT_EMAILS } from "@/lib/team";
import {
  OASIS_SUPPORT_FROM_NAME,
  OASIS_SUPPRESSION_BRAND,
  OASIS_SUPPRESSION_TENANT_ID,
  logSupportSenderFallback,
  resolveSupportMailbox,
  type OasisMailPurpose,
} from "@/lib/email/support-mailbox";
import { unsubscribeApiUrl, unsubscribeUrl } from "@/lib/email/tracked-html";
import {
  gmailMessageIdForIdempotencyKey,
  smtpFailureReason,
} from "@/lib/integrations/email-delivery-safety";

/**
 * `tenant_integration_credentials.service` holding the shared OASIS mailbox.
 *
 * Deliberately NOT "gws". That service key is the Google Workspace row the
 * integrations settings page already manages for Calendar/Drive/Docs, and
 * overloading it would mean a rep rotating a Calendar credential silently
 * changes who outbound sales email comes from. A separate key keeps the two
 * decisions separate.
 */
export const OASIS_MAIL_SERVICE = "oasis_gmail";

/** The most ids a References header carries: the thread's root and its newest. */
const MAX_REFERENCES = 11;

/** A Message-ID fit for a threading header ("<local@domain>", nothing else), or null. */
function threadId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  return /^<[^<>\s]{1,996}>$/.test(v) ? v : null;
}

export type OasisSharedSendResult =
  | { ok: true; provider: "oasis_shared_gmail"; gmail_message_id: string; from_address: string }
  | {
      ok: false;
      provider: "oasis_shared_gmail";
      reason: "not_configured" | "brand_mismatch" | "send_failed" | "delivery_unknown" | "suppressed" | "suppression_error";
      error: string;
    };

/** True when the shared OASIS mailbox is configured, by env or by tenant row. */
export async function oasisSharedMailboxConfigured(tenantId: string): Promise<boolean> {
  return !!(await resolveOasisMailboxFrom(tenantId));
}

/**
 * The address OASIS mail leaves from, or null.
 *
 * Exported so CALLERS can exclude it from a Cc list. The shared sender already
 * filters its own From, but the bridge fallback sends from the same mailbox
 * without that knowledge — so a send that fell through to the bridge could
 * still copy the sending address onto its own message, which is the exact
 * duplication this work removes. Resolving it once in the route closes every
 * transport at the same point.
 */
export async function resolveOasisMailboxFrom(tenantId: string): Promise<string | null> {
  const envFrom = (process.env.OASIS_MAIL_FROM || "").trim();
  if (envFrom && (process.env.OASIS_MAIL_APP_PASSWORD || "").trim()) return envFrom;
  if (!tenantId) return null;
  const b = await getTenantIntegrationBundle(tenantId, OASIS_MAIL_SERVICE).catch(
    () => ({}) as Record<string, string>,
  );
  const from = (b.from_address || "").trim();
  return from && (b.app_password || "").trim() ? from : null;
}

/**
 * The address OASIS SUPPORT mail leaves from: support@oasisai.work once its
 * credential is on the Worker, else the shared mailbox above, else null. The
 * Clients hub reads it to decide whether OASIS can write to a client at all
 * and to name the mailbox on a dry run; sendOasisSharedGmail with
 * `purpose: "support"` resolves the same way.
 */
export async function resolveOasisSupportMailboxFrom(tenantId: string): Promise<string | null> {
  const support = resolveSupportMailbox();
  return support.ok ? support.address : resolveOasisMailboxFrom(tenantId);
}

/**
 * The exact message object handed to nodemailer.
 *
 * SEPARATED SO IT CAN BE PROVEN. Everything CC reported was wrong lives in these
 * headers, and every previous test of this feature asserted on source text
 * rather than on a composed message — which is how From/Cc/Reply-To all being
 * one address survived review. The send path needs a database (suppression) and
 * a credential, so nothing downstream of it could ever be exercised in a unit
 * test; this can, with no stubbing at all.
 *
 * PURE. Same inputs, same message, no I/O. (Support mail's opt-out links also
 * read the deployment's link origin and signing secret, as every tracked link
 * does: lib/email/tracked-html.ts.)
 */
export function composeOasisMessage(args: {
  to: string;
  cc?: string | string[] | null;
  replyTo?: string | null;
  subject: string;
  body: string;
  html?: string | null;
  signer?: EmailSigner | null;
  fromAddress: string;
  idempotencyKey?: string;
  /** "support": Reply-To support@, support footer with the recipient's opt-out link, one-click List-Unsubscribe, no address-derived sign-off. */
  purpose?: OasisMailPurpose;
  /** The client's message this answers ("<id>"): the In-Reply-To header, so it threads in their mail client. */
  inReplyTo?: string | null;
  /** The thread so far, oldest first: the References header. */
  references?: readonly string[] | null;
  /**
   * "auto-replied" (RFC 3834) on a message no person wrote, the support desk's
   * instant acknowledgement: a client's out-of-office then never answers it,
   * and nothing on our side answers theirs.
   */
  autoSubmitted?: "auto-replied" | null;
}): {
  from: string;
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  headers: Record<string, string>;
  text: string;
  html?: string;
} {
  const { fromAddress } = args;
  const support = args.purpose === "support";
  // Threading headers carry only well-formed ids: a value with whitespace, a
  // line break or a stray bracket is header injection, not a Message-ID.
  const inReplyTo = threadId(args.inReplyTo);
  const allRefs = [...new Set((args.references ?? []).map(threadId).filter((v): v is string => v !== null))];
  // The root and the newest: a client's mail client threads on either.
  const references = allRefs.length > MAX_REFERENCES ? [allRefs[0], ...allRefs.slice(-(MAX_REFERENCES - 1))] : allRefs;

  // Never copy the recipient, and never copy THIS MAILBOX. Sending from the
  // shared address and Cc'ing it puts a duplicate beside the copy already in its
  // own Sent folder — the header CC saw on 2026-09-09 read From, Cc and Reply-To
  // all conaugh@oasisai.work.
  const ccList = finalizeCopyList(args.cc, { to: args.to, fromAddress });
  const excluded = new Set([args.to.trim().toLowerCase(), fromAddress.toLowerCase()]);

  // Replies go to the person who OWNS the lead, not to the shared mailbox —
  // otherwise the prospect answers into an inbox nobody watches, which is the
  // same invisibility the Cc exists to fix, one step later in the conversation.
  //
  // SUPPORT MAIL ANSWERS TO SUPPORT, whatever mailbox it left from: the inbox
  // the desk works is the one a client's reply has to reach, and the one the
  // published contact names. A caller's replyTo is not consulted.
  const replyToCandidate = (args.replyTo || "").trim();
  const replyTo = support
    ? OASIS_SUPPORT_EMAIL
    : replyToCandidate && !excluded.has(replyToCandidate.toLowerCase())
      ? replyToCandidate
      : ccList[0];

  return {
    // The display name only on the real support mailbox: "OASIS AI Support"
    // in front of another address would misname who sent it.
    from: support && fromAddress.toLowerCase() === OASIS_SUPPORT_EMAIL ? `"${OASIS_SUPPORT_FROM_NAME}" <${fromAddress}>` : fromAddress,
    to: args.to,
    ...(ccList.length ? { cc: ccList.join(", ") } : {}),
    ...(replyTo ? { replyTo } : {}),
    subject: args.subject,
    ...(args.idempotencyKey
      ? { messageId: gmailMessageIdForIdempotencyKey(args.idempotencyKey) }
      : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references.length ? { references } : {}),
    // SALES: the opt-out is "reply UNSUBSCRIBE", stated in both parts. Declaring
    // it as a header too lets a mail client offer its own one-click control and
    // keeps filters from treating a branded HTML message as unattributed bulk.
    // It points at the mailbox that is actually read, and matches the
    // instruction in the footer rather than inventing a second mechanism.
    //
    // SUPPORT: the RFC 8058 one-click URL, so a mail client's "Unsubscribe"
    // records the opt-out at once (/api/unsubscribe writes email_suppressions,
    // the list every sender checks). No mailto: a reply would reach support@,
    // where a person reads it and nothing records it.
    headers: {
      ...(support
        ? {
            "List-Unsubscribe": `<${unsubscribeApiUrl(args.to, OASIS_SUPPRESSION_BRAND)}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : { "List-Unsubscribe": `<mailto:${fromAddress}?subject=UNSUBSCRIBE>` }),
      ...(args.autoSubmitted === "auto-replied" ? { "Auto-Submitted": "auto-replied" } : {}),
    },
    // PLAIN TEXT STAYS THE SOURCE OF TRUTH. appendSignatureAndFooter is a
    // plain-text helper — it joins with "\n\n---\n" and detects an existing
    // signature by comparing the last LINE — so it is applied here and never to
    // the markup, which carries its own. Sending both parts means a client that
    // refuses HTML still gets the whole message rather than a blank.
    text: appendSignatureAndFooter(args.body, {
      signer: args.signer,
      fromAddress,
      brand: "oasis",
      purpose: args.purpose,
      // Support mail's footer links the recipient's own /unsubscribe page.
      ...(support ? { unsubscribeUrl: unsubscribeUrl(args.to, OASIS_SUPPRESSION_BRAND) } : {}),
    }),
    ...(args.html ? { html: args.html } : {}),
  };
}

export type OasisSharedSendArgs = {
  tenantId: string;
  to: string;
  /**
   * Who to copy: the lead's assigned rep first, then the sender. Accepts a
   * single address for older callers. Anything equal to `to` or to this
   * mailbox's own From address is dropped below — this is the only layer that
   * knows the From address, and copying it produced the redundant
   * From/Cc/Reply-To-all-one-address header CC reported on 2026-09-09.
   */
  cc?: string | string[] | null;
  /** Where replies go. Defaults to the first copy recipient. */
  replyTo?: string | null;
  subject: string;
  body: string;
  /**
   * Branded HTML alternative. `body` remains the plain-text part, so both are
   * sent (multipart/alternative) and a client that refuses HTML still gets a
   * readable message. Must already carry its own signature and footer:
   * appendSignatureAndFooter is plain-text only and is applied to `body` alone.
   */
  html?: string | null;
  /** The acting rep, so the sign-off is theirs and not the mailbox owner's. */
  signer?: EmailSigner | null;
  idempotencyKey?: string;
  /**
   * "support" for OASIS's system mail to its clients and its desk: from
   * support@ when its credential exists (else this mailbox, logged), replies
   * to support@, support footer. Omitted = "sales", unchanged.
   */
  purpose?: OasisMailPurpose;
  /** Threading (composeOasisMessage): the message this answers and the thread so far. */
  inReplyTo?: string | null;
  references?: readonly string[] | null;
  /** "auto-replied": the desk's instant acknowledgement (RFC 3834). */
  autoSubmitted?: "auto-replied" | null;
  /**
   * A REPLY TO THE RECIPIENT'S OWN SUPPORT TICKET (CC's decision, 2026-10-01).
   * It answers a request the client made, so it is transactional: it goes out
   * even after they opted out of marketing (CASL s.6(5)(b): a message sent in
   * response to the recipient's own request is not a commercial solicitation).
   * See isOwnTicketReply for how narrow this is.
   */
  ownTicketReply?: OwnTicketReply | null;
  /**
   * AN ALERT TO OASIS'S OWN TEAM: the desk telling the founders about a new
   * ticket or a missed reply time. Internal operational mail, not a commercial
   * message, so the opt-out list does not stop it. An unsigned opt-out anyone
   * can file for a founder's address used to silence the desk's alerts
   * (reviewer of OCC #711). Honoured only when every recipient, To and Cc, is
   * on the team list (isInternalTeamAlert).
   */
  internalAlert?: boolean | null;
};

/**
 * Is this an alert to OASIS's own team, which the opt-out list does not stop?
 * The caller's flag AND every recipient on the team list
 * (OASIS_PIPELINE_ASSIGNMENT_EMAILS), so the flag can never carry mail to
 * anyone else past an opt-out.
 */
export function isInternalTeamAlert(args: Pick<OasisSharedSendArgs, "internalAlert" | "to" | "cc">): boolean {
  if (args.internalAlert !== true) return false;
  const team = new Set<string>(OASIS_PIPELINE_ASSIGNMENT_EMAILS.map((a) => a.toLowerCase()));
  const cc = Array.isArray(args.cc) ? args.cc : args.cc ? args.cc.split(",") : [];
  const recipients = [args.to, ...cc].map((a) => (a || "").trim().toLowerCase()).filter(Boolean);
  return recipients.length > 0 && recipients.every((a) => team.has(a));
}

/**
 * Who a reply to an own ticket is for: the ticket and the address it records
 * as its requester (support_tickets.client_email), read by the caller from the
 * ticket row, never from anything the recipient sent.
 */
export type OwnTicketReply = { ticketId: string; requester: string };

/**
 * Is this send a reply to the recipient's OWN support ticket, which the
 * opt-out list does not stop? Deliberately narrow, all four at once:
 *   - support mail (purpose "support"): OASIS's desk, never a sales email;
 *   - it names a ticket (ownTicketReply.ticketId);
 *   - it goes to exactly that ticket's requester, and to nobody else on To
 *     (the Cc line is still checked by the approvals executor);
 *   - it is a REPLY: the caller is the desk's reply path
 *     (lib/delivery/notify.ts sendTicketReplyEmail), used by a teammate's
 *     public reply and by an approved reply draft. The instant
 *     acknowledgement never sets it, so an opted-out sender gets no
 *     acknowledgement.
 * A suppression stops every other email to the same address as before.
 */
export function isOwnTicketReply(args: Pick<OasisSharedSendArgs, "purpose" | "to" | "ownTicketReply">): boolean {
  const own = args.ownTicketReply;
  if (args.purpose !== "support" || !own) return false;
  const requester = (own.requester || "").trim().toLowerCase();
  return !!own.ticketId && !!requester && requester === (args.to || "").trim().toLowerCase();
}

export async function sendOasisSharedGmail(args: OasisSharedSendArgs): Promise<OasisSharedSendResult> {
  // THE TWO EXCEPTIONS TO THE OPT-OUT GATE: a reply to the recipient's own
  // ticket (isOwnTicketReply), and an alert to OASIS's own team
  // (isInternalTeamAlert). Everything else, the desk's acknowledgement
  // included, is checked below exactly as before.
  if (isOwnTicketReply(args) || isInternalTeamAlert(args)) return sendAfterOptOutGate(args);
  const refused = await oasisOptOutGate(args);
  if (refused) return { ok: false, provider: "oasis_shared_gmail", ...refused };
  return sendAfterOptOutGate(args);
}

/**
 * The opt-out gate, on its own: null when the address may be written to, else
 * why not ("suppressed", or "suppression_error" for a lookup that failed).
 * Exported so the same mail sent another way first (the support desk's
 * acknowledgement through Cloudflare Email Sending, lib/delivery/notify.ts)
 * reads the same lists the same way before anything leaves.
 */
export async function oasisOptOutGate(
  args: Pick<OasisSharedSendArgs, "tenantId" | "to" | "purpose">,
): Promise<{ reason: "suppressed" | "suppression_error"; error: string } | null> {
  // OPT-OUT GATE FIRST, before any credential work or send. Fail closed: a
  // suppression lookup that errors must not be read as "not suppressed".
  // checkEmailSuppressed CATCHES ITS OWN ERRORS and returns
  // { suppressed: false, checkFailed: true } rather than throwing
  // (lib/lead-interactions-queries.ts:144-147). So a try/catch around it is
  // dead code, and reading only `.suppressed` treats a FAILED LOOKUP as
  // "not suppressed" and emails someone who may have opted out. `checkFailed`
  // is the whole point of the return shape and has to be read.
  //
  // SUPPORT MAIL ALSO READS OASIS'S OWN LIST. Its opt-out link files under
  // OASIS's own workspace (OASIS_SUPPRESSION_TENANT_ID), so support mail sent
  // from another of OASIS's workspaces checks that list as well as its own.
  const optOutLists =
    args.purpose === "support" && args.tenantId !== OASIS_SUPPRESSION_TENANT_ID
      ? [args.tenantId, OASIS_SUPPRESSION_TENANT_ID]
      : [args.tenantId];
  let supp: { suppressed: boolean; checkFailed: boolean } = { suppressed: false, checkFailed: false };
  try {
    for (const listTenant of optOutLists) {
      supp = await checkEmailSuppressed(listTenant, args.to);
      if (supp.checkFailed || supp.suppressed) break;
    }
  } catch (e) {
    // Belt and braces: it does not throw today, but a future rewrite that does
    // must not silently become a fail-open.
    return {
      reason: "suppression_error",
      error: e instanceof Error ? e.message.slice(0, 200) : "suppression_check_failed",
    };
  }
  if (supp.checkFailed) {
    return {
      reason: "suppression_error",
      error: "suppression lookup failed; refusing to send rather than assume consent",
    };
  }
  if (supp.suppressed) {
    return {
      reason: "suppressed",
      error: "recipient in email_suppressions",
    };
  }
  return null;
}

/** Everything after the opt-out gate: the credential, the brand guard, the message, the send. */
async function sendAfterOptOutGate(args: OasisSharedSendArgs): Promise<OasisSharedSendResult> {
  // CREDENTIAL SOURCE: Vercel env FIRST, tenant row second.
  //
  // The repo's own security posture puts deployment secrets in Vercel env, and
  // a review of the first cut of this feature flagged the alternative — a local
  // file feeding a provisioning script — as the wrong path. Env also removes a
  // sharp edge that has no upside here: a tenant row is encrypted at rest with
  // BRAVO_FIELD_ENCRYPTION_KEY, so a row written under any other key stores
  // successfully and is undecryptable in production, silently, with sends just
  // falling back to the bridge and nobody learning why.
  //
  // The tenant row is kept as the second source because it is PER-TENANT, and
  // env is not. Today OASIS is one workspace with one sending mailbox; the day
  // a second one needs its own address, it sets a row and that row wins for it
  // without disturbing this one.
  //
  // SUPPORT MAIL FIRST tries support@oasisai.work (SUPPORT_GMAIL_USER +
  // SUPPORT_GMAIL_APP_PASSWORD, lib/email/support-mailbox.ts). Sales mail never
  // reads that credential.
  const support = args.purpose === "support" ? resolveSupportMailbox() : null;
  const envFrom = (process.env.OASIS_MAIL_FROM || "").trim();
  const envPassword = (process.env.OASIS_MAIL_APP_PASSWORD || "").trim();
  const bundle = support?.ok
    ? ({ from_address: support.address, app_password: support.password } as Record<string, string>)
    : envFrom && envPassword
      ? ({ from_address: envFrom, app_password: envPassword } as Record<string, string>)
      : await getTenantIntegrationBundle(args.tenantId, OASIS_MAIL_SERVICE).catch(
          () => ({}) as Record<string, string>,
        );
  let fromAddress = (bundle.from_address || "").trim();
  // Strip ALL whitespace, not just the ends. Google displays an app password as
  // four spaced groups, and a value pasted that way is 19 characters for a
  // 16-character secret — which authenticates against IMAP in some clients and
  // returns 535 on SMTP, so the channel looks half-alive and the failure reads
  // as a wrong password when it is really a formatting one. The SunBiz path
  // learned this on 2026-07-02; inherited here rather than re-learned.
  let appPassword = (bundle.app_password || "").replace(/\s+/g, "");
  // AN ALERT TO OASIS'S OWN TEAM, LAST RESORT (2026-10-26): the Worker's own
  // Gmail login (GMAIL_USER + GMAIL_APP_PASSWORD, the pair the "gws" service
  // reads), the same last resort account-security mail already uses
  // (lib/auth-email.ts). Production had neither support@ nor an oasis_gmail
  // mailbox, so every alert that fell back to email went nowhere, the desk's
  // founder alerts included. Only for isInternalTeamAlert (every recipient on
  // the team list), and the brand guard below still refuses a mailbox outside
  // oasisai.work, so this can only ever be OASIS mail to OASIS's own team.
  if ((!fromAddress || !appPassword) && isInternalTeamAlert(args)) {
    const gwsFrom = (process.env.GMAIL_USER || "").trim();
    const gwsPassword = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
    if (gwsFrom && gwsPassword) {
      fromAddress = gwsFrom;
      appPassword = gwsPassword;
    }
  }
  // Support mail that cannot leave from support@ says so, once, whether it
  // goes out from the shared mailbox instead or not at all. The idempotency
  // key's prefix names the surface (support-ack, support-reply, client-email).
  if (support && !support.ok) {
    logSupportSenderFallback(
      (args.idempotencyKey || "").split(":")[0] || "oasis-mail",
      support,
      fromAddress && appPassword ? fromAddress : null,
    );
  }
  if (!fromAddress || !appPassword) {
    return {
      ok: false,
      provider: "oasis_shared_gmail",
      reason: "not_configured",
      error:
        support && !support.ok
          ? `${OASIS_SUPPORT_EMAIL} cannot send (${support.detail}) and no ${OASIS_MAIL_SERVICE} mailbox is configured`
          : `no ${OASIS_MAIL_SERVICE} from_address/app_password for this tenant`,
    };
  }

  // THE MAILBOX MUST BE ENTITLED TO THE BRAND.
  //
  // composeOasisMessage stamps `brand: "oasis"` into the footer as a literal,
  // and the transport below authenticates as `fromAddress` — which comes from
  // an env var. Nothing connected the two. Point OASIS_MAIL_FROM at
  // submissions@sunbizfunding.com and this function would have sent
  // OASIS-branded mail authenticated as the client's mailbox, landing in a Sent
  // folder they read. That is the 2026-09-09 incident exactly, and the Python
  // chokepoint got a guard for it while this path went without one.
  const mismatch = mailboxBrandConflict("oasis", fromAddress);
  if (mismatch) {
    return {
      ok: false,
      provider: "oasis_shared_gmail",
      reason: "brand_mismatch",
      error: `refusing to send: ${mismatch}. A mailbox may not assert another company's identity.`,
    };
  }

  const message = composeOasisMessage({ ...args, fromAddress });

  try {
    const { createSmtpTransport } = await import("@/lib/email/worker-smtp");
    const transporter = await createSmtpTransport({
      host: "smtp.gmail.com",
      port: 587,
      secure: false,
      auth: { user: fromAddress, pass: appPassword },
      // EXPLICIT TIMEOUTS, well inside the route's 60s maxDuration.
      //
      // Nodemailer defaults to a 120s connection timeout and a 600s socket
      // timeout. This call runs BEFORE the bridge fallback, so on a hung SMTP
      // the defaults would keep sendMail pending until Vercel terminated the
      // whole request: the fallback never runs, the rep gets no answer, and the
      // "immediate send, else bridge" contract is quietly lost. Failing fast
      // here is what keeps the fallback reachable.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    const info = await transporter.sendMail(message);
    return {
      ok: true,
      provider: "oasis_shared_gmail",
      gmail_message_id: info.messageId || "",
      from_address: fromAddress,
    };
  } catch (e) {
    return {
      ok: false,
      provider: "oasis_shared_gmail",
      reason: smtpFailureReason(e),
      // First line only: SMTP errors carry multi-line server chatter and the
      // useful part is the code. Truncated so a credential can never ride out
      // in an error string.
      error: e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "smtp_error",
    };
  }
}
