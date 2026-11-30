/**
 * /resources/going-digital-ontario holds itself to what it promises a town or a business centre that links
 * it: official links only, one tool of ours and it says so, a checked date that the sitemap moves with.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GUIDE, OLD_LINKS, PROGRAM_GROUPS, STARTER_STEPS } from "../lib/marketing/guides/going-digital-ontario";
import { PAGES } from "../app/sitemap";
import { ALL_PUBLIC_PATHS } from "../lib/marketing/routes";

const root = join(__dirname, "..");
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// Official hosts: governments, their agencies and BDC; Google and Microsoft only for their own free tools.
const OFFICIAL = [
  /(?:^|\.)canada\.ca$/,
  /(?:^|\.)gc\.ca$/,
  /(?:^|\.)ontario\.ca$/,
  /^www\.bdc\.ca$/,
  /^www\.oc-innovation\.ca$/,
  /^digitalmainstreet\.ca$/,
  /^www\.cfontario\.ca$/,
  /^sbs-spe\.feddevontario\.canada\.ca$/,
];
const TOOL_HOSTS = [/^www\.google\.com$/, /^search\.google\.com$/, /^pagespeed\.web\.dev$/, /^www\.bing\.com$/];

function hostOf(url: string): string {
  return new URL(url).hostname;
}

// 1. Dates: ISO days, published on or before checked, and the sitemap moves with the check.
assert.match(GUIDE.published, ISO_DAY);
assert.match(GUIDE.checked, ISO_DAY);
assert.ok(GUIDE.published <= GUIDE.checked, "checked after it was published");
assert.equal(PAGES[GUIDE.path]?.lastmod, GUIDE.checked, "sitemap lastmod is the guide's checked date");
assert.ok(ALL_PUBLIC_PATHS.includes(GUIDE.path), "the guide is a public page");

// 2. Every program: official https link (or our own page, said to be ours), a status, and words in each field.
const names = new Set<string>();
let ours = 0;
for (const group of PROGRAM_GROUPS) {
  assert.match(group.id, /^[a-z]+$/, "a plain anchor id");
  assert.ok(group.programs.length > 0, `${group.title} lists something`);
  for (const p of group.programs) {
    assert.ok(!names.has(p.name), `${p.name} is listed once`);
    names.add(p.name);
    for (const field of [p.name, p.by, p.what, p.who]) assert.ok(field.trim().length > 2, `${p.name}: every field is filled`);
    if (p.ours) {
      ours += 1;
      assert.ok(p.url.startsWith("/"), "our own tool links within this site");
      assert.match(p.by, /OASIS/, "our own tool says who made it");
      continue;
    }
    assert.ok(p.url.startsWith("https://"), `${p.name}: https only`);
    const host = hostOf(p.url);
    assert.ok([...OFFICIAL, ...TOOL_HOSTS].some((re) => re.test(host)), `${p.name}: ${host} is an official page or a vendor's own free tool`);
  }
}
assert.equal(ours, 1, "exactly one entry is ours");
assert.ok(!PROGRAM_GROUPS.some((g) => g.programs.some((p) => p.status === "closed")), "closed programs are history, not listings");

// 3. The old-links table points only at official pages.
for (const row of OLD_LINKS) {
  assert.ok(!/^https?:/.test(row.old), "old addresses are shown without a scheme, so they are not links");
  if (row.now) {
    assert.ok(row.now.url.startsWith("https://"), `${row.was}: https only`);
    assert.ok(OFFICIAL.some((re) => re.test(hostOf(row.now!.url))), `${row.was}: official replacement`);
  }
}

// 4. The plan is a real sequence and the page does not pitch.
assert.ok(STARTER_STEPS.length >= 3 && STARTER_STEPS.length <= 7);
const page = readFileSync(join(root, "app/(marketing)/resources/going-digital-ontario/page.tsx"), "utf8");
assert.doesNotMatch(page, /openGraph\s*:/, "the layout's share card stands");
const text = JSON.stringify({ GUIDE, PROGRAM_GROUPS, OLD_LINKS, STARTER_STEPS });
assert.doesNotMatch(text, /\$\d[\d,]*\s*(?:CAD)?\s*(?:\/|per)\s*(?:mo|month)/i, "no OASIS prices");
assert.doesNotMatch(text, /book a call|get a quote|our clients/i, "no sales lines in a neutral guide");

console.log("resources-guide: all assertions passed");
