import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { matchesPathPrefix } from "../lib/path-prefix";
import { isPublic, middleware } from "../middleware";

const cases: Array<[string, string, boolean]> = [
  ["/api/cron", "/api/cron", true],
  ["/api/cron/materialize-plans", "/api/cron", true],
  ["/api/cron-jobs", "/api/cron", false],
  ["/api/cron-jobs/poll", "/api/cron", false],
  ["/f/oasis/apply/token", "/f/", true],
  ["/favicon.ico", "/favicon", false],
  ["/favicon", "/favicon", true],
];

for (const [pathname, prefix, expected] of cases) {
  assert.equal(matchesPathPrefix(pathname, prefix), expected, `${prefix} vs ${pathname}`);
}

assert.equal(isPublic("/api/forms/submit"), true, "public form submit bypasses session middleware");
assert.equal(isPublic("/api/forms/upload-url"), true, "public form upload signer bypasses session middleware");
assert.equal(isPublic("/api/forms/view"), true, "public form view tracker bypasses session middleware");
assert.equal(isPublic("/api/forms/address-autocomplete"), true, "public form address autocomplete bypasses session middleware");
assert.equal(isPublic("/api/checkout/session"), true, "public checkout creator bypasses session middleware");
assert.equal(isPublic("/api/forms/booking"), true, "public audit booking bypasses session middleware and authenticates with the lead token");
assert.equal(isPublic("/api/forms/booking/availability"), true, "public audit availability bypasses session middleware and authenticates with the lead token");
assert.equal(isPublic("/api/forms/booking-admin"), false, "the public booking allowlist does not open adjacent operator routes");
assert.equal(isPublic("/api/forms/booking/slots"), true, "the token-free open times behind /book are public");
assert.equal(isPublic("/book"), true, "the booking link is reachable with no session");
for (const gated of ["/booking", "/book-admin", "/bookings"]) {
  assert.equal(isPublic(gated), false, `${gated} must not ride on the /book entry`);
}
assert.equal(isPublic("/api/forms"), false, "operator forms list remains session-gated");
assert.equal(isPublic("/api/forms/abc/mint-link"), false, "operator link minting remains session-gated");
assert.equal(isPublic("/oasis-loop/index.html"), true, "OASIS Loop diagram is public static HTML");
assert.equal(isPublic("/oasis-loop/playbook.html"), true, "OASIS Loop playbook is public static HTML");
assert.equal(isPublic("/oasis-looping/index.html"), false, "OASIS Loop public prefix does not over-match");
// A workspace's uploaded logo, drawn on public pages for visitors with no
// session (2026-10-11). An upload's name may carry no image extension, so the
// extension rule cannot be what lets it through: the prefix must.
assert.equal(isPublic("/api/tenant-assets/ef8d389e-3f15-43f2-ae00-3660f69a1452/1791314337685_logo"), true, "tenant logo route is public");
assert.equal(isPublic("/api/tenant/logo"), false, "the logo UPLOAD route stays session-gated");
assert.equal(isPublic("/api/tenant-assetsX/x"), false, "the tenant-assets prefix does not over-match");

// ── Marketing site (2026-07-31) ────────────────────────────────────────
//
// THE INVARIANT THAT MATTERS: "/" must never be public.
//
// PUBLIC_PATH_PREFIXES spreads MARKETING_PATHS, and matchesPathPrefix
// treats any prefix ending in "/" as a plain startsWith — so a single
// stray "/" entry in that array silently makes EVERY route in the
// application public, dashboard included. Nothing throws, nothing 500s,
// and the app looks entirely normal while serving operator surfaces to
// anonymous visitors. This assertion is the tripwire.
assert.equal(isPublic("/"), false, "root is NOT public — it is auth-gated and rewritten to the marketing home for anonymous visitors only");

// Dashboard surfaces stay gated. Spot-check across different first
// segments so a bad prefix entry can't slip through on one shape.
for (const gated of ["/pipeline", "/settings", "/agents", "/operations", "/leads", "/templates"]) {
  assert.equal(isPublic(gated), false, `${gated} remains session-gated`);
}

// Every marketing route is reachable without a session.
for (const open of [
  "/home", // rewrite target for "/"
  "/audit",
  "/fleet",
  "/work",
  "/command-center",
  "/pricing",
  "/onboarding",
  "/checkout/success",
  "/about",
  "/contact",
  "/privacy",
  "/terms",
  "/dmca",
]) {
  assert.equal(isPublic(open), true, `${open} is public marketing`);
}
assert.equal(isPublic("/onboarding/wizard"), false, "the signed-in setup wizard is not opened by the public /onboarding page");
assert.equal(isPublic("/onboarding/welcome"), false, "the signed-in onboarding welcome stays gated");

// /start left the marketing site on 2026-09-29 (F0 containment): it fed the
// developer install funnel, whose repo went private. It is a 404 now, and off
// the public list with /configure and /demo/sun; tests/f0-containment.test.ts
// pins the rest.
for (const retired of ["/start", "/configure", "/demo/sun"]) {
  assert.equal(isPublic(retired), false, `${retired} is retired and must not be public`);
}

// The marketing prefixes must not over-match a future dashboard route
// that merely shares an opening substring. This is the same class of bug
// the /api/cron vs /api/cron-jobs cases above lock down.
for (const notMarketing of ["/fleeting", "/workflows", "/aboutus", "/contacts", "/started", "/homepage"]) {
  assert.equal(isPublic(notMarketing), false, `${notMarketing} must not inherit a marketing prefix`);
}

// Next's generated metadata images. These carry a build hash and no file
// extension, so they slip past both the prefix list and the extension list.
// Gated, the homepage share card 307s to /login and every unfurl — LinkedIn,
// Slack, iMessage — renders a login screen instead of the card. This shipped
// to production on 2026-07-31 and was caught by fetching the image itself
// rather than trusting the og:image meta tag to mean it resolved.
for (const img of [
  "/opengraph-image",
  "/opengraph-image-pwu6ef",
  "/opengraph-image.png",
  "/twitter-image-a1b2c3",
  "/icon",
  "/apple-icon-9z8y7x",
]) {
  assert.equal(isPublic(img), true, `${img} must be fetchable by an unfurler with no session`);
}

// ...without opening up anything that merely starts the same way.
for (const notAnImage of ["/icons", "/iconography", "/opengraph-image/secret", "/iconic-leads"]) {
  assert.equal(isPublic(notAnImage), false, `${notAnImage} must not be treated as a metadata image`);
}

// The machine-to-machine /api/internal surface. None of these callers can hold
// a session cookie: each is a VPS daemon that authenticates with an HMAC over
// the raw body INSIDE its route. Left off the allowlist, middleware answers 401
// before the signature check ever runs, and the failure looks like a broken
// integration rather than a routing rule.
//
// This has now happened twice. apply-extraction was fixed once, and on
// 2026-08-26 extraction-doc-url shipped in #321 with the same omission — a
// Codex review caught it, otherwise the outage it was written to repair would
// have survived its own fix. Pinning all three so the next one is a red test
// rather than a second silent outage.
for (const internal of [
  "/api/internal/apply-extraction",
  "/api/internal/live-subs/promote",
  "/api/internal/extraction-doc-url",
]) {
  assert.equal(
    isPublic(internal),
    true,
    `${internal} is HMAC-gated inside its route and MUST bypass session middleware, or the daemon 401s before signing is checked`,
  );
}

/**
 * THE PUBLIC FORM'S OWN BEACONS MUST REACH THEIR ROUTES.
 *
 * /api/perf/vitals is sent by the MERCHANT'S browser from the public
 * application form, where no session cookie exists. Left off the allowlist,
 * middleware answered 401 and every merchant filling in a funding application
 * collected console errors on the page — measured live on production
 * 2026-09-14, alongside a consent beacon that was failing for its own reason.
 *
 * The route is a public surface by design and gates itself fail-closed before
 * reading anything (same-origin check, 1 KB cap, strict schema, rate cap,
 * log-only). Same rule as the internal HMAC routes above: the route owns its
 * auth, so middleware has to let it get there.
 */
assert.equal(
  isPublic("/api/perf/vitals"),
  true,
  "/api/perf/vitals is sent from the session-less public form and self-gates on same-origin; 401ing it here breaks the merchant's page",
);
// The crash-report beacon follows the same rule: a signed-out page (login, a
// public form) must be able to report, and only the exact path is public.
assert.equal(isPublic("/api/client-errors"), true, "/api/client-errors is sent from session-less pages and self-gates on same-origin");
for (const notPublic of ["/api/client-errors-admin", "/api/client"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated`);
}
// The allowlist entry must NOT become a blanket /api/perf prefix.
for (const notPublic of ["/api/perf", "/api/perf/anything-else", "/api/perf/vitals-admin"]) {
  assert.equal(
    isPublic(notPublic),
    false,
    `${notPublic} must stay session-gated — only the vitals beacon is public`,
  );
}

// V5a funnel tracking (HANDOVER section 5): the public ingest beacon and the
// save-basin redirect both run with no session — a visitor on a public offer
// page, or one who never gave any details. Each self-authenticates inside its
// own route (resolvePublicForm); gated here, every event 401s before the
// route can even answer its own 204/404.
for (const open of ["/api/offer-events", "/go/community"]) {
  assert.equal(isPublic(open), true, `${open} is self-gated inside its route and MUST bypass session middleware`);
}
for (const notPublic of ["/api/offer-eventsx", "/api/offer-event", "/go/communityx", "/go/community-admin", "/go"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated — only the exact paths above are public`);
}

// The Business Ledger ingest authenticates each producer by HMAC inside its
// route (lib/ledger/ingest.ts); the harnesses hold no session. Only that exact
// path is public: the rest of /api/ledger stays behind the session.
assert.equal(isPublic("/api/ledger/ingest"), true, "/api/ledger/ingest is HMAC-gated inside its route and must reach it");
for (const notPublic of ["/api/ledger", "/api/ledger/events", "/api/ledger/ingest-admin"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated — only the ingest path is public`);
}

// Skills Training machine check-in (JARVIS plan 2, Task 7). The PC holds a
// per-computer key, not a session cookie, and authenticates INSIDE
// lib/skills/machine-auth.ts; left off the allowlist every real check-in
// would 401 here before that key check ever runs. Only the check-in
// sub-path is public — the admin surfaces Adon's session uses
// (computers, overview, and the change-authoring POST /api/skills/changes)
// must stay session-gated.
for (const checkin of [
  "/api/skills/checkin/poll",
  "/api/skills/checkin/skills",
  "/api/skills/checkin/changes",
  "/api/skills/checkin/report",
]) {
  assert.equal(isPublic(checkin), true, `${checkin} is key-gated inside its route and MUST bypass session middleware`);
}
for (const notPublic of ["/api/skills/changes", "/api/skills/overview", "/api/skills/computers", "/api/skills/checkin", "/api/skills/checkin-admin"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated — only /api/skills/checkin/* is public`);
}

// The support@ reader (BEA, on CC's PC) posts to four routes under
// /api/internal/support/, each HMAC-gated inside (lib/delivery/support-ingest-auth.ts).
// A 401 from middleware would read to the reader as a bad signature and stop
// the desk, so the prefix is public, and only that prefix.
for (const support of [
  "/api/internal/support/ingest",
  "/api/internal/support/heartbeat",
  "/api/internal/support/pending-drafts",
  "/api/internal/support/draft",
]) {
  assert.equal(isPublic(support), true, `${support} is HMAC-gated inside its route and MUST bypass session middleware`);
}
for (const notPublic of ["/api/internal/supportx", "/api/internal/support-admin", "/api/internal/supported/ingest"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated — only /api/internal/support/* is public`);
}
// The daily mail canary (lib/email/mail-canary.ts) uses the same HMAC, so it
// is reachable the same way: that one path, nothing beside it.
assert.equal(isPublic("/api/internal/mail-canary"), true, "the mail canary is HMAC-gated inside its route and MUST bypass session middleware");
for (const notPublic of ["/api/internal/mail-canaryx", "/api/internal/mail-canary-admin", "/api/internal/mail"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated — only /api/internal/mail-canary is public`);
}

// The tool runner (BEA, on CC's PC) posts to five routes under
// /api/internal/tools/, each HMAC-gated inside (lib/tools/runner-auth.ts). Same
// rule as the support desk: the prefix with its slash is public, nothing near
// it, and the Tools section's own routes (/api/tools/*) keep the session gate.
for (const runner of [
  "/api/internal/tools/claim",
  "/api/internal/tools/heartbeat",
  "/api/internal/tools/upload-url",
  "/api/internal/tools/complete",
  "/api/internal/tools/fail",
]) {
  assert.equal(isPublic(runner), true, `${runner} is HMAC-gated inside its route and MUST bypass session middleware`);
}
for (const notPublic of ["/api/internal/tools", "/api/internal/toolsx/claim", "/api/internal/tools-admin", "/api/tools/run", "/api/tools/jobs"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated: only /api/internal/tools/* is public`);
}

// The Instagram DM setter (BEA, on CC's PC) posts to three routes under
// /api/internal/booking/, each HMAC-gated inside (lib/booking/agent-auth.ts).
// Same rule again: the prefix with its slash is public, nothing near it, and the
// public booking routes keep their own (same-origin) gate.
for (const agent of [
  "/api/internal/booking/slots",
  "/api/internal/booking/offers",
  "/api/internal/booking/book",
  "/api/internal/booking/schedule",
]) {
  assert.equal(isPublic(agent), true, `${agent} is HMAC-gated inside its route and MUST bypass session middleware`);
}
for (const notPublic of ["/api/internal/booking", "/api/internal/bookingx/book", "/api/internal/booking-admin"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated: only /api/internal/booking/* is public`);
}

// The phone feed (lib/calendar/feed-tokens.ts): a phone's calendar sends no
// session, so the secret in the path is the credential. Only the feed's
// sub-paths are public; the Schedule's API and the link's own settings route
// (which shows the secret) stay session-gated.
assert.equal(isPublic("/api/calendar/feed/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde.ics"), true, "the phone feed bypasses session middleware");
for (const notPublic of ["/api/calendar", "/api/calendar/feed", "/api/calendar/feed-token", "/api/calendar/events", "/api/calendar/feedx/abc"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated: only /api/calendar/feed/* is public`);
}

// The daemon VPS's reporter (BEA scripts/ops/vps_health_report.py) posts its two
// always-on workers' health to one exact path, HMAC-gated inside with the
// Worker's CRON_SECRET (lib/automations/vps-health.ts). Nothing near it is public.
assert.equal(isPublic("/api/internal/vps-health"), true, "/api/internal/vps-health is HMAC-gated inside its route and MUST bypass session middleware");
for (const notPublic of ["/api/internal/vps-healthx", "/api/internal/vps-health-admin", "/api/internal/vps"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated: only /api/internal/vps-health is public`);
}
// Its switch applier (BEA scripts/ops/vps_unit_control.py) uses the same HMAC on
// one more exact path (lib/automations/vps-unit-control.ts).
assert.equal(isPublic("/api/internal/vps-control"), true, "/api/internal/vps-control is HMAC-gated inside its route and MUST bypass session middleware");
for (const notPublic of ["/api/internal/vps-controlx", "/api/internal/vps-control-admin", "/api/internal/vps-controls"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated: only /api/internal/vps-control is public`);
}

// ...and nothing else under /api/internal is public. The prefix must not be a
// wildcard: a future internal route stays session-gated until someone
// deliberately adds it above with a reason.
for (const notPublic of [
  "/api/internal",
  "/api/internal/anything-else",
  "/api/internal/apply-extraction-secrets",
  "/api/internal/extraction-doc-url-admin",
  "/api/internal/live-subs",
]) {
  assert.equal(
    isPublic(notPublic),
    false,
    `${notPublic} must stay session-gated — /api/internal is not a blanket public prefix`,
  );
}

// /api/quests served CC's ACTIVE_TASKS mirror (55 rows of oasis_quests) to the
// whole internet "for Phase 5 proof-of-life" (doc 02 F2 / P0-6, 2026-09-28).
// It is operator-only now; middleware must 401 a signed-out caller before the
// route runs, and the route itself refuses any non-operator
// (tests/admin-surfaces-operator-only.test.ts).
for (const gated of ["/api/quests", "/api/quests/anything"]) {
  assert.equal(isPublic(gated), false, `${gated} must stay session-gated — it is CC's task list`);
}

/**
 * /link-expired, through the REAL middleware, with no session (W1a, U1-18).
 *
 * /api/track/click sends a click it cannot attribute to /link-expired, a page
 * that belongs to no company. The visitor is someone's email recipient, usually
 * with no account, and was being sent to /login?next=/link-expired: "Sign in to
 * Command Center" for a product they do not use. The session gate is armed here
 * (Turso auth with a secret) and proven armed by /pipeline, so a pass-through
 * for /link-expired means the public list let it through, not that no gate ran.
 *
 * The same run pins that middleware does NOT move the AI team's old builder and
 * teammate-chat URLs (lib/os/redirects.ts OS_VIEWER_MOVES): it cannot tell
 * whether the OS page serves the viewer, and a 308 to /agents/new sent every
 * client owner's Build click to a 404, cached by the browser as permanent
 * (W1a review R1). Signed out they meet the session gate like any page; the
 * page itself moves the viewers the OS route serves.
 */
async function anonymously(path: string): Promise<Response> {
  process.env.EMPIRE_AUTH_BACKEND = "turso";
  process.env.AUTH_SESSION_SECRET = "middleware-prefix-test-secret-long-enough-0001";
  return middleware(new NextRequest(`https://oasisai.work${path}`));
}

async function throughMiddleware(): Promise<void> {
  const gated = await anonymously("/pipeline");
  assert.equal(gated.status, 307, "precondition: the session gate is armed for an anonymous page request");
  assert.equal(new URL(gated.headers.get("location") || "").pathname, "/login");

  assert.equal(isPublic("/link-expired"), true, "/link-expired is on the public list");
  for (const notPublic of ["/link-expired-admin", "/link"]) {
    assert.equal(isPublic(notPublic), false, `${notPublic} must not inherit /link-expired`);
  }
  const res = await anonymously("/link-expired");
  assert.equal(res.status, 200, "an anonymous visitor reaches /link-expired");
  assert.equal(res.headers.get("location"), null, "no redirect, so no 'Sign in to Command Center'");
  assert.equal(res.headers.get("x-middleware-next"), "1", "middleware passes the request through to the page");

  const mcp = await anonymously("/api/mcp");
  assert.equal(mcp.headers.get("location"), null, "a CLI reaches /api/mcp without a login redirect");
  assert.equal(mcp.headers.get("x-middleware-next"), "1", "middleware passes /api/mcp through to the route, which checks the bearer");

  for (const old of [
    "/t/acme-roofing/marketplace/new",
    "/t/acme-roofing/marketplace/new?template=setter",
    "/t/acme-roofing/marketplace/new?edit=outreach-sniper",
    "/t/acme-roofing/agent/outreach-sniper",
    "/t/acme-roofing/agent/%73dr",
    "/t/acme-roofing/marketplace",
  ]) {
    const res2 = await anonymously(old);
    assert.notEqual(res2.status, 308, `${old}: middleware made a permanent move`);
    assert.equal(res2.status, 307, `${old} meets the session gate like any page`);
    const location = new URL(res2.headers.get("location") || "");
    assert.equal(location.pathname, "/login", `${old} was moved somewhere other than sign-in`);
    assert.equal(location.searchParams.get("next"), new URL(old, "https://oasisai.work").pathname, `${old}: sign-in returns to the page`);
  }
}

throughMiddleware().then(
  () => console.log("middleware-prefix ok"),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

// The OASIS MCP server (lib/mcp/server.ts). A department agent running as a CLI
// on the operator's PC has a signed bearer, not a session cookie; the route
// verifies the bearer and refuses browser Origins INSIDE. Left off the
// allowlist every CLI call would meet a login redirect before the bearer is read.
assert.equal(isPublic("/api/mcp"), true, "/api/mcp is bearer-gated inside its route and MUST bypass session middleware");
for (const notPublic of ["/api/mcp-admin", "/api/mcpx", "/api/mc"]) {
  assert.equal(isPublic(notPublic), false, `${notPublic} must stay session-gated - only /api/mcp is public`);
}
