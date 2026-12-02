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
 * The cases call the pure bookingUrlFor(env) rather than re-importing routes.ts per environment: a query-string
 * re-import gave a fresh module under tsx on Windows but the cached one on Linux CI (first version of this test).
 *
 * WHAT THIS PINS
 *  1. With no booking env set, the link is https://oasisai.work/book, usable, same tab, and app/book exists.
 *  2. A configured outside calendar wins and opens in a new tab.
 *  3. The retired Google schedule never comes back through the fallback.
 *  4. The module's own BOOKING_URL is what bookingUrlFor gives for this process's env.
 *  5. The home page title names OASIS AI Solutions and says what it does.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RETIRED_BOOKING_URLS, isUsableBookingUrl, resolveBookingUrl } from "../lib/booking-link";
import {
  BOOKING_URL,
  BOOKING_URL_IS_EXTERNAL,
  OWN_BOOKING_URL,
  bookingUrlFor,
  isExternalBookingUrl,
} from "../lib/marketing/routes";

const ROOT = join(__dirname, "..");

test("with no booking link configured, the site books on OASIS's own calendar, same tab", () => {
  const url = bookingUrlFor({});
  assert.equal(url, "https://oasisai.work/book");
  assert.equal(OWN_BOOKING_URL, "https://oasisai.work/book");
  assert.equal(isExternalBookingUrl(url), false);
  assert.ok(isUsableBookingUrl(url));
  assert.ok(existsSync(join(ROOT, "app", "book", "page.tsx")), "app/book/page.tsx must exist: it is the fallback");
});

test("a configured outside calendar wins and opens in a new tab", () => {
  const url = bookingUrlFor({ NEXT_PUBLIC_BOOKING_URL: "https://cal.example.com/oasis/30min" });
  assert.equal(url, "https://cal.example.com/oasis/30min");
  assert.equal(isExternalBookingUrl(url), true);
});

test("the retired Google schedule never comes back, even when configured", () => {
  const dead = RETIRED_BOOKING_URLS[0];
  assert.equal(resolveBookingUrl({ NEXT_PUBLIC_BOOKING_URL: dead }), "");
  assert.equal(bookingUrlFor({ NEXT_PUBLIC_BOOKING_URL: dead }), "https://oasisai.work/book");
});

test("the exported BOOKING_URL is what bookingUrlFor gives for this process", () => {
  assert.equal(BOOKING_URL, bookingUrlFor(process.env));
  assert.equal(BOOKING_URL_IS_EXTERNAL, isExternalBookingUrl(BOOKING_URL));
  assert.ok(isUsableBookingUrl(BOOKING_URL));
});

test("the home page title says who we are and what we do", () => {
  const page = readFileSync(join(ROOT, "app", "(marketing)", "home", "page.tsx"), "utf8");
  const title = page.match(/title:\s*\{\s*absolute:\s*"([^"]+)"/)?.[1] ?? "";
  assert.match(title, /^OASIS AI Solutions · /);
  assert.ok(title.length <= 60, `title is ${title.length} characters; search results cut near 60`);
});
