/**
 * ai-audit-brief.test.ts — phase 2d of the Free AI Audit: the pre-call
 * research brief, built by code from the client's own website and the
 * answers they gave on the AI-audit form.
 *
 * Pins:
 *   - only a public website is fetched: IP addresses in every spelling,
 *     internal and reserved names, names that point at a private address
 *     (nip.io and the like), ports and credentials are refused, social
 *     profiles are recorded and never fetched, and a redirect into a private
 *     address is not followed;
 *   - fetching is GET only, over HTTPS first whatever the lead typed (asked
 *     twice before plain HTTP), with an honest user agent, manual redirects (at
 *     most five, a malformed one said as such), a size cap and a time budget;
 *     robots.txt is read whole first and obeyed for every request, the home
 *     page and the sitemap included, as RFC 9309 reads it (shared user-agent
 *     lines, our own group, Allow, the query, paths compared percent-encoded
 *     as the standard spells them; one that cannot be read, or has too many
 *     rules, closes the site);
 *   - the checks and the robots.txt matcher run in linear time: 600 KB of each
 *     shape that once took seconds is read well under a second;
 *   - a Verified fact is only what our own fetch measured, and says no more
 *     than it showed: nothing about a site that did not answer, whose home page
 *     did not load, is a parked domain, sends visitors on or frames another
 *     address (the brief carries one gap, with the time), nothing from an inner
 *     page that is not the site (a bot check), nothing from markup in a comment
 *     or a script's text, no "no" from a page cut off at the size limit, a scan
 *     stopped by its limit, a contact or booking page that was not read, or a
 *     form that may be a quote request, no sitemap that was not read, and every
 *     fact citing a request that was made and stored as a source;
 *   - a form answer is only an answer: "constructor" neither crashes the brief
 *     nor scores the lead;
 *   - the brief labels the site's checks Verified and the form's answers
 *     Client-reported; its likely problems carry no number, in what they say or
 *     in how to test them; what could not be checked is listed, never guessed;
 *   - a brief is stored as a version that never changes, with its sources, built
 *     by the tick once the call is booked (each engagement on its own, a failing
 *     one waiting before its next try), again when CC asks, once for two presses
 *     at once, and not after Gate 1; without bravo__241 only the brief stops.
 *
 * Run: node --conditions=react-server --import tsx tests/ai-audit-brief.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@libsql/client";
import { OASIS, USERS, check, finish, login, setupDatabase, setupProjectCustomers } from "./_delivery-harness";

for (const k of ["DASHBOARD_LIVE_SEND", "LIVE_SEND_EMAIL", "LIVE_SEND_AI_AUDIT", "LIVE_SEND_STRIPE_CHECKOUT", "BRAVO_FORCE_DRY_RUN"]) delete process.env[k];

const NOW = () => new Date();

/** scripts/apply_turso_migration.py split_statements: a trigger body stays one statement. */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let depth = 0;
  for (const line of sql.split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("--")) continue;
    buf.push(line);
    const upper = stripped.toUpperCase();
    if (/\bBEGIN\b/.test(upper)) depth += 1;
    if (/\bEND\s*;/.test(upper)) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        out.push(buf.join("\n").trim().replace(/;$/, "").trim());
        buf = [];
        continue;
      }
    }
    if (depth === 0 && stripped.endsWith(";")) {
      out.push(buf.join("\n").trim().replace(/;$/, "").trim());
      buf = [];
    }
  }
  const tail = buf.join("\n").trim().replace(/;$/, "").trim();
  if (tail) out.push(tail);
  return out.filter(Boolean);
}

async function apply(db: Client, file: string) {
  for (const stmt of splitStatements(readFileSync(join(process.cwd(), "database", "turso", file), "utf8"))) await db.execute(stmt);
}

// ---------------------------------------------------------------------------
// A fake web: each address answers from this table, and every request is kept.
// A host with any address in the table answers 404 for the rest; any other
// host cannot be reached. `fail` cannot be reached either (a connection
// reset); `hang` answers only when the request is stopped.
// ---------------------------------------------------------------------------

type Route = { status?: number; type?: string; body?: string; location?: string; fail?: boolean; hang?: boolean };
function fakeWeb(routes: Record<string, Route>) {
  const seen: Array<{ url: string; method: string; redirect: string; ua: string }> = [];
  const origins = new Set(Object.keys(routes).map((u) => new URL(u).origin));
  const fetch = async (url: string, init: { method: string; redirect: string; signal: AbortSignal; headers: Record<string, string> }) => {
    seen.push({ url, method: init.method, redirect: init.redirect, ua: init.headers["user-agent"] ?? "" });
    const r = routes[url];
    if (!r) {
      if (origins.has(new URL(url).origin)) return new Response("<html><title>Not found</title></html>", { status: 404, headers: { "content-type": "text/html" } });
      throw new TypeError("fetch failed");
    }
    if (r.fail) throw new TypeError("fetch failed");
    if (r.hang) return new Promise<Response>((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const headers = new Headers();
    if (r.type !== undefined) headers.set("content-type", r.type);
    else headers.set("content-type", "text/html; charset=utf-8");
    if (r.location) headers.set("location", r.location);
    return new Response(r.status && r.status >= 300 && r.status < 400 ? null : (r.body ?? ""), { status: r.status ?? 200, headers });
  };
  return { fetch, seen };
}

const HOME = `<!doctype html><html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fixture Plumbing | Calgary plumbers</title>
<meta name="description" content="Emergency plumbing in Calgary, 24/7.">
<meta name="generator" content="WordPress 6.6">
<link rel="stylesheet" href="/wp-content/themes/x/style.css">
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123"></script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Plumber","name":"Fixture Plumbing"}</script>
</head><body>
<header><a href="/">Home</a> <a href="/contact/">Contact us</a> <a href="/book">Book a visit</a> <a href="/services">Services</a>
<a href="/pricing">Prices</a> <a href="/about">About</a> <a href="/private/team">Our team</a> <a href="https://elsewhere.example.org/contact">Partner</a>
<a href="/brochure.pdf">Brochure</a></header>
<main><h1>Fast, friendly plumbing</h1><p>${"We fix leaks, drains and water heaters across the city. ".repeat(8)}</p>
<a href="tel:+14035550199">Call (403) 555-0199</a> <a href="mailto:hello@fixture-plumbing.ca">Email us</a>
<form role="search" action="/search"><input type="search" name="s"></form>
</main>
<footer><a href="https://www.facebook.com/fixtureplumbing">Facebook</a> <a href="https://instagram.com/fixtureplumbing">Instagram</a> <a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a></footer>
</body></html>`;

const CONTACT = `<html><head><title>Contact</title></head><body>
<form action="/send" method="post"><input type="text" name="your-name"><input type="email" name="your-email"><textarea name="message"></textarea><button>Send</button></form>
</body></html>`;
const BOOK = `<html><head><title>Book</title></head><body><a href="https://calendly.com/fixture-plumbing/visit">Pick a time</a></body></html>`;
const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://fixture-plumbing.ca/</loc></url></urlset>`;
/** A small home page with two links worth reading. */
const SIMPLE = `<html><head><title>Acme Plumbing</title><meta name="viewport" content="width=device-width"></head><body><p>${"We fix pipes. ".repeat(30)}</p><a href="/contact">Contact</a><a href="/services">Services</a></body></html>`;

const FORM = {
  company: "Fixture Plumbing",
  website: "fixture-plumbing.ca",
  automation_goal: "sales_leadgen",
  bottleneck_detail: "We miss calls when we are on a job and people book someone else.",
  tried_before: "tools",
  current_tools: "Jobber, Gmail, a paper diary",
  monthly_revenue: "50k_250k",
  team_size: "6_20",
  budget: "2k_5k",
  timeframe: "30_days",
};
/** The likely problems drawn from the website (the rest come from the form, or from having no site). */
const WEBSITE_RULES = ["booking-by-hand", "no-way-to-ask", "unmeasured-visitors", "phone-unfriendly", "no-tap-to-call", "not-secure", "chat-without-booking"];
const BUILT = "2026-10-25T22:30:00.000Z";
const BUILT_WORDS = "2026-10-25 22:30 UTC";

async function main() {
  const url = await import("../lib/ai-audit/site-url");
  const checksMod = await import("../lib/ai-audit/site-checks");
  const fetchMod = await import("../lib/ai-audit/site-fetch");
  const briefMod = await import("../lib/ai-audit/brief");
  type SiteTarget = Extract<import("../lib/ai-audit/site-url").SiteTarget, { kind: "site" }>;
  type SiteReport = import("../lib/ai-audit/site-fetch").SiteReport;
  type Brief = ReturnType<typeof briefMod.assembleBrief>;
  const siteOf = (raw: string) => url.siteTarget(raw) as SiteTarget;
  const acme = siteOf("acme.ca");
  let clock = 0;
  const deps = (web: ReturnType<typeof fakeWeb>) => ({ fetch: web.fetch as never, clock: () => (clock += 10) });
  const page = (u: string, html: string, extra: Partial<import("../lib/ai-audit/site-checks").PageSnapshot> = {}) => ({ url: u, finalUrl: u, status: 200, contentType: "text/html", html, bytes: html.length, ms: 420, truncated: false, ...extra });
  /** The brief for a read, put together as buildBrief does. */
  const briefOf = (target: SiteTarget, r: SiteReport, form: Record<string, unknown> | null = null): Brief =>
    briefMod.assembleBrief({
      builtAt: BUILT,
      business: { name: "Acme", type: "local_service" },
      form: form ? { answers: form, at: null } : null,
      site: { target, start: r.start, checks: r.checks, pagesRead: r.pages.filter((p) => p.kind === "site_page" && !p.error && (p.status ?? 0) >= 200 && (p.status ?? 0) < 300).length, notes: r.notes, unread: r.unread },
    });
  /** A likely problem says no number: neither in what it says nor in how to test it. */
  const noDigits = (b: Brief) => {
    for (const h of b.hypotheses) {
      assert.ok(!/\d/.test(h.statement), `a number in: ${h.statement}`);
      assert.ok(!/\d/.test(h.test), `a number in the test: ${h.test}`);
    }
  };

  console.log("which address may be read");
  await check("only a business's own public website is a target; everything else is refused or recorded as social", () => {
    const t = (raw: string) => url.siteTarget(raw);
    assert.deepEqual(t("fixture-plumbing.ca"), { kind: "site", start: "https://fixture-plumbing.ca/", origin: "https://fixture-plumbing.ca", host: "fixture-plumbing.ca", pathPrefix: "/" });
    assert.equal((t("https://www.fixture-plumbing.ca/services?x=1") as { start: string }).start, "https://www.fixture-plumbing.ca/", "the checks start at the home page");
    assert.deepEqual(t("@fixtureplumbing"), { kind: "social", platform: "a social network", url: null });
    assert.equal((t("instagram.com/fixtureplumbing") as { platform: string }).platform, "Instagram");
    assert.equal((t("https://www.google.com/maps/place/Fixture") as { platform: string }).platform, "Google Maps");
    const wix = t("https://acme.wixsite.com/fixture/about") as { start: string; pathPrefix: string };
    assert.deepEqual([wix.start, wix.pathPrefix], ["https://acme.wixsite.com/fixture/", "/fixture"], "a shared builder site starts in its own folder");
    for (const bad of [
      "http://127.0.0.1/", "http://127.0.0.2/", "http://2130706433/", "http://0x7f.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
      "http://169.254.169.254/latest/meta-data", "http://10.0.0.5/", "localhost:3000", "http://localhost/", "metadata.google.internal", "printer.local",
      "acme", "acme.test", "https://user:pw@fixture-plumbing.ca/", "fixture-plumbing.ca:8080", "ftp://fixture-plumbing.ca/",
    ]) {
      assert.equal(t(bad).kind, "none", bad);
    }
    assert.deepEqual(t(""), { kind: "none", reason: "empty" });
    assert.deepEqual(t("call me maybe"), { kind: "none", reason: "not_a_url" });
    assert.equal(url.isPublicHostname("xn--bcher-kva.ch"), true, "an international name is fine");
  });
  await check("names that point at a private address are refused, as the target and as a redirect hop (review 9a)", async () => {
    for (const bad of [
      "127.0.0.1.nip.io", "http://169.254.169.254.nip.io/latest/meta-data", "10.0.0.1.sslip.io", "app.xip.io", "localtest.me", "shop.lvh.me", "vcap.me",
      "a.traefik.me", "kubernetes.default.svc", "api.cluster.local", "nas.home.arpa", "printer.lan",
      // review 2, finding 8a
      "127.0.0.1.xip.name", "shop.lacolhost.com", "localho.st", "app.local.gd", "fuf.me", "make-1.2.3.4-rebind-127.0.0.1-rr.1u.ms", "10.0.0.1.ip.mrtn.dk",
    ]) {
      assert.equal(url.siteTarget(bad).kind, "none", bad);
    }
    const hop = await fetchMod.readPage("https://acme.ca/", deps(fakeWeb({ "https://acme.ca/": { status: 302, location: "http://127.0.0.1.nip.io/admin" } })), { accept: "html", deadline: clock + 1_000_000 });
    assert.equal(hop.ok ? null : hop.error, "redirected_off_the_public_web");
  });
  await check("a lead who typed http:// is read over HTTPS first (review 3a)", () => {
    const typed = siteOf("http://acme.ca/about");
    assert.deepEqual([typed.start, typed.origin], ["https://acme.ca/", "https://acme.ca"]);
  });

  console.log("the checks");
  await check("a well-kept site: every check says what it found and where", () => {
    const res = checksMod.runSiteChecks({
      pages: [page("https://fixture-plumbing.ca/", HOME), page("https://fixture-plumbing.ca/contact/", CONTACT), page("https://fixture-plumbing.ca/book", BOOK)],
      https: { served: true, httpRedirects: true },
      sitemap: { found: true, url: "https://fixture-plumbing.ca/sitemap.xml" },
    });
    const by = new Map(res.map((c) => [c.key, c]));
    for (const k of ["https", "mobile_viewport", "title", "meta_description", "click_to_call", "email_link", "contact_form", "online_booking", "analytics", "platform", "structured_data", "social_links", "sitemap", "html_size", "response_time"] as const) {
      assert.equal(by.get(k)?.status, "yes", `${k}: ${by.get(k)?.detail}`);
    }
    assert.equal(by.get("live_chat")?.status, "no");
    assert.deepEqual(by.get("online_booking")?.found, ["Calendly"]);
    assert.equal(by.get("online_booking")?.evidence?.url, "https://fixture-plumbing.ca/book");
    assert.deepEqual(by.get("platform")?.found, ["WordPress"]);
    assert.deepEqual(by.get("structured_data")?.found, ["Plumber"]);
    assert.deepEqual(by.get("social_links")?.found, ["Facebook", "Instagram"], "a share button is not a profile");
    assert.equal(by.get("contact_form")?.evidence?.url, "https://fixture-plumbing.ca/contact/", "the site search box is not a contact form");
    assert.equal(res.length, checksMod.CHECK_KEYS.length);
  });
  await check("a bare site says no where it shows nothing; a page that builds itself in the browser says unknown", () => {
    const bare = `<html><head><title>Old Shop</title></head><body><p>${"We sell things. ".repeat(30)}</p><form action="/search"><input name="q"></form></body></html>`;
    const r = new Map(checksMod.runSiteChecks({ pages: [page("http://old-shop.ca/", bare)], https: { served: false, httpRedirects: null }, sitemap: { found: false, url: null } }).map((c) => [c.key, c.status]));
    for (const k of ["https", "mobile_viewport", "meta_description", "click_to_call", "contact_form", "online_booking", "live_chat", "analytics", "structured_data", "social_links", "sitemap"] as const) assert.equal(r.get(k), "no", k);
    const spa = `<html><head><title>App</title><script src="/static/app.js"></script></head><body><div id="root"></div></body></html>`;
    const s = new Map(checksMod.runSiteChecks({ pages: [page("https://spa-shop.ca/", spa)], https: { served: true, httpRedirects: null }, sitemap: null }).map((c) => [c.key, c.status]));
    for (const k of ["click_to_call", "contact_form", "online_booking", "live_chat", "analytics", "social_links"] as const) assert.equal(s.get(k), "unknown", k);
    assert.equal(s.get("sitemap"), "unknown");
  });
  await check("a hostile page full of unclosed tags is read in linear time", () => {
    const hostile = [
      "<a ".repeat(150_000),
      "<script>".repeat(40_000),
      "<form>".repeat(40_000) + "<input name=email>".repeat(1_000),
      "<meta name=x content='".repeat(30_000),
      "<<<<".repeat(100_000),
      `<a href="${"x".repeat(200_000)}`,
    ];
    for (const html of hostile) {
      const started = Date.now();
      checksMod.runSiteChecks({ pages: [page("https://hostile.ca/", html.slice(0, 600_000))], https: { served: true, httpRedirects: null }, sitemap: null });
      checksMod.pagesToRead(page("https://hostile.ca/", html.slice(0, 600_000)), () => true);
      checksMod.visibleText(html.slice(0, 600_000));
      const took = Date.now() - started;
      assert.ok(took < 1_500, `took ${took} ms on ${JSON.stringify(html.slice(0, 20))}`);
    }
  });
  await check("600 KB of each shape that once took seconds is read well under a second (review 2)", () => {
    const CAP = 600_000;
    const fill = (unit: string) => unit.repeat(Math.ceil(CAP / unit.length)).slice(0, CAP);
    const shapes = [
      fill("connect.facebook.net/"), // the Meta Pixel signature, never completed (was 24.6 s)
      fill(`<a ${"a".repeat(3_990)}>`), // an attribute name as long as a tag may be (was 8 to 12 s)
      fill(`<meta ${"a".repeat(3_990)}>`), // the same, in the tag read three times a page
      fill(`<form ${"a".repeat(3_990)}>`),
      fill(`<a ${"b=c ".repeat(990)}d="x>`), // many attributes, the last quote never closed
      `gtag(${" ".repeat(CAP - 5)}`,
      fill(`GTM-${"A".repeat(100)}_`),
      fill(`cdn${"1".repeat(200)}`),
      fill('<script type="application/ld+json">'), // structured-data blocks never closed
      // Each element is read whole now (review 2, finding 1): forms, scripts and tags of any length, never overlapping.
      fill('<form><textarea></textarea><input type="password" name="p"><input name="message"></form>'),
      fill('<form action="/x"><input name="a">'), // forms inside forms, never closed
      `<form>${fill("</formx")}`, // close tags that are not one
      fill('<script type="application/ld+json">{"@type":"LocalBusiness","a":[1,2]}</script>'),
      `<script type="application/ld+json">${fill("[")}`, // one block, nested as deep as the page
      fill(`<a href="tel:1" data-x="${"y".repeat(5_000)}">`), // tags longer than the old limit
      fill('itemtype="https://schema.org/A" typeof="schema:B" vocab="https://schema.org/" typeof="C" '),
      fill("itemtype = ' ".padEnd(40, " ")),
      fill("This domain is parked. "),
      // Comments and the text of scripts and styles, blanked in one pass (review 3, finding 4), and the stubs and forms read after it (findings 1, 2).
      fill("<!--"),
      fill("<!---->"),
      `<!--${fill("-")}`,
      fill("<!--<script>"),
      fill("<script><!--"),
      fill("<style></style><!-- --!>"),
      fill("</script><script>"),
      fill('<meta http-equiv="refresh" content="0;'),
      fill("<frameset><frame "),
      fill('<form><input name="name"><input name="email"><button>'),
    ];
    for (const html of shapes) {
      const started = performance.now();
      checksMod.runSiteChecks({ pages: [page("https://hostile.ca/", html)], https: { served: true, httpRedirects: null }, sitemap: null });
      checksMod.pagesToRead(page("https://hostile.ca/", html), () => true);
      checksMod.visibleText(html);
      checksMod.notTheSite(page("https://hostile.ca/", html));
      const took = performance.now() - started;
      assert.ok(took < 500, `took ${took.toFixed(0)} ms on ${JSON.stringify(html.slice(0, 24))}`);
    }
  });
  await check("a page cut off at the size limit says unknown, never no, for what the part read does not show (review 4)", () => {
    // A heavy page builder's home page: the footer with the phone and social links is past 600 KB.
    const head = `<html><head><title>Acme</title><meta name="viewport" content="width=device-width"></head><body><p>${"We fix pipes. ".repeat(40)}</p><style>`;
    const html = (head + "a{b:c}".repeat(110_000)).slice(0, 600_000);
    const res = checksMod.runSiteChecks({ pages: [page("https://acme.ca/", html, { truncated: true, bytes: 600_000 })], https: { served: true, httpRedirects: true }, sitemap: null });
    const by = new Map(res.map((c) => [c.key, c]));
    for (const k of ["click_to_call", "email_link", "contact_form", "social_links", "meta_description"] as const) {
      assert.equal(by.get(k)?.status, "unknown", k);
      assert.equal(by.get(k)?.detail, "Not found in what was read, but the home page is too long to read whole (600 KB) and only part of it was read, so it may be in the rest.");
    }
    assert.equal(by.get("title")?.status, "yes", "what was found is still found");
    assert.equal(by.get("mobile_viewport")?.status, "yes");
    assert.match(by.get("html_size")?.detail ?? "", /at least 600 KB/);
    const b = briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Acme", type: "local_service" }, form: null, site: { target: acme, checks: res, pagesRead: 1, notes: [] } });
    assert.ok(!b.facts.some((f) => f.id === "site:click_to_call" || f.id === "site:social_links"), "an absence in a cut-off page is not a fact");
    assert.ok(!b.hypotheses.some((h) => h.id === "no-tap-to-call"));
    assert.ok(b.gaps.some((g) => g.startsWith("Tap-to-call phone link: Not found in what was read")));
  });
  await check("a home page that did not load gives no checks: another page never stands in for it (review 4)", () => {
    const contact = `<html><head><title>Contact Acme</title></head><body>${"x ".repeat(200)}<a href="tel:+14165551234">call</a></body></html>`;
    assert.deepEqual(checksMod.runSiteChecks({ pages: [page("https://acme.ca/", SIMPLE, { status: 404 }), page("https://acme.ca/contact", contact)], https: { served: true, httpRedirects: true }, sitemap: null }), []);
    assert.deepEqual(checksMod.runSiteChecks({ pages: [], https: { served: false, httpRedirects: null }, sitemap: null }), [], "and nothing read says nothing, not even about HTTPS");
  });
  await check("a capital I with a dot before a link does not hide it: only A to Z are lowered (review 9d)", () => {
    const html = `<html><head><title>T</title></head><body><p>${String.fromCharCode(0x130).repeat(20)}</p><a href="tel:+14165551234">Call</a><p>${"word ".repeat(60)}</p></body></html>`;
    assert.equal(checksMod.asciiLower(html).length, html.length);
    const tel = checksMod.runSiteChecks({ pages: [page("https://acme.ca/", html)], https: { served: true, httpRedirects: true }, sitemap: null }).find((c) => c.key === "click_to_call");
    assert.equal(tel?.status, "yes", tel?.detail);
  });
  /** The checks of one home page with this in its body (and `head` in its head): enough text that it does not build itself in the browser. */
  const PAD = `<p>${"We fix pipes and drains across the city. ".repeat(12)}</p>`;
  const checksOn = (body: string, head = "", extra: Partial<import("../lib/ai-audit/site-checks").PageSnapshot> = {}) =>
    new Map(
      checksMod
        .runSiteChecks({ pages: [page("https://acme.ca/", `<html><head><title>Acme</title>${head}</head><body>${PAD}${body}</body></html>`, extra)], https: { served: true, httpRedirects: true }, sitemap: null })
        .map((c) => [c.key, c]),
    );
  await check("a scan stopped by its limit says unknown, never no; a long tag or a page-wide form is read whole (review 2, finding 1)", () => {
    // 4,000 links before the footer's phone link: 85 KB, not cut off.
    const many = checksOn(`${'<a href="/p/1">x</a> '.repeat(4_000)}<footer><a href="tel:+14035550199">Call us</a> <a href="mailto:a@acme.ca">Email</a></footer>`);
    assert.equal(many.get("click_to_call")?.status, "unknown");
    assert.equal(many.get("click_to_call")?.detail, "Not found in what was read, but the home page has more than 3,000 links, and only the first 3,000 were read, so it may be in the rest.");
    assert.equal(many.get("email_link")?.status, "unknown");
    assert.equal(many.get("social_links")?.status, "unknown");
    // The pages to read were chosen from those 3,000 links: the contact and booking pages may be among the rest.
    assert.equal(many.get("contact_form")?.status, "unknown");
    assert.equal(many.get("online_booking")?.status, "unknown");
    const b = briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Acme", type: "local_service" }, form: null, site: { target: acme, checks: [...many.values()], pagesRead: 1, notes: [] } });
    assert.ok(!b.hypotheses.some((h) => ["no-tap-to-call", "no-way-to-ask", "booking-by-hand"].includes(h.id)), b.hypotheses.map((h) => h.id).join(","));
    assert.ok(b.gaps.includes("Tap-to-call phone link: Not found in what was read, but the home page has more than 3,000 links, and only the first 3,000 were read, so it may be in the rest."));
    // 3,000 links are all read: a "no" there is a no.
    assert.equal(checksOn('<a href="/p/1">x</a> '.repeat(2_990)).get("click_to_call")?.status, "no");
    // A page-wide form (an ASP.NET page) of 78 KB holding the contact fields is read to its end.
    const wide = checksOn(`<form method="post" action="./default.aspx">${"<p>content filler paragraph</p>".repeat(2_500)}<input type="text" name="your-name"><input type="email" name="your-email"><textarea name="message"></textarea><input type="submit" value="Send"></form>`);
    assert.equal(wide.get("contact_form")?.status, "yes", wide.get("contact_form")?.detail);
    // A phone link whose tag carries a 4,100-character attribute is read.
    const longTag = checksOn(`<a href="tel:+14035550199" data-x="${"y".repeat(4_100)}">Call</a>`);
    assert.equal(longTag.get("click_to_call")?.status, "yes");
    // More meta tags than are read: the description may be among the rest.
    assert.equal(checksOn("", '<meta name="x" content="y">'.repeat(3_001)).get("meta_description")?.status, "unknown");
    // The scanner says when it stopped short, and only then.
    const scan = (html: string) => {
      const s: import("../lib/ai-audit/site-checks").Scan = { capped: null };
      return [checksMod.tagsOf(html, "a", undefined, s).length, s.capped];
    };
    assert.deepEqual(scan("<a>".repeat(3_000)), [3_000, null]);
    assert.deepEqual(scan("<a>".repeat(3_001)), [3_000, "has more than 3,000 links, and only the first 3,000 were read"]);
  });
  await check("a Verified sentence says no more than was seen: forms, the viewport, structured data, the platform (review 2, finding 7)", () => {
    for (const [label, form] of [
      ["a login with an email", `<form action="/login" method="post"><input type="email" name="user_email"><input type="password" name="pw"><button>Log in</button></form>`],
      ["a login with a user name", `<form action="/login"><input type="text" name="username"><input type="password" name="password"></form>`],
      ["a newsletter sign-up", `<form action="/subscribe"><input type="text" name="FNAME"><input type="email" name="EMAIL"><button>Join</button></form>`],
    ]) {
      assert.equal(checksOn(form).get("contact_form")?.status, "no", label);
    }
    const contact = checksOn(`<form action="/send"><input name="your-name"><input type="email" name="email"><textarea name="message"></textarea></form>`).get("contact_form");
    assert.deepEqual([contact?.status, contact?.detail], ["yes", "The site has a contact form (a form with a message field)."]);
    assert.equal(checksOn(`<form action="/send"><input name="name"><input type="email" name="email"><input name="your-question"></form>`).get("contact_form")?.status, "yes", "a field named for a message, without a text box");
    assert.equal(checksOn(`<form id="research-request" action="/send"><input name="name"><input type="email" name="email"><textarea name="message"></textarea></form>`).get("contact_form")?.status, "yes", "a form named for research is not a site search");
    const signUp = checksOn(`<form action="/join"><input type="email" name="email"><input type="password" name="pw"><textarea name="about"></textarea></form>`).get("contact_form");
    assert.deepEqual([signUp?.status, signUp?.detail], ["unknown", "A form on the home page has a message field but also asks for a password, so whether it is a contact form is not known."]);
    const service = checksOn(`<iframe src="https://form.typeform.com/to/abc123"></iframe>`).get("contact_form");
    assert.deepEqual([service?.status, service?.detail], ["yes", "The site has a form from Typeform; what it asks for is not in the page's HTML."]);
    // A viewport setting without width=device-width is said as seen, with the tag as evidence.
    const vp = checksOn("", '<meta name="viewport" content="initial-scale=1.0, maximum-scale=1.0">').get("mobile_viewport");
    assert.equal(vp?.status, "no");
    assert.equal(vp?.detail, 'The home page\'s viewport setting ("initial-scale=1.0, maximum-scale=1.0") does not include width=device-width, so phones may not fit it to the screen.');
    assert.match(vp?.evidence?.excerpt ?? "", /initial-scale=1\.0/);
    assert.equal(checksOn("").get("mobile_viewport")?.detail, "The home page has no mobile viewport setting, so phones may show it zoomed out.");
    // Microdata and RDFa are structured data too.
    assert.deepEqual(checksOn('<div itemscope itemtype="https://schema.org/LocalBusiness"><span itemprop="name">Acme</span></div>').get("structured_data")?.found, ["LocalBusiness"]);
    assert.deepEqual(checksOn('<div vocab="https://schema.org/" typeof="Plumber"><span property="name">Acme</span></div>').get("structured_data")?.found, ["Plumber"]);
    assert.deepEqual(checksOn('<div typeof="schema:Dentist">Acme</div>').get("structured_data")?.found, ["Dentist"]);
    assert.equal(checksOn('<div typeof="Plumber">Acme</div>').get("structured_data")?.status, "no", "a bare type with no schema.org vocabulary is not schema.org");
    // One file from another site's /wp-content/ is a sign of WordPress; two kinds of sign are WordPress.
    const one = checksOn('<img src="https://blog.example.org/wp-content/uploads/a.jpg">').get("platform");
    assert.deepEqual([one?.status, one?.detail, one?.found], ["yes", "The site shows signs of WordPress.", ["WordPress"]]);
    const two = checksOn('<link rel="stylesheet" href="/wp-content/themes/x/style.css"><script src="/wp-includes/js/jquery.min.js"></script>').get("platform");
    assert.equal(two?.detail, "The site is built on WordPress.");
    const mixed = checksOn('<script src="https://cdn.shopify.com/s/a.js"></script><script>Shopify.theme = {};</script><img src="https://blog.example.org/wp-content/uploads/a.jpg">').get("platform");
    assert.equal(mixed?.detail, "The site is built on Shopify, and shows signs of WordPress.");
  });
  // Review 3, finding 1: a quote or call-back form read as "None of 3 pages has a contact form", and raised no-way-to-ask.
  await check("a quote or call-back form is a way to get in touch; a form that may be one is unknown, never a Verified no (review 3, finding 1)", () => {
    const lead = '<form action="/get-quote" method="post"><input type="text" name="full_name"><input type="tel" name="phone"><input type="email" name="email"><select name="service"><option>Drains</option></select><button type="submit">Get my free quote</button></form>';
    const quote = checksOn(lead).get("contact_form");
    assert.deepEqual([quote?.status, quote?.detail], ["yes", "The site has a contact form (a form that asks for a phone number)."]);
    assert.equal(checksOn('<form action="/call-back"><input name="name"><input name="phone"><button>Call me back</button></form>').get("contact_form")?.status, "yes", "a call-back form");
    // A name and an email, and nothing that says what for: a quote request, or a sign-up.
    const maybe = checksOn('<form action="/request"><input name="name"><input type="email" name="email"><input type="date" name="day"><button>Send</button></form>').get("contact_form");
    assert.deepEqual([maybe?.status, maybe?.detail], ["unknown", "A form on the home page asks for a name or an email but has no message or phone field, so whether it is a contact form is not known."]);
    assert.equal(checksOn('<form action="/subscribe"><input type="email" name="email"><input type="tel" name="sms"><button>Subscribe</button></form>').get("contact_form")?.status, "no", "a sign-up that says it is one is not a contact form");
    const b = briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Acme", type: "local_service" }, form: null, site: { target: acme, checks: [...checksOn(lead).values()], pagesRead: 1, notes: [] } });
    assert.ok(!b.facts.some((f) => f.id === "site:contact_form" && f.statement.startsWith("None of")), "no Verified no");
    assert.ok(!b.hypotheses.some((h) => h.id === "no-way-to-ask"));
  });
  // Review 3, finding 4: a commented-out form, phone link, viewport, booking link or JSON-LD block, and a form in a script's text, each read "yes".
  await check("markup in a comment, an IE conditional comment or a script's text is not part of the page; the tools its scripts load still are (review 3, finding 4)", () => {
    const form = '<form action="/send"><input name="name"><input type="email" name="email"><textarea name="message"></textarea></form>';
    for (const [label, body, key] of [
      ["a commented-out form", `<!-- ${form} -->`, "contact_form"],
      ["a form in an IE conditional comment", `<!--[if IE]>${form}<![endif]-->`, "contact_form"],
      ["a form in a script's template", `<script type="text/template">${form}</script>`, "contact_form"],
      ["a form in a script's string", `<script>var f = '${form}';</script>`, "contact_form"],
      ["a commented-out phone link", '<!-- <a href="tel:+14035550199">Call</a> -->', "click_to_call"],
      ["a commented-out booking link", "<!-- calendly.com/acme -->", "online_booking"],
      ["a commented-out JSON-LD block", '<!-- <script type="application/ld+json">{"@type":"Plumber"}</script> -->', "structured_data"],
    ] as const) {
      assert.equal(checksOn(body).get(key)?.status, "no", label);
    }
    assert.equal(checksOn("", '<!-- <meta name="viewport" content="width=device-width"> -->').get("mobile_viewport")?.status, "no", "a commented-out viewport");
    // What is live is still read: a script's text, one that hides itself in "<!--", and the markup after a comment, an empty one included.
    const live = checksOn(`<!-- Google tag --><script><!--\ngtag('config', 'G-ABC123');\n//--></script><!-- --><a href="tel:+14035550199">Call</a><!---><a href="mailto:a@acme.ca">Email</a>`);
    assert.deepEqual([live.get("analytics")?.status, live.get("click_to_call")?.status, live.get("email_link")?.status], ["yes", "yes", "yes"]);
    assert.equal(checksOn('<script src="https://embed.tawk.to/abc"></script>').get("live_chat")?.status, "yes");
    assert.equal(checksOn('<script type="application/ld+json">{"@type":"Plumber"}</script>').get("structured_data")?.status, "yes");
    // Both copies are the page's length, so every index read from them points into the page.
    const html = '<p>a</p><!-- <a href="tel:1"> --><script>var s = "<!--";</script><a href="tel:2">x</a>';
    const v = checksMod.liveViews(html);
    assert.deepEqual([v.live.length, v.markup.length], [html.length, html.length]);
    assert.ok(!v.live.includes("tel:1") && v.live.includes('var s = "<!--"') && !v.markup.includes("var s") && v.markup.includes("tel:2"));
  });
  // Review 3, finding 5: a Buy Button (cdn.shopify.com and a .myshopify.com address) read as "built on Shopify"; HubSpot's forms script alone as a form.
  await check("a Shopify Buy Button is a sign of Shopify, not a Shopify site; HubSpot's forms script alone is not a form (review 3, finding 5)", () => {
    const buy = checksOn('<img src="https://cdn.shopify.com/s/files/1/a.png"><script>ShopifyBuy.buildClient({ domain: "acme.myshopify.com" });</script><link rel="stylesheet" href="/wp-content/themes/x/style.css">').get("platform");
    assert.equal(buy?.detail, "The site shows signs of WordPress and Shopify.");
    assert.equal(checksOn('<link rel="stylesheet" href="https://cdn.shopify.com/s/files/1/t/1/assets/theme.css"><script>Shopify.theme = {"name":"Dawn"};</script>').get("platform")?.detail, "The site is built on Shopify.");
    const script = checksOn("", '<script src="https://js.hsforms.net/forms/embed/v2.js"></script>').get("contact_form");
    assert.deepEqual([script?.status, script?.detail], ["unknown", "The HubSpot forms script is loaded on the home page, but no form from it is in the page's HTML, so whether the site has a contact form is not known."]);
    const hubspot = checksOn('<script>hbspt.forms.create({ region: "na1", portalId: "1", formId: "a" });</script>', '<script src="https://js.hsforms.net/forms/embed/v2.js"></script>').get("contact_form");
    assert.deepEqual([hubspot?.status, hubspot?.detail], ["yes", "The site has a form from HubSpot; what it asks for is not in the page's HTML."]);
  });
  await check("the pages worth reading are the site's own contact, booking, services, pricing and about pages", () => {
    const sameSite = (u: URL) => u.hostname === "fixture-plumbing.ca";
    const picked = checksMod.pagesToRead(page("https://fixture-plumbing.ca/", HOME), sameSite);
    assert.deepEqual(
      picked.map((p) => [p.url, p.kind]),
      [
        ["https://fixture-plumbing.ca/contact/", "contact"],
        ["https://fixture-plumbing.ca/book", "booking"],
        ["https://fixture-plumbing.ca/services", "services"],
        ["https://fixture-plumbing.ca/pricing", "pricing"],
        ["https://fixture-plumbing.ca/about", "about"],
        ["https://fixture-plumbing.ca/private/team", "about"],
      ],
      "each with the kind it was chosen as",
    );
    const long = `<html><body><a href="/contact-${"a".repeat(600)}">Contact</a> <a href="/contact">Contact</a></body></html>`;
    assert.deepEqual(checksMod.pagesToRead(page("https://acme.ca/", long), () => true).map((p) => p.url), ["https://acme.ca/contact"], "an address longer than 500 characters is not read");
  });
  await check("robots.txt: the sitemap is found and closed paths are respected", () => {
    const r = checksMod.readRobots("User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nDisallow: /*.php$\nSitemap: https://fixture-plumbing.ca/sitemap.xml\n");
    assert.deepEqual(r, { sitemaps: ["https://fixture-plumbing.ca/sitemap.xml"], allow: [], disallow: ["/private/", "/*.php$"], tooMany: false });
    assert.equal(checksMod.robotsAllow("/private/area", r), false);
    assert.equal(checksMod.robotsAllow("/index.php", r), false);
    assert.equal(checksMod.robotsAllow("/index.php?x=1", r), true);
    assert.equal(checksMod.robotsAllow("/contact/", r), true);
  });
  await check("robots.txt groups as RFC 9309 reads them: shared user-agent lines, our own group, Allow, the query (review 5)", () => {
    const allow = (text: string, path: string) => checksMod.robotsAllow(path, checksMod.readRobots(text));
    assert.equal(allow("User-agent: *\nUser-agent: Googlebot\nDisallow: /contact\n", "/contact"), false, "consecutive user-agent lines share one group");
    const ours = "User-agent: *\nDisallow: /\n\nUser-agent: OASIS-AI-Audit\nDisallow: /private\n";
    assert.deepEqual([allow(ours, "/"), allow(ours, "/private/x")], [true, false], "the group naming us is the one we follow");
    assert.equal(allow("User-agent: oasis-ai-audit/1.0\nDisallow: /x\n", "/x"), false, "matched without case, version or comment");
    assert.equal(allow("User-agent: OASIS-AI-Audit\nDisallow: /a\n\nUser-agent: OASIS-AI-Audit\nDisallow: /b\n", "/b"), false, "two groups for us are one");
    assert.equal(allow("User-agent: *\nAllow: /contact\nDisallow: /\n", "/contact"), true, "the longer rule wins");
    assert.equal(allow("User-agent: *\nAllow: /contact\nDisallow: /\n", "/about"), false);
    assert.equal(allow("User-agent: *\nAllow: /page\nDisallow: /page\n", "/page"), true, "a tie goes to Allow");
    assert.equal(allow("User-agent: *\nDisallow: /*?\n", "/contact?ref=1"), false, "the query is matched too");
    assert.equal(allow("User-agent: *\nDisallow: /*?\n", "/contact"), true);
    assert.equal(allow("Disallow: /\nUser-agent: *\nDisallow:\n", "/anything"), true, "a rule outside any group, and an empty Disallow, close nothing");
    assert.equal(allow(`${String.fromCharCode(0xfeff)}User-agent: *\nDisallow: /x\n`, "/x"), false, "a byte-order mark does not hide the first group");
    assert.deepEqual(checksMod.readRobots(`Sitemap: https://acme.ca/${"s".repeat(600)}\nSitemap: https://acme.ca/sm.xml\n`).sitemaps, ["https://acme.ca/sm.xml"], "a sitemap address too long to be one is skipped (review 9b)");
  });
  await check("a robots.txt rule is matched with no pattern: * is any run of characters, a final $ anchors the end (review 1)", () => {
    const m = checksMod.robotsMatch;
    for (const [path, rule, want] of [
      ["/fish", "/fish", true], ["/fish.html", "/fish", true], ["/fish/salmon.html", "/fish", true], ["/Fish.asp", "/fish", false], ["/catfish", "/fish", false],
      ["/fish/", "/fish*", true], ["/fish/?id=x", "/fish/", true], ["/fish", "/fish/", false],
      ["/index.php", "/*.php", true], ["/folder/filename.php?parameters", "/*.php", true], ["/folder/any.php.file.html", "/*.php", true], ["/windows.PHP", "/*.php", false],
      ["/filename.php", "/*.php$", true], ["/filename.php?parameters", "/*.php$", false], ["/filename.php5", "/*.php$", false],
      ["/fishheads/catfish.php?parameters", "/fish*.php", true], ["/Fish.PHP", "/fish*.php", false],
      ["/", "/$", true], ["/a", "/$", false], ["/abab", "/*ab*ab$", true], ["/aba", "/*ab*ba$", false], ["/anything", "*", true],
    ] as const) {
      assert.equal(m(path, rule), want, `${rule} on ${path}`);
    }
  });
  await check("robots.txt is read whole, and paths and rules are compared as RFC 9309 spells them (review 2, finding 2)", () => {
    const allow = (text: string, path: string) => checksMod.robotsAllow(path, checksMod.readRobots(text));
    const comments = Array.from({ length: 2_100 }, (_, i) => `# comment ${i}`).join("\n");
    assert.equal(allow(`${comments}\nUser-agent: *\nDisallow: /\n`, "/contact"), false, "a group after line 2,000 is read");
    const e = String.fromCharCode(0xe9);
    const cafe = new URL(`https://acme.ca/caf${e}/menu`);
    assert.equal(cafe.pathname, "/caf%C3%A9/menu");
    assert.equal(allow(`User-agent: *\nDisallow: /caf${e}\n`, cafe.pathname), false, "a rule outside ASCII closes the path the URL parser encodes");
    assert.equal(allow("User-agent: *\nDisallow: /caf%c3%a9\n", cafe.pathname), false, "percent-encoding's hex is compared without case");
    assert.equal(allow("User-agent: *\nDisallow: /private\n", "/%70rivate/x"), false, "an encoded letter is the letter");
    assert.equal(allow("User-agent: *\nDisallow: /%7Euser\n", new URL("https://acme.ca/~user/x").pathname), false);
    assert.equal(allow("User-agent: *\nDisallow: /a b\n", new URL("https://acme.ca/a b").pathname), false, "a space in a rule is the URL's %20");
    assert.equal(allow("User-agent: *\nDisallow: /a%2Fb\n", "/a/b"), true, "an encoded slash is not a slash");
    assert.equal(allow("User-agent: *\nDisallow: /Private\n", "/private"), true, "a path is compared with its case");
    assert.equal(checksMod.robotsNormal(`/a%2fb%41${e}?q=%7e`), "/a%2FbA%C3%A9?q=~");
    // More rules for us than are followed: nothing may be read. Another agent's rules do not count.
    const rules = (n: number) => Array.from({ length: n }, (_, i) => `Disallow: /x${i}`).join("\n");
    const tooMany = checksMod.readRobots(`User-agent: *\n${rules(checksMod.MAX_ROBOTS_RULES + 1)}\n`);
    assert.deepEqual([tooMany.tooMany, checksMod.robotsAllow("/contact", tooMany)], [true, false]);
    assert.equal(checksMod.readRobots(`User-agent: *\n${rules(checksMod.MAX_ROBOTS_RULES)}\n`).tooMany, false, "up to the limit, every rule is followed");
    assert.equal(checksMod.readRobots(`User-agent: *\nDisallow: /a\n\nUser-agent: *\n${rules(checksMod.MAX_ROBOTS_RULES)}\n`).tooMany, true, "groups for us are counted together");
    assert.equal(checksMod.readRobots(`User-agent: Googlebot\n${rules(checksMod.MAX_ROBOTS_RULES + 1)}\n\nUser-agent: *\nDisallow: /private\n`).tooMany, false);
    // A file cut off at the size limit: its last line is read only when it closes.
    const cutAllow = checksMod.readRobots("User-agent: *\nDisallow: /\nAllow: /cont", checksMod.ROBOTS_AGENT, true);
    assert.equal(checksMod.robotsAllow("/contact-us", cutAllow), false, "an Allow cut short opens nothing");
    assert.equal(checksMod.robotsAllow("/private-area", checksMod.readRobots("User-agent: *\nDisallow: /priv", checksMod.ROBOTS_AGENT, true)), false, "a Disallow cut short still closes");
    assert.equal(checksMod.robotsAllow(cafe.pathname, checksMod.readRobots(`User-agent: *\nDisallow: /caf${String.fromCharCode(0xfffd)}`, checksMod.ROBOTS_AGENT, true)), false, "a character cut in half is left out");
  });
  await check("robots.txt rules are matched in linear time: the rule that ran past a minute takes a moment (review 1)", () => {
    const nine = checksMod.readRobots(`User-agent: *\nDisallow: /${"*a".repeat(9)}*b\n`);
    let started = performance.now();
    assert.equal(checksMod.robotsAllow(`/contact-${"a".repeat(490)}`, nine), true);
    assert.ok(performance.now() - started < 50, `took ${(performance.now() - started).toFixed(0)} ms`);
    // 600 KB of such rules, each against ten long paths.
    const files = [
      `User-agent: *\n${Array.from({ length: 2_000 }, (_, i) => `Disallow: /${"*a".repeat(150)}*b${i}`).join("\n")}`.slice(0, 600_000),
      `User-agent: *\n${Array.from({ length: 1_999 }, () => `Disallow: /*${"a".repeat(250)}b*`).join("\n")}`,
      `User-agent: *\n${Array.from({ length: 1_999 }, (_, i) => `${i % 2 ? "Allow" : "Disallow"}: /${"*ab".repeat(20)}$`).join("\n")}`,
      // The whole file is read now (review 2, finding 2): 600 KB of comments before the group, a line with no colon,
      // rules of stray "%" and of letters outside ASCII to encode, and more rules than are followed.
      `${"# a comment\n".repeat(49_000)}User-agent: *\nDisallow: /x\n`,
      `User-agent: *\n${"a".repeat(599_000)}`,
      `User-agent: *\nDisallow: /${"%".repeat(599_000)}`,
      `User-agent: *\nDisallow: /${String.fromCharCode(0xe9).repeat(299_000)}`,
      `User-agent: *\n${"Disallow: /%41%42*\n".repeat(31_000)}`,
    ];
    for (const text of files) {
      started = performance.now();
      const rules = checksMod.readRobots(text);
      for (let i = 0; i < 10; i++) checksMod.robotsAllow(`/${"ab".repeat(249)}`, rules);
      const took = performance.now() - started;
      assert.ok(took < 500, `took ${took.toFixed(0)} ms on ${JSON.stringify(text.slice(14, 40))}`);
    }
  });
  // Review 3, finding 3: "." stops at U+2028 and U+2029, so such a comment was kept and its rule dropped; an apostrophe never matched the %27 asked for.
  await check("robots.txt: a line with U+2028 or U+2029 in it keeps its rule, and an apostrophe matches the %27 a query is asked with (review 3, finding 3)", () => {
    const allow = (text: string, path: string) => checksMod.robotsAllow(path, checksMod.readRobots(text));
    for (const sep of [0x2028, 0x2029]) {
      const c = String.fromCharCode(sep);
      assert.equal(allow(`User-agent: *\nDisallow: /contact # keep out${c}\n`, "/contact"), false, `a comment ending in U+${sep.toString(16)}`);
      assert.equal(allow(`User-agent: *\nDisallow: /contact # a${c}b\n`, "/contact"), false, `U+${sep.toString(16)} inside a comment`);
    }
    const q = new URL("https://acme.ca/x?a='b'");
    assert.equal(q.search, "?a=%27b%27", "the URL parser encodes an apostrophe in a query");
    assert.equal(allow("User-agent: *\nDisallow: /x?a='b'\n", q.pathname + q.search), false);
    assert.equal(allow("User-agent: *\nDisallow: /a%27b\n", new URL("https://acme.ca/a'b").pathname), false, "in a path, too, an apostrophe and %27 are one");
  });

  console.log("reading a site");
  const site = url.siteTarget("fixture-plumbing.ca") as SiteTarget;
  const ROUTES: Record<string, Route> = {
    "https://fixture-plumbing.ca/": { body: HOME },
    "http://fixture-plumbing.ca/": { status: 301, location: "https://fixture-plumbing.ca/" },
    "https://fixture-plumbing.ca/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /private/\nSitemap: https://fixture-plumbing.ca/sitemap.xml\n" },
    "https://fixture-plumbing.ca/sitemap.xml": { type: "application/xml", body: SITEMAP },
    "https://fixture-plumbing.ca/contact/": { body: CONTACT },
    "https://fixture-plumbing.ca/book": { body: BOOK },
    "https://fixture-plumbing.ca/services": { status: 302, location: "/services/" },
    "https://fixture-plumbing.ca/services/": { body: "<html><title>Services</title><body>Drains</body></html>" },
    "https://fixture-plumbing.ca/pricing": { type: "application/pdf", body: "%PDF" },
    "https://fixture-plumbing.ca/about": { status: 302, location: "http://127.0.0.1/admin" },
  };
  await check("a site is read with GETs only, an honest user agent, each redirect checked, and robots.txt followed", async () => {
    const web = fakeWeb(ROUTES);
    const r = await fetchMod.readSite(site, deps(web));
    assert.ok(web.seen.every((s) => s.method === "GET" && s.redirect === "manual" && s.ua.startsWith("OASIS-AI-Audit/")));
    assert.ok(!web.seen.some((s) => s.url.includes("/private/")), "a path robots.txt closes is never fetched");
    assert.ok(!web.seen.some((s) => s.url.startsWith("http://127.0.0.1")), "a redirect into a private address is not followed");
    assert.ok(!web.seen.some((s) => s.url.includes("elsewhere.example.org")), "other sites' pages are not read");
    assert.ok(r.notes.some((n) => n.includes("/private/team") && n.includes("robots.txt")), r.notes.join(" | "));
    assert.ok(r.notes.some((n) => n.includes("/about") && n.includes("not a public website")));
    assert.ok(r.notes.some((n) => n.includes("/pricing") && n.includes("not a web page")));
    const by = new Map(r.checks.map((c) => [c.key, c]));
    assert.equal(by.get("online_booking")?.status, "yes");
    assert.equal(by.get("contact_form")?.status, "yes");
    assert.equal(by.get("sitemap")?.status, "yes");
    assert.equal(by.get("sitemap")?.evidence?.url, "https://fixture-plumbing.ca/sitemap.xml");
    assert.equal(by.get("https")?.detail, "The site answers on a secure HTTPS address.");
    assert.equal(r.pages.find((p) => p.url === "https://fixture-plumbing.ca/services")?.finalUrl, "https://fixture-plumbing.ca/services/", "a same-site redirect is followed");
    assert.equal(web.seen[0].url, "https://fixture-plumbing.ca/robots.txt", "robots.txt comes first");
  });
  await check("a site that only answers on plain HTTP is read there and reported; a redirect loop stops at five", async () => {
    const web = fakeWeb({ "http://fixture-plumbing.ca/": { body: HOME } });
    const r = await fetchMod.readSite(site, deps(web));
    const https = r.checks.find((c) => c.key === "https");
    assert.equal(https?.status, "no");
    assert.equal(https?.detail, "The site could not be reached on a secure HTTPS address; it was read over plain HTTP.");
    assert.equal(https?.evidence?.url, "https://fixture-plumbing.ca/robots.txt", "the secure request that failed is the evidence");
    const loop: Record<string, Route> = {};
    for (let i = 0; i < 10; i++) loop[`https://loop.ca/${i ? `p${i}` : ""}`] = { status: 302, location: `https://loop.ca/p${i + 1}` };
    const looped = await fetchMod.readPage("https://loop.ca/", deps(fakeWeb(loop)), { accept: "html", deadline: clock + 1_000_000 });
    assert.deepEqual(looped.ok ? null : looped.error, "too_many_redirects");
  });
  await check("a lead who typed http:// is asked over HTTPS, and no HTTPS is not said when it answers there (review 3a)", async () => {
    const typed = siteOf("http://acme.ca");
    const web = fakeWeb({ "https://acme.ca/": { body: SIMPLE }, "http://acme.ca/": { body: SIMPLE } });
    const r = await fetchMod.readSite(typed, deps(web));
    assert.equal(web.seen[0].url, "https://acme.ca/robots.txt", "the first request is over HTTPS");
    const https = r.checks.find((c) => c.key === "https");
    assert.equal(https?.status, "yes");
    assert.equal(https?.detail, "The site answers on HTTPS, but its plain http:// address does not send visitors there.");
    assert.ok(!briefOf(typed, r).hypotheses.some((h) => h.id === "not-secure"));
  });
  await check("a page is read up to the size cap; the time budget stops what is left", async () => {
    const big = `<html><title>Big</title><body>${"x".repeat(fetchMod.MAX_PAGE_BYTES + 50_000)}</body></html>`;
    const r = await fetchMod.readPage("https://big.ca/", deps(fakeWeb({ "https://big.ca/": { body: big } })), { accept: "html", deadline: clock + 1_000_000 });
    // The text kept is the cap; `bytes` is what came over the wire (the page-size check reads it).
    assert.ok(r.ok && r.page.truncated && r.page.html.length === fetchMod.MAX_PAGE_BYTES && r.page.bytes === big.length);
    const huge = `<html><body>${"y".repeat(fetchMod.RAW_PAGE_BYTES + 10_000)}</body></html>`;
    const capped = await fetchMod.readPage("https://huge.ca/", deps(fakeWeb({ "https://huge.ca/": { body: huge } })), { accept: "html", deadline: clock + 1_000_000 });
    assert.ok(capped.ok && capped.page.truncated && capped.page.bytes === fetchMod.RAW_PAGE_BYTES, "no more than RAW_PAGE_BYTES is downloaded");
    const late = await fetchMod.readPage("https://big.ca/", deps(fakeWeb({})), { accept: "html", deadline: clock - 1 });
    assert.deepEqual(late.ok ? null : late.error, "out_of_time");
  });
  await check("a theme's inline CSS does not use up the read: the page's own content past it is read (blyssofficial.com, 2026-11-28)", async () => {
    // A Shopify-shaped home page: 700 KB of theme CSS before the first word, the phone link after it.
    const css = `.a{color:red}`.repeat(55_000);
    const shop = `<html><head><title>Shop</title><style>${css}</style><style media="print">${css.slice(0, 1_000)}</style></head><body><a href="tel:+17055550100">Call 705 555 0100</a></body></html>`;
    assert.ok(shop.length > fetchMod.MAX_PAGE_BYTES, "the fixture is past the old window");
    const r = await fetchMod.readPage("https://shop.ca/", deps(fakeWeb({ "https://shop.ca/": { body: shop } })), { accept: "html", deadline: clock + 1_000_000 });
    assert.ok(r.ok, "read");
    if (!r.ok) return;
    assert.equal(r.page.truncated, false, "the whole page fits once its CSS is set aside");
    assert.equal(r.page.bytes, shop.length, "the size is the page's real size");
    assert.ok(r.page.html.includes('href="tel:+17055550100"'), "the phone link past the CSS is read");
    assert.ok(r.page.html.includes("<style></style>") && r.page.html.includes('<style media="print"></style>'), "the tags stay, emptied");
    const checks = checksMod.runSiteChecks({ pages: [r.page], https: { served: true, httpRedirects: true }, sitemap: null });
    assert.equal(checks.find((c) => c.key === "click_to_call")?.status, "yes", "tap-to-call is found, not 'not known'");
    // A style the read cut off before it closed is cut at its tag; text is never kept from inside CSS.
    assert.equal(fetchMod.slimHtml(`<p>a</p><style>b{} <p>c</p>`, true), "<p>a</p><style>");
    assert.equal(fetchMod.slimHtml(`<STYLE type="text/css">x</STYLE><p>y</p>`), `<STYLE type="text/css"></STYLE><p>y</p>`);
    // Inline SVG is emptied too; the link around an icon stays (social profiles are read from it).
    assert.equal(fetchMod.slimHtml(`<a href="https://instagram.com/acme"><svg viewBox="0 0 24 24"><path d="M1 2L3 4"/></svg></a>`), `<a href="https://instagram.com/acme"><svg viewBox="0 0 24 24"></svg></a>`);
    assert.equal(fetchMod.slimHtml(`<p>a</p><svg><path d="M1`, true), "<p>a</p><svg>", "an icon the read cut off is cut at its tag");
    assert.equal(fetchMod.slimHtml(`<style>x</style><p>a</p><svg>y`, true), "<style></style><p>a</p><svg>", "both kinds at once");
    assert.equal(fetchMod.slimHtml(`<svg><style>.a{}</style><path/></svg><p>b</p>`), "<svg></svg><p>b</p>", "a style inside an icon goes with it");
    // On a page read whole, an opener with no closer is a stray "<svg" (in a script, say): nothing after it is lost.
    assert.equal(fetchMod.slimHtml(`<script>el.innerHTML = "<svg";</script><a href="tel:1">Call</a>`), `<script>el.innerHTML = "<svg";</script><a href="tel:1">Call</a>`);
    assert.equal(fetchMod.slimHtml(`<svg-icon name="x"></svg-icon><p>c</p><svg>d</svg>`), `<svg-icon name="x"></svg-icon><p>c</p><svg></svg>`, "a custom element is not an svg");
    // Thousands of unclosed openers stay fast (a regex scanned to the end once per opener).
    const hostile = `${"<svg ".repeat(150_000)}tail`;
    const started = Date.now();
    assert.equal(fetchMod.slimHtml(hostile), hostile, "a whole page keeps everything");
    assert.ok(Date.now() - started < 1_500, `slimHtml took ${Date.now() - started} ms on 150,000 unclosed openers`);
    // blyssofficial.com's About page: 1.2 MB, 711 KB of it one illustration, the contact link after it.
    const art = `<svg viewBox="0 0 900 900">${`<path d="M${"1 2 ".repeat(40)}Z"/>`.repeat(4_400)}</svg>`;
    const about = `<html><head><title>About</title></head><body>${art}<p>Questions? <a href="tel:+17055550100">Call us</a></p></body></html>`;
    assert.ok(about.length > fetchMod.MAX_PAGE_BYTES, "the fixture is past the old window");
    const read = await fetchMod.readPage("https://shop.ca/about", deps(fakeWeb({ "https://shop.ca/about": { body: about } })), { accept: "html", deadline: clock + 1_000_000 });
    assert.ok(read.ok && !read.page.truncated && read.page.html.includes('href="tel:+17055550100"'), "a page heavy with illustrations is read to its end");
    // A cut product page is the home page's template: it leaves nothing a visitor acts on unsaid, while a
    // cut contact page still does (one 1.5 MB product page made five checks "not known", 2026-11-29).
    const home = page("https://shop.ca/", `<html><head><title>Shop</title></head><body><a href="/pages/contact">Contact</a><p>Plant-based soap.</p></body></html>`);
    const product = page("https://shop.ca/products/soap", "<html><body>" + "z".repeat(600_000), { truncated: true, bytes: 1_500_000 });
    const contact = page("https://shop.ca/pages/contact", "<html><body>" + "z".repeat(600_000), { truncated: true, bytes: 1_500_000 });
    const sure = checksMod.runSiteChecks({ pages: [home, product], https: { served: true, httpRedirects: true }, sitemap: null });
    assert.equal(sure.find((c) => c.key === "click_to_call")?.status, "no", "a cut product page does not hide a missing phone link");
    assert.equal(sure.find((c) => c.key === "social_links")?.status, "no");
    const unsure = checksMod.runSiteChecks({ pages: [home, contact], https: { served: true, httpRedirects: true }, sitemap: null });
    assert.equal(unsure.find((c) => c.key === "click_to_call")?.status, "unknown", "a cut contact page still does");
    assert.ok(checksMod.isItemPage("https://shop.ca/collections/all") && checksMod.isItemPage("https://shop.ca/blogs/news/x") && !checksMod.isItemPage("https://shop.ca/pages/contact") && !checksMod.isItemPage("https://shop.ca/store-locator"));
    // robots.txt and other text are read as they are.
    const robots = await fetchMod.readPage("https://shop.ca/robots.txt", deps(fakeWeb({ "https://shop.ca/robots.txt": { body: "<style>x</style>", type: "text/plain" } })), { accept: "text", deadline: clock + 1_000_000 });
    assert.ok(robots.ok && robots.page.html === "<style>x</style>", "only HTML pages have their CSS set aside");
  });
  await check("a page left unread for lack of time says so, never that its robots.txt could not be read", async () => {
    // The time runs out right after the home page, which links to a page on www. (another host, whose robots.txt is not read yet).
    let late = false;
    const web = fakeWeb({ "https://acme.ca/": { body: `<html><head><title>Acme</title></head><body>${"x ".repeat(200)}<a href="https://www.acme.ca/contact">Contact</a></body></html>` } });
    const d = {
      fetch: (async (u: string, init: Parameters<typeof web.fetch>[1]) => {
        if (u === "https://acme.ca/") late = true;
        return web.fetch(u, init);
      }) as never,
      clock: () => (late ? fetchMod.TOTAL_BUDGET_MS + 1 : 0),
    };
    const r = await fetchMod.readSite(acme, d);
    assert.ok(r.notes.includes("https://www.acme.ca/contact was not read: the time for reading the site ran out."), r.notes.join(" | "));
    assert.ok(!r.notes.some((n) => n.includes("robots.txt could not be read")));
    assert.ok(!web.seen.some((s) => s.url.startsWith("https://www.acme.ca/")), "nothing is asked for once the time is up");
  });
  await check("a site that is down or answers with errors gives one gap, with the time, and nothing else about it (review 3b)", async () => {
    const cases: Array<[string, Record<string, Route>, SiteReport["unread"]]> = [
      ["down", {}, "no_answer"],
      ["503 everywhere", { "https://acme.ca/robots.txt": { status: 503, body: "Back soon" }, "https://acme.ca/": { status: 503, body: "<html><title>Back soon</title></html>" }, "http://acme.ca/": { status: 503, body: "Back soon" } }, "not_allowed"],
      ["home page 503", { "https://acme.ca/": { status: 503, body: "<html><title>Back soon</title></html>" } }, "home_page_failed"],
    ];
    for (const [label, routes, unread] of cases) {
      const r = await fetchMod.readSite(acme, deps(fakeWeb(routes)));
      assert.equal(r.unread, unread, label);
      assert.deepEqual(r.checks, [], `${label}: no checks`);
      const b = briefOf(acme, r, FORM);
      assert.ok(!b.facts.some((f) => f.source.kind === "site"), `${label}: no website fact`);
      assert.ok(!b.hypotheses.some((h) => WEBSITE_RULES.includes(h.id)), `${label}: no website hypothesis`);
      assert.ok(b.hypotheses.some((h) => h.id === "shelfware"), `${label}: the form's likely problems are still there`);
      if (unread === "no_answer") assert.deepEqual(b.gaps, [`The site did not answer when we checked at ${BUILT_WORDS}; check it before the call.`], `${label}: one line`);
      else assert.equal(b.gaps[b.gaps.length - 1], `Nothing on the site was read when we checked at ${BUILT_WORDS}, for the reason above; look at it by hand before the call.`, `${label}: ${b.gaps.join(" | ")}`);
    }
  });
  await check("a home page that answers 404 is a gap: nothing past it is read, and no page stands in for it (review 4)", async () => {
    const web = fakeWeb({
      "https://acme.ca/": { status: 404, body: SIMPLE },
      "https://acme.ca/contact": { body: `<html><head><title>Contact Acme</title></head><body>${"x ".repeat(200)}<a href="tel:+14165551234">call</a></body></html>` },
    });
    const r = await fetchMod.readSite(acme, deps(web));
    assert.equal(r.unread, "home_page_failed");
    assert.ok(!web.seen.some((s) => s.url === "https://acme.ca/contact"));
    const b = briefOf(acme, r);
    assert.ok(!b.facts.some((f) => f.source.kind === "site"));
    assert.ok(b.gaps.includes("https://acme.ca/ answered with HTTP 404, so nothing on the site was read."), b.gaps.join(" | "));
  });
  await check("robots.txt is read first and obeyed for every request, the home page and the sitemap included (review 5)", async () => {
    const shut = fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /\n" }, "https://acme.ca/": { body: SIMPLE }, "https://acme.ca/sitemap.xml": { type: "application/xml", body: SITEMAP } });
    const r1 = await fetchMod.readSite(acme, deps(shut));
    assert.deepEqual(shut.seen.map((s) => s.url), ["https://acme.ca/robots.txt"], "Disallow: / closes the home page and /sitemap.xml too");
    assert.equal(r1.unread, "not_allowed");
    assert.ok(r1.notes.includes("https://acme.ca/ was not read: the site's robots.txt asks robots not to."), r1.notes.join(" | "));
    assert.ok(briefOf(acme, r1).gaps.some((g) => g.startsWith("Nothing on the site was read when we checked at")));

    const ours = fakeWeb({
      "https://acme.ca/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /\n\nUser-agent: OASIS-AI-Audit\nAllow: /$\nAllow: /contact\nDisallow: /\n" },
      "https://acme.ca/": { body: SIMPLE },
      "https://acme.ca/contact": { body: CONTACT },
    });
    const r2 = await fetchMod.readSite(acme, deps(ours));
    assert.equal(r2.unread, null);
    assert.ok(ours.seen.some((s) => s.url === "https://acme.ca/contact"), "our group's Allow opens it");
    assert.ok(!ours.seen.some((s) => s.url === "https://acme.ca/services" || s.url === "https://acme.ca/sitemap.xml"), "and nothing else");
    assert.equal(r2.checks.find((c) => c.key === "sitemap")?.status, "unknown", "a sitemap robots.txt closes is not known, not missing");

    const sick = fakeWeb({ "https://acme.ca/robots.txt": { status: 503, body: "Service Unavailable" }, "https://acme.ca/": { body: SIMPLE } });
    const r3 = await fetchMod.readSite(acme, deps(sick));
    assert.deepEqual(sick.seen.map((s) => s.url), ["https://acme.ca/robots.txt"], "a robots.txt that answers 5xx closes the site");
    assert.ok(r3.notes.some((n) => n.includes("answered with HTTP 503") && n.includes("RFC 9309")), r3.notes.join(" | "));
    const timedOut = fakeWeb({ "https://acme.ca/robots.txt": { fail: true }, "https://acme.ca/": { body: SIMPLE } });
    const r4 = await fetchMod.readSite(acme, deps(timedOut));
    assert.ok(!timedOut.seen.some((s) => s.url === "https://acme.ca/"), "as does one that cannot be reached");
    assert.equal(r4.unread, "no_answer");
    assert.equal((await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body: SIMPLE } })))).unread, null, "a robots.txt that answers 404 means no rules");

    const query = fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /*?\n" }, "https://acme.ca/": { body: SIMPLE.replace('href="/contact"', 'href="/contact?ref=1"') }, "https://acme.ca/contact?ref=1": { body: CONTACT } });
    const r5 = await fetchMod.readSite(acme, deps(query));
    assert.ok(!query.seen.some((s) => s.url.includes("?ref=1")), "a query robots.txt closes is never fetched");
    assert.ok(r5.notes.some((n) => n.includes("/contact?ref=1") && n.includes("robots.txt")));
  });
  await check("a sitemap is said to be there only once it was read; a failed read is a gap, never an absence (review 6)", async () => {
    const sitemapCheck = async (web: ReturnType<typeof fakeWeb>, d = deps(web)) => (await fetchMod.readSite(acme, d)).checks.find((c) => c.key === "sitemap");
    const ghost = fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "Sitemap: https://acme.ca/ghost-sitemap.xml\n" }, "https://acme.ca/": { body: SIMPLE } });
    const g = await sitemapCheck(ghost);
    assert.equal(g?.status, "no");
    assert.equal(g?.detail, "robots.txt names a sitemap at https://acme.ca/ghost-sitemap.xml, but it is not there, and there is none at /sitemap.xml.");
    assert.ok(ghost.seen.some((s) => s.url === "https://acme.ca/ghost-sitemap.xml"), "the named sitemap is fetched before anything is said");
    const real = await sitemapCheck(fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "Sitemap: /sm.xml\n" }, "https://acme.ca/": { body: SIMPLE }, "https://acme.ca/sm.xml": { type: "application/xml", body: SITEMAP } }));
    assert.deepEqual([real?.status, real?.evidence?.url], ["yes", "https://acme.ca/sm.xml"]);
    const away = await sitemapCheck(fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "Sitemap: https://cdn.example-host.com/acme.xml\n" }, "https://acme.ca/": { body: SIMPLE } }));
    assert.equal(away?.status, "unknown", "one on another site is not read, so it is not known");
    const reset = await sitemapCheck(fakeWeb({ "https://acme.ca/": { body: SIMPLE }, "https://acme.ca/sitemap.xml": { fail: true } }));
    assert.deepEqual([reset?.status, reset?.detail], ["unknown", "https://acme.ca/sitemap.xml could not be reached, so whether the site has a sitemap there is not known."]);
    // /sitemap.xml that does not answer in time: every request after the home page has 10 ms left.
    let late = false;
    const slow = fakeWeb({ "https://acme.ca/": { body: SIMPLE }, "https://acme.ca/sitemap.xml": { hang: true } });
    const slowDeps = {
      fetch: (async (u: string, init: Parameters<typeof slow.fetch>[1]) => {
        if (u === "https://acme.ca/") late = true;
        return slow.fetch(u, init);
      }) as never,
      clock: () => (late ? fetchMod.TOTAL_BUDGET_MS - 10 : 0),
    };
    const timed = await sitemapCheck(slow, slowDeps);
    // It had 10 ms, not 8 seconds: the gap says what stopped it, never a time it was not given (review 2, finding 6).
    assert.deepEqual([timed?.status, timed?.detail], ["unknown", "https://acme.ca/sitemap.xml did not answer before the time for reading the site ran out, so whether the site has a sitemap there is not known."]);
    assert.equal(fetchMod.describeReadError("https://acme.ca/", "timed_out"), `https://acme.ca/ did not answer within ${fetchMod.PAGE_TIMEOUT_MS / 1000} seconds.`, "the request's own limit, from the limit itself");
    assert.equal(fetchMod.PAGE_TIMEOUT_MS, 8_000);
  });
  await check("a hostile robots.txt and a link built for it are read in a moment (the read that did not finish in a minute; review 1)", async () => {
    const web = fakeWeb({
      "https://acme.ca/robots.txt": { type: "text/plain", body: `User-agent: *\nDisallow: /${"*a".repeat(9)}*b\n` },
      "https://acme.ca/": { body: `<html><head><title>Acme</title></head><body>${"x ".repeat(200)}<a href="/contact-${"a".repeat(470)}">Contact</a></body></html>` },
    });
    const started = performance.now();
    await fetchMod.readSite(acme, deps(web));
    const took = performance.now() - started;
    assert.ok(took < 500, `took ${took.toFixed(0)} ms`);
    assert.ok(web.seen.some((s) => s.url.startsWith("https://acme.ca/contact-")), "the rule does not match it, so it is read");
  });
  await check("a sitemap address of 590 KB is skipped, so the brief stays small (review 9b)", async () => {
    const huge = fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: `User-agent: *\nSitemap: https://acme.ca/${"s".repeat(590_000)}\n` }, "https://acme.ca/": { body: SIMPLE } });
    const r = await fetchMod.readSite(acme, deps(huge));
    assert.ok(JSON.stringify(briefOf(acme, r)).length < 20_000);
    assert.ok(huge.seen.every((s) => s.url.length < 600));
  });
  await check("a robots.txt with more rules for us than are followed closes the site, and says so (review 2, finding 2)", async () => {
    const web = fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: `User-agent: *\n${"Disallow: /x\n".repeat(checksMod.MAX_ROBOTS_RULES + 1)}` }, "https://acme.ca/": { body: SIMPLE } });
    const r = await fetchMod.readSite(acme, deps(web));
    assert.deepEqual(web.seen.map((s) => s.url), ["https://acme.ca/robots.txt"]);
    assert.equal(r.unread, "not_allowed");
    assert.ok(r.notes.includes("https://acme.ca/ was not read: the site's robots.txt has more rules for robots like ours than are followed (2,000), and any of the rest might close it."), r.notes.join(" | "));
    // A robots.txt cut off at the size limit in the middle of an Allow: the part read ("Allow: /co") opens nothing.
    const head = "User-agent: *\nAllow: /$\nDisallow: /\n";
    const cut = fakeWeb({
      "https://acme.ca/robots.txt": { type: "text/plain", body: `${head}#${"#".repeat(fetchMod.MAX_PAGE_BYTES - head.length - 12)}\nAllow: /contact\n` },
      "https://acme.ca/": { body: SIMPLE },
      "https://acme.ca/contact": { body: CONTACT },
    });
    const rc = await fetchMod.readSite(acme, deps(cut));
    assert.ok(rc.pages.some((p) => p.kind === "robots_txt" && p.bytes === fetchMod.MAX_PAGE_BYTES), "robots.txt was cut off");
    assert.ok(cut.seen.some((s) => s.url === "https://acme.ca/"), "what it opens is read");
    assert.ok(!cut.seen.some((s) => s.url === "https://acme.ca/contact"), "what the cut line would open is not");
  });
  await check("after the fall back to plain HTTP, every fact cites a request that was made, and the brief names the address read (review 2, finding 4)", async () => {
    const web = fakeWeb({ "http://acme.ca/": { body: SIMPLE } });
    const r = await fetchMod.readSite(acme, deps(web));
    assert.equal(r.start, "http://acme.ca/");
    const b = briefOf(acme, r);
    const asked = new Set(web.seen.map((s) => s.url));
    const cited = b.facts.flatMap((f) => (f.source.kind === "site" ? [f.source.url] : []));
    assert.ok(cited.length >= 5, cited.join(" "));
    for (const u of cited) assert.ok(u && asked.has(u), `a fact cites ${u}, which was never asked for`);
    assert.ok(cited.includes("http://acme.ca/"), "a fact with no page of its own cites the home page as read");
    assert.equal(b.site.url, "http://acme.ca/");
  });
  await check("a contact or booking page that was not read leaves what it would show unknown, and no likely problem rests on it (review 2, finding 5)", async () => {
    const home = `<html><head><title>Acme Plumbing</title><meta name="viewport" content="width=device-width"></head><body>${PAD}<a href="/contact">Contact</a> <a href="/book">Book</a></body></html>`;
    const empty = `<html><head><title>Page</title></head><body>${PAD}</body></html>`;
    const RESTING = ["booking-by-hand", "no-way-to-ask", "no-tap-to-call"];
    // Closed by robots.txt.
    const closed = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /contact\nDisallow: /book\n" }, "https://acme.ca/": { body: home }, "https://acme.ca/contact": { body: empty }, "https://acme.ca/book": { body: empty } })));
    // Out of time: every request after the home page has 10 ms left, and the two pages do not answer in it.
    let late = false;
    const slow = fakeWeb({ "https://acme.ca/": { body: home }, "https://acme.ca/contact": { hang: true }, "https://acme.ca/book": { hang: true } });
    const timedOut = await fetchMod.readSite(acme, {
      fetch: (async (u: string, init: Parameters<typeof slow.fetch>[1]) => {
        if (u === "https://acme.ca/") late = true;
        return slow.fetch(u, init);
      }) as never,
      clock: () => (late ? fetchMod.TOTAL_BUDGET_MS - 10 : 0),
    });
    assert.ok(timedOut.notes.includes("https://acme.ca/contact did not answer before the time for reading the site ran out."), timedOut.notes.join(" | "));
    // Answering 404.
    const missing = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body: home } })));
    for (const [label, r] of [["closed by robots.txt", closed], ["out of time", timedOut], ["404", missing]] as const) {
      const by = new Map(r.checks.map((c) => [c.key, c]));
      for (const k of ["contact_form", "click_to_call", "email_link"] as const) {
        assert.equal(by.get(k)?.status, "unknown", `${label}: ${k}`);
        assert.equal(by.get(k)?.detail, "Not found in what was read, but https://acme.ca/contact, the contact page the home page links to, could not be read, so it may be in the rest.", `${label}: ${k}`);
      }
      assert.equal(by.get("online_booking")?.detail, "Not found in what was read, but https://acme.ca/book, the booking page the home page links to, could not be read, so it may be in the rest.", label);
      assert.equal(by.get("analytics")?.status, "no", `${label}: what the home page settles is still said`);
      const b = briefOf(acme, r, FORM);
      assert.ok(!b.hypotheses.some((h) => RESTING.includes(h.id)), `${label}: ${b.hypotheses.map((h) => h.id).join(",")}`);
      assert.ok(b.hypotheses.some((h) => h.id === "unmeasured-visitors"), label);
    }
    // Read, and showing none of it: then it is a "no", and the likely problems are raised.
    const read = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body: home }, "https://acme.ca/contact": { body: empty }, "https://acme.ca/book": { body: empty } })));
    const by = new Map(read.checks.map((c) => [c.key, c.status]));
    assert.deepEqual([by.get("contact_form"), by.get("online_booking"), by.get("click_to_call")], ["no", "no", "no"]);
    const ids = briefOf(acme, read, FORM).hypotheses.map((h) => h.id);
    for (const id of RESTING) assert.ok(ids.includes(id), `${id} in ${ids.join(",")}`);
  });
  await check("a redirect to an address that is not one is said as that, never as a site that did not answer (review 2, finding 8c)", async () => {
    const hop = await fetchMod.readPage("https://acme.ca/", deps(fakeWeb({ "https://acme.ca/": { status: 302, location: "http://exa mple.com/" } })), { accept: "html", deadline: clock + 1_000_000 });
    assert.deepEqual(hop.ok ? null : [hop.error, hop.status], ["bad_redirect", 302]);
    const r = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { status: 301, location: "https://[::1" } })));
    assert.equal(r.unread, "home_page_failed");
    assert.ok(r.notes.includes("https://acme.ca/ redirected to an address that is not a valid one, so it was not followed."), r.notes.join(" | "));
    assert.ok(!briefOf(acme, r).gaps.some((g) => g.includes("did not answer")));
  });
  await check("one failed HTTPS request is not taken for no HTTPS: the secure address is asked once more first (review 2, finding 8e)", async () => {
    // Fails once, then answers: the site is read over HTTPS, and both requests are kept.
    const base = fakeWeb({ "https://acme.ca/": { body: SIMPLE }, "https://acme.ca/robots.txt": { type: "text/plain", body: "" } });
    let tries = 0;
    const flaky = {
      fetch: (async (u: string, init: Parameters<typeof base.fetch>[1]) => {
        if (u === "https://acme.ca/robots.txt" && tries++ === 0) throw new TypeError("fetch failed");
        return base.fetch(u, init);
      }) as never,
      clock: () => (clock += 10),
    };
    const once = await fetchMod.readSite(acme, flaky);
    assert.equal(once.start, "https://acme.ca/");
    assert.equal(once.checks.find((c) => c.key === "https")?.status, "yes");
    assert.deepEqual(once.pages.filter((p) => p.url === "https://acme.ca/robots.txt").map((p) => p.error), ["unreachable", null]);
    assert.ok(!briefOf(acme, once).hypotheses.some((h) => h.id === "not-secure"));
    // Fails twice, and plain HTTP works: no HTTPS, and the likely problem.
    const down = fakeWeb({ "http://acme.ca/": { body: SIMPLE } });
    const twice = await fetchMod.readSite(acme, deps(down));
    assert.equal(down.seen.filter((s) => s.url === "https://acme.ca/robots.txt").length, 2);
    assert.equal(twice.checks.find((c) => c.key === "https")?.status, "no");
    assert.ok(briefOf(acme, twice).hypotheses.some((h) => h.id === "not-secure"));
  });
  await check("a parked domain, a host's placeholder or a bot check is not measured as the business's site (review 2, finding 8f)", async () => {
    for (const [label, body, what] of [
      ["for sale", `<html><head><title>acme.ca</title></head><body><h1>acme.ca</h1><p>This domain may be for sale!</p></body></html>`, "a domain parking page"],
      ["parked", `<html><head><title>acme.ca</title></head><body><p>This Web page is parked FREE, courtesy of a registrar.</p></body></html>`, "a domain parking page"],
      ["parking service", `<html><head><title>acme.ca</title><script src="https://www.sedoparking.com/frmpark/acme.ca/park.js"></script></head><body></body></html>`, "a domain parking page"],
      ["nginx", `<html><head><title>Welcome to nginx!</title></head><body><h1>Welcome to nginx!</h1><p>If you see this page, the web server is installed.</p></body></html>`, "a web host's placeholder page"],
      ["suspended", `<html><head><title>Account Suspended</title></head><body><p>This account has been suspended.</p></body></html>`, "a notice that the hosting account is suspended"],
      ["bot check", `<html><head><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/x.js"></script></head><body></body></html>`, "a bot check that needs a browser"],
    ] as const) {
      const r = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body } })));
      assert.equal(r.unread, "not_the_site", label);
      assert.deepEqual(r.checks, [], label);
      assert.ok(r.notes.some((n) => n.startsWith(`https://acme.ca/ showed what looks like ${what} ("`)), `${label}: ${r.notes.join(" | ")}`);
      const b = briefOf(acme, r, FORM);
      assert.ok(!b.facts.some((f) => f.source.kind === "site"), label);
      assert.ok(!b.hypotheses.some((h) => WEBSITE_RULES.includes(h.id)), label);
      assert.equal(b.gaps[b.gaps.length - 1], `No fact about the business's own site was drawn from what its address showed at ${BUILT_WORDS}, for the reason above; check the address with them before the call.`, label);
    }
    // A business's own page that happens to use the words is still its site.
    const shop = `<html><head><title>Acme Plumbing</title></head><body><p>${"We fix pipes and drains across the city. ".repeat(60)}</p><p>Is this domain for sale? No, but our van is.</p></body></html>`;
    assert.equal((await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body: shop } })))).unread, null);
  });
  // Review 3, finding 2: these were measured as the business's own site, with Verified facts ("None of 4 pages has a contact form") and likely problems.
  await check("a page that sends visitors on, frames another address or is a placeholder is not measured; nor is an inner page that is not the site (review 3, finding 2)", async () => {
    for (const [label, body, what] of [
      ["meta refresh", '<!doctype html><html><head><title>Acme Plumbing</title><meta http-equiv="refresh" content="0; url=https://acme-plumbing.wixsite.com/acme"></head><body>Redirecting to our new site...</body></html>', "a page that sends visitors on to another address"],
      ["frameset", '<!doctype html><html><head><title>Acme Plumbing</title></head><frameset rows="100%"><frame src="https://acme-plumbing.weebly.com/"></frameset></html>', "a page that shows another address in a frame"],
      ["a body that is only a frame", '<!doctype html><html><head><title>Acme Plumbing</title><style>iframe{border:0;width:100%;height:100vh}</style></head><body><iframe src="https://acme-plumbing.godaddysites.com/"></iframe></body></html>', "a page that shows another address in a frame"],
      ["coming soon", '<!doctype html><html><head><title>Acme Plumbing</title></head><body><h1>Coming soon</h1><p>Our new website is on its way.</p></body></html>', "a placeholder for a site that is not built yet"],
    ] as const) {
      const r = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body } })));
      assert.equal(r.unread, "not_the_site", label);
      assert.deepEqual(r.checks, [], label);
      assert.ok(r.notes.some((n) => n.startsWith(`https://acme.ca/ showed what looks like ${what} ("`)), `${label}: ${r.notes.join(" | ")}`);
      const b = briefOf(acme, r, FORM);
      assert.ok(!b.facts.some((f) => f.source.kind === "site"), label);
      assert.ok(!b.hypotheses.some((h) => WEBSITE_RULES.includes(h.id)), label);
    }
    // A refresh in a comment sends no one on, a bare "300" only reloads, and a page with a link of its own that shows a map is the site.
    for (const body of [
      `<html><head><title>Acme</title><!-- <meta http-equiv="refresh" content="0; url=/new"> --></head><body>${PAD}</body></html>`,
      `<html><head><title>Acme</title><meta http-equiv="refresh" content="300"></head><body>${PAD}</body></html>`,
      '<html><head><title>Acme</title></head><body><a href="/">Home</a><iframe src="https://www.google.com/maps/embed?pb=1"></iframe></body></html>',
    ]) {
      assert.equal(checksMod.notTheSite(page("https://acme.ca/", body)), null, body);
    }
    // Inner pages that answer 200 with a bot check: not read as part of the site, so what they would show is unknown.
    const challenge = "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p></body></html>";
    const home = `<html><head><title>Acme Plumbing</title><meta name="viewport" content="width=device-width"></head><body>${PAD}<a href="/contact">Contact</a> <a href="/book">Book</a></body></html>`;
    const r = await fetchMod.readSite(acme, deps(fakeWeb({ "https://acme.ca/": { body: home }, "https://acme.ca/contact": { body: challenge }, "https://acme.ca/book": { body: challenge } })));
    assert.equal(r.unread, null);
    assert.ok(r.notes.includes('https://acme.ca/contact showed what looks like a bot check that needs a browser ("Just a moment..."), so it was not checked.'), r.notes.join(" | "));
    const by = new Map(r.checks.map((c) => [c.key, c]));
    for (const k of ["contact_form", "click_to_call", "email_link", "online_booking"] as const) assert.equal(by.get(k)?.status, "unknown", k);
    assert.equal(by.get("analytics")?.detail, "No visitor analytics tag was found on the home page.", "only the home page is measured");
    const b = briefOf(acme, r, FORM);
    assert.ok(!b.hypotheses.some((h) => ["no-way-to-ask", "booking-by-hand", "no-tap-to-call"].includes(h.id)), b.hypotheses.map((h) => h.id).join(","));
  });

  console.log("the brief");
  const noBookingChecks = checksMod.runSiteChecks({
    pages: [page("https://fixture-plumbing.ca/", HOME.replace(/<a href="\/book">Book a visit<\/a>/, "").replace(/<script async src="https:\/\/www.googletagmanager[^<]*<\/script>/, ""))],
    https: { served: true, httpRedirects: true },
    sitemap: { found: false, url: null },
  });
  await check("the brief labels the website's checks Verified and the form's answers Client-reported", () => {
    const b = briefMod.assembleBrief({ builtAt: NOW().toISOString(), business: { name: "Fixture Plumbing", type: "local_service" }, form: { answers: FORM, at: null }, site: { target: site, checks: noBookingChecks, pagesRead: 1, notes: [] } });
    assert.ok(b.facts.filter((f) => f.source.kind === "site").every((f) => f.label === "verified"));
    assert.ok(b.facts.filter((f) => f.source.kind === "form").every((f) => f.label === "client_reported"));
    const revenue = b.facts.find((f) => f.id === "form:monthly_revenue");
    assert.match(revenue?.statement ?? "", /\$50K/, "the option's own words, never a figure of ours");
    assert.ok(b.facts.some((f) => f.id === "form:bottleneck_detail" && f.statement.includes("We miss calls")));
    assert.ok(b.confirm.some((c) => c.question_id === "tech-tools" && c.statement.includes("Jobber")));
  });
  await check("likely problems need evidence, carry no number of their own, and say how to test them", () => {
    const b = briefMod.assembleBrief({ builtAt: NOW().toISOString(), business: { name: "Fixture Plumbing", type: "local_service" }, form: { answers: FORM, at: null }, site: { target: site, checks: noBookingChecks, pagesRead: 1, notes: [] } });
    const ids = b.hypotheses.map((h) => h.id);
    assert.ok(ids.includes("booking-by-hand"), ids.join(","));
    assert.ok(ids.includes("unmeasured-visitors"));
    assert.ok(ids.includes("shelfware"), "from the form: tools nobody uses");
    // Only the home page was read here, and it has no form or chat: the brief says what it saw.
    assert.ok(ids.includes("no-way-to-ask"));
    noDigits(b);
    for (const h of b.hypotheses) assert.ok(h.test.length > 10 && h.questions.length > 0);
    assert.deepEqual(b.weight.slice(0, 4).map((w) => w.question_id), ["sales-sources", "sales-handling", "sales-conversion", "sales-lost"], "their own goal first");
    assert.ok(b.weight.length <= 6);
  });
  await check("every likely problem the rules can raise carries no number, in what it says or in how to test it", () => {
    const seen = new Set<string>();
    const add = (b: Brief) => {
      noDigits(b);
      for (const h of b.hypotheses) seen.add(h.id);
    };
    const shop = `<html><head><title>Old Shop</title></head><body><p>${"We sell things. ".repeat(30)}</p><script src="https://embed.tawk.to/abc"></script></body></html>`;
    const withChat = checksMod.runSiteChecks({ pages: [page("http://old-shop.ca/", shop)], https: { served: false, httpRedirects: null }, sitemap: null });
    const noChat = checksMod.runSiteChecks({ pages: [page("http://old-shop.ca/", shop.replace(/<script[^>]*><\/script>/, ""))], https: { served: false, httpRedirects: null }, sitemap: null });
    for (const tried of ["hired", "tools", "diy"]) {
      for (const checks of [withChat, noChat]) {
        add(briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Old Shop", type: "local_service" }, form: { answers: { ...FORM, tried_before: tried }, at: null }, site: { target: siteOf("old-shop.ca"), checks, pagesRead: 1, notes: [] } }));
      }
    }
    add(briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Insta Co", type: "local_service" }, form: null, site: { target: url.siteTarget("instagram.com/instaco"), checks: [], pagesRead: 0, notes: [] } }));
    assert.deepEqual([...seen].sort(), ["booking-by-hand", "chat-without-booking", "half-built", "no-own-site", "no-tap-to-call", "no-way-to-ask", "not-secure", "past-vendor", "phone-unfriendly", "shelfware", "unmeasured-visitors"]);
  });
  await check("a form answer that names an object's own property is only an answer: no crash, no weight from it (review 2, finding 3)", () => {
    for (const goal of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
      const b = briefMod.assembleBrief({ builtAt: BUILT, business: { name: "Acme", type: "local_service" }, form: { answers: { ...FORM, automation_goal: goal, tried_before: goal }, at: null }, site: { target: url.siteTarget("instagram.com/acme"), checks: [], pagesRead: 0, notes: [] } });
      assert.ok(!b.weight.some((w) => w.why.startsWith("It is what they most want")), goal);
      assert.ok(b.facts.some((f) => f.id === "form:automation_goal" && f.statement.endsWith(`: ${goal}`)), `${goal}: kept in their words`);
    }
  });
  await check("what could not be checked is a gap, never a guess; a social profile is a gap and a likely problem", () => {
    const spa = checksMod.runSiteChecks({ pages: [page("https://spa-shop.ca/", `<html><head><title>App</title><script src="/a.js"></script></head><body><div id="root"></div></body></html>`)], https: { served: true, httpRedirects: null }, sitemap: null });
    const b = briefMod.assembleBrief({ builtAt: NOW().toISOString(), business: { name: "Spa Shop", type: "ecommerce" }, form: null, site: { target: url.siteTarget("spa-shop.ca"), checks: spa, pagesRead: 1, notes: ["https://spa-shop.ca/contact did not answer within 8 seconds."] } });
    assert.ok(b.gaps.some((g) => g.startsWith("Online booking:")));
    assert.ok(b.gaps.some((g) => g.includes("did not answer")));
    assert.ok(b.gaps.some((g) => g.includes("No AI-audit form answers")));
    assert.ok(!b.facts.some((f) => f.source.kind === "site" && f.source.check === "online_booking"), "an unknown is not stated as a fact");
    const social = briefMod.assembleBrief({ builtAt: NOW().toISOString(), business: { name: "Insta Co", type: "local_service" }, form: null, site: { target: url.siteTarget("instagram.com/instaco"), checks: [], pagesRead: 0, notes: [] } });
    assert.ok(social.gaps.some((g) => g.includes("Instagram profile")));
    assert.ok(social.hypotheses.some((h) => h.id === "no-own-site"));
  });

  console.log("storing and running it");
  const db = await setupDatabase();
  await setupProjectCustomers(db);
  for (const f of ["bravo__186_os_approvals.sql", "bravo__206_tool_jobs.sql", "bravo__237_ai_audit_core.sql", "bravo__238_ai_audit_delivery.sql", "bravo__239_ai_audit_discovery.sql"]) await apply(db, f);
  const store = await import("../lib/ai-audit/store");
  const lifecycle = await import("../lib/ai-audit/lifecycle");
  const briefs = await import("../lib/ai-audit/briefs");
  const tick = await import("../lib/ai-audit/tick");
  const view = await import("../lib/ai-audit/view");
  const rules = await import("../lib/ai-audit/rules");
  const route = await import("../app/api/ai-audit/[engagementId]/route");
  const cc = { type: "user" as const, id: USERS.cc.id };
  const lead = (n: number) => `7c000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
  const openWith = async (n: number, website: string | null, answers: Record<string, unknown> | null) => {
    const id = lead(n);
    await db.execute({ sql: "INSERT INTO tenant_records (id, tenant_id, entity_type, data) VALUES (?, ?, 'lead', ?)", args: [id, OASIS, JSON.stringify({ stage: "qualified", company: `[TEST] Brief ${n}`, name: "Test Owner", email: `brief${n}@fixture.test`, ...(website ? { website } : {}) })] });
    if (answers) {
      await db.execute({ sql: "INSERT INTO lead_interactions (tenant_id, lead_id, type, channel, direction, agent_source, metadata) VALUES (?, ?, 'form_submission', 'web', 'inbound', 'ai_audit_funnel', ?)", args: [OASIS, id, JSON.stringify({ form_slug: "ai-audit", answers })] });
    }
    const o = await store.openEngagement(db, { tenantId: OASIS, leadId: id, actor: cc, now: NOW(), isFixture: true });
    assert.ok(o.ok);
    return o.ok ? o.engagement.id : "";
  };
  const post = (eid: string, body: Record<string, unknown>) => {
    const u = `http://t.test/api/ai-audit/${eid}`;
    const r = new Request(u, { method: "POST", headers: { "content-type": "application/json", origin: "http://t.test" }, body: JSON.stringify(body) }) as Request & { nextUrl: URL };
    Object.defineProperty(r, "nextUrl", { value: new URL(u) });
    return route.POST(r as never, { params: Promise.resolve({ engagementId: eid }) });
  };
  const tickDeps = () => ({
    payment: { alert: async () => undefined } as never,
    onboarding: {} as never,
    site: deps(fakeWeb({})),
    // Research (phase 3) runs for an engagement past Gate 1: on the fake web here, never the real one.
    research: { site: deps(fakeWeb({})), pagespeed: { fetch: (async () => new Response("{}", { status: 503 })) as never, key: null }, alert: async () => undefined },
  });

  await check("without bravo__241 only the brief stops: the audit's guard passes, the tick runs its other steps, the pages show no brief (review 8)", async () => {
    assert.equal(await store.aiAuditTablesInstalled(db), true, "237 to 239 are the audit's guard; 241 is not part of it");
    assert.equal(await briefs.briefTablesInstalled(db), false);
    const eid = await openWith(10, null, FORM);
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(rep.tenants, 1);
    assert.deepEqual(rep.errors.map((e) => e.step), ["briefs"], "the brief step says so, and nothing else fails");
    assert.match(rep.errors[0].error, /bravo__241/);
    assert.deepEqual(await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: deps(fakeWeb({})) }), { ok: false, error: "not_installed" });
    assert.equal((await view.engagementView(db, OASIS, eid, NOW()))?.brief, null, "the engagement page still opens, without a brief");
    await login(USERS.admin);
    const res = await post(eid, { action: "build_brief" });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error?: string }).error, "brief_not_installed");
    await login(null);
  });
  await apply(db, "bravo__241_ai_audit_briefs.sql");
  // Phase 3's research tables, so the tick's research step has what it needs once an engagement passes Gate 1.
  await apply(db, "bravo__243_ai_audit_research.sql");

  await check("a brief is stored as a version with one source per request and one for the form; it never changes", async () => {
    const eid = await openWith(1, "fixture-plumbing.ca", FORM);
    const web = fakeWeb(ROUTES);
    const r = await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: deps(web) });
    assert.ok(r.ok && r.created, !r.ok ? r.error : "");
    const b = r.ok ? r.brief : (null as never);
    assert.equal(b.version_no, 1);
    assert.equal(b.status, "partial", "some pages could not be read, so it says so");
    const sources = await db.execute({ sql: "SELECT kind, url, final_url, reliability, content_sha256, excerpt FROM ai_audit_sources WHERE tenant_id = ? AND brief_id = ? ORDER BY kind, url", args: [OASIS, b.id] });
    assert.ok(sources.rows.some((s) => String(s.kind) === "form_answers" && String(s.reliability) === "client_stated"));
    const pages = sources.rows.filter((s) => String(s.kind) === "site_page");
    assert.ok(pages.length >= 4);
    // robots.txt, the sitemap and the plain-HTTP check are sources too (review 6).
    assert.deepEqual([...new Set(sources.rows.map((s) => String(s.kind)))].sort(), ["form_answers", "http_check", "robots_txt", "site_page", "sitemap"]);
    assert.ok(sources.rows.filter((s) => String(s.kind) !== "form_answers").every((s) => String(s.reliability) === "own_measurement"));
    const read = new Set(sources.rows.flatMap((s) => [String(s.url), String(s.final_url)]));
    for (const f of b.content.facts.filter((x) => x.source.kind === "site")) {
      assert.ok(f.source.kind === "site" && f.source.url && read.has(f.source.url), `a Verified fact without a stored source: ${f.statement}`);
    }
    assert.ok(!sources.rows.some((s) => String(s.excerpt ?? "").includes("<html")), "excerpts, never pages");
    await assert.rejects(db.execute({ sql: "UPDATE ai_audit_briefs SET status = 'ready' WHERE id = ?", args: [b.id] }), /frozen/);
    // What a Verified fact rests on never changes either (review 2, finding 8d).
    await assert.rejects(db.execute({ sql: "UPDATE ai_audit_sources SET excerpt = 'changed' WHERE tenant_id = ? AND brief_id = ?", args: [OASIS, b.id] }), /ai_audit_source_frozen/);
    const again = await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: deps(fakeWeb(ROUTES)) });
    assert.deepEqual(again, { ok: false, error: "too_soon" });
    const later = await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: new Date(Date.now() + 120_000), deps: deps(fakeWeb(ROUTES)) });
    assert.ok(later.ok && later.brief.version_no === 2);
  });
  await check("the tick builds the first brief once the call is booked, and only once", async () => {
    const eid = await openWith(2, null, FORM);
    assert.ok((await lifecycle.advanceEngagement(db, { tenantId: OASIS, engagementId: eid, to: "call_scheduled", actor: cc, now: NOW() })).ok);
    assert.ok((await briefs.dueBriefs(db, OASIS)).includes(eid));
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.ok(rep.briefsBuilt >= 1, JSON.stringify(rep.errors));
    const b = await briefs.latestBrief(db, OASIS, eid);
    assert.ok(b && b.content.site.kind === "none" && b.content.gaps.includes("The lead has no website on file."));
    assert.ok(!(await briefs.dueBriefs(db, OASIS)).includes(eid));
  });
  await check("after Gate 1 no brief is built; the route builds one for a founder and refuses a quick second press", async () => {
    const eid = await openWith(3, null, FORM);
    await db.execute({ sql: "UPDATE ai_audit_engagements SET stage = 'generating' WHERE id = ?", args: [eid] });
    assert.deepEqual(await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: deps(fakeWeb({})) }), { ok: false, error: "stage_closed" });
    const fresh = await openWith(4, null, null);
    await login(USERS.admin);
    const built = await post(fresh, { action: "build_brief" });
    assert.equal(built.status, 200, JSON.stringify(await built.clone().json()));
    const second = await post(fresh, { action: "build_brief" });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error?: string }).error, "brief_too_soon");
    await login(null);
  });
  await check("two builds at once store one brief: the one that loses the insert answers with the winner's (review 9c)", async () => {
    const eid = await openWith(7, "fixture-plumbing.ca", FORM);
    const { ensureDraftProfile } = await import("../lib/ai-audit/versions");
    await ensureDraftProfile(db, OASIS, eid, cc, NOW());
    // Each build's first request waits until both have made theirs: both have passed the
    // "too soon" check by then, and both go on to store version 1.
    const base = fakeWeb(ROUTES);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const gated = async (u: string, init: Parameters<typeof base.fetch>[1]) => {
      if (arrived < 2 && u === "https://fixture-plumbing.ca/robots.txt") {
        arrived += 1;
        if (arrived === 2) release();
        await both;
      }
      return base.fetch(u, init);
    };
    const d = { fetch: gated as never, clock: () => (clock += 10) };
    // The embedded test client has one SQLite connection. Model the remote
    // database's write-transaction queue here, not in Worker module state.
    // Both builds still read/fetch concurrently and compete through real SQL CAS.
    const originalTransaction = db.transaction.bind(db);
    let lastTransaction = Promise.resolve();
    let transactionCalls = 0;
    const guardedWrites: number[] = [];
    let releaseTransactions!: () => void;
    const transactionsReady = new Promise<void>(resolve => { releaseTransactions = resolve; });
    db.transaction = async mode => {
      const previous = lastTransaction;
      let release!: () => void;
      lastTransaction = new Promise<void>(resolve => { release = resolve; });
      // Force both builds to capture the same row_version before either writes.
      if (++transactionCalls === 2) releaseTransactions();
      await transactionsReady;
      await previous;
      try {
        const tx = await originalTransaction(mode);
        const execute = tx.execute.bind(tx);
        tx.execute = async statement => {
          const result = await execute(statement);
          guardedWrites.push(result.rowsAffected);
          return result;
        };
        const close = tx.close.bind(tx);
        tx.close = () => { try { close(); } finally { release(); } };
        return tx;
      } catch (error) { release(); throw error; }
    };
    let results: Awaited<ReturnType<typeof briefs.buildBrief>>[];
    try {
      results = await Promise.all([0, 1].map(() => briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: d })));
    } finally { db.transaction = originalTransaction; }
    const [a, b] = results;
    assert.equal(transactionCalls, 2, "both builders reach the real write transaction");
    assert.deepEqual(guardedWrites.sort(), [0, 1], "one real SQL CAS wins and the other rolls back");
    assert.ok(a.ok && b.ok, JSON.stringify([a, b].map((x) => (x.ok ? x.created : x.error))));
    assert.deepEqual([a.created, b.created].sort(), [false, true]);
    assert.equal(a.brief.id, b.brief.id);
    const n = await db.execute({ sql: "SELECT COUNT(*) AS n FROM ai_audit_briefs WHERE tenant_id = ? AND engagement_id = ?", args: [OASIS, eid] });
    assert.equal(Number(n.rows[0].n), 1);
    const built = await db.execute({ sql: "SELECT COUNT(*) AS n FROM ai_audit_events WHERE tenant_id = ? AND engagement_id = ? AND event = 'brief_built'", args: [OASIS, eid] });
    assert.equal(Number(built.rows[0].n), 1, "the loser stored nothing");
  });
  await check("the tick tries each engagement on its own: one whose brief fails does not hold up the next, and waits before its next try (review 7)", async () => {
    const failing = await openWith(8, null, FORM);
    const fine = await openWith(9, null, FORM);
    for (const id of [failing, fine]) assert.ok((await lifecycle.advanceEngagement(db, { tenantId: OASIS, engagementId: id, to: "call_scheduled", actor: cc, now: NOW() })).ok);
    assert.deepEqual(new Set(await briefs.dueBriefs(db, OASIS)), new Set([failing, fine]));
    // Storing this one engagement's brief fails: a stand-in for any error in a build.
    await db.execute(`CREATE TRIGGER test_brief_fails BEFORE INSERT ON ai_audit_briefs WHEN NEW.engagement_id = '${failing}' BEGIN SELECT RAISE(ABORT, 'test: storing this brief fails'); END`);
    const t0 = Date.now();
    const at = (minutes: number) => () => new Date(t0 + minutes * 60_000);
    const events = async (event: string) => Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM ai_audit_events WHERE tenant_id = ? AND engagement_id = ? AND event = ?", args: [OASIS, failing, event] })).rows[0].n);

    const first = await tick.runAiAuditTick(db, { tenantIds: [OASIS], now: at(0), deps: tickDeps() });
    assert.deepEqual(first.errors.map((e) => [e.step, e.engagementId]), [["brief", failing]], JSON.stringify(first.errors));
    assert.equal(first.briefsBuilt, 1, "the next engagement is built in the same run");
    assert.ok(await briefs.latestBrief(db, OASIS, fine));
    assert.deepEqual([await events("brief_attempt"), await events("brief_failed")], [1, 1], "the try is marked before it starts, and the failure kept");
    assert.deepEqual(await briefs.dueBriefs(db, OASIS, 2, at(1)()), [], "a failed try waits before the next");
    assert.deepEqual(await briefs.dueBriefs(db, OASIS, 2, at(31)()), [failing]);
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], now: at(31), deps: tickDeps() });
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], now: at(62), deps: tickDeps() });
    assert.equal(await events("brief_attempt"), briefs.BRIEF_MAX_TICK_ATTEMPTS);
    assert.deepEqual(await briefs.dueBriefs(db, OASIS, 2, at(200)()), [], "after three tries it is left to the button");
    await db.execute("DROP TRIGGER test_brief_fails");
    const pressed = await briefs.buildBrief(db, { tenantId: OASIS, engagementId: failing, actor: cc, now: at(201)(), deps: deps(fakeWeb({})) });
    assert.ok(pressed.ok && pressed.created, "the button still builds it");
  });

  await check("a brief read over plain HTTP cites only requests it stored, and names the address read (review 2, finding 4)", async () => {
    const eid = await openWith(13, "fallback-plumbing.ca", null);
    const r = await briefs.buildBrief(db, { tenantId: OASIS, engagementId: eid, actor: cc, now: NOW(), deps: deps(fakeWeb({ "http://fallback-plumbing.ca/": { body: SIMPLE } })) });
    assert.ok(r.ok && r.created, !r.ok ? r.error : "");
    const b = r.ok ? r.brief : (null as never);
    const rows = await db.execute({ sql: "SELECT url, final_url FROM ai_audit_sources WHERE tenant_id = ? AND brief_id = ?", args: [OASIS, b.id] });
    const stored = new Set(rows.rows.flatMap((s) => [String(s.url), String(s.final_url)]));
    const cited = b.content.facts.flatMap((f) => (f.source.kind === "site" ? [f.source.url] : []));
    assert.ok(cited.length >= 5);
    for (const u of cited) assert.ok(u && stored.has(u), `a Verified fact cites ${u}, which is not a stored request`);
    assert.deepEqual([b.site_url, b.content.site.url], ["http://fallback-plumbing.ca/", "http://fallback-plumbing.ca/"]);
  });
  await check("a visitor's 'constructor' as their goal builds a brief, by the tick and by the route (review 2, finding 3)", async () => {
    const eid = await openWith(11, null, { ...FORM, automation_goal: "constructor" });
    assert.ok((await lifecycle.advanceEngagement(db, { tenantId: OASIS, engagementId: eid, to: "call_scheduled", actor: cc, now: NOW() })).ok);
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.deepEqual(rep.errors, [], JSON.stringify(rep.errors));
    assert.ok(await briefs.latestBrief(db, OASIS, eid), "the tick built it");
    const fresh = await openWith(12, null, { automation_goal: "toString", monthly_revenue: "__proto__" });
    await login(USERS.admin);
    const res = await post(fresh, { action: "build_brief" });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    await login(null);
  });

  console.log("the pages");
  await check("the brief panel wraps long addresses and words on a phone (review 9e)", () => {
    const src = readFileSync(join(process.cwd(), "components", "ai-audit", "workspace", "BriefPanel.tsx"), "utf8");
    assert.match(src, /<li key=\{g\} className="min-w-0 break-words">/, "the lines under Could not check");
    assert.equal(src.match(/<span className="min-w-0 break-words text-fg">\{f\.statement\}<\/span>/g)?.length, 2, "the facts from the website and from the form");
  });

  await check("a call booked on the lead after the audit was opened moves the engagement to Meeting booked, once, so its brief builds by itself (turnkey review, finding 11)", async () => {
    const eid = await openWith(40, null, null);
    assert.equal((await store.getEngagement(db, OASIS, eid))?.stage, "new_lead", "opened before the call was booked");
    const quiet = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(quiet.callsBooked, 0, "nothing moves while the lead has no call booked");
    await db.execute({ sql: "UPDATE tenant_records SET data = json_set(data, '$.stage', 'founder_meeting_booked') WHERE tenant_id = ? AND id = ?", args: [OASIS, lead(40)] });
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(rep.callsBooked, 1, JSON.stringify(rep.errors));
    assert.equal((await store.getEngagement(db, OASIS, eid))?.stage, "call_scheduled");
    const events = await db.execute({ sql: "SELECT COUNT(*) AS n FROM ai_audit_events WHERE tenant_id = ? AND engagement_id = ? AND event = 'call_booked'", args: [OASIS, eid] });
    assert.equal(Number(events.rows[0].n), 1, "on the record");
    const again = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(again.callsBooked, 0, "forward only, and only once");
  });

  console.log("one pipeline (CC, 2026-10-28)");
  const setLead = (n: number, path: string, value: string) =>
    db.execute({ sql: `UPDATE tenant_records SET data = json_set(data, '$.${path}', ?) WHERE tenant_id = ? AND id = ?`, args: [value, OASIS, lead(n)] });
  const eventsOf = async (eid: string, event: string) =>
    Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM ai_audit_events WHERE tenant_id = ? AND engagement_id = ? AND event = ?", args: [OASIS, eid, event] })).rows[0].n);

  await check("the lead at Meeting Held on the Pipeline moves an audit still before the meeting to Profile from the call, once", async () => {
    const eid = await openWith(41, null, null);
    await setLead(41, "stage", "demo_completed");
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(rep.meetingsHeld, 1, JSON.stringify(rep.errors));
    assert.equal((await store.getEngagement(db, OASIS, eid))?.stage, "call_completed");
    assert.equal(await eventsOf(eid, "meeting_held_on_pipeline"), 1, "on the record");
    const again = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(again.meetingsHeld, 0, "forward only, and only once");
    assert.equal((await store.readLead(db, OASIS, lead(41)))?.stage, "demo_completed", "the lead stays where the team put it");
  });

  await check("a lead marked Lost on the Pipeline declines its audit before delivery, and the lead stays Lost", async () => {
    const eid = await openWith(42, null, null);
    await setLead(42, "stage", "lost");
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(rep.lostOnPipeline, 1, JSON.stringify(rep.errors));
    const e = await store.getEngagement(db, OASIS, eid);
    assert.equal(e?.stage, "declined");
    assert.ok(e?.closed_at, "closed, so it leaves the open board");
    assert.equal(await eventsOf(eid, "lead_lost_on_pipeline"), 1);
    assert.equal((await store.readLead(db, OASIS, lead(42)))?.stage, "lost");
    const again = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(again.lostOnPipeline, 0, "once");
  });

  await check("a decline for a Lost lead lands only while the lead is still Lost, inside the write, and never touches the lead (Codex review of #762, round 3)", async () => {
    const eid = await openWith(51, null, null);
    await setLead(51, "stage", "lost");
    const e = (await store.getEngagement(db, OASIS, eid))!;
    // The lead is restored after the tick read it Lost and before it writes.
    await setLead(51, "stage", "qualified");
    const r = await store.moveStage(db, { tenantId: OASIS, id: eid, to: "declined", actor: { type: "system", id: null }, now: NOW(), expectedRowVersion: e.row_version, event: "lead_lost_on_pipeline", whileLeadStage: "lost" });
    assert.equal(r.ok, false, "refused: the lead is no longer Lost");
    assert.equal((await store.getEngagement(db, OASIS, eid))?.stage, "new_lead");
    assert.equal((await store.readLead(db, OASIS, lead(51)))?.stage, "qualified", "the correction stands");
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal((await store.getEngagement(db, OASIS, eid))?.stage, "new_lead", "the next tick reads the lead again and leaves the audit open");
    await setLead(51, "stage", "lost");
    const ok = await store.moveStage(db, { tenantId: OASIS, id: eid, to: "declined", actor: { type: "system", id: null }, now: NOW(), expectedRowVersion: (await store.getEngagement(db, OASIS, eid))!.row_version, event: "lead_lost_on_pipeline", whileLeadStage: "lost" });
    assert.ok(ok.ok, "still Lost: declined");
    // Round 4: the same for a meeting held, and the tick never writes the lead back.
    const held = await openWith(52, null, null);
    await setLead(52, "stage", "demo_completed");
    const h = (await store.getEngagement(db, OASIS, held))!;
    await setLead(52, "stage", "qualified");
    const moved = await store.moveStage(db, { tenantId: OASIS, id: held, to: "call_completed", actor: { type: "system", id: null }, now: NOW(), expectedRowVersion: h.row_version, event: "meeting_held_on_pipeline", whileLeadStage: "demo_completed" });
    assert.equal(moved.ok, false, "refused: the lead was corrected");
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal((await store.getEngagement(db, OASIS, held))?.stage, "new_lead");
    assert.equal((await store.readLead(db, OASIS, lead(52)))?.stage, "qualified", "the correction stands");
  });

  await check("after delivery a Lost lead only flags the audit for CC: the client's page is never closed behind his back", async () => {
    const eid = await openWith(43, null, null);
    await db.execute({ sql: "UPDATE ai_audit_engagements SET stage = 'delivered', row_version = row_version + 1 WHERE tenant_id = ? AND id = ?", args: [OASIS, eid] });
    await setLead(43, "stage", "lost");
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(rep.lostOnPipeline, 1, JSON.stringify(rep.errors));
    const e = await store.getEngagement(db, OASIS, eid);
    assert.equal(e?.stage, "delivered", "not moved");
    assert.equal(e?.closed_at, null);
    assert.equal(e?.health, "attention");
    assert.equal(e?.health_reason, rules.LOST_WITH_CLIENT);
    const again = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.equal(again.lostOnPipeline, 0, "flagged once, not every five minutes");
    assert.equal(await eventsOf(eid, "lead_lost_on_pipeline"), 1);
    // Codex review of #762, P2: the lead back from Lost clears the flag, so stall checks run again.
    await setLead(43, "stage", "proposal_sent");
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    const back = await store.getEngagement(db, OASIS, eid);
    assert.equal(back?.health, "ok");
    assert.equal(back?.health_reason, null);
    assert.equal(await eventsOf(eid, "lead_back_on_pipeline"), 1);
  });

  await check("a revision after delivery is back at Research and writing, but a Lost lead still only flags it: the client has a page (Codex review of #762, P1)", async () => {
    const eid = await openWith(48, null, null);
    await db.execute({ sql: "UPDATE ai_audit_engagements SET stage = 'generating', row_version = row_version + 1 WHERE tenant_id = ? AND id = ?", args: [OASIS, eid] });
    await db.execute(store.eventStatement({ tenantId: OASIS, engagementId: eid, event: "delivered", actor: cc, at: NOW().toISOString() }));
    await setLead(48, "stage", "lost");
    const rep = await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    assert.deepEqual(rep.errors.filter((x) => x.engagementId === eid), []);
    const e = await store.getEngagement(db, OASIS, eid);
    assert.equal(e?.stage, "generating", "not declined: the revision can still be finished");
    assert.equal(e?.closed_at, null);
    assert.equal(e?.health_reason, rules.LOST_WITH_CLIENT);
  });

  await check("an audit email whose fate was uncertain is never declined by a Lost lead: the owner can still confirm it (Codex review of #762, round 2)", async () => {
    const eid = await openWith(50, null, null);
    await db.execute({ sql: "UPDATE ai_audit_engagements SET stage = 'generating', row_version = row_version + 1 WHERE tenant_id = ? AND id = ?", args: [OASIS, eid] });
    await db.execute(store.eventStatement({ tenantId: OASIS, engagementId: eid, event: "delivery_unknown", actor: cc, at: NOW().toISOString() }));
    await setLead(50, "stage", "lost");
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    const e = await store.getEngagement(db, OASIS, eid);
    assert.equal(e?.stage, "generating");
    assert.equal(e?.health_reason, rules.LOST_WITH_CLIENT);
  });

  await check("a refund to review keeps its own warning when the lead is marked Lost (Codex review of #762, P2)", async () => {
    const eid = await openWith(49, null, null);
    await db.execute({ sql: "UPDATE ai_audit_engagements SET stage = 'onboarding', payment_status = 'refunded', row_version = row_version + 1 WHERE tenant_id = ? AND id = ?", args: [OASIS, eid] });
    await setLead(49, "stage", "lost");
    await tick.runAiAuditTick(db, { tenantIds: [OASIS], deps: tickDeps() });
    const e = await store.getEngagement(db, OASIS, eid);
    assert.notEqual(e?.health_reason, rules.LOST_AFTER_PAYMENT, "never written over the refund");
    assert.equal(rules.nextActionFor(e!), "Review the refund");
    assert.equal(await eventsOf(eid, "lead_lost_on_pipeline"), 0);
  });

  await check("an audit started on a lead already past the meeting starts at Profile from the call; at a booked meeting, at Meeting booked", async () => {
    for (const [n, leadStage, step] of [[44, "demo_completed", "call_completed"], [45, "proposal_sent", "call_completed"], [46, "founder_meeting_booked", "call_scheduled"]] as const) {
      await db.execute({ sql: "INSERT INTO tenant_records (id, tenant_id, entity_type, data) VALUES (?, ?, 'lead', ?)", args: [lead(n), OASIS, JSON.stringify({ stage: leadStage, company: `[TEST] Brief ${n}`, email: `brief${n}@fixture.test` })] });
      const o = await store.openEngagement(db, { tenantId: OASIS, leadId: lead(n), actor: cc, now: NOW(), isFixture: true });
      assert.ok(o.ok);
      assert.equal(o.ok && o.engagement.stage, step, leadStage);
    }
  });

  await check("the board shows each audit's lead as the Pipeline has it, and the Pipeline's rows carry the audit's step", async () => {
    const link = await import("../lib/ai-audit/pipeline-link");
    const eid = await openWith(47, null, null);
    await setLead(47, "sales_motion", "inbound_warm");
    await setLead(47, "stage", "founder_meeting_booked");
    const rows = await view.boardRows(db, OASIS, false);
    const row = rows.find((r) => r.id === eid)!;
    assert.equal(row.pipeline_stage, "founder_meeting_booked", "the lead's own stage, read now");
    assert.equal(row.pipeline_stage_label, "Founder Meeting");
    assert.equal(row.queue, "Warm inbound");
    assert.equal(row.stage_label, "Audit opened", "the step the tick has not moved yet");
    const steps = await link.openAuditsForLeads(db, OASIS, [lead(47), lead(42), "7c000000-0000-4000-8000-000000009999"]);
    assert.deepEqual([...steps.keys()], [lead(47)], "open audits only: 42 was declined, the last lead has none");
    const drawn = link.withAuditSteps([{ id: lead(47), data: { stage: "founder_meeting_booked" } }, { id: lead(42), data: { stage: "lost" } }], steps);
    assert.equal(drawn[0].data.ai_audit_step, "Audit opened");
    assert.equal(drawn[0].data.ai_audit_engagement_id, eid);
    assert.equal(drawn[1].data.ai_audit_step, undefined);
    assert.deepEqual(await link.auditStepsForLeads([lead(47)], { tenantId: OASIS, isTrueAdmin: false }), new Map(), "only the founders who can open an audit");
  });

  await check("every audit screen draws with its real data, for the owner and an admin, and says what comes next", async () => {
    const { checkAuditScreens } = await import("./_ai-audit-screens");
    const drawn = await checkAuditScreens(db, OASIS, USERS.cc.id);
    assert.ok(drawn > 0);
  });

  finish("ai-audit-brief");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
