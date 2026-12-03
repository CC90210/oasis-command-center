/**
 * tests/oasis-mail.test.ts — OASIS Mail as the Command Center's mail service:
 * lib/email/oasis-mail.ts (service API v1 client), lib/email/oasis-mail-transport.ts
 * (the SMTP seam), lib/agents/operator-email/oasis-mail-read.ts (the reader),
 * lib/health/oasis-mail-checks.ts and the dashboard drain's readiness.
 *
 * No real service is contacted. Every request goes to an in-memory fake of the
 * v1 API, and tests/helpers/deny-network.mjs fails any other socket. Every
 * socket attempt is also COUNTED here (Gmail SMTP opens one before anything
 * else), which is how "never falls back to Gmail" is proven, not assumed.
 * (nodemailer 10 is a dual package: the code under test imports its ESM build,
 * so a require.cache stub would not reach it and could not prove anything.)
 *   1. selection: switch off, other hosts, other mailboxes, and sign-ins that are
 *      not the Worker's own credential all stay on Gmail SMTP;
 *   2. the send: composed bytes, envelope, token and Idempotency-Key on /send-raw;
 *   3. refusals (422 codes, 401, 429 + Retry-After) are send_failed, never retried blindly;
 *   4. a lost answer (timeout, 5xx, 409) is settled by GET /sends/{key}:
 *      sent / failed / 404 / in_flight;
 *   5. an outcome that stays unknown is delivery_unknown, with no Gmail fallback;
 *   6. the idempotency key is the logical send's and stable across attempts;
 *   7. the reader, the drain's readiness and the health check.
 *
 * Run: node --conditions=react-server --import ./tests/helpers/deny-network.mjs --import tsx tests/oasis-mail.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { dirname } from "node:path";
import tls from "node:tls";

/** Every socket anything tries to open (deny-network still refuses each one). */
const socketAttempts: string[] = [];
const counted = <T extends (...args: never[]) => unknown>(name: string, original: T) =>
  ((...args: Parameters<T>) => {
    socketAttempts.push(name);
    return original(...args);
  }) as unknown as T;
net.connect = net.createConnection = counted("net.connect", net.connect);
tls.connect = counted("tls.connect", tls.connect);
net.Socket.prototype.connect = counted("Socket.connect", net.Socket.prototype.connect);
// An SMTP client resolves the host first; under the guard that is where it fails.
for (const target of [dns, dns.promises] as unknown as Array<Record<string, (...args: never[]) => unknown>>) {
  for (const key of Object.keys(target)) {
    if (key === "lookup" || key === "lookupService" || key === "reverse" || key.startsWith("resolve")) {
      target[key] = counted(`dns.${key}`, target[key]);
    }
  }
}
syncBuiltinESMExports();

for (const k of [
  "OASIS_MAIL_TRANSPORT", "OASIS_MAIL_TOKEN", "OASIS_MAIL_URL", "OASIS_MAIL_FROM", "OASIS_MAIL_APP_PASSWORD",
  "SUPPORT_GMAIL_USER", "SUPPORT_GMAIL_APP_PASSWORD", "GMAIL_USER", "GMAIL_APP_PASSWORD",
  "ESIGN_FROM_EMAIL", "ESIGN_FROM_APP_PASSWORD", "INVOICE_FROM_EMAIL", "INVOICE_FROM_APP_PASSWORD",
  "AUTH_SMTP_USER", "AUTH_SMTP_PASSWORD", "OASIS_UNSUBSCRIBE_HMAC_SECRET", "PUBLIC_APP_URL",
]) {
  delete process.env[k];
}

function stubModule(path: string, exports: Record<string, unknown>) {
  require.cache[path] = { id: path, filename: path, path: dirname(path), loaded: true, children: [], paths: [], exports } as unknown as NodeModule;
}

stubModule(require.resolve("../lib/lead-interactions-queries"), {
  checkEmailSuppressed: async () => ({ suppressed: false, checkFailed: false }),
});
stubModule(require.resolve("../lib/tenant-integration-store"), {
  getTenantIntegrationBundle: async () => ({}),
});
let userBundles: Record<string, Record<string, string>> = {};
stubModule(require.resolve("../lib/user-integration-store"), {
  getUserIntegrationBundle: async (_t: string, _u: string, service: string) => userBundles[service] ?? {},
  setUserIntegrationValue: async () => undefined,
});
stubModule(require.resolve("next/headers"), {
  cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false, set: () => undefined }),
  headers: async () => new Headers(),
  draftMode: async () => ({ isEnabled: false }),
});
stubModule(require.resolve("next/navigation"), {
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT;${url}`);
  },
});

const OASIS_TENANT = "ef8d389e-3f15-43f2-ae00-3660f69a1452";
const CONAUGH = "conaugh@oasisai.work";
const SUPPORT = "support@oasisai.work";
const TOKEN = "test-token-never-real";
const sha256hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

/** The Worker env with the switch on: the token, and the Worker's own sign-ins for both mailboxes. */
const ENV: Record<string, string> = {
  OASIS_MAIL_TRANSPORT: "oasis-mail",
  OASIS_MAIL_TOKEN: TOKEN,
  OASIS_MAIL_FROM: CONAUGH,
  OASIS_MAIL_APP_PASSWORD: "abcd efgh ijkl mnop",
  SUPPORT_GMAIL_USER: SUPPORT,
  SUPPORT_GMAIL_APP_PASSWORD: "qrst uvwx yzab cdef",
};
const gmail = (user = CONAUGH, pass = "abcdefghijklmnop") => ({ host: "smtp.gmail.com", port: 587, secure: false, auth: { user, pass } });

type Call = { method: string; url: URL; headers: Headers; body: Uint8Array; text: string };
type Reply = Response | "hang" | "throw";

/** An in-memory OASIS Mail. `handler` answers each request; "hang" never answers, "throw" fails the connection. */
function fakeService(handler: (call: Call, index: number, calls: Call[]) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const body = new Uint8Array(await request.arrayBuffer());
    const call: Call = { method: request.method, url: new URL(request.url), headers: request.headers, body, text: new TextDecoder().decode(body) };
    calls.push(call);
    const reply = await handler(call, calls.length - 1, calls);
    if (reply === "hang") return new Promise<Response>(() => undefined);
    if (reply === "throw") throw new TypeError("fetch failed");
    return reply;
  };
  return { calls, fetcher: { fetch }, fetch };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const SENT = (n = 1) => ({ uid: 1000040 + n, msg_id: "4611686018427387905", thread_id: "4611686018427387001", message_id: `<cf-${n}@oasisai.work>` });
/** GET /sends/{key} for a key the service never received (oasis-mail lib/service/send.ts). */
const NO_SUCH_SEND = () => json(404, { error: { code: "no_such_send", message: "No send with this Idempotency-Key was received" } });
const isPost = (c: Call) => c.method === "POST" && c.url.pathname === "/api/service/v1/send-raw";
const isLookup = (c: Call) => c.method === "GET" && c.url.pathname.startsWith("/api/service/v1/sends/");

/** Instant sleeps on a fake clock, so budgets run out in microseconds and every wait is recorded. */
function fastOptions() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    options: {
      postTimeoutMs: 60,
      lookupTimeoutMs: 60,
      reconcileBudgetMs: 100,
      maxRetryAfterWaitMs: 5_000,
      pollIntervalsMs: [10],
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    },
  };
}
const quiet = () => {
  const lines: string[] = [];
  const push = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  return { lines, log: { log: push, warn: push, error: push } };
};

const KEY = "lead-email:42";

let failures = 0;
let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String((err as Error).stack || err).split("\n").slice(0, 8).join("\n        ")}`);
  }
}

async function main() {
  console.log("oasis-mail:");
  const { gmailMessageIdForIdempotencyKey, smtpFailureReason } = await import("../lib/integrations/email-delivery-safety");
  const { createSmtpTransport } = await import("../lib/email/worker-smtp");
  const transportMod = await import("../lib/email/oasis-mail-transport");
  const { oasisMailTransportFor, createOasisMailTransport, deploymentCredentialFor, oasisMailIdempotencyKey, idempotencyKeyFromMessageId } = transportMod;
  const { oasisMailSelected, isOasisMailIdentity, resolveOasisMailClient } = await import("../lib/email/oasis-mail");
  const { dashboardEmailCredentialReadiness } = await import("../lib/leads/dashboard-email-sender");
  const { observeOasisMail, OASIS_MAIL_CHECKS } = await import("../lib/health/oasis-mail-checks");
  const { ESTATE_WIDE_CHECKS, OASIS_GLOBAL_CHECKS } = await import("../lib/health/runner");
  const { oasisMailReadTarget, readMailboxOasisMail, gmailApiId, sinceMsFromQuery } = await import("../lib/agents/operator-email/oasis-mail-read");

  const message = (extra: Record<string, unknown> = {}) => ({
    from: CONAUGH,
    to: "client@example.test",
    cc: "rep@oasisai.work",
    bcc: "audit@example.test",
    replyTo: "rep@oasisai.work",
    subject: "Following up",
    text: "Hi,\n\nShort note.",
    messageId: gmailMessageIdForIdempotencyKey(KEY),
    inReplyTo: "<their-1@example.test>",
    references: ["<root@example.test>", "<their-1@example.test>"],
    attachments: [{ filename: "quote.txt", content: "line one" }],
    ...extra,
  });
  /** The transport for conaugh@ over the fake, with instant sleeps. */
  const transportOver = (svc: ReturnType<typeof fakeService>, env: Record<string, string> = ENV) => {
    const fast = fastOptions();
    const q = quiet();
    const t = oasisMailTransportFor(gmail(), { env, binding: svc.fetcher, sendOptions: fast.options, log: q.log });
    assert.ok(t, "the switch is on and this is the Worker's own sign-in");
    return { t, fast, lines: q.lines };
  };
  type MailError = Error & { code?: string; command?: string; responseCode?: number };
  const rejectsAs = async (p: Promise<unknown>, reason: "send_failed" | "delivery_unknown", contains?: RegExp): Promise<MailError> => {
    let caught: MailError | null = null;
    await assert.rejects(p, (e: MailError) => {
      caught = e;
      return true;
    });
    const e = caught as unknown as MailError;
    assert.equal(smtpFailureReason(e), reason, `${e.message} should read as ${reason}`);
    if (contains) assert.match(e.message, contains);
    return e;
  };

  // 1. Selection ---------------------------------------------------------------

  await check("switch: only the exact value oasis-mail turns it on", () => {
    assert.equal(oasisMailSelected({}), false);
    assert.equal(oasisMailSelected({ OASIS_MAIL_TRANSPORT: "gmail" }), false);
    assert.equal(oasisMailSelected({ OASIS_MAIL_TRANSPORT: "true" }), false);
    assert.equal(oasisMailSelected({ OASIS_MAIL_TRANSPORT: " Oasis-Mail " }), true);
    assert.equal(isOasisMailIdentity(" Conaugh@OasisAI.work "), true);
    assert.equal(isOasisMailIdentity("team@oasisai.work"), false);
  });

  await check("switch off: nothing moves, not even the Worker's own sign-in", () => {
    const { OASIS_MAIL_TRANSPORT: _off, ...off } = ENV;
    assert.equal(oasisMailTransportFor(gmail(), { env: off, binding: null }), null);
  });

  await check("switch on: the Worker's own sign-ins move (spaces in the app password ignored, service shorthand too)", () => {
    assert.ok(oasisMailTransportFor(gmail(), { env: ENV, binding: null }));
    assert.ok(oasisMailTransportFor(gmail(" CONAUGH@oasisai.work ", "abcd efgh ijkl mnop"), { env: ENV, binding: null }));
    assert.ok(oasisMailTransportFor({ service: "gmail", auth: { user: SUPPORT, pass: "qrstuvwxyzabcdef" } }, { env: ENV, binding: null }));
    assert.equal(deploymentCredentialFor(CONAUGH, "abcdefghijklmnop", ENV), "OASIS_MAIL_FROM");
    assert.equal(deploymentCredentialFor(CONAUGH, "", ENV), null);
  });

  await check("switch on: a stored sign-in for an OASIS mailbox that is NOT the Worker's own stays on Gmail (and says so)", () => {
    const q = quiet();
    assert.equal(oasisMailTransportFor(gmail(CONAUGH, "someone-elses-guess"), { env: ENV, binding: null, log: q.log }), null);
    assert.match(q.lines.join("\n"), /not one of the Worker's own credentials, so it stays on Gmail SMTP/);
    // The right password for the OTHER mailbox does not carry over.
    assert.equal(oasisMailTransportFor(gmail(CONAUGH, "qrstuvwxyzabcdef"), { env: ENV, binding: null, log: q.log }), null);
  });

  await check("switch on: other hosts and other mailboxes are untouched", () => {
    const env = { ...ENV, GMAIL_USER: "submissions@sunbizfunding.com", GMAIL_APP_PASSWORD: "zzzz" };
    assert.equal(oasisMailTransportFor({ ...gmail(), host: "smtp.office365.com" }, { env, binding: null }), null);
    assert.equal(oasisMailTransportFor(gmail("submissions@sunbizfunding.com", "zzzz"), { env, binding: null }), null);
    assert.equal(oasisMailTransportFor(gmail("team@oasisai.work", "abcdefghijklmnop"), { env: { ...env, OASIS_MAIL_FROM: "team@oasisai.work" }, binding: null }), null);
  });

  await check("createSmtpTransport is the seam: off -> nodemailer's Gmail transport as before; on -> OASIS Mail's", async () => {
    const off = await createSmtpTransport(gmail());
    assert.equal(typeof (off as unknown as { transporter?: unknown }).transporter, "object", "switch off: nodemailer's own SMTP transport");
    // The counter is not vacuous: a real Gmail SMTP attempt registers on it.
    socketAttempts.length = 0;
    await assert.rejects(off.sendMail({ from: CONAUGH, to: "x@example.test", subject: "s", text: "t" }));
    assert.ok(socketAttempts.length > 0, "a Gmail SMTP attempt is seen by the counter");
    socketAttempts.length = 0;
    Object.assign(process.env, ENV);
    try {
      const on = await createSmtpTransport(gmail());
      assert.equal(typeof on.sendMail, "function");
      assert.equal((on as unknown as { transporter?: unknown }).transporter, undefined, "switch on: not an SMTP transport");
      const other = await createSmtpTransport(gmail("submissions@sunbizfunding.com", "zzzz"));
      assert.equal(typeof (other as unknown as { transporter?: unknown }).transporter, "object", "another mailbox: Gmail SMTP, untouched");
    } finally {
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
  });

  await check("Bcc: removed from the bytes (with its folded lines), kept in the delivery list", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const dec = (b: Uint8Array) => new TextDecoder().decode(b);
    const raw = enc("From: a@x\r\nBcc: one@x,\r\n two@x\r\nSubject: Bcc: in a subject stays\r\n\r\nBcc: in the body stays\r\n");
    assert.equal(dec(transportMod.withoutBccHeader(raw)), "From: a@x\r\nSubject: Bcc: in a subject stays\r\n\r\nBcc: in the body stays\r\n");
    const none = enc("From: a@x\r\nSubject: s\r\n\r\nbody\r\n");
    assert.equal(transportMod.withoutBccHeader(none), none, "no Bcc: the same bytes, no copy");
  });

  // 2. The send -----------------------------------------------------------------

  await check("sent: the composed message goes to /send-raw with the envelope, the token and the logical key", async () => {
    const svc = fakeService(() => json(200, SENT(1)));
    const { t } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(svc.calls.length, 1);
    const [c] = svc.calls;
    assert.ok(isPost(c));
    assert.equal(c.url.origin, "https://mail.oasisai.work");
    assert.equal(c.url.searchParams.get("from"), CONAUGH);
    assert.deepEqual(
      (c.url.searchParams.get("rcpt") ?? "").split(",").sort(),
      ["audit@example.test", "client@example.test", "rep@oasisai.work"],
      "To, Cc and Bcc are the delivery list",
    );
    assert.equal(c.headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(c.headers.get("content-type"), "message/rfc822");
    assert.equal(c.headers.get("idempotency-key"), sha256hex(KEY));
    assert.match(c.text, /^From: conaugh@oasisai\.work\r$/m);
    assert.match(c.text, /^Subject: Following up\r$/m);
    assert.match(c.text, /^Reply-To: rep@oasisai\.work\r$/m);
    assert.match(c.text, /^In-Reply-To: <their-1@example\.test>\r$/m);
    assert.match(c.text, /^References: <root@example\.test> <their-1@example\.test>\r$/m);
    assert.match(c.text, new RegExp(`^Message-ID:\\s*<oasis-${sha256hex(KEY)}@oasisai\\.work>\\r$`, "m"));
    assert.match(c.text, /filename=quote\.txt/);
    assert.doesNotMatch(c.text, /^Bcc:/im, "a Bcc recipient appears only in the delivery list");
    assert.equal(info.messageId, "<cf-1@oasisai.work>", "the Message-ID the recipient saw");
    assert.deepEqual([...info.accepted].sort(), ["audit@example.test", "client@example.test", "rep@oasisai.work"]);
    assert.deepEqual(info.rejected, []);
  });

  await check("idempotency key: the logical send's sha256, the same digest its Message-ID carries", () => {
    assert.equal(oasisMailIdempotencyKey(KEY), sha256hex(KEY));
    assert.equal(idempotencyKeyFromMessageId(gmailMessageIdForIdempotencyKey(KEY)), sha256hex(KEY));
    assert.equal(idempotencyKeyFromMessageId("<abc@example.test>"), null);
    assert.notEqual(oasisMailIdempotencyKey("lead-email:43"), oasisMailIdempotencyKey(KEY));
  });

  await check("idempotency key: a message with no logical key gets a fresh one per send, never one from its bytes", async () => {
    const svc = fakeService(() => json(200, SENT(1)));
    const { t } = transportOver(svc);
    await t.sendMail(message({ messageId: undefined }));
    await t.sendMail(message({ messageId: undefined }));
    const [a, b] = svc.calls.map((c) => c.headers.get("idempotency-key") ?? "");
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.match(b, /^[0-9a-f]{64}$/);
    assert.notEqual(a, b, "two sends of the same bytes are two sends, as over SMTP");
  });

  // 3. Refusals -------------------------------------------------------------------

  for (const code of ["recipient_refused", "recipient_suppressed", "from_not_allowed", "too_many_recipients", "too_large", "invalid_message"]) {
    await check(`422 ${code}: refused, send_failed, one request, nothing asked or retried`, async () => {
      const svc = fakeService(() => json(422, { error: { code, message: "refused" } }));
      const { t } = transportOver(svc);
      const e = await rejectsAs(t.sendMail(message()), "send_failed", new RegExp(code));
      assert.ok((e.responseCode ?? 0) >= 500);
      assert.equal(svc.calls.length, 1);
    });
  }

  await check("401: refused (send_failed), the token is never echoed", async () => {
    const svc = fakeService(() => json(401, { error: { code: "unauthorized", message: "bad token" } }));
    const { t, lines } = transportOver(svc);
    const e = await rejectsAs(t.sendMail(message()), "send_failed", /unauthorized/);
    assert.equal(e.responseCode, 535);
    assert.equal(svc.calls.length, 1);
    assert.doesNotMatch(`${e.message}\n${lines.join("\n")}`, new RegExp(TOKEN));
  });

  await check("429 with a short Retry-After: waits it out, asks once more with the SAME key, sends", async () => {
    const svc = fakeService((_c, i) => (i === 0 ? json(429, { error: { code: "rate_limited", message: "slow" } }, { "retry-after": "1" }) : json(200, SENT(2))));
    const { t, fast } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(info.messageId, "<cf-2@oasisai.work>");
    assert.deepEqual(fast.sleeps, [1000]);
    assert.equal(svc.calls.filter(isPost).length, 2);
    assert.equal(new Set(svc.calls.map((c) => c.headers.get("idempotency-key"))).size, 1);
  });

  await check("429 with a long Retry-After: refused (send_failed, rate_limited), not waited out, not retried", async () => {
    const svc = fakeService(() => json(429, { error: { code: "rate_limited", message: "slow" } }, { "retry-after": "120" }));
    const { t, fast } = transportOver(svc);
    const e = await rejectsAs(t.sendMail(message()), "send_failed", /rate_limited \(retry after 120s\)/);
    assert.equal(e.responseCode, 421);
    assert.equal(svc.calls.length, 1);
    assert.deepEqual(fast.sleeps, []);
  });

  await check("checked before anything leaves: too many recipients, a From the sign-in does not own, no token", async () => {
    const svc = fakeService(() => json(200, SENT(1)));
    const { t } = transportOver(svc);
    const many = Array.from({ length: 51 }, (_v, i) => `r${i}@example.test`);
    await rejectsAs(t.sendMail(message({ to: many, cc: undefined, bcc: undefined })), "send_failed", /too_many_recipients/);
    const e = await rejectsAs(t.sendMail(message({ from: SUPPORT })), "send_failed", /refusing to send as support@oasisai\.work/);
    assert.equal(e.code, "EENVELOPE");
    const { OASIS_MAIL_TOKEN: _t, ...noToken } = ENV;
    const bare = oasisMailTransportFor(gmail(), { env: noToken, binding: svc.fetcher, log: quiet().log });
    assert.ok(bare);
    const c = await rejectsAs(bare.sendMail(message()), "send_failed", /OASIS_MAIL_TOKEN is not set/);
    assert.equal(c.code, "ECONFIG");
    assert.equal(svc.calls.length, 0, "no request was made for any of them");
  });

  // 4. Lost answers: GET /sends/{key} decides ---------------------------------------

  await check("5xx then GET /sends = sent: reported sent with the recipient's Message-ID, never re-posted", async () => {
    const svc = fakeService((c) => (isPost(c) ? json(503, { error: { code: "unavailable", message: "x" } }) : json(200, { state: "sent", ...SENT(3) })));
    const { t } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(info.messageId, "<cf-3@oasisai.work>");
    assert.deepEqual(svc.calls.map((c) => (isPost(c) ? "POST" : isLookup(c) ? "GET /sends" : c.url.pathname)), ["POST", "GET /sends"]);
    assert.equal(svc.calls[1].url.pathname, `/api/service/v1/sends/${sha256hex(KEY)}`);
    assert.equal(svc.calls[1].headers.get("authorization"), `Bearer ${TOKEN}`);
  });

  await check("timeout then GET /sends = sent: sent, one POST", async () => {
    const svc = fakeService((c) => (isPost(c) ? "hang" : json(200, { state: "sent", ...SENT(4) })));
    const { t } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(info.messageId, "<cf-4@oasisai.work>");
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  await check("5xx then GET /sends = failed: refused (send_failed) with the service's code, no second POST", async () => {
    const svc = fakeService((c) => (isPost(c) ? json(502, {}) : json(200, { state: "failed", code: "recipient_refused" })));
    const { t } = transportOver(svc);
    await rejectsAs(t.sendMail(message()), "send_failed", /recipient_refused/);
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  await check("5xx then 404 (never received): ONE fresh attempt with the SAME key", async () => {
    const svc = fakeService((c, _i, calls) => {
      if (isLookup(c)) return NO_SUCH_SEND();
      return calls.filter(isPost).length === 1 ? json(500, {}) : json(200, SENT(5));
    });
    const { t } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(info.messageId, "<cf-5@oasisai.work>");
    assert.deepEqual(svc.calls.map((c) => (isPost(c) ? "POST" : "GET")), ["POST", "GET", "POST"]);
    assert.equal(new Set(svc.calls.filter(isPost).map((c) => c.headers.get("idempotency-key"))).size, 1);
  });

  await check("5xx, 404, 5xx, 404: both requests answered and never recorded, so refused (send_failed), no third POST", async () => {
    const svc = fakeService((c) => (isLookup(c) ? NO_SUCH_SEND() : json(500, {})));
    const { t } = transportOver(svc);
    await rejectsAs(t.sendMail(message()), "send_failed", /not_received/);
    assert.equal(svc.calls.filter(isPost).length, 2);
  });

  await check("5xx then in_flight, in_flight, sent: asked again shortly, then sent", async () => {
    let lookups = 0;
    const svc = fakeService((c) => {
      if (isPost(c)) return json(500, {});
      lookups += 1;
      return lookups < 3 ? json(200, { state: "in_flight", since: 1 }) : json(200, { state: "sent", ...SENT(6) });
    });
    const { t, fast } = transportOver(svc);
    const info = await t.sendMail(message());
    assert.equal(info.messageId, "<cf-6@oasisai.work>");
    assert.deepEqual(fast.sleeps, [10, 10]);
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  await check("409 (the key is in flight elsewhere): never re-posted, settled by GET /sends", async () => {
    const svc = fakeService((c) => (isPost(c) ? json(409, { error: { code: "in_flight", message: "x" } }) : json(200, { state: "sent", ...SENT(7) })));
    const { t } = transportOver(svc);
    assert.equal((await t.sendMail(message())).messageId, "<cf-7@oasisai.work>");
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  await check("a 2xx whose body cannot be read: the record says what happened", async () => {
    const svc = fakeService((c) => (isPost(c) ? new Response("<html>ok</html>", { status: 200 }) : json(200, { state: "sent", ...SENT(8) })));
    const { t } = transportOver(svc);
    assert.equal((await t.sendMail(message())).messageId, "<cf-8@oasisai.work>");
  });

  // 5. Unknown stays unknown: held, never sent again another way ---------------------

  await check("in flight past the budget: delivery_unknown, one POST, no Gmail", async () => {
    socketAttempts.length = 0;
    const svc = fakeService((c) => (isPost(c) ? json(503, {}) : json(200, { state: "in_flight", since: 1, stale: false })));
    const { t, lines } = transportOver(svc);
    const e = await rejectsAs(t.sendMail(message()), "delivery_unknown", /in_flight/);
    assert.equal(e.command, "DATA");
    assert.equal(e.responseCode, undefined);
    assert.equal(svc.calls.filter(isPost).length, 1);
    assert.match(lines.join("\n"), /held, not sent again/);
    assert.deepEqual(socketAttempts, [], "no socket: nothing went to Gmail");
  });

  await check("the record cannot be read (GET /sends 500 throughout): delivery_unknown, never a refusal", async () => {
    const svc = fakeService((c) => (isPost(c) ? "hang" : json(500, {})));
    const { t } = transportOver(svc);
    await rejectsAs(t.sendMail(message()), "delivery_unknown", /lookup_failed/);
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  await check("timeout, 404, timeout, 404: a request of ours may still land, so delivery_unknown, no third POST", async () => {
    const svc = fakeService((c) => (isPost(c) ? "hang" : NO_SUCH_SEND()));
    const { t } = transportOver(svc);
    await rejectsAs(t.sendMail(message()), "delivery_unknown", /not_received_request_unanswered/);
    assert.equal(svc.calls.filter(isPost).length, 2);
  });

  for (const [label, refusal] of [
    ["a long 429", () => json(429, { error: { code: "rate_limited", message: "x" } }, { "retry-after": "120" })],
    ["a 422", () => json(422, { error: { code: "recipient_refused", message: "x" } })],
  ] as const) {
    await check(`timeout, never received, then the retry gets ${label}: held, since the first request may still land`, async () => {
      const svc = fakeService((c, _i, calls) => {
        if (isLookup(c)) return NO_SUCH_SEND();
        return calls.filter(isPost).length === 1 ? "hang" : refusal();
      });
      const { t } = transportOver(svc);
      await rejectsAs(t.sendMail(message()), "delivery_unknown", /after_unanswered_request/);
      assert.equal(svc.calls.filter(isPost).length, 2);
    });
  }

  await check("a 404 that is not the service's no_such_send (a route it lacks) proves nothing: held, no fresh attempt", async () => {
    const svc = fakeService((c) => (isPost(c) ? json(500, {}) : json(404, { error: { code: "not_found", message: "No such route." } })));
    const { t } = transportOver(svc);
    await rejectsAs(t.sendMail(message()), "delivery_unknown", /lookup_failed/);
    assert.equal(svc.calls.filter(isPost).length, 1);
  });

  // 6. The shared sender end to end (HTTPS path, process env, real composition) -------

  await check("sendOasisSharedGmail, switched on: sent through OASIS Mail with the logical key, stable across sends", async () => {
    const { sendOasisSharedGmail } = await import("../lib/integrations/oasis-shared-gmail-send");
    const svc = fakeService(() => json(200, SENT(9)));
    const realFetch = globalThis.fetch;
    Object.assign(process.env, ENV);
    globalThis.fetch = svc.fetch as typeof fetch;
    socketAttempts.length = 0;
    try {
      const args = { tenantId: OASIS_TENANT, to: "lead@example.test", cc: ["rep@oasisai.work"], subject: "Following up", body: "Hi,\n\nShort note.", idempotencyKey: "client-email:lead-7" };
      const first = await sendOasisSharedGmail(args);
      assert.deepEqual(first, { ok: true, provider: "oasis_shared_gmail", gmail_message_id: "<cf-9@oasisai.work>", from_address: CONAUGH });
      await sendOasisSharedGmail(args);
      assert.equal(svc.calls.length, 2);
      for (const c of svc.calls) {
        assert.equal(c.url.href.split("?")[0], "https://mail.oasisai.work/api/service/v1/send-raw", "no binding outside the Worker: HTTPS");
        assert.equal(c.headers.get("idempotency-key"), sha256hex("client-email:lead-7"));
      }
      assert.deepEqual(socketAttempts, [], "no socket: nothing went to Gmail");
    } finally {
      globalThis.fetch = realFetch;
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
  });

  await check("sendOasisSharedGmail: a lost answer the service cannot settle is delivery_unknown, never Gmail", async () => {
    const { sendOasisSharedGmail } = await import("../lib/integrations/oasis-shared-gmail-send");
    // The connection fails on every POST and the record says "never received":
    // two requests may still be in transit, so it must be held.
    const svc = fakeService((c) => (isPost(c) ? "throw" : NO_SUCH_SEND()));
    const realFetch = globalThis.fetch;
    Object.assign(process.env, ENV);
    globalThis.fetch = svc.fetch as typeof fetch;
    socketAttempts.length = 0;
    try {
      const result = await sendOasisSharedGmail({ tenantId: OASIS_TENANT, to: "lead@example.test", subject: "S", body: "B", idempotencyKey: "client-email:lead-8" });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.reason, "delivery_unknown");
      assert.equal(svc.calls.filter(isPost).length, 2);
      assert.deepEqual(socketAttempts, [], "no socket after an unknown outcome: no Gmail fallback");
    } finally {
      globalThis.fetch = realFetch;
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
  });

  await check("sendOasisSharedGmail: a refusal is send_failed (nothing went out)", async () => {
    const { sendOasisSharedGmail } = await import("../lib/integrations/oasis-shared-gmail-send");
    const svc = fakeService(() => json(422, { error: { code: "recipient_suppressed", message: "x" } }));
    const realFetch = globalThis.fetch;
    Object.assign(process.env, ENV);
    globalThis.fetch = svc.fetch as typeof fetch;
    try {
      const result = await sendOasisSharedGmail({ tenantId: OASIS_TENANT, to: "lead@example.test", subject: "S", body: "B", idempotencyKey: "client-email:lead-9" });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.reason, "send_failed");
        assert.match(result.error, /recipient_suppressed/);
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
  });

  // 7. verify(), readiness, health ------------------------------------------------------

  await check("verify(): GET /health with the token; the mailbox must be on the token's list", async () => {
    const ok = fakeService(() => json(200, { ok: true, version: "1.4.0", identities: [CONAUGH, SUPPORT] }));
    assert.equal(await createOasisMailTransport(CONAUGH, { env: ENV, binding: ok.fetcher }).verify(), true);
    assert.equal(ok.calls[0].url.pathname, "/api/service/v1/health");
    assert.equal(ok.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);
    const narrow = fakeService(() => json(200, { ok: true, version: "1.4.0", identities: [SUPPORT] }));
    await assert.rejects(createOasisMailTransport(CONAUGH, { env: ENV, binding: narrow.fetcher }).verify(), (e: MailError) => e.code === "EAUTH");
  });

  await check("client: the binding when bound, HTTPS otherwise; the URL must be an https origin", async () => {
    const svc = fakeService(() => json(200, {}));
    const bound = await resolveOasisMailClient({ env: ENV, binding: svc.fetcher });
    assert.ok(bound.ok && bound.client.via === "binding");
    const https = await resolveOasisMailClient({ env: { ...ENV, OASIS_MAIL_URL: "https://mail.example.test/ignored/path" }, binding: null });
    assert.ok(https.ok && https.client.via === "https" && https.client.origin === "https://mail.example.test");
    assert.deepEqual(await resolveOasisMailClient({ env: { ...ENV, OASIS_MAIL_URL: "http://mail.oasisai.work" }, binding: null }), { ok: false, reason: "bad_url" });
    assert.deepEqual(await resolveOasisMailClient({ env: {}, binding: null }), { ok: false, reason: "token_missing" });
  });

  await check("dashboard drain readiness: switched on without the token is not ready; off, or with it, unchanged", () => {
    const base = { OASIS_MAIL_FROM: CONAUGH, OASIS_MAIL_APP_PASSWORD: "abcdefghijklmnop" };
    assert.deepEqual(dashboardEmailCredentialReadiness(base), { ready: true, fromAddress: CONAUGH });
    const on = dashboardEmailCredentialReadiness({ ...base, OASIS_MAIL_TRANSPORT: "oasis-mail" });
    assert.equal(on.ready, false);
    if (!on.ready) assert.deepEqual(on.missing, ["OASIS_MAIL_TOKEN"]);
    assert.deepEqual(dashboardEmailCredentialReadiness({ ...base, OASIS_MAIL_TRANSPORT: "oasis-mail", OASIS_MAIL_TOKEN: TOKEN }), { ready: true, fromAddress: CONAUGH });
  });

  await check("health check: registered for CC's lane; 0 while off or outside production", async () => {
    assert.equal(OASIS_MAIL_CHECKS.length, 1);
    const registered = ESTATE_WIDE_CHECKS.filter((c) => c.id === "oasis_mail.service_reachable");
    assert.equal(registered.length, 1, "runs once per health run, beside the SEO service probe");
    assert.equal(registered[0].lane, "operator", "CC's operator chat");
    assert.equal(OASIS_GLOBAL_CHECKS.some((c) => c.id === "oasis_mail.service_reachable"), false);
    assert.equal((await observeOasisMail({ env: {}, production: true })).observed, 0);
    assert.equal((await observeOasisMail({ env: ENV, production: false })).observed, 0);
  });

  await check("health check: reachable with both mailboxes is 0; anything else is 1 with the reason", async () => {
    const good = fakeService(() => json(200, { ok: true, version: "1.4.0", identities: [CONAUGH, SUPPORT] }));
    const ok = await observeOasisMail({ env: ENV, binding: good.fetcher, production: true });
    assert.equal(ok.observed, 0);
    assert.match(ok.reason, /1\.4\.0 answered over the binding/);
    assert.equal(good.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);

    const { OASIS_MAIL_TOKEN: _t, ...noToken } = ENV;
    assert.deepEqual(await observeOasisMail({ env: noToken, binding: good.fetcher, production: true }), { observed: 1, reason: "oasis_mail_unavailable: token_missing" });
    const narrow = fakeService(() => json(200, { ok: true, version: "1.4.0", identities: [CONAUGH] }));
    assert.match((await observeOasisMail({ env: ENV, binding: narrow.fetcher, production: true })).reason, /identity_missing: the token may not use support@oasisai\.work/);
    const denied = fakeService(() => json(401, { error: { code: "unauthorized", message: "x" } }));
    assert.match((await observeOasisMail({ env: ENV, binding: denied.fetcher, production: true })).reason, /http_401_unauthorized/);
    const down = fakeService(() => "throw");
    assert.match((await observeOasisMail({ env: ENV, binding: down.fetcher, production: true })).reason, /network/);
  });

  // 8. The reader -------------------------------------------------------------------------

  await check("reader target: OASIS's workspace, switched on, a box connected as an OASIS mailbox; nothing else", async () => {
    const bundles = (map: Record<string, Record<string, string>>) => async (_t: string, _u: string, s: string) => map[s] ?? {};
    const imapConaugh = { gmail_imap: { address: "Conaugh@OasisAI.work", app_password: "x" } };
    assert.deepEqual(await oasisMailReadTarget(OASIS_TENANT, "u1", "work", { env: ENV, bundle: bundles(imapConaugh) }), { address: CONAUGH, ids: "imap" });
    assert.equal(await oasisMailReadTarget(OASIS_TENANT, "u1", "work", { env: {}, bundle: bundles(imapConaugh) }), null, "switch off");
    assert.equal(await oasisMailReadTarget("aa04fa1f-ad6a-44b0-ac4b-2ff5d1067110", "u1", "work", { env: ENV, bundle: bundles(imapConaugh) }), null, "another workspace");
    assert.equal(
      await oasisMailReadTarget(OASIS_TENANT, "u1", "work", { env: ENV, bundle: bundles({ gmail_imap: { address: "me@gmail.com", app_password: "x" }, gmail_oauth: { gmail_address: CONAUGH } }) }),
      null,
      "the app-password box decides, as read-dispatch does",
    );
    assert.deepEqual(
      await oasisMailReadTarget(OASIS_TENANT, "u1", "personal", { env: ENV, bundle: bundles({ gmail_oauth_personal: { gmail_address: SUPPORT } }) }),
      { address: SUPPORT, ids: "gmail_api" },
    );
    assert.equal(await oasisMailReadTarget(OASIS_TENANT, "u1", "work", { env: ENV, bundle: bundles({ gmail_oauth_personal: { gmail_address: SUPPORT } }) }), null);
  });

  await check("reader helpers: Gmail API ids from decimal ids; the cron's window", () => {
    assert.equal(gmailApiId("255"), "ff");
    assert.equal(gmailApiId("4611686018427387905"), "4000000000000001");
    assert.equal(gmailApiId("<abc@x>"), "");
    assert.equal(sinceMsFromQuery("after:1796000000 -in:chats", 0), 1_796_000_000_000);
    assert.equal(sinceMsFromQuery("newer_than:2d -in:chats", 3 * 86_400_000), 86_400_000);
  });

  const rawMessage = (n: number) =>
    [
      `From: Client ${n} <client${n}@example.test>`,
      `To: ${CONAUGH}`,
      `Subject: Deal ${n}`,
      `Date: Thu, 03 Dec 2026 1${n}:00:00 +0000`,
      `Message-ID: <client-${n}@example.test>`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Body of message ${n}.`,
      "",
    ].join("\r\n");
  /** A message whose 700 KiB attachment comes BEFORE its text part. */
  const attachmentFirst = (n: number) =>
    [
      `From: Client ${n} <client${n}@example.test>`,
      `To: ${CONAUGH}`,
      `Subject: Deal ${n}`,
      `Date: Thu, 03 Dec 2026 1${n}:00:00 +0000`,
      `Message-ID: <client-${n}@example.test>`,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="big.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.alloc(700 * 1024, 0x41).toString("base64").replace(/.{76}/g, "$&\r\n"),
      "--b1",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `The text after the attachment ${n}.`,
      "--b1--",
      "",
    ].join("\r\n");
  const sizes: Record<number, number> = {};
  const item = (uid: number) => ({
    uid,
    msg_id: String(4611686018427387904n + BigInt(uid)),
    thread_id: "4611686018427387001",
    labels: ["INBOX"],
    seen: false,
    starred: false,
    draft: false,
    internal_date: 1_796_000_000_000 + uid,
    size: sizes[uid] ?? 300,
    has_attachments: false,
    from: `Client ${uid} <client${uid}@example.test>`,
    to: [CONAUGH],
    cc: [],
    subject: `Deal ${uid}`,
    message_id: `<client-${uid}@example.test>`,
  });
  /** A mailbox of five uids over two uid-only pages, lookup by uid, and raw by uid. */
  const mailboxService = (opts: { failRaw?: number; listStatus?: number; attachmentFirstUid?: number } = {}) =>
    fakeService((c) => {
      const p = c.url.pathname;
      if (c.method === "GET" && p === `/api/service/v1/mailboxes/${CONAUGH}/messages`) {
        if (opts.listStatus) return json(opts.listStatus, { error: { code: "forbidden", message: "x" } });
        return c.url.searchParams.get("page_token") === "p2"
          ? json(200, { messages: [{ uid: 1000004 }, { uid: 1000005 }], next_page_token: null })
          : json(200, { messages: [{ uid: 1000001 }, { uid: 1000002 }, { uid: 1000003 }], next_page_token: "p2" });
      }
      if (c.method === "POST" && p === `/api/service/v1/mailboxes/${CONAUGH}/messages/lookup`) {
        const { uids } = JSON.parse(c.text) as { uids: number[] };
        return json(200, { messages: [...uids].reverse().map(item) });
      }
      const raw = /\/messages\/(\d+)\/raw$/.exec(p);
      if (c.method === "GET" && raw) {
        const uid = Number(raw[1]);
        if (uid === opts.failRaw) return json(500, {});
        const bytes = new TextEncoder().encode(uid === opts.attachmentFirstUid ? attachmentFirst(uid - 1000000) : rawMessage(uid - 1000000));
        // Range as the service answers it: 206 with the slice and the total after the slash.
        const range = /^bytes=0-(\d+)$/.exec(c.headers.get("range") ?? "");
        if (range) {
          const end = Math.min(bytes.length, Number(range[1]) + 1);
          return new Response(bytes.slice(0, end), {
            status: 206,
            headers: { "content-type": "message/rfc822", "content-range": `bytes 0-${end - 1}/${bytes.length}` },
          });
        }
        return new Response(bytes, { status: 200, headers: { "content-type": "message/rfc822" } });
      }
      return json(404, { error: { code: "not_found", message: p } });
    });

  await check("reader: the newest `max` INBOX messages since the cursor, in the Gmail readers' shape, read-only", async () => {
    const svc = mailboxService();
    const read = await readMailboxOasisMail(CONAUGH, { query: "after:1796000000 -in:chats", max: 3 }, { env: ENV, binding: svc.fetcher });
    assert.equal(read.diag, "ok_3");
    assert.deepEqual(read.messages.map((m) => m.subject), ["Deal 1000003", "Deal 1000004", "Deal 1000005"], "the three newest, oldest first");
    const first = read.messages[0];
    assert.equal(first.id, (4611686018427387904n + 1000003n).toString(16), "Gmail's API id, so earlier Gmail ingests dedupe");
    assert.equal(first.threadId, (4611686018427387001n).toString(16));
    assert.equal(first.from, "Client 1000003 <client1000003@example.test>");
    assert.equal(first.to, CONAUGH);
    assert.equal(first.internalDate, String(1_796_000_000_000 + 1000003));
    assert.equal(first.date, "2026-12-03T13:00:00.000Z");
    assert.match(first.body, /Body of message 3\./);
    assert.equal(first.mailboxAddress, CONAUGH);
    const lists = svc.calls.filter((c) => c.url.pathname.endsWith("/messages"));
    assert.equal(lists.length, 2);
    for (const c of lists) {
      assert.equal(c.url.searchParams.get("mailbox"), "INBOX");
      assert.equal(c.url.searchParams.get("since_ms"), "1796000000000");
      assert.equal(c.url.searchParams.get("fields"), "uid");
    }
    const lookup = svc.calls.find((c) => c.url.pathname.endsWith("/lookup"));
    assert.deepEqual(JSON.parse(lookup?.text ?? "{}"), { uids: [1000003, 1000004, 1000005] });
    const raws = svc.calls.filter((c) => c.url.pathname.endsWith("/raw"));
    assert.equal(raws.length, 3);
    for (const c of raws) assert.equal(c.headers.get("range"), null, "small messages are read whole");
    assert.ok(svc.calls.every((c) => c.method === "GET" || c.url.pathname.endsWith("/lookup")), "read-only: no modify, no labels");
    assert.ok(svc.calls.every((c) => c.headers.get("authorization") === `Bearer ${TOKEN}`));
  });

  await check("reader: up to 8 MiB a message is read whole (text after a 700 KiB attachment is found); above, only its start", async () => {
    sizes[1000004] = new TextEncoder().encode(attachmentFirst(4)).length;
    sizes[1000005] = 9 * 1024 * 1024;
    try {
      const svc = mailboxService({ attachmentFirstUid: 1000004 });
      const read = await readMailboxOasisMail(CONAUGH, { max: 2 }, { env: ENV, binding: svc.fetcher });
      assert.equal(read.diag, "ok_2");
      assert.match(read.messages[0].body, /The text after the attachment 4\./);
      const rangeOf = (uid: number) => svc.calls.find((c) => c.url.pathname.endsWith(`/${uid}/raw`))?.headers.get("range") ?? null;
      assert.equal(rangeOf(1000004), null, "read whole");
      assert.equal(rangeOf(1000005), "bytes=0-524287", "only the start of a 9 MiB message");
    } finally {
      delete sizes[1000004];
      delete sizes[1000005];
    }
  });

  await check("reader: failures are a diag, never a throw; one unreadable message is skipped", async () => {
    const { OASIS_MAIL_TOKEN: _t, ...noToken } = ENV;
    assert.deepEqual(await readMailboxOasisMail(CONAUGH, {}, { env: noToken, binding: mailboxService().fetcher }), { messages: [], diag: "oasis_mail_token_missing" });
    const denied = await readMailboxOasisMail(CONAUGH, {}, { env: ENV, binding: mailboxService({ listStatus: 403 }).fetcher });
    assert.equal(denied.diag, "oasis_mail_list_http_403_forbidden");
    const partial = await readMailboxOasisMail(CONAUGH, { max: 3 }, { env: ENV, binding: mailboxService({ failRaw: 1000004 }).fetcher });
    assert.equal(partial.diag, "ok_2_skipped_1");
    assert.deepEqual(await readMailboxOasisMail("team@oasisai.work", {}, { env: ENV, binding: mailboxService().fetcher }), { messages: [], diag: "oasis_mail_identity_not_served" });
  });

  await check("read-dispatch: switched on, OASIS's box connected as conaugh@ is read from OASIS Mail (HTTPS outside the Worker)", async () => {
    const { readMailbox } = await import("../lib/agents/operator-email/read-dispatch");
    const svc = mailboxService();
    const realFetch = globalThis.fetch;
    Object.assign(process.env, ENV);
    globalThis.fetch = svc.fetch as typeof fetch;
    userBundles = { gmail_imap: { address: CONAUGH, app_password: "abcdefghijklmnop" } };
    try {
      const read = await readMailbox(OASIS_TENANT, "u1", "work", { query: "after:1796000000 -in:chats", max: 40 });
      assert.equal(read.diag, "ok_5");
      assert.ok(svc.calls.length > 0 && svc.calls.every((c) => c.url.origin === "https://mail.oasisai.work"));
      assert.equal(read.messages[0].id, "<client-1000001@example.test>", "an app-password box keeps imap-read's ids, so nothing is ingested twice");
      assert.equal(read.messages[0].threadId, "4611686018427387001");
    } finally {
      globalThis.fetch = realFetch;
      userBundles = {};
      for (const k of Object.keys(ENV)) delete process.env[k];
    }
  });

  console.log(`oasis-mail: ${passed} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
