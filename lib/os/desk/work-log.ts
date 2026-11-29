/**
 * lib/os/desk/work-log.ts - what the work_log desk tool reads: what got done,
 * what's next and what waits on CC, by Toronto day and project.
 *
 * WHY (CC, 2026-11-27). At the end of his Blyss day CC asked the Telegram bot
 * "what has been done today?" and Chief of Staff answered with OASIS's pipeline
 * counts, October's past-due follow-ups and its routines. Nothing it could read
 * held the day's work, which happens in Bravo's sessions on CC's computer. Those
 * sessions now write `work_log` (migration bravo__264: done, next and needs_you
 * items, and the tracked repos' commit subjects) and post their session updates
 * to notification_log ("Bravo update, ..."). This reads both, for one workspace.
 *
 * DAYS ARE TORONTO CALENDAR DATES, as the writer files them. Today is the
 * America/Toronto date of now; the days before it are counted on the calendar,
 * never by subtracting 24 hours, which repeats or skips a day on a DST night.
 * A session update's day is the Toronto date of its own timestamp.
 *
 * THE SQL NARROWS, THE CODE DECIDES. Every window and filter rule is applied to
 * the rows again here, so a text comparison in the database (or a test's fake
 * client) can never widen or narrow what the model is told.
 *
 * NEVER THROWS. A missing table or a failed read becomes a short note next to
 * whatever could be read, so the model says what it could not see instead of
 * calling the day empty.
 */

import "server-only";
import type { Client } from "@libsql/client";
import { addDays, torontoDateOf } from "@/lib/founders-finances/fx";
import { plainText, readSessionUpdates, SESSION_UPDATE_TITLE } from "@/lib/notify/notification-log";
import { getTursoClient } from "@/lib/turso";

export const WORK_LOG_ZONE = "America/Toronto";
export const WORK_LOG_WINDOWS = ["today", "yesterday", "week"] as const;
export type WorkLogWindow = (typeof WORK_LOG_WINDOWS)[number];
/** In this order in every answer: Blyss (CC's employer) first. */
export const WORK_LOG_PROJECTS = ["blyss", "olivet", "fleet", "other"] as const;
export type WorkLogProject = (typeof WORK_LOG_PROJECTS)[number];
/** At most this many items reach the model; the oldest commits are left out first. */
export const WORK_LOG_MAX_ITEMS = 80;
/** The JSON the tool returns stays under this by default (the desk caps a result at 12,000). */
export const WORK_LOG_MAX_CHARS = 11_000;

type Kind = "needs_you" | "done" | "commit" | "next";
/** Within a project: what waits on CC, what got done, the commits, what's next. */
const KIND_ORDER: readonly Kind[] = ["needs_you", "done", "commit", "next"];
const GROUP_KEY: Record<Kind, "needs_you" | "done" | "commits" | "next"> = { needs_you: "needs_you", done: "done", commit: "commits", next: "next" };
const PROJECT_LABEL: Record<WorkLogProject, string> = { blyss: "Blyss", olivet: "Olivet", fleet: "Fleet", other: "Other" };

const ITEM_ROWS = 300;
const OPEN_NEED_ROWS = 100;
const COMMIT_ROWS = 200;
const UPDATE_ROWS = 40;
const UPDATES_SHOWN = 12;
const TITLE_MAX = 200;
const DETAIL_MAX = 240;
const UPDATE_TEXT_MAX = 400;
const SHORT_TEXT = 80;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A squash merge's trailing pull request number: "... drafts (#826)". */
const PULL_REQUEST_REF = /\s*\(#\d+\)$/;
/** "Bravo update · Blyss popups" (BEA scripts/send_update.py), "Bravo update, ..." and the like. */
const UPDATE_PREFIX = new RegExp(`^${SESSION_UPDATE_TITLE}\\b[\\s,:;.·•|\\-–—]*`, "i");

const HOW_TO_READ =
  "needs_you: steps only CC can take (open until he does them, resolved once done). done: finished work. " +
  "commits: raw commit subjects, so say what each did in plain words and never quote a hash or an id. " +
  "next: what the work picks up next. session_updates: notes the sessions posted; they can repeat done items " +
  "and are not split by project. left_out counts the oldest items that did not fit. " +
  "Projects are in CC's order, Blyss first.";

type Entry = {
  id: string;
  day: string;
  project: WorkLogProject;
  kind: Kind;
  title: string;
  detail: string | null;
  status: "open" | "resolved";
  at: number;
};

type Update = { day: string; at: number; topic: string; text: string };

export type WorkLogItem = { day: string; title: string; detail?: string; status?: "open" | "resolved" };
export type WorkLogGroup = { project: string; needs_you?: WorkLogItem[]; done?: WorkLogItem[]; commits?: WorkLogItem[]; next?: WorkLogItem[] };
export type WorkLogResult = {
  window: WorkLogWindow;
  days: { from: string; to: string; zone: typeof WORK_LOG_ZONE };
  project: string | null;
  how_to_read: string;
  projects: WorkLogGroup[];
  session_updates: Array<{ at: string; topic: string; text?: string }>;
  left_out?: { commits?: number; items?: number; session_updates?: number };
  notes?: string[];
};

export type WorkLogDb = Pick<Client, "execute">;

export function workLogWindow(raw: unknown): WorkLogWindow {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (WORK_LOG_WINDOWS as readonly string[]).includes(v) ? (v as WorkLogWindow) : "today";
}

/** A project key, or null for every project (an unknown name included). */
export function workLogProject(raw: unknown): WorkLogProject | null {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (WORK_LOG_PROJECTS as readonly string[]).includes(v) ? (v as WorkLogProject) : null;
}

/** The window's first and last Toronto dates (inclusive). "week" is today and the 6 days before. */
export function workLogDays(window: WorkLogWindow, nowMs: number): { from: string; to: string } {
  const today = torontoDateOf(nowMs);
  if (window === "yesterday") {
    const yesterday = addDays(today, -1);
    return { from: yesterday, to: yesterday };
  }
  return { from: window === "week" ? addDays(today, -6) : today, to: today };
}

/**
 * The UTC instant a Toronto date starts, as "YYYY-MM-DDTHH:MM:SS": 04:00 or 05:00 UTC
 * on that date (Toronto changes its clocks at 02:00, never at midnight). Left without
 * fraction or zone so that, compared as text, it sorts correctly against both writers'
 * timestamps ("...00.123Z" and "...00.123456+00:00").
 */
export function torontoDayStartUtc(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  for (const hour of [4, 5]) {
    const ms = Date.UTC(y, m - 1, d, hour);
    if (torontoDateOf(ms) === day) return new Date(ms).toISOString().slice(0, 19);
  }
  return `${day}T05:00:00`;
}

/** A stored timestamp as epoch ms. Both writers store ISO UTC; one with no zone is read as UTC. NaN when unreadable. */
export function storedInstant(value: unknown): number {
  const s = String(value ?? "").trim().replace(" ", "T");
  if (!s) return NaN;
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) || !s.includes("T") ? s : `${s}Z`);
}

const CLOCK = new Intl.DateTimeFormat("en-CA", { timeZone: WORK_LOG_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function torontoClock(ms: number): string {
  const parts = CLOCK.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}`;
}

/** One line, cut on whole characters (never half an emoji). */
function clip(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

function entryFrom(r: Record<string, unknown>): Entry | null {
  const kind = String(r.kind ?? "") as Kind;
  const day = String(r.day ?? "");
  if (!KIND_ORDER.includes(kind) || !DAY.test(day)) return null;
  const raw = clip(r.title, TITLE_MAX);
  const title = kind === "commit" ? raw.replace(PULL_REQUEST_REF, "") : raw;
  if (!title) return null;
  const project = workLogProject(r.project) ?? "other";
  const detail = clip(r.detail, 600);
  return { id: String(r.id ?? ""), day, project, kind, title, detail: detail || null, status: r.status === "resolved" ? "resolved" : "open", at: storedInstant(r.created_at) };
}

const time = (e: { at: number }) => (Number.isFinite(e.at) ? e.at : 0);
const newestFirst = (a: Entry, b: Entry) => b.day.localeCompare(a.day) || time(b) - time(a);

type EntriesRead = { entries: Entry[]; note: string | null };

async function readEntries(db: WorkLogDb | null, tenantId: string, from: string, to: string, project: WorkLogProject | null): Promise<EntriesRead> {
  if (!db) return { entries: [], note: "The work log could not be read right now: no done, next or needs-you items are included." };
  const columns = "id, day, project, kind, title, detail, status, created_at";
  const scope = project ? " AND project = ?" : "";
  const scoped = project ? [project] : [];
  // One write stamps a whole batch with one created_at (a session's notes, a run of
  // commits in git log order, newest first), so rowid keeps the batch's own order.
  const newest = "ORDER BY day DESC, created_at DESC, rowid ASC";
  try {
    const [items, openNeeds, commits] = await Promise.all([
      db.execute({
        sql: `SELECT ${columns} FROM work_log WHERE tenant_id = ? AND kind <> 'commit' AND day >= ? AND day <= ?${scope} ${newest} LIMIT ?`,
        args: [tenantId, from, to, ...scoped, ITEM_ROWS],
      }),
      // Every needs_you still open, whatever its day: its own read, so a busy window
      // can never push an old one out of the items' limit.
      db.execute({
        sql: `SELECT ${columns} FROM work_log WHERE tenant_id = ? AND kind = 'needs_you' AND status = 'open'${scope} ${newest} LIMIT ?`,
        args: [tenantId, ...scoped, OPEN_NEED_ROWS],
      }),
      db.execute({
        sql: `SELECT ${columns} FROM work_log WHERE tenant_id = ? AND kind = 'commit' AND day >= ? AND day <= ?${scope} ${newest} LIMIT ?`,
        args: [tenantId, from, to, ...scoped, COMMIT_ROWS],
      }),
    ]);
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for (const row of [...openNeeds.rows, ...items.rows, ...commits.rows] as unknown as Array<Record<string, unknown>>) {
      const e = entryFrom(row);
      if (!e) continue;
      const inWindow = e.day >= from && e.day <= to;
      if (!inWindow && !(e.kind === "needs_you" && e.status === "open")) continue;
      if (project && e.project !== project) continue;
      const key = e.id || `${e.kind}:${e.day}:${e.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(e);
    }
    return { entries, note: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(message)) return { entries: [], note: "The work log is not set up in this workspace yet: no done, next or needs-you items are included." };
    console.error("[os.desk.work_log] read failed", { tenantId, error: message });
    return { entries: [], note: "The work log could not be read right now: no done, next or needs-you items are included." };
  }
}

type UpdatesRead = { updates: Update[]; note: string | null };

async function readUpdates(db: WorkLogDb | null, tenantId: string, from: string, to: string): Promise<UpdatesRead> {
  if (!db) return { updates: [], note: "Session updates could not be read right now." };
  // Exactly the window's instants, so the read's limit is spent on the window alone
  // (a busy today can never crowd out yesterday). Each update's own Toronto date
  // still decides, below.
  const read = await readSessionUpdates(db, tenantId, { since: torontoDayStartUtc(from), before: torontoDayStartUtc(addDays(to, 1)), limit: UPDATE_ROWS });
  if (!read.ok) return { updates: [], note: read.reason === "not_installed" ? "Session updates are not set up in this workspace yet." : "Session updates could not be read right now." };
  const updates: Update[] = [];
  for (const r of read.rows) {
    const at = storedInstant(r.created_at);
    if (!Number.isFinite(at)) continue;
    const day = torontoDateOf(at);
    if (day < from || day > to) continue;
    const topic = clip(plainText(r.title).trim().replace(UPDATE_PREFIX, ""), 120) || "Session update";
    updates.push({ day, at, topic, text: clip(plainText(r.body ?? ""), 600) });
  }
  updates.sort((a, b) => b.at - a.at);
  return { updates, note: null };
}

function itemOf(e: Entry, detailMax: number): WorkLogItem {
  const item: WorkLogItem = { day: e.day, title: e.title };
  if (e.detail) item.detail = clip(e.detail, detailMax);
  if (e.kind === "needs_you" || e.kind === "next") item.status = e.status;
  return item;
}

/**
 * Read the work log for a window, plus every open needs_you item whatever its
 * day, plus Bravo's session updates from the window. Never throws.
 */
export async function readWorkLog(
  db: WorkLogDb | null,
  tenantId: string,
  opts: { window?: unknown; project?: unknown; nowMs: number; maxChars?: number },
): Promise<WorkLogResult> {
  const window = workLogWindow(opts.window);
  const project = workLogProject(opts.project);
  const { from, to } = workLogDays(window, opts.nowMs);
  const maxChars = opts.maxChars ?? WORK_LOG_MAX_CHARS;
  const [log, posted] = await Promise.all([readEntries(db, tenantId, from, to, project), readUpdates(db, tenantId, from, to)]);
  const entries = log.entries;
  const notes = [log.note, posted.note].filter((n): n is string => !!n);
  if (notes.length) notes.push("Say what could not be read; never call the day empty because of it.");

  const left = { commits: 0, items: 0, session_updates: Math.max(0, posted.updates.length - UPDATES_SHOWN) };
  let updates = posted.updates.slice(0, UPDATES_SHOWN);
  // Leave out the oldest matching entry; of entries written together, the last in the
  // batch's own order. The order of the tiers below is what gives way first: commits,
  // then done / next / resolved items, and an open needs_you last.
  const dropOldest = (match: (e: Entry) => boolean): boolean => {
    let pick = -1;
    entries.forEach((e, i) => {
      if (match(e) && (pick < 0 || newestFirst(e, entries[pick]) >= 0)) pick = i;
    });
    if (pick < 0) return false;
    entries.splice(pick, 1);
    return true;
  };
  const isCommit = (e: Entry) => e.kind === "commit";
  const isOther = (e: Entry) => e.kind !== "commit" && !(e.kind === "needs_you" && e.status === "open");
  const isOpenNeed = (e: Entry) => e.kind === "needs_you" && e.status === "open";
  const leaveOne = (): boolean => {
    if (dropOldest(isCommit)) left.commits += 1;
    else if (dropOldest(isOther) || dropOldest(isOpenNeed)) left.items += 1;
    else return false;
    return true;
  };
  while (entries.length > WORK_LOG_MAX_ITEMS && leaveOne()) {
    // Each pass leaves out one item.
  }

  let detailMax = DETAIL_MAX;
  let textMax = UPDATE_TEXT_MAX;
  const render = (): WorkLogResult => {
    const projects: WorkLogGroup[] = [];
    for (const p of WORK_LOG_PROJECTS) {
      const mine = entries.filter((e) => e.project === p).sort(newestFirst);
      if (mine.length === 0) continue;
      const group: WorkLogGroup = { project: PROJECT_LABEL[p] };
      for (const kind of KIND_ORDER) {
        const list = mine.filter((e) => e.kind === kind).map((e) => itemOf(e, detailMax));
        if (list.length > 0) group[GROUP_KEY[kind]] = list;
      }
      projects.push(group);
    }
    const leftOut = Object.fromEntries(Object.entries(left).filter(([, n]) => n > 0));
    return {
      window,
      days: { from, to, zone: WORK_LOG_ZONE },
      project: project ? PROJECT_LABEL[project] : null,
      how_to_read: HOW_TO_READ,
      projects,
      session_updates: updates.map((u) => ({ at: `${u.day} ${torontoClock(u.at)}`, topic: u.topic, ...(u.text ? { text: clip(u.text, textMax) } : {}) })),
      ...(Object.keys(leftOut).length > 0 ? { left_out: leftOut } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    };
  };

  // Room in the reply: commits give way first, then long details are shortened,
  // then the oldest session updates, then the oldest other items.
  let out = render();
  while (JSON.stringify(out).length > maxChars) {
    if (dropOldest(isCommit)) left.commits += 1;
    else if (detailMax > SHORT_TEXT) {
      detailMax = SHORT_TEXT;
      textMax = SHORT_TEXT * 2;
    } else if (updates.length > 0) {
      updates = updates.slice(0, -1);
      left.session_updates += 1;
    } else if (!leaveOne()) break;
    out = render();
  }
  return out;
}

/** The workspace's work log through the app's database client. Never throws. */
export async function loadWorkLog(tenantId: string, opts: { window?: unknown; project?: unknown; nowMs: number; maxChars?: number }): Promise<WorkLogResult> {
  let db: WorkLogDb | null = null;
  try {
    db = getTursoClient();
  } catch (err) {
    console.error("[os.desk.work_log] no database client", { tenantId, error: err instanceof Error ? err.message : String(err) });
  }
  return readWorkLog(db, tenantId, opts);
}

/** The line under a reply ("Work log: today, 14 items, 2 updates"). */
export function workLogSummary(r: WorkLogResult): string {
  const items = r.projects.reduce((n, g) => n + (g.needs_you?.length ?? 0) + (g.done?.length ?? 0) + (g.commits?.length ?? 0) + (g.next?.length ?? 0), 0);
  const updates = r.session_updates.length;
  return `${r.window}, ${items} item${items === 1 ? "" : "s"}, ${updates} update${updates === 1 ? "" : "s"}${r.notes ? ", partly unread" : ""}`;
}
