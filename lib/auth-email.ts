import "server-only";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";
import { logSupportAliasFrom, logSupportSenderFallback, resolveSupportMailbox } from "@/lib/email/support-mailbox";
import {
  CLOUDFLARE_EMAIL_BINDING,
  cloudflareEmailBinding,
  provesNotSent,
  sendWithCloudflare,
  type CloudflareEmailBinding,
} from "@/lib/email/cloudflare-mail";

/** Dedicated transactional sender for account-security mail. */
export type AuthEmailConfig = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  fromEmail: string;
  fromName: string;
  /**
   * Which credential this is: the dedicated AUTH_* set, the support mailbox
   * (support@oasisai.work), or the GMAIL_USER compatibility path.
   */
  source: "dedicated" | "support" | "workspace_fallback";
};

type AuthEmailEnvironment = Record<string, string | undefined>;
type AuthEmailTransport = {
  sendMail(input: Record<string, unknown>): Promise<{
    accepted?: Array<string | { address?: string }>;
    rejected?: Array<string | { address?: string }>;
  }>;
};

export type AuthEmailResult =
  | { ok: true }
  | { ok: false; error: string; code: "not_configured" | "unsafe_sender" | "send_failed" };

/** What alertPasswordResetFailure calls; tests replace each. */
export type ResetAlertDeps = {
  push?: (tenantId: string, text: string) => Promise<{ delivered: boolean; outcome: string }>;
  slot?: (key: string, windowSeconds: number, cap: number) => Promise<{ allowed: boolean; release: () => Promise<void> }>;
};

/**
 * Tell CC a password-reset email did not go (2026-12-01). The person who asked
 * was shown the usual answer, which never says whether an account exists, so
 * without this nobody learns they are waiting for an email that is not coming.
 * Through the one alert route (lib/notify/alert-route.ts), to OASIS's operator
 * lane. The text names the failure code only: never the address, never whether
 * the account exists. At most one an hour, counted in the database
 * (claimCappedSlot, which lets an alert through when it cannot count): one
 * outage is one page, not one per click.
 */
export async function alertPasswordResetFailure(
  code: Extract<AuthEmailResult, { ok: false }>["code"],
  deps: ResetAlertDeps = {},
): Promise<"sent" | "held" | "not_sent"> {
  const claim =
    deps.slot ??
    (async (key: string, windowSeconds: number, cap: number) => (await import("@/lib/pair-rate-limit")).claimCappedSlot(key, null, windowSeconds, cap));
  const place = await claim("auth-email:reset-failed-alert", 3600, 1);
  if (!place.allowed) {
    await place.release();
    return "held";
  }
  const push = deps.push ?? (await import("@/lib/notify/alert-route")).pushWorkspaceAlert;
  const { DELIVERY_TENANT_ID } = await import("@/lib/delivery/rules");
  const text = [
    "⚠️ A password reset email did not go out",
    "",
    `Someone asked to reset their OASIS password and the email could not be sent (${code}).`,
    "They were shown the usual answer, so they are waiting for an email that is not coming.",
    "",
    "Check Cloudflare Email Sending (the EMAIL binding) and the Gmail fallback. More failures this hour stay in the logs.",
  ].join("\n");
  const r = await push(DELIVERY_TENANT_ID, text).catch((err: unknown) => ({
    delivered: false,
    outcome: err instanceof Error ? err.message : "alert_error",
  }));
  if (r.delivered) return "sent";
  // Nobody was reached: the next failure may try again rather than wait the hour out.
  await place.release();
  console.error("[auth-email] reset failure alert not delivered", { outcome: r.outcome.slice(0, 200) });
  return "not_sent";
}

/**
 * Cloudflare Email Sending: the Worker's own transactional sender (oasisai.work
 * onboarded 2026-12-01). No mailbox and no app password: the domain was
 * verified once, and the Worker sends as support@oasisai.work, DKIM-signed for
 * oasisai.work. wrangler.jsonc binds it as EMAIL; the send itself, and the
 * senders the binding allows, are lib/email/cloudflare-mail.ts.
 */
export const AUTH_EMAIL_BINDING = CLOUDFLARE_EMAIL_BINDING;

/** The part of the Worker's send_email binding this module uses. */
export type AuthEmailBinding = CloudflareEmailBinding;

const DEFAULT_AUTH_FROM_NAME = "OASIS AI Account Security";

function authFromName(env: AuthEmailEnvironment): string {
  return (env.AUTH_FROM_NAME || "").trim() || DEFAULT_AUTH_FROM_NAME;
}

/** Any AUTH_* SMTP setting at all means the operator chose a sender: it wins over every default. */
function hasDedicatedAuthConfiguration(env: AuthEmailEnvironment): boolean {
  return [
    env.AUTH_SMTP_HOST,
    env.AUTH_SMTP_PORT,
    env.AUTH_SMTP_USER,
    env.AUTH_SMTP_PASSWORD,
    env.AUTH_FROM_EMAIL,
    env.AUTH_SMTP_SECURE,
  ].some((value) => !!value?.trim());
}

const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "aol.com",
]);

function emailDomain(value: string): string | null {
  const match = value.trim().toLowerCase().match(/^[^\s@]+@([^\s@]+)$/);
  return match?.[1] || null;
}

function hasHeaderBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

/**
 * Resolve dedicated AUTH_* credentials first, then the support mailbox
 * (SUPPORT_GMAIL_USER + SUPPORT_GMAIL_APP_PASSWORD, support@oasisai.work: the
 * address OASIS's client-facing system mail leaves from), then the existing
 * company-domain Google Workspace identity. E-sign, outreach, tenant SMTP, and
 * consumer Gmail identities are intentionally not password-reset fallbacks.
 */
export function resolveAuthEmailConfig(
  env: AuthEmailEnvironment = process.env,
): { ok: true; config: AuthEmailConfig } | { ok: false; error: string; code: "not_configured" | "unsafe_sender" } {
  let host = (env.AUTH_SMTP_HOST || "").trim();
  let portText = (env.AUTH_SMTP_PORT || "").trim();
  let user = (env.AUTH_SMTP_USER || "").trim();
  let password = env.AUTH_SMTP_PASSWORD || "";
  let fromEmail = (env.AUTH_FROM_EMAIL || "").trim().toLowerCase();
  const fromName = authFromName(env);
  const hasDedicatedConfiguration = hasDedicatedAuthConfiguration(env);
  let usingWorkspaceFallback = false;
  let source: AuthEmailConfig["source"] = "dedicated";

  // The support mailbox, when its credential is on the Worker: invites and
  // password resets are OASIS system mail to its clients, and leave from the
  // address the product publishes. Same Google Workspace transport as below.
  const support = hasDedicatedConfiguration ? null : resolveSupportMailbox(env);
  if (support?.ok) {
    source = "support";
    host = "smtp.gmail.com";
    portText = "465";
    // Who authenticates and who the message is from differ when support@ is an
    // alias of conaugh@ (lib/email/support-mailbox.ts): same transport, two fields.
    user = support.loginUser;
    password = support.password;
    fromEmail = support.address;
  }

  // Existing production bridge: a Google Workspace mailbox on the company's
  // custom domain. This fallback is intentionally exact and cannot consume
  // GMAIL_FROM_ADDRESS, ESIGN_*, or any tenant/outreach sender identity.
  if (!hasDedicatedConfiguration && !support?.ok) {
    const workspaceUser = (env.GMAIL_USER || "").trim().toLowerCase();
    const workspacePassword = (env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
    if (workspaceUser && workspacePassword) {
      usingWorkspaceFallback = true;
      source = "workspace_fallback";
      host = "smtp.gmail.com";
      portText = "465";
      user = workspaceUser;
      password = workspacePassword;
      fromEmail = workspaceUser;
    }
  }

  const port = Number(portText);

  if (!host || !portText || !user || !password.trim() || !fromEmail) {
    return {
      ok: false,
      code: "not_configured",
      error: "Dedicated account-security email is not configured.",
    };
  }
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    hasHeaderBreak(host) ||
    hasHeaderBreak(user) ||
    hasHeaderBreak(fromEmail) ||
    hasHeaderBreak(fromName) ||
    (env.AUTH_SMTP_SECURE != null &&
      !["true", "false"].includes(env.AUTH_SMTP_SECURE.trim().toLowerCase())) ||
    !emailDomain(fromEmail)
  ) {
    return { ok: false, code: "unsafe_sender", error: "Account-security sender is invalid." };
  }
  const fromDomain = emailDomain(fromEmail);
  const userDomain = emailDomain(user);
  const allowedDomains = new Set(
    (env.AUTH_ALLOWED_FROM_DOMAINS || "oasisai.work")
      .split(",")
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean),
  );
  if (
    (fromDomain && PERSONAL_EMAIL_DOMAINS.has(fromDomain)) ||
    (userDomain && PERSONAL_EMAIL_DOMAINS.has(userDomain)) ||
    !fromDomain ||
    !allowedDomains.has(fromDomain) ||
    (userDomain !== null && !allowedDomains.has(userDomain))
  ) {
    return {
      ok: false,
      code: "unsafe_sender",
      error: "Account-security mail must use an allowlisted company-domain sender.",
    };
  }
  if (
    usingWorkspaceFallback &&
    (fromDomain !== "oasisai.work" || userDomain !== "oasisai.work")
  ) {
    return {
      ok: false,
      code: "unsafe_sender",
      error: "The Google Workspace fallback must use an oasisai.work mailbox.",
    };
  }

  const secure = hasDedicatedConfiguration && env.AUTH_SMTP_SECURE
    ? env.AUTH_SMTP_SECURE.trim().toLowerCase() === "true"
    : port === 465;
  return {
    ok: true,
    config: { host, port, secure, user, password, fromEmail, fromName, source },
  };
}

function acceptedAddress(value: string | { address?: string }): string {
  return (typeof value === "string" ? value : value.address || "").trim().toLowerCase();
}

/**
 * Sends a password-reset/account-security message from the dedicated system
 * identity. The optional dependency injection is for offline tests only.
 *
 * WHICH SENDER (2026-12-01):
 *   1. a dedicated AUTH_* SMTP sender, when one is configured: an explicit
 *      operator choice always wins;
 *   2. Cloudflare Email Sending through the Worker's EMAIL binding, as
 *      support@oasisai.work (no mailbox credential needed);
 *   3. the support mailbox, then the GMAIL_USER compatibility path, over SMTP
 *      (resolveAuthEmailConfig). When Cloudflare refuses a message and one of
 *      these is configured, it carries the message instead.
 */
export async function sendAuthEmail(
  input: { to: string; subject: string; text: string },
  deps: {
    env?: AuthEmailEnvironment;
    transport?: AuthEmailTransport;
    /** Tests inject the binding (or null for "not bound"); the Worker's is looked up otherwise. */
    emailBinding?: AuthEmailBinding | null;
  } = {},
): Promise<AuthEmailResult> {
  const env = deps.env ?? process.env;

  if (!hasDedicatedAuthConfiguration(env)) {
    const binding = "emailBinding" in deps ? (deps.emailBinding ?? null) : await cloudflareEmailBinding();
    if (binding) {
      const recipient = input.to.trim().toLowerCase();
      const fromName = authFromName(env);
      if (!emailDomain(recipient) || hasHeaderBreak(input.subject) || hasHeaderBreak(fromName)) {
        return { ok: false, code: "send_failed", error: "Invalid auth-email envelope." };
      }
      // Sent only with a message id: a send that comes back without one is not
      // reported as sent, as with an SMTP receipt that does not list the recipient.
      const sent = await sendWithCloudflare(
        {
          from: { email: OASIS_SUPPORT_EMAIL, name: fromName },
          to: recipient,
          // As on every OASIS account mail: an answer is a request for help.
          replyTo: OASIS_SUPPORT_EMAIL,
          subject: input.subject,
          text: input.text,
        },
        { binding, label: "auth-email" },
      );
      if (sent.ok) return { ok: true };
      // A Google mailbox on the Worker carries it only when Cloudflare's refusal
      // proves nothing left: a send that threw with no code, came back without a
      // message id or failed inside Cloudflare may have gone, and a second copy
      // is a second reset link or invite.
      if (!provesNotSent(sent.code) || !resolveAuthEmailConfig(env).ok) {
        return { ok: false, code: "send_failed", error: "Account-security email could not be sent." };
      }
    }
  }

  const resolved = resolveAuthEmailConfig(env);
  if (!resolved.ok) {
    console.error(`[auth-email] ${resolved.code}: ${resolved.error}`);
    return resolved;
  }
  if (resolved.config.source === "workspace_fallback") {
    const support = resolveSupportMailbox(env);
    if (!support.ok) logSupportSenderFallback("auth-email", support, resolved.config.fromEmail);
  } else if (resolved.config.source === "support") {
    const support = resolveSupportMailbox(env);
    if (support.ok) logSupportAliasFrom("auth-email", support);
  }
  const recipient = input.to.trim().toLowerCase();
  if (!emailDomain(recipient) || hasHeaderBreak(input.subject)) {
    return { ok: false, code: "send_failed", error: "Invalid auth-email envelope." };
  }

  try {
    let transport = deps.transport;
    if (!transport) {
      const { createSmtpTransport } = await import("@/lib/email/worker-smtp");
      transport = await createSmtpTransport({
        host: resolved.config.host,
        port: resolved.config.port,
        secure: resolved.config.secure,
        requireTLS: !resolved.config.secure,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
        auth: { user: resolved.config.user, pass: resolved.config.password },
      });
    }
    const receipt = await transport.sendMail({
      from: { name: resolved.config.fromName, address: resolved.config.fromEmail },
      // An invitee or a client who answers this mail is asking OASIS for help:
      // the reply goes to the support inbox, whichever mailbox sent it.
      replyTo: OASIS_SUPPORT_EMAIL,
      to: recipient,
      subject: input.subject,
      text: input.text,
    });
    const rejected = (receipt.rejected || []).map(acceptedAddress);
    const accepted = (receipt.accepted || []).map(acceptedAddress);
    if (rejected.includes(recipient) || !accepted.includes(recipient)) {
      throw new Error("recipient_not_accepted");
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "send_failed";
    console.error(`[auth-email] send_failed: ${message}`);
    return { ok: false, code: "send_failed", error: "Account-security email could not be sent." };
  }
}
