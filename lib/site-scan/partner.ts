/**
 * lib/site-scan/partner.ts — a partner site that offers the free scan on its own pages.
 *
 * Kelly McKenna Consulting (CC, 2026-11-30: "give that system the scanner inside of my mom's
 * website") runs the same scan, drawn in her site's design. Her server starts a scan with
 * POST /api/scan through a Cloudflare service binding, sending three headers:
 *
 *   x-scan-partner            the partner's slug ("kelly")
 *   x-scan-partner-key        the partner's shared key (Worker secret SCAN_PARTNER_KEY_<SLUG>)
 *   x-scan-partner-client-ip  the visitor's address, as the partner's edge saw it
 *
 * A request whose key matches is a verified partner: it skips the browser same-origin check (the
 * partner's own route makes that check for its pages) and is rate-limited by the visitor's
 * address it forwards. Without the key the forwarded address is never believed, so a visitor
 * cannot choose their own rate bucket. The read, the live feed and the report are this engine's;
 * every other route a partner page calls (GET /api/scan/:id, its stream, its pictures) is public.
 */

type HeaderReader = { get(name: string): string | null };

export const SCAN_PARTNERS = {
  kelly: { label: "Kelly McKenna Consulting", keyEnv: "SCAN_PARTNER_KEY_KELLY" },
} as const;

export type ScanPartnerSlug = keyof typeof SCAN_PARTNERS;
export type VerifiedPartner = { slug: ScanPartnerSlug; label: string; clientIp: string };

export const PARTNER_HEADER = "x-scan-partner";
export const PARTNER_KEY_HEADER = "x-scan-partner-key";
export const PARTNER_CLIENT_IP_HEADER = "x-scan-partner-client-ip";

/** A shared key shorter than this is treated as unset: a typo'd secret must not open the door. */
export const MIN_PARTNER_KEY_LENGTH = 32;

function sameSecret(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}

/** An IPv4 or IPv6 address as an edge writes it; anything else is no address at all. */
function addressOrUnknown(value: string | null): string {
  const v = (value ?? "").trim();
  return v.length > 0 && v.length <= 45 && /^[0-9A-Fa-f:.]+$/.test(v) && /[0-9]/.test(v) ? v : "unknown";
}

/** The partner a request comes from, verified by its key; null for every other request. */
export function verifiedPartner(headers: HeaderReader, env: Record<string, string | undefined> = process.env): VerifiedPartner | null {
  const slug = (headers.get(PARTNER_HEADER) ?? "").trim().toLowerCase();
  if (!slug || !Object.prototype.hasOwnProperty.call(SCAN_PARTNERS, slug)) return null;
  const partner = SCAN_PARTNERS[slug as ScanPartnerSlug];
  const expected = (env[partner.keyEnv] ?? "").trim();
  if (expected.length < MIN_PARTNER_KEY_LENGTH) return null;
  if (!sameSecret((headers.get(PARTNER_KEY_HEADER) ?? "").trim(), expected)) return null;
  return { slug: slug as ScanPartnerSlug, label: partner.label, clientIp: addressOrUnknown(headers.get(PARTNER_CLIENT_IP_HEADER)) };
}
