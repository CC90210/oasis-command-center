/**
 * lib/email/oasis-mail.ts — the Command Center's client for OASIS Mail, our own
 * mailbox service at mail.oasisai.work (repo CC90210/oasis-mail; the contract
 * is its docs/INTEGRATION.md §2, "Service API v1").
 *
 * WHY (2026-12-03). oasisai.work's mail moved from Google Workspace to OASIS
 * Mail. The Command Center still sent OASIS's person-written mail through Gmail
 * SMTP (so the Sent copies stayed in a Workspace that is about to be cancelled)
 * and its operator-email agent still read Gmail, which receives nothing new
 * after the cutover. This module is the one place that speaks the service API:
 * lib/email/oasis-mail-transport.ts sends through it, the operator-email agent
 * reads through it (lib/agents/operator-email/oasis-mail-read.ts), and the
 * health runner probes it (lib/health/oasis-mail-checks.ts).
 *
 * THE SWITCH. Nothing here is used until OASIS_MAIL_TRANSPORT is "oasis-mail".
 * Any other value, or none, keeps every path exactly as it was (Gmail).
 *
 * THE TOKEN is the Worker secret OASIS_MAIL_TOKEN: OASIS Mail's service token
 * "occ" (scopes send + read, mailboxes conaugh@ and support@). It is only ever
 * sent as a Bearer header and never logged.
 *
 * THE ROUTE. The Worker's OASIS_MAIL service binding (wrangler.jsonc, Worker
 * "oasis-mail", same account) when it exists, else HTTPS to OASIS_MAIL_URL
 * (default https://mail.oasisai.work). Clients are configured with the origin
 * only and append /api/service/v1, as the contract says.
 *
 * EXACTLY ONCE. Every send carries an Idempotency-Key derived from the logical
 * send (never from the bytes alone). A timeout or a 5xx means the outcome is
 * unknown: this module never reports that as a refusal, never retries with a
 * new key and never hands the message to another transport. It asks
 * GET /sends/{key}, the service's own record, and acts on the answer:
 *   sent       -> sent (the message id the recipient saw comes back);
 *   failed     -> refused, nothing went out;
 *   404        -> never received (code no_such_send; any other 404 proves
 *                 nothing): ONE fresh attempt with the SAME key, which is
 *                 safe however the first request ends (a repeated key returns
 *                 the first result and sends nothing). If the first request
 *                 went unanswered, it may still arrive, so after that only
 *                 "sent" is final and a refusal of the retry is held;
 *   in_flight  -> asked again shortly, within a budget; still in flight after
 *                 it, or the record cannot be read -> "unknown", which callers
 *                 hold as delivery_unknown (the state the dashboard queue,
 *                 the lead email route and the funnel already have).
 */
import "server-only";

export const OASIS_MAIL_TRANSPORT_ENV = "OASIS_MAIL_TRANSPORT";
export const OASIS_MAIL_TRANSPORT_ON = "oasis-mail";
export const OASIS_MAIL_TOKEN_ENV = "OASIS_MAIL_TOKEN";
export const OASIS_MAIL_URL_ENV = "OASIS_MAIL_URL";
export const OASIS_MAIL_DEFAULT_ORIGIN = "https://mail.oasisai.work";
/** The service binding's name in wrangler.jsonc (to the Worker "oasis-mail"). */
export const OASIS_MAIL_BINDING = "OASIS_MAIL";
export const OASIS_MAIL_API_BASE = "/api/service/v1";

/**
 * The OASIS mailboxes OASIS Mail serves, and the only ones this Worker sends
 * as or reads through it. The "occ" token's allowlist is the same two
 * (oasis-mail docs/OPERATIONS.md, service tokens); the health check says so
 * when they drift apart.
 */
export const OASIS_MAIL_IDENTITIES: readonly string[] = ["conaugh@oasisai.work", "support@oasisai.work"];

/** Contract limits (INTEGRATION.md §2): checked here so an oversized send is refused before anything leaves. */
export const OASIS_MAIL_MAX_RECIPIENTS = 50;
export const OASIS_MAIL_MAX_SEND_BYTES = 25 * 1024 * 1024;

type Env = Record<string, string | undefined>;

/** Is OASIS's mail switched over to OASIS Mail? Off unless the switch says exactly "oasis-mail". */
export function oasisMailSelected(env: Env = process.env): boolean {
  return (env[OASIS_MAIL_TRANSPORT_ENV] ?? "").trim().toLowerCase() === OASIS_MAIL_TRANSPORT_ON;
}

/** Is this one of the OASIS mailboxes OASIS Mail serves (case and spaces ignored)? */
export function isOasisMailIdentity(address: unknown): address is string {
  return typeof address === "string" && OASIS_MAIL_IDENTITIES.includes(address.trim().toLowerCase());
}

/** Anything with a fetch(Request): the service binding, or global fetch. */
export type OasisMailFetcher = { fetch(request: Request): Promise<Response> };

export type OasisMailClient = {
  fetcher: OasisMailFetcher;
  origin: string;
  token: string;
  via: "binding" | "https";
};

export type OasisMailClientResolution =
  | { ok: true; client: OasisMailClient }
  | { ok: false; reason: "token_missing" | "bad_url" };

/** The Worker's OASIS_MAIL service binding; null outside the Worker (local dev, tests) or where it is not bound. */
export async function oasisMailBinding(): Promise<OasisMailFetcher | null> {
  try {
    const mod = await import("@opennextjs/cloudflare");
    const env = mod.getCloudflareContext().env as unknown as Record<string, unknown>;
    const candidate = env[OASIS_MAIL_BINDING] as Partial<OasisMailFetcher> | null | undefined;
    if (!candidate || typeof candidate.fetch !== "function") return null;
    const binding = candidate as OasisMailFetcher;
    // Keep the binding as the receiver: a detached fetch loses it.
    return { fetch: (request) => binding.fetch(request) };
  } catch {
    return null;
  }
}

function originFrom(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return OASIS_MAIL_DEFAULT_ORIGIN;
  try {
    const url = new URL(value);
    // The token travels in a header: never over plain HTTP, never to a URL carrying credentials.
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The client this Worker uses, or why there is none. `binding` is injected by
 * tests (null = "not bound"); the Worker's own is looked up otherwise.
 */
export async function resolveOasisMailClient(
  deps: { env?: Env; binding?: OasisMailFetcher | null } = {},
): Promise<OasisMailClientResolution> {
  const env = deps.env ?? process.env;
  const token = (env[OASIS_MAIL_TOKEN_ENV] ?? "").trim();
  if (!token) return { ok: false, reason: "token_missing" };
  const origin = originFrom(env[OASIS_MAIL_URL_ENV]);
  if (!origin) return { ok: false, reason: "bad_url" };
  const binding = "binding" in deps ? (deps.binding ?? null) : await oasisMailBinding();
  if (binding) return { ok: true, client: { fetcher: binding, origin, token, via: "binding" } };
  // Global fetch resolved at call time, not captured here.
  return { ok: true, client: { fetcher: { fetch: (request) => fetch(request) }, origin, token, via: "https" } };
}

/** A request that got no answer at all: it timed out, or the connection failed. It may still have arrived. */
export class OasisMailNoAnswer extends Error {
  readonly kind: "timeout" | "network";
  constructor(kind: "timeout" | "network", message: string) {
    super(message);
    this.name = "OasisMailNoAnswer";
    this.kind = kind;
  }
}

type Answer = { status: number; headers: Headers; bytes: Uint8Array };

/**
 * One call with a hard deadline that covers reading the body too. A fetcher
 * that ignores the abort signal still cannot hold the caller past it.
 */
async function call(
  client: OasisMailClient,
  method: "GET" | "POST",
  path: string,
  init: { headers?: Record<string, string>; body?: Uint8Array; timeoutMs: number },
): Promise<Answer> {
  const controller = new AbortController();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${client.token}`);
  const request = new Request(`${client.origin}${OASIS_MAIL_API_BASE}${path}`, {
    method,
    headers,
    // A view of the composed message, not a copy: a 25 MiB send stays one allocation.
    ...(init.body ? { body: init.body as unknown as BodyInit } : {}),
    signal: controller.signal,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new OasisMailNoAnswer("timeout", `no answer from OASIS Mail within ${init.timeoutMs} ms (${method} ${path.split("?")[0]})`));
    }, Math.max(1, init.timeoutMs));
  });
  const exchange = (async (): Promise<Answer> => {
    const response = await client.fetcher.fetch(request);
    return { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) };
  })();
  try {
    return await Promise.race([exchange, deadline]);
  } catch (error) {
    if (error instanceof OasisMailNoAnswer) throw error;
    throw new OasisMailNoAnswer("network", `OASIS Mail unreachable (${error instanceof Error ? error.name : "error"})`);
  } finally {
    clearTimeout(timer);
    // A late rejection of the abandoned exchange must not surface as unhandled.
    exchange.catch(() => undefined);
  }
}

function json(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A service code fit for a log line or an error string: the contract's snake_case codes, nothing else. */
function safeCode(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_.-]{1,64}$/i.test(value) ? value : "";
}

/** `{"error":{"code":"…"}}`, the contract's error body; "" when absent or odd. */
function errorCode(bytes: Uint8Array): string {
  const body = json(bytes);
  const error = body?.error;
  return error && typeof error === "object" ? safeCode((error as Record<string, unknown>).code) : "";
}

/** Retry-After in ms (seconds or an HTTP date); 0 when absent or unreadable. */
function retryAfterMs(headers: Headers, now: number): number {
  const raw = (headers.get("retry-after") ?? "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}

export type OasisMailSent = { uid: number; msgId: string; threadId: string; messageId: string };

function sentFrom(value: Record<string, unknown> | null): OasisMailSent | null {
  if (!value) return null;
  const messageId = typeof value.message_id === "string" ? value.message_id.trim() : "";
  const uid = typeof value.uid === "number" ? value.uid : Number(value.uid);
  if (!messageId || !Number.isFinite(uid)) return null;
  return { uid, msgId: String(value.msg_id ?? ""), threadId: String(value.thread_id ?? ""), messageId };
}

/**
 * What became of one send.
 *   sent     the service sent it (`reconciled`: learned from GET /sends after the answer was lost);
 *   refused  nothing went out (a 4xx, or the service's record says failed / never received);
 *   unknown  it may have gone out: hold it, never send it again another way.
 */
export type OasisMailSendOutcome =
  | ({ status: "sent"; reconciled: boolean } & OasisMailSent)
  | { status: "refused"; code: string; httpStatus: number | null; retryAfterS?: number }
  | { status: "unknown"; code: string };

export type OasisMailSendOptions = {
  /** One POST, body upload and answer included. */
  postTimeoutMs?: number;
  /** One GET /sends/{key}. */
  lookupTimeoutMs?: number;
  /** How long an unknown outcome is asked about before it is held. */
  reconcileBudgetMs?: number;
  /** A 429 asking for a longer wait than this is reported, not waited out. */
  maxRetryAfterWaitMs?: number;
  /** Waits between GET /sends polls while the send is in flight. */
  pollIntervalsMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const DEFAULTS = {
  postTimeoutMs: 20_000,
  lookupTimeoutMs: 5_000,
  reconcileBudgetMs: 10_000,
  maxRetryAfterWaitMs: 5_000,
  pollIntervalsMs: [500, 1_000, 2_000] as readonly number[],
};

/** At most two POSTs per logical send: the first, and one fresh attempt with the same key. */
const MAX_POSTS = 2;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Lookup =
  | { state: "sent"; sent: OasisMailSent }
  | { state: "failed"; code: string }
  | { state: "not_received" }
  | { state: "in_flight" }
  | { state: "lookup_failed" };

/** GET /sends/{key} until it settles or the budget runs out. */
async function lookupSend(client: OasisMailClient, key: string, o: Required<OasisMailSendOptions>): Promise<Lookup> {
  const deadline = o.now() + o.reconcileBudgetMs;
  let last: "in_flight" | "lookup_failed" = "lookup_failed";
  for (let poll = 0; ; poll++) {
    try {
      const timeoutMs = Math.max(1, Math.min(o.lookupTimeoutMs, deadline - o.now()));
      const answer = await call(client, "GET", `/sends/${key}`, { timeoutMs });
      // Only the service's own "no such send" proves the key was never received.
      // A 404 from anywhere else (a route the deployed service lacks) proves nothing.
      if (answer.status === 404 && errorCode(answer.bytes) === "no_such_send") return { state: "not_received" };
      const body = answer.status === 200 ? json(answer.bytes) : null;
      if (body?.state === "sent") {
        const sent = sentFrom(body);
        if (sent) return { state: "sent", sent };
        last = "lookup_failed";
      } else if (body?.state === "failed") {
        return { state: "failed", code: safeCode(body.code) || "failed" };
      } else if (body?.state === "in_flight") {
        last = "in_flight";
      } else {
        // 401/403/429/5xx or an odd body: the record cannot be read right now.
        last = "lookup_failed";
      }
    } catch {
      last = "lookup_failed";
    }
    const wait = o.pollIntervalsMs[Math.min(poll, o.pollIntervalsMs.length - 1)] ?? 1_000;
    if (o.now() + wait >= deadline) return { state: last };
    await o.sleep(wait);
  }
}

/**
 * POST /send-raw: one complete RFC 5322 message, delivered to exactly `rcpt`
 * (Bcc recipients appear only there), stored in `from`'s Sent. Never throws.
 */
export async function oasisMailSendRaw(
  client: OasisMailClient,
  input: { from: string; rcpt: readonly string[]; raw: Uint8Array; idempotencyKey: string },
  options: OasisMailSendOptions = {},
): Promise<OasisMailSendOutcome> {
  const o: Required<OasisMailSendOptions> = {
    postTimeoutMs: options.postTimeoutMs ?? DEFAULTS.postTimeoutMs,
    lookupTimeoutMs: options.lookupTimeoutMs ?? DEFAULTS.lookupTimeoutMs,
    reconcileBudgetMs: options.reconcileBudgetMs ?? DEFAULTS.reconcileBudgetMs,
    maxRetryAfterWaitMs: options.maxRetryAfterWaitMs ?? DEFAULTS.maxRetryAfterWaitMs,
    pollIntervalsMs: options.pollIntervalsMs?.length ? options.pollIntervalsMs : DEFAULTS.pollIntervalsMs,
    sleep: options.sleep ?? realSleep,
    now: options.now ?? Date.now,
  };
  const refuse = (code: string, httpStatus: number | null = null): OasisMailSendOutcome => ({ status: "refused", code, httpStatus });
  const key = input.idempotencyKey;
  // Checked before anything leaves, so these refusals are certain.
  if (!/^[0-9a-f]{64}$/.test(key)) return refuse("invalid_idempotency_key");
  const from = input.from.trim().toLowerCase();
  if (!isOasisMailIdentity(from)) return refuse("from_not_allowed");
  const rcpt = input.rcpt.map((a) => a.trim()).filter(Boolean);
  if (!rcpt.length || rcpt.some((a) => /[\s,]/.test(a))) return refuse("invalid_message");
  if (rcpt.length > OASIS_MAIL_MAX_RECIPIENTS) return refuse("too_many_recipients");
  if (input.raw.byteLength > OASIS_MAIL_MAX_SEND_BYTES) return refuse("too_large");

  const path = `/send-raw?${new URLSearchParams({ from, rcpt: rcpt.join(",") }).toString()}`;
  // True once a POST of ours went unanswered: it may still reach the service,
  // so "never received" no longer proves nothing will be sent.
  let unanswered = false;
  // True once such a POST was also unknown to the service when asked: it may
  // still arrive and send, so from then on only "sent" is final, and anything
  // the retry is refused with is held instead of reported as nothing sent.
  let unaccounted = false;
  const settle = (outcome: OasisMailSendOutcome): OasisMailSendOutcome =>
    unaccounted && outcome.status === "refused" ? { status: "unknown", code: `${outcome.code}_after_unanswered_request` } : outcome;
  for (let posts = 1; ; posts++) {
    let answer: Answer | null = null;
    try {
      answer = await call(client, "POST", path, {
        headers: { "content-type": "message/rfc822", "idempotency-key": key },
        body: input.raw,
        timeoutMs: o.postTimeoutMs,
      });
    } catch {
      unanswered = true;
    }
    if (answer) {
      if (answer.status >= 200 && answer.status < 300) {
        const sent = sentFrom(json(answer.bytes));
        if (sent) return { status: "sent", reconciled: false, ...sent };
        // Accepted, but the answer is unreadable: the record below says what it was.
      } else if (answer.status === 429) {
        // "Not processed": waiting it out and asking again with the same key is safe.
        const wait = retryAfterMs(answer.headers, o.now());
        if (posts < MAX_POSTS && wait <= o.maxRetryAfterWaitMs) {
          await o.sleep(wait);
          continue;
        }
        return settle({ status: "refused", code: "rate_limited", httpStatus: 429, retryAfterS: Math.ceil(wait / 1000) });
      } else if (answer.status !== 408 && answer.status !== 409 && answer.status < 500) {
        // 400/401/403/404/413/422: refused, nothing went out. 422 names why.
        return settle(refuse(errorCode(answer.bytes) || `http_${answer.status}`, answer.status));
      }
      // 408, 409 (this key is in flight), 5xx: the outcome is unknown.
    }

    const verdict = await lookupSend(client, key, o);
    if (verdict.state === "sent") return { status: "sent", reconciled: true, ...verdict.sent };
    if (verdict.state === "failed") return settle(refuse(verdict.code));
    if (verdict.state === "not_received") {
      // A fresh attempt is safe, and with the same key it stays safe even if
      // the first request turns up late: one of the two sends, the other
      // returns its result or 409.
      if (posts < MAX_POSTS) {
        if (unanswered) unaccounted = true;
        continue;
      }
      return unanswered ? { status: "unknown", code: "not_received_request_unanswered" } : refuse("not_received");
    }
    return { status: "unknown", code: verdict.state === "in_flight" ? "in_flight" : "lookup_failed" };
  }
}

export type OasisMailHealth =
  | { ok: true; version: string; identities: string[] }
  | { ok: false; reason: string };

/** GET /health: the service answers and lists this token's mailboxes. Never throws. */
export async function oasisMailHealth(client: OasisMailClient, opts: { timeoutMs?: number } = {}): Promise<OasisMailHealth> {
  try {
    const answer = await call(client, "GET", "/health", { timeoutMs: opts.timeoutMs ?? 5_000 });
    if (answer.status !== 200) {
      const code = errorCode(answer.bytes);
      return { ok: false, reason: `http_${answer.status}${code ? `_${code}` : ""}` };
    }
    const body = json(answer.bytes);
    if (!body || body.ok !== true || !Array.isArray(body.identities)) return { ok: false, reason: "bad_shape" };
    const identities = body.identities.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase());
    return { ok: true, version: typeof body.version === "string" ? body.version.slice(0, 64) : "", identities };
  } catch (error) {
    return { ok: false, reason: error instanceof OasisMailNoAnswer ? error.kind : "error" };
  }
}

/** One message as GET /mailboxes/{identity}/messages lists it (the contract's "message item"). */
export type OasisMailItem = {
  uid: number;
  msgId: string;
  threadId: string;
  labels: string[];
  seen: boolean;
  internalDate: number;
  size: number;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  messageId: string;
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function itemFrom(v: unknown): OasisMailItem | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const uid = typeof r.uid === "number" ? r.uid : Number(r.uid);
  if (!Number.isInteger(uid) || uid < 0) return null;
  return {
    uid,
    msgId: String(r.msg_id ?? ""),
    threadId: String(r.thread_id ?? ""),
    labels: strings(r.labels),
    seen: r.seen === true,
    internalDate: Number(r.internal_date) || 0,
    size: Number(r.size) || 0,
    from: typeof r.from === "string" ? r.from : "",
    to: strings(r.to),
    cc: strings(r.cc),
    subject: typeof r.subject === "string" ? r.subject : "",
    messageId: typeof r.message_id === "string" ? r.message_id : "",
  };
}

/**
 * GET /mailboxes/{identity}/messages: one page, uid ascending. `uidsOnly` asks
 * for `fields=uid` (items are then `{uid}` and the rest is blank). Never throws.
 */
export async function oasisMailListMessages(
  client: OasisMailClient,
  identity: string,
  query: { mailbox?: string; sinceMs?: number; uidMin?: number; limit?: number; pageToken?: string | null; uidsOnly?: boolean },
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; messages: OasisMailItem[]; nextPageToken: string | null } | { ok: false; reason: string }> {
  if (!isOasisMailIdentity(identity)) return { ok: false, reason: "identity_not_served" };
  const params = new URLSearchParams({ mailbox: query.mailbox ?? "INBOX" });
  if (query.sinceMs !== undefined && Number.isFinite(query.sinceMs)) params.set("since_ms", String(Math.max(0, Math.floor(query.sinceMs))));
  // uid_min is inclusive (INTEGRATION.md §2): a cursor reader passes its last uid + 1.
  if (query.uidMin !== undefined && Number.isInteger(query.uidMin) && query.uidMin >= 0) params.set("uid_min", String(query.uidMin));
  params.set("limit", String(Math.min(500, Math.max(1, Math.floor(query.limit ?? 500)))));
  if (query.uidsOnly) params.set("fields", "uid");
  if (query.pageToken) params.set("page_token", query.pageToken);
  try {
    const answer = await call(client, "GET", `/mailboxes/${identity.trim().toLowerCase()}/messages?${params.toString()}`, {
      timeoutMs: opts.timeoutMs ?? 15_000,
    });
    if (answer.status !== 200) {
      const code = errorCode(answer.bytes);
      return { ok: false, reason: `http_${answer.status}${code ? `_${code}` : ""}` };
    }
    const body = json(answer.bytes);
    if (!body || !Array.isArray(body.messages)) return { ok: false, reason: "bad_shape" };
    const messages = body.messages.map(itemFrom).filter((m): m is OasisMailItem => m !== null);
    const next = typeof body.next_page_token === "string" && body.next_page_token ? body.next_page_token : null;
    return { ok: true, messages, nextPageToken: next };
  } catch (error) {
    return { ok: false, reason: error instanceof OasisMailNoAnswer ? error.kind : "error" };
  }
}

/**
 * GET /mailboxes/{identity}/status?mailbox=ALL: the newest uid (uid_max) and the
 * mailbox's uidvalidity, so a cursor reader can start "from now". Never throws.
 */
export async function oasisMailStatus(
  client: OasisMailClient,
  identity: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; uidMax: number; uidValidity: number } | { ok: false; reason: string }> {
  if (!isOasisMailIdentity(identity)) return { ok: false, reason: "identity_not_served" };
  try {
    const answer = await call(client, "GET", `/mailboxes/${identity.trim().toLowerCase()}/status?mailbox=ALL`, {
      timeoutMs: opts.timeoutMs ?? 10_000,
    });
    if (answer.status !== 200) {
      const code = errorCode(answer.bytes);
      return { ok: false, reason: `http_${answer.status}${code ? `_${code}` : ""}` };
    }
    const body = json(answer.bytes);
    const uidMax = Number(body?.uid_max);
    const uidValidity = Number(body?.uidvalidity);
    if (!Number.isInteger(uidMax) || uidMax < 0) return { ok: false, reason: "bad_shape" };
    return { ok: true, uidMax, uidValidity: Number.isInteger(uidValidity) ? uidValidity : 0 };
  } catch (error) {
    return { ok: false, reason: error instanceof OasisMailNoAnswer ? error.kind : "error" };
  }
}

/** POST /mailboxes/{identity}/messages/lookup by uid (≤ 200): unknown uids are simply absent. Never throws. */
export async function oasisMailLookup(
  client: OasisMailClient,
  identity: string,
  uids: readonly number[],
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; messages: OasisMailItem[] } | { ok: false; reason: string }> {
  if (!isOasisMailIdentity(identity)) return { ok: false, reason: "identity_not_served" };
  const wanted = [...new Set(uids.filter((u) => Number.isInteger(u) && u >= 0))].slice(0, 200);
  if (!wanted.length) return { ok: true, messages: [] };
  try {
    const answer = await call(client, "POST", `/mailboxes/${identity.trim().toLowerCase()}/messages/lookup`, {
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify({ uids: wanted })),
      timeoutMs: opts.timeoutMs ?? 15_000,
    });
    if (answer.status !== 200) {
      const code = errorCode(answer.bytes);
      return { ok: false, reason: `http_${answer.status}${code ? `_${code}` : ""}` };
    }
    const body = json(answer.bytes);
    if (!body || !Array.isArray(body.messages)) return { ok: false, reason: "bad_shape" };
    return { ok: true, messages: body.messages.map(itemFrom).filter((m): m is OasisMailItem => m !== null) };
  } catch (error) {
    return { ok: false, reason: error instanceof OasisMailNoAnswer ? error.kind : "error" };
  }
}

/**
 * GET /mailboxes/{identity}/messages/{uid}/raw, the exact bytes received. With
 * `maxBytes`, only that much is asked for (Range); `partial` says the message
 * is longer. Never throws.
 */
export async function oasisMailRaw(
  client: OasisMailClient,
  identity: string,
  uid: number,
  opts: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<{ ok: true; bytes: Uint8Array; partial: boolean } | { ok: false; reason: string }> {
  if (!isOasisMailIdentity(identity)) return { ok: false, reason: "identity_not_served" };
  if (!Number.isInteger(uid) || uid < 0) return { ok: false, reason: "bad_uid" };
  const headers: Record<string, string> = {};
  if (opts.maxBytes && opts.maxBytes > 0) headers.range = `bytes=0-${opts.maxBytes - 1}`;
  try {
    const answer = await call(client, "GET", `/mailboxes/${identity.trim().toLowerCase()}/messages/${uid}/raw`, {
      headers,
      timeoutMs: opts.timeoutMs ?? 15_000,
    });
    if (answer.status !== 200 && answer.status !== 206) {
      const code = errorCode(answer.bytes);
      return { ok: false, reason: `http_${answer.status}${code ? `_${code}` : ""}` };
    }
    // "bytes 0-524287/1048576": the total after the slash says whether more exists.
    const total = /\/(\d+)\s*$/.exec(answer.headers.get("content-range") ?? "");
    const fullLength = total ? Number(total[1]) : answer.bytes.byteLength;
    const bytes = opts.maxBytes && answer.bytes.byteLength > opts.maxBytes ? answer.bytes.subarray(0, opts.maxBytes) : answer.bytes;
    return { ok: true, bytes, partial: bytes.byteLength < fullLength };
  } catch (error) {
    return { ok: false, reason: error instanceof OasisMailNoAnswer ? error.kind : "error" };
  }
}
