/**
 * POST /api/internal/booking/schedule - Bravo's calendar verbs (list / create / delete) on the organizer's own
 * Schedule, with an Oasis Meet room per event when asked, so Bravo no longer needs Google Calendar. Signed, never a
 * session: middleware lets /api/internal/booking/* through and the handler authenticates first
 * (lib/booking/agent-auth.ts). The work is lib/booking/agent-schedule.ts handleAgentSchedule.
 */
import { handleAgentSchedule } from "@/lib/booking/agent-schedule";
import { liveAgentScheduleDeps } from "@/lib/booking/agent-schedule-deps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  try {
    return await handleAgentSchedule(req, liveAgentScheduleDeps());
  } catch (err) {
    console.error("[booking-agent.schedule] failed", err instanceof Error ? err.stack : err);
    return Response.json({ ok: false, error: "schedule_failed" }, { status: 500 });
  }
}
