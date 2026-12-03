#!/usr/bin/env node
/**
 * scripts/calendar-test-invite.mjs - call POST /api/internal/booking/test-invite
 * (app/api/internal/booking/test-invite/route.ts), signed with the booking
 * agent's secret, to prove OASIS invitations on a real mailbox before any
 * client gets one.
 *
 *   BOOKING_AGENT_SECRET_BEA=... node scripts/calendar-test-invite.mjs --action request --to you@gmail.com
 *   ... --action status --to you@gmail.com
 *   ... --action poll-replies            (after you Accept / Decline in your calendar)
 *   ... --action update --to you@gmail.com
 *   ... --action cancel --to you@gmail.com
 *
 * Options: --origin (default https://oasisai.work), --test-id (default "1";
 * use a new one to start a fresh test invitation after a cancel).
 * Prints the endpoint's JSON answer. The secret is read from the environment
 * and never printed.
 */
import { createHmac } from "node:crypto";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const secret = (process.env.BOOKING_AGENT_SECRET_BEA || "").trim();
if (secret.length < 32) {
  console.error("BOOKING_AGENT_SECRET_BEA is not set in this environment");
  process.exit(2);
}
const origin = arg("origin", "https://oasisai.work").replace(/\/+$/, "");
const body = JSON.stringify({ action: arg("action", "status"), to: arg("to", ""), testId: arg("test-id", "1") });
const ts = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
const res = await fetch(`${origin}/api/internal/booking/test-invite`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-booking-producer": "bea", "x-booking-timestamp": ts, "x-booking-signature": signature },
  body,
});
console.log(res.status, JSON.stringify(await res.json().catch(() => ({ error: "not_json" })), null, 2));
process.exit(res.ok ? 0 : 1);
