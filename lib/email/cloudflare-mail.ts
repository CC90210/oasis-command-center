/**
 * lib/email/cloudflare-mail.ts - one send through Cloudflare Email Sending, the
 * Worker's own transactional sender (the EMAIL binding in wrangler.jsonc).
 *
 * WHY. Machine-written mail left the Worker through Gmail SMTP over
 * cloudflare:sockets, a transport that has failed silently before. oasisai.work
 * is onboarded to Email Sending (2026-12-01): the Worker sends as its own
 * addresses with no mailbox password, DKIM-signed for oasisai.work, to any
 * recipient, 1,000 a day. PR #831 moved invites and password resets onto it
 * (lib/auth-email.ts); this module is that send, shared by every caller.
 *
 * WHAT IT GUARANTEES.
 *   - The From is one of CLOUDFLARE_SENDER_ADDRESSES, which is wrangler.jsonc's
 *     allowed_sender_addresses one for one (tests/cloudflare-mail.test.ts pins
 *     both). Cloudflare refuses any other sender too (E_SENDER_NOT_VERIFIED);
 *     this refuses it first, with no call.
 *   - A line break in the From name, an address, the subject or a header value
 *     is header injection: the send is refused before the binding is called.
 *   - Custom headers: only the names Email Sending accepts
 *     (developers.cloudflare.com/email-service/reference/headers/). Cloudflare
 *     refuses the WHOLE message for one header it does not allow (Message-ID,
 *     Date and the other platform-controlled ones) or one value it cannot use,
 *     so such a header is dropped here, its name logged, and the message goes.
 *   - Sent means a message id came back. A receipt without one is not "sent".
 *   - Only the error CODE is logged: Cloudflare's messages can name the recipient.
 *
 * MAY ANOTHER TRANSPORT CARRY A FAILED SEND? Only when the failure proves the
 * message never left (provesNotSent): a refusal here, before the call, or a
 * coded refusal from Email Sending (E_SENDER_NOT_VERIFIED, E_RATE_LIMIT_EXCEEDED,
 * ...). A send that threw with no code, or resolved without a message id, may
 * have gone: sending it again through Gmail is how one message becomes two
 * (lib/integrations/email-delivery-safety.ts says the same of SMTP).
 */
import "server-only";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";

/** The Worker's send_email binding (wrangler.jsonc "send_email"). */
export const CLOUDFLARE_EMAIL_BINDING = "EMAIL";

/** CC's own mailbox, OASIS_MAIL_FROM and GMAIL_USER in production. */
export const OASIS_FOUNDER_MAILBOX = "conaugh@oasisai.work";

/**
 * Every address mail may leave from through the binding: wrangler.jsonc's
 * allowed_sender_addresses, in the same order.
 */
export const CLOUDFLARE_SENDER_ADDRESSES: readonly string[] = Object.freeze([OASIS_SUPPORT_EMAIL, OASIS_FOUNDER_MAILBOX]);

/** What the binding is handed (the structured builder of the Workers API). */
export type CloudflareEmailMessage = {
  from: { email: string; name: string } | string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
};

/** The part of the Worker's send_email binding this module uses. */
export type CloudflareEmailBinding = {
  send(message: CloudflareEmailMessage): Promise<{ messageId?: string } | undefined>;
};

export type CloudflareMailInput = {
  from: { email: string; name: string };
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  replyTo?: string | null;
  headers?: Record<string, string | null | undefined> | null;
};

export type CloudflareMailResult = { ok: true; messageId: string } | { ok: false; code: string };

export type CloudflareMailDeps = {
  /** Tests inject the binding (or null for "not bound"); the Worker's own is looked up otherwise. */
  binding?: CloudflareEmailBinding | null;
  /** The log prefix, e.g. "auth-email". */
  label?: string;
};

/** Refusals this module makes before any call: nothing reached Cloudflare. */
export const LOCAL_REFUSALS = ["not_bound", "sender_not_allowed", "invalid_address", "header_break", "empty_body"] as const;

/**
 * A send that may have left after all: never hand it to a second transport.
 * E_INTERNAL_SERVER_ERROR is one: Cloudflare documents it only as a temporary
 * failure on its side, never as a refusal before the message was accepted.
 */
const MAYBE_SENT = new Set(["no_message_id", "send_error", "E_INTERNAL_SERVER_ERROR"]);

/**
 * True when a failed send provably never left, so another transport may carry
 * the message: a refusal before the call, or a coded refusal from Email Sending.
 * False for a send that threw without a code, came back without a message id,
 * or failed inside Cloudflare (E_INTERNAL_SERVER_ERROR).
 */
export function provesNotSent(code: string): boolean {
  return !MAYBE_SENT.has(code);
}

/**
 * The custom headers Email Sending accepts, by lower-cased name, written as
 * Cloudflare writes them (developers.cloudflare.com/email-service/reference/headers/,
 * read 2026-12-01). Any other name, except an X- header, is refused with
 * E_HEADER_NOT_ALLOWED and takes the whole message down with it. Message-ID is
 * platform-controlled: a caller's own Message-ID is never sent this way.
 */
const ALLOWED_HEADERS = new Map(
  [
    "In-Reply-To",
    "References",
    "Thread-Index",
    "Thread-Topic",
    "List-Unsubscribe",
    "List-Unsubscribe-Post",
    "List-Id",
    "List-Archive",
    "List-Help",
    "List-Owner",
    "List-Post",
    "List-Subscribe",
    "Precedence",
    "Auto-Submitted",
    "Content-Language",
    "Keywords",
    "Comments",
    "Importance",
    "Priority",
    "Sensitivity",
    "Organization",
    "Require-Recipient-Valid-Since",
    "Expires",
    "Reply-By",
    "Archived-At",
    "OTP-Token",
  ].map((name) => [name.toLowerCase(), name] as const),
);
const X_HEADER = /^X-[A-Za-z0-9_-]{1,98}$/i;
/** Cloudflare's limits: 2,048 bytes a value, 16 KB of custom headers, 20 non-X headers. */
const MAX_VALUE_BYTES = 2048;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_LISTED_HEADERS = 20;

const ADDRESS = /^[^\s@<>,;:"\\()[\]]+@[^\s@<>,;:"\\()[\]]+\.[^\s@<>,;:"\\()[\]]+$/;
const BREAK = /[\r\n\0]/;
const MESSAGE_ID = /^<[^<>\s]{1,996}>$/;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** One plain address, lower-cased, or null. Never a list, never a display name. */
function plainAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const a = value.trim().toLowerCase();
  return a.length <= 254 && ADDRESS.test(a) ? a : null;
}

/** "<a@b> <c@d>" kept to the ids that are well formed, the first and the newest that fit 2,048 bytes. */
function referencesValue(raw: string): string | null {
  const ids = raw.split(/\s+/).filter((id) => MESSAGE_ID.test(id));
  if (!ids.length) return null;
  const [root, ...rest] = ids;
  const kept: string[] = [];
  let bytes = utf8Bytes(root);
  for (const id of rest.reverse()) {
    const next = bytes + 1 + utf8Bytes(id);
    if (next > MAX_VALUE_BYTES) break;
    kept.unshift(id);
    bytes = next;
  }
  return bytes <= MAX_VALUE_BYTES ? [root, ...kept].join(" ") : null;
}

/** The value Email Sending will accept for this header, or null to drop it. */
function headerValue(name: string, value: string): string | null {
  switch (name) {
    case "In-Reply-To":
      return MESSAGE_ID.test(value) ? value : null;
    case "References":
      return referencesValue(value);
    case "List-Unsubscribe": {
      const uris = value.split(",").map((part) => part.trim());
      return uris.every((u) => /^<(https:\/\/|mailto:)[^<>\s]+>$/i.test(u)) ? value : null;
    }
    case "List-Unsubscribe-Post":
      return value === "List-Unsubscribe=One-Click" ? value : null;
    case "Auto-Submitted":
      return ["no", "auto-generated", "auto-replied"].includes(value) ? value : null;
    case "Precedence":
      return ["bulk", "list", "junk"].includes(value) ? value : null;
    default:
      return value;
  }
}

/**
 * The custom headers to hand the binding: allow-listed names in Cloudflare's
 * spelling, values it accepts, inside its limits. Anything else is dropped and
 * named in one log line. Null when a value carries a line break: that is
 * header injection, and the caller refuses the whole send.
 */
export function cloudflareHeaders(
  input: Record<string, string | null | undefined> | null | undefined,
  label = "cloudflare-mail",
): Record<string, string> | null {
  const out: Record<string, string> = {};
  const dropped: string[] = [];
  let bytes = 0;
  let listed = 0;
  for (const [rawName, rawValue] of Object.entries(input ?? {})) {
    if (rawValue === null || rawValue === undefined) continue;
    const raw = String(rawValue).trim();
    if (BREAK.test(raw)) return null;
    const trimmedName = rawName.trim();
    const name = ALLOWED_HEADERS.get(trimmedName.toLowerCase()) ?? (X_HEADER.test(trimmedName) ? trimmedName : null);
    const value = name && raw ? headerValue(name, raw) : null;
    const isX = !!name && /^x-/i.test(name);
    const size = (name?.length ?? 0) + 2 + (value ? utf8Bytes(value) : 0) + 2;
    if (!name || !value || utf8Bytes(value) > MAX_VALUE_BYTES || bytes + size > MAX_HEADER_BYTES || (!isX && listed >= MAX_LISTED_HEADERS)) {
      dropped.push(trimmedName);
      continue;
    }
    out[name] = value;
    bytes += size;
    if (!isX) listed += 1;
  }
  // One-click unsubscribe only beside a List-Unsubscribe that carries an HTTPS address.
  if (out["List-Unsubscribe-Post"] && !/<https:\/\//i.test(out["List-Unsubscribe"] ?? "")) {
    delete out["List-Unsubscribe-Post"];
    dropped.push("List-Unsubscribe-Post");
  }
  if (dropped.length) console.warn(`[${label}] cloudflare: header(s) not sent: ${dropped.join(", ").slice(0, 300)}`);
  return out;
}

/** The Worker's EMAIL binding; null outside the Worker (local dev, tests) or where it is not bound. */
export async function cloudflareEmailBinding(): Promise<CloudflareEmailBinding | null> {
  try {
    const mod = await import("@opennextjs/cloudflare");
    const env = mod.getCloudflareContext().env as unknown as Record<string, unknown>;
    const candidate = env[CLOUDFLARE_EMAIL_BINDING] as Partial<CloudflareEmailBinding> | null | undefined;
    return candidate && typeof candidate.send === "function" ? (candidate as CloudflareEmailBinding) : null;
  } catch {
    return null;
  }
}

/**
 * Send one message through the Worker's EMAIL binding. Never throws: the
 * result is the message id, or the code of the refusal (provesNotSent says
 * whether another transport may try).
 */
export async function sendWithCloudflare(input: CloudflareMailInput, deps: CloudflareMailDeps = {}): Promise<CloudflareMailResult> {
  const label = deps.label || "cloudflare-mail";
  const refuse = (code: string): CloudflareMailResult => {
    console.error(`[${label}] cloudflare send refused: ${code}`);
    return { ok: false, code };
  };

  const fromEmail = plainAddress(input.from?.email);
  if (!fromEmail || !CLOUDFLARE_SENDER_ADDRESSES.includes(fromEmail)) return refuse("sender_not_allowed");
  const fromName = String(input.from?.name ?? "").trim();
  const subject = String(input.subject ?? "");
  if (BREAK.test(fromName) || BREAK.test(subject) || BREAK.test(String(input.to ?? "")) || BREAK.test(String(input.replyTo ?? ""))) {
    return refuse("header_break");
  }
  const to = plainAddress(input.to);
  if (!to) return refuse("invalid_address");
  const replyTo = input.replyTo ? plainAddress(input.replyTo) : null;
  if (input.replyTo && !replyTo) return refuse("invalid_address");
  if (!String(input.text ?? "").trim()) return refuse("empty_body");
  const headers = cloudflareHeaders(input.headers, label);
  if (headers === null) return refuse("header_break");

  const binding = "binding" in deps ? (deps.binding ?? null) : await cloudflareEmailBinding();
  if (!binding) return { ok: false, code: "not_bound" };

  // Only the keys that are set: the Workers API reads an absent field and an
  // undefined one alike, a test's deep-equal does not.
  const message: CloudflareEmailMessage = {
    from: fromName ? { email: fromEmail, name: fromName } : fromEmail,
    to,
    ...(replyTo ? { replyTo } : {}),
    subject,
    text: input.text,
    ...(input.html ? { html: input.html } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
  };
  try {
    const receipt = await binding.send(message);
    const messageId = typeof receipt?.messageId === "string" ? receipt.messageId.trim() : "";
    if (messageId) return { ok: true, messageId };
    console.error(`[${label}] cloudflare send_failed: no message id`);
    return { ok: false, code: "no_message_id" };
  } catch (error) {
    // Cloudflare's errors carry a code (E_SENDER_NOT_VERIFIED, E_RECIPIENT_SUPPRESSED, ...).
    // Their message can name the recipient, so only the code is logged.
    const raw = (error as { code?: unknown } | null)?.code;
    const code = typeof raw === "string" && /^E_[A-Z0-9_]{1,60}$/.test(raw) ? raw : null;
    console.error(`[${label}] cloudflare send_failed: ${code ?? (typeof raw === "string" ? raw.replace(/[^\w-]/g, "").slice(0, 60) || "error" : "error")}`);
    return { ok: false, code: code ?? "send_error" };
  }
}
