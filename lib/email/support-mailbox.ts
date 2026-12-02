/**
 * lib/email/support-mailbox.ts - may OASIS's system mail leave FROM
 * support@oasisai.work yet?
 *
 * The ADDRESS is published from one place, lib/legal/constants.ts
 * (OASIS_SUPPORT_EMAIL): the legal pages, the marketing site, the error and
 * opt-out pages, and the Reply-To of every email OASIS sends a client. SENDING
 * from it needs its credential on the Worker, which arrives separately. Until
 * then each sender keeps the mailbox it used before and says so in ONE log line
 * (logSupportSenderFallback): "support@ is not configured" must be readable in
 * the logs, never inferred from a From header nobody looked at.
 *
 * WHO SENDS AS SUPPORT (2026-10-01):
 *   - the support desk: client acknowledgements and replies, and the desk's
 *     alerts to the team (lib/delivery/notify.ts)
 *   - a teammate writing to a client from the Clients hub
 *     (app/api/clients/[id]/reply/route.ts)
 *   - an approved agent email to a client (lib/os/approvals/executors.ts)
 *   - invoices and reminders (lib/founders-finances/invoice-email.ts), after an
 *     explicit INVOICE_FROM_* override
 *   - account-security mail: invites and password resets (lib/auth-email.ts),
 *     after a dedicated AUTH_* sender
 * Rep email to leads and prospects is SALES mail and is untouched: it keeps the
 * shared OASIS mailbox (lib/email/brands.ts) and the founder's own outreach.
 *
 * THE SECRET NAMES. SUPPORT_GMAIL_USER + SUPPORT_GMAIL_APP_PASSWORD: the same
 * shape as the live GMAIL_USER + GMAIL_APP_PASSWORD pair, and the names the
 * support account's credentials already carry in BEA's .env.agents, so the
 * Worker secret manifest pushes them one to one. A Google app password over
 * SMTP, like every other mailbox here: no OAuth client, no redirect URI.
 *
 * THE USER MUST BE THE PUBLISHED ADDRESS, OR ITS OWNER (2026-12-02). A support
 * credential for any other mailbox is refused and logged as an error: mail that
 * says "write to support@" while leaving from somewhere else is the drift this
 * module exists to rule out. The brand guard (mailboxBrandConflict) still runs
 * on every send after this.
 *
 * WHEN SUPPORT@ BECOMES AN ALIAS OF CONAUGH@ (docs/email/SUPPORT_ALIAS_MIGRATION.md
 * in the BEA repo) it has no mailbox and no app password: nothing can log in AS
 * support@. The same two secrets then hold conaugh@'s login. The LOGIN is
 * conaugh@; what the message says it is FROM is a separate question:
 *   - support@, only when conaugh@'s Gmail has support@ as a verified "Send mail
 *     as" address (Gmail keeps a From it recognises and silently rewrites any
 *     other to the login) and SUPPORT_GMAIL_SEND_AS_VERIFIED says so;
 *   - conaugh@ otherwise, openly, with Reply-To support@ as on all support mail,
 *     and one log line saying so. Never a From that Gmail would rewrite behind
 *     our back: the From we log is the From that leaves.
 * `address` is the From; `loginUser` is who authenticates. They are equal for
 * support@'s own mailbox, which is how every caller behaved before.
 *
 * THE OPT-OUT IS A LINK, NEVER A REPLY. Support mail's List-Unsubscribe header
 * is the RFC 8058 one-click URL (/api/unsubscribe) and its footer links the
 * /unsubscribe page (composeOasisMessage, oasis-shared-gmail-send.ts). Both
 * write email_suppressions, the list every sender checks. A reply would reach
 * support@, where a person reads it and nothing records it, so "reply
 * UNSUBSCRIBE" would leave the senders mailing someone who asked them to stop.
 *
 * Pure over its env argument; no I/O beyond the one log line.
 */
import { DELIVERY_TENANT_ID } from "@/lib/delivery/rules";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";

/** Worker secret holding the support mailbox's login: OASIS_SUPPORT_EMAIL, or SUPPORT_ALIAS_OWNER once support@ is its alias. */
export const SUPPORT_MAILBOX_USER_ENV = "SUPPORT_GMAIL_USER";
/** Worker secret holding that mailbox's Google app password. */
export const SUPPORT_MAILBOX_PASSWORD_ENV = "SUPPORT_GMAIL_APP_PASSWORD";
/**
 * The account that owns support@ once it is an alias: CC's own mailbox
 * (lib/email/cloudflare-mail.ts OASIS_FOUNDER_MAILBOX; tests pin the two equal).
 */
export const SUPPORT_ALIAS_OWNER = "conaugh@oasisai.work";
/**
 * Set to a true value ONLY after conaugh@'s Gmail lists support@ as a verified
 * "Send mail as" address (Settings, Accounts). Until then support mail leaves
 * From conaugh@ (SupportMailboxResolution.address).
 */
export const SUPPORT_SEND_AS_ENV = "SUPPORT_GMAIL_SEND_AS_VERIFIED";

/** The display name on mail that leaves from the support mailbox. */
export const OASIS_SUPPORT_FROM_NAME = "OASIS AI Support";

/**
 * What an OASIS email is for, which decides where it leaves from, where replies
 * go and which footer it carries. "sales": a rep's email to a lead (the
 * default, unchanged). "support": OASIS's system mail to its clients and its
 * desk (the list in this file's header).
 */
export type OasisMailPurpose = "sales" | "support";

/**
 * The suppression brand on support mail's opt-out links (the `brand` that
 * /api/unsubscribe files an opt-out under).
 *
 * PINNED, NOT LOOKED UP. /api/unsubscribe files an opt-out under a workspace
 * only when its brand is pinned here, and globally otherwise. It never looks a
 * brand up by workspace name: "OASIS AI" is also the default name of dozens of
 * self-signup workspaces (lib/provisioning/workspace-name.ts), so a name
 * lookup would file OASIS's opt-out under a stranger's workspace, where no
 * OASIS sender ever looks. pinnedSuppressionTenant sends it to OASIS's own
 * workspace, whose list every support send checks (sendOasisSharedGmail).
 */
export const OASIS_SUPPRESSION_BRAND = "OASIS AI";

/** OASIS's own workspace: where an opt-out from support mail is filed. */
export const OASIS_SUPPRESSION_TENANT_ID = DELIVERY_TENANT_ID;

/**
 * The workspace an opt-out with this brand is filed under; null for every
 * other brand, which /api/unsubscribe files globally (every sender honours a
 * global row, lib/email/suppression-scope.ts).
 */
export function pinnedSuppressionTenant(brand: string): string | null {
  return brand.trim().toLowerCase() === OASIS_SUPPRESSION_BRAND.toLowerCase() ? OASIS_SUPPRESSION_TENANT_ID : null;
}

/**
 * THE SUPPORT INBOXES THE COMMAND CENTER TAKES MAIL FOR, and the desk each one
 * files into (2026-10-01). The reader on CC's PC posts each message with the
 * mailbox it read it from (/api/internal/support/ingest); the desk, and so the
 * tenant every write is pinned to, comes from THIS map, never from the request
 * body. A mailbox that is not listed is refused (422). One entry today:
 * support@ files into OASIS's own desk.
 */
export const SUPPORT_INBOX_DESKS: Readonly<Record<string, string>> = {
  [OASIS_SUPPORT_EMAIL]: DELIVERY_TENANT_ID,
};

/** The desk tenant a support inbox files into, or null for a mailbox that is not one. */
export function supportInboxDeskTenant(mailbox: unknown): string | null {
  if (typeof mailbox !== "string") return null;
  const key = mailbox.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SUPPORT_INBOX_DESKS, key) ? SUPPORT_INBOX_DESKS[key] : null;
}

/** The support inbox a desk tenant reads, or null (the inverse of supportInboxDeskTenant). */
export function supportInboxForDesk(tenantId: string): string | null {
  for (const [mailbox, tenant] of Object.entries(SUPPORT_INBOX_DESKS)) if (tenant === tenantId) return mailbox;
  return null;
}

/**
 * Is `address` the mailbox itself or one of its plus-addresses (the same
 * local part, a "+" and a tag, at the same domain)? Mail to a plus-address
 * lands in the same inbox; the reader keeps the one it was delivered to.
 */
export function isAddressOfMailbox(address: unknown, mailbox: string): boolean {
  if (typeof address !== "string") return false;
  const a = address.trim().toLowerCase();
  const m = mailbox.trim().toLowerCase();
  const at = m.lastIndexOf("@");
  if (at <= 0 || a.indexOf("@") !== a.lastIndexOf("@")) return false;
  if (a === m) return true;
  const local = m.slice(0, at);
  const domain = m.slice(at);
  return a.endsWith(domain) && a.startsWith(`${local}+`) && a.length > local.length + 1 + domain.length;
}

type Env = Record<string, string | undefined>;

export type SupportMailboxResolution =
  | {
      ok: true;
      /** The From address the message leaves with. */
      address: string;
      /** The account that authenticates over SMTP. Equal to `address` for support@'s own mailbox. */
      loginUser: string;
      password: string;
      /** support@ is an alias of the login account (no mailbox of its own). */
      asAlias: boolean;
    }
  | { ok: false; reason: "not_configured" | "wrong_mailbox"; detail: string };

function isTrue(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value || "").trim().toLowerCase());
}

/**
 * The support mailbox's credential, when the Worker holds a usable one: support@'s
 * own, or (alias setup) its owner's with the From rule in this file's header.
 */
export function resolveSupportMailbox(env: Env = process.env): SupportMailboxResolution {
  const user = (env[SUPPORT_MAILBOX_USER_ENV] || "").trim().toLowerCase();
  // Google shows an app password as four spaced groups, and a value pasted that
  // way authenticates against IMAP in some clients and fails SMTP with 535.
  const password = (env[SUPPORT_MAILBOX_PASSWORD_ENV] || "").replace(/\s+/g, "");
  if (!user || !password) {
    const missing = [user ? null : SUPPORT_MAILBOX_USER_ENV, password ? null : SUPPORT_MAILBOX_PASSWORD_ENV]
      .filter(Boolean)
      .join(" and ");
    return { ok: false, reason: "not_configured", detail: `${missing} not set` };
  }
  if (user === OASIS_SUPPORT_EMAIL) {
    return { ok: true, address: OASIS_SUPPORT_EMAIL, loginUser: OASIS_SUPPORT_EMAIL, password, asAlias: false };
  }
  if (user === SUPPORT_ALIAS_OWNER) {
    const sendAs = isTrue(env[SUPPORT_SEND_AS_ENV]);
    return {
      ok: true,
      address: sendAs ? OASIS_SUPPORT_EMAIL : SUPPORT_ALIAS_OWNER,
      loginUser: SUPPORT_ALIAS_OWNER,
      password,
      asAlias: true,
    };
  }
  // The configured value is not echoed: the name of the secret is enough to
  // find it, and a log line is no place for credentials-adjacent values.
  return {
    ok: false,
    reason: "wrong_mailbox",
    detail: `${SUPPORT_MAILBOX_USER_ENV} is not ${OASIS_SUPPORT_EMAIL} (or its owner ${SUPPORT_ALIAS_OWNER})`,
  };
}

/**
 * The one log line a sender writes when support mail leaves From the alias
 * owner instead of support@ (support@ is an alias and Send mail as is not
 * confirmed). Quiet when the From is support@. Replies still go to support@.
 */
export function logSupportAliasFrom(surface: string, resolution: Extract<SupportMailboxResolution, { ok: true }>): void {
  if (!resolution.asAlias || resolution.address === OASIS_SUPPORT_EMAIL) return;
  console.warn(
    `[support-mail] ${surface}: ${OASIS_SUPPORT_EMAIL} is an alias, so this leaves From ${resolution.address}; ` +
      `replies still go to ${OASIS_SUPPORT_EMAIL} (set ${SUPPORT_SEND_AS_ENV} once Send mail as is verified)`,
  );
}

/**
 * The one log line a sender writes when support mail cannot leave from
 * support@ and goes out from its previous mailbox instead (or not at all).
 * A wrong mailbox is a misconfiguration and logs as an error; a missing one is
 * the expected state until the secrets are pushed, and logs as a warning.
 */
export function logSupportSenderFallback(
  surface: string,
  resolution: Extract<SupportMailboxResolution, { ok: false }>,
  fallbackFrom: string | null,
): void {
  const line =
    `[support-mail] ${surface}: not sent from ${OASIS_SUPPORT_EMAIL} (${resolution.detail}); ` +
    (fallbackFrom
      ? `sending from ${fallbackFrom} instead, replies still go to ${OASIS_SUPPORT_EMAIL}`
      : "no other mailbox is configured either");
  if (resolution.reason === "wrong_mailbox") console.error(line);
  else console.warn(line);
}
