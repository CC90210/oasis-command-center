/**
 * Marketing route registry — the single list that middleware.ts and
 * app/layout.tsx both read.
 *
 * These two files have to agree or the site breaks in one of two silent ways:
 *   - missing from middleware  -> the page 401s / bounces to /login
 *   - missing from the layout  -> the page renders INSIDE the operator
 *     sidebar shell, and the root layout does a full Supabase profile +
 *     tenant-manifest resolution for an anonymous visitor
 * Neither failure throws. Keeping one exported array is what stops them
 * drifting apart the next time a page is added.
 *
 * NOTE ON "/": the marketing home is NOT listed here. `matchesPathPrefix`
 * treats a trailing-slash prefix as a plain `startsWith`, so the literal
 * "/" would match every path in the app and make the entire dashboard
 * public. Instead middleware REWRITES an anonymous "/" to "/home" (which
 * IS listed) and stamps x-pathname accordingly. The URL bar still reads
 * "/"; the layout and the auth gate both see "/home".
 */

import { resolveBookingUrl } from "@/lib/booking-link";
import { OASIS_SUPPORT_EMAIL } from "@/lib/legal/constants";

/** Where an anonymous "/" is rewritten to. Never redirect — a redirect
 *  would move the brand apex to /home in the address bar and in search. */
/**
 * SHELL_BOUNDARY_NOTE — why some internal links are <a> and not <Link>.
 *
 * app/layout.tsx decides the whole page shell (operator sidebar + tenant
 * manifest, or bare full-bleed marketing) from `isFullBleed`, computed from
 * headers() in a SERVER component. Next does not re-render a root layout on a
 * client-side (soft) navigation, so that decision FREEZES at whatever page was
 * hard-loaded. A <Link> that crosses the boundary therefore renders the new page
 * inside the previous page's shell.
 *
 * CC, 2026-08-14: "when I search for OasisAI.Work/contact and then click the
 * OASIS AI logo, it takes me to a page that's super zoomed in and looks warped.
 * I have to refresh the page again, and then it zooms out and I can see the
 * navigation bar on the left." That is the dashboard rendering with no sidebar,
 * because the frozen shell still thinks it is showing marketing.
 *
 * Every other marketing link is safe because its target is ALSO full-bleed
 * (/fleet, /work, /about, /contact, /privacy, /terms, /dmca, /login). The one
 * ambiguous path is "/" — marketing for a visitor, the dashboard for a signed-in
 * operator — so links to it must hard-navigate. components/MainShell.tsx already
 * uses plain <a> for the app -> /privacy and /terms links for exactly this
 * reason; the marketing -> app direction was simply missed.
 *
 * Pinned by tests/shell-boundary.test.ts.
 */

export const SHELL_AMBIGUOUS_PATHS: readonly string[] = ["/"];

export const MARKETING_HOME_PATH = "/home";

/** Public marketing pages. Order is irrelevant; both consumers use a matcher. */
export const MARKETING_PATHS = [
  MARKETING_HOME_PATH,
  "/audit",
  "/scan", // the free AI scan: paste a domain, watch the report build (app/(marketing)/scan)
  "/fleet", // the agent fleet. NOT "/agents" — that's the auth-gated dashboard.
  "/work",
  "/command-center",
  "/pricing",
  "/onboarding",
  "/about",
  "/contact",
  // Free guides a town or business centre can link to (app/(marketing)/resources): neutral, sourced, dated.
  // Each guide is listed by itself too: the canonical helper and robots.txt name pages exactly.
  "/resources",
  "/resources/going-digital-ontario",
  // "/start" (the former /welcome entry-path page) was removed 2026-09-29 (F0
  // containment): it fed the developer install funnel (/configure, /download),
  // which cloned a repo that is now private. The page calls notFound().
] as const;

/**
 * Public legal pages. Already public + full-bleed before this change; listed
 * separately because they render from lib/legal/constants.ts and are covered
 * by tests/legal-compliance-drift.test.ts — they are re-skinned, never rewritten.
 */
export const MARKETING_LEGAL_PATHS = ["/privacy", "/terms", "/dmca"] as const;

/** Public pages that use the marketing shell but must never enter the sitemap. */
export const MARKETING_UTILITY_PATHS = ["/checkout/success"] as const;

/** Everything the marketing shell owns. */
export const ALL_MARKETING_PATHS: readonly string[] = [
  ...MARKETING_PATHS,
  ...MARKETING_LEGAL_PATHS,
  ...MARKETING_UTILITY_PATHS,
];

/**
 * Public, crawlable pages the marketing shell does NOT own.
 *
 * /download renders outside app/(marketing) and branches per viewer (release
 * links for a verified operator, a private-beta page for everyone else; see
 * tests/f0-containment.test.ts). Adding it to ALL_MARKETING_PATHS would hand it
 * the marketing shell and its full-bleed layout, which is a different page. It
 * is listed here so robots.txt and the sitemap publish it and
 * tests/robots-tiers.test.ts accepts the Allow line. Google already indexed it
 * and shows it for "oasis ai" (audit 2026-10-12, item 3); Adon chose to make it
 * a real public page rather than de-index it.
 */
export const STANDALONE_PUBLIC_PATHS = ["/download"] as const;

/** Every path a crawler may fetch as a page: robots.txt and the sitemap. */
export const ALL_PUBLIC_PATHS: readonly string[] = [
  ...MARKETING_PATHS,
  ...MARKETING_LEGAL_PATHS,
  ...STANDALONE_PUBLIC_PATHS,
];

/** Canonical origin, used for metadata/sitemap/OG absolute URLs. */
export const SITE_ORIGIN = "https://oasisai.work";

/**
 * The canonical path for a request the marketing layout is rendering, or null
 * when the path is not exactly one of the public marketing pages.
 *
 * The layout feeds this the x-pathname header, which for the home page is
 * "/home" (middleware rewrites an anonymous "/"), so the one mapping that
 * matters is /home -> "/". Anything unrecognised returns null and the layout
 * emits no canonical at all: a missing canonical costs nothing, a wrong one
 * tells Google to index a different URL. Pinned by
 * tests/marketing-canonical.test.ts.
 */
export function marketingCanonicalPath(pathname: string): string | null {
  const path = (pathname.split(/[?#]/)[0] ?? "").replace(/\/+$/, "") || "/";
  if (path === "/" || path === MARKETING_HOME_PATH) return pathname ? "/" : null;
  return [...MARKETING_PATHS, ...MARKETING_LEGAL_PATHS].includes(path as never) ? path : null;
}

/**
 * CC's booking link — the one CTA that leaves the site. MAY BE EMPTY.
 *
 * It used to fall back to a hardcoded calendar.app.google URL. That schedule
 * was deleted at some point and the site kept serving it, so "Book a call" on
 * /contact and /work sent every visitor to "Appointment not found" — verified
 * live on 2026-09-09. A default cannot promise that a resource owned outside
 * this repo still exists, so there is no default any more: callers render the
 * CTA only when there is a link, and offer email when there is not.
 *
 * Resolution lives in lib/booking-link.ts so the site, the quick email and the
 * qualified-lead email cannot drift onto different values again.
 *
 * Since 2026-12-02 the fallback is OASIS's own calendar, the /book page this
 * app serves (app/book): CC, "we've built our own calendar and meeting
 * system". Unlike the Google schedule it ships with this code, so it cannot be
 * deleted out from under the site (tests/marketing-booking-cta.test.ts). It is
 * absolute because the pipeline's quick email to a lead carries it too.
 */
export const OWN_BOOKING_URL = `${SITE_ORIGIN}/book`;

/** The booking link for an environment: a usable configured one, else OASIS's own calendar. Pure, for tests. */
export function bookingUrlFor(env: Record<string, string | undefined> = process.env): string {
  return resolveBookingUrl(env) || OWN_BOOKING_URL;
}

/** Our own page opens in the same tab; an outside calendar opens in a new one. */
export function isExternalBookingUrl(url: string): boolean {
  return !url.startsWith(`${SITE_ORIGIN}/`);
}

export const BOOKING_URL = bookingUrlFor();
export const BOOKING_URL_IS_EXTERNAL = isExternalBookingUrl(BOOKING_URL);

/**
 * The address a prospect or a client should write to: support@oasisai.work.
 *
 * Re-exported from lib/legal/constants.ts (OASIS_SUPPORT_EMAIL), never retyped,
 * so the marketing site, the error pages, the setup page, the opt-out page and
 * the legal pages cannot publish two different addresses. Until 2026-10-01 this
 * was the founder's own inbox; since support@ exists as its own Workspace user,
 * the founder's address is an identity (his login, his calendar), not a contact.
 */
export const CONTACT_EMAIL = OASIS_SUPPORT_EMAIL;

/** The live B2B qualification funnel the inline CTA form feeds. */
export const AUDIT_FUNNEL = {
  tenantSlug: "oasis-ai-cc",
  formSlug: "ai-audit",
  /** Personalized continue-URL shape: `${path}/${minted_token}`. */
  path: "/f/oasis-ai-cc/ai-audit",
} as const;
