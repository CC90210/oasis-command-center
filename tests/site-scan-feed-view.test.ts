/**
 * tests/site-scan-feed-view.test.ts — lib/site-scan/feed-view.ts: the live feed as chapters.
 *
 * Run: node --conditions=react-server --import tsx tests/site-scan-feed-view.test.ts
 */
import assert from "node:assert/strict";
import type { ScanEvent } from "../lib/site-scan/events";
import {
  allChecksGrouped,
  chaptersOf,
  checkDetail,
  checkTitle,
  CHECK_GROUPS,
  fixOf,
  groupOfCheck,
  latestFeed,
  liveCounts,
  nowLine,
  shotsOf,
  splitFinding,
  stagesSeen,
} from "../lib/site-scan/feed-view";
import { SCAN_STAGES, STAGE_TITLES } from "../lib/site-scan/types";

let id = 0;
function ev(kind: ScanEvent["kind"], text: string, data: Record<string, unknown> | null = null, source: ScanEvent["source"] = "worker"): ScanEvent {
  id += 1;
  return { id, at: new Date(Date.UTC(2026, 10, 28, 20, 44, 0, id * 100)).toISOString(), source, kind, text, data };
}

const SCAN = "c630ec98-a635-46b7-a1dd-5620e6da2a51";

// The live scan of blyssofficial.com (2026-11-28), shortened: the shape every scan has.
const feed: ScanEvent[] = [
  ev("note", "Opening https://blyssofficial.com/ the way a first-time buyer would"),
  ev("page", "Read robots.txt to see what the site allows a reader to open", { kind: "robots_txt", status: 200 }),
  ev("page", 'Read / "Blyss | Natural Mop Soap" in 409 ms (586 KB)', { kind: "site_page", status: 200, path: "/", title: "Blyss | Natural Mop Soap" }),
  ev("page", "/old answered with HTTP 404", { kind: "site_page", status: 404, path: "/old" }),
  ev("page", 'Read /pages/contact "Contact" in 172 ms (507 KB)', { kind: "site_page", status: 200, path: "/pages/contact" }),
  ev("check", "Secure address (HTTPS): good", { key: "https", status: "yes" }),
  ev("check", "Tap-to-call phone link: not known from outside", { key: "click_to_call", status: "unknown" }),
  ev("check", "Online booking: missing", { key: "online_booking", status: "no" }),
  ev("note", "Asking Google to load the home page on a phone (this can take up to 20 seconds)"),
  ev("speed", "Google's phone test did not answer (rate limited); speed is judged from the server's answer", { ok: false }),
  ev("signal", 'The business calls itself "blyss"', { field: "business_name", value: "blyss" }),
  ev("signal", "Phone on the site: (705) 555-0100", { field: "phones", count: 1 }),
  ev("score", "OASIS score: 89 out of 100. Weakest area: Does it reach back out? (20)", { total: 89 }),
  ev("score", "Fix worth about +3 points: Fresh content", { fix: "fresh_content", impact: 3 }),
  ev("note", "Handing the profile to the matching engine: what you sell, who buys it, businesses near you"),
  ev("category", "Reads as an online store business (91% confident)", { key: "online_store", label: "Online store", confidence: 0.91 }, "runner"),
  ev("segment", "Buyer segment: Homeowners, 79% fit", { key: "homeowners", label: "Homeowners", fit: 79 }, "runner"),
  ev("segment", "Buyer segment: Gift buyers, 71% fit", { key: "gifts", label: "Gift buyers", fit: 71 }, "runner"),
  ev("dns", "Email records: MX found, SPF missing, DMARC found", { mx: true, spf: false, dmarc: true }, "runner"),
  ev("screenshot", "Took a picture of the home page as a visitor first sees it", { url: `/api/scan/${SCAN}/screenshot?v=1`, seq: 0 }, "runner"),
  ev("done", "Report ready"),
  // A picture the walk posted after the report line still sorts above the end.
  ev("screenshot", "Looking at /products/ms", { url: `/api/scan/${SCAN}/shot/1?v=2`, seq: 1, page: "https://blyssofficial.com/products/ms" }, "runner"),
];

// ---- check groups --------------------------------------------------------------------------------
assert.ok(allChecksGrouped(), "every one of the sixteen checks is in exactly one group");
assert.equal(groupOfCheck("click_to_call"), "reach");
assert.equal(groupOfCheck("https"), "trust");
assert.equal(groupOfCheck("nonsense"), null);
assert.deepEqual(CHECK_GROUPS.map((g) => g.title), ["What buyers can do", "How Google sees it", "Safety and speed", "What runs it"]);

// ---- chapters --------------------------------------------------------------------------------------
const chapters = chaptersOf(feed);
assert.deepEqual(chapters.map((c) => c.key), ["read", "checks", "says", "score", "match", "mail", "browser", "done"], "arrival order, the end last");
assert.ok(chapters.every((c) => c.events.every((e) => e.kind !== "note")), "narration is no chapter's finding");
const by = Object.fromEntries(chapters.map((c) => [c.key, c]));
assert.equal(by.read.summary, "2 pages read", "only pages that answered 2xx count as read");
assert.equal(by.checks.summary, "1 of 3 in place");
assert.equal(by.checks.events.filter((e) => e.kind === "speed").length, 1, "Google's phone test sits with the checks");
assert.equal(by.says.summary, "Calls itself “blyss”");
assert.equal(by.score.summary, "89 out of 100");
assert.equal(by.match.summary, "Online store, 2 buyer groups", "no nearby count when nothing was matched");
assert.equal(by.mail.summary, "2 of 3 records found");
assert.equal(by.browser.summary, "2 pages seen");
assert.equal(by.done.title, "Report ready");
assert.deepEqual(chaptersOf([]), []);

// ---- now -------------------------------------------------------------------------------------------
assert.equal(nowLine(feed.slice(0, 9), "Measuring site health"), "Asking Google to load the home page on a phone (this can take up to 20 seconds)", "the newest narration while it is newest");
assert.equal(nowLine(feed.slice(0, 10), "Measuring site health"), "Measuring site health", "after a finding, the running stage");
assert.equal(nowLine([], null), null);

// ---- lines in a buyer's words ----------------------------------------------------------------------
assert.equal(checkDetail(feed[6]), "can’t tell from outside");
assert.equal(checkDetail(feed[5]), "good");
assert.equal(checkTitle(feed[7]), "Online booking");
assert.deepEqual(splitFinding("Phone on the site: (705) 555-0100"), { lead: "Phone on the site", value: "(705) 555-0100" });
assert.deepEqual(splitFinding('The business calls itself "blyss"'), { lead: "The business calls itself", value: "blyss" });
assert.deepEqual(splitFinding("No online booking tool found"), { lead: "No online booking tool found", value: null });
assert.deepEqual(fixOf(feed[13]), { title: "Fresh content", impact: 3 });
assert.equal(fixOf(feed[12]), null, "the score's own line is not a fix");

// ---- counts ------------------------------------------------------------------------------------------
const counts = liveCounts(feed);
assert.deepEqual(counts, { pages: 2, checksYes: 1, checks: 3, score: 89, matched: null, groups: 2 }, "no match lines: matched is unknown, never 0");
assert.equal(liveCounts([...feed, ev("competitor", "Found a competitor 2.0 km away: Acme", { name: "Acme", distance_km: 2 }, "runner")]).matched, 1);

// ---- pictures ----------------------------------------------------------------------------------------
const shots = shotsOf(feed);
assert.deepEqual(shots.map((s) => [s.home, s.page]), [[true, null], [false, "https://blyssofficial.com/products/ms"]]);
const retried = shotsOf([...feed, ev("screenshot", "Took a picture of the home page", { url: `/api/scan/${SCAN}/screenshot?v=9`, seq: 0 }, "runner")]);
assert.equal(retried.length, 2, "a retried home picture replaces the first in place");
assert.equal(retried[0].url, `/api/scan/${SCAN}/screenshot?v=9`);
assert.equal(shotsOf([ev("screenshot", "x", { url: "https://evil.example/a.jpg", seq: 0 }, "runner")]).length, 0, "only our own stored pictures are shown");

// ---- a site read twice (sewahomecare.com, 2026-11-23: the first reader was turned away) ---------------
const reread = [
  ...feed.slice(0, 14),
  ev("note", "A real browser read the site again"),
  ev("page", 'Read / "Blyss" in 900 ms (300 KB)', { kind: "site_page", status: 200, path: "/", title: "Blyss" }, "runner"),
  ev("page", "Read robots.txt to see what the site allows a reader to open", { kind: "robots_txt", status: 200 }, "runner"),
  ev("check", "Tap-to-call phone link: found", { key: "click_to_call", status: "yes" }, "runner"),
  ev("check", "Online booking: missing", { key: "online_booking", status: "no" }, "runner"),
  ev("score", "OASIS score: 91 out of 100", { total: 91 }, "runner"),
];
// The re-read's checks land before its pages: the story keeps its order all the same.
const rereadChecksFirst = [...reread.slice(0, 15), reread[17], reread[18], reread[15], reread[16], reread[19]];
assert.deepEqual(chaptersOf(rereadChecksFirst).map((c) => c.key).slice(0, 4), ["read", "checks", "says", "score"]);
const twice = Object.fromEntries(chaptersOf(reread).map((c) => [c.key, c]));
assert.equal(twice.checks.events.filter((e) => e.kind === "check").length, 3, "one line per check, the newest");
assert.equal(twice.checks.summary, "2 of 3 in place", "the re-read's verdicts count, once each");
assert.equal(twice.read.events.filter((e) => e.data?.kind === "robots_txt").length, 1);
assert.equal(twice.read.summary, "2 pages read");
assert.equal(twice.score.summary, "91 out of 100", "the newest score stands");
assert.equal(twice.score.events.filter((e) => fixOf(e)).length, 0, "the first read's fixes go with its score");
assert.deepEqual(liveCounts(reread).checks, 3);

// ---- the first reader turned away, a real browser read it: the scan did not stop (review, 2026-11-29) ----
const turnedAway = [ev("page", "Read robots.txt", { kind: "robots_txt", status: 200 }), ev("error", "The site turned the reader away (403)"), ...reread.slice(15)];
assert.ok(!chaptersOf(turnedAway).some((c) => c.key === "error"), "a re-read that checked the site supersedes the first read's error");
assert.ok(chaptersOf([ev("page", "x", { kind: "robots_txt", status: 200 }), ev("error", "The site could not be read from here")]).some((c) => c.key === "error"), "an error nothing read after still stands");

// ---- while a browser is still reading a site that turned the Worker away (review round 2, 2026-11-29) ---
// Tier 0 says it could not read the site and gives no score, then hands the read to a real browser: until
// the scan is over that is a step, not "The scan stopped" with "too little could be read".
const handoff = [
  ev("page", "Read robots.txt", { kind: "robots_txt", status: 200 }),
  ev("error", "The site turned the reader away (403)"),
  ev("score", "Too little of the site could be read from outside to give a score", { total: null }),
  ev("note", "This site turns away our first reader, so a real browser on another network is opening it instead"),
];
assert.deepEqual(chaptersOf(handoff, false).map((c) => c.key), ["read"], "no stop and no empty score while the browser reads");
assert.deepEqual(chaptersOf(handoff, true).map((c) => c.key), ["read", "score", "error"], "a scan that ended there says so");
assert.equal(nowLine(handoff, "Measuring site health"), "This site turns away our first reader, so a real browser on another network is opening it instead");
const handoffDone = [...handoff, ...reread.slice(15)];
assert.deepEqual(chaptersOf(handoffDone, false).map((c) => c.key), ["read", "checks", "score"], "the browser's read fills the story in");
assert.deepEqual(chaptersOf(handoffDone, true).map((c) => c.key), ["read", "checks", "score"], "and the chapters do not move when it ends");
assert.equal(Object.fromEntries(chaptersOf(handoffDone, false).map((c) => [c.key, c])).score.summary, "91 out of 100");
assert.equal(latestFeed(handoff, false).length, 2, "the robots line and the note stay");

// ---- a matching job claimed twice (a runner restart) says its findings again: they count once ------------
const match1 = [
  ev("geo", "Located the business in Collingwood, Canada", { lat: 44.5, lon: -80.2, locality: "Collingwood" }, "runner"),
  ev("segment", "Buyer segment: Homeowners, 79% fit", { key: "homeowners", label: "Homeowners", fit: 79 }, "runner"),
  ev("competitor", "Found a competitor 2.0 km away: Acme", { name: "Acme", distance_km: 2, bearing_deg: 90 }, "runner"),
  ev("competitor", "Found a competitor 5.1 km away: Acme", { name: "Acme", distance_km: 5.1, bearing_deg: 200 }, "runner"),
  ev("prospect", "Sample prospect in Barrie: Bay Realty (homeowners)", { name: "Bay Realty", segment: "Homeowners", locality: "Barrie" }, "runner"),
  ev("email", "Drafted a first email to Bay Realty", { to: "Bay Realty", subject: "Hi" }, "runner"),
];
const claimedTwice = [...match1, ...match1.map((e) => ev(e.kind, e.text, e.data, "runner"))];
const matchOnce = Object.fromEntries(chaptersOf(claimedTwice).map((c) => [c.key, c])).match;
assert.equal(matchOnce.events.length, match1.length, "each finding once, the newest telling");
assert.equal(matchOnce.events.filter((e) => e.kind === "competitor").length, 2, "two branches of one chain are two competitors");
assert.equal(liveCounts(claimedTwice).matched, 3, "two competitors and one prospect, not six");

// ---- the rail while the screen is behind the server (a replay) ---------------------------------------
const final = SCAN_STAGES.map((key) => ({ key, title: STAGE_TITLES[key], state: (key === "prospects" || key === "email" ? "skipped" : "done") as "done" | "skipped" }));
const early = stagesSeen(feed.slice(0, 6), final);
assert.deepEqual(early.map((s) => s.state), ["done", "done", "running", "pending", "pending", "pending", "pending", "pending"], "a page and a check shown: read and health done, what it sells running");
const late = stagesSeen(feed.slice(0, 18), final);
assert.equal(late.find((s) => s.key === "segments")?.state, "done");
assert.equal(late.find((s) => s.key === "prospects")?.state, "pending", "a stage the scan finished without never runs");
assert.equal(late.find((s) => s.key === "done")?.state, "running", "after the score, the report is what is running");
assert.ok(stagesSeen(feed, final).every((s) => s.state !== "running" || s.key === "done") && stagesSeen(feed, final).find((s) => s.key === "done")?.state === "done");

console.log("site-scan-feed-view: ok");
