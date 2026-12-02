/**
 * The "pick up where you left off" email is a funding application's, and only
 * a funding workspace queues it (2026-10-16, Bravo's end-to-end test of the
 * OASIS AI audit: step 1 queued "Finish your application ... bank statements,
 * ID, voided check" for an OASIS lead who booked a minute later).
 *
 * Run: node --conditions=react-server --import tsx tests/resume-email-funding-only.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("app/api/forms/submit/route.ts", "utf8");

const calls = route.match(/maybeQueueResumeEmail\(\{/g) || [];
assert.equal(calls.length, 1, "one place queues the resume email");
const at = route.indexOf("await maybeQueueResumeEmail({");
const guard = route.lastIndexOf("} else if (", at);
assert.ok(guard > 0, "the resume email is queued outside any branch");
assert.match(
  route.slice(guard, at),
  /^\} else if \(!isLastStep && isFundingTenant\(link\.tenant\)\) \{/,
  "the resume email is queued for a workspace that is not a funding one",
);
// The funding check itself: the SunBiz slugs, nothing broader.
assert.match(route, /function isFundingTenant\(tenantSlug: string\): boolean \{\s*const s = \(tenantSlug \|\| ""\)\.toLowerCase\(\);\s*return s === "sun" \|\| s === "submissions";\s*\}/);
// The copy it would send is a funding application's: proof the gate is the right one.
assert.match(readFileSync("lib/forms/resume-link.ts", "utf8"), /bank statements, ID, voided check/);

// Nothing ever drained a form_intake_resume row, and the only funding workspace
// (SunBiz) is retired: a resume email for a retired workspace writes nothing at
// all, not even the queued row that would sit for ever (2026-12-01).
async function retiredWritesNothing() {
  const { maybeQueueResumeEmail } = await import("../lib/forms/maybe-queue-resume");
  const { SUNBIZ_RETIRED_TENANT_ID } = await import("../lib/tenant/retired");
  const touched: string[] = [];
  const db = new Proxy({}, { get: (_t, prop) => (...args: unknown[]) => { touched.push(`${String(prop)}(${JSON.stringify(args[0])})`); throw new Error("no database call expected"); } });
  await maybeQueueResumeEmail({
    db: db as never,
    step_index: 0,
    form: { id: "form-1", tenant_id: SUNBIZ_RETIRED_TENANT_ID, slug: "interest" },
    link: { tenant: "sun", lead_id: "lead-1", form_id: "form-1" },
    payload: { email: "merchant@example.com" },
  });
  assert.deepEqual(touched, [], "a retired workspace's resume email reads and writes nothing");
}

retiredWritesNothing()
  .then(() => console.log("resume-email-funding-only: ok"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
