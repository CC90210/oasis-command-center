/**
 * tests/site-scan-report-email.test.ts - the moment a visitor's details reach
 * their website check (lib/site-scan/report-email.ts followUpScanClaim): their
 * "Your website check for <domain>" email through Cloudflare Email Sending, and
 * CC's alert, on a local libSQL file through the real data layer.
 *
 * Pins: the envelope (From "OASIS AI" <support@>, Reply-To conaugh@, the report
 * link, nothing else); one email per scan (a retry sends nothing and pages
 * nobody); at most one a day per address, counted in the database; never for a
 * partner's request; a line break never reaches a header; opt-outs, the kill
 * switch, a refusal (allowance given back) and a send that may have gone
 * (allowance kept) all end on the row; the alert names the email's outcome,
 * fires once, never for the AI audit's own form (it pages already) or the
 * canary address, and a failed alert leaves its marker on the lead.
 *
 * Run: node --conditions=react-server --import tsx tests/site-scan-report-email.test.ts
 */
import "./_delivery-harness";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OASIS, check, finish, setupDatabase } from "./_delivery-harness";

type Sent = Record<string, unknown>;

function fakeBinding(mode: "ok" | "refuse" | "no_id" = "ok") {
  const sent: Sent[] = [];
  let n = 0;
  return {
    sent,
    binding: {
      async send(message: Sent): Promise<{ messageId?: string }> {
        sent.push(message);
        if (mode === "refuse") throw Object.assign(new Error("refused"), { code: "E_RATE_LIMIT_EXCEEDED" });
        if (mode === "no_id") return {};
        n += 1;
        return { messageId: `<scan-${n}@oasisai.work>` };
      },
    },
  };
}

/** A database-backed allowance stand-in: counts per key, gives places back on release. */
function fakeSlots() {
  const counts = new Map<string, number>();
  const released: string[] = [];
  return {
    released,
    counts,
    slot: async (key: string, _window: number, cap: number) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return {
        allowed: n <= cap,
        release: async () => {
          counts.set(key, (counts.get(key) ?? 1) - 1);
          released.push(key);
        },
      };
    },
  };
}

function fakePush(delivered = true) {
  const texts: string[] = [];
  return {
    texts,
    push: async (_tenant: string, text: string) => {
      texts.push(text);
      return delivered ? { delivered: true, outcome: "Sent to Telegram" } : { delivered: false, outcome: "Not sent: Telegram said: Unauthorized" };
    },
  };
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const e = console.error;
  const w = console.warn;
  const i = console.info;
  console.error = () => {};
  console.warn = () => {};
  console.info = () => {};
  try {
    return await fn();
  } finally {
    console.error = e;
    console.warn = w;
    console.info = i;
  }
};

async function main() {
  const raw = await setupDatabase();
  await raw.execute("CREATE UNIQUE INDEX ux_lead_interactions_provider_msg ON lead_interactions (provider, provider_message_id)");
  const { getServiceSupabase } = await import("../lib/supabase-server");
  const db = getServiceSupabase();
  const report = await import("../lib/site-scan/report-email");
  const { AUTO_REPLY_PROVIDER, autoReplySlotKey } = await import("../lib/email/auto-reply");
  const { MAIL_CANARY_ADDRESS } = await import("../lib/email/mail-canary");
  const { hasOwnFunnelAlert } = await import("../lib/offer-pages/notify");

  let seq = 0;
  const claim = (over: Partial<{ email: string | null; name: string | null; formSlug: string; alreadyClaimed: boolean; scanId: string; domain: string }> = {}) => {
    seq += 1;
    return {
      alreadyClaimed: over.alreadyClaimed ?? false,
      leadId: `lead-scan-${seq}`,
      formSlug: over.formSlug ?? "free-scan",
      scan: { id: over.scanId ?? `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, domain: over.domain ?? "acme-plumbing.test", score: 62 },
      contact: { name: over.name === undefined ? "Dana Reyes" : over.name, email: over.email === undefined ? `dana${seq}@acme.test` : over.email, company: "Acme Plumbing" },
    };
  };
  const browser = new Headers({ origin: "https://oasisai.work" });
  const rowFor = async (key: string) =>
    (await raw.execute({ sql: "SELECT * FROM lead_interactions WHERE provider = ? AND provider_message_id = ?", args: [AUTO_REPLY_PROVIDER, key] })).rows[0] as unknown as Record<string, unknown> | undefined;

  console.log("site-scan-report-email:");

  await check("the email: plain and short, the report link, a greeting with no visitor markup, nothing else", () => {
    const m = report.composeScanReportEmail({ domain: "acme-plumbing.test", contactName: "Dana <b>Reyes</b>", reportUrl: report.scanReportUrl("abc") });
    assert.equal(m.subject, "Your website check for acme-plumbing.test");
    assert.ok(m.body.startsWith("Hi Dana,\n"), m.body);
    assert.ok(m.body.includes("https://oasisai.work/scan/abc"));
    assert.equal((m.body.match(/https?:\/\//g) ?? []).length, 1, "one link: their report");
    assert.doesNotMatch(m.body, /community|book|offer|discount/i, "no promotion beyond what they asked for");
    const broken = report.composeScanReportEmail({ domain: "acme.test\r\nBcc: victim@example.test", contactName: null, reportUrl: "https://oasisai.work/scan/x" });
    assert.doesNotMatch(broken.subject, /[\r\n]/);
  });

  const first = claim();
  await check("success: sent through Cloudflare as OASIS AI from support@, replies to CC, recorded once per scan", async () => {
    const cf = fakeBinding();
    const slots = fakeSlots();
    const tg = fakePush();
    const r = await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: first }, { binding: cf.binding, slot: slots.slot, push: tg.push });
    assert.equal(r.email.status, "sent");
    assert.equal(r.alert, "sent");
    assert.equal(cf.sent.length, 1);
    const m = cf.sent[0] as { from: unknown; to: string; replyTo: string; subject: string; text: string; headers: Record<string, string> };
    assert.deepEqual(m.from, { email: "support@oasisai.work", name: "OASIS AI" });
    assert.equal(m.replyTo, "conaugh@oasisai.work");
    assert.equal(m.to, first.contact.email);
    assert.equal(m.subject, "Your website check for acme-plumbing.test");
    assert.ok(m.text.includes(report.scanReportUrl(first.scan.id)));
    assert.match(m.text, /unsubscribe here: /, "the support footer and its opt-out link");
    assert.equal(m.headers["Auto-Submitted"], "auto-replied");
    const row = (await rowFor(report.scanReportEmailKey(OASIS, first.scan.id)))!;
    assert.equal(row.type, "email_sent");
    assert.equal(row.agent_source, report.SCAN_REPORT_EMAIL_SOURCE);
    assert.equal(row.lead_id, first.leadId);
    assert.equal(row.to_email, first.contact.email);
    const meta = JSON.parse(String(row.metadata));
    assert.equal(meta.status, "sent");
    assert.equal(meta.sent_via, "cloudflare_email");
    assert.equal(meta.message_id, "<scan-1@oasisai.work>");
    assert.equal(meta.scan_id, first.scan.id);
    assert.equal(tg.texts.length, 1);
    assert.match(tg.texts[0], /New lead from the free website scan/);
    assert.match(tg.texts[0], /acme-plumbing\.test · score 62\/100/);
    assert.match(tg.texts[0], /Report email to them: sent/);
    assert.ok(tg.texts[0].includes(`href="https://oasisai.work/scan/${first.scan.id}"`));
  });

  await check("idempotent: the same scan again sends nothing and pages nobody", async () => {
    const cf = fakeBinding();
    const tg = fakePush();
    for (const again of [{ ...first }, { ...first, alreadyClaimed: true }, { ...first, leadId: "another-lead-same-scan" }]) {
      const r = await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: again }, { binding: cf.binding, slot: fakeSlots().slot, push: tg.push });
      assert.equal(r.email.status, "already_handled");
      assert.equal(r.alert, "skipped_repeat");
    }
    assert.equal(cf.sent.length, 0);
    assert.equal(tg.texts.length, 0);
    const n = await raw.execute({ sql: "SELECT COUNT(*) AS n FROM lead_interactions WHERE provider_message_id = ?", args: [report.scanReportEmailKey(OASIS, first.scan.id)] });
    assert.equal(Number(n.rows[0].n), 1);
  });

  await check("racing claims of one scan: one email", async () => {
    const c = claim();
    const cf = fakeBinding();
    const results = await Promise.all([1, 2, 3].map(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: cf.binding, slot: fakeSlots().slot, push: fakePush().push })));
    assert.equal(results.filter((r) => r.email.status === "sent").length, 1);
    assert.equal(cf.sent.length, 1);
  });

  await check("throttle: a second scan for the same address within the day is not emailed, and says why", async () => {
    const slots = fakeSlots();
    const cf = fakeBinding();
    const tg = fakePush();
    const a = claim({ email: "repeat@acme.test" });
    const b = claim({ email: "Repeat@ACME.test " });
    await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: a }, { binding: cf.binding, slot: slots.slot, push: tg.push });
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: b }, { binding: cf.binding, slot: slots.slot, push: tg.push }));
    assert.deepEqual(r.email, { status: "skipped", reason: "throttled" });
    assert.equal(cf.sent.length, 1, "only the first scan's email went");
    assert.equal(slots.counts.get(autoReplySlotKey("repeat@acme.test")), 1, "the refused attempt gave its place back");
    const meta = JSON.parse(String((await rowFor(report.scanReportEmailKey(OASIS, b.scan.id)))!.metadata));
    assert.equal(meta.status, "skipped");
    assert.equal(meta.send_error, "throttled");
    assert.match(tg.texts[1], /Report email to them: not sent \(this address already got an automatic email in the last 24 hours\)/);
  });

  await check("never for a partner's scan: no email, no row, no alert", async () => {
    for (const headers of [new Headers({ "x-scan-partner": "kelly" }), new Headers({ "x-scan-partner-key": "k".repeat(40) })]) {
      const c = claim();
      const cf = fakeBinding();
      const tg = fakePush();
      const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers, claim: c }, { binding: cf.binding, slot: fakeSlots().slot, push: tg.push }));
      assert.deepEqual(r, { email: { status: "partner" }, alert: "skipped_partner" });
      assert.equal(cf.sent.length + tg.texts.length, 0);
      assert.equal(await rowFor(report.scanReportEmailKey(OASIS, c.scan.id)), undefined);
    }
    assert.equal(report.isPartnerScanRequest(browser), false);
  });

  await check("a line break in the address never reaches the binding", async () => {
    const c = claim({ email: "dana@acme.test\r\nBcc: victim@example.test" });
    const cf = fakeBinding();
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: cf.binding, slot: fakeSlots().slot, push: fakePush().push }));
    assert.equal(r.email.status, "invalid");
    assert.equal(cf.sent.length, 0);
  });

  await check("a Cloudflare refusal is FAILED on the row, gives the place back, and the alert says so", async () => {
    const c = claim();
    const slots = fakeSlots();
    const tg = fakePush();
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: fakeBinding("refuse").binding, slot: slots.slot, push: tg.push }));
    assert.deepEqual(r.email, { status: "failed", reason: "cloudflare E_RATE_LIMIT_EXCEEDED" });
    assert.equal(slots.released.length, 1);
    const row = (await rowFor(report.scanReportEmailKey(OASIS, c.scan.id)))!;
    assert.equal(row.type, "email_queued");
    assert.equal(JSON.parse(String(row.metadata)).status, "failed");
    assert.match(tg.texts[0], /Report email to them: NOT sent \(cloudflare E_RATE_LIMIT_EXCEEDED\)/);
  });

  await check("no message id: not counted as sent, the place is kept, nothing is retried", async () => {
    const c = claim();
    const slots = fakeSlots();
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: fakeBinding("no_id").binding, slot: slots.slot, push: fakePush().push }));
    assert.equal(r.email.status, "delivery_unknown");
    assert.equal(slots.released.length, 0, "it may have gone, so the day's place stays taken");
    assert.equal(JSON.parse(String((await rowFor(report.scanReportEmailKey(OASIS, c.scan.id)))!.metadata)).status, "delivery_unknown");
  });

  await check("an opted-out address gets nothing; the row says so", async () => {
    await raw.execute({ sql: "INSERT INTO email_suppressions (tenant_id, email) VALUES (NULL, 'gone@acme.test')" });
    const c = claim({ email: "gone@acme.test" });
    const cf = fakeBinding();
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: cf.binding, slot: fakeSlots().slot, push: fakePush().push }));
    assert.deepEqual(r.email, { status: "skipped", reason: "opted_out" });
    assert.equal(cf.sent.length, 0);
  });

  await check("the kill switch sends nothing and writes nothing", async () => {
    process.env.BRAVO_FORCE_DRY_RUN = "1";
    try {
      const c = claim();
      const cf = fakeBinding();
      const r = await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: cf.binding, slot: fakeSlots().slot, push: fakePush().push });
      assert.equal(r.email.status, "dry_run");
      assert.equal(cf.sent.length, 0);
      assert.equal(await rowFor(report.scanReportEmailKey(OASIS, c.scan.id)), undefined);
    } finally {
      delete process.env.BRAVO_FORCE_DRY_RUN;
    }
  });

  await check("the AI audit's own form pages already, so a claim through it emails but is not paged twice", async () => {
    const tg = fakePush();
    const r = await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: claim({ formSlug: "ai-audit" }) }, { binding: fakeBinding().binding, slot: fakeSlots().slot, push: tg.push });
    assert.equal(r.email.status, "sent");
    assert.equal(r.alert, "skipped_audit_form");
    assert.equal(tg.texts.length, 0);
  });

  await check("the canary address never pages CC", async () => {
    const tg = fakePush();
    const r = await report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: claim({ email: MAIL_CANARY_ADDRESS }) }, { binding: fakeBinding().binding, slot: fakeSlots().slot, push: tg.push });
    assert.equal(r.alert, "skipped_canary");
    assert.equal(tg.texts.length, 0);
  });

  await check("an alert Telegram refuses leaves its marker on the lead's timeline", async () => {
    const c = claim();
    const r = await quiet(() => report.followUpScanClaim({ db, tenantId: OASIS, headers: browser, claim: c }, { binding: fakeBinding().binding, slot: fakeSlots().slot, push: fakePush(false).push }));
    assert.equal(r.alert, "not_sent");
    const marker = (await raw.execute({ sql: "SELECT type, agent_source, content FROM lead_interactions WHERE lead_id = ? AND type = 'alert_failed'", args: [c.leadId] })).rows[0];
    assert.equal(marker.agent_source, report.SCAN_ALERT_SOURCE);
    assert.match(String(marker.content), /The report email to them: sent\./);
  });

  await check("the free scan's form has its own alert, so the generic offer alert stays out of its way", () => {
    assert.equal(hasOwnFunnelAlert({ tenant_id: OASIS, slug: "free-scan" }), true);
    assert.equal(hasOwnFunnelAlert({ tenant_id: "some-client", slug: "free-scan" }), false);
  });

  await check("the claim route follows up after the answer, only on a successful claim, with the request's headers", () => {
    const route = readFileSync(join(__dirname, "..", "app", "api", "scan", "[id]", "claim", "route.ts"), "utf8");
    const ok = route.indexOf("if (!result.ok)");
    const follow = route.indexOf("followUpScanClaim(");
    assert.ok(ok > 0 && follow > ok, "the follow-up comes after the refusal branch");
    assert.match(route, /after\(\(\) =>\s*followUpScanClaim\(\{ db: getServiceSupabase\(\), tenantId: AI_AUDIT_TENANT_ID, headers, claim: result \}\)/);
    const scanRoute = readFileSync(join(__dirname, "..", "app", "api", "scan", "route.ts"), "utf8");
    assert.match(scanRoute, /\.\.\.\(partner \? \{\} : \{ claim_key: claimKeyFor\(row\.id\) \}\)/, "a partner never gets a claim key (#830)");
  });

  finish("site-scan-report-email");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
