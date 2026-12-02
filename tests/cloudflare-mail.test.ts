/**
 * tests/cloudflare-mail.test.ts - the one send through Cloudflare Email Sending
 * (lib/email/cloudflare-mail.ts) that invites, resets, support acknowledgements,
 * the website check, the AI-audit confirmation and the funnel welcome share.
 *
 * Offline: the binding is a fake that records what it was handed. Pins:
 *   - success only with a message id; a coded refusal; no message id; a throw
 *     with no code, and which of those may go to a second transport;
 *   - the From allow-list, and that it is wrangler.jsonc's allowed_sender_addresses;
 *   - header injection refused before the binding is called;
 *   - headers Email Sending refuses (Message-ID, Date, Reply-To...) dropped, the
 *     message still sent; threading headers kept and References kept in 2,048 bytes.
 *
 * Run: node --conditions=react-server --import tsx tests/cloudflare-mail.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Sent = Record<string, unknown>;

let failures = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${(e as Error).message.split("\n").slice(0, 4).join("\n        ")}`);
  }
}

function recording(result: () => Promise<{ messageId?: string } | undefined>) {
  const sent: Sent[] = [];
  return {
    sent,
    binding: {
      async send(message: Sent) {
        sent.push(message);
        return result();
      },
    },
  };
}

async function main() {
  const mail = await import("../lib/email/cloudflare-mail");
  const { sendWithCloudflare, provesNotSent, cloudflareHeaders, CLOUDFLARE_SENDER_ADDRESSES } = mail;
  const base = {
    from: { email: "support@oasisai.work", name: "OASIS AI Support" },
    to: " Client@Example.COM ",
    subject: "Your website check for acme.test",
    text: "Plain words.",
  };
  const quiet = <T>(fn: () => Promise<T>) => async () => {
    const err = console.error;
    const warn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    try {
      return await fn();
    } finally {
      console.error = err;
      console.warn = warn;
    }
  };

  console.log("cloudflare-mail:");

  await check("success: the message id comes back, and the binding gets exactly the envelope", async () => {
    const r = recording(async () => ({ messageId: "<abc@oasisai.work>" }));
    const out = await sendWithCloudflare(
      { ...base, replyTo: "conaugh@oasisai.work", html: "<p>Plain words.</p>", headers: { "Auto-Submitted": "auto-replied" } },
      { binding: r.binding },
    );
    assert.deepEqual(out, { ok: true, messageId: "<abc@oasisai.work>" });
    assert.deepEqual(r.sent, [
      {
        from: { email: "support@oasisai.work", name: "OASIS AI Support" },
        to: "client@example.com",
        replyTo: "conaugh@oasisai.work",
        subject: "Your website check for acme.test",
        text: "Plain words.",
        html: "<p>Plain words.</p>",
        headers: { "Auto-Submitted": "auto-replied" },
      },
    ]);
  });

  await check("no html, no headers, no reply-to: those keys are absent, not undefined", async () => {
    const r = recording(async () => ({ messageId: "id-1" }));
    await sendWithCloudflare(base, { binding: r.binding });
    assert.deepEqual(Object.keys(r.sent[0]).sort(), ["from", "subject", "text", "to"]);
  });

  await check("a coded refusal is that code, and it proves the message never left", quiet(async () => {
    const refusing = {
      async send(): Promise<{ messageId?: string }> {
        throw Object.assign(new Error("recipient client@example.com is suppressed"), { code: "E_RECIPIENT_SUPPRESSED" });
      },
    };
    const out = await sendWithCloudflare(base, { binding: refusing });
    assert.deepEqual(out, { ok: false, code: "E_RECIPIENT_SUPPRESSED" });
    assert.equal(provesNotSent("E_RECIPIENT_SUPPRESSED"), true);
    assert.equal(provesNotSent("E_DAILY_LIMIT_EXCEEDED"), true);
    assert.equal(provesNotSent("E_INTERNAL_SERVER_ERROR"), false, "a failure inside Cloudflare does not prove the message was refused");
  }));

  await check("a receipt with no message id is not sent, and may have gone: never resent", quiet(async () => {
    const out = await sendWithCloudflare(base, { binding: { async send() { return {}; } } });
    assert.deepEqual(out, { ok: false, code: "no_message_id" });
    assert.equal(provesNotSent("no_message_id"), false);
    const blank = await sendWithCloudflare(base, { binding: { async send() { return { messageId: "   " }; } } });
    assert.deepEqual(blank, { ok: false, code: "no_message_id" });
    const nothing = await sendWithCloudflare(base, { binding: { async send() { return undefined; } } });
    assert.deepEqual(nothing, { ok: false, code: "no_message_id" });
  }));

  await check("a throw with no Cloudflare code is send_error: it may have gone", quiet(async () => {
    const plain = await sendWithCloudflare(base, { binding: { async send(): Promise<{ messageId?: string }> { throw new Error("socket closed"); } } });
    assert.deepEqual(plain, { ok: false, code: "send_error" });
    const odd = await sendWithCloudflare(base, {
      binding: { async send(): Promise<{ messageId?: string }> { throw Object.assign(new Error("x"), { code: "ECONNRESET" }); } },
    });
    assert.deepEqual(odd, { ok: false, code: "send_error" });
    assert.equal(provesNotSent("send_error"), false);
  }));

  await check("only the error code is logged, never the message (it can name the recipient)", async () => {
    const lines: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      await sendWithCloudflare(base, {
        label: "unit",
        binding: { async send(): Promise<{ messageId?: string }> { throw Object.assign(new Error("client@example.com bounced"), { code: "E_DELIVERY_FAILED" }); } },
      });
    } finally {
      console.error = err;
    }
    assert.deepEqual(lines, ["[unit] cloudflare send_failed: E_DELIVERY_FAILED"]);
  });

  await check("the From must be on the allow-list; nothing else is called", quiet(async () => {
    for (const email of ["noreply@oasisai.work", "support@oasisai.work.attacker.test", "adon@oasisai.work", "support@oasisai.work\r\nBcc: x@y.test"]) {
      const r = recording(async () => ({ messageId: "nope" }));
      const out = await sendWithCloudflare({ ...base, from: { email, name: "OASIS AI" } }, { binding: r.binding });
      assert.deepEqual(out, { ok: false, code: "sender_not_allowed" }, email);
      assert.equal(r.sent.length, 0, email);
    }
    const r = recording(async () => ({ messageId: "ok" }));
    const upper = await sendWithCloudflare({ ...base, from: { email: "Conaugh@OasisAI.work", name: "Conaugh McKenna" } }, { binding: r.binding });
    assert.equal(upper.ok, true, "the allow-list compares addresses, not their case");
    assert.deepEqual(r.sent[0].from, { email: "conaugh@oasisai.work", name: "Conaugh McKenna" });
  }));

  await check("the allow-list is wrangler.jsonc's allowed_sender_addresses, one for one", () => {
    const wrangler = readFileSync(join(__dirname, "..", "wrangler.jsonc"), "utf8");
    const m = /"allowed_sender_addresses":\s*(\[[^\]]*\])/.exec(wrangler);
    assert.ok(m, "wrangler.jsonc names the binding's senders");
    assert.deepEqual(JSON.parse(m![1]), [...CLOUDFLARE_SENDER_ADDRESSES]);
    assert.deepEqual([...CLOUDFLARE_SENDER_ADDRESSES], ["support@oasisai.work", "conaugh@oasisai.work"]);
  });

  await check("header injection is refused before the binding is called", quiet(async () => {
    const cases = [
      { ...base, subject: "Hello\r\nBcc: victim@example.test" },
      { ...base, from: { email: "support@oasisai.work", name: "OASIS\nBcc: victim@example.test" } },
      { ...base, to: "client@example.com\nBcc: victim@example.test" },
      { ...base, replyTo: "conaugh@oasisai.work\r\nBcc: victim@example.test" },
      { ...base, headers: { "In-Reply-To": "<a@b>\r\nBcc: victim@example.test" } },
      { ...base, headers: { "X-Case-ID": "1\n2" } },
    ];
    for (const input of cases) {
      const r = recording(async () => ({ messageId: "nope" }));
      const out = await sendWithCloudflare(input, { binding: r.binding });
      assert.deepEqual(out, { ok: false, code: "header_break" }, JSON.stringify(input));
      assert.equal(r.sent.length, 0);
    }
  }));

  await check("a recipient is one plain address: no lists, no display names", quiet(async () => {
    for (const to of ["a@example.com, b@example.com", "Name <a@example.com>", "not-an-address", "a@b", ""]) {
      const r = recording(async () => ({ messageId: "nope" }));
      assert.deepEqual(await sendWithCloudflare({ ...base, to }, { binding: r.binding }), { ok: false, code: "invalid_address" }, to);
      assert.equal(r.sent.length, 0);
    }
    const r = recording(async () => ({ messageId: "nope" }));
    assert.deepEqual(await sendWithCloudflare({ ...base, replyTo: "a@x.test, b@x.test" }, { binding: r.binding }), { ok: false, code: "invalid_address" });
  }));

  await check("no binding on this Worker is not_bound, which proves nothing left", async () => {
    assert.deepEqual(await sendWithCloudflare(base, { binding: null }), { ok: false, code: "not_bound" });
    assert.equal(provesNotSent("not_bound"), true);
    assert.deepEqual(await sendWithCloudflare(base, {}), { ok: false, code: "not_bound" }, "outside the Worker the lookup finds none");
  });

  await check("an empty body is refused", quiet(async () => {
    assert.deepEqual(await sendWithCloudflare({ ...base, text: "  " }, { binding: recording(async () => ({ messageId: "x" })).binding }), { ok: false, code: "empty_body" });
  }));

  await check("headers Email Sending refuses are dropped and named; the message still goes", async () => {
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => warned.push(a.map(String).join(" "));
    let out: Record<string, string> | null;
    try {
      out = cloudflareHeaders(
        {
          "Message-ID": "<deterministic@oasisai.work>",
          Date: "Tue, 1 Dec 2026 10:00:00 +0000",
          "Reply-To": "someone@example.com",
          From: "support@oasisai.work",
          "X-Not Allowed": "1",
          "auto-submitted": "auto-replied",
          "in-reply-to": "<client-1@mail.example>",
          "X-Case-ID": "T-0042",
          Precedence: "first-class",
          Empty: null,
        },
        "unit",
      );
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(out, { "Auto-Submitted": "auto-replied", "In-Reply-To": "<client-1@mail.example>", "X-Case-ID": "T-0042" });
    assert.equal(warned.length, 1);
    assert.match(warned[0], /^\[unit\] cloudflare: header\(s\) not sent: Message-ID, Date, Reply-To, From, X-Not Allowed, Precedence$/);
  });

  await check("threading: a malformed id is dropped; References keeps the root and the newest inside 2,048 bytes", quiet(async () => {
    assert.deepEqual(cloudflareHeaders({ "In-Reply-To": "not-an-id" }), {});
    const ids = Array.from({ length: 40 }, (_, i) => `<${"m".repeat(60)}-${i}@client.example>`);
    const out = cloudflareHeaders({ References: ids.join(" ") })!;
    const kept = out.References.split(" ");
    assert.ok(new TextEncoder().encode(out.References).length <= 2048);
    assert.equal(kept[0], ids[0], "the thread's root stays");
    assert.equal(kept[kept.length - 1], ids[ids.length - 1], "the newest stays");
    assert.ok(kept.length < ids.length);
  }));

  await check("one-click unsubscribe only with an HTTPS List-Unsubscribe; plain HTTP is dropped", quiet(async () => {
    assert.deepEqual(
      cloudflareHeaders({ "List-Unsubscribe": "<https://oasisai.work/api/unsubscribe?e=x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }),
      { "List-Unsubscribe": "<https://oasisai.work/api/unsubscribe?e=x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    );
    assert.deepEqual(
      cloudflareHeaders({ "List-Unsubscribe": "<http://localhost:3100/api/unsubscribe?e=x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }),
      {},
    );
    assert.deepEqual(cloudflareHeaders({ "List-Unsubscribe": "<mailto:conaugh@oasisai.work?subject=UNSUBSCRIBE>" }), {
      "List-Unsubscribe": "<mailto:conaugh@oasisai.work?subject=UNSUBSCRIBE>",
    });
  }));

  await check("the binding is handed only the headers it accepts", quiet(async () => {
    const r = recording(async () => ({ messageId: "id" }));
    const out = await sendWithCloudflare({ ...base, headers: { "Message-ID": "<x@y>", "Auto-Submitted": "auto-generated" } }, { binding: r.binding });
    assert.equal(out.ok, true);
    assert.deepEqual(r.sent[0].headers, { "Auto-Submitted": "auto-generated" });
  }));

  if (failures) {
    console.log(`cloudflare-mail: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("cloudflare-mail: all passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
