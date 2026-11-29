/**
 * GET /api/scan/:id — the scan as the public page draws it. The live page follows
 * /api/scan/:id/stream; this is the plain read (a permalink, a browser without EventSource, the
 * final report). Stuck scans are closed here exactly as the stream closes them
 * (lib/site-scan/sweep.ts).
 *
 * `?after=<id>` also returns the feed's lines after that one, so a page that fell back to polling
 * keeps its live feed instead of freezing on the last streamed line.
 */
import { NextResponse } from "next/server";
import { AI_AUDIT_TENANT_ID } from "@/lib/forms/oasis-ai-audit-seed";
import { getTursoClient, tursoConfigured } from "@/lib/turso";
import { listEvents } from "@/lib/site-scan/events";
import { siteScanTablesInstalled } from "@/lib/site-scan/store";
import { resumeAfter } from "@/lib/site-scan/stream";
import { currentScan } from "@/lib/site-scan/sweep";
import { toView } from "@/lib/site-scan/view";

/** Lines per read: the poller asks again at once while a full page came back (components/scan/useScanStream.ts). */
const POLL_EVENTS_LIMIT = 200;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "cache-control": "no-store" };

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404, headers: NO_STORE });
  if (!tursoConfigured()) return NextResponse.json({ ok: false, error: "not_installed" }, { status: 503, headers: NO_STORE });
  const db = getTursoClient();
  if (!(await siteScanTablesInstalled(db))) return NextResponse.json({ ok: false, error: "not_installed" }, { status: 503, headers: NO_STORE });
  const now = new Date();
  const row = await currentScan(db, AI_AUDIT_TENANT_ID, id, now);
  if (!row) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404, headers: NO_STORE });
  const after = new URL(req.url).searchParams.get("after");
  const events = after === null ? null : await listEvents(db, { tenantId: AI_AUDIT_TENANT_ID, scanId: id, afterId: resumeAfter(after, null), limit: POLL_EVENTS_LIMIT });
  return NextResponse.json({ ok: true, scan: toView(row, now), ...(events ? { events } : {}) }, { status: 200, headers: NO_STORE });
}
