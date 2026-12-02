/**
 * lib/email/mail-canary.ts - POST /api/internal/mail-canary: one email through
 * Cloudflare Email Sending, so a daily VPS job can prove the binding still
 * delivers without faking a lead or running a scan (2026-12-01).
 *
 * AUTH. The support inbox's own: authenticateSupportRequest (HMAC-SHA256 over
 * "<timestamp>.<raw body>", a 5-minute window, SUPPORT_INGEST_SECRET_BEA), so
 * no new secret is provisioned; a missing or wrong signature is its 401, an
 * unset secret its 503. middleware.ts lists the path as public for the same
 * reason the support routes are: the check is in here.
 *
 * WHAT IT SENDS. Exactly one message, every part fixed here: From
 * "OASIS AI" <support@oasisai.work>, To MAIL_CANARY_ADDRESS (the caller never
 * chooses a recipient), Subject "Mail canary <nonce>", one line of text, and
 * Auto-Submitted: auto-generated. support+canary@ lands in the support inbox,
 * where mail from support@ to itself is a loop and never a ticket
 * (lib/delivery/email-intake.ts). The only thing the caller sends is the nonce
 * it will look for: at most 64 of [A-Za-z0-9-].
 *
 * AT MOST 30 AN HOUR, counted in the database (pair_attempts through
 * claimCappedSlot, which every isolate shares and which fails open, logged).
 *
 * ANSWERS. 200 { ok: true, messageId }; 400 { ok: false, code: "invalid_nonce" };
 * 429 { ok: false, code: "rate_limited" }; 502 { ok: false, code } when
 * Cloudflare refused it (E_..., not_bound, no_message_id, send_error).
 */
import "server-only";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";
import { sendWithCloudflare, type CloudflareEmailBinding } from "@/lib/email/cloudflare-mail";
import type { CappedSlot } from "@/lib/pair-rate-limit";

/** Where every canary goes: a plus-address of the support inbox. Never chosen by a caller. */
export const MAIL_CANARY_ADDRESS = "support+canary@oasisai.work";
export const MAIL_CANARY_FROM_NAME = "OASIS AI";
export const MAIL_CANARY_PER_HOUR = 30;
const NONCE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * True for the canary's own address, exactly (trimmed, any case). A website
 * check or an AI audit sent with it is the VPS job testing the path: it must
 * never page CC on Telegram.
 */
export function isMailCanaryAddress(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === MAIL_CANARY_ADDRESS;
}

export type MailCanaryDeps = {
  env: Record<string, string | undefined>;
  now: Date;
  /** Tests inject the binding (or null); the Worker's own is looked up otherwise. */
  binding?: CloudflareEmailBinding | null;
  /** Take a place in the hourly allowance; claimCappedSlot otherwise. */
  slot?: (key: string, windowSeconds: number, cap: number) => Promise<CappedSlot>;
};

const answer = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function handleMailCanary(req: Request, deps: MailCanaryDeps): Promise<Response> {
  const { authenticateSupportRequest } = await import("@/lib/delivery/support-ingest-auth");
  const auth = await authenticateSupportRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const nonce = (auth.body as { nonce?: unknown }).nonce;
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return answer(400, { ok: false, code: "invalid_nonce" });

  const claim =
    deps.slot ??
    (async (key: string, windowSeconds: number, cap: number) => (await import("@/lib/pair-rate-limit")).claimCappedSlot(key, null, windowSeconds, cap));
  const place = await claim("mail-canary", 3600, MAIL_CANARY_PER_HOUR);
  if (!place.allowed) {
    await place.release();
    return answer(429, { ok: false, code: "rate_limited" });
  }

  const sent = await sendWithCloudflare(
    {
      from: { email: OASIS_SUPPORT_EMAIL, name: MAIL_CANARY_FROM_NAME },
      to: MAIL_CANARY_ADDRESS,
      subject: `Mail canary ${nonce}`,
      text: `Mail canary ${nonce}: Cloudflare Email Sending accepted this at ${deps.now.toISOString()}.`,
      headers: { "Auto-Submitted": "auto-generated" },
    },
    { ...("binding" in deps ? { binding: deps.binding ?? null } : {}), label: "mail-canary" },
  );
  if (sent.ok) return answer(200, { ok: true, messageId: sent.messageId });
  return answer(502, { ok: false, code: sent.code });
}
