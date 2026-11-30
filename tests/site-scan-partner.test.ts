/**
 * tests/site-scan-partner.test.ts — a partner site (lib/site-scan/partner.ts) is believed only
 * with its key: the slug alone, a wrong key, a short secret or an unknown partner is no partner,
 * and only a verified partner's forwarded visitor address is used (and only when it is one).
 * POST /api/scan uses it in place of the same-origin check and to pick the rate bucket.
 *
 * Run: node --conditions=react-server --import tsx tests/site-scan-partner.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MIN_PARTNER_KEY_LENGTH, verifiedPartner } from "@/lib/site-scan/partner";

const KEY = "k".repeat(48);
const env = { SCAN_PARTNER_KEY_KELLY: KEY };
const headers = (h: Record<string, string>) => new Headers(h);
const kelly = (extra: Record<string, string> = {}) => headers({ "x-scan-partner": "kelly", "x-scan-partner-key": KEY, ...extra });

// The right slug and key: verified, with the forwarded visitor address.
assert.deepEqual(verifiedPartner(kelly({ "x-scan-partner-client-ip": "203.0.113.9" }), env), {
  slug: "kelly",
  label: "Kelly McKenna Consulting",
  clientIp: "203.0.113.9",
});
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "2001:db8::1" }), env)?.clientIp, "2001:db8::1");
// The slug's case and surrounding space do not matter.
assert.equal(verifiedPartner(headers({ "x-scan-partner": " Kelly ", "x-scan-partner-key": KEY }), env)?.slug, "kelly");

// A missing or malformed forwarded address is "unknown", never a header's free text.
assert.equal(verifiedPartner(kelly(), env)?.clientIp, "unknown");
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "evil, 1.2.3.4" }), env)?.clientIp, "unknown");
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "::" }), env)?.clientIp, "unknown");
// The address must be one, not just look like one (CodeRabbit on #830).
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "203.0.113.999" }), env)?.clientIp, "unknown");
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "1.2.3" }), env)?.clientIp, "unknown");
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "2001:::1" }), env)?.clientIp, "unknown");
assert.equal(verifiedPartner(kelly({ "x-scan-partner-client-ip": "::ffff:203.0.113.9" }), env)?.clientIp, "::ffff:203.0.113.9");

// No partner without the key.
assert.equal(verifiedPartner(headers({ "x-scan-partner": "kelly" }), env), null);
assert.equal(verifiedPartner(headers({ "x-scan-partner": "kelly", "x-scan-partner-key": KEY.slice(1) + "x" }), env), null);
assert.equal(verifiedPartner(headers({ "x-scan-partner": "kelly", "x-scan-partner-key": KEY + "x" }), env), null);
// An unknown partner, or an inherited property name, is no partner.
assert.equal(verifiedPartner(headers({ "x-scan-partner": "someone", "x-scan-partner-key": KEY }), { ...env, SCAN_PARTNER_KEY_SOMEONE: KEY }), null);
assert.equal(verifiedPartner(headers({ "x-scan-partner": "constructor", "x-scan-partner-key": KEY }), env), null);
assert.equal(verifiedPartner(headers({}), env), null);

// No secret set, or one too short to be real: nobody is a partner, whatever they send.
assert.equal(verifiedPartner(kelly(), {}), null);
const short = "s".repeat(MIN_PARTNER_KEY_LENGTH - 1);
assert.equal(verifiedPartner(headers({ "x-scan-partner": "kelly", "x-scan-partner-key": short }), { SCAN_PARTNER_KEY_KELLY: short }), null);
assert.equal(verifiedPartner(headers({ "x-scan-partner": "kelly", "x-scan-partner-key": "" }), { SCAN_PARTNER_KEY_KELLY: "" }), null);

// POST /api/scan: a verified partner replaces the same-origin check and supplies the rate bucket's
// address; everyone else keeps both guards exactly as before, and a partner gets no claim key
// (its pages save a report to the partner, never into OASIS's audit pipeline).
const route = readFileSync(join(process.cwd(), "app/api/scan/route.ts"), "utf8");
assert.match(route, /const partner = verifiedPartner\(req\.headers\);/);
assert.match(route, /if \(!partner && !sameOrigin\(req\)\) return json\(403/);
assert.match(route, /const ip = partner \? partner\.clientIp : clientIpFromHeaders\(req\.headers\);/);
assert.match(route, /\.\.\.\(partner \? \{\} : \{ claim_key: claimKeyFor\(row\.id\) \}\)/);

console.log("site-scan-partner: ok");
