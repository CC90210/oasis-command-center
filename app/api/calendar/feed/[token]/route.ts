/**
 * GET /api/calendar/feed/<secret>.ics - a person's Schedule as a read-only
 * iCalendar subscription for their phone (lib/calendar/feed.ts).
 *
 * PUBLIC by necessity: a phone's calendar sends no session, so middleware lets
 * /api/calendar/feed/ through and the secret in the path is the credential
 * (lib/calendar/feed-tokens.ts: 32 random bytes, matched by hash, revocable).
 * Every refusal is the same bare 404, whether the switch is off, the secret is
 * malformed, unknown or revoked, or its owner is no longer an active member of
 * the workspace, so a guess learns nothing. Read-only: GET only.
 */

import { FEED_NAME, loadOwnerFeed } from "@/lib/calendar/feed-load";
import { calendarFeedEnabled, resolveFeedSecret } from "@/lib/calendar/feed-tokens";
import { memberStanding } from "@/lib/team";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ token: string }> };

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  if (!calendarFeedEnabled()) return notFound();
  const { token } = await ctx.params;
  const secret = String(token ?? "").replace(/\.ics$/i, "");
  let owner;
  try {
    owner = await resolveFeedSecret(secret);
  } catch (error) {
    console.error("[calendar.feed] link lookup failed", error instanceof Error ? error.message : "unknown");
    return new Response("Unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "300" } });
  }
  if (!owner) return notFound();
  // On every request: a link outlives nobody's membership. Deactivation and
  // removal revoke it (lib/team-activation.ts, lib/team.ts); this check holds
  // even if that revoke never ran.
  try {
    if ((await memberStanding(owner.tenantId, owner.userId)).standing !== "active") return notFound();
  } catch (error) {
    console.error("[calendar.feed] membership check failed", error instanceof Error ? error.message : "unknown");
    return new Response("Unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "300" } });
  }
  try {
    const body = await loadOwnerFeed(owner, { now: new Date(), name: FEED_NAME });
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": 'inline; filename="oasis-schedule.ics"',
        // The URL is a credential: no shared cache may keep a copy.
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex",
      },
    });
  } catch (error) {
    // A phone keeps its last good copy on an error; a partial feed would delete events from it.
    console.error("[calendar.feed] build failed", error instanceof Error ? error.message : "unknown");
    return new Response("Unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "300" } });
  }
}
