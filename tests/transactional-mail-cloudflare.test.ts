/**
 * tests/transactional-mail-cloudflare.test.ts - the rest of the machine-written
 * mail that now goes through Cloudflare Email Sending first (2026-12-01):
 *
 *   - the funnel welcome (lib/forms/oasis-funnel-email.ts deliverWelcomeEmail):
 *     Cloudflare as "Conaugh McKenna" <conaugh@>, the Gmail app password only
 *     when Cloudflare's refusal proves nothing left, and an outcome row for a
 *     failure too;
 *   - a public form's opt-in auto-reply (lib/forms/auto-reply.ts): off unless
 *     the form's config turns it on, OASIS's own forms only, never the
 *     visitor's own words, once per lead per form, the daily allowance shared
 *     with the website check's email;
 *   - the password-reset failure alert (lib/auth-email.ts): to CC, the code
 *     only, at most one an hour, the reset answer unchanged.
 *
 * Run: node --conditions=react-server --import tsx tests/transactional-mail-cloudflare.test.ts
 */
import "./_delivery-harness";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_A, OASIS, check, finish, setupDatabase } from "./_delivery-harness";

type Sent = Record<string, unknown>;
const ROOT = join(__dirname, "..");

function fakeBinding(mode: "ok" | "refuse" | "no_id" = "ok") {
  const sent: Sent[] = [];
  return {
    sent,
    binding: {
      async send(message: Sent): Promise<{ messageId?: string }> {
        sent.push(message);
        if (mode === "refuse") throw Object.assign(new Error("refused"), { code: "E_SENDER_DOMAIN_NOT_CONFIGURED" });
        if (mode === "no_id") return {};
        return { messageId: `<tx-${sent.length}@oasisai.work>` };
      },
    },
  };
}

function fakeTransport(fail = false) {
  const mails: Sent[] = [];
  return {
    mails,
    transport: {
      async sendMail(message: Sent) {
        mails.push(message);
        if (fail) throw new Error("535 5.7.8 Username and Password not accepted");
        return { accepted: [message.to] };
      },
    },
  };
}

function fakeSlots() {
  const counts = new Map<string, number>();
  return async (key: string, _window: number, cap: number) => {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return { allowed: n <= cap, release: async () => void counts.set(key, (counts.get(key) ?? 1) - 1) };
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
  for (const k of ["GMAIL_USER", "GMAIL_APP_PASSWORD", "BRAVO_FORCE_DRY_RUN"]) delete process.env[k];
  const { getServiceSupabase } = await import("../lib/supabase-server");
  const db = getServiceSupabase();
  const welcome = await import("../lib/forms/oasis-funnel-email");
  const autoReply = await import("../lib/forms/auto-reply");
  const report = await import("../lib/site-scan/report-email");
  const auth = await import("../lib/auth-email");

  let n = 0;
  const deliver = (deps: Parameters<typeof welcome.deliverWelcomeEmail>[1], over: { subject?: string; to?: string; lead?: string } = {}) => {
    n += 1;
    const leadId = over.lead ?? `welcome-lead-${n}`;
    return welcome
      .deliverWelcomeEmail(
        {
          db,
          tenantId: OASIS,
          leadId,
          toEmail: over.to ?? `friend${n}@example.test`,
          source: "oasis_funnel_welcome",
          subject: over.subject ?? "Dana, your AI audit is coming",
          body: "Hey Dana,\n\nGot your info <b>Acme & Co</b>.\n\n— CC",
        },
        deps,
      )
      .then((r) => ({ r, leadId }));
  };
  const outcomeRow = async (leadId: string, source = "oasis_funnel_welcome") => {
    const rows = (await raw.execute({ sql: "SELECT * FROM lead_interactions WHERE lead_id = ? AND agent_source = ?", args: [leadId, source] })).rows;
    return rows.map((r) => ({ type: r.type, meta: JSON.parse(String(r.metadata)) as Record<string, unknown> }));
  };

  console.log("transactional-mail-cloudflare:");

  // ── The funnel welcome ──────────────────────────────────────────────────
  await check("welcome: Cloudflare first, as Conaugh McKenna from conaugh@, the same text and escaped HTML; no SMTP", async () => {
    const cf = fakeBinding();
    const smtp = fakeTransport();
    const { r, leadId } = await deliver({ binding: cf.binding, transport: smtp.transport });
    assert.deepEqual(r, { sent: true, reason: undefined });
    assert.equal(smtp.mails.length, 0);
    const m = cf.sent[0] as { from: unknown; text: string; html: string; subject: string };
    assert.deepEqual(m.from, { email: "conaugh@oasisai.work", name: "Conaugh McKenna" });
    assert.equal(m.subject, "Dana, your AI audit is coming");
    assert.equal(m.text, "Hey Dana,\n\nGot your info <b>Acme & Co</b>.\n\n— CC");
    assert.ok(m.html.includes("Got your info &lt;b&gt;Acme &amp; Co&lt;/b&gt;."), "the HTML part escapes what came from the visitor");
    const rows = await outcomeRow(leadId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, "email_sent");
    assert.equal(rows[0].meta.sent_via, "cloudflare_email");
    assert.equal(rows[0].meta.message_id, "<tx-1@oasisai.work>");
  });

  await check("welcome: a Cloudflare refusal is carried by the Gmail app password", async () => {
    process.env.GMAIL_USER = "conaugh@oasisai.work";
    process.env.GMAIL_APP_PASSWORD = "offline test credential";
    try {
      const smtp = fakeTransport();
      const { r, leadId } = await quiet(() => deliver({ binding: fakeBinding("refuse").binding, transport: smtp.transport }));
      assert.equal(r.sent, true);
      assert.equal(smtp.mails.length, 1);
      assert.equal(smtp.mails[0].from, '"Conaugh McKenna" <conaugh@oasisai.work>');
      assert.equal((await outcomeRow(leadId))[0].meta.sent_via, "gmail_smtp");
    } finally {
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
    }
  });

  await check("welcome: refused with no Gmail mailbox either: not sent, and now an outcome row says why", async () => {
    const { r, leadId } = await quiet(() => deliver({ binding: fakeBinding("refuse").binding }));
    assert.deepEqual(r, { sent: false, reason: "cloudflare E_SENDER_DOMAIN_NOT_CONFIGURED; gmail_not_configured" });
    const rows = await outcomeRow(leadId);
    assert.equal(rows.length, 1, "a failure leaves its row (it left none before)");
    assert.equal(rows[0].type, "email_queued");
    assert.equal(rows[0].meta.status, "failed");
    const notBound = await quiet(() => deliver({ binding: null }));
    assert.deepEqual(notBound.r, { sent: false, reason: "gmail_not_configured" });
    assert.equal((await outcomeRow(notBound.leadId))[0].meta.status, "failed");
  });

  await check("welcome: no message id is not sent and is never sent again through Gmail", async () => {
    const smtp = fakeTransport();
    const { r, leadId } = await quiet(() => deliver({ binding: fakeBinding("no_id").binding, transport: smtp.transport }));
    assert.equal(r.sent, false);
    assert.equal(smtp.mails.length, 0);
    assert.equal((await outcomeRow(leadId))[0].meta.status, "delivery_unknown");
    const again = await deliver({ binding: fakeBinding().binding }, { lead: leadId, to: `friend${n - 1}@example.test` });
    assert.deepEqual(again.r, { sent: false, reason: "already_sent" }, "a welcome that may have gone blocks a second one");
  });

  await check("welcome: a Gmail error that may have come after DATA blocks a retry; a refusal before it does not", async () => {
    process.env.GMAIL_USER = "conaugh@oasisai.work";
    process.env.GMAIL_APP_PASSWORD = "offline test credential";
    try {
      const dropped = { async sendMail(): Promise<unknown> { throw new Error("socket closed while waiting for the reply to DATA"); } };
      const lost = await quiet(() => deliver({ binding: fakeBinding("refuse").binding, transport: dropped }));
      assert.equal(lost.r.sent, false);
      assert.equal((await outcomeRow(lost.leadId))[0].meta.status, "delivery_unknown");
      const retry = await deliver({ binding: fakeBinding().binding }, { lead: lost.leadId, to: `friend${n - 1}@example.test` });
      assert.deepEqual(retry.r, { sent: false, reason: "already_sent" }, "it may have gone: never sent twice");
      const refusedAuth = { async sendMail(): Promise<unknown> { throw Object.assign(new Error("535 5.7.8 Username and Password not accepted"), { code: "EAUTH", responseCode: 535 }); } };
      const auth = await quiet(() => deliver({ binding: fakeBinding("refuse").binding, transport: refusedAuth }));
      assert.equal((await outcomeRow(auth.leadId))[0].meta.status, "failed");
    } finally {
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
    }
  });

  await check("welcome: a failure's row records why, and does not stop a later attempt from sending", async () => {
    const failed = await quiet(() => deliver({ binding: fakeBinding("refuse").binding }));
    assert.equal(failed.r.sent, false);
    const later = await deliver({ binding: fakeBinding().binding }, { lead: failed.leadId, to: `friend${n - 1}@example.test` });
    assert.deepEqual(later.r, { sent: true, reason: undefined });
    assert.deepEqual((await outcomeRow(failed.leadId)).map((row) => row.meta.status).sort(), ["failed", "sent"]);
  });

  await check("welcome: one per lead (a second call is already_sent), and an opted-out address gets nothing", async () => {
    const cf = fakeBinding();
    const first = await deliver({ binding: cf.binding });
    const again = await deliver({ binding: cf.binding }, { lead: first.leadId, to: `friend${n - 1}@example.test` });
    assert.deepEqual(again.r, { sent: false, reason: "already_sent" });
    await raw.execute({ sql: "INSERT INTO email_suppressions (tenant_id, email) VALUES (NULL, 'stop@example.test')" });
    const stop = await deliver({ binding: cf.binding }, { to: "stop@example.test" });
    assert.deepEqual(stop.r, { sent: false, reason: "suppressed" });
    assert.equal(cf.sent.length, 1);
  });

  await check("welcome: a line break in the subject never reaches the binding", async () => {
    const cf = fakeBinding();
    await quiet(() => deliver({ binding: cf.binding, transport: fakeTransport().transport }, { subject: "Hi\r\nBcc: victim@example.test" }));
    assert.equal(cf.sent.length, 0);
  });

  // ── A public form's opt-in auto-reply ───────────────────────────────────
  await check("auto-reply config: off unless exactly enabled:true; next steps cleaned and capped", () => {
    for (const off of [null, undefined, "", "{bad json", "[]", { enabled: false }, { enabled: "true" }, { next_steps: "x" }]) {
      assert.equal(autoReply.parseFormAutoReply(off), null, JSON.stringify(off));
    }
    assert.deepEqual(autoReply.parseFormAutoReply({ enabled: true }), { nextSteps: autoReply.DEFAULT_NEXT_STEPS });
    assert.deepEqual(autoReply.parseFormAutoReply('{"enabled":true,"next_steps":"  We call   within a day.\\n"}'), { nextSteps: "We call within a day." });
    assert.equal(autoReply.parseFormAutoReply({ enabled: true, next_steps: "x".repeat(900) })!.nextSteps.length, 600);
  });

  const form = { id: "form-offer-1", tenant_id: OASIS, slug: "command", name: "COMMAND discovery" };
  await raw.execute({ sql: "INSERT INTO forms (id, tenant_id, slug, name) VALUES (?, ?, ?, ?)", args: [form.id, OASIS, form.slug, form.name] });
  const answers = { name: "Dana Reyes", email: "dana@acme.test", notes: "My secret plan: buy the competitor <script>" };

  await check("auto-reply: a database without the column, and a form without a config, send nothing", async () => {
    const cf = fakeBinding();
    assert.deepEqual(await autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-ar-0", answers }, { binding: cf.binding, slot: fakeSlots() }), { status: "off" });
    await raw.executeMultiple(readFileSync(join(ROOT, "database", "turso", "bravo__264_forms_auto_reply.sql"), "utf8"));
    assert.deepEqual(await autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-ar-0", answers }, { binding: cf.binding, slot: fakeSlots() }), { status: "off" });
    assert.equal(cf.sent.length, 0);
  });

  await check("auto-reply on: OASIS AI from support@, replies to CC, the form's name and OASIS's next steps, nothing the visitor typed", async () => {
    await raw.execute({ sql: "UPDATE forms SET auto_reply = ? WHERE id = ?", args: [JSON.stringify({ enabled: true, next_steps: "CC calls you within one business day." }), form.id] });
    const cf = fakeBinding();
    const r = await autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-ar-1", answers }, { binding: cf.binding, slot: fakeSlots() });
    assert.equal(r.status, "sent");
    const m = cf.sent[0] as { from: unknown; to: string; replyTo: string; subject: string; text: string };
    assert.deepEqual(m.from, { email: "support@oasisai.work", name: "OASIS AI" });
    assert.equal(m.to, "dana@acme.test");
    assert.equal(m.replyTo, "conaugh@oasisai.work");
    assert.equal(m.subject, "We got your request: COMMAND discovery");
    assert.match(m.text, /What happens next: CC calls you within one business day\./);
    for (const typed of ["Dana", "secret plan", "competitor", "<script>"]) assert.equal(m.text.includes(typed), false, `never echoes "${typed}"`);
    const row = (await raw.execute({ sql: "SELECT type, agent_source FROM lead_interactions WHERE lead_id = 'lead-ar-1'" })).rows[0];
    assert.equal(row.type, "email_sent");
    assert.equal(row.agent_source, autoReply.FORM_AUTO_REPLY_SOURCE);
  });

  await check("auto-reply: once per lead per form", async () => {
    const cf = fakeBinding();
    const r = await autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-ar-1", answers }, { binding: cf.binding, slot: fakeSlots() });
    assert.equal(r.status, "already_handled");
    assert.equal(cf.sent.length, 0);
  });

  await check("auto-reply: never a client workspace's form, never a form with an email of its own", async () => {
    await raw.execute({ sql: "INSERT INTO forms (id, tenant_id, slug, name, auto_reply) VALUES ('form-client', ?, 'quote', 'Quote', ?)", args: [CLIENT_A, JSON.stringify({ enabled: true })] });
    const cf = fakeBinding();
    assert.deepEqual(
      await autoReply.maybeSendFormAutoReply({ db, form: { id: "form-client", tenant_id: CLIENT_A, slug: "quote", name: "Quote" }, leadId: "lead-c", answers }, { binding: cf.binding, slot: fakeSlots() }),
      { status: "not_oasis" },
    );
    for (const slug of ["ai-audit", "free-scan", "support", "start"]) {
      assert.deepEqual(
        await autoReply.maybeSendFormAutoReply({ db, form: { id: `f-${slug}`, tenant_id: OASIS, slug, name: slug }, leadId: "lead-own", answers }, { binding: cf.binding, slot: fakeSlots() }),
        { status: "own_email" },
        slug,
      );
    }
    assert.equal(cf.sent.length, 0);
  });

  await check("auto-reply: the daily allowance is shared with the website check's email", async () => {
    const slot = fakeSlots();
    const cf = fakeBinding();
    const a = await autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-shared", answers: { email: "shared@acme.test" } }, { binding: cf.binding, slot });
    assert.equal(a.status, "sent");
    const scan = await quiet(() =>
      report.followUpScanClaim(
        {
          db,
          tenantId: OASIS,
          headers: new Headers(),
          claim: {
            alreadyClaimed: false,
            leadId: "lead-shared",
            formSlug: "free-scan",
            scan: { id: "00000000-0000-4000-8000-0000000000aa", domain: "acme.test", score: 50 },
            contact: { name: "Sam", email: "shared@acme.test", company: null },
          },
        },
        { binding: cf.binding, slot, push: async () => ({ delivered: true, outcome: "Sent to Telegram" }) },
      ),
    );
    assert.deepEqual(scan.email, { status: "skipped", reason: "throttled" });
    assert.equal(cf.sent.length, 1);
  });

  await check("auto-reply: an opt-out filed from OASIS's support mail is honoured on OASIS's other workspace's form", async () => {
    const WEBDEV = "42423fde-be8b-454f-932a-750e8c9b743d";
    await raw.execute({ sql: "INSERT INTO forms (id, tenant_id, slug, name, auto_reply) VALUES ('form-webdev', ?, 'quote', 'Website quote', ?)", args: [WEBDEV, JSON.stringify({ enabled: true })] });
    await raw.execute({ sql: "INSERT INTO email_suppressions (tenant_id, email) VALUES (?, 'unsubscribed@acme.test')", args: [OASIS] });
    const cf = fakeBinding();
    const r = await quiet(() =>
      autoReply.maybeSendFormAutoReply(
        { db, form: { id: "form-webdev", tenant_id: WEBDEV, slug: "quote", name: "Website quote" }, leadId: "lead-webdev", answers: { email: "unsubscribed@acme.test" } },
        { binding: cf.binding, slot: fakeSlots() },
      ),
    );
    assert.deepEqual(r, { status: "skipped", reason: "opted_out" });
    assert.equal(cf.sent.length, 0);
  });

  await check("auto-reply: an email field the builder renamed (work_email) is found by its type", async () => {
    const cf = fakeBinding();
    const r = await autoReply.maybeSendFormAutoReply(
      { db, form, leadId: "lead-renamed", answers: { name: "Dana", work_email: "dana@work.test" }, fields: [{ name: "name", type: "text" }, { name: "work_email", type: "email" }] },
      { binding: cf.binding, slot: fakeSlots() },
    );
    assert.equal(r.status, "sent");
    assert.equal((cf.sent[0] as { to: string }).to, "dana@work.test");
  });

  await check("auto-reply: a daily allowance that cannot be counted sends nothing (fail closed), and says so", async () => {
    const cf = fakeBinding();
    const uncounted = async () => ({ allowed: false, failedClosed: true, release: async () => {} });
    const r = await quiet(() => autoReply.maybeSendFormAutoReply({ db, form, leadId: "lead-uncounted", answers: { email: "uncounted@acme.test" } }, { binding: cf.binding, slot: uncounted }));
    assert.deepEqual(r, { status: "failed", reason: "throttle_unavailable" });
    assert.equal(cf.sent.length, 0);
    // The real limiter, with no pair_attempts table to count in: fail closed when asked, open otherwise.
    const { claimCappedSlot } = await import("../lib/pair-rate-limit");
    const closed = await quiet(() => claimCappedSlot("auto-reply:probe", null, 60, 1, { failClosed: true }));
    assert.equal(closed.allowed, false);
    assert.equal(closed.failedClosed, true);
    const open = await quiet(() => claimCappedSlot("auto-reply:probe", null, 60, 1));
    assert.equal(open.allowed, true, "every other caller keeps the limiter's fail-open behaviour");
  });

  await check("auto-reply: a line break in the form's name never reaches a header", () => {
    const m = autoReply.composeFormAutoReply({ formName: "Quote\r\nBcc: victim@example.test", nextSteps: "x" });
    assert.doesNotMatch(m.subject, /[\r\n]/);
  });

  await check("the submit route asks for it on the last step of OASIS's own forms only", () => {
    const route = readFileSync(join(ROOT, "app", "api", "forms", "submit", "route.ts"), "utf8");
    assert.match(route, /if \(isLastStep && isOasisInternalTenant\(form\.tenant_id\) && !hasOwnTransactionalEmail\(form\)\) \{[\s\S]{0,200}after\(\(\) =>\s*maybeSendFormAutoReply\(/);
  });

  // ── The password-reset failure alert ────────────────────────────────────
  await check("reset failure: CC is alerted with the code only, at most once an hour", async () => {
    const pushed: Array<{ tenant: string; text: string }> = [];
    const push = async (tenant: string, text: string) => {
      pushed.push({ tenant, text });
      return { delivered: true, outcome: "Sent to Telegram" };
    };
    const slot = fakeSlots();
    assert.equal(await auth.alertPasswordResetFailure("send_failed", { push, slot }), "sent");
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].tenant, OASIS, "OASIS's own workspace: its operator lane");
    assert.match(pushed[0].text, /could not be sent \(send_failed\)/);
    assert.doesNotMatch(pushed[0].text, /@/, "no address in the alert");
    assert.equal(await auth.alertPasswordResetFailure("not_configured", { push, slot }), "held");
    assert.equal(pushed.length, 1);
    // An alert that reached nobody gives its hour back, so the next failure tries again.
    const lonely = fakeSlots();
    assert.equal(await quiet(() => auth.alertPasswordResetFailure("send_failed", { push: async () => ({ delivered: false, outcome: "Not sent" }), slot: lonely })), "not_sent");
    assert.equal(await auth.alertPasswordResetFailure("send_failed", { push, slot: lonely }), "sent");
  });

  await check("reset failure: the route alerts after its answer, with the code alone, and still answers the same", () => {
    const route = readFileSync(join(ROOT, "app", "api", "auth", "turso-reset-request", "route.ts"), "utf8");
    const failed = route.slice(route.indexOf("if (!delivery.ok)"));
    assert.match(failed, /SET used_at = \?[\s\S]*?after\(\(\) =>\s*alertPasswordResetFailure\(code\)[\s\S]*?return unavailableForAuthenticatedSelf\(isAuthenticatedSelf\);/);
    assert.match(route, /const code = delivery\.code;/);
    assert.match(route, /: NextResponse\.json\(\{ ok: true \}\);/, "the uniform answer is unchanged");
  });

  finish("transactional-mail-cloudflare");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
