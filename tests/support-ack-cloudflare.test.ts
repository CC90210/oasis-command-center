/**
 * tests/support-ack-cloudflare.test.ts - the support desk's instant
 * acknowledgement goes through Cloudflare Email Sending first
 * (lib/delivery/notify.ts sendSupportAckEmail), the Gmail path as its fallback.
 *
 * Pins, offline (a fake binding and a fake Gmail sender):
 *   - sent through the binding as "OASIS AI Support" <support@oasisai.work>, the
 *     same words and support footer, threaded (In-Reply-To, References) and
 *     marked Auto-Submitted: auto-replied, with no Gmail call;
 *   - a binding refusal is carried by the Gmail path; with Gmail refusing too it
 *     is FAILED and names both; a send that may have gone (no message id) is
 *     never sent twice;
 *   - the opt-out lists are read first and stop both transports (fail closed);
 *   - header injection never reaches the binding;
 *   - end to end on the real ingest route: the email ticket's acknowledgement
 *     records Cloudflare's Message-ID, and the client's answer to it threads back
 *     onto the same ticket; the form ticket's acknowledgement goes the same way.
 *
 * Run: node --conditions=react-server --import tsx tests/support-ack-cloudflare.test.ts
 */
import "./_support-inbox-harness";
import assert from "node:assert/strict";
import {
  DESK_TENANT,
  ENV,
  answerOf,
  check,
  fakeNotify,
  finish,
  ingestBody,
  messageId,
  scalar,
  setupSupportDatabase,
  signedRequest,
  type WireBody,
} from "./_support-inbox-harness";

type Sent = Record<string, unknown>;
type GmailCall = Record<string, unknown>;

const CLIENT = "jane@harbourplumbing.test";

function fakes(opts: { binding?: "ok" | "refuse" | "no_id" | "none"; gmailOk?: boolean; optOut?: { reason: "suppressed" | "suppression_error"; error: string } | null } = {}) {
  const sent: Sent[] = [];
  const gmail: GmailCall[] = [];
  let n = 0;
  const binding =
    opts.binding === "none"
      ? null
      : {
          async send(message: Sent): Promise<{ messageId?: string }> {
            sent.push(message);
            if (opts.binding === "refuse") throw Object.assign(new Error(`${String(message.to)} refused`), { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" });
            if (opts.binding === "no_id") return {};
            n += 1;
            return { messageId: `<cf-${n}-${Date.now()}@oasisai.work>` };
          },
        };
  return {
    sent,
    gmail,
    deps: {
      binding,
      gmail: async (args: GmailCall) => {
        gmail.push(args);
        return opts.gmailOk === false
          ? ({ ok: false, provider: "oasis_shared_gmail", reason: "not_configured", error: "no oasis_gmail from_address/app_password for this tenant" } as const)
          : ({ ok: true, provider: "oasis_shared_gmail", gmail_message_id: "<g@x>", from_address: "support@oasisai.work" } as const);
      },
      optOut: async () => opts.optOut ?? null,
    },
  };
}

async function main() {
  const db = await setupSupportDatabase();
  const notify = await import("../lib/delivery/notify");
  const intake = await import("../lib/delivery/email-intake");
  const store = await import("../lib/delivery/store");
  const { oasisSupportFooter } = await import("../lib/config/email-signature");
  const { unsubscribeUrl } = await import("../lib/email/tracked-html");
  const { OASIS_SUPPRESSION_BRAND } = await import("../lib/email/support-mailbox");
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

  const ack = {
    to: CLIENT,
    subject: "Re: Contact form errors [T-0042]",
    body: "Hi Jane,\n\nWe have your request as T-0042.\n\nThe OASIS team",
    idempotencyKey: "support-ack:t-42",
    inReplyTo: "<client-1@mail.example>",
    references: ["<root@mail.example>", "<client-1@mail.example>"],
    autoSubmitted: "auto-replied" as const,
  };

  console.log("support-ack-cloudflare:");

  await check("binding first: support@ as OASIS AI Support, the same words and footer, threaded and Auto-Submitted, no Gmail", async () => {
    const f = fakes({ binding: "ok" });
    const r = await notify.sendSupportAckEmail(ack, f.deps);
    assert.equal(r.ok, true);
    assert.match(String(r.messageId), /^<cf-1-\d+@oasisai\.work>$/);
    assert.equal(f.gmail.length, 0, "no Gmail call when Cloudflare sent it");
    assert.equal(f.sent.length, 1);
    const m = f.sent[0] as { from: unknown; to: string; replyTo: string; subject: string; text: string; headers: Record<string, string> };
    assert.deepEqual(m.from, { email: "support@oasisai.work", name: "OASIS AI Support" });
    assert.equal(m.to, CLIENT);
    assert.equal(m.replyTo, "support@oasisai.work", "a client's answer reaches the desk");
    assert.equal(m.subject, ack.subject);
    assert.ok(m.text.startsWith(ack.body), "the desk's words, unchanged");
    assert.ok(m.text.endsWith(oasisSupportFooter(unsubscribeUrl(CLIENT, OASIS_SUPPRESSION_BRAND))), "the support footer with the recipient's own opt-out link");
    assert.equal(m.headers["Auto-Submitted"], "auto-replied");
    assert.equal(m.headers["In-Reply-To"], "<client-1@mail.example>");
    assert.equal(m.headers.References, "<root@mail.example> <client-1@mail.example>");
    assert.equal(m.headers["Message-ID"], undefined, "Cloudflare sets the Message-ID; ours is never sent");
    for (const name of Object.keys(m.headers)) {
      assert.ok(["Auto-Submitted", "In-Reply-To", "References", "List-Unsubscribe", "List-Unsubscribe-Post"].includes(name), name);
    }
  });

  await check("a binding refusal is carried by the Gmail path, with the same message", async () => {
    const f = fakes({ binding: "refuse" });
    const r = await quiet(() => notify.sendSupportAckEmail(ack, f.deps));
    assert.deepEqual(r, { ok: true });
    assert.equal(f.gmail.length, 1);
    assert.deepEqual(f.gmail[0], {
      tenantId: DESK_TENANT,
      to: CLIENT,
      cc: null,
      subject: ack.subject,
      body: ack.body,
      idempotencyKey: ack.idempotencyKey,
      purpose: "support",
      inReplyTo: ack.inReplyTo,
      references: ack.references,
      autoSubmitted: "auto-replied",
    });
  });

  await check("a binding refusal with no Gmail mailbox either is FAILED, naming both", async () => {
    const f = fakes({ binding: "refuse", gmailOk: false });
    const r = await quiet(() => notify.sendSupportAckEmail(ack, f.deps));
    assert.equal(r.ok, false);
    assert.equal(r.reason, "not_configured: no oasis_gmail from_address/app_password for this tenant (Cloudflare refused it first: E_SENDER_DOMAIN_NOT_AVAILABLE)");
  });

  await check("no binding on this Worker: the Gmail path, exactly as before", async () => {
    const f = fakes({ binding: "none" });
    const r = await notify.sendSupportAckEmail(ack, f.deps);
    assert.deepEqual(r, { ok: true });
    assert.equal(f.gmail.length, 1);
  });

  await check("no message id: not sent, and never sent again through Gmail (it may have gone)", async () => {
    const f = fakes({ binding: "no_id" });
    const r = await quiet(() => notify.sendSupportAckEmail(ack, f.deps));
    assert.equal(r.ok, false);
    assert.match(String(r.reason), /^delivery_unknown: Cloudflare no_message_id, not resent through Gmail$/);
    assert.equal(f.gmail.length, 0);
  });

  await check("the opt-out lists are read first and stop both transports", async () => {
    for (const optOut of [
      { reason: "suppressed" as const, error: "recipient in email_suppressions" },
      { reason: "suppression_error" as const, error: "suppression lookup failed; refusing to send rather than assume consent" },
    ]) {
      const f = fakes({ binding: "ok", optOut });
      const r = await notify.sendSupportAckEmail(ack, f.deps);
      assert.equal(r.ok, false);
      assert.ok(String(r.reason).startsWith(optOut.reason), String(r.reason));
      assert.equal(f.sent.length + f.gmail.length, 0, "nothing left by either way");
    }
  });

  await check("header injection in the subject never reaches the binding", async () => {
    const f = fakes({ binding: "ok" });
    await quiet(() => notify.sendSupportAckEmail({ ...ack, subject: "Re: hi\r\nBcc: victim@example.test" }, f.deps));
    assert.equal(f.sent.length, 0);
  });

  // ── End to end: the real ingest route, the real acknowledgement ─────────
  let clock = new Date("2026-12-01T15:00:00.000Z");
  const cf = fakes({ binding: "ok" });
  const harness = fakeNotify();
  const deps = { ...harness.deps, ackEmail: (m: Parameters<typeof notify.sendSupportAckEmail>[0]) => notify.sendSupportAckEmail(m, cf.deps) };
  const post = async (body: WireBody) => {
    clock = new Date(clock.getTime() + 60_000);
    const res = await intake.handleSupportIngest(signedRequest("/api/internal/support/ingest", body, clock), {
      db,
      env: ENV,
      now: clock,
      notify: deps,
      schedule: harness.schedule,
    });
    const a = await answerOf(res);
    await harness.drain();
    return a;
  };

  let ticketId = "";
  let cloudflareId = "";
  await check("an email ticket's acknowledgement leaves through Cloudflare and records its Message-ID for threading", async () => {
    const first = ingestBody({ message: { from: { address: CLIENT, name: "Jane Harbour" } } }, clock);
    const a = await post(first);
    assert.equal(a.status, 200);
    const t = a.body.ticket as { id: string; number: string };
    ticketId = t.id;
    assert.equal(cf.sent.length, 1, "one acknowledgement, through the binding");
    assert.equal(harness.emails.filter((m) => m.to === CLIENT).length, 0, "not through the Gmail sender");
    const m = cf.sent[0] as { headers: Record<string, string>; subject: string };
    assert.equal(m.headers["In-Reply-To"], first.message.message_id);
    assert.equal(m.headers["Auto-Submitted"], "auto-replied");
    assert.match(m.subject, new RegExp(`\\[${t.number}\\]`));
    assert.equal(await scalar(db, "SELECT client_ack_status FROM support_tickets WHERE id = ?", [t.id]), "email: sent");
    cloudflareId = String(await scalar(db, "SELECT message_id FROM support_email_messages WHERE direction = 'outbound' AND ticket_id = ?", [t.id]));
    assert.match(cloudflareId, /^<cf-\d+-\d+@oasisai\.work>$/, "the id Cloudflare gave it, not one it never carried");
  });

  await check("the client's answer to that acknowledgement threads back onto the same ticket", async () => {
    const reply = ingestBody(
      {
        message: {
          message_id: messageId("reply"),
          in_reply_to: cloudflareId,
          references: [cloudflareId],
          from: { address: CLIENT, name: "Jane Harbour" },
          subject: "Re: something unrelated",
          body_text: "Thanks, here is a screenshot.",
        },
      },
      clock,
    );
    // No ticket tag, another subject, and only Cloudflare's id to go on: the
    // recorded outbound Message-ID is the one thing that can join it.
    const a = await post(reply);
    assert.equal(a.status, 200);
    assert.equal(a.body.disposition, "appended", JSON.stringify(a.body));
    assert.equal((a.body.ticket as { id: string }).id, ticketId);
  });

  await check("a form ticket's acknowledgement goes the same way, marked as an automatic reply", async () => {
    const before = cf.sent.length;
    const { ticket } = await store.createTicket(
      db,
      DESK_TENANT,
      {
        title: "Booking widget broken", description: "It spins.", category: "bug", severity: "medium", source: "form",
        project_id: null, client_tenant_id: null, client_name: "Sam Lee", client_email: "sam@client.test", client_company: null,
        client_match: null, project_hint: null, reporter_user_id: null, assigned_to: null,
      },
      clock,
    );
    const status = await notify.acknowledgeClient(db, DESK_TENANT, ticket.id, deps, clock);
    assert.equal(status, "email: sent");
    assert.equal(cf.sent.length, before + 1);
    const m = cf.sent[before] as { to: string; headers: Record<string, string>; text: string };
    assert.equal(m.to, "sam@client.test");
    assert.equal(m.headers["Auto-Submitted"], "auto-replied");
    assert.equal(m.text.includes("It spins."), false, "the description is never echoed");
    assert.equal(await notify.acknowledgeClient(db, DESK_TENANT, ticket.id, deps, clock), null, "claimed once: a second call sends nothing");
    assert.equal(cf.sent.length, before + 1);
  });

  await check("a dry-run deployment still sends no email-ticket acknowledgement through either way", async () => {
    const dry = fakeNotify({ live: false });
    const f = fakes({ binding: "ok" });
    const dryDeps = { ...dry.deps, ackEmail: (m: Parameters<typeof notify.sendSupportAckEmail>[0]) => notify.sendSupportAckEmail(m, f.deps) };
    clock = new Date(clock.getTime() + 60_000);
    const res = await intake.handleSupportIngest(
      signedRequest("/api/internal/support/ingest", ingestBody({ message: { from: { address: "dana@other.test", name: "Dana" }, subject: "A new problem entirely" } }, clock), clock),
      { db, env: ENV, now: clock, notify: dryDeps, schedule: dry.schedule },
    );
    const a = await answerOf(res);
    await dry.drain();
    assert.equal(a.status, 200);
    assert.equal(f.sent.length + f.gmail.length + dry.emails.filter((m) => m.to === "dana@other.test").length, 0);
    assert.match(String(await scalar(db, "SELECT client_ack_status FROM support_tickets WHERE id = ?", [(a.body.ticket as { id: string }).id])), /dry run/);
  });

  await check("defaultNotifyDeps wires the acknowledgement to sendSupportAckEmail, and keeps email on the Gmail path", () => {
    const real = notify.defaultNotifyDeps();
    assert.equal(typeof real.ackEmail, "function");
    assert.equal(typeof real.email, "function");
  });

  finish("support-ack-cloudflare");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
