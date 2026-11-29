/**
 * lib/site-scan/feed-view.ts — the live feed as the page tells it: chapters, not log lines.
 *
 * Pure. Groups a scan's stored events (lib/site-scan/events.ts) into the chapters the public page
 * draws (components/scan/ScanNotes.tsx), each with a one-line summary; says what the scan is doing
 * right now; groups the sixteen site checks by what they mean to a buyer (the report uses the same
 * groups). Nothing here adds a fact: every chapter is made of lines the server stored, and every
 * summary counts or quotes them.
 */
import { CHECK_KEYS, type CheckKey } from "@/lib/ai-audit/site-checks";
import type { ScanEvent, ScanEventKind } from "@/lib/site-scan/events";
import type { ScanStage, ScanView } from "@/lib/site-scan/types";

export type ChapterKey = "read" | "checks" | "says" | "score" | "browser" | "match" | "mail" | "done" | "error";

/** Narration (`note`) describes an action, never a finding, so it belongs to no chapter: it is the "now" line. */
export const CHAPTER_OF: Readonly<Record<Exclude<ScanEventKind, "note">, ChapterKey>> = {
  page: "read",
  check: "checks",
  speed: "checks",
  signal: "says",
  score: "score",
  screenshot: "browser",
  geo: "match",
  category: "match",
  segment: "match",
  competitor: "match",
  prospect: "match",
  email: "match",
  dns: "mail",
  done: "done",
  error: "error",
};

export const CHAPTER_TITLES: Readonly<Record<ChapterKey, string>> = {
  read: "Reading your site",
  checks: "What buyers and Google find",
  says: "What the site says about you",
  score: "Your score",
  browser: "Walking through it like a visitor",
  match: "Matching your business",
  mail: "Your email setup",
  done: "Report ready",
  error: "The scan stopped",
};

export type Chapter = { key: ChapterKey; title: string; events: ScanEvent[]; summary: string | null };

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A site page that answered 2xx: the pages a buyer could actually read. */
export function isPageRead(e: ScanEvent): boolean {
  return e.kind === "page" && e.data?.kind === "site_page" && typeof e.data.status === "number" && e.data.status >= 200 && e.data.status < 300;
}

export function checkStatus(e: ScanEvent): "yes" | "no" | "unknown" {
  const s = e.data?.status;
  return s === "yes" || s === "no" ? s : "unknown";
}

function summaryOf(key: ChapterKey, events: ScanEvent[]): string | null {
  switch (key) {
    case "read": {
      const n = events.filter(isPageRead).length;
      return n ? `${plural(n, "page")} read` : "No page read yet";
    }
    case "checks": {
      const checks = events.filter((e) => e.kind === "check");
      if (!checks.length) return null;
      return `${checks.filter((e) => checkStatus(e) === "yes").length} of ${checks.length} in place`;
    }
    case "says": {
      const name = events.find((e) => e.data?.field === "business_name")?.data?.value;
      return typeof name === "string" && name ? `Calls itself “${name}”` : null;
    }
    case "score": {
      const total = events.find((e) => e.data && "total" in e.data)?.data?.total;
      return typeof total === "number" ? `${total} out of 100` : null;
    }
    case "browser": {
      const n = events.length;
      return `${plural(n, "page")} seen`;
    }
    case "match": {
      const category = events.find((e) => e.kind === "category")?.data?.label;
      const groups = events.filter((e) => e.kind === "segment").length;
      const near = events.filter((e) => e.kind === "competitor" || e.kind === "prospect").length;
      const parts = [typeof category === "string" ? category : null, groups ? plural(groups, "buyer group") : null, near ? `${near} nearby` : null].filter(Boolean);
      return parts.length ? parts.join(", ") : null;
    }
    case "mail": {
      const d = events[events.length - 1]?.data;
      if (!d) return null;
      const found = [d.mx, d.spf, d.dmarc].filter((v) => v === true).length;
      return `${found} of 3 records found`;
    }
    case "done":
    case "error":
      return null;
  }
}

/** What a line is about, when a later line about the same thing replaces it; null when every line stands. */
function feedKey(e: ScanEvent): string | null {
  switch (e.kind) {
    case "check":
      return typeof e.data?.key === "string" ? `check:${e.data.key}` : null;
    case "page":
      if (typeof e.data?.kind !== "string") return null;
      return e.data.kind === "site_page" ? `page:${String(e.data.path ?? "")}` : `chore:${e.data.kind}`;
    case "signal":
      return typeof e.data?.field === "string" ? `signal:${e.data.field}` : null;
    case "speed":
    case "dns":
    case "category":
    case "geo":
    case "email":
      return e.kind;
    // A matching job that is claimed again (a runner restart, a lost lease) says its findings again:
    // the second telling replaces the first instead of doubling the buyer groups and the radar.
    case "segment":
      return typeof e.data?.key === "string" ? `segment:${e.data.key}` : null;
    case "competitor":
      return typeof e.data?.name === "string" ? `competitor:${e.data.name}|${String(e.data.distance_km ?? "")}|${String(e.data.bearing_deg ?? "")}` : null;
    case "prospect":
      return typeof e.data?.name === "string" ? `prospect:${e.data.name}|${String(e.data.locality ?? "")}|${String(e.data.segment ?? "")}` : null;
    default:
      return null;
  }
}

/** A verdict the scan gives only when it is over: while a browser is still reading the site, it is a step. */
function interim(e: ScanEvent): boolean {
  return e.kind === "error" || (e.kind === "score" && e.data !== undefined && e.data !== null && "total" in e.data && e.data.total === null);
}

/**
 * The feed as it stands: when the site is read again (a real browser's read after the first reader
 * was turned away), the newer page, check and finding lines replace the first read's, and only the
 * newest score with the fixes after it stands. sewahomecare.com (2026-11-23) showed every check twice,
 * "14 of 32 in place", before this. The technical log keeps every line.
 *
 * `over` is false while the scan is still working (or the screen is still revealing it). A site that
 * turns the Worker away gets "could not be read" and "too little to score" lines, then a real browser
 * reads it: until the scan is over those are steps, not the verdict, and are left out.
 */
export function latestFeed(events: readonly ScanEvent[], over = true): ScanEvent[] {
  const last = new Map<string, number>();
  let lastTotal = -1;
  let lastCheck = -1;
  events.forEach((e, i) => {
    const k = feedKey(e);
    if (k) last.set(k, e.id);
    if (e.kind === "score" && e.data && "total" in e.data) lastTotal = i;
    if (e.kind === "check") lastCheck = i;
  });
  return events.filter((e, i) => {
    if (!over && interim(e)) return false;
    if (e.kind === "score") return lastTotal < 0 || i >= lastTotal;
    // The site turned the first reader away, then a real browser read and checked it: the scan did not stop.
    if (e.kind === "error") return i > lastCheck;
    const k = feedKey(e);
    return k === null || last.get(k) === e.id;
  });
}

/**
 * Chapters in the order their first line ever arrived (the story's order: a re-read must not move
 * "Reading your site" below the checks), each holding the feed as it stands (latestFeed, with `over`).
 * An interim verdict places its chapter only when nothing else does: after a handoff the browser's read
 * tells the story in its own order, the same while the scan runs and once it is over.
 */
export function chaptersOf(all: readonly ScanEvent[], over = true): Chapter[] {
  const order: ChapterKey[] = [];
  for (const pass of [false, true]) {
    for (const e of all) {
      if (e.kind === "note" || interim(e) !== pass) continue;
      const key = CHAPTER_OF[e.kind];
      if (!order.includes(key)) order.push(key);
    }
  }
  const by = new Map<ChapterKey, ScanEvent[]>();
  for (const e of latestFeed(all, over)) {
    if (e.kind === "note") continue;
    const key = CHAPTER_OF[e.kind];
    const list = by.get(key);
    if (list) list.push(e);
    else by.set(key, [e]);
  }
  // The end is always last: a picture the walk posts after the report line still belongs above it.
  const ranked = [...order.filter((k) => k !== "done" && k !== "error"), ...order.filter((k) => k === "error" || k === "done")].filter((k) => by.has(k));
  return ranked.map((key) => {
    const list = by.get(key) as ScanEvent[];
    return { key, title: CHAPTER_TITLES[key], events: list, summary: summaryOf(key, list) };
  });
}

/**
 * What the scan is doing now: the newest narration while it is the newest line, else the running
 * stage's title (lib/site-scan/types.ts STAGE_TITLES), else nothing.
 */
export function nowLine(events: readonly ScanEvent[], runningStage: string | null): string | null {
  const last = events[events.length - 1];
  if (last?.kind === "note") return last.text;
  return runningStage;
}

export type CheckGroupKey = "reach" | "google" | "trust" | "tools";

/** The sixteen checks by what they mean to a buyer. Every CHECK_KEY is in exactly one group (tests/site-scan-feed-view.test.ts). */
export const CHECK_GROUPS: ReadonlyArray<{ key: CheckGroupKey; title: string; keys: readonly CheckKey[] }> = [
  { key: "reach", title: "What buyers can do", keys: ["click_to_call", "email_link", "contact_form", "online_booking", "live_chat"] },
  { key: "google", title: "How Google sees it", keys: ["title", "meta_description", "structured_data", "sitemap", "social_links"] },
  { key: "trust", title: "Safety and speed", keys: ["https", "mobile_viewport", "response_time", "html_size"] },
  { key: "tools", title: "What runs it", keys: ["analytics", "platform"] },
];

export function groupOfCheck(key: string): CheckGroupKey | null {
  return CHECK_GROUPS.find((g) => (g.keys as readonly string[]).includes(key))?.key ?? null;
}

export function allChecksGrouped(): boolean {
  const grouped = CHECK_GROUPS.flatMap((g) => g.keys);
  return grouped.length === CHECK_KEYS.length && CHECK_KEYS.every((k) => grouped.filter((g) => g === k).length === 1);
}

/** A check line's verdict in a buyer's words: "found (Gorgias)", "missing", "can't tell from outside". */
export function checkDetail(e: ScanEvent): string {
  const at = e.text.indexOf(": ");
  const said = at >= 0 ? e.text.slice(at + 2) : e.text;
  return said.replace(/^not known from outside$/i, "can’t tell from outside");
}

/** A check line's name: the part before the verdict. */
export function checkTitle(e: ScanEvent): string {
  const at = e.text.indexOf(": ");
  return at >= 0 ? e.text.slice(0, at) : e.text;
}

/**
 * A finding split into its lead and its value, so the value can carry the weight: "Phone on the
 * site" + "(705) 555-0100"; "The business calls itself" + "blyss". A sentence with neither stays whole.
 */
export function splitFinding(text: string): { lead: string; value: string | null } {
  const at = text.indexOf(": ");
  if (at > 0) return { lead: text.slice(0, at), value: text.slice(at + 2) };
  const q = text.match(/^(.*?)\s*"([^"]+)"\s*$/);
  if (q && q[1]) return { lead: q[1], value: q[2] };
  return { lead: text, value: null };
}

/** "Fix worth about +3 points: Fresh content" as its parts; null for the score's own line. */
export function fixOf(e: ScanEvent): { title: string; impact: number } | null {
  if (e.kind !== "score" || typeof e.data?.fix !== "string") return null;
  const impact = Number(e.data.impact);
  const at = e.text.indexOf(": ");
  return { title: at >= 0 ? e.text.slice(at + 2) : e.text, impact: Number.isFinite(impact) ? impact : 0 };
}

/** The numbers under the live view. `matched` is null until a match line exists: zero is never shown as a result. */
export function liveCounts(all: readonly ScanEvent[]): { pages: number; checksYes: number; checks: number; score: number | null; matched: number | null; groups: number } {
  const events = latestFeed(all);
  let pages = 0;
  let checksYes = 0;
  let checks = 0;
  let score: number | null = null;
  let matched = 0;
  let groups = 0;
  for (const e of events) {
    if (isPageRead(e)) pages += 1;
    else if (e.kind === "check") {
      checks += 1;
      if (checkStatus(e) === "yes") checksYes += 1;
    } else if (e.kind === "score" && typeof e.data?.total === "number") score = e.data.total;
    else if (e.kind === "competitor" || e.kind === "prospect") matched += 1;
    else if (e.kind === "segment") groups += 1;
  }
  return { pages, checksYes, checks, score, matched: matched > 0 ? matched : null, groups };
}

/** The line kinds that prove each stage did its work. */
const STAGE_EVIDENCE: Readonly<Record<ScanStage, readonly ScanEventKind[]>> = {
  read: ["page"],
  health: ["check", "speed"],
  profile: ["category"],
  segments: ["segment"],
  prospects: ["competitor", "prospect"],
  email: ["email"],
  score: ["score"],
  done: ["done"],
};

/**
 * The stages as the lines on screen prove them, for when the screen is behind the server: a finished
 * scan being replayed, or the last burst of a live one still being revealed. The server already says
 * "done" for those; this says what the visitor has seen. A stage the scan finished without never runs.
 */
export function stagesSeen(events: readonly ScanEvent[], final: ScanView["stages"]): ScanView["stages"] {
  const kinds = new Set(events.map((e) => e.kind));
  let running = false;
  return final.map((s) => {
    if (STAGE_EVIDENCE[s.key].some((k) => kinds.has(k))) return { ...s, state: "done" as const };
    if (s.state === "skipped" || running) return { ...s, state: "pending" as const };
    running = true;
    return { ...s, state: "running" as const };
  });
}

/** Our own stored pictures of this scan only (GET /api/scan/:id/screenshot, /shot/:seq), versioned by `v`. */
export const SHOT_PATH = /^\/api\/scan\/[0-9a-f-]{36}\/(?:screenshot|shot\/\d{1,2})(?:\?v=\d{1,16})?$/;

export type Shot = { id: number; url: string; page: string | null; home: boolean };

/** The pictures the runner posted, in order; a retried picture of the same page replaces the earlier one in place. */
export function shotsOf(events: readonly ScanEvent[]): Shot[] {
  const out: Shot[] = [];
  for (const e of events) {
    if (e.kind !== "screenshot" || typeof e.data?.url !== "string" || !SHOT_PATH.test(e.data.url)) continue;
    const url = e.data.url;
    const home = e.data.seq === 0 || /\/screenshot(?:\?v=\d+)?$/.test(url);
    const page = typeof e.data.page === "string" ? e.data.page : null;
    const shot = { id: e.id, url, page, home };
    const at = out.findIndex((s) => (home && s.home) || (!home && page !== null && s.page === page));
    if (at >= 0) out[at] = shot;
    else out.push(shot);
  }
  return out;
}
