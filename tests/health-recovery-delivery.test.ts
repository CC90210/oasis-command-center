/**
 * tests/health-recovery-delivery.test.ts — a recovery nobody received is an
 * incident that never closed.
 *
 * A failure alert can afford to lose a lane. The decay ladder re-sends it, and
 * `alerting.telegram_delivery` turns a dead channel into an alert of its own.
 * A RECOVERY cannot: the runner clears `first_failed_at` and the episode is
 * over. There is no second attempt, ever.
 *
 * So the 2026-08-07 shape — @KnutRPEbot kicked from the sunbiz-ops group, every
 * send to that lane returning 403 — plays out like this if the recovery is
 * fire-and-forget:
 *
 *   1. drip check fails      → alert reaches BOTH lanes
 *   2. bot is kicked
 *   3. drip check recovers   → "RECOVERED" reaches operator, 403 on sunbiz-ops
 *   4. episode cleared       → sunbiz-ops keeps a red alert with nothing left
 *                              in the system that will ever resolve it
 *
 * The fix carries the unpaid lanes forward in `last_signature` and retries only
 * those. Retrying wholesale would be its own bug: a lane dead for days would
 * re-tell the REACHABLE audience "RECOVERED" every 15 minutes, ~96 times a day,
 * which is how people learn to mute the channel.
 *
 * `pendingRecoveryLanes` is exercised for real. The control flow around it is
 * asserted against the source, which is this file's established convention for
 * runner.ts (see tests/form-submit-failure-capture.test.ts) — the function
 * needs a live Supabase client and fifty checks to run end to end.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pendingRecoveryLanes, runHealthChecks } from "../lib/health/runner";
import { DEPLOY_CHECKS } from "../lib/health/deploy-checks";
import { evaluate } from "../lib/health/checks-core";
import { healthAlertStateKey } from "../lib/health/alert-state-key";
import { WORKER_REPORTER_OFFLINE_REASON } from "../lib/automations/worker-status";
import { WEBDEV_TENANT_ID } from "../lib/oasis-tenant";

const RUNNER = readFileSync("lib/health/runner.ts", "utf8");

// ── the marker round-trips, and cannot collide with a real signature ────────

// A live failure signature. Nothing about it may read as a pending recovery,
// or a genuine outage would be mistaken for an undelivered "all clear".
assert.equal(
  pendingRecoveryLanes("forms.submit_failures_open:failing"),
  null,
  "a real alert signature parses as a pending recovery — a live failure would be read as an all-clear",
);
assert.equal(pendingRecoveryLanes(null), null, "a cleared signature is not a pending recovery");
assert.equal(pendingRecoveryLanes(undefined), null, "a missing signature is not a pending recovery");
assert.equal(
  pendingRecoveryLanes("recovery-pending:"),
  null,
  "an empty lane list must fall back to every lane, not to none — none means silence",
);

assert.deepEqual(
  pendingRecoveryLanes("recovery-pending:sunbiz-ops"),
  ["sunbiz-ops"],
  "a single owed lane does not round-trip",
);
assert.deepEqual(
  pendingRecoveryLanes("recovery-pending:operator,sunbiz-ops"),
  ["operator", "sunbiz-ops"],
  "two owed lanes do not round-trip",
);

// The format the runner writes must be the format it reads. If these drift, a
// retry silently degrades to re-announcing to everyone, forever.
const MARKER = /const RECOVERY_PENDING = "recovery-pending:";/;
assert.match(RUNNER, MARKER, "the marker prefix moved without the parser");
assert.match(
  RUNNER,
  /last_signature: stillOwed\.length \? `\$\{RECOVERY_PENDING\}\$\{stillOwed\.join\(","\)\}` : null/,
  "the runner no longer writes the pending-lane marker the parser expects",
);

// ── the episode stays open while a lane is still owed the news ──────────────

assert.match(
  RUNNER,
  /first_failed_at: stillOwed\.length \? state\.first_failed_at : null/,
  "the episode is cleared unconditionally again — a lane that rejected the recovery can never be retried",
);
assert.doesNotMatch(
  RUNNER,
  /repeat_n: 0, first_failed_at: null,/,
  "the unconditional clear is back",
);

// ── only the lanes that did NOT accept are retried ──────────────────────────

assert.match(
  RUNNER,
  /const owed = \(pendingRecoveryLanes\(state\.last_signature\) \?\? currentLanes\)\.filter/,
  "the retry no longer narrows to the owed lanes — the reachable audience gets 'RECOVERED' every 15 minutes",
);
assert.match(
  RUNNER,
  /for \(const lane of owed\) \{/,
  "the recovery loop no longer iterates the owed lanes",
);

// ── the send result is read, not discarded ─────────────────────────────────

assert.doesNotMatch(
  RUNNER,
  /\{ lane \},\s*\)\.catch\(\(\) => undefined\);/,
  "the recovery send's result is discarded again — a rejection becomes invisible",
);
assert.match(
  RUNNER,
  /if \(!r\.ok\) stillOwed\.push\(lane\);/,
  "a rejected lane is no longer recorded as still owed",
);

// ── an undelivered recovery is recorded where the dead channel cannot hide it

assert.match(
  RUNNER,
  /reason: `could not deliver the \$\{result\.id\} recovery to \$\{stillOwed\.join\(", "\)\}`/,
  "an undelivered recovery no longer writes a telegram_delivery row",
);

// ── the alert path names the lanes that actually rejected it ───────────────

// This line read "the sunbiz-ops lane" unconditionally: the same defect as the
// rest of the branch, a lane constant standing in for a lane decision. It sent
// anyone reading the row to the wrong chat.
assert.doesNotMatch(
  RUNNER,
  /alert to the sunbiz-ops lane/,
  "the delivery-failure row hardcodes sunbiz-ops again, whichever lane actually failed",
);
assert.match(
  RUNNER,
  /could not deliver the \$\{result\.id\} alert to \$\{rejected\.join\(", "\)\}/,
  "the delivery-failure row no longer names the lanes that rejected it",
);

// ── a refused lane is recorded even when another lane accepted ──────────────

// This was `if (!sent.ok)`. With ONE lane the two conditions are the same
// sentence; with two they are not. The 2026-08-07 outage was exactly one dead
// lane while the other kept working, so `sent.ok` stayed true and the dead lane
// left no trace anywhere. The audience that heard nothing is the audience whose
// silence needs recording.
assert.doesNotMatch(
  RUNNER,
  /if \(!sent\.ok\) \{/,
  "a lane that refused is recorded again only when EVERY lane refused — a single dead lane goes untraced",
);
assert.match(
  RUNNER,
  /if \(rejected\.length\) \{/,
  "the delivery-failure row is no longer written whenever a lane refuses",
);
// "one of two lanes is down" and "the alert reached nobody" are different
// incidents with different urgency. A reader at 2am must not have to infer it.
assert.match(
  RUNNER,
  /sent\.ok[\s\S]{0,200}another lane took it[\s\S]{0,200}NO lane took it/,
  "the row no longer says whether ANY lane heard the alert",
);

// ── and something actually READS those rows ────────────────────────────────

// Three comments in runner.ts call this row the backstop that turns a dead
// channel into an alert of its own. It was not: `alerting.telegram_delivery`
// appeared in no check list, so the rows piled up in a table nobody graded. A
// guarantee asserted in a comment and enforced by nothing is worse than no
// guarantee, because it gets believed.
const DEPLOY_CHECKS_SRC = readFileSync("lib/health/deploy-checks.ts", "utf8");
assert.match(
  DEPLOY_CHECKS_SRC,
  /id: "alerting\.delivery_failures"/,
  "nothing grades the telegram_delivery rows again — the documented backstop does not exist",
);
assert.match(
  DEPLOY_CHECKS_SRC,
  /\.eq\("check_id", "alerting\.telegram_delivery"\)/,
  "the alerting check no longer reads the rows it exists to read",
);

// ── and the reader is exercised, not merely declared ───────────────────────

// The assertions above are greps: they prove the check EXISTS. That is exactly
// the weak form that let the favicon fix ship inert — every assertion about it
// was true and the thing still did nothing. So drive the real observe() and
// assert the query it actually builds.
//
// (A second copy of this stub lives in tests/extraction-queue-stalled.test.ts.
// Two copies is not yet a shared helper; a third use is when to extract it.)
function recordingDb(result: { count?: number; error?: { message: string } }) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  for (const fn of ["select", "eq", "in", "lt", "gte", "gt", "lte", "order", "limit"]) {
    builder[fn] = (...args: unknown[]) => {
      calls.push({ fn, args });
      return builder;
    };
  }
  builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return {
    db: {
      from: (table: string) => {
        calls.push({ fn: "from", args: [table] });
        return builder;
      },
    },
    calls,
  };
}

type AlertStateRow = {
  alert_key: string;
  tenant_id: string;
  last_signature: string | null;
  last_alerted_at: string | null;
  repeat_n: number | null;
  first_failed_at: string | null;
  updated_at: string;
  recent_verdicts_json?: string;
};

/** Minimal in-memory adapter that drives the runner's actual state machine. */
function tenantIsolationDb(afterUpdate?: (values: Record<string, unknown>) => void) {
  const states = new Map<string, AlertStateRow>();
  const stateReadFilters: Array<Record<string, string>> = [];
  const runRows: Array<Record<string, unknown>> = [];

  const db = {
    from(table: string) {
      if (table === "health_check_runs") {
        return {
          insert(row: Record<string, unknown>) {
            runRows.push(row);
            return Promise.resolve({ data: null, error: null });
          },
        };
      }
      if (table !== "health_alert_state") throw new Error(`unexpected table ${table}`);
      return {
        select() {
          const filters: Record<string, string> = {};
          const query = {
            eq(column: string, value: string) {
              filters[column] = value;
              return query;
            },
            async maybeSingle() {
              stateReadFilters.push({ ...filters });
              const row = states.get(filters.alert_key);
              return {
                data: row && row.tenant_id === filters.tenant_id ? { ...row } : null,
                error: null,
              };
            },
          };
          return query;
        },
        upsert(row: AlertStateRow) {
          const existing = states.get(row.alert_key);
          if (existing && existing.tenant_id !== row.tenant_id) {
            return Promise.reject(new Error("cross-tenant alert-state overwrite"));
          }
          states.set(row.alert_key, { ...existing, ...row });
          return Promise.resolve({ data: null, error: null });
        },
        update(values: Record<string, unknown>) {
          const filters: Record<string, unknown> = {};
          const query = {
            eq(column: string, value: unknown) { filters[column] = value; return query; },
            is(column: string, value: unknown) { filters[column] = value; return query; },
            async select(_columns: string) {
              const row = states.get(String(filters.alert_key));
              if (!row || !Object.entries(filters).every(([key, value]) => ((row as unknown as Record<string, unknown>)[key] ?? null) === value)) return { data: [], error: null };
              states.set(row.alert_key, { ...row, ...values } as AlertStateRow);
              afterUpdate?.(values);
              return { data: [{ alert_key: row.alert_key }], error: null };
            },
          };
          return query;
        },
      };
    },
  };

  return { db, states, stateReadFilters, runRows };
}

const TENANT = "aa04fa1f-ad6a-44b0-ac4b-2ff5d1067110";
const NOW = Date.parse("2026-09-19T12:00:00.000Z");

async function main() {
  // Real runner + route + Worker: a persisted undelivered alert and a parallel
  // component exception must not retry into a misleading successful receipt.
  for (const failedComponent of ["calendar", "department_chat"]) {
    const memory = tenantIsolationDb();
    const realRun = runHealthChecks;
    const calendarChecks: never[] = [];
    const failingCheck = { id: "synthetic.mixed", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => 1, describe: () => "fixture failed" };
    // Two-strike (2026-11-06): the previous run saw this failure once, so this
    // run is the one that confirms it and tries to page.
    const mixedKey = healthAlertStateKey(WEBDEV_TENANT_ID, failingCheck.id);
    memory.states.set(mixedKey, { alert_key: mixedKey, tenant_id: WEBDEV_TENANT_ID,
      last_signature: "unconfirmed:synthetic.mixed:failing", last_alerted_at: null, repeat_n: 0,
      first_failed_at: new Date(NOW - 15 * 60_000).toISOString(), updated_at: new Date(NOW - 15 * 60_000).toISOString() });
    let requests = 0; let sends = 0;
    const mock = (path: string, exports: object) => {
      const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- isolated route dependency seam, actual runner retained above
    const originalRunner = require("../lib/health/runner");
    mock("../lib/health/runner", { ...originalRunner, OASIS_GLOBAL_CHECKS: calendarChecks, ESTATE_WIDE_CHECKS: [failingCheck],
      runHealthChecks: async (tenant: string, opts: { checks: readonly unknown[] }) => {
        if (failedComponent === "calendar" && opts.checks === calendarChecks && requests === 1) throw new Error("fixture_calendar_exception");
        return realRun(tenant, { ...opts, checks: opts.checks as never, db: memory.db as never, nowMs: NOW,
          sendTelegramImpl: (async () => { sends++; return { ok: false, delivery: "rejected" }; }) as never });
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- preserve the real brokenSummary while injecting discovery failure
    const department = require("../lib/health/department-chat-run");
    mock("../lib/health/department-chat-run", { ...department, runDepartmentChatHealth: async () => {
      if (failedComponent === "department_chat" && requests === 1) throw new Error("fixture_discovery_exception");
      return [];
    } });
    mock("../lib/automations/cron-switches", { cronPauseGate: async () => null });
    process.env.CRON_SECRET = "health-mixed-fixture"; process.env.CRON_ATTEST_SECRET = "health-mixed-attest";
    delete require.cache[require.resolve("../app/api/cron/health-check/route")];
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- reload the route against each fixture's dependencies
    const { GET } = require("../app/api/cron/health-check/route") as typeof import("../app/api/cron/health-check/route");
    const { NextRequest } = await import("next/server");
    const worker = (await import("../workers/oasis-cc-cron/src/index")).default;
    const original = { fetch: globalThis.fetch, log: console.log, error: console.error };
    const receipts: Array<{ path: string; ok: boolean; status: string; attempts: number }> = [];
    let firstBody: { failed_alerts?: number; failed_pieces?: string[] } = {};
    try {
      console.log = () => undefined; console.error = () => undefined;
      globalThis.fetch = async (url, init) => {
        const target = new URL(String(url)); assert.equal(target.origin, "https://fixture.invalid");
        if (target.pathname === "/api/cron/runs") { receipts.push(...JSON.parse(String(init?.body)).results); return Response.json({ ok: true }); }
        if (target.pathname === "/api/cron/health-check") {
          requests++;
          const response = await GET(new NextRequest(target, { headers: init?.headers }));
          if (requests === 1) firstBody = await response.clone().json();
          return response;
        }
        return Response.json({ ok: true });
      };
      const pending: Promise<unknown>[] = [];
      await worker.scheduled({ scheduledTime: Date.parse("2026-11-01T12:15:00Z"), cron: "* * * * *" },
        { APP_ORIGIN: "https://fixture.invalid", CRON_FORWARD: "on", CRON_SECRET: process.env.CRON_SECRET, CRON_ATTEST_SECRET: process.env.CRON_ATTEST_SECRET },
        { waitUntil: promise => { pending.push(promise); } });
      await Promise.all(pending);
      assert.equal(requests, 1); assert.equal(sends, 1);
      assert.equal(firstBody.failed_alerts, 1); assert.deepEqual(firstBody.failed_pieces, [failedComponent]);
      assert.deepEqual(receipts.filter(row => row.path === "/api/cron/health-check").map(row => [row.ok, row.status, row.attempts]), [[false, "409", 1]]);
      assert.equal(memory.runRows.filter(row => row.check_id === "alerting.telegram_delivery").length, 1);
      requests++;
      const retry = await GET(new NextRequest("https://fixture.invalid/api/cron/health-check", { headers: {
        authorization: `Bearer ${process.env.CRON_SECRET}`, "x-oasis-cron-attest": process.env.CRON_ATTEST_SECRET,
      } }));
      assert.equal(retry.status, 409, "a definitive refusal remains visible instead of being hidden by decay");
      assert.equal(sends, 2, "known rejected sends remain retryable without suppressing them as delivered");
    } finally { globalThis.fetch = original.fetch; console.log = original.log; console.error = original.error; }
  }

  const alerting = DEPLOY_CHECKS.find((c) => c.id === "alerting.delivery_failures");
  assert.ok(alerting, "alerting.delivery_failures is not in DEPLOY_CHECKS — it runs nowhere");

  // A retired audience left in durable recovery state must neither be paged
  // forever nor cause the already-notified current audience to be paged again.
  {
    const tenant = "11111111-1111-4111-8111-111111111111";
    const memory = tenantIsolationDb();
    const check = { id: "synthetic.recovery", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => 0, describe: () => "recovered" };
    const key = healthAlertStateKey(tenant, check.id);
    const seed = (lanes: string) => memory.states.set(key, { alert_key: key, tenant_id: tenant,
      last_signature: `recovery-pending:${lanes}`, recent_verdicts_json: JSON.stringify(["ok", "ok"]), last_alerted_at: new Date(NOW - 60_000).toISOString(), repeat_n: 0,
      first_failed_at: new Date(NOW - 120_000).toISOString(), updated_at: new Date(NOW).toISOString() });
    const delivered: string[] = [];
    const send = async (_message: string, options: { lane: string }) => { delivered.push(options.lane); return { ok: false, delivery: "rejected" }; };
    seed("sunbiz-ops");
    let summary = await runHealthChecks(tenant, { checks: [check], db: memory.db as never, nowMs: NOW, sendTelegramImpl: send as never });
    assert.deepEqual(delivered, []); assert.equal(summary.failedAlerts, 0);
    assert.equal(memory.states.get(key)?.first_failed_at, null);
    seed("operator,sunbiz-ops");
    summary = await runHealthChecks(tenant, { checks: [check], db: memory.db as never, nowMs: NOW, sendTelegramImpl: send as never });
    assert.deepEqual(delivered, ["operator"]); assert.equal(summary.failedAlerts, 1);
    assert.equal(memory.states.get(key)?.last_signature, "recovery-pending:operator");
    assert.equal(memory.runRows.filter(row => row.check_id === "alerting.telegram_delivery").length, 1);
  }

  // The operator turning off the computer is not a recovery from a reporter
  // failure. The alert episode remains open until that computer reports again.
  {
    const tenant = "22222222-2222-4222-8222-222222222222";
    const memory = tenantIsolationDb();
    const id = "fleet.worker_status_reporter";
    const key = healthAlertStateKey(tenant, id);
    memory.states.set(key, { alert_key: key, tenant_id: tenant,
      last_signature: "fleet.worker_status_reporter:failing", last_alerted_at: new Date(NOW).toISOString(),
      repeat_n: 0, first_failed_at: new Date(NOW - 60_000).toISOString(), updated_at: new Date(NOW).toISOString() });
    let offline = true;
    const check = { id, severity: "high" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => 0,
      observeDetailed: async () => ({ observed: 0, reason: offline ? WORKER_REPORTER_OFFLINE_REASON : "none observed" }),
      describe: () => "worker reporter is healthy" };
    const messages: string[] = [];
    const send = async (message: string) => { messages.push(message); return { ok: true }; };
    const paused = await runHealthChecks(tenant, { checks: [check], db: memory.db as never,
      nowMs: NOW, sendTelegramImpl: send as never });
    assert.deepEqual(paused.recovered, []);
    assert.deepEqual(messages, []);
    assert.ok(memory.states.get(key)?.first_failed_at, "offline did not clear the failure episode");
    offline = false;
    const firstRestored = await runHealthChecks(tenant, { checks: [check], db: memory.db as never,
      nowMs: NOW + 30_000, sendTelegramImpl: send as never });
    assert.deepEqual(firstRestored.recovered, [], "one real success after offline is insufficient");
    const restored = await runHealthChecks(tenant, { checks: [check], db: memory.db as never,
      nowMs: NOW + 60_000, sendTelegramImpl: send as never });
    assert.deepEqual(restored.recovered, [id]);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /worker reporter is healthy/);
    assert.equal(memory.states.get(key)?.first_failed_at, null);
  }

  {
    const { db, calls } = recordingDb({ count: 0 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const observed = await alerting!.observe(db as any, TENANT, NOW);
    assert.equal(observed, 0, "a clean window must read as zero, not null");

    assert.deepEqual(
      calls.find((c) => c.fn === "from")?.args,
      ["health_check_runs"],
      "the alerting check reads the wrong table",
    );
    assert.ok(
      calls.some((c) => c.fn === "eq" && c.args[0] === "check_id" && c.args[1] === "alerting.telegram_delivery"),
      "the check no longer filters to the delivery-failure rows — it would count every health row ever written",
    );
    assert.equal(
      calls.some((c) => c.fn === "eq" && c.args[0] === "tenant_id"),
      false,
      "delivery is estate-wide: an OASIS Calendar page rejected by Telegram must not disappear " +
        "because the scheduler also grades SunBiz outcomes",
    );
    // Bounded, unlike the stall check. A delivery failure from last month is
    // history; this one must be able to go green once the channel is repaired,
    // or nobody will believe it when it goes red.
    const since = calls.find((c) => c.fn === "gte" && c.args[0] === "ran_at");
    assert.ok(since, "the alerting check looks back forever — it can never recover to green");
    assert.equal(
      NOW - Date.parse(since!.args[1] as string),
      6 * 3_600_000,
      "the alerting window moved off 6h",
    );
  }

  {
    const { db } = recordingDb({ error: { message: "turso unreachable" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const observed = await alerting!.observe(db as any, TENANT, NOW);
    assert.equal(observed, null, "a failed query must not read as 'no delivery failures'");
    assert.equal(
      evaluate(alerting!.id, alerting!.rule, observed, []).verdict,
      "check_broken",
      "a check that could not run must never read as ok",
    );
  }

  assert.equal(evaluate(alerting!.id, alerting!.rule, 0, []).verdict, "ok");
  assert.equal(
    evaluate(alerting!.id, alerting!.rule, 1, []).verdict,
    "failing",
    "one undelivered page is already an audience hearing nothing",
  );

  // Drive the real runner twice with the same check id in two tenants. This is
  // behavioral coverage: both alert, both retain independent state, and one
  // tenant recovering cannot close the other tenant's incident.
  {
    const tenantA = "11111111-1111-4111-8111-111111111111";
    const tenantB = "22222222-2222-4222-8222-222222222222";
    const observed = new Map([[tenantA, 1], [tenantB, 1]]);
    const deliveries: Array<{ message: string; lane: string | undefined }> = [];
    const memory = tenantIsolationDb();
    const sharedCheck = {
      id: "shared.synthetic_failure",
      severity: "critical" as const,
      lane: "operator" as const,
      rule: { kind: "must_be_zero" as const },
      observe: async (_db: unknown, tenantId: string) => observed.get(tenantId) ?? 0,
      describe: () => "synthetic failure",
    };
    const send = async (message: string, options?: { lane?: string }) => {
      deliveries.push({ message, lane: options?.lane });
      return { ok: true };
    };

    // Two runs each: the first opens an unconfirmed episode, the second pages.
    for (const at of [NOW, NOW + 5 * 60_000]) {
      for (const tenantId of [tenantA, tenantB]) {
        await runHealthChecks(tenantId, {
          nowMs: at,
          checks: [sharedCheck],
          db: memory.db as never,
          sendTelegramImpl: send as never,
        });
      }
      if (at === NOW) assert.equal(deliveries.length, 0, "a first failure is unconfirmed and pages nobody");
    }

    assert.equal(deliveries.length, 2, "each tenant's confirmed failure must page independently");
    assert.deepEqual(
      [...memory.states.keys()].sort(),
      [
        healthAlertStateKey(tenantA, sharedCheck.id),
        healthAlertStateKey(tenantB, sharedCheck.id),
      ].sort(),
      "the same check id must persist as two tenant-qualified alert episodes",
    );
    assert.ok(
      memory.stateReadFilters.some((filters) => filters.tenant_id === tenantA),
      "tenant A state read was not tenant-scoped",
    );
    assert.ok(
      memory.stateReadFilters.some((filters) => filters.tenant_id === tenantB),
      "tenant B state read was not tenant-scoped",
    );

    observed.set(tenantA, 0);
    await runHealthChecks(tenantA, { nowMs: NOW + 10 * 60_000, checks: [sharedCheck], db: memory.db as never, sendTelegramImpl: send as never });
    await runHealthChecks(tenantA, {
      nowMs: NOW + 15 * 60_000,
      checks: [sharedCheck],
      db: memory.db as never,
      sendTelegramImpl: send as never,
    });

    assert.equal(
      memory.states.get(healthAlertStateKey(tenantA, sharedCheck.id))?.first_failed_at,
      null,
      "tenant A recovery did not close tenant A's episode",
    );
    assert.notEqual(
      memory.states.get(healthAlertStateKey(tenantB, sharedCheck.id))?.first_failed_at,
      null,
      "tenant A recovery closed tenant B's episode",
    );
  }

  // TWO-STRIKE (2026-11-06): the shared calendar check failed once at 13:45Z
  // and passed at 14:00Z, and CC got FAILING then RECOVERED for a blip. A blip
  // now pages nobody and announces no recovery; a confirmed failure pages once
  // and recovers once.
  {
    const tenant = "33333333-3333-4333-8333-333333333333";
    const memory = tenantIsolationDb();
    let failing = true;
    const check = { id: "synthetic.blip", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => (failing ? 1 : 0), describe: () => "calendar proof failed" };
    const messages: string[] = [];
    const send = async (message: string) => { messages.push(message); return { ok: true }; };
    const run = (minutes: number) => runHealthChecks(tenant, { checks: [check], db: memory.db as never,
      nowMs: NOW + minutes * 60_000, sendTelegramImpl: send as never });
    const key = healthAlertStateKey(tenant, check.id);

    const blip = await run(0);
    assert.deepEqual(blip.alerted, [], "one failing run pages nobody");
    assert.match(String(memory.states.get(key)?.last_signature), /^unconfirmed:/);
    failing = false;
    const passed = await run(15);
    assert.deepEqual(passed.recovered, [], "nothing was said, so nothing recovered");
    assert.deepEqual(messages, []);
    await run(20);
    assert.equal(memory.states.get(key)?.first_failed_at, null, "two successes close the unannounced blip");

    failing = true;
    await run(30);
    const confirmed = await run(45);
    assert.deepEqual(confirmed.alerted, [check.id], "the second consecutive failure pages");
    assert.equal(messages.length, 1);
    assert.match(messages[0], /FAILING/);
    const repeat = await run(60);
    assert.deepEqual(repeat.alerted, [], "the decay ladder still holds a confirmed episode");
    failing = false;
    const firstSuccess = await run(75);
    assert.deepEqual(firstSuccess.recovered, []);
    const healed = await run(90);
    assert.deepEqual(healed.recovered, [check.id]);
    assert.equal(messages.length, 2);
    assert.match(messages[1], /RECOVERED/);
  }
  {
    const tenant = "44444444-4444-4444-8444-444444444444";
    const memory = tenantIsolationDb();
    let observed = 1;
    let attempts = 0;
    const check = { id: "synthetic.unknown_receipt", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => observed, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(tenant, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async () => { attempts++; return { ok: false, delivery: "unknown" }; }) as never });
    await run(0); await run(1);
    assert.equal(attempts, 1);
    observed = 0;
    const held = await run(2); await run(3);
    assert.equal(attempts, 1, "unknown provider acknowledgment cannot be replayed as an alert or recovery");
    assert.equal(held.failedAlerts, 1, "a new complete observation cannot hide an undelivered alert");
    assert.ok(memory.states.get(healthAlertStateKey(tenant, check.id))?.first_failed_at);
  }
  {
    const tenant = "55555555-5555-4555-8555-555555555555";
    const memory = tenantIsolationDb();
    let attempts = 0;
    let rejected = true;
    const check = { id: "synthetic.concurrent", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => 1, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(tenant, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async () => { attempts++; return rejected ? { ok: false, delivery: "rejected" } : { ok: true, delivery: "delivered" }; }) as never });
    await run(0);
    await Promise.all([run(1), run(1)]);
    assert.equal(attempts, 1, "concurrent passes cannot both claim the same health notification");
    const key = healthAlertStateKey(tenant, check.id);
    assert.equal(memory.states.get(key)?.last_alerted_at, null, "rejection must not advance delivery suppression");
    rejected = false;
    await run(2);
    assert.equal(attempts, 2, "a definitive rejection remains retryable");
    assert.ok(memory.states.get(key)?.last_alerted_at);
  }
  {
    const tenant = "66666666-6666-4666-8666-666666666666";
    let crashAfterCommit = false;
    const memory = tenantIsolationDb((values) => {
      if (crashAfterCommit && values.delivery_status === "delivered") {
        crashAfterCommit = false; throw new Error("commit acknowledgment lost");
      }
    });
    let observed = 1;
    let sends = 0;
    const check = { id: "synthetic.commit_loss", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => observed, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(tenant, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async () => ({ ok: true, delivery: "delivered", providerMessageId: ++sends })) as never });
    await run(0); crashAfterCommit = true;
    await assert.rejects(run(1), /commit acknowledgment lost/);
    await run(2); assert.equal(sends, 1, "accepted alert and suppression commit together despite lost DB acknowledgment");
    observed = 0; await run(3); crashAfterCommit = true;
    await assert.rejects(run(4), /commit acknowledgment lost/);
    await run(5); assert.equal(sends, 2, "accepted recovery and episode closure commit together");
    const row = memory.states.get(healthAlertStateKey(tenant, check.id)) as unknown as { delivery_receipts_json: string };
    assert.equal(JSON.parse(row.delivery_receipts_json).operator.providerMessageId, 2);
  }
  {
    const tenant = "77777777-7777-4777-8777-777777777777";
    const memory = tenantIsolationDb();
    let observed = 1;
    let sends = 0;
    const check = { id: "synthetic.refused_blip", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => observed, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(tenant, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async () => { sends++; return { ok: false, delivery: "rejected" }; }) as never });
    await run(0); await run(1); observed = 0; await run(2); await run(3);
    const row = memory.states.get(healthAlertStateKey(tenant, check.id)) as unknown as { delivery_status: string; first_failed_at: string | null };
    assert.equal(sends, 1); assert.equal(row.first_failed_at, null); assert.equal(row.delivery_status, "none", "a known unreceived blip closes without a permanent delivery alarm");
  }
  for (const phase of ["alert", "recovery"]) {
    let memory = tenantIsolationDb();
    let observed = 1;
    let sends = 0;
    let limited = phase === "alert";
    const check = { id: `synthetic.rate_limit.${phase}`, severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => observed, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(WEBDEV_TENANT_ID, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      deliveryNowMs: () => NOW + minute * 60_000,
      sendTelegramImpl: (async () => { sends++; return limited ? { ok: false, delivery: "rejected", retryAfterMs: 600_000 }
        : { ok: true, delivery: "delivered", providerMessageId: sends }; }) as never });
    const key = healthAlertStateKey(WEBDEV_TENANT_ID, check.id);
    await run(0); await run(1);
    if (phase === "recovery") { observed = 0; limited = true; await run(2); await run(3); }
    const start = phase === "alert" ? 1 : 3;
    const attempts = sends;
    const persisted = JSON.parse(JSON.stringify(memory.states.get(key)));
    assert.equal(persisted.delivery_retry_at, new Date(NOW + (start + 10) * 60_000).toISOString());
    memory = tenantIsolationDb(); memory.states.set(key, persisted); // Restart: only durable state survives.
    for (const minute of [start + 1, start + 2, start + 9]) {
      assert.equal((await run(minute)).failedAlerts, 1, "a backoff remains a visible delivery failure");
    }
    assert.equal(sends, attempts, "three fresh processes/checks cannot ignore Telegram's ten-minute delay");
    limited = false; await run(start + 10);
    assert.equal(sends, attempts + 1, "a confirmed refusal becomes retryable when its deadline is due");
    assert.equal((memory.states.get(key) as unknown as { delivery_retry_at: string | null }).delivery_retry_at, null);
  }
  {
    const memory = tenantIsolationDb();
    let clock = NOW;
    let sends = 0;
    const check = { id: "synthetic.slow_rate_limit", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => { clock += 20_000; return 1; }, describe: () => "synthetic" };
    const run = (minute: number) => {
      clock = NOW + minute * 60_000;
      return runHealthChecks(WEBDEV_TENANT_ID, { nowMs: clock, checks: [check], db: memory.db as never, deliveryNowMs: () => clock,
        sendTelegramImpl: (async () => { sends++; clock += 5_000; return { ok: false, delivery: "rejected", retryAfterMs: 600_000 }; }) as never });
    };
    await run(0); await run(1);
    const row = memory.states.get(healthAlertStateKey(WEBDEV_TENANT_ID, check.id)) as unknown as { delivery_retry_at: string };
    assert.equal(row.delivery_retry_at, new Date(NOW + 685_000).toISOString(), "delay starts after the slow check and response, not at run start");
    await run(11); assert.equal(sends, 1, "the old run-start deadline is too early");
    await run(12); assert.equal(sends, 2);
  }
  {
    const memory = tenantIsolationDb();
    let observed = 1;
    let sends = 0;
    const check = { id: "synthetic.auth_rejected", severity: "critical" as const, lane: "operator" as const,
      rule: { kind: "must_be_zero" as const }, observe: async () => observed, describe: () => "synthetic" };
    const run = (minute: number) => runHealthChecks(WEBDEV_TENANT_ID, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async () => { sends++; return { ok: false, delivery: "rejected", permanent: true }; }) as never });
    await run(0); await run(1); await run(2); observed = 0; await run(3); await run(4); await run(1440);
    assert.equal(sends, 1, "permanent authorization refusal requires repair, not periodic retries or recovery sends");
    assert.equal((memory.states.get(healthAlertStateKey(WEBDEV_TENANT_ID, check.id)) as unknown as { delivery_status: string }).delivery_status, "permanent_failure");
  }
  // A titled check (the automation observer's, 2026-11-29) pages under plain words and keeps
  // its id on a later line; a check with no title pages exactly as before.
  for (const title of ["Scheduled job results", undefined]) {
    const memory = tenantIsolationDb();
    let observed = 1;
    const messages: string[] = [];
    const check = { id: "automation.business_outcomes", title, severity: "critical" as const, lane: "operator" as const, rule: { kind: "must_be_zero" as const },
      observe: async () => observed,
      describe: (r: { observed: number }) => (r.observed ? "Lost run: Bravo — Hourly Cron Health Check at 20:00 UTC ended without an outcome." : "No lost or failed runs.") };
    // The observer's own workspace (TENANT above is the retired one, which the runner skips).
    const run = (minute: number) => runHealthChecks(WEBDEV_TENANT_ID, { nowMs: NOW + minute * 60_000, checks: [check], db: memory.db as never,
      sendTelegramImpl: (async (message: string) => { messages.push(message); return { ok: true, delivery: "delivered" }; }) as never });
    await run(0); await run(15);
    observed = 0; await run(30); await run(45);
    assert.equal(messages.length, 2, `${title ?? "untitled"}: one page and one recovery`);
    if (title) {
      assert.match(messages[0], /^🔴 <b>FAILING<\/b> — Scheduled job results\nLost run: Bravo — Hourly Cron Health Check at 20:00 UTC ended without an outcome\.\n<i>automation\.business_outcomes · next check in 15 min/);
      assert.equal(messages[1], "🟢 <b>RECOVERED</b> — Scheduled job results\nNo lost or failed runs.\n<i>automation.business_outcomes</i>");
    } else {
      assert.match(messages[0], /^🔴 <b>FAILING<\/b> — automation\.business_outcomes\nLost run: .+\n<i>next check in 15 min/);
      assert.equal(messages[1], "🟢 <b>RECOVERED</b> — automation.business_outcomes\nNo lost or failed runs.");
    }
  }
}
assert.match(
  DEPLOY_CHECKS_SRC,
  /id: "alerting\.delivery_failures"[\s\S]{0,900}lane: "operator"/,
  "estate delivery alerts must reach only CC's current operator lane",
);
// Production serving the wrong commit is estate-wide; it had been inheriting
// the runner's sunbiz-ops default, so an OASIS-only regression would have
// paged the client's ops channel and nobody else.
assert.match(
  DEPLOY_CHECKS_SRC,
  /id: "deploy\.prod_serves_main"[\s\S]{0,700}lane: "operator"/,
  "deploy.prod_serves_main inherits the default lane again — an estate-wide fault paging one company",
);

main().then(
  () => console.log("health-recovery-delivery: all assertions passed"),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
