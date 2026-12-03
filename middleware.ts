/**
 * Auth middleware — gates every page behind a Supabase session.
 *
 * Public routes: auth pages, public webhooks, brand assets, and routes that
 * gate themselves inside (the operator-only install scripts among them).
 * Everything else redirects to /login when there's no session.
 */

import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { verifySessionEdge } from "@/lib/turso-auth-edge";
import { matchesPathPrefix } from "./lib/path-prefix";
import { destinationForClaim, onboardingGateApplies, shouldRedirectToOnboarding } from "./lib/onboarding-gate";
import { MARKETING_PATHS, MARKETING_HOME_PATH, MARKETING_UTILITY_PATHS } from "./lib/marketing/routes";
import { OS_REDIRECTS } from "./lib/os/redirects";
import { NAV_KIND_HEADER, navKindFromRequestHeaders } from "./lib/perf/nav-kind";

export const PUBLIC_PATH_PREFIXES = [
  // Public marketing site — /home (served at "/" via the rewrite below),
  // /fleet, /work, /about, /contact. Sourced from
  // lib/marketing/routes.ts so this list and the root layout's
  // FULL_BLEED_PREFIXES can never disagree about what is public. The three
  // legal pages are listed individually further down — they predate the
  // marketing site and their comments explain why each must stay public.
  ...MARKETING_PATHS,
  ...MARKETING_UTILITY_PATHS,
  "/welcome",              // Legacy landing URL. app/welcome/ no longer exists — next.config.js 308s it to "/", and config redirects run BEFORE middleware, so this entry is never actually consulted today. Kept as a backstop: if that redirect is ever removed, /welcome should 404 rather than bounce an anonymous visitor to /login.
  "/download",             // OASIS Desktop page. Public, but the page decides what it shows: the release links for a verified platform operator, a "private beta" notice with no links for everyone else (the release repo is private).
  // /configure, /start and /demo/sun removed 2026-09-29 (F0 containment): the
  // developer install funnel and the retired SunBiz demo. Each page now calls
  // notFound(); tests/f0-containment.test.ts pins both halves.
  "/install.ps1",          // Operator-only install scripts. Public HERE only so a signed-out `irm | iex` or `curl | bash` gets the route's plain 404 instead of an HTML login page piped into a shell; the route itself (lib/install-scripts.ts) serves the script to a verified platform operator session and 404s everyone else.
  "/install.sh",           // Same as /install.ps1.
  "/oasis-loop",           // public static OASIS Loop HTML deliverables under /public/oasis-loop
  "/unsubscribe",          // CASL-compliant email unsubscribe landing — reached from email footers (DEFAULT_UNSUBSCRIBE_BASE in BEA/scripts/casl_compliance.py). Recipients may not have an account; the confirmation page reads ?email=&brand=&token= from the URL and POSTs to /api/unsubscribe (also public, service-role insert into email_suppressions). MUST be public or every unsub link 401s before the form renders, which is itself a CASL violation.
  "/api/scan",             // the free AI scan's API (app/api/scan/*): a visitor has no session. Same-origin, rate-limited and honeypot-guarded inside each route; nothing reads a lead without the forms route's signed token.
  "/api/unsubscribe",      // companion API for /unsubscribe — POST records the suppression via service-role Supabase client. Token-validated INSIDE the route when OASIS_UNSUBSCRIBE_HMAC_SECRET is set; otherwise email-only opt-out is accepted (matches the URL format casl_compliance.py emits today).
  "/privacy",              // public legal route — linked from signup consent, public form pages, and email footers. MUST be public or the consent link 401s for the exact audience that has no account yet.
  "/terms",                // public legal route — same reason; the arbitration + DMCA policy has to be readable BEFORE acceptance to be binding.
  "/dmca",                 // public copyright-notice intake; complainants are third parties who will never have an account.
  "/login",
  "/signup",
  "/forgot-password",
  "/auth/callback",
  "/auth/reset-password",
  "/auth/turso-session",   // Turso replacement for /auth/callback's ?code= exchange. Redeems a single-use _auth_tokens row into the session cookie (desktop pairing). Same chicken-and-egg as the rest of the Turso auth surface: it cannot require the session it exists to create. The TOKEN is the credential — sha256-at-rest, single-use via compare-and-swap, 15-min TTL, IP rate-limited, and `next` is forced same-origin.
  "/invite",               // Tenant-invite landing /invite/<token>. Token is opaque; preview RPC validates server-side (Phase A, master multi-tenant infra plan, 2026-05-17).
  "/api/pg",               // PostgREST-compatible bridge for the TextTorrent SMS runtime. It is a machine-to-machine endpoint that cannot carry a session cookie, and it is gated INSIDE the route by a constant-time compare against TT_PG_BRIDGE_TOKEN which fails closed when unset. Without this entry middleware returns {ok:false,error:"unauthorized"} before the route ever runs — which is exactly how this was found.
  "/api/auth/signout",
  // Turso auth endpoints — the login POST cannot require a session
  // (chicken-and-egg; the class of bug breeze's first flipped deploy hit).
  // Each rate-limits / CSRF-guards inside.
  "/api/auth/turso-login",
  // The rest of the Turso auth surface, for the same chicken-and-egg reason:
  // none of these can require the session they exist to create or repair.
  // Verified by execution, not assumed — without these entries middleware
  // rewrote them to the login page and they answered 200 with HTML, so a
  // caller doing response.json() got a parse error rather than a 401.
  "/api/auth/turso-signup",
  "/api/auth/turso-me",             // returns {user:null} when signed out — by design
  "/api/auth/turso-reset-request",  // always 200; no account enumeration
  "/api/auth/turso-reset-confirm",  // the reset TOKEN is the credential
  // NOTE: /api/auth/turso-change-password is deliberately NOT here. It requires
  // a live session and verifies the current password inside.
  "/api/auth/google/start",
  "/api/auth/google/callback",
  "/api/auth/provision",   // legacy + setup-wizard provision (Bearer-auth gated inside)
  "/api/auth/provision-cli", // setup-wizard operator-account creation, called by install/bootstrap.py — CLI_SIGNUP_SECRET bearer gated INSIDE the route, no session. MUST be public or installer account-creation 401s before its secret check ("/api/auth/provision" can't cover the "-cli" suffix — matchesPathPrefix needs prefix+"/").
  "/api/auth/pair",        // setup-wizard pairing (Bearer-auth gated inside)
  "/api/auth/pair-code/redeem", // machine-facing pair-code redemption — the CODE is the auth (no session); the route is IP-rate-limited + code-shape-validated + single-use + 15-min TTL. MUST be public or every machine pairing 401s before reaching the handler (matchesPathPrefix won't let the `/api/auth/pair` entry cover `pair-code`). NOTE: the mint endpoint `/api/auth/pair-code` stays session-gated — only `/redeem` is public.
  // /api/demo/sun removed 2026-09-29 with /demo/sun (the route is deleted).
  "/api/download/desktop", // OS-aware desktop download redirect. Public so a signed-out click lands somewhere; the route sends a verified platform operator to the release file and everyone else back to /download.
  "/api/bridge",           // local-bridge daemon heartbeat (Bearer token gated inside)
  "/api/cron-jobs/poll",   // local-bridge cron poll — Bearer bridge_pairings token gated + rate-limited INSIDE the route (resolveBridge), no session. MUST be public or the bridge's cron poll 401s before its bearer-auth runs (the `/api/cron` entry can't cover it — matchesPathPrefix needs prefix+"/", and it's `cron-jobs`). This is what blocks all cron automations from firing. Only `/poll` is public; the session-authed `/api/cron-jobs` CRUD stays gated.
  "/api/integrations/registry",  // canonical service+env_key list — used by the bridge to decide what to ping; non-sensitive (names only, no values), 5min Cache-Control
  "/api/integrations/constant-contact/callback",  // OAuth return leg from Constant Contact. The provider's cross-site redirect may not carry the app session cookie, so the middleware must NOT 401 it before the handler runs (verified failure mode 2026-07: the callback returned {ok:false,error:unauthorized} and the token exchange never fired). The route self-authenticates via a signed state (HMAC + 15-min replay window) + the PKCE verifier cookie — see app/api/integrations/constant-contact/callback/route.ts. Only /callback is public; /authorize + /status stay session-gated.
  "/api/outbound/log",     // outbound logging from local backend (HMAC auth inside)
  "/api/internal/apply-extraction", // VPS extraction daemon → applies extracted fields. HMAC (OASIS_OUTBOUND_HMAC_SECRET) gated INSIDE the route, no session — MUST be public or the daemon's callback 401s here before its signature check ever runs, and no dropped application ever applies. The companion poll route /api/extraction-jobs/[job_id] stays session-gated (operator-facing).
  "/api/internal/live-subs/promote", // VPS scrubber bridge (ezra-telegram-bridge) → promotes an approved live-sub lead into a shoppable application. HMAC (OASIS_OUTBOUND_HMAC_SECRET) gated INSIDE the route, no session — same rule as apply-extraction: MUST be public or the bridge's promote call 401s here before its signature check runs, and no live sub ever becomes an application. Only this exact path is public.
  "/api/internal/finance/", // CFO agent (Atlas) -> FOUNDERS > Finances internal API (summary, stripe-reconcile, fx-refresh, transactions drafts, invoices/remind-overdue). Bearer FINANCE_AGENT_TOKEN checked with timingSafeEqual INSIDE each route (lib/founders-finances/internal-auth.ts), fail-closed 503 when unset. Atlas holds no session cookie, so without this entry middleware 401s before the bearer check runs — the same omission that broke apply-extraction twice. Trailing slash: covers only /api/internal/finance/*, never /api/internal itself.
  "/api/internal/support/", // The support@ reader on CC's PC (BEA scripts/support/) -> ingest, heartbeat, pending-drafts, draft. Each route authenticates INSIDE with an HMAC over "<timestamp>.<raw body>", a 5-minute window and SUPPORT_INGEST_SECRET_BEA (lib/delivery/support-ingest-auth.ts), and answers 503 when the secret is unset. The reader holds no session cookie: without this entry middleware answers 401 before the signature is checked, which the reader reads as a bad signature and stops the desk. Trailing slash: covers only /api/internal/support/*, never /api/internal itself.
  "/api/internal/mail-canary", // The daily VPS mail check (BEA) -> ONE email through Cloudflare Email Sending to the fixed support+canary@ address (lib/email/mail-canary.ts). Authenticates INSIDE with the support inbox's HMAC (authenticateSupportRequest, SUPPORT_INGEST_SECRET_BEA) and is capped at 30 an hour; MUST be public or the check 401s here before its signature runs, exactly as the support routes would. Only this exact path is public.
  "/api/internal/tools/", // The tool runner on CC's PC (BEA tools_runner_daemon.py, and the Oasis Meet runner) -> claim, heartbeat, upload-url, download-urls, complete, fail. Each route authenticates INSIDE with an HMAC over "<timestamp>.<raw body>", a 5-minute window and TOOLS_RUNNER_SECRET_BEA (lib/tools/runner-auth.ts), and answers 503 when the secret is unset. The runner holds no session cookie: without this entry middleware 401s before the signature check and no download ever reaches the Library. Only this prefix, with its slash, is public.
  "/api/internal/vps-health", // The daemon VPS's reporter (BEA scripts/ops/vps_health_report.py, systemd oasis-vps-health.timer) -> the live health of its Telegram bridge and inbox sweep. Authenticates INSIDE with an HMAC over "<timestamp>.<raw body>", a 5-minute window and the Worker's CRON_SECRET (lib/automations/vps-health.ts), and answers 503 when the secret is unset. The VPS holds no session cookie: without this entry middleware 401s before the signature check and the panel never sees the VPS. Only this exact path is public.
  "/api/internal/vps-control", // The daemon VPS's switch applier (BEA scripts/ops/vps_unit_control.py, root oasis-unit-control.timer) -> reports what it applied and fetches CC's on/off switches for its workers. Same HMAC as vps-health (CRON_SECRET, "<timestamp>.<raw body>", 5-minute window), checked INSIDE the route (lib/automations/vps-unit-control.ts), 503 when the secret is unset. The VPS holds no session cookie: without this entry middleware 401s before the signature check and no switch ever reaches the server. Only this exact path is public.
  "/api/calendar/feed/", // A person's Schedule as a read-only iCalendar subscription for their phone (app/api/calendar/feed/[token]/route.ts). A phone's calendar (iPhone "Add Subscribed Calendar", ICSx5, Google "From URL") sends no session cookie, so the secret in the path IS the credential: 32 random bytes, matched by hash, revocable and rotatable from the Schedule's settings (lib/calendar/feed-tokens.ts). The route is GET-only, answers the same bare 404 for an unknown, revoked or malformed secret and while OASIS_CALENDAR_FEED is off. Trailing slash: only the feed's sub-paths; /api/calendar itself and the session-gated /api/calendar/feed-token stay gated.
  "/api/internal/booking/", // The Instagram DM setter on CC's PC (BEA scripts/lib/occ_booking_client.py) -> slots, offers, book. Each route authenticates INSIDE with an HMAC over "<timestamp>.<raw body>", a 5-minute window and BOOKING_AGENT_SECRET_BEA (lib/booking/agent-auth.ts), and answers 503 when the secret is unset. The setter holds no session cookie: without this entry middleware 401s before the signature check and no Instagram call is ever booked. Only this prefix, with its slash, is public.
  "/api/internal/extraction-doc-url", // VPS extraction daemon → asks for a short-lived URL for the ONE document its job references, because that box holds no R2 credential. HMAC (OASIS_OUTBOUND_HMAC_SECRET) gated INSIDE the route, no session — same rule as its sibling apply-extraction above. Missing this entry makes the route 401 here before the signature check, leaving every dropped application unreadable. Caught by Codex review 2026-08-26 AFTER the route shipped in #321 — the second time this exact omission has broken a machine-to-machine endpoint, so tests/middleware-prefix.test.ts now pins all three internal paths.
  // /api/event-feed removed from public allowlist 2026-05-18 (Codex
  // pass 4): payloads carry record IDs / lead context / command
  // summaries — not safe for unauthenticated callers. Route now
  // requires a session.
  // /api/quests removed from public allowlist 2026-09-28 (P0-6): it served
  // CC's ACTIVE_TASKS mirror (oasis_quests) to the whole internet. The route
  // now requires a platform-operator session.
  "/api/track",            // Email-open tracking pixel (Phase 19 SunBiz CRM, 2026-05-17). Must be public — mail clients fetch the pixel without a session. Route resolves tenant_id by lookup against the interaction row (never trusts the URL parameter) and always returns a 1x1 GIF, so 401-gating it would silently break every operator's open-rate tracking. Migration 050 dedupes by (outbound_message_id, ip_hash) so a known reservation_id can't be replayed to inflate row counts.
  "/api/health",           // Liveness probe — Docker healthcheck, the desktop wizard's "dashboard reachable?" check, any external uptime monitor. Public callers get build info only; the per-secret presence map is added for a verified platform operator session alone (gated inside the route). 401-gating it would silently break health monitoring across the deploy.
  // /api/forms is intentionally NOT a public prefix — /api/forms (list),
  // /api/forms/[id] (CRUD), and /api/forms/[id]/mint-link are all
  // admin-only (session-authed). The two PUBLIC form endpoints below
  // are listed explicitly so middleware passes them through while
  // keeping the admin routes session-gated. Both authenticate via an
  // HMAC-signed token in the request body (NOT a session cookie) so
  // prospects can fill out the personalized form without an OASIS
  // account. Without these allowlist entries the entire public
  // application-form flow returns 401 — every inbound SunBiz lead
  // gets a broken form.
  "/api/forms/submit",     // POST per-step → inserts form_submissions row + maybe stage-transitions the lead.
  "/api/forms/booking",    // POST lead-token-gated public AI-audit booking; creates the verified Google Meet + CRM transition.
  "/api/forms/booking/availability", // POST lead-token-gated live founder availability for the inline audit calendar.
  "/api/forms/booking/slots", // GET token-free open times of an OASIS booking form, so /book can lead with the calendar. Start instants only (no person, no host, no reason a time is closed); rate-capped per address. Already covered by the /api/forms/booking prefix; listed so the reason is written down.
  "/api/forms/submit-failure", // POST browser beacon when a public submit fails (platform 413s / crashes the server never saw). Dead-letters the merchant's contact fields + pages sunbiz-ops. MUST be its own entry — matchesPathPrefix needs prefix+"/", so "/api/forms/submit" cannot cover the "-failure" suffix (same rule as provision-cli). Rate-limited + size-capped inside the route.
  "/api/forms/upload-url", // POST HMAC-token file upload signer for public form direct-to-Storage uploads.
  "/api/forms/view",       // POST on form-page mount → records form_views + fires viewed_application drip.
  "/api/forms/address-autocomplete", // GET ?q=… → server-side address-autocomplete proxy for the public form. Public (the personalized form isn't session-authed) and IP rate-limited; returns only formatted-address strings, never provider keys (those stay server-side). See app/api/forms/address-autocomplete/route.ts.
  "/api/checkout/session", // Public Stripe Checkout creator. Same-origin, byte-capped, rate-limited, and resolves every amount from the server catalogue before using the Worker-held Stripe key.
  "/api/client-errors",    // POST browser-crash report (app/error.tsx, app/global-error.tsx, components/ClientErrorReporter.tsx). Same rules as /api/perf/vitals below: sent from pages with no session (login, a public form), so it must not 401 here; the route self-gates on same-origin, a byte cap, a strict schema and a rate cap, and takes tenant/user from the session only. Exact path only.
  "/api/perf/vitals",      // POST web-vitals beacon. The MERCHANT'S browser sends this from the public form, where no session exists, so middleware answered 401 and every merchant filling in an application collected console errors on a funding form — measured live 2026-09-14. The route is built to be a public surface and defends itself fail-closed BEFORE reading anything: same-origin gate on Origin/Referer vs Host (403, and false when any of them is missing or unparseable), a 1 KB cap enforced through a byte-limited reader rather than after buffering, an allowlisted key/metric/rating schema, and a per-instance 600/min cap that answers 204 so a flooder learns nothing. It is log-only — no database write, no PII, nothing echoed back. Same rule as the internal HMAC routes above: the route owns its own auth, so middleware must let it reach it.
  "/api/offer-page/",      // Offer pages' two public endpoints, called from a visitor's browser on an offer page (no session): POST /api/offer-page/video signs a Library video on tap, GET /api/offer-page/captions serves its captions same-origin. Each refuses everything but a ref in the PUBLISHED copy of a live offer page on an enabled form, resolving to its own workspace's asset (one 404 for every refusal); video is same-origin, 1 KB capped and rate-capped per address. Trailing slash: covers exactly the /api/offer-page/* sub-paths, never /api/offer-pages or the session-gated /api/forms/[id]/offer routes.
  "/api/tenant-assets/",   // A workspace's uploaded logo (and an offer page's thumbnail), streamed from the object store by GET /api/tenant-assets/<tenant>/<file>. Public pages (/f/ below) draw it for visitors with no session, so it MUST be public or every public logo is a broken image. The route serves only images in the public tenant-assets prefix (lib/tenant/tenant-asset-response.ts: fixed prefix, strict path, sniffed raster types, size cap, rate cap), never another prefix of the private bucket. Trailing slash: only its sub-paths.
  "/f",                    // Exactly /f: app/f/page.tsx shows the public not-found page. The "/f/" entry below cannot match it (matchesPathPrefix("/f", "/f/") is false). Never matches /forms.
  "/f/",                   // Public prospect-facing form pages. Two shapes: /f/<tenant>/<form>/<lead_token> (personalized, HMAC-signed via Solara mint) and /f/<tenant>/<form> (anonymous share — server creates a fresh lead on submit). Both must be reachable without a session cookie or every inbound form return 401 — verified failure mode 2026-05-18 (CC opened a copied link in incognito and landed on /login).
  "/api/offer-events",     // V5a funnel-tracking beacon (HANDOVER section 5), sent with navigator.sendBeacon from every public offer page and public form — no session exists for that caller. Resolves tenant_id/form_id itself (resolvePublicForm) and answers 204 regardless of outcome (see the route's own comment: a bad shape, an unknown/disabled form and a successful write all look identical to this caller). MUST be public or every funnel event 401s before the route can even fail quiet.
  "/go/community",         // The "save basin" redirect (HANDOVER section 1.3): where an offer page's free-community link sends a visitor who may never have an account. Resolves the destination from server config only (lib/offers/community-link.ts), never the query string — not an open redirect. MUST be public or the one route meant for a signed-out visitor meets a login wall instead of Telegram.
  "/book",                 // The OASIS booking link (app/book/page.tsx, CC 2026-10-16): a prospect with no account picks a time and books a Google Meet. MUST be public or the link every form, offer page and DM points to meets "Sign in". Exact path and its sub-paths only; /booking and /book-admin stay gated.
  "/meet",                 // Oasis Meet rooms (app/meet/[code]/page.tsx, CC 2026-10-17): a guest with no account opens the link a host sent and joins the call. MUST be public or every meeting link meets "Sign in". The page holds no data of its own: everything after its first screen comes from /api/meet/<code>/*, which checks a participant token or the host's session on every call. Exact path and its sub-paths; /meetings and /api/calendar/meet (the host's panel) stay gated.
  "/api/meet/",            // Oasis Meet's room API (join, state, the SFU proxy, leave, a host's remove/end; lib/meet/handlers.ts). Every route authenticates itself: join needs nothing but a name and the recording tick, every other call a participant token in an HttpOnly cookie scoped to the room's path and re-read against the participant row (lib/meet/access.ts), and a host action the host's session. Same-origin, byte-capped and rate-capped per address and per room. Trailing slash: only /api/meet/* sub-paths.
  "/vsl",                  // The one short link ads and bios use. A route handler, so unlike a next.config.js redirect it runs AFTER this middleware: MUST be public or an ad click is sent to "Sign in". 302s to the router form when live, else to the AI audit (app/vsl/route.ts). Destination is one of two fixed internal paths, never request input.
  "/link-expired",         // Where /api/track/click sends a click it cannot attribute (an unsigned link, a tracking id that matches nothing). The visitor is a recipient of someone's email, usually with no account, so the page says what happened and belongs to no company. MUST be public or that visitor is sent to "Sign in to Command Center" for a product they do not use (U1-18). Exact path; full-bleed in lib/os/full-bleed.ts.
  "/your-audit/",          // A client's private Free AI Audit (app/your-audit/[token]/page.tsx) and its thank-you page after Stripe. The 32-byte token IS the auth boundary (sha256 looked up against ai_audit_share_links.token_sha256, lib/ai-audit/link.ts); missing, expired and revoked links get one generic page. MUST be public: the client has no OASIS account. noindex/no-referrer/no-store come from next.config.js. Trailing slash: only its sub-paths.
  "/audit-print/",         // The print view the Mac runner turns into the audit's PDF (app/audit-print/[versionId]). Refuses everything without a 15-minute HMAC signature over tenant, version and expiry (lib/ai-audit/link.ts verifyRenderSignature). No session exists for the runner's headless browser.
  "/api/your-audit/",      // The private audit page's own endpoints: POST pay (opens or reuses one Stripe Checkout Session, same-origin and rate-capped), GET pdf (the stored PDF), POST viewed (the page's visibility beacon). Each re-resolves the token itself and answers one generic 404 for every bad link.
  "/sign/",                // Public e-signature signing page (/sign/<token>). The 32-byte token IS the auth boundary (sha256 looked up against esign_signers.token_sha256) — no session cookie exists for a signer, who may never have an OASIS account. MUST be public or every emailed signing link 401s before the page can even validate the token (same failure mode as /f/ above).
  "/api/sign/",            // Companion API for /sign/ — GET validates the token + returns the source PDF, POST records the signature/decline. Self-authenticates INSIDE the route via sha256(token) match (lib/esign/resolve-signing-session.ts); fails closed with one generic error shape on any bad/expired/consumed token (no enumeration oracle). MUST be public for the same reason as /api/forms/submit.

  "/api/cron",
  "/api/agents/operator-email/connect-imap", // operator mailbox connect (app-password). Self-authenticates INSIDE the route: Bearer SCAN_TRIGGER_SECRET (admin seed) OR the operator's own session. MUST be public or the admin-seed bearer path 401s here before its own auth runs (verified 2026-07: returned {ok:false,error:unauthorized}). Session self-serve still works either way. Runs IMAP+SMTP verify before storing; password never returned.
  "/api/cold-sending/",    // COLD/marketing sending pool (separate domains). Both sub-routes (/mailboxes, /blast) self-authenticate INSIDE: Bearer SCAN_TRIGGER_SECRET (admin/automation seed) OR a signed-in ADMIN session. MUST be public or the bearer-seed path 401s before its own auth runs (same failure mode as connect-imap). Trailing slash → covers every /api/cold-sending/* sub-path.
  "/api/ingest/",          // machine ingest for n8n client automations — the Turso repoint target for automation_logs. Self-authenticates with a timing-safe X-Ingest-Secret compare INSIDE the route (no session exists for an n8n HTTP node), so the prefix must be public or every client-automation log write 401s before reaching its own check.
  "/api/webhooks/",        // inbound provider webhooks — Kixie / TextTorrent / Twilio (and future). Each route self-authenticates via a timing-safe HMAC signature check INSIDE the route, so the prefix is public. Trailing slash → matchesPathPrefix covers every /api/webhooks/* sub-path. MUST be public or registered Kixie/TT/Twilio callbacks 401 before their signature verification runs. (A singular "/api/webhook" entry sat beside this with no route under it; removed 2026-10-20, as anything added there later would have been public by default.)
  "/api/ledger/ingest",    // Business Ledger ingest for the Python harnesses (BEA, Maven, Atlas). Self-authenticates INSIDE the route with a per-producer HMAC over "<timestamp>.<raw body>" and a 5-minute window (lib/ledger/ingest.ts); no harness holds a session cookie, so without this entry every producer 401s here before its signature is checked. Exact path only: any future /api/ledger/* read route stays session-gated.
  "/api/skills/checkin/", // Skills Training machine check-in (poll/skills/changes/report). The PC holds a per-computer key (skc_<id>_<secret>), not a session cookie; each route authenticates INSIDE itself (lib/skills/machine-auth.ts, constant-time hash compare) before reading the body. Trailing slash so only the check-in sub-path is public — /api/skills/computers, /api/skills/changes (admin create) and /api/skills/overview stay session-gated for Adon.
  "/api/mcp",              // The OASIS MCP server (lib/mcp/server.ts): department agents running as CLIs on the operator's PC call it with a 60-minute signed bearer (omcp1.*), never a session cookie. The route refuses any request with a browser Origin header, requires and verifies the bearer, and re-checks the member's seat on every tools call. MUST be public or the cookie gate answers the CLI with a login redirect before the bearer is read. Nothing else lives under /api/mcp.
  "/_next",
  "/favicon",
];

/** Marks the "/" -> "/home" internal rewrite; see isInternalHomeRewrite. */
const HOME_REWRITE_HEADER = "x-oasis-home-rewrite";

// Unauthed "/" is REWRITTEN (not redirected) to the marketing home, so
// oasisai.work stays the canonical URL for the brand apex in the address
// bar, in shares, and in search. See lib/marketing/routes.ts for why "/"
// itself can never be added to PUBLIC_PATH_PREFIXES.

// Public static-asset extensions. Anything served from /public with one of
// these suffixes is allowed without auth — brand assets MUST be reachable
// anonymously. ".sh" and ".ps1" were here for the install one-liners until
// 2026-09-29; those are operator-gated routes now, listed by exact path above,
// so a blanket extension rule would only make the next *.sh route public.
const PUBLIC_FILE_EXTENSIONS = [
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",  // images
  ".txt", ".webmanifest", ".xml", ".json",    // robots / manifests
  ".woff", ".woff2", ".ttf",                  // fonts
];

/**
 * The folders under public/. An extension makes a path public only at the root
 * (/robots.txt, /sitemap.xml, /favicon.ico; app/ has no root-level dynamic route
 * an extension could reach) or inside one of these. Until 2026-10-20 any path
 * with one of those endings skipped the session gate, /api/** included, so a
 * future /api/leads/[id] reached as /api/leads/x.json would have answered with
 * no session (2026-10-19 audit; every route checked its own session, so nothing
 * leaked). tests/middleware-public-files.test.ts keeps this list equal to the
 * real folders and proves every file under public/ is still served.
 */
export const PUBLIC_ASSET_DIRS: readonly string[] = ["brand", "connectors", "oasis-loop"];

function isPublicFile(lowerPath: string): boolean {
  if (!PUBLIC_FILE_EXTENSIONS.some((ext) => lowerPath.endsWith(ext))) return false;
  const segments = lowerPath.split("/").filter(Boolean);
  return segments.length === 1 || PUBLIC_ASSET_DIRS.includes(segments[0]);
}

/**
 * Match `pathname` against the prefix set.
 *
 * IMPORTANT: a naive `pathname.startsWith(prefix)` over-matches. The
 * 2026-05-21 audit caught `"/api/cron"` letting `/api/cron-jobs/*`
 * through because "cron-jobs" starts with "cron". The route's own
 * resolveTenantId() check still 401'd unauthenticated callers, but
 * the middleware-level defence-in-depth was silently disabled for
 * every cron-jobs sub-path. The matcher now requires either an exact
 * match OR the prefix followed by `/`, so `"/api/cron"` matches
 * `/api/cron` and `/api/cron/whatever` but NOT `/api/cron-jobs`.
 *
 * Prefixes that intentionally end in `/` (like `/f/`) keep working —
 * the exact-match case still hits and the prefix+`/` case is identical
 * to the original startsWith for those entries.
 */
/**
 * Next's generated metadata image routes: /opengraph-image-pwu6ef,
 * /twitter-image-a1b2c3, /icon, /apple-icon. The build appends a content
 * hash and emits NO file extension, so neither matcher above catches them —
 * matchesPathPrefix needs an exact match or prefix + "/", and
 * PUBLIC_FILE_EXTENSIONS keys off a suffix.
 *
 * They must be public. LinkedIn, Slack, iMessage and every other unfurler
 * fetches the image URL directly with no session, so while these were gated
 * the homepage's share card 307'd to /login and rendered as a login page in
 * every preview. Caught by fetching the image on production rather than
 * trusting that the og:image meta tag being present meant it resolved.
 *
 * Anchored so it cannot over-match: "icon" matches /icon, /icon-abc123 and
 * /icon.png, but not /icons or /iconography.
 */
const METADATA_IMAGE_ROUTE =
  /^\/(opengraph-image|twitter-image|icon|apple-icon)(-[A-Za-z0-9]+)?(\.[a-z0-9]+)?$/;

/**
 * A department run's PRODUCER door: the paired computer's bridge posts a run's
 * events to /api/os/runs/<id>/events (lib/os/runs/producer.ts). The bridge holds
 * no session cookie; the route authenticates it INSIDE with a run-scoped HMAC
 * credential (lib/os/runs/producer-auth.ts) and answers 503 when no signing key
 * is set. Without this entry middleware 401s before the credential is read and
 * a bridge-produced run never receives an event. Anchored to the exact path,
 * so /api/os/runs (send a message) and /api/os/runs/<id>/stream (follow a run)
 * stay behind the session.
 */
const RUN_PRODUCER_ROUTE = /^\/api\/os\/runs\/[A-Za-z0-9-]{8,64}\/events$/;

export function isPublic(pathname: string): boolean {
  // /onboarding is the public seven-day application page. Its existing
  // /onboarding/wizard and /onboarding/welcome children remain authenticated
  // setup flows even though matchesPathPrefix normally includes descendants.
  if (pathname.startsWith("/onboarding/")) return false;
  if (PUBLIC_PATH_PREFIXES.some((p) => matchesPathPrefix(pathname, p))) return true;
  if (METADATA_IMAGE_ROUTE.test(pathname)) return true;
  if (RUN_PRODUCER_ROUTE.test(pathname)) return true;
  return isPublicFile(pathname.toLowerCase());
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Routes folded into bigger surfaces. The OASIS OS moves live in
  // lib/os/redirects.ts (pure, so tests/os-redirects.test.ts can prove every
  // target is a real route). /feed no longer redirects to /operations: Feed is
  // a Team page again. /integrations now lands on Settings › Connections.
  const REDIRECT_MAP: Record<string, string> = {
    ...OS_REDIRECTS,
    // The marketing home is a real route so the rewrite below has
    // something to resolve to, which also makes it directly reachable —
    // two URLs serving one page. Collapse it here so "/" is the only
    // address that page ever has. Safe against a loop: Next does not
    // re-run middleware on an internal rewrite, so the "/" -> "/home"
    // rewrite further down never re-enters this map.
    [MARKETING_HOME_PATH]: "/",
  };
  // The "/" -> "/home" rewrite below marks its request. Next's own server does
  // not re-run middleware on an internal rewrite, but the standalone Node
  // server (next start / Docker self-host) does, and without this check the
  // rewritten /home request hit the /home -> "/" redirect above and looped
  // forever for every anonymous visitor (2026-09-30 audit,
  // standalone-anon-root-loop). A browser that sends the header itself only
  // gets the public marketing page at /home, which is what /home is.
  const isInternalHomeRewrite =
    pathname === MARKETING_HOME_PATH && req.headers.get(HOME_REWRITE_HEADER) === "1";
  if (pathname in REDIRECT_MAP && !isInternalHomeRewrite) {
    return NextResponse.redirect(new URL(REDIRECT_MAP[pathname], req.url));
  }
  // The AI Team's old builder and teammate-chat URLs are NOT moved here: who
  // moves depends on the viewer, which this edge check cannot read. The old
  // pages move the viewers the OS routes serve (lib/os/redirects.ts
  // OS_VIEWER_MOVES).

  // Pass pathname through as a header so the root layout can decide whether
  // to render the dashboard shell vs full-bleed (marketing/auth) chrome.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-pathname", pathname);
  // How this request was asked for (document, client navigation, prefetch),
  // decided here because Next strips its RSC headers from what pages read
  // (lib/perf/nav-kind.ts). Timing logs only; nothing authorizes on it.
  const navKind = navKindFromRequestHeaders(req.headers);
  requestHeaders.set(NAV_KIND_HEADER, navKind);

  const isHome = pathname === "/" || pathname === "";

  /**
   * Serve the marketing home in place at "/".
   *
   * A rewrite, not a redirect: the brand apex should not bounce visitors
   * to a sub-path, and search engines should index "/". x-pathname is
   * re-stamped because the root layout keys its full-bleed decision off
   * that header — left as "/", the layout falls through to the dashboard
   * branch, wraps the marketing page in an operator sidebar, and runs a
   * full profile + tenant-manifest resolution for someone with no account.
   */
  const rewriteMarketingHome = () => {
    const rewriteHeaders = new Headers(req.headers);
    rewriteHeaders.set("x-pathname", MARKETING_HOME_PATH);
    rewriteHeaders.set(HOME_REWRITE_HEADER, "1");
    return NextResponse.rewrite(new URL(MARKETING_HOME_PATH, req.url), {
      request: { headers: rewriteHeaders },
    });
  };

  // Always allow public paths
  if (isPublic(pathname)) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // Turso auth mode: session = our HMAC cookie, verified inline (Edge-safe Web
  // Crypto, no Supabase round trip). Unset the env var and the Supabase path
  // below is byte-identical — that is the rollback.
  if (process.env.EMPIRE_AUTH_BACKEND === "turso" && process.env.AUTH_SESSION_SECRET) {
    const token = req.cookies.get("oasis_session")?.value;
    const session = await verifySessionEdge(token, process.env.AUTH_SESSION_SECRET);
    if (session) {
      // Onboarding gate, Turso branch (2026-09-30). The decision was made when
      // this cookie was minted (lib/onboarding-claim.ts) and rides in it as
      // `onb`, so there is no database call here. Before this the Turso branch
      // let every page through: a workspace owner whose workspace was not set
      // up, or an invitee whose join failed, landed on screens that could not
      // work for them. A cookie with no claim (minted before this change) is
      // never redirected. Page requests only; /api/* and /onboarding/* pass.
      const destination = destinationForClaim(session.onb);
      if (destination && onboardingGateApplies(pathname)) {
        return NextResponse.redirect(new URL(destination, req.url));
      }
      return NextResponse.next({ request: { headers: requestHeaders } });
    }
    // Same rule the Supabase branch below applies, and for the same reason:
    // an /api/* caller doing response.json() on a 307 redirect to an HTML login
    // page gets a parse error, not an auth error. Turso mode was redirecting
    // API requests — caught by executing the routes rather than reading them.
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    if (isHome) return rewriteMarketingHome();
    const redirect = new URL("/login", req.url);
    redirect.searchParams.set("next", pathname);
    return NextResponse.redirect(redirect);
  }

  const url = process.env.BRAVO_SUPABASE_URL;
  const anon =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.BRAVO_SUPABASE_ANON_KEY;
  // If env not configured (preview/local), let it through — page-level guards still run.
  //
  // Except "/". Without Supabase credentials nobody CAN be authenticated,
  // so a request to the brand apex is definitionally an anonymous visit and
  // belongs on the marketing home. Falling through instead renders the
  // operator dashboard, which immediately throws on its first service-role
  // query — i.e. a missing env var takes down the homepage rather than just
  // the app behind it. (Caught on a local dev box with no .env.local,
  // 2026-07-31; the same branch runs on any preview deploy missing config.)
  if (!url || !anon) {
    if (isHome) return rewriteMarketingHome();
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // Canonical @supabase/ssr cookie-sync pattern.
  //
  // When auth.getUser() below detects an expired access token, it refreshes
  // it and asks us to persist the new cookie. We MUST write the refreshed
  // cookie to BOTH (a) the request stream — so downstream Server Components
  // reading cookies() inside this same request see the fresh token — AND
  // (b) the response — so the browser receives the new cookie for the next
  // request. Writing only to the response leaves Server Components reading
  // the stale expired token; their own auth.getUser() then returns null
  // and the page redirects to /login even though middleware just
  // successfully refreshed the session.
  //
  // Verified failure mode 2026-05-24 — /t/sun/applications click on an
  // active SunBiz session bounced to /login because the page-level
  // requireTenantPreviewAccess() saw the stale cookie after middleware
  // refreshed.
  //
  // Subtle: rebuild requestHeaders from req.headers AFTER the cookie
  // mutation. `requestHeaders` from line 114 was snapshotted before this
  // refresh fired, so reusing it would forward the original (now stale)
  // Cookie header to Server Components even though req.cookies.set
  // already updated the live req.headers Cookie value. Codex review
  // caught this in the first iteration of the fix.
  let res = NextResponse.next({ request: { headers: requestHeaders } });
  const supa = createServerClient(url, anon, {
    cookies: {
      getAll() {
        return req.cookies.getAll();
      },
      setAll(toSet) {
        toSet.forEach(({ name, value }) => req.cookies.set(name, value));
        const refreshedHeaders = new Headers(req.headers);
        refreshedHeaders.set("x-pathname", pathname);
        refreshedHeaders.set(NAV_KIND_HEADER, navKind);
        res = NextResponse.next({ request: { headers: refreshedHeaders } });
        toSet.forEach(({ name, value, options }) =>
          res.cookies.set({ name, value, ...options })
        );
      },
    },
  });

  const { data, error } = await supa.auth.getUser();

  // Cross-tenant view leak hardening (2026-05-16):
  //
  // The `oasis_demo_client_profile` cookie was originally a Sun Biz pitch
  // surface — anonymous prospects hitting /demo/sun get the SunBiz shell
  // for 8 hours. Failure mode: an authenticated operator who once touched
  // /demo/sun came back signed in, and the stale cookie hijacked their
  // shell into SunBiz for the remaining cookie TTL even though their auth
  // was their real OASIS account (RLS still protected the data; only the
  // chrome was wrong, but it routed `/api/sms/send` etc. as SunBiz which
  // is a real integrity hazard).
  //
  // Rule: an authenticated user gets the cookie cleared on the response,
  // on every path. /demo/sun was exempted while it was the anonymous
  // preview; it is a 404 since 2026-09-29 (F0 containment), so the
  // exemption went with it. The layout has a defense-in-depth
  // copy of this rule for the page render, but the middleware clear is
  // the durable one — Server Component cookie writes silently no-op in
  // some Next 15 contexts, so the layout-side clear can't be relied on.
  if (
    !error &&
    data.user &&
    req.cookies.get("oasis_demo_client_profile")?.value
  ) {
    res.cookies.set("oasis_demo_client_profile", "", {
      maxAge: 0,
      path: "/",
    });
  }

  if (error || !data.user) {
    // For /api/* requests return 401 JSON so client fetch() sees a real
    // error (not an HTML redirect that breaks .json()). For pages,
    // redirect to /login.
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { ok: false, error: "unauthorized" },
        { status: 401 }
      );
    }
    // Unauthenticated visitor at the brand apex → the marketing site.
    if (isHome) return rewriteMarketingHome();
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Onboarding gate: if the user signed up but never finished the wizard
  // (closed the tab between /signup and /onboarding's "Finish" button),
  // force-route them back to /onboarding for any non-API page request.
  //
  // Performance: a per-request DB query through the user-JWT supa client
  // adds ~30-80ms to every page load. Optimization: cache the "onboarded"
  // decision in an HttpOnly cookie. First page load after sign-in still
  // hits DB; every subsequent load is cookie-only. If the user clears
  // cookies, the next page hits DB and re-sets the cookie.
  //
  // The cookie value is non-sensitive — it's purely a UX redirect gate.
  // A spoofed cookie just lets the user bypass /onboarding (no security
  // impact). HttpOnly + SameSite=Lax keeps casual JS / cross-site reads
  // out, even though there's no real secret to protect here.
  //
  // Exempted paths:
  //   - /onboarding itself (and sub-paths) — the wizard's destination
  //   - /api/* — the wizard's own writes (PATCH /api/profile etc) must
  //     not get bounced
  //   - public path set (handled above by isPublic)
  //
  // Failures fall through silently: a broken gate is worse than a missed
  // redirect.
  const ONBOARDED_COOKIE = "oasis_onboarded";
  const onboardedHint = req.cookies.get(ONBOARDED_COOKIE)?.value;
  const checkOnboarding =
    !pathname.startsWith("/api/") &&
    pathname !== "/onboarding" &&
    !pathname.startsWith("/onboarding/") &&
    onboardedHint !== "1";

  if (checkOnboarding) {
    try {
      const { data: profile } = await supa
        .from("user_profiles")
        .select("onboarding_completed_at, invited_by, tenant_id")
        .eq("auth_user_id", data.user.id)
        .maybeSingle();
      // Gate decision is centralised in lib/onboarding-gate.ts so it's
      // testable in isolation. Returns the redirect path or null.
      const redirectPath = shouldRedirectToOnboarding(profile);
      if (redirectPath) {
        return NextResponse.redirect(new URL(redirectPath, req.url));
      }
      if (profile && profile.onboarding_completed_at) {
        // Cache the decision so subsequent page loads skip the DB query.
        // 30-day TTL is plenty — the only thing that invalidates it is
        // the user explicitly resetting their profile, which would also
        // require them to re-onboard. Path=/ so every route sees it.
        res.cookies.set(ONBOARDED_COOKIE, "1", {
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          maxAge: 60 * 60 * 24 * 30,
          path: "/",
        });
      }
    } catch {
      // If the profile query fails (transient DB), let the page render —
      // page-level guards still run and the worst case is the user sees
      // an empty dashboard instead of being trapped on /onboarding.
    }
  }

  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
