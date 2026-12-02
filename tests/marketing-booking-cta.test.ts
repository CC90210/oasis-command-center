/**
 * tests/marketing-booking-cta.test.ts - every "Book a call" on the site reaches OASIS's own calendar.
 *
 * WHY (2026-12-02)
 * ----------------
 * The site's booking CTA used to fall back to a Google appointment schedule. That schedule was deleted, so on
 * 2026-09-09 the fallback was removed and the CTA hidden whenever no link was configured. None was, so /contact,
 * /work and the funnel pages offered no way to book at all, while the Command Center's own calendar (app/book)
 * was live and taking bookings. CC, 2026-12-02: "We've built our own calendar and meeting system". The fallback
 * is now that page, which ships with this code and cannot be deleted out from under the site.
 *
 * WHAT THIS PINS
 *  1. With no booking env set, BOOKING_URL is https://oasisai.work/book, usable, and the page exists in app/book.
 *  2. It opens in the same tab (it is our own page); a configured outside calendar still wins and opens in a new one.
 *  3. The retired Google schedule never comes back through the fallback.
 *  4. The home page title names OASIS AI Solutions and says what it does.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BOOKING_URL_ENV_KEYS, RETIRED_BOOKING_URLS, isUsableBookingUrl, resolveBookingUrl } from "../lib/booking-link";

const ROOT = join(__dirname, "..");

let caseNo = 0;

async function routesWith(env: Record<string, string>) {
  const saved = Object.fromEntries(BOOKING_URL_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of BOOKING_URL_ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    // A fresh module instance per case: BOOKING_URL is read once at import.
    caseNo += 1;
    return await import(`../lib/marketing/routes.ts?case=${caseNo}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("with no booking link configured, the site books on OASIS's own calendar, same tab", async () => {
  const routes = await routesWith({});
  assert.equal(routes.BOOKING_URL, "https://oasisai.work/book");
  assert.equal(routes.OWN_BOOKING_URL, "https://oasisai.work/book");
  assert.equal(routes.BOOKING_URL_IS_EXTERNAL, false);
  assert.ok(isUsableBookingUrl(routes.BOOKING_URL));
  assert.ok(existsSync(join(ROOT, "app", "book", "page.tsx")), "app/book/page.tsx must exist: it is the fallback");
});

test("a configured outside calendar wins and opens in a new tab", async () => {
  const routes = await routesWith({ NEXT_PUBLIC_BOOKING_URL: "https://cal.example.com/oasis/30min" });
  assert.equal(routes.BOOKING_URL, "https://cal.example.com/oasis/30min");
  assert.equal(routes.BOOKING_URL_IS_EXTERNAL, true);
});

test("the retired Google schedule never comes back, even when configured", async () => {
  const dead = RETIRED_BOOKING_URLS[0];
  assert.equal(resolveBookingUrl({ NEXT_PUBLIC_BOOKING_URL: dead }), "");
  const routes = await routesWith({ NEXT_PUBLIC_BOOKING_URL: dead });
  assert.equal(routes.BOOKING_URL, "https://oasisai.work/book");
});

test("the home page title says who we are and what we do", () => {
  const page = readFileSync(join(ROOT, "app", "(marketing)", "home", "page.tsx"), "utf8");
  const title = page.match(/title:\s*\{\s*absolute:\s*"([^"]+)"/)?.[1] ?? "";
  assert.match(title, /^OASIS AI Solutions · /);
  assert.ok(title.length <= 60, `title is ${title.length} characters; search results cut near 60`);
});
