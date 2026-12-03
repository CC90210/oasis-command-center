/**
 * lib/email/oasis-mail-transport.ts — OASIS Mail behind the one SMTP seam.
 *
 * Every mail path in the app builds its transport with createSmtpTransport
 * (lib/email/worker-smtp.ts; tests/worker-smtp.test.ts fails on any other).
 * Once the switch is on, createSmtpTransport asks oasisMailTransportFor()
 * first, and OASIS's own person-written mail leaves through OASIS Mail's
 * POST /send-raw instead of Gmail SMTP. Nothing that sends changes: the shared
 * sender (sendOasisSharedGmail: the dashboard email sender, the lead email
 * route, support acknowledgements and replies, the desk's alerts, approvals,
 * meeting reminders), invoices, e-sign, the funnel's Gmail fallback and
 * account-security mail's SMTP fallback all still call createSmtpTransport
 * and sendMail(), and get back nodemailer's shapes: a SentInfo, or an
 * SmtpError that smtpFailureReason reads exactly as it reads an SMTP one.
 *
 * WHICH SENDS MOVE: all four must hold.
 *   1. The switch is on: OASIS_MAIL_TRANSPORT=oasis-mail.
 *   2. The transport asked for is Gmail SMTP (smtp.gmail.com, or service "gmail").
 *   3. It signs in as a mailbox OASIS Mail serves (conaugh@ or support@).
 *   4. With one of the WORKER'S OWN credentials for that mailbox
 *      (DEPLOYMENT_MAILBOX_CREDENTIALS, compared in constant time).
 * Rule 4 is the security boundary. OASIS Mail is reached with this Worker's
 * own token, which never checks the password the caller signed in with. Gmail
 * did. Without rule 4 a workspace could store an OASIS address with any
 * password as its own mailbox (an operator's app-password connection, a
 * tenant's oasis_gmail or gws row) and send as OASIS. With it, only a caller
 * already holding the Worker's own credential moves, and every other mailbox,
 * other tenants' included, stays on Gmail exactly as before. KEEP THOSE SECRETS
 * on the Worker while the switch is on (the Gmail passwords themselves may be
 * revoked at Google: only their presence here is used).
 *
 * EXACTLY ONCE. The Idempotency-Key comes from the logical send: the
 * Message-ID a caller derived from its own idempotency key
 * (gmailMessageIdForIdempotencyKey: `<oasis-<sha256 of the key>@oasisai.work>`)
 * gives that same sha256. A message without one gets a fresh key per sendMail()
 * call, so a caller retry is a new send, exactly as it was over SMTP. A send
 * whose outcome stays unknown after GET /sends/{key} (lib/email/oasis-mail.ts)
 * throws an error smtpFailureReason calls "delivery_unknown": callers hold it
 * and never send it again another way. A refusal throws one it calls
 * "send_failed" (nothing went out). Nothing here ever falls back to Gmail.
 *
 * THE SENT COPY is OASIS Mail's: every send is stored in the identity's Sent.
 * There was no Gmail-only "copy to Sent" step to remove (Gmail SMTP filed its
 * own), and the rep Cc on shared-mailbox mail stays: it is how a rep gets a
 * copy, whichever mailbox serves the address.
 */
import "server-only";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { compose, resolveSmtpOptions, SmtpError, type SentInfo, type SmtpMessage, type SmtpOptions, type SmtpTransport } from "./worker-smtp";
import {
  isOasisMailIdentity,
  oasisMailHealth,
  oasisMailSelected,
  oasisMailSendRaw,
  resolveOasisMailClient,
  OASIS_MAIL_TOKEN_ENV,
  OASIS_MAIL_URL_ENV,
  type OasisMailClient,
  type OasisMailFetcher,
  type OasisMailSendOptions,
  type OasisMailSendOutcome,
} from "./oasis-mail";

type Env = Record<string, string | undefined>;

/**
 * The Worker's own sign-ins for OASIS mailboxes: [user var, password var].
 * Every OASIS sender in the app reads one of these pairs (the shared mailbox,
 * support@, the GMAIL_USER last resort, e-sign, the invoice override, a
 * dedicated account-security sender).
 */
export const DEPLOYMENT_MAILBOX_CREDENTIALS: ReadonlyArray<readonly [string, string]> = [
  ["OASIS_MAIL_FROM", "OASIS_MAIL_APP_PASSWORD"],
  ["SUPPORT_GMAIL_USER", "SUPPORT_GMAIL_APP_PASSWORD"],
  ["GMAIL_USER", "GMAIL_APP_PASSWORD"],
  ["ESIGN_FROM_EMAIL", "ESIGN_FROM_APP_PASSWORD"],
  ["INVOICE_FROM_EMAIL", "INVOICE_FROM_APP_PASSWORD"],
  ["AUTH_SMTP_USER", "AUTH_SMTP_PASSWORD"],
];

// Google shows an app password as four spaced groups; callers strip spaces, some do not.
const squash = (value: unknown) => String(value ?? "").replace(/\s+/g, "");
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** The user variable of the Worker's own credential this sign-in matches, or null. */
export function deploymentCredentialFor(user: string, password: string, env: Env = process.env): string | null {
  const login = user.trim().toLowerCase();
  const given = squash(password);
  if (!login || !given) return null;
  const givenDigest = sha256(given);
  for (const [userVar, passwordVar] of DEPLOYMENT_MAILBOX_CREDENTIALS) {
    if ((env[userVar] ?? "").trim().toLowerCase() !== login) continue;
    const own = squash(env[passwordVar]);
    if (own && timingSafeEqual(sha256(own), givenDigest)) return userVar;
  }
  return null;
}

/** The Idempotency-Key for one logical send: the sha256 hex of the caller's own key. */
export function oasisMailIdempotencyKey(logicalKey: string): string {
  return createHash("sha256").update(logicalKey, "utf8").digest("hex");
}

const DERIVED_MESSAGE_ID = /^<oasis-([0-9a-f]{64})@oasisai\.work>$/i;

/**
 * The Idempotency-Key a message carries, when its Message-ID was derived from a
 * logical key (gmailMessageIdForIdempotencyKey). Equal to
 * oasisMailIdempotencyKey(thatKey). Null for any other Message-ID.
 */
export function idempotencyKeyFromMessageId(messageId: unknown): string | null {
  const match = typeof messageId === "string" ? DERIVED_MESSAGE_ID.exec(messageId.trim()) : null;
  return match ? match[1].toLowerCase() : null;
}

export type OasisMailTransportDeps = {
  env?: Env;
  /** Tests inject the binding (null = not bound); the Worker's own is looked up otherwise. */
  binding?: OasisMailFetcher | null;
  sendOptions?: OasisMailSendOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
};

/**
 * OASIS Mail's transport for these SMTP options, or null to keep Gmail SMTP.
 * Pure over its inputs apart from one warning line when an OASIS mailbox signs
 * in with a credential that is not the Worker's own.
 */
export function oasisMailTransportFor(opts: SmtpOptions, deps: OasisMailTransportDeps = {}): SmtpTransport | null {
  const env = deps.env ?? process.env;
  if (!oasisMailSelected(env)) return null;
  let host: string;
  try {
    host = resolveSmtpOptions(opts).host.trim().toLowerCase();
  } catch {
    return null;
  }
  if (host !== "smtp.gmail.com") return null;
  const user = String(opts.auth?.user ?? "").trim().toLowerCase();
  if (!isOasisMailIdentity(user)) return null;
  if (!deploymentCredentialFor(user, String(opts.auth?.pass ?? ""), env)) {
    (deps.log ?? console).warn(`[oasis-mail] ${user}: this sign-in is not one of the Worker's own credentials, so it stays on Gmail SMTP`);
    return null;
  }
  return createOasisMailTransport(user, deps);
}

const isBccLine = (raw: Uint8Array, i: number) =>
  (raw[i] | 0x20) === 0x62 && (raw[i + 1] | 0x20) === 0x63 && (raw[i + 2] | 0x20) === 0x63 && raw[i + 3] === 0x3a;

/**
 * The composed bytes without their Bcc header (and its folded lines).
 *
 * nodemailer's stream composer KEEPS Bcc in the message (its stream transport
 * sets keepBcc), and /send-raw sends the bytes as they are, so a Bcc recipient
 * would be shown to everyone. The Bcc addresses stay in the delivery list
 * (`rcpt`), which is how Bcc works over SMTP. Returns the same array when
 * there is no Bcc header; one copy otherwise.
 */
export function withoutBccHeader(raw: Uint8Array): Uint8Array {
  // The header block ends at the first empty line (CRLF CRLF).
  let headerEnd = raw.length;
  for (let i = 0; i + 3 < raw.length; i++) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) {
      headerEnd = i + 2;
      break;
    }
  }
  const keep: Array<[number, number]> = [];
  let dropping = false;
  let removed = false;
  for (let start = 0; start < headerEnd; ) {
    let end = start;
    while (end < headerEnd && !(raw[end] === 0x0d && raw[end + 1] === 0x0a)) end++;
    end = Math.min(end + 2, headerEnd);
    // A line starting with a space or tab continues the header above it.
    if (raw[start] !== 0x20 && raw[start] !== 0x09) dropping = isBccLine(raw, start);
    if (dropping) removed = true;
    else keep.push([start, end]);
    start = end;
  }
  if (!removed) return raw;
  const out = new Uint8Array(keep.reduce((n, [a, b]) => n + (b - a), 0) + (raw.length - headerEnd));
  let o = 0;
  for (const [a, b] of keep) {
    out.set(raw.subarray(a, b), o);
    o += b - a;
  }
  out.set(raw.subarray(headerEnd), o);
  return out;
}

/** An SMTP reply code for a refusal, so smtpFailureReason reads it as send_failed (>= 400). */
function refusalReplyCode(outcome: Extract<OasisMailSendOutcome, { status: "refused" }>): number {
  if (outcome.httpStatus === 429) return 421;
  if (outcome.httpStatus === 401 || outcome.httpStatus === 403) return 535;
  if (outcome.httpStatus === 413 || outcome.code === "too_large") return 552;
  if (outcome.httpStatus === 422 || outcome.code.startsWith("recipient_")) return 550;
  return 554;
}

/** The transport for one OASIS mailbox. `identity` must be one OASIS Mail serves. */
export function createOasisMailTransport(identity: string, deps: OasisMailTransportDeps = {}): SmtpTransport {
  const mailbox = identity.trim().toLowerCase();
  const log = deps.log ?? console;
  const clientOrThrow = async (): Promise<OasisMailClient> => {
    const resolved = await resolveOasisMailClient({
      env: deps.env ?? process.env,
      ...("binding" in deps ? { binding: deps.binding ?? null } : {}),
    });
    if (resolved.ok) return resolved.client;
    const why = resolved.reason === "token_missing" ? `${OASIS_MAIL_TOKEN_ENV} is not set` : `${OASIS_MAIL_URL_ENV} is not an https origin`;
    log.error(`[oasis-mail] switched on but ${why}: nothing was sent`);
    // CONN: before anything left, so smtpFailureReason says send_failed.
    throw new SmtpError(`OASIS Mail is switched on but ${why}; nothing was sent`, "ECONFIG", "CONN");
  };

  return {
    close() {
      // nothing pooled: every call is one request
    },

    async verify() {
      const health = await oasisMailHealth(await clientOrThrow());
      if (!health.ok) throw new SmtpError(`OASIS Mail health check failed: ${health.reason}`, "ECONNECTION", "CONN");
      if (!health.identities.includes(mailbox)) {
        throw new SmtpError(`OASIS Mail's token for this Worker may not use ${mailbox}`, "EAUTH", "AUTH", 535);
      }
      return true;
    },

    async sendMail(message: SmtpMessage): Promise<SentInfo> {
      // nodemailer still builds the message: the same headers, encodings,
      // attachments and threading. Bcc goes only into the delivery list.
      const composed = await compose(message);
      const rcpt = [...new Set(composed.envelope.to.map((a) => a.trim()).filter(Boolean))];
      if (!rcpt.length) throw new SmtpError("No recipients defined", "EENVELOPE", "RCPT TO");
      const from = String(composed.envelope.from || "").trim().toLowerCase();
      if (from !== mailbox) {
        // Gmail would have refused or rewritten a From the sign-in does not own; so does this.
        throw new SmtpError(`refusing to send as ${from || "an empty sender"} with ${mailbox}'s sign-in`, "EENVELOPE", "MAIL FROM", 553);
      }
      const key = idempotencyKeyFromMessageId(message.messageId) ?? oasisMailIdempotencyKey(`occ-smtp-seam:${randomUUID()}`);
      const ref = key.slice(0, 12);
      const outcome = await oasisMailSendRaw(
        await clientOrThrow(),
        { from: mailbox, rcpt, raw: withoutBccHeader(composed.raw), idempotencyKey: key },
        deps.sendOptions,
      );

      if (outcome.status === "sent") {
        log.log(`[oasis-mail] sent as ${mailbox} uid=${outcome.uid} key=${ref}${outcome.reconciled ? " (confirmed by GET /sends after the answer was lost)" : ""}`);
        return {
          // The Message-ID the recipient saw (Cloudflare replaces the caller's).
          messageId: outcome.messageId,
          envelope: composed.envelope,
          accepted: rcpt,
          rejected: [],
          response: `250 OASIS Mail uid ${outcome.uid}`,
        };
      }
      if (outcome.status === "refused") {
        log.error(`[oasis-mail] refused as ${mailbox} key=${ref}: ${outcome.code}${outcome.httpStatus ? ` (HTTP ${outcome.httpStatus})` : ""}`);
        const code = refusalReplyCode(outcome);
        const retry = outcome.retryAfterS ? ` (retry after ${outcome.retryAfterS}s)` : "";
        throw new SmtpError(`OASIS Mail refused the send: ${outcome.code}${retry}`, "EOASISMAIL", "DATA", code, `${code} ${outcome.code}`);
      }
      log.error(`[oasis-mail] outcome unknown as ${mailbox} key=${ref}: ${outcome.code}; held, not sent again`);
      // DATA and no reply code: smtpFailureReason says delivery_unknown.
      throw new SmtpError(
        `OASIS Mail did not confirm the send (${outcome.code}); it may have gone out, so it is held and not sent again`,
        "EOASISMAIL_UNKNOWN",
        "DATA",
      );
    },
  };
}
