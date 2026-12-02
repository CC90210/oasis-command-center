/**
 * tests/mail-canary.test.ts - POST /api/internal/mail-canary (lib/email/mail-canary.ts):
 * one email through Cloudflare Email Sending to the fixed canary address, for the
 * daily VPS check, signed like the support inbox's routes.
 *
 * Pins: the support inbox's HMAC answers (401 for a missing or wrong signature,
 * 503 for an unset secret); 400 for a bad nonce; exactly one envelope, every part
 * fixed here (the caller never picks a recipient); a refusal is ok:false with its
 * code; 30 an hour; the route is reachable past middleware; the verification is
 * the support inbox's own helper, not a copy; and the canary address never pages
 * CC from an AI audit (the website check's own skip is in site-scan-report-email).
 *
 * Run: node --conditions=react-server --import tsx tests/mail-canary.test.ts
 */
import "./_support-inbox-harness";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, OASIS, check, finish, setupDatabase, sign, signedRequest } from "./_support-inbox-harness";

type Sent = Record<string, unknown>;

function binding(mode: "ok" | "refuse" = "ok") {
  const sent: Sent[] = [];
  return {
    sent,
    binding: {
      async send(message: Sent): Promise<{ messageId?: string }> {
        sent.push(message);
        if (mode === "refuse") throw Object.assign(new Error("nope"), { code: "E_SENDER_NOT_VERIFIED" });
        return { messageId: "<canary-1@oasisai.work>" };
      },
    },
  };
}

const open = async () => ({ allowed: true, release: async () => {} });

async function main() {
  const canary = await import("../lib/email/mail-canary");
  const { isPublic } = await import("../middleware");
  const now = new Date("2026-12-02T10:00:00.000Z");
  const path = "/api/internal/mail-canary";
  const call = async (req: Request, deps: Partial<Parameters<typeof canary.handleMailCanary>[1]> = {}) => {
    const res = await canary.handleMailCanary(req, { env: ENV, now, binding: binding().binding, slot: open, ...deps });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const e = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = e;
    }
  };

  console.log("mail-canary:");

  await check("a missing or wrong signature is the support routes' 401; an unset secret is their 503", async () => {
    const cf = binding();
    const raw = JSON.stringify({ nonce: "abc" });
    const unsigned = new Request(`https://oasisai.work${path}`, { method: "POST", headers: { "content-type": "application/json", "x-support-producer": "bea" }, body: raw });
    assert.deepEqual(await call(unsigned, { binding: cf.binding }), { status: 401, body: { ok: false, error: "unauthorized" } });
    const wrong = signedRequest(path, { nonce: "abc" }, now, { secret: "not-the-secret-not-the-secret-0123456789" });
    assert.deepEqual(await call(wrong, { binding: cf.binding }), { status: 401, body: { ok: false, error: "unauthorized" } });
    const noProducer = signedRequest(path, { nonce: "abc" }, now, { producer: null });
    assert.equal((await call(noProducer, { binding: cf.binding })).status, 401);
    const stale = signedRequest(path, { nonce: "abc" }, now, { ts: Math.floor(now.getTime() / 1000) - 3600 });
    assert.deepEqual(await call(stale, { binding: cf.binding }), { status: 401, body: { ok: false, error: "stale_timestamp" } });
    const noSecret = await call(signedRequest(path, { nonce: "abc" }, now), { binding: cf.binding, env: {} });
    assert.equal(noSecret.status, 503);
    assert.equal(cf.sent.length, 0, "nothing is sent for a request that does not authenticate");
  });

  await check("a bad nonce is 400 and sends nothing", async () => {
    const cf = binding();
    for (const body of [{}, { nonce: "" }, { nonce: "a b" }, { nonce: "<script>" }, { nonce: "x".repeat(65) }, { nonce: 42 }, { nonce: "abc\r\nBcc: x@y.test" }]) {
      const r = await call(signedRequest(path, body, now), { binding: cf.binding });
      assert.deepEqual(r, { status: 400, body: { ok: false, code: "invalid_nonce" } }, JSON.stringify(body));
    }
    assert.equal(cf.sent.length, 0);
  });

  await check("success: exactly one envelope, every part fixed here; the caller cannot pick the recipient", async () => {
    const cf = binding();
    const r = await call(signedRequest(path, { nonce: "run-2026-12-02", to: "attacker@example.test", subject: "x" }, now), { binding: cf.binding });
    assert.deepEqual(r, { status: 200, body: { ok: true, messageId: "<canary-1@oasisai.work>" } });
    assert.deepEqual(cf.sent, [
      {
        from: { email: "support@oasisai.work", name: "OASIS AI" },
        to: "support+canary@oasisai.work",
        subject: "Mail canary run-2026-12-02",
        text: "Mail canary run-2026-12-02: Cloudflare Email Sending accepted this at 2026-12-02T10:00:00.000Z.",
        headers: { "Auto-Submitted": "auto-generated" },
      },
    ]);
    assert.equal(canary.MAIL_CANARY_ADDRESS, "support+canary@oasisai.work");
  });

  await check("a binding failure is ok:false with its code", async () => {
    assert.deepEqual(await quiet(() => call(signedRequest(path, { nonce: "n1" }, now), { binding: binding("refuse").binding })), {
      status: 502,
      body: { ok: false, code: "E_SENDER_NOT_VERIFIED" },
    });
    assert.deepEqual(await call(signedRequest(path, { nonce: "n2" }, now), { binding: null }), { status: 502, body: { ok: false, code: "not_bound" } });
  });

  await check("at most 30 an hour, counted in one shared place; a refused call sends nothing", async () => {
    const cf = binding();
    const counts: number[] = [];
    let n = 0;
    const slot = async (key: string, windowSeconds: number, cap: number) => {
      assert.equal(key, "mail-canary");
      assert.equal(windowSeconds, 3600);
      assert.equal(cap, 30);
      n += 1;
      counts.push(n);
      return { allowed: n <= cap, release: async () => { n -= 1; } };
    };
    for (let i = 0; i < 30; i++) assert.equal((await call(signedRequest(path, { nonce: `n${i}` }, now), { binding: cf.binding, slot })).status, 200);
    assert.deepEqual(await call(signedRequest(path, { nonce: "n31" }, now), { binding: cf.binding, slot }), { status: 429, body: { ok: false, code: "rate_limited" } });
    assert.equal(cf.sent.length, 30);
  });

  await check("the route is reachable past middleware, and verifies with the support inbox's own helper", () => {
    assert.equal(isPublic(path), true);
    const src = readFileSync(join(__dirname, "..", "lib", "email", "mail-canary.ts"), "utf8");
    assert.match(src, /authenticateSupportRequest\(req, deps\.env, deps\.now\)/);
    assert.doesNotMatch(src, /createHmac|timingSafeEqual|verifyStripeSignature/, "no copy of the verification");
    const route = readFileSync(join(__dirname, "..", "app", "api", "internal", "mail-canary", "route.ts"), "utf8");
    assert.match(route, /export async function POST\(req: Request\)/);
    assert.match(route, /handleMailCanary\(req, \{ env: process\.env, now: new Date\(\) \}\)/);
    // The helper the support routes use is the one signed requests are checked against.
    assert.equal(sign(ENV.SUPPORT_INGEST_SECRET_BEA, 1, "{}").length, 64);
  });

  await check("the canary address is exact: trimmed and any case, nothing near it", () => {
    assert.equal(canary.isMailCanaryAddress(" Support+Canary@OasisAI.work "), true);
    for (const other of ["support@oasisai.work", "support+canary2@oasisai.work", "support+canary@oasisai.work.evil.test", "", null, 7]) {
      assert.equal(canary.isMailCanaryAddress(other), false, String(other));
    }
  });

  await check("an AI audit sent with the canary address never pages CC; any other address still does", async () => {
    const db = await setupDatabase();
    await db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS agent_events (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        event_type TEXT, publisher_agent TEXT, severity TEXT, target_agent TEXT,
        payload TEXT, correlation_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_lead_interactions_provider_msg ON lead_interactions(provider, provider_message_id);
    `);
    const { getServiceSupabase } = await import("../lib/supabase-server");
    const { notifyAiAuditStarted } = await import("../lib/forms/ai-audit-notify");
    const supa = getServiceSupabase();
    const markers = async (lead: string) =>
      Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM lead_interactions WHERE lead_id = ? AND type = 'alert_failed'", args: [lead] })).rows[0].n);
    for (const [lead, email, expected] of [
      ["canary-lead", canary.MAIL_CANARY_ADDRESS, 0],
      ["real-lead", "owner@realbusiness.test", 1],
    ] as const) {
      await db.execute({ sql: "INSERT INTO tenant_records (id, tenant_id, entity_type, data) VALUES (?, ?, 'lead', '{}')", args: [lead, OASIS] });
      await db.execute({ sql: "INSERT INTO form_submissions (id, form_id, tenant_id, lead_id, step_index) VALUES (?, 'form-ai-audit', ?, ?, 0)", args: [`sub-${lead}`, OASIS, lead] });
      // Telegram is not configured here, so a real alert fails and leaves its marker: the canary's leaves none.
      await quiet(() => notifyAiAuditStarted({ db: supa, tenantId: OASIS, formId: "form-ai-audit", leadId: lead, submissionId: `sub-${lead}`, answers: { name: "Probe", email } }));
      assert.equal(await markers(lead), expected, `${email}: ${expected ? "paged (and its failure recorded)" : "never paged"}`);
    }
    const notifySrc = readFileSync(join(__dirname, "..", "lib", "forms", "ai-audit-notify.ts"), "utf8");
    const completion = notifySrc.slice(notifySrc.indexOf("export async function notifyAiAuditSubmission"));
    assert.ok(completion.indexOf("isMailCanaryAddress(toEmail)") > 0 && completion.indexOf("isMailCanaryAddress(toEmail)") < completion.indexOf("pushWorkspaceAlert("), "the completion alert skips the canary before it pages");
    assert.ok(completion.indexOf("ensureAiAuditSubmissionDelivery(input)") < completion.indexOf("isMailCanaryAddress(toEmail)"), "everything but the page still runs");
  });

  finish("mail-canary");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
