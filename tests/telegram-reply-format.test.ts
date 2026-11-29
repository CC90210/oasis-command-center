/**
 * tests/telegram-reply-format.test.ts - what CC's Telegram bot sends: plain text
 * that reads well on a phone, and the same string every time.
 *
 * The OASIS Telegram reply goes out with no parse_mode (with HTML one bad entity
 * makes Telegram refuse the whole send, and the job dead-letters), so "**Done**"
 * arrived with its asterisks (2026-11-27). telegramReplyText now turns the
 * Markdown that slips through into plain lines. It runs on the device turn's
 * text, on a saved reply matched against the fixed replies (lib/telegram/jobs.ts)
 * and again before the send, so it must be idempotent.
 *
 * Run: node --conditions=react-server --import tsx tests/telegram-reply-format.test.ts
 */
import assert from "node:assert/strict";
import { sendOasisTelegramReply, telegramPlainText, telegramReplyText } from "../lib/telegram/api";
import { telegramPrompt } from "../lib/telegram/device-turn";
import { NO_COMPUTER_REPLIES, TELEGRAM_REPLY_MAX, type OasisTelegramJob } from "../lib/telegram/protocol";

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL  ${name}\n        ${err instanceof Error ? err.message : String(err)}`);
  }
}

const idempotent = (text: string, label: string) => {
  const once = telegramReplyText(text);
  assert.equal(telegramReplyText(once), once, `${label}: a second pass changed the reply`);
  const plain = telegramPlainText(text);
  assert.equal(telegramPlainText(plain), plain, `${label}: a second plain pass changed the text`);
  return once;
};

async function main(): Promise<void> {
  console.log("telegram-reply-format:");

  await check("bold, backticks and code fences become plain text; the code itself stays", () => {
    const reply = "**Done** today:\n- Shipped `work_log`\n```ts\nconst day = today();\n```\n__Next__: review";
    assert.equal(telegramReplyText(reply), "Done today:\n• Shipped work_log\nconst day = today();\nNext: review");
  });

  await check("a heading becomes a plain line after a blank one; list items become bullets; 3+ newlines become 2", () => {
    const reply = "Summary\n## ✅ Done\n- one\n* two\n  - nested\n\n\n\n# Next\n- three ##";
    assert.equal(telegramReplyText(reply), "Summary\n\n✅ Done\n• one\n• two\n  • nested\n\nNext\n• three ##");
    assert.equal(telegramReplyText("### Heading only ###"), "Heading only");
    assert.equal(telegramReplyText("Above\n---\nBelow"), "Above\n\nBelow", "a rule line goes");
  });

  await check("a phone-ready reply passes through unchanged", () => {
    const ready = "Today on Blyss: the popup preview shipped.\n\n✅ Done\n• Popups preview on a phone and a computer\n• Creator import fixed\n\n👉 Needs you\n• Paste the Klaviyo key";
    assert.equal(telegramReplyText(ready), ready);
  });

  await check("identifiers, hashtags, arithmetic and lone symbols are left alone", () => {
    for (const text of [
      "bravo__264_work_log", "C# and #1 priority", "5 * 3 = 15", "-5 degrees outside", "a_b_c and snake__case", "Price: $5 - $10",
      "*one star* stays", "#hashtag", "Globs like src/**/*.ts stay", "2**10 is 1024", "Fixed __init__.py and src/__tests__/a.ts",
      "https://oasisai.work/automations?tab=log#recent", "**unpaired stays as typed",
    ]) {
      assert.equal(telegramReplyText(text), text, text);
    }
    assert.equal(telegramReplyText("This is __bold__. And **this**, too."), "This is bold. And this, too.", "paired bold still goes");
  });

  await check("the fixed no-computer replies come out exactly as written, so a saved one still matches (jobs.ts)", () => {
    for (const reply of NO_COMPUTER_REPLIES) assert.equal(telegramReplyText(reply), reply);
  });

  await check("a reply that is only markup keeps its words rather than going out empty", () => {
    assert.equal(telegramReplyText("**"), "**");
    assert.equal(telegramReplyText("```"), "```");
    assert.equal(telegramReplyText("  \n "), "", "whitespace is still empty: the sender refuses it as reply_empty");
  });

  await check("idempotent: every example, the fixed replies, and 600 random mixes of markup, emoji and long text", () => {
    for (const reply of NO_COMPUTER_REPLIES) idempotent(reply, "fixed reply");
    idempotent("**Done** today:\n- Shipped `work_log`\n```ts\nx\n```", "example");
    idempotent("__a__b__ and __c __d__ e__", "nested underscores");
    idempotent("# # double heading\n####### seven", "heading edge cases");
    // xorshift32 on 32-bit integers. A multiplicative generator in doubles loses its
    // low bits past 2^53 and then draws only every other token.
    let seed = 0x2f6b9a1d;
    const rand = (n: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    const parts = ["**", "__", "_", "*", "`", "```", "```ts", "#", "## ", "- ", "* ", "---", "\n", "\n\n\n", "word ", "x", " ", "•", "✅", String.fromCodePoint(0x1f600), "C#", "\r\n"];
    const drawn = new Set<number>();
    for (let run = 0; run < 600; run += 1) {
      let text = "";
      // Every third run is long enough to be cut at the Telegram limit.
      const target = run % 3 === 0 ? TELEGRAM_REPLY_MAX + rand(400) : rand(300);
      while (text.length < target) {
        const i = rand(parts.length);
        drawn.add(i);
        text += parts[i];
      }
      const out = idempotent(text, `run ${run}`);
      assert.ok(out.length <= TELEGRAM_REPLY_MAX, `run ${run}: ${out.length} characters`);
      assert.doesNotMatch(out, /[\uD800-\uDBFF]$/, `run ${run}: half an emoji at the end`);
      // Only a reply that was nothing but markup keeps it (see "only markup" above).
      if (telegramPlainText(text).trim()) assert.doesNotMatch(out, /`|\n{3,}/, `run ${run}: a backtick or 3+ newlines survived`);
    }
    assert.equal(drawn.size, parts.length, "every kind of markup was mixed in");
  });

  await check("the reply is still sent with no parse_mode, as the plain text", async () => {
    let body: Record<string, unknown> = {};
    const job: OasisTelegramJob = {
      v: 1, kind: "oasis_telegram_message", bot: "oasis", tenantId: "ef8d389e-3f15-43f2-ae00-3660f69a1452",
      botId: 123456789, updateId: 1, messageId: 7, chatId: "7979676345", senderId: "7979676345", text: "what has been done today?",
    };
    const out = await sendOasisTelegramReply({
      config: { webhookSecret: "w", jobSigningSecret: "j", botToken: "123456789:fixture", botId: 123456789, chatId: "7979676345" },
      job,
      text: "## ✅ Done\n- **Popups** preview",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
      }) as typeof fetch,
    });
    assert.deepEqual(out, { outcome: "sent", messageId: 42 });
    assert.equal("parse_mode" in body, false, "a formatting mistake must never make Telegram refuse the reply");
    assert.equal(body.text, "✅ Done\n• Popups preview");
  });

  await check("the Telegram prompt sends work questions to work_log first and asks for phone-ready plain text", () => {
    const prompt = telegramPrompt("what has been done today?");
    assert.match(prompt, /call work_log first and answer from it, Blyss first/);
    assert.match(prompt, /never quote a hash or an id/);
    assert.match(prompt, /CRM pipeline, leads, follow-ups, tickets or meetings only when CC asks/);
    assert.match(prompt, /✅ Done · ⏭ Next · 👉 Needs you/);
    assert.match(prompt, /starting with "• "/);
    assert.match(prompt, /No \*, #, backticks or tables/);
    assert.match(prompt, /no hosted API fallback is permitted/, "the exact-computer rule stays");
    assert.ok(prompt.endsWith("\n\nwhat has been done today?"), "CC's words come last, after the guidance");
  });

  if (failures) {
    console.error(`telegram-reply-format: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("telegram-reply-format: all passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
