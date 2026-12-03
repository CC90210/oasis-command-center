/**
 * The viewer's phone-feed link (Schedule settings, "Phone calendar").
 *
 *   GET    -> { enabled, url, createdAt, lastUsedAt }   (url null when there is no live link)
 *   POST   -> issue a new link; the old one stops working at once
 *   DELETE -> turn the link off
 *
 * Session-authenticated: a person only ever sees or changes their own link.
 * Writes are same-origin only. With OASIS_CALENDAR_FEED off, GET answers
 * enabled:false and the writes are refused (409 calendar_feed_off).
 */

import { NextResponse } from "next/server";
import { forbidden, requireOwner, sameOrigin } from "@/lib/calendar/http";
import {
  FeedTokenError,
  calendarFeedEnabled,
  feedUrl,
  getLiveFeedToken,
  revokeFeedToken,
  rotateFeedToken,
} from "@/lib/calendar/feed-tokens";
import { teamInviteOrigin } from "@/lib/team-invite-email";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };

function failure(error: unknown): NextResponse {
  if (error instanceof FeedTokenError) {
    return NextResponse.json({ ok: false, error: error.code }, { status: error.status, headers: noStore });
  }
  console.error("[calendar.feed-token]", error instanceof Error ? error.message : "unknown");
  return NextResponse.json({ ok: false, error: "calendar_feed_unavailable" }, { status: 500, headers: noStore });
}

export async function GET() {
  const who = await requireOwner();
  if (!who.ok) return who.response;
  if (!calendarFeedEnabled()) return NextResponse.json({ ok: true, enabled: false, url: null }, { headers: noStore });
  try {
    const live = await getLiveFeedToken(who.owner);
    return NextResponse.json(
      {
        ok: true,
        enabled: true,
        url: live ? feedUrl(teamInviteOrigin(), live.secret) : null,
        createdAt: live?.createdAt ?? null,
        lastUsedAt: live?.lastUsedAt ?? null,
      },
      { headers: noStore },
    );
  } catch (error) {
    return failure(error);
  }
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return forbidden();
  const who = await requireOwner();
  if (!who.ok) return who.response;
  if (!calendarFeedEnabled()) return NextResponse.json({ ok: false, error: "calendar_feed_off" }, { status: 409, headers: noStore });
  try {
    const live = await rotateFeedToken(who.owner);
    return NextResponse.json(
      { ok: true, enabled: true, url: feedUrl(teamInviteOrigin(), live.secret), createdAt: live.createdAt, lastUsedAt: null },
      { headers: noStore },
    );
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(req: Request) {
  if (!sameOrigin(req)) return forbidden();
  const who = await requireOwner();
  if (!who.ok) return who.response;
  if (!calendarFeedEnabled()) return NextResponse.json({ ok: false, error: "calendar_feed_off" }, { status: 409, headers: noStore });
  try {
    await revokeFeedToken(who.owner);
    return NextResponse.json({ ok: true, enabled: true, url: null }, { headers: noStore });
  } catch (error) {
    return failure(error);
  }
}
