/**
 * tests/desk-work-log.test.ts - the Chief of Staff work log (lib/os/desk/work-log.ts).
 *
 * WHY (2026-11-27). CC asked the Telegram bot "what has been done today?" at the
 * end of his Blyss day and got OASIS's pipeline counts and October's past-due
 * follow-ups. The day's work is in work_log (written by Bravo's sessions) and in
 * Bravo's session updates (notification_log). What must hold:
 *   - the window is Toronto calendar days, right across a DST change;
 *   - every OPEN needs_you item comes back whatever its day; nothing else from
 *     outside the window does;
 *   - Blyss first, then Olivet, Fleet, Other; inside a project needs_you, done,
 *     commits, next;
 *   - only Bravo's session updates (not the morning brief or the email engine);
 *   - the result fits the desk's cap, the oldest commits giving way first;
 *   - a missing or broken table is a note, never a throw, and the rest still comes back;
 *   - no id, source or commit hash reaches the model.
 *
 * A fake client returns every row whatever the SQL says, so these prove the code's
 * own filters; one real libSQL database proves the SQL runs and is tenant-scoped.
 * Run: node --conditions=react-server --import tsx tests/desk-work-log.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { readWorkLog, torontoDayStartUtc, workLogDays, workLogSummary, WORK_LOG_MAX_ITEMS, type WorkLogResult } from "../lib/os/desk/work-log";

const OASIS = "ef8d389e-3f15-43f2-ae00-3660f69a1452";
const OTHER = "b2b2b2b2-0000-4000-8000-0000000000b2";

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL  ${name}\n        ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 6).join("\n        ") : String(err)}`);
  }
}

type Row = Record<string, unknown>;
type Call = { table: string; sql: string; args: unknown[] };

/** A client that returns every row of a table whatever the SQL says; an Error is thrown instead. */
function fakeDb(tables: { work_log?: Row[] | Error; notification_log?: Row[] | Error }) {
  const calls: Call[] = [];
  const db = {
    execute: async (query: { sql: string; args: unknown[] }) => {
      const table = /FROM (\w+)/.exec(query.sql)?.[1] ?? "";
      calls.push({ table, sql: query.sql, args: query.args });
      const rows = tables[table as keyof typeof tables];
      if (rows instanceof Error) throw rows;
      if (!rows) throw new Error(`SQLITE_ERROR: no such table: ${table}`);
      return { rows };
    },
  };
  return { db: db as never, calls };
}

let n = 0;
const item = (kind: string, day: string, title: string, extra: Row = {}): Row => ({
  id: `wl-${++n}`, tenant_id: OASIS, day, project: "blyss", kind, title, detail: null, status: "open",
  source: kind === "commit" ? `commit:blyss-hub@${"ab12cd34ef56".slice(0, 12)}${n}` : "session:2026-11-01", created_at: `${day}T15:00:00.000000+00:00`, ...extra,
});
const update = (createdAt: string, title: string, extra: Row = {}): Row => ({
  id: `nl-${++n}`, agent: "bravo", category: "system", title, body: "Spark's captions now pop by default.", severity: "info",
  bridge: "bravo", delivered: 1, detail: null, source: "BRAVO-PC:state_sync.py", created_at: createdAt, ...extra,
});

const items = (r: WorkLogResult) => r.projects.flatMap((g) => [...(g.needs_you ?? []), ...(g.done ?? []), ...(g.commits ?? []), ...(g.next ?? [])]);

// 2026-11-01 is the fall-back Sunday (02:00 EDT -> 01:00 EST); 2026-03-08 springs forward.
const FALL_BACK_NIGHT = Date.parse("2026-11-02T04:30:00Z"); // 23:30 EST on Nov 1
const SPRING_MORNING = Date.parse("2026-03-09T04:30:00Z"); // 00:30 EDT on Mar 9

async function main(): Promise<void> {
  console.log("desk work log:");

  await check("windows are Toronto calendar days, right across both DST changes (never now minus 24 hours)", () => {
    // 24 hours before 23:30 EST on Nov 1 is 00:30 EDT on Nov 1: the same day again.
    assert.deepEqual(workLogDays("today", FALL_BACK_NIGHT), { from: "2026-11-01", to: "2026-11-01" });
    assert.deepEqual(workLogDays("yesterday", FALL_BACK_NIGHT), { from: "2026-10-31", to: "2026-10-31" });
    assert.deepEqual(workLogDays("week", FALL_BACK_NIGHT), { from: "2026-10-26", to: "2026-11-01" });
    // 24 hours before 00:30 EDT on Mar 9 is 23:30 EST on Mar 7: a day skipped.
    assert.deepEqual(workLogDays("yesterday", SPRING_MORNING), { from: "2026-03-08", to: "2026-03-08" });
    assert.deepEqual(workLogDays("week", SPRING_MORNING), { from: "2026-03-03", to: "2026-03-09" });
    // UTC has already moved on; Toronto has not.
    assert.deepEqual(workLogDays("today", Date.parse("2026-11-29T03:59:00Z")), { from: "2026-11-28", to: "2026-11-28" });
    // A Toronto day starts at 04:00 UTC in EDT and 05:00 UTC in EST, the change days included.
    assert.equal(torontoDayStartUtc("2026-11-01"), "2026-11-01T04:00:00", "fall-back day: midnight is still EDT");
    assert.equal(torontoDayStartUtc("2026-11-02"), "2026-11-02T05:00:00");
    assert.equal(torontoDayStartUtc("2026-03-08"), "2026-03-08T05:00:00", "spring-forward day: midnight is still EST");
    assert.equal(torontoDayStartUtc("2026-03-09"), "2026-03-09T04:00:00");
  });

  await check("yesterday on the fall-back night: that day's items and updates, every open needs_you, nothing else", async () => {
    const f = fakeDb({
      work_log: [
        item("done", "2026-10-31", "Popup preview shipped"),
        item("done", "2026-11-01", "Today's work is not yesterday's"),
        item("done", "2026-10-30", "The day before is out"),
        item("needs_you", "2026-10-01", "Paste the Klaviyo key", { project: "blyss" }),
        item("needs_you", "2026-10-02", "Already handled", { status: "resolved" }),
        item("next", "2026-10-03", "An old next step stays out"),
      ],
      notification_log: [
        update("2026-11-01T03:50:00.123456+00:00", "Bravo update, Spark's captions"), // 23:50 EDT Oct 31: in
        update("2026-10-31T13:05:00Z", "Bravo update · Blyss Hub bug sweep"), // send_update.py's own format: in
        update("2026-11-01T04:10:00+00:00", "Bravo update, after midnight"), // 00:10 EDT Nov 1: out
        update("2026-10-31T03:30:00Z", "Bravo update, two days ago"), // Oct 30: out
        update("2026-10-31T16:00:00Z", "Bravo update: morning brief", { source: "vps:daily_brief.py" }),
        update("2026-10-31T16:05:00Z", "Bravo update, mail", { source: "vps:email_engine.py" }),
        update("2026-10-31T16:10:00Z", "Bravo update, from Maven", { agent: "maven" }),
        update("2026-10-31T16:15:00Z", "Bravo update, an email notice", { category: "email" }),
        update("2026-10-31T16:20:00Z", "System: not a session update"),
      ],
    });
    const r = await readWorkLog(f.db, OASIS, { window: "yesterday", nowMs: FALL_BACK_NIGHT });
    assert.deepEqual(r.days, { from: "2026-10-31", to: "2026-10-31", zone: "America/Toronto" });
    const blyss = r.projects.find((g) => g.project === "Blyss")!;
    assert.deepEqual(blyss.done?.map((x) => x.title), ["Popup preview shipped"]);
    assert.deepEqual(blyss.needs_you?.map((x) => [x.title, x.day, x.status]), [["Paste the Klaviyo key", "2026-10-01", "open"]]);
    assert.equal(blyss.next, undefined, "an open next step from an older day is not in the window");
    assert.deepEqual(r.session_updates.map((u) => [u.at, u.topic]), [["2026-10-31 23:50", "Spark's captions"], ["2026-10-31 09:05", "Blyss Hub bug sweep"]]);
    assert.equal(r.notes, undefined);
    // The SQL is scoped to the workspace and asks for the same window, to the instant.
    for (const c of f.calls) assert.equal(c.args[0], OASIS, c.sql);
    assert.ok(f.calls.some((c) => c.table === "work_log" && c.args.includes("2026-10-31")));
    assert.ok(f.calls.some((c) => c.table === "notification_log" && c.args[2] === "2026-10-31T04:00:00" && c.args[3] === "2026-11-01T04:00:00"));
  });

  await check("Blyss first, then Olivet, Fleet, Other; inside a project: needs you, done, commits, next", async () => {
    const day = "2026-11-28";
    const f = fakeDb({
      work_log: [
        item("done", day, "Fleet watchdog fixed", { project: "fleet" }),
        item("next", day, "Other thing next", { project: "other" }),
        item("done", day, "Olivet checkout on the page", { project: "olivet" }),
        item("next", day, "QR page", { project: "blyss" }),
        item("commit", day, "Blyss Hub: Site popups: preview in a phone frame (#41)", { project: "blyss" }),
        item("done", day, "Popups explained", { project: "blyss", detail: "How it works first, then the numbers" }),
        item("needs_you", day, "Decide 1, 2, 3, 5 and 7 with Eric", { project: "blyss" }),
      ],
      notification_log: [],
    });
    const r = await readWorkLog(f.db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(r.window, "today");
    assert.deepEqual(r.projects.map((g) => g.project), ["Blyss", "Olivet", "Fleet", "Other"]);
    assert.deepEqual(Object.keys(r.projects[0]), ["project", "needs_you", "done", "commits", "next"]);
    assert.equal(r.projects[0].commits?.[0].title, "Blyss Hub: Site popups: preview in a phone frame", "the pull request number goes");
    assert.equal(r.projects[0].done?.[0].detail, "How it works first, then the numbers");
    const json = JSON.stringify(r);
    assert.doesNotMatch(json, /wl-\d|commit:blyss-hub@|ab12cd34|session:2026|"id"|"source"/, "no id, source or hash reaches the model");
    assert.match(r.how_to_read, /never quote a hash or an id/);
    assert.equal(workLogSummary(r), "today, 7 items, 0 updates");
  });

  await check("one project when asked, Olivet included in the query and in the code's own filter", async () => {
    const day = "2026-11-28";
    const f = fakeDb({
      work_log: [item("done", day, "Olivet guides by tier", { project: "olivet" }), item("done", day, "Blyss thing", { project: "blyss" }), item("needs_you", "2026-11-01", "Blyss key", { project: "blyss" })],
      notification_log: [],
    });
    const r = await readWorkLog(f.db, OASIS, { project: "Olivet", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(r.project, "Olivet");
    assert.deepEqual(r.projects.map((g) => g.project), ["Olivet"]);
    assert.match(r.how_to_read, /not split by project/, "the model is told the updates are not filtered");
    assert.ok(f.calls.filter((c) => c.table === "work_log").every((c) => c.args.includes("olivet")));
    const unknown = await readWorkLog(f.db, OASIS, { project: "everything", window: "fortnight", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(unknown.project, null, "an unknown project reads every project");
    assert.equal(unknown.window, "today", "an unknown window is today");
  });

  await check(`at most ${WORK_LOG_MAX_ITEMS} items: the oldest commits give way first, and what was left out is counted`, async () => {
    const rows: Row[] = [];
    for (let i = 0; i < 100; i += 1) rows.push(item("commit", "2026-11-28", `Blyss Hub: commit ${String(i).padStart(3, "0")}`, { created_at: new Date(Date.parse("2026-11-28T12:00:00Z") + i * 60_000).toISOString() }));
    for (let i = 0; i < 10; i += 1) rows.push(item("done", "2026-11-27", `Done ${i}`));
    rows.push(item("needs_you", "2026-10-01", "Open since October"));
    const r = await readWorkLog(fakeDb({ work_log: rows, notification_log: [] }).db, OASIS, { window: "week", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    const all = items(r);
    assert.equal(all.length, WORK_LOG_MAX_ITEMS);
    const commits = r.projects[0].commits!.map((c) => c.title);
    assert.equal(commits.length, WORK_LOG_MAX_ITEMS - 11);
    assert.equal(commits[0], "Blyss Hub: commit 099", "newest first");
    assert.ok(!commits.includes("Blyss Hub: commit 030"), "the oldest commits were left out");
    assert.equal(r.projects[0].done?.length, 10, "every done item stayed");
    assert.equal(r.projects[0].needs_you?.length, 1);
    assert.deepEqual(r.left_out, { commits: 31 });
  });

  await check("long items still fit the desk's cap: commits go first, then details shorten; open needs you stay", async () => {
    const long = (s: string) => `${s} ${"x".repeat(190)}`;
    const rows: Row[] = [];
    for (let i = 0; i < 60; i += 1) rows.push(item("commit", "2026-11-28", long(`Blyss Hub: commit ${i}`), { created_at: new Date(Date.parse("2026-11-28T12:00:00Z") + i * 60_000).toISOString() }));
    for (let i = 0; i < 12; i += 1) rows.push(item("done", "2026-11-28", long(`Done ${i}`), { detail: "d".repeat(600) }));
    for (let i = 0; i < 8; i += 1) rows.push(item("needs_you", "2026-11-0" + (i + 1), long(`Needs you ${i}`), { detail: "n".repeat(600) }));
    const posted = Array.from({ length: 20 }, (_, i) => update(new Date(Date.parse("2026-11-28T14:00:00Z") + i * 60_000).toISOString(), `Bravo update, part ${i}`, { body: "b".repeat(3000) }));
    const r = await readWorkLog(fakeDb({ work_log: rows, notification_log: posted }).db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z"), maxChars: 11_000 });
    assert.ok(JSON.stringify(r).length <= 11_000, String(JSON.stringify(r).length));
    assert.equal(r.projects[0].needs_you?.length, 8, "open needs-you items are the last to go");
    assert.ok((r.left_out?.commits ?? 0) > 0, JSON.stringify(r.left_out));
    assert.ok(r.session_updates.length <= 12);
  });

  await check("a missing work_log table is a note; the session updates still come back", async () => {
    const r = await readWorkLog(fakeDb({ notification_log: [update("2026-11-28T15:00:00Z", "Bravo update, Blyss popups")] }).db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.deepEqual(r.projects, []);
    assert.equal(r.session_updates.length, 1);
    assert.match(r.notes!.join(" "), /work log is not set up/);
    assert.match(r.notes!.join(" "), /never call the day empty/);
    assert.match(workLogSummary(r), /partly unread/);
  });

  await check("a failed read, a missing notification table, a throwing client or no client at all: notes, never a throw", async () => {
    const realError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      await failedReads();
    } finally {
      console.error = realError;
    }
    assert.ok(logged.some((l) => String(l[0]).includes("[os.desk.work_log] read failed")), "a real failure is still logged");
  });
  async function failedReads(): Promise<void> {
    const broken = await readWorkLog(fakeDb({ work_log: new Error("socket hang up"), notification_log: [] }).db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.match(broken.notes!.join(" "), /work log could not be read right now/);
    const noUpdates = await readWorkLog(fakeDb({ work_log: [item("done", "2026-11-28", "Shipped")] }).db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(items(noUpdates).length, 1, "the work log still comes back");
    assert.match(noUpdates.notes!.join(" "), /Session updates are not set up/);
    const throwing = { execute: () => { throw new Error("client closed"); } } as never;
    const thrown = await readWorkLog(throwing, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(thrown.notes?.length, 3);
    const none = await readWorkLog(null, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.deepEqual([none.projects, none.session_updates], [[], []]);
    assert.match(none.notes!.join(" "), /could not be read/);
  }

  /** An in-memory database with the production tables and the writers' own row shapes. */
  async function realDb() {
    const db = createClient({ url: "file::memory:" });
    // BEA database/turso_migrations/bravo__264_work_log.sql, as applied in production.
    await db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS work_log (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, day TEXT NOT NULL,
        project TEXT NOT NULL CHECK(project IN ('blyss','olivet','fleet','other')),
        kind TEXT NOT NULL CHECK(kind IN ('done','next','needs_you','commit')),
        title TEXT NOT NULL, detail TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
        source TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT,
        UNIQUE(tenant_id,source,kind,title)
      );
      CREATE INDEX IF NOT EXISTS work_log_day ON work_log(tenant_id,day);
      CREATE INDEX IF NOT EXISTS work_log_open ON work_log(tenant_id,kind,status);
    `);
    await db.executeMultiple(readFileSync(join(process.cwd(), "database/turso/bravo__254_notification_log.sql"), "utf8"));
    const insert = (r: Row) => db.execute({
      sql: "INSERT INTO work_log (id,tenant_id,day,project,kind,title,detail,status,source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      args: [String(r.id), String(r.tenant_id), String(r.day), String(r.project), String(r.kind), String(r.title), (r.detail as string | null) ?? null, String(r.status), String(r.source), String(r.created_at)],
    });
    const post = (r: Row, tenantId = OASIS) => db.execute({
      sql: "INSERT INTO notification_log (id,tenant_id,agent,category,title,body,severity,bridge,delivered,detail,source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [String(r.id), tenantId, String(r.agent), String(r.category), String(r.title), String(r.body), "info", "bravo", 1, null, String(r.source), String(r.created_at)],
    });
    return { db, insert, post };
  }

  await check("the real SQL runs on the migration's table, reads only this workspace, and agrees with the code", async () => {
    const { db, insert, post } = await realDb();
    for (const r of [
      item("done", "2026-11-25", "Creators imported", { project: "blyss" }),
      item("commit", "2026-11-24", "Olivet: checkout on the page (#12)", { project: "olivet" }),
      item("needs_you", "2026-10-15", "Turn on Email Sending for olivet.faith", { project: "olivet" }),
      item("needs_you", "2026-10-16", "Resolved long ago", { status: "resolved" }),
      item("done", "2026-11-21", "Before the week", { project: "fleet" }),
      item("done", "2026-11-25", "Another workspace's work", { tenant_id: OTHER }),
      item("needs_you", "2026-10-15", "Another workspace's open step", { tenant_id: OTHER }),
    ]) await insert(r);
    await post(update("2026-11-26T01:30:00.000000+00:00", "Bravo update, UGC Phase 1 live"));
    await post(update("2026-11-26T02:00:00Z", "Bravo update, other tenant"), OTHER);
    const r = await readWorkLog(db, OASIS, { window: "week", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.equal(r.notes, undefined, JSON.stringify(r.notes));
    assert.deepEqual(r.days, { from: "2026-11-22", to: "2026-11-28", zone: "America/Toronto" });
    assert.deepEqual(r.projects.map((g) => [g.project, items({ ...r, projects: [g] }).map((x) => x.title)]), [
      ["Blyss", ["Creators imported"]],
      ["Olivet", ["Turn on Email Sending for olivet.faith", "Olivet: checkout on the page"]],
    ]);
    assert.deepEqual(r.session_updates.map((u) => [u.at, u.topic]), [["2026-11-25 20:30", "UGC Phase 1 live"]]);
    assert.doesNotMatch(JSON.stringify(r), /Another workspace|other tenant/);
    db.close();
  });

  await check("the read limits: a busy week keeps an old open needs-you, a busy today does not crowd out yesterday, a batch's commits go oldest first", async () => {
    const { db, insert, post } = await realDb();
    // 320 items in the week, more than the items read takes, and one step open since October.
    for (let i = 0; i < 320; i += 1) await insert(item("done", "2026-11-27", `Busy item ${i}`, { source: `session:busy-${i}` }));
    await insert(item("needs_you", "2026-10-02", "Open since October", { source: "session:october" }));
    const busy = await readWorkLog(db, OASIS, { window: "week", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.deepEqual(busy.projects[0].needs_you?.map((x) => x.title), ["Open since October"], "an old open step survives a busy window");
    // 45 updates today and one yesterday: yesterday's window reads only yesterday's instants.
    for (let i = 0; i < 45; i += 1) await post(update(new Date(Date.parse("2026-11-28T14:00:00Z") + i * 60_000).toISOString(), `Bravo update, today ${i}`));
    await post(update("2026-11-27T20:00:00Z", "Bravo update, yesterday's note"));
    const yesterday = await readWorkLog(db, OASIS, { window: "yesterday", nowMs: Date.parse("2026-11-28T22:00:00Z") });
    assert.deepEqual(yesterday.session_updates.map((u) => u.topic), ["yesterday's note"]);
    db.close();

    // One commit run writes 81 commits with one created_at, newest first (git log order):
    // the one that gives way at the cap is the oldest of them, not an arbitrary one.
    const batch = await realDb();
    const stamp = "2026-11-28T18:00:00.000000+00:00";
    for (let i = 80; i >= 0; i -= 1) await batch.insert(item("commit", "2026-11-28", `Blyss Hub: commit ${String(i).padStart(2, "0")}`, { created_at: stamp, source: `commit:hub@c${i}` }));
    const capped = await readWorkLog(batch.db, OASIS, { nowMs: Date.parse("2026-11-28T22:00:00Z") });
    const titles = capped.projects[0].commits!.map((c) => c.title);
    assert.equal(titles.length, WORK_LOG_MAX_ITEMS);
    assert.equal(titles[0], "Blyss Hub: commit 80", "newest first, in the batch's own order");
    assert.ok(!titles.includes("Blyss Hub: commit 00"), "the oldest commit of the batch gave way");
    assert.deepEqual(capped.left_out, { commits: 1 });
    batch.db.close();
  });

  if (failures) {
    console.error(`desk work log: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("desk work log: all passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
