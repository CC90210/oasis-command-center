/**
 * tests/ai-audit-confirmation-cloudflare.test.ts - the AI-audit confirmation
 * leaves at submit (lib/forms/transactional-outbox.ts sendQueuedConfirmationNow)
 * through Cloudflare Email Sending as conaugh@oasisai.work, and the cron drain
 * stays its retry. On a local libSQL file through the real data layer and the
 * drain's real store.
 *
 * Pins: the message is the one the drain would send; the row is claimed by
 * compare-and-set, marked sent with Cloudflare's message id, and its canonical
 * email_sent receipt written (the receipt findCanonicalReceipt reads); a refusal
 * hands the row to the drain, which sends it through Gmail and now writes the
 * same receipt (rows the cloud drain sent had none: the 2026-11-10 gap); a send
 * that may have gone is delivery_unknown and never sent twice; a repeat
 * submission, a racing second attempt, an opt-out, the kill switch and a
 * Worker with no binding all send nothing more.
 *
 * Run: node --conditions=react-server --import tsx tests/ai-audit-confirmation-cloudflare.test.ts
 */
import "./_delivery-harness";
import assert from "node:assert/strict";
import { OASIS, check, finish, setupDatabase } from "./_delivery-harness";

type Sent = Record<string, unknown>;

function fakeBinding(mode: "ok" | "refuse" | "no_id" = "ok") {
  const sent: Sent[] = [];
  return {
    sent,
    binding: {
      async send(message: Sent): Promise<{ messageId?: string }> {
        sent.push(message);
        if (mode === "refuse") throw Object.assign(new Error("daily limit"), { code: "E_DAILY_LIMIT_EXCEEDED" });
        if (mode === "no_id") return {};
        return { messageId: `<confirm-${sent.length}@oasisai.work>` };
      },
    },
  };
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const e = console.error;
  const w = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = e;
    console.warn = w;
  }
};

async function main() {
  // Email is live on this deployment (the dashboard's send mode); one check below turns it off.
  for (const k of ["BRAVO_FORCE_DRY_RUN", "DASHBOARD_LIVE_SEND"]) delete process.env[k];
  process.env.LIVE_SEND_EMAIL = "1";
  const raw = await setupDatabase();
  await raw.executeMultiple(`
    CREATE UNIQUE INDEX ux_lead_interactions_provider_msg ON lead_interactions (provider, provider_message_id);
    CREATE TABLE IF NOT EXISTS agent_events (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      event_type TEXT, publisher_agent TEXT, severity TEXT, target_agent TEXT,
      payload TEXT, correlation_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const { getServiceSupabase } = await import("../lib/supabase-server");
  const db = getServiceSupabase();
  const outbox = await import("../lib/forms/transactional-outbox");
  const sender = await import("../lib/leads/dashboard-email-sender");
  const { SupabaseDashboardEmailSenderStore } = await import("../lib/leads/dashboard-email-sender-store");
  const { composeOasisMessage } = await import("../lib/integrations/oasis-shared-gmail-send");
  const { resolveSignerForOperator } = await import("../lib/config/agents");
  const store = new SupabaseDashboardEmailSenderStore(db);
  const clear = async () => null;

  let n = 0;
  const submit = async (immediate: Parameters<typeof outbox.queueAiAuditConfirmation>[0]["immediate"], over: { email?: string; subject?: string; lead?: string } = {}) => {
    n += 1;
    const leadId = over.lead ?? `audit-confirm-${n}`;
    const result = await outbox.queueAiAuditConfirmation({
      db,
      tenantId: OASIS,
      leadId,
      formId: "form-ai-audit",
      email: over.email ?? `owner${n}@acme.test`,
      phone: "",
      emailSubject: over.subject ?? "Your OASIS AI audit is in",
      emailBody: "Hi Dana,\n\nWe have your answers. A founder reads every audit and will email you within two business days.",
      smsBody: "unused",
      immediate,
    });
    return { leadId, result };
  };
  const queueRow = async (id: string) => {
    const r = (await raw.execute({ sql: "SELECT * FROM lead_interactions WHERE id = ?", args: [id] })).rows[0] as unknown as Record<string, unknown>;
    return { row: r, meta: JSON.parse(String(r.metadata)) as Record<string, unknown> };
  };
  const receipts = async (id: string) =>
    (await raw.execute({ sql: "SELECT * FROM lead_interactions WHERE type = 'email_sent' AND json_extract(metadata, '$.outbox_interaction_id') = ?", args: [id] })).rows;

  console.log("ai-audit-confirmation-cloudflare:");

  let sentId = "";
  await check("sent at submit through Cloudflare as conaugh@, with the drain's own message, and the row marked sent", async () => {
    const cf = fakeBinding();
    const now = new Date("2026-12-02T15:00:00.000Z");
    const { result } = await submit({ binding: cf.binding, now, optOut: clear, claimToken: () => "claim-1" });
    assert.equal(result.email.queued, true);
    assert.deepEqual(result.email.immediate, { status: "sent", messageId: "<confirm-1@oasisai.work>" });
    sentId = result.email.interactionId!;
    assert.equal(cf.sent.length, 1);
    const m = cf.sent[0] as { from: unknown; to: string; subject: string; text: string; headers: Record<string, string>; replyTo?: string };
    assert.deepEqual(m.from, { email: "conaugh@oasisai.work", name: "Conaugh McKenna" });
    assert.equal(m.to, `owner1@acme.test`);
    // Exactly what the drain's Gmail send composes for this row from conaugh@.
    const { row } = await queueRow(sentId);
    const content = sender.dashboardEmailContent(row as never);
    const drainWouldSend = composeOasisMessage({
      to: content.to,
      subject: content.subject,
      body: content.body,
      signer: resolveSignerForOperator("", { brand: "oasis" }),
      fromAddress: "conaugh@oasisai.work",
      idempotencyKey: sender.dashboardEmailIdempotencyKey(row as never),
    });
    assert.equal(m.subject, drainWouldSend.subject);
    assert.equal(m.text, drainWouldSend.text);
    assert.deepEqual(m.headers, { "List-Unsubscribe": "<mailto:conaugh@oasisai.work?subject=UNSUBSCRIBE>" });
    assert.equal(m.replyTo, undefined);
    const { meta, row: after } = await queueRow(sentId);
    assert.equal(meta.status, "sent");
    assert.equal(meta.sent_via, "cloudflare_email");
    assert.equal(meta.message_id, "<confirm-1@oasisai.work>");
    assert.equal(meta.attempts, 1);
    assert.equal(meta.claim_token, undefined, "the claim is gone");
    assert.equal(meta.lease_expires_at, undefined);
    assert.equal(after.sent_at, now.toISOString());
  });

  await check("its canonical email_sent receipt is written, the one the drain and the health check read", async () => {
    const rs = await receipts(sentId);
    assert.equal(rs.length, 1);
    const r = rs[0] as unknown as Record<string, unknown>;
    assert.equal(r.agent_source, "ai_audit_transactional");
    assert.equal(r.channel, "email");
    assert.equal(r.provider, sender.TRANSACTIONAL_RECEIPT_PROVIDER);
    const meta = JSON.parse(String(r.metadata));
    assert.equal(meta.sent_via, "cloudflare_email");
    assert.equal(meta.message_id, "<confirm-1@oasisai.work>");
    assert.equal(meta.outbox_kind, "ai_audit_confirmation");
    const { row } = await queueRow(sentId);
    const found = await store.findCanonicalReceipt(row as never);
    assert.equal(found?.id, r.id);
  });

  await check("a repeat submission sends nothing more", async () => {
    const cf = fakeBinding();
    const { result } = await submit({ binding: cf.binding, optOut: clear }, { lead: "audit-confirm-1", email: "owner1@acme.test" });
    assert.equal(result.email.queued, false);
    assert.equal(result.email.reason, "already_sent");
    assert.equal(cf.sent.length, 0);
  });

  await check("a Cloudflare refusal hands the row to the drain, which sends it through Gmail and writes the same receipt", async () => {
    const now = new Date("2026-12-02T16:00:00.000Z");
    const { result } = await quiet(() => submit({ binding: fakeBinding("refuse").binding, now, optOut: clear }));
    assert.deepEqual(result.email.immediate, { status: "left_for_drain", reason: "E_DAILY_LIMIT_EXCEEDED" });
    const id = result.email.interactionId!;
    const { meta } = await queueRow(id);
    assert.equal(meta.status, "retry");
    assert.equal(meta.next_attempt_at, now.toISOString(), "due on the drain's next pass");
    assert.equal(meta.send_error, "cloudflare E_DAILY_LIMIT_EXCEEDED");
    assert.equal(meta.claim_token, undefined);
    const gmail: Array<Record<string, unknown>> = [];
    const summary = await sender.runDashboardEmailSender({
      store,
      now: new Date(now.getTime() + 60_000),
      send: async ({ row, idempotencyKey }) => {
        gmail.push({ to: row.to_email, idempotencyKey });
        return { ok: true, provider: "oasis_shared_gmail", gmail_message_id: "<gmail-retry@oasisai.work>", from_address: "conaugh@oasisai.work" };
      },
    });
    assert.equal(summary.sent, 1, JSON.stringify(summary));
    assert.equal(gmail.length, 1);
    assert.equal((await queueRow(id)).meta.status, "sent");
    const rs = await receipts(id);
    assert.equal(rs.length, 1, "the drain's own send now leaves the canonical receipt too");
    assert.equal(JSON.parse(String((rs[0] as unknown as Record<string, unknown>).metadata)).sent_via, "oasis_shared_gmail");
  });

  await check("no binding on this Worker leaves the row queued for the drain, untouched", async () => {
    const { result } = await submit({ binding: null, optOut: clear });
    assert.deepEqual(result.email.immediate, { status: "left_for_drain", reason: "not_bound" });
    assert.equal((await queueRow(result.email.interactionId!)).meta.status, "queued");
  });

  await check("no message id: delivery_unknown, no receipt, and the drain never sends it again", async () => {
    const { result } = await quiet(() => submit({ binding: fakeBinding("no_id").binding, optOut: clear }));
    assert.deepEqual(result.email.immediate, { status: "delivery_unknown", reason: "no_message_id" });
    const id = result.email.interactionId!;
    const { meta } = await queueRow(id);
    assert.equal(meta.status, "delivery_unknown");
    assert.equal(meta.needs_operator_review, true);
    assert.equal((await receipts(id)).length, 0);
    const sends: string[] = [];
    await sender.runDashboardEmailSender({
      store,
      now: new Date(Date.now() + 3_600_000),
      send: async ({ row }) => {
        sends.push(row.id);
        return { ok: true, provider: "oasis_shared_gmail", gmail_message_id: "x", from_address: "conaugh@oasisai.work" };
      },
    });
    assert.equal(sends.includes(id), false);
  });

  await check("an opted-out address: the row is suppressed and nothing leaves", async () => {
    const cf = fakeBinding();
    const { result } = await submit({ binding: cf.binding, optOut: async () => ({ reason: "suppressed" as const, error: "recipient in email_suppressions" }) });
    assert.deepEqual(result.email.immediate, { status: "suppressed" });
    assert.equal(cf.sent.length, 0);
    assert.equal((await queueRow(result.email.interactionId!)).meta.status, "suppressed");
  });

  await check("an opt-out lookup that fails hands the row to the drain, which reads it again", async () => {
    const cf = fakeBinding();
    const { result } = await submit({ binding: cf.binding, optOut: async () => ({ reason: "suppression_error" as const, error: "lookup failed" }) });
    assert.equal(result.email.immediate?.status, "left_for_drain");
    assert.equal(cf.sent.length, 0);
    assert.equal((await queueRow(result.email.interactionId!)).meta.status, "retry");
  });

  await check("a line break in the subject never reaches the binding; the drain has the row", async () => {
    const cf = fakeBinding();
    const { result } = await quiet(() => submit({ binding: cf.binding, optOut: clear }, { subject: "Your audit\r\nBcc: victim@example.test" }));
    assert.equal(cf.sent.length, 0);
    assert.deepEqual(result.email.immediate, { status: "left_for_drain", reason: "header_break" });
  });

  await check("two attempts at the same row at once: one claim, one email", async () => {
    const { result } = await submit({ binding: null, optOut: clear });
    const id = result.email.interactionId!;
    const cf = fakeBinding();
    const both = await Promise.all([
      outbox.sendQueuedConfirmationNow(db, { tenantId: OASIS, interactionId: id }, { binding: cf.binding, optOut: clear }),
      outbox.sendQueuedConfirmationNow(db, { tenantId: OASIS, interactionId: id }, { binding: cf.binding, optOut: clear }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), ["raced", "sent"]);
    assert.equal(cf.sent.length, 1);
  });

  await check("the kill switch leaves the row queued and sends nothing", async () => {
    process.env.BRAVO_FORCE_DRY_RUN = "1";
    try {
      const cf = fakeBinding();
      const { result } = await submit({ binding: cf.binding, optOut: clear });
      assert.deepEqual(result.email.immediate, { status: "left_for_drain", reason: "dry_run" });
      assert.equal(cf.sent.length, 0);
    } finally {
      delete process.env.BRAVO_FORCE_DRY_RUN;
    }
  });

  await check("the dashboard's send mode still decides, as it does for the drain: email in dry run sends nothing at submit", async () => {
    delete process.env.LIVE_SEND_EMAIL;
    try {
      const cf = fakeBinding();
      const { result } = await submit({ binding: cf.binding, optOut: clear });
      assert.deepEqual(result.email.immediate, { status: "left_for_drain", reason: "dry_run" });
      assert.equal(cf.sent.length, 0);
      assert.equal((await queueRow(result.email.interactionId!)).meta.status, "queued", "the row waits, exactly as the drain left it");
    } finally {
      process.env.LIVE_SEND_EMAIL = "1";
    }
  });

  await check("a receipt that cannot be written is said on the sent row", async () => {
    const { result } = await submit({ binding: null, optOut: clear });
    const id = result.email.interactionId!;
    await raw.execute("DROP INDEX ux_lead_interactions_provider_msg");
    try {
      const r = await quiet(() => outbox.sendQueuedConfirmationNow(db, { tenantId: OASIS, interactionId: id }, { binding: fakeBinding().binding, optOut: clear }));
      assert.equal(r.status, "sent");
      const { meta } = await queueRow(id);
      assert.equal(meta.status, "sent");
      assert.match(String(meta.receipt_error), /\S/, "the missing receipt is visible on the row");
      assert.equal((await receipts(id)).length, 0);
    } finally {
      await raw.execute("CREATE UNIQUE INDEX ux_lead_interactions_provider_msg ON lead_interactions (provider, provider_message_id)");
    }
  });

  await check("a drawer row's send writes no transactional receipt", async () => {
    const row = {
      id: "drawer-row-1", tenant_id: OASIS, lead_id: "lead-d", type: "email_queued", channel: "email", direction: "outbound",
      agent_source: "dashboard_drawer", provider: null, provider_message_id: null, subject: "s", content: "b", content_preview: "b",
      to_email: "p@x.test", metadata: { status: "sending" }, created_at: "2026-12-01T00:00:00.000Z", sent_at: null,
    };
    await store.recordReceipt(row, { at: "2026-12-01T00:00:00.000Z", via: "oasis_shared_gmail", messageId: null, fromAddress: null });
    assert.equal((await receipts("drawer-row-1")).length, 0);
  });

  finish("ai-audit-confirmation-cloudflare");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
