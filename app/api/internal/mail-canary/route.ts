/**
 * POST /api/internal/mail-canary - one email through Cloudflare Email Sending
 * to the fixed canary address (MAIL_CANARY_ADDRESS), for the daily VPS check
 * that the binding still delivers. Authenticated inside, with the support inbox's HMAC and
 * SUPPORT_INGEST_SECRET_BEA, so middleware.ts lists the path as public.
 * Everything else is lib/email/mail-canary.ts.
 */
import { handleMailCanary } from "@/lib/email/mail-canary";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  try {
    return await handleMailCanary(req, { env: process.env, now: new Date() });
  } catch (err) {
    console.error("[mail-canary] failed", err instanceof Error ? err.message : String(err));
    return Response.json({ ok: false, code: "canary_failed" }, { status: 500, headers: { "cache-control": "no-store" } });
  }
}
