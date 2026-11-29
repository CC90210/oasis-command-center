/**
 * lib/tools/runner-handlers.ts - the six routes a tool runner calls
 * (claim, heartbeat, upload-url, complete, fail, and download-urls for Oasis
 * Meet), as plain handlers taking {db, env, now, storage} so tests drive them
 * with a local database and a fake object store. The routes under
 * app/api/internal/tools/ are thin wrappers.
 *
 * ONE DOWNLOAD, END TO END
 *   claim       the runner checks in (tool_runners) and takes the oldest job
 *               of OASIS's own workspaces, with a lease (lib/tools/store.ts)
 *   heartbeat   every 60 s while it works: the lease is extended, the stage
 *               (downloading, uploading) shown on the card; never past 45
 *               minutes from the claim (registry.ts runnerRules)
 *   upload-url  the file's size and hashes are recorded; the server reserves
 *               the Library asset id and the storage path ONCE per job (a retry
 *               overwrites the same object) and answers a presigned PUT for that
 *               one object, valid 15 minutes. The bytes go from the computer
 *               straight to storage: the Worker never holds a video.
 *   complete    the server HEADs the object: it must exist, with the recorded
 *               size and an ETag equal to the recorded MD5. Then ONE transaction
 *               writes the Library asset, its video media row and the job's
 *               "done", the job's update last and guarded on the lease, so a
 *               lost lease writes nothing.
 *   fail        the job ends with the runner's code; an uploaded object is
 *               deleted (a failed delete is logged, never the answer).
 *
 * WHO. The producer `bea` serves OASIS's own workspaces only
 * (OASIS_INTERNAL_TENANT_IDS, as the Business Ledger's PRODUCER_TENANTS does):
 * a client workspace's job is never claimable by this runner, and every report
 * is guarded on this runner and this lease. No tenant id is ever sent to the
 * runner, and none is read from its body.
 *
 * ONE MEETING (system jobs, lib/meet/recording.ts): the claim fixes which
 * relay chunks the transcription gets and hands them over as segments;
 * download-urls signs a GET per chunk, a page at a time; heartbeats report
 * downloading, transcribing and finishing for up to 24 hours; complete carries the
 * transcript (or, for meet_delete_local, the PC's word that its copy is gone)
 * and names its tool_key. The claim of a runner that serves meetings also runs
 * the relay's sweeps.
 *
 * WHERE THE VIDEO GOES. A third-party video with unknown rights: brand
 * `downloads` (shown on Content > Extracted videos, not in the Library, never in
 * OASIS's own counts; the slug is pinned to lib/founders/extracted-videos.ts
 * EXTRACTED_BRAND_SLUG by tests/extracted-videos.test.ts), status draft,
 * meta.rights_status "unknown". The founders publish route refuses any brand
 * but OASIS's own, so a download cannot be posted from OASIS's accounts.
 */
import "server-only";
import { isContentTool, contentUploadPaths } from "./content-results";
import { handleContentUpload, handleContentComplete, sweepRetiredContentUploads } from "./content-runner";
import { randomUUID } from "node:crypto";
import type { Client, InStatement } from "@libsql/client";
import { OASIS_INTERNAL_TENANT_IDS } from "@/lib/ai/tools/client-safe-registry";
import { r2Configured, r2StorageSurface } from "@/lib/r2-storage";
import { pathBelongsToTenant, sanitizeStorageFilename } from "@/lib/storage-helpers";
import { enrichJobInput, enrichReportStatement, parseEnrichReport } from "@/lib/site-scan/enrich-job";
import { MAX_BROWSER_ROUNDS, needsBrowserRead, parseBrowserPages } from "@/lib/site-scan/browser-read";
import { browserRead } from "@/lib/site-scan/run";
import { getScan as getSiteScan } from "@/lib/site-scan/store";
import {
  DOWNLOAD_PAGE_MAX,
  DOWNLOAD_URL_TTL_SECONDS,
  meetDeleteLocalCompleteStatements,
  meetDownloadFiles,
  meetLocalCopiesInstalled,
  meetRecordingTablesInstalled,
  meetRelaySweeps,
  meetTranscribeClaim,
  meetTranscribeCompleteStatements,
  parseDeleteLocalReport,
  parseTranscriptReport,
  removeRelayChunks,
  type MeetStorage,
} from "@/lib/meet/recording";
import type { SfuClient } from "@/lib/meet/sfu";
import { isRunnerCodeShape, storedRunnerCode, toolErrorLine } from "@/lib/tools/errors";
import {
  COMPLETE_BODY_MAX_BYTES,
  HEARTBEAT_SECONDS,
  LEASE_SECONDS,
  MARKETING_MEDIA_BUCKET,
  MAX_VIDEO_BYTES,
  POLL_AFTER_SECONDS,
  POLL_SOON_SECONDS,
  RUN_TIMEOUT_SECONDS,
  SCAN_PAGES_BODY_MAX_BYTES,
  SCREENSHOT_BODY_MAX_BYTES,
  UPLOAD_URL_TTL_SECONDS,
} from "@/lib/tools/limits";
import {
  isSystemRunnerTool,
  runnerRules,
  runnerToolKeys,
  type RunnerToolKey,
  type SystemRunnerToolKey,
} from "@/lib/tools/registry";
import { authenticateToolsRequest, toolsJson, toolsRefuse, type ToolsProducer } from "@/lib/tools/runner-auth";
import { announceReportReady, appendEvents, cleanEvent, eventsTableMissing } from "@/lib/site-scan/events";
import { ENRICH_TOOL_KEY, scanWorkPending } from "@/lib/site-scan/store";
import { decodeScreenshot, MAX_SCREENSHOT_BYTES, MAX_SHOT_BYTES, MAX_SHOTS, parseShotRef, saveScreenshot, saveShot, screenshotPath, shotPath, shotsTableMissing } from "@/lib/site-scan/screenshot";
import { parsePdfReport, storePdf, type PdfStorage } from "@/lib/ai-audit/pdf";
import { signRenderPath } from "@/lib/ai-audit/link";
import { aiAuditModelSearchEnabled } from "@/lib/ai-audit/env";
import { checkWindowAnswer, finishMacExtractionIfComplete, modelJobInput, type FinishDeps } from "@/lib/ai-audit/extraction";
import { checkSearchAnswer, searchJobInput } from "@/lib/ai-audit/research";
import { cancelWriting, finishWriting, writeJobInput } from "@/lib/ai-audit/writing";
import { writeAgentAlert } from "@/lib/notify/agent-alert";
import {
  LEASE_GUARD,
  claimNextJob,
  jobInTenants,
  jobUnderLease,
  newLeaseId,
  sqlPlaceholders,
  sweepToolJobs,
  toolTablesInstalled,
  touchRunner,
  upsertRunner,
  type ToolJob,
} from "@/lib/tools/store";

/** The object store, as much of it as the runner routes use (lib/r2-storage.ts in production). */
export type ToolStorage = {
  createSignedUploadUrl(path: string): Promise<{ signedUrl: string }>;
  /** null: no such object. Throws when the store could not be asked. */
  info(path: string): Promise<{ size: number; etag: string | null } | null>;
  remove(path: string): Promise<void>;
};

export type RunnerDeps = {
  db: Client;
  env: Record<string, string | undefined>;
  now: Date;
  /** null: R2 is not configured, so nothing can be uploaded (never the Supabase fallback). */
  storage: ToolStorage | null;
  /** Oasis Meet's relay (lib/meet/recording.ts r2MeetStorage); absent or null: not configured. */
  meetStorage?: MeetStorage | null;
  /** Oasis Meet's SFU (lib/meet/recording.ts meetSfuIfConfigured), to cut what ended rooms still hold; absent or null: none set. */
  meetSfu?: SfuClient | null;
  /** The Free AI Audit's private PDF store (lib/ai-audit/pdf.ts r2PdfStorage); absent or null: not configured. */
  aiAuditPdfStorage?: PdfStorage | null;
  /** Signs the PDF render address handed to the runner at claim time (AI_AUDIT_LINK_SECRET); absent or null: not configured. */
  aiAuditLinkSecret?: string | null;
  /** The canonical origin the render address is built on. */
  aiAuditBaseUrl?: string;
  /** CC's alert when an extraction run finishes (lib/notify/agent-alert.ts); absent: the real one. */
  aiAuditAlert?: FinishDeps["alert"];
};

/** The workspaces each producer's runner serves. OASIS's own, for now. */
export const PRODUCER_TENANTS: Readonly<Record<ToolsProducer, readonly string[]>> = {
  bea: [...OASIS_INTERNAL_TENANT_IDS],
  mac: [...OASIS_INTERNAL_TENANT_IDS],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEASE_RE = /^[0-9a-f]{32}$/;
const RUNNER_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MD5_RE = /^[0-9a-f]{32}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const PLATFORMS: Readonly<Record<string, { name: string; channel: string }>> = {
  instagram: { name: "Instagram", channel: "organic-instagram" },
  tiktok: { name: "TikTok", channel: "organic-tiktok" },
  youtube: { name: "YouTube", channel: "organic-youtube" },
};

const invalid = (field: string, extra: Record<string, unknown> = {}) => toolsRefuse(422, "invalid_payload", { field, ...extra });
const notInstalled = (detail: string) => toolsRefuse(503, "not_installed", { detail });
const leaseLost = () => toolsRefuse(409, "lease_lost");

type Ident = { runnerKey: string; tenantIds: readonly string[] };
type LeaseRef = Ident & { jobId: string; leaseId: string };

function runnerIdent(producer: ToolsProducer, body: Record<string, unknown>): Ident | null {
  const id = body.runner_id;
  if (typeof id !== "string" || !RUNNER_ID_RE.test(id)) return null;
  return { runnerKey: `${producer}:${id}`, tenantIds: PRODUCER_TENANTS[producer] };
}

/** runner_id, job_id and lease_id, or the field that is wrong. */
function leaseRef(producer: ToolsProducer, body: Record<string, unknown>): LeaseRef | { field: string } {
  const ident = runnerIdent(producer, body);
  if (!ident) return { field: "runner_id" };
  if (typeof body.job_id !== "string" || !UUID_RE.test(body.job_id)) return { field: "job_id" };
  if (typeof body.lease_id !== "string" || !LEASE_RE.test(body.lease_id)) return { field: "lease_id" };
  return { ...ident, jobId: body.job_id, leaseId: body.lease_id };
}

function shortText(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length >= 1 && v.length <= max && !CONTROL_RE.test(v) ? v : null;
}

/**
 * Delete uploads nothing points at (a sweep's or a failed job's). Only a path
 * inside the job's own workspace is ever deleted. Best effort: a failure is
 * logged, never thrown. The jobs route's sweep uses it too.
 */
export async function removeUnusedUploads(
  storage: ToolStorage | null,
  paths: Array<{ tenantId: string; path: string }>,
  where: string,
): Promise<void> {
  if (!storage) return;
  for (const p of paths) {
    if (!pathBelongsToTenant(p.tenantId, p.path)) continue;
    try {
      await storage.remove(p.path);
    } catch (err) {
      console.error(`[tools.${where}] could not delete an unused upload`, {
        tenantId: p.tenantId,
        path: p.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// claim
// ---------------------------------------------------------------------------

export async function handleToolsClaim(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const b = auth.body;
  const ident = runnerIdent(auth.producer, b);
  if (!ident) return invalid("runner_id");
  const label = shortText(b.label, 60);
  if (!label || !label.trim()) return invalid("label");
  const version = shortText(b.version, 20);
  if (!version) return invalid("version");
  const allowed = runnerToolKeys() as readonly string[];
  if (!Array.isArray(b.tools) || b.tools.length === 0 || b.tools.length > 20 || !b.tools.every((t) => typeof t === "string" && allowed.includes(t))) {
    return invalid("tools");
  }
  const tools = [...new Set(b.tools as string[])];
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");

  await upsertRunner(deps.db, { tenantIds: ident.tenantIds, runnerKey: ident.runnerKey, label: label.trim(), tools, version, now: deps.now });
  const swept = await sweepToolJobs(deps.db, ident.tenantIds, deps.now);
  await removeUnusedUploads(deps.storage, swept.orphanUploads, "claim.sweep");
  try { await sweepRetiredContentUploads(deps, ident.tenantIds); }
  catch (err) { console.error("[tools.claim] retired content cleanup will retry", err instanceof Error ? err.message : String(err)); }
  // A runner that serves meetings also keeps the relay moving: overdue
  // recordings expire, ended ones nobody handed over are handed over, and the
  // next batch of relay copies the PC already has is deleted. Logged, never the
  // answer: a sweep that fails must not stop the claim (it runs again next minute).
  const servesMeetings = tools.some((k) => k === "meet_transcribe" || k === "meet_delete_local");
  if (servesMeetings) {
    try {
      if (await meetRecordingTablesInstalled(deps.db)) await meetRelaySweeps(deps.db, deps.meetStorage ?? null, ident.tenantIds, deps.now, deps.meetSfu ?? null);
    } catch (err) {
      console.error("[tools.claim] the meeting relay sweeps failed", err instanceof Error ? (err.stack ?? err.message) : String(err));
    }
    // A meeting job's claim and report record this computer's copy (bravo__240): without those tables the computer
    // is told "not set up" before it takes a job, never handed one its claim would then fail on (and spend an attempt).
    if (!(await meetLocalCopiesInstalled(deps.db))) return notInstalled("tables_missing");
  }

  const leaseId = newLeaseId();
  const job = await claimNextJob(deps.db, { tenantIds: ident.tenantIds, toolKeys: tools, runnerKey: ident.runnerKey, leaseId, now: deps.now });
  if (!job) {
    // A scan being worked on in one of this runner's workspaces: its job is seconds away, so a runner
    // that serves scans is asked back at once (one that cannot take the job is not hurried for it).
    // Failing to read that is the usual wait, never a failed claim.
    const soon = tools.includes(ENRICH_TOOL_KEY) && (await scanWorkPending(deps.db, ident.tenantIds, deps.now).catch((err: unknown) => {
      console.error("[tools.claim] scan work pending unreadable", err instanceof Error ? err.message : String(err));
      return false;
    }));
    return toolsJson(200, { ok: true, job: null, poll_after_seconds: soon ? POLL_SOON_SECONDS : POLL_AFTER_SECONDS });
  }
  const limits = {
    max_bytes: MAX_VIDEO_BYTES,
    lease_seconds: LEASE_SECONDS,
    heartbeat_seconds: HEARTBEAT_SECONDS,
    run_timeout_seconds: RUN_TIMEOUT_SECONDS,
  };
  const answer = (input: Record<string, unknown>, extra: Record<string, number> = {}) =>
    toolsJson(200, {
      ok: true,
      poll_after_seconds: 0,
      job: { job_id: job.id, lease_id: leaseId, tool_key: job.toolKey, attempt: job.attempt, input, limits: { ...limits, ...extra }, created_at: job.createdAt,
        ...((job.toolKey === "video_download" || isContentTool(job.toolKey)) ? { auth_context: { tenant_id: job.tenantId, created_by: job.createdBy } } : {}),
      },
    });

  if (isSystemRunnerTool(job.toolKey)) {
    const hold = { max_hold_seconds: runnerRules(job.toolKey).maxHoldSeconds };
    if (job.toolKey === "meet_delete_local") {
      return answer({ room_id: job.input.room_id, title: job.input.title, local_folder: job.input.local_folder ?? null }, hold);
    }
    if (job.toolKey === "site_scan_enrich") {
      // The scan's facts and text are read now, from the row; the job holds the scan id only.
      const built = await enrichJobInput(deps.db, job);
      if (built.ok) return answer(built.input as unknown as Record<string, unknown>, hold);
      const at = deps.now.toISOString();
      await deps.db.execute({
        sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = 'scan_gone', error_message = ?, finished_at = ?, updated_at = ?
              WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ident.tenantIds.length)})`,
        args: ["The scan this job was for is no longer waiting on it.", at, at, job.id, ident.runnerKey, leaseId, ...ident.tenantIds],
      });
      return toolsJson(200, { ok: true, job: null, poll_after_seconds: 0 });
    }
    if (job.toolKey === "ai_audit_pdf") {
      // The render address is signed now, for fifteen minutes, so the job row
      // never holds a usable URL. Without the secret nothing can be printed.
      const versionId = typeof job.input.audit_version_id === "string" ? job.input.audit_version_id : "";
      const secret = deps.aiAuditLinkSecret ?? null;
      if (!secret || !versionId || !deps.aiAuditBaseUrl) {
        const at = deps.now.toISOString();
        await deps.db.execute({
          sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = 'not_configured', error_message = ?, finished_at = ?, updated_at = ?
                WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ident.tenantIds.length)})`,
          args: ["The PDF could not be printed: AI_AUDIT_LINK_SECRET is not set on this deployment.", at, at, job.id, ident.runnerKey, leaseId, ...ident.tenantIds],
        });
        return toolsJson(200, { ok: true, job: null, poll_after_seconds: 0 });
      }
      return answer(
        {
          audit_version_id: versionId,
          content_sha256: job.input.content_sha256 ?? null,
          render_url: `${deps.aiAuditBaseUrl}${signRenderPath(secret, job.tenantId, versionId, deps.now)}`,
        },
        hold,
      );
    }
    if (job.toolKey === "ai_audit_model") {
      // The prompt is built now, from the database, and handed over once: the
      // job row holds ids only. Consent and the stage are checked again here.
      // One tool, two purposes: a window of a profile draft, or a pass over an audit's opening prose.
      const writing = job.input.purpose === "write";
      const built = writing ? await writeJobInput(deps.db, job) : await modelJobInput(deps.db, job);
      if (built.ok) return answer(built.input, hold);
      const at = deps.now.toISOString();
      const code = built.code === "gone" ? "ai_audit_gone" : "ai_audit_not_permitted";
      await deps.db.execute({
        sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
              WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ident.tenantIds.length)})`,
        args: [code, toolErrorLine(code, "runner"), at, at, job.id, ident.runnerKey, leaseId, ...ident.tenantIds],
      });
      const stepId = typeof job.input.step_id === "string" ? job.input.step_id : "";
      if (stepId && !writing) await finishMacExtractionIfComplete(deps.db, job.tenantId, stepId, deps.now, { alert: deps.aiAuditAlert ?? writeAgentAlert });
      // A prose pass the claim refused ends too, so CC's next press starts a fresh one (review of phase 4, F4).
      if (stepId && writing) await cancelWriting(deps.db, job.tenantId, stepId, built.code === "gone" ? "draft_changed" : "not_authorized", deps.now);
      return toolsJson(200, { ok: true, job: null, poll_after_seconds: 0 });
    }
    if (job.toolKey === "ai_audit_search") {
      // The research's web search: the prompt (public facts only) is built now, from the database; the job
      // row holds ids only. The stage and the authorization are checked again here.
      const built = await searchJobInput(deps.db, { tenantId: job.tenantId, input: job.input });
      if (built.ok) return answer(built.input, hold);
      const at = deps.now.toISOString();
      const code = built.code === "not_permitted" ? "ai_audit_research_not_permitted" : "ai_audit_gone";
      await deps.db.execute({
        sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
              WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ident.tenantIds.length)})`,
        args: [code, toolErrorLine(code, "runner"), at, at, job.id, ident.runnerKey, leaseId, ...ident.tenantIds],
      });
      return toolsJson(200, { ok: true, job: null, poll_after_seconds: 0 });
    }
    // meet_transcribe: the segments are fixed now, at the claim (lib/meet/recording.ts).
    const meet = await meetTranscribeClaim(deps.db, job, ident.tenantIds, deps.now, ident.runnerKey);
    if (meet) return answer(meet.input, { ...hold, queue_depth: meet.queueDepth });
    // The recording is no longer waiting on this job (deleted, or replaced by a newer one): end it. The runner
    // takes the next job on its next run.
    const at = deps.now.toISOString();
    await deps.db.execute({
      sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = 'meeting_gone', error_message = ?, finished_at = ?, updated_at = ?
            WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ident.tenantIds.length)})`,
      args: [toolErrorLine("meeting_gone", "runner"), at, at, job.id, ident.runnerKey, leaseId, ...ident.tenantIds],
    });
    return toolsJson(200, { ok: true, job: null, poll_after_seconds: 0 });
  }
  // Only what the tool needs: the link and its platform. Never the workspace.
  if (isContentTool(job.toolKey)) return answer(job.input, {
    max_hold_seconds: runnerRules(job.toolKey).maxHoldSeconds,
    run_timeout_seconds: job.toolKey === "video_remix" ? runnerRules(job.toolKey).maxHoldSeconds - 900 : RUN_TIMEOUT_SECONDS,
  });
  return answer({ url: job.input.url, platform: job.input.platform });
}

// ---------------------------------------------------------------------------
// heartbeat
// ---------------------------------------------------------------------------

export async function handleToolsHeartbeat(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  const stage = auth.body.stage;
  // The tools whose runs may report this stage (registry.ts runnerRules): a download's two, a meeting's own.
  const reporting = typeof stage === "string" ? runnerToolKeys().filter((k) => runnerRules(k).stages.includes(stage)) : [];
  if (!reporting.length) return invalid("stage");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");

  const at = deps.now.toISOString();
  const expires = new Date(deps.now.getTime() + LEASE_SECONDS * 1000).toISOString();
  // A heartbeat extends the lease only within its tool's hold limit, counted
  // from the claim (45 minutes for a download, 24 hours for a meeting's
  // transcription): a runner whose work is stuck while its heartbeat still
  // beats cannot hold a job forever. Past it the answer is lease_lost; the
  // lease then runs out and the job is taken again or given up (attempts),
  // like any lease that expires.
  const holds = reporting.map(() => "(tool_key = ? AND claimed_at >= ?)").join(" OR ");
  const holdArgs = reporting.flatMap((k) => [k, new Date(deps.now.getTime() - runnerRules(k).maxHoldSeconds * 1000).toISOString()]);
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'running', stage = ?, heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)}) AND (${holds})`,
    args: [stage as string, at, expires, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds, ...holdArgs],
  });
  if (rs.rowsAffected !== 1) {
    const held = await jobUnderLease(deps.db, ref);
    if (held && !runnerRules(held.toolKey as RunnerToolKey).stages.includes(stage as string)) return invalid("stage");
    if (held) {
      console.warn("[tools.heartbeat] refused: the job has been held past its limit", { jobId: ref.jobId, runner: ref.runnerKey });
    }
    return leaseLost();
  }
  await touchRunner(deps.db, ref.tenantIds, ref.runnerKey, deps.now);
  return toolsJson(200, { ok: true, lease_expires_at: expires });
}

// ---------------------------------------------------------------------------
// progress
// ---------------------------------------------------------------------------

/** The tools whose runs may post live lines to a public feed (the free scan's, lib/site-scan/events.ts). */
export const PROGRESS_TOOLS: readonly string[] = ["site_scan_enrich"];
export const MAX_PROGRESS_EVENTS = 40;
/** The runner's own time for a line is kept within this of the server's clock (the feed's "+2.4s" stamps). */
const PROGRESS_CLOCK_SKEW_MS = 120_000;

/**
 * POST progress: the lines a runner posts while it works, under its lease. Only a tool in
 * PROGRESS_TOOLS may post, only for the scan its job is for, and every line goes through the
 * feed's own cleaning and per-scan cap (cleanEvent / appendEvents). A feed table that is not
 * installed accepts and drops them: the report never depends on the feed.
 */
export async function handleToolsProgress(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  const raw = auth.body.events;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PROGRESS_EVENTS) return invalid("events");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return leaseLost();
  if (!PROGRESS_TOOLS.includes(job.toolKey)) return invalid("tool_key");
  const scanId = typeof job.input.scan_id === "string" ? job.input.scan_id : "";
  if (!scanId) return invalid("job");

  const nowMs = deps.now.getTime();
  const events = raw.flatMap((e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) return [];
    const o = e as Record<string, unknown>;
    const t = typeof o.at === "string" ? Date.parse(o.at) : Number.NaN;
    const at = Number.isFinite(t) && Math.abs(t - nowMs) <= PROGRESS_CLOCK_SKEW_MS ? new Date(t).toISOString() : deps.now.toISOString();
    // A picture is announced only by scan-screenshot, which stored it: a posted `screenshot` line
    // could point the visitor's page at any address.
    if (o.kind === "screenshot") return [];
    const clean = cleanEvent({ kind: o.kind, text: o.text, data: o.data, at });
    return clean ? [clean] : [];
  });
  try {
    const written = await appendEvents(deps.db, { tenantId: job.tenantId, scanId, source: "runner", events });
    return toolsJson(200, { ok: true, written });
  } catch (err) {
    if (eventsTableMissing(err)) return toolsJson(200, { ok: true, written: 0 });
    throw err;
  }
}

/**
 * POST scan-screenshot: the picture of the scanned home page, taken by the runner while it
 * matches. Same rules as progress: a signed request, the job's lease, only site_scan_enrich, only
 * its own scan; the body must be a JPEG within MAX_SCREENSHOT_BYTES. Kept on the scan row and
 * announced in the live feed, where the page's browser frame shows it.
 */
/**
 * POST scan-pages: what a real browser read of a site the Worker was turned away from
 * (lib/site-scan/browser-read.ts). Same rules as progress: a signed request, the job's lease,
 * only site_scan_enrich, only its own scan. Answers `need` (more addresses to read, nothing
 * written) or `done` with the job's input rebuilt from the new read, so the runner matches on it.
 */
export async function handleToolsScanPages(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now, SCAN_PAGES_BODY_MAX_BYTES);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  const round = auth.body.round;
  if (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > MAX_BROWSER_ROUNDS) return invalid("round");
  const parsed = parseBrowserPages(auth.body.pages);
  if (!parsed.ok) return invalid(parsed.field);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return leaseLost();
  if (job.toolKey !== "site_scan_enrich") return invalid("tool_key");
  const scanId = typeof job.input.scan_id === "string" ? job.input.scan_id : "";
  if (!scanId) return invalid("job");
  const read = await browserRead(deps.db, { tenantId: job.tenantId, scanId, pages: parsed.pages, lastRound: round === MAX_BROWSER_ROUNDS, now: deps.now, lease: { jobId: ref.jobId, runnerKey: ref.runnerKey, leaseId: ref.leaseId } });
  if (!read.ok) {
    // A read this job finished already (its answer was lost, or it is retrying): the result again, nothing overwritten.
    const scan = await getSiteScan(deps.db, job.tenantId, scanId);
    if (!scan || scan.status !== "enriching" || !scan.facts || needsBrowserRead(scan.facts.site)) return toolsJson(409, { ok: false, error: read.code });
    const again = await enrichJobInput(deps.db, { tenantId: job.tenantId, input: job.input });
    return toolsJson(200, { ok: true, done: true, unread: scan.facts.site.unread, input: again.ok ? again.input : null, repeated: true });
  }
  if (read.need) return toolsJson(200, { ok: true, need: read.need });
  const built = await enrichJobInput(deps.db, { tenantId: job.tenantId, input: job.input });
  return toolsJson(200, { ok: true, done: true, unread: read.unread, input: built.ok ? built.input : null });
}

export async function handleToolsScanScreenshot(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now, SCREENSHOT_BODY_MAX_BYTES);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  const bytes = decodeScreenshot(auth.body.image_b64);
  if (!bytes) return invalid("image_b64", { max_bytes: MAX_SCREENSHOT_BYTES });
  // A picture of the walk (bravo__262) names its place and the page it shows; without them it is
  // the home page alone, as an older runner posts it.
  const walking = auth.body.seq !== undefined || auth.body.page_url !== undefined;
  const shot = walking ? parseShotRef(auth.body.seq, auth.body.page_url) : null;
  if (walking && !shot) return invalid("seq", { max_shots: MAX_SHOTS });
  if (shot && bytes.length > MAX_SHOT_BYTES) return invalid("image_b64", { max_bytes: MAX_SHOT_BYTES });
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return leaseLost();
  if (job.toolKey !== "site_scan_enrich") return invalid("tool_key");
  const scanId = typeof job.input.scan_id === "string" ? job.input.scan_id : "";
  if (!scanId) return invalid("job");
  let kept: "home" | "shot" = "home";
  try {
    // The home page (the walk's first picture, or an older runner's only one) is the scan's own
    // picture, kept on its row for the permalink.
    if ((!shot || shot.seq === 0) && !(await saveScreenshot(deps.db, { tenantId: job.tenantId, scanId, bytes, now: deps.now }))) return invalid("job");
    if (shot) {
      try {
        if (!(await saveShot(deps.db, { tenantId: job.tenantId, scanId, seq: shot.seq, pageUrl: shot.pageUrl, bytes, now: deps.now }))) return invalid("job");
        kept = "shot";
      } catch (err) {
        if (!shotsTableMissing(err)) throw err;
        // A database before bravo__262 keeps the home page only; the answer tells the runner not to walk on.
        if (shot.seq !== 0) return notInstalled("shots_table_missing");
      }
    }
  } catch (err) {
    if (err instanceof Error && /no such column: screenshot_jpeg/i.test(err.message)) return notInstalled("screenshot_column_missing");
    throw err;
  }
  // Versioned: a retried runner replaces a picture under the same path, and the new address makes the
  // visitor's browser fetch it instead of the one it cached (the routes cache a picture for a day).
  const url = `${kept === "shot" && shot ? shotPath(scanId, shot.seq) : screenshotPath(scanId)}?v=${deps.now.getTime()}`;
  const text = shot && shot.seq > 0 ? `Looking at ${pagePath(shot.pageUrl)}` : "Took a picture of the home page as a visitor first sees it";
  const line = cleanEvent({ kind: "screenshot", text, data: shot ? { url, page: shot.pageUrl, seq: shot.seq } : { url }, at: deps.now.toISOString() });
  if (line) {
    await appendEvents(deps.db, { tenantId: job.tenantId, scanId, source: "runner", events: [line] }).catch((err: unknown) => {
      if (!eventsTableMissing(err)) throw err;
    });
  }
  return toolsJson(200, { ok: true, bytes: bytes.length, ...(shot ? { seq: shot.seq, walk: kept === "shot" } : {}) });
}

/** A page's path and query, for the feed ("Looking at /contact"). */
function pagePath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}` || "/";
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// upload-url
// ---------------------------------------------------------------------------

/** The object name: the runner's file name, sanitized, always ending .mp4. */
function objectName(fileName: string): string {
  const clean = sanitizeStorageFilename(fileName).slice(0, 116);
  return /\.mp4$/i.test(clean) ? clean : `${clean}.mp4`;
}

export async function handleToolsUploadUrl(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const b = auth.body;
  const ref = leaseRef(auth.producer, b);
  if ("field" in ref) return invalid(ref.field);
  if (b.files !== undefined) return handleContentUpload(ref, b, deps);
  const fileName = shortText(b.file_name, 255);
  if (!fileName) return invalid("file_name");
  const size = b.size_bytes;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_VIDEO_BYTES) {
    return invalid("size_bytes", { max_bytes: MAX_VIDEO_BYTES });
  }
  if (typeof b.sha256 !== "string" || !SHA256_RE.test(b.sha256)) return invalid("sha256");
  if (typeof b.md5 !== "string" || !MD5_RE.test(b.md5)) return invalid("md5");
  if (b.content_type !== "video/mp4") return invalid("content_type");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  if (!deps.storage) return notInstalled("storage_not_configured");

  const job = await jobUnderLease(deps.db, ref);
  if (!job) return leaseLost();
  if (job.toolKey !== "video_download") return invalid("job_id");
  const sameFile = job.uploadBytes === size && job.uploadSha256 === b.sha256 && job.uploadMd5 === b.md5;
  // Recorded earlier IN THIS LEASE (a new lease clears these): a different file now is a runner bug.
  if (job.uploadBytes !== null && !sameFile) return toolsRefuse(409, "upload_conflict");

  // Reserved once per job and kept for every later attempt.
  const assetId = job.assetId ?? randomUUID();
  const path = job.uploadPath ?? `${job.tenantId}/${assetId}/${deps.now.getTime()}_${randomUUID()}_${objectName(fileName)}`;
  if (!pathBelongsToTenant(job.tenantId, path) || !path.startsWith(`${job.tenantId}/${assetId}/`)) {
    console.error("[tools.upload-url] refused a storage path outside the job's own folder", { jobId: job.id, tenantId: job.tenantId });
    return toolsRefuse(500, "upload_url_failed");
  }

  const at = deps.now.toISOString();
  const expires = new Date(deps.now.getTime() + LEASE_SECONDS * 1000).toISOString();
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs
             SET asset_id = ?, upload_path = ?, upload_bytes = ?, upload_sha256 = ?, upload_md5 = ?,
                 status = 'running', stage = 'uploading', heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
           WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})
             AND (asset_id IS NULL OR asset_id = ?) AND (upload_path IS NULL OR upload_path = ?)
             AND (upload_bytes IS NULL OR (upload_bytes = ? AND upload_sha256 = ? AND upload_md5 = ?))`,
    args: [
      assetId, path, size, b.sha256, b.md5, at, expires, at,
      ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds,
      assetId, path, size, b.sha256, b.md5,
    ],
  });
  if (rs.rowsAffected !== 1) {
    // Moved since the read: the lease went, or another upload was recorded.
    return (await jobUnderLease(deps.db, ref)) ? toolsRefuse(409, "upload_conflict") : leaseLost();
  }

  let url: string;
  try {
    url = (await deps.storage.createSignedUploadUrl(path)).signedUrl;
  } catch (err) {
    console.error("[tools.upload-url] presign failed", { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    return toolsRefuse(500, "upload_url_failed");
  }
  return toolsJson(200, {
    ok: true,
    storage_path: path,
    // A bearer credential for ONE object for 15 minutes: never logged, here or on the runner.
    upload: { method: "PUT", url, headers: { "content-type": "video/mp4" }, expires_in: UPLOAD_URL_TTL_SECONDS },
  });
}

// ---------------------------------------------------------------------------
// complete
// ---------------------------------------------------------------------------

type VideoFacts = {
  width: number | null;
  height: number | null;
  duration_s: number | null;
  fps: number | null;
  vcodec: string | null;
  acodec: string | null;
  has_audio: boolean | null;
};

type SourceFacts = {
  platform: string;
  url: string;
  webpage_url: string | null;
  video_id: string | null;
  handle: string | null;
  uploader: string | null;
  uploader_url: string | null;
  channel: string | null;
  title: string | null;
  description: string | null;
  upload_date: string | null;
  view_count: number | null;
  like_count: number | null;
  comment_count: number | null;
  repost_count: number | null;
};

type Parsed<T> = { ok: true; value: T } | { ok: false; field: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function optText(v: unknown, max: number): string | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === "string" && v.length <= max ? v : undefined;
}

function optHttpUrl(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || v.length > 2048) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? v : undefined;
  } catch {
    return undefined;
  }
}

function optCount(v: unknown): number | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function optNumber(v: unknown, min: number): number | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === "number" && Number.isFinite(v) && v >= min ? v : undefined;
}

function parseVideo(v: unknown): Parsed<VideoFacts> {
  if (!isObj(v)) return { ok: false, field: "video" };
  const width = optNumber(v.width, 1);
  const height = optNumber(v.height, 1);
  const out = {
    width: width === undefined || (width !== null && !Number.isInteger(width)) ? undefined : width,
    height: height === undefined || (height !== null && !Number.isInteger(height)) ? undefined : height,
    duration_s: optNumber(v.duration_s, 0),
    fps: optNumber(v.fps, 0),
    vcodec: optText(v.vcodec, 40),
    acodec: optText(v.acodec, 40),
    has_audio: v.has_audio === null || v.has_audio === undefined ? null : typeof v.has_audio === "boolean" ? v.has_audio : undefined,
  };
  for (const [k, val] of Object.entries(out)) if (val === undefined) return { ok: false, field: `video.${k}` };
  return { ok: true, value: out as VideoFacts };
}

function parseSource(v: unknown): Parsed<SourceFacts> {
  if (!isObj(v)) return { ok: false, field: "source" };
  const url = optHttpUrl(v.url);
  const out = {
    platform: typeof v.platform === "string" && PLATFORMS[v.platform] ? v.platform : undefined,
    url: url === null ? undefined : url,
    webpage_url: optHttpUrl(v.webpage_url),
    video_id: optText(v.video_id, 120),
    handle: optText(v.handle, 120),
    uploader: optText(v.uploader, 120),
    uploader_url: optHttpUrl(v.uploader_url),
    channel: optText(v.channel, 120),
    title: optText(v.title, 300),
    description: optText(v.description, 600),
    upload_date: v.upload_date === null || v.upload_date === undefined ? null : typeof v.upload_date === "string" && /^\d{8}$/.test(v.upload_date) ? v.upload_date : undefined,
    view_count: optCount(v.view_count),
    like_count: optCount(v.like_count),
    comment_count: optCount(v.comment_count),
    repost_count: optCount(v.repost_count),
  };
  for (const [k, val] of Object.entries(out)) if (val === undefined) return { ok: false, field: `source.${k}` };
  return { ok: true, value: out as SourceFacts };
}

function parseExtractor(v: unknown): Parsed<{ tool_version: string | null; ytdlp_version: string | null }> {
  if (!isObj(v)) return { ok: false, field: "extractor" };
  const tool = optText(v.tool_version, 40);
  const ytdlp = optText(v.ytdlp_version, 40);
  if (tool === undefined) return { ok: false, field: "extractor.tool_version" };
  if (ytdlp === undefined) return { ok: false, field: "extractor.ytdlp_version" };
  return { ok: true, value: { tool_version: tool, ytdlp_version: ytdlp } };
}

/** An ETag as R2 sends it ("<md5>", quoted), as a bare lowercase hex string. */
const normalizedEtag = (etag: string | null) => (etag ?? "").replace(/"/g, "").trim().toLowerCase();

export async function handleToolsComplete(req: Request, deps: RunnerDeps): Promise<Response> {
  // The larger cap: a meeting's transcript comes back in this body.
  const auth = await authenticateToolsRequest(req, deps.env, deps.now, COMPLETE_BODY_MAX_BYTES);
  if (!auth.ok) return auth.response;
  const b = auth.body;
  // A system job's report names its tool; a download's never has (its shape is below, unchanged).
  if (isContentTool(b.tool_key)) {
    const ref = leaseRef(auth.producer, b);
    return "field" in ref ? invalid(ref.field) : handleContentComplete(ref, b.tool_key, b, deps);
  }
  if (b.tool_key !== undefined) {
    if (!isSystemRunnerTool(b.tool_key)) return invalid("tool_key");
    return completeSystemJob(auth.producer, b, b.tool_key, deps);
  }
  const ref = leaseRef(auth.producer, b);
  if ("field" in ref) return invalid(ref.field);
  if (typeof b.storage_path !== "string" || !b.storage_path || b.storage_path.length > 1024) return invalid("storage_path");
  const size = b.size_bytes;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_VIDEO_BYTES) return invalid("size_bytes", { max_bytes: MAX_VIDEO_BYTES });
  if (typeof b.sha256 !== "string" || !SHA256_RE.test(b.sha256)) return invalid("sha256");
  if (typeof b.md5 !== "string" || !MD5_RE.test(b.md5)) return invalid("md5");
  const video = parseVideo(b.video);
  if (!video.ok) return invalid(video.field);
  const source = parseSource(b.source);
  if (!source.ok) return invalid(source.field);
  const extractor = parseExtractor(b.extractor);
  if (!extractor.ok) return invalid(extractor.field);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");

  const job = await jobUnderLease(deps.db, ref);
  if (!job) return completeRepeatOrLost(deps.db, ref);
  if (job.toolKey !== "video_download") return invalid("job_id");
  // What upload-url recorded IN THIS LEASE, exactly.
  if (!job.uploadPath || !job.assetId || job.uploadPath !== b.storage_path) return invalid("storage_path");
  if (job.uploadBytes !== size) return invalid("size_bytes");
  if (job.uploadSha256 !== b.sha256) return invalid("sha256");
  if (job.uploadMd5 !== b.md5) return invalid("md5");
  const platform = typeof job.input.platform === "string" ? job.input.platform : "";
  if (source.value.platform !== platform || !PLATFORMS[platform]) return invalid("source.platform");
  if (!pathBelongsToTenant(job.tenantId, job.uploadPath)) return toolsRefuse(500, "complete_failed");
  if (!deps.storage) return notInstalled("storage_not_configured");

  // The object must be there, whole: the size recorded, and an ETag equal to the
  // MD5 recorded (a single-part PUT's ETag is its MD5). Nothing is written otherwise.
  let head: { size: number; etag: string | null } | null;
  try {
    head = await deps.storage.info(job.uploadPath);
  } catch (err) {
    console.error("[tools.complete] storage HEAD failed", { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    return toolsRefuse(500, "complete_failed");
  }
  if (!head) return toolsRefuse(422, "upload_mismatch", { detail: "missing" });
  if (Number(head.size) !== size) return toolsRefuse(422, "upload_mismatch", { detail: "size" });
  if (normalizedEtag(head.etag) !== b.md5) return toolsRefuse(422, "upload_mismatch", { detail: "etag" });

  const statements = completeStatements(job, ref, { size, sha256: b.sha256, md5: b.md5, video: video.value, source: source.value, extractor: extractor.value }, deps.now);
  const results = await deps.db.batch(statements, "write");
  if (results[results.length - 1].rowsAffected !== 1) return completeRepeatOrLost(deps.db, ref);
  return toolsJson(200, { ok: true, asset_id: job.assetId, duplicate: false });
}

/**
 * A system job's report (lib/meet/recording.ts): the transcript of a meeting,
 * or the PC's word that it deleted its copy. Same discipline as a download's:
 * every field checked, the write guarded on this lease, the job's "done" last,
 * a repeat of a finished report a success. A transcript that lands frees the
 * relay: its first batch of chunks is deleted here, the rest on the sweeps.
 */
async function completeSystemJob(
  producer: ToolsProducer,
  b: Record<string, unknown>,
  toolKey: SystemRunnerToolKey,
  deps: RunnerDeps,
): Promise<Response> {
  const ref = leaseRef(producer, b);
  if ("field" in ref) return invalid(ref.field);
  if (toolKey === "ai_audit_pdf") return completeAuditPdf(ref, b, deps);
  if (toolKey === "ai_audit_model") return completeAuditModel(ref, b, deps);
  if (toolKey === "ai_audit_search") return completeAuditSearch(ref, b, deps);
  if (toolKey === "site_scan_enrich") return completeSiteScanEnrich(ref, b, deps);
  const transcript = toolKey === "meet_transcribe" ? parseTranscriptReport(b) : null;
  const deleted = toolKey === "meet_delete_local" ? parseDeleteLocalReport(b) : null;
  if (transcript && !transcript.ok) return invalid(transcript.field);
  if (deleted && !deleted.ok) return invalid(deleted.field);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  // Both reports write this computer's copy (bravo__240's meet_local_copies).
  if (!(await meetLocalCopiesInstalled(deps.db))) return notInstalled("tables_missing");

  const job = await jobUnderLease(deps.db, ref);
  if (!job) return systemRepeatOrLost(deps.db, ref, toolKey);
  if (job.toolKey !== toolKey) return invalid("tool_key");
  const roomId = typeof job.input.room_id === "string" ? job.input.room_id : "";
  if (!roomId) {
    console.error("[tools.complete] a meeting job without its room", { jobId: job.id });
    return toolsRefuse(500, "complete_failed");
  }
  const lease = { runnerKey: ref.runnerKey, leaseId: ref.leaseId, tenantIds: ref.tenantIds };
  const statements =
    transcript?.ok
      ? meetTranscribeCompleteStatements(job, roomId, lease, transcript.value, deps.now)
      : deleted?.ok
        ? meetDeleteLocalCompleteStatements(job, roomId, lease, deleted.value, deps.now)
        : null;
  if (!statements) return invalid("tool_key");
  const results = await deps.db.batch(statements, "write");
  if (results[results.length - 1].rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, toolKey);
  if (toolKey === "meet_transcribe") {
    try {
      await removeRelayChunks(deps.db, deps.meetStorage ?? null, { tenantIds: [job.tenantId], roomId }, undefined, deps.now);
    } catch (err) {
      console.error("[tools.complete] the relay cleanup failed; the sweeps will retry it", {
        jobId: job.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return toolsJson(200, { ok: true, duplicate: false });
}

/**
 * The Mac's printed PDF of a Free AI Audit version (lib/ai-audit/pdf.ts). The
 * bytes arrive in this body (COMPLETE_BODY_MAX_BYTES), are checked against the
 * reported hash and size, stored privately, and stamped on the version only if
 * it is still the version printed. A version that moved on (CC reopened it)
 * finishes the job without storing anything. A storage outage answers 503 so
 * the runner tries again on its next run.
 */
async function completeAuditPdf(ref: LeaseRef, b: Record<string, unknown>, deps: RunnerDeps): Promise<Response> {
  const report = parsePdfReport(b);
  if (!report.ok) return invalid(report.field);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return systemRepeatOrLost(deps.db, ref, "ai_audit_pdf");
  if (job.toolKey !== "ai_audit_pdf") return invalid("tool_key");
  const stored = await storePdf(deps.db, deps.aiAuditPdfStorage ?? null, { tenantId: job.tenantId, jobInput: job.input, report: report.value, now: deps.now });
  if (!stored.ok && (stored.error === "storage_not_configured" || stored.error.startsWith("storage:"))) {
    console.error("[tools.complete] the audit PDF could not be stored; the runner will retry", { jobId: job.id, error: stored.error });
    return toolsRefuse(503, "storage_unavailable");
  }
  if (!stored.ok && (stored.error === "pdf_hash_mismatch" || stored.error === "pdf_size_mismatch" || stored.error === "not_a_pdf")) {
    return toolsRefuse(422, "pdf_rejected", { detail: stored.error });
  }
  const at = deps.now.toISOString();
  const result = stored.ok ? { stored: true, pages: report.value.pages, bytes: report.value.bytes } : { stored: false, reason: stored.error };
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = ?, error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
    args: [JSON.stringify(result), at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  if (rs.rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, "ai_audit_pdf");
  return toolsJson(200, { ok: true, duplicate: false, stored: stored.ok });
}

/**
 * The VPS's enrichment of a free scan (lib/site-scan/enrich-job.ts): every field checked and
 * capped, stored on the scan only if it is still waiting, the job's "done" guarded on this lease.
 */
async function completeSiteScanEnrich(ref: LeaseRef, b: Record<string, unknown>, deps: RunnerDeps): Promise<Response> {
  const report = parseEnrichReport(b);
  if (!report.ok) return invalid(report.field);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return systemRepeatOrLost(deps.db, ref, "site_scan_enrich");
  if (job.toolKey !== "site_scan_enrich") return invalid("tool_key");
  // The scan write and the job's completion commit together, each under this runner's lease: a
  // runner that paused past its lease cannot overwrite the report of the runner that took over.
  const lease = { jobId: ref.jobId, runnerKey: ref.runnerKey, leaseId: ref.leaseId };
  const scanWrite = enrichReportStatement({ tenantId: job.tenantId, jobInput: job.input, report: report.value, now: deps.now }, lease);
  const at = deps.now.toISOString();
  const complete = (applied: boolean) => ({
    sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = ?, error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
    args: [JSON.stringify({ applied, segments: report.value.enrich.segments.length, prospects: report.value.enrich.prospects.length }), at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  let applied = false;
  let completed: number;
  if (scanWrite) {
    // `applied` is only known after the scan write, so it is recorded by a second guarded update in the same transaction.
    const tx = await deps.db.transaction("write");
    try {
      applied = (await tx.execute(scanWrite)).rowsAffected === 1;
      completed = (await tx.execute(complete(applied))).rowsAffected;
      if (completed === 1) await tx.commit();
      else await tx.rollback();
    } finally {
      tx.close();
    }
  } else {
    completed = (await deps.db.execute(complete(false))).rowsAffected;
  }
  if (completed !== 1) return systemRepeatOrLost(deps.db, ref, "site_scan_enrich");
  // The live page's feed ends on the report, not on the runner's last picture.
  if (applied && typeof job.input.scan_id === "string") await announceReportReady(deps.db, { tenantId: job.tenantId, scanId: job.input.scan_id, now: deps.now });
  return toolsJson(200, { ok: true, duplicate: false, applied });
}

/** The Mac's answer to one extraction window: checked, kept on the job as facts only, and the run finished when it was the last. */
const MODEL_TEXT_MAX_CHARS = 200_000;
async function completeAuditModel(ref: LeaseRef, b: Record<string, unknown>, deps: RunnerDeps): Promise<Response> {
  if (typeof b.text !== "string" || b.text.length > MODEL_TEXT_MAX_CHARS) return invalid("text");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return systemRepeatOrLost(deps.db, ref, "ai_audit_model");
  if (job.toolKey !== "ai_audit_model") return invalid("tool_key");
  if (job.input.purpose === "write") return completeAuditWrite(job, ref, b.text, deps);
  // A claim made while the switch was on does not grandfather its answer.
  // Recheck here, inside checkWindowAnswer, and again after the durable write:
  // a late answer is acknowledged but retained nowhere.
  const deferredBeforeCheck = !aiAuditModelSearchEnabled();
  const checked = deferredBeforeCheck ? ({ ok: false, code: "not_permitted" } as const) : await checkWindowAnswer(deps.db, job.tenantId, job.input, b.text);
  const deferredBeforeSave = deferredBeforeCheck || !aiAuditModelSearchEnabled();
  const at = deps.now.toISOString();
  const resultJson = deferredBeforeSave ? JSON.stringify({ discarded: "model_search_deferred" }) : checked.ok ? JSON.stringify({ window: checked.result }) : JSON.stringify({ discarded: checked.code });
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = ?, error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
    args: [resultJson, at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  if (rs.rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, "ai_audit_model");
  const stepId = typeof job.input.step_id === "string" ? job.input.step_id : "";
  if (stepId) {
    try {
      await finishMacExtractionIfComplete(deps.db, job.tenantId, stepId, deps.now, { alert: deps.aiAuditAlert ?? writeAgentAlert });
    } catch (err) {
      // The window is stored; the tick's sweep finishes the run.
      console.error("[tools.complete] finishing the extraction failed; the tick will retry", { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const discarded = deferredBeforeSave || !aiAuditModelSearchEnabled();
  return toolsJson(200, { ok: true, duplicate: false, kept: discarded || !checked.ok ? 0 : checked.result.kept.length, ...(discarded ? { discarded: true } : {}) });
}

/**
 * The Mac's web search for an audit's research: checked (public web addresses only, at most twelve
 * pages), and kept on the job as that list only, never the model's own text. The research's next
 * phase reads each page itself (lib/ai-audit/research.ts).
 */
async function completeAuditSearch(ref: LeaseRef, b: Record<string, unknown>, deps: RunnerDeps): Promise<Response> {
  if (typeof b.text !== "string" || b.text.length > MODEL_TEXT_MAX_CHARS) return invalid("text");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  const job = await jobUnderLease(deps.db, ref);
  if (!job) return systemRepeatOrLost(deps.db, ref, "ai_audit_search");
  if (job.toolKey !== "ai_audit_search") return invalid("tool_key");
  const at = deps.now.toISOString();
  if (!aiAuditModelSearchEnabled()) {
    const rs = await deps.db.execute({
      sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = '{"discarded":"model_search_deferred"}', error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
            WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
      args: [at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
    });
    if (rs.rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, "ai_audit_search");
    return toolsJson(200, { ok: true, duplicate: false, discarded: true, results: 0, unreadable: false });
  }
  const checked = checkSearchAnswer(b.text);
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = ?, error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
    args: [JSON.stringify({ search: checked }), at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  if (rs.rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, "ai_audit_search");
  return toolsJson(200, { ok: true, duplicate: false, results: checked.results.length, unreadable: checked.unreadable });
}

/**
 * The Mac's prose for an audit's opening: the job is closed first (it keeps
 * only what was decided, never the model's text), then the answer is checked
 * and put in the draft if the draft is still the one the pass read.
 */
async function completeAuditWrite(job: { id: string; tenantId: string; input: Record<string, unknown> }, ref: LeaseRef, text: string, deps: RunnerDeps): Promise<Response> {
  const at = deps.now.toISOString();
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'done', stage = NULL, result_json = '{"write":"received"}', error_code = NULL, error_message = NULL, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})`,
    args: [at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  if (rs.rowsAffected !== 1) return systemRepeatOrLost(deps.db, ref, "ai_audit_model");
  try {
    const done = await finishWriting(deps.db, { tenantId: job.tenantId, jobInput: job.input, text, now: deps.now, alert: deps.aiAuditAlert ?? writeAgentAlert });
    return toolsJson(200, { ok: true, duplicate: false, written: done.ok ? done.written : false, withheld: done.ok ? done.withheld : 0 });
  } catch (err) {
    // The job is closed already: the pass must not be left running with nothing to finish it (review of phase 4, F9).
    console.error("[tools.complete] the prose pass could not be finished", err instanceof Error ? (err.stack ?? err.message) : String(err));
    const stepId = typeof job.input.step_id === "string" ? job.input.step_id : "";
    if (stepId) await cancelWriting(deps.db, job.tenantId, stepId, "write_failed", deps.now).catch(() => false);
    return toolsJson(200, { ok: true, duplicate: false, written: false, withheld: 0 });
  }
}

async function systemRepeatOrLost(db: Client, ref: LeaseRef, toolKey: SystemRunnerToolKey): Promise<Response> {
  const job = await jobInTenants(db, ref.tenantIds, ref.jobId);
  if (job && job.toolKey === toolKey && job.status === "done" && job.claimedBy === ref.runnerKey && job.leaseId === ref.leaseId) {
    return toolsJson(200, { ok: true, duplicate: true });
  }
  return leaseLost();
}

// ---------------------------------------------------------------------------
// download-urls (Oasis Meet)
// ---------------------------------------------------------------------------

/**
 * One page of signed GET URLs for a claimed meet_transcribe job's chunks:
 * exactly the ones its claim declared, in a fixed order, from `offset` (default
 * 0), at most `limit` (default and cap DOWNLOAD_PAGE_MAX), each valid
 * DOWNLOAD_URL_TTL_SECONDS. `next_offset` is null on the last page. A bearer
 * credential per object: never logged, here or on the runner.
 */
export async function handleToolsDownloadUrls(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  const offset = auth.body.offset ?? 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return invalid("offset");
  const limit = auth.body.limit ?? DOWNLOAD_PAGE_MAX;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) return invalid("limit");
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");
  if (!(await meetRecordingTablesInstalled(deps.db))) return notInstalled("tables_missing");
  if (!deps.meetStorage) return notInstalled("storage_not_configured");

  const job = await jobUnderLease(deps.db, ref);
  if (!job) return leaseLost();
  if (job.toolKey !== "meet_transcribe") return invalid("job_id");
  const page = await meetDownloadFiles(deps.db, deps.meetStorage, job, { offset, limit });
  // The recording is no longer this job's (deleted, or handed to a newer job): the lease is as good as lost.
  if (!page) return leaseLost();
  return toolsJson(200, {
    ok: true,
    files: page.files,
    total: page.total,
    next_offset: page.nextOffset,
    expires_in: DOWNLOAD_URL_TTL_SECONDS,
  });
}

/** A repeat for a job this runner and lease already finished is a success; anything else lost the lease. */
async function completeRepeatOrLost(db: Client, ref: LeaseRef): Promise<Response> {
  const job = await jobInTenants(db, ref.tenantIds, ref.jobId);
  if (job && job.status === "done" && job.claimedBy === ref.runnerKey && job.leaseId === ref.leaseId && job.assetId) {
    return toolsJson(200, { ok: true, asset_id: job.assetId, duplicate: true });
  }
  return leaseLost();
}

/**
 * The Library asset, its video row and the job's "done", in that order. Each
 * insert runs only while this lease still holds the job; the job's update goes
 * LAST (every guard above it sees the job as it was) and is the commit signal:
 * rowsAffected 1 = all three landed.
 */
function completeStatements(
  job: ToolJob,
  ref: LeaseRef,
  f: {
    size: number;
    sha256: string;
    md5: string;
    video: VideoFacts;
    source: SourceFacts;
    extractor: { tool_version: string | null; ytdlp_version: string | null };
  },
  now: Date,
): InStatement[] {
  const at = now.toISOString();
  const tenant = job.tenantId;
  const assetId = job.assetId as string;
  const path = job.uploadPath as string;
  const p = PLATFORMS[f.source.platform];
  const videoId = f.source.video_id?.trim() || null;
  const title = (f.source.title?.trim() || `${p.name} video${videoId ? ` ${videoId}` : ""}`).slice(0, 200);
  const meta = {
    tool: "video_download",
    tool_job_id: job.id,
    rights_status: "unknown",
    source: {
      platform: f.source.platform,
      url: f.source.url,
      webpage_url: f.source.webpage_url,
      video_id: videoId,
      handle: f.source.handle,
      uploader: f.source.uploader,
      uploader_url: f.source.uploader_url,
      channel: f.source.channel,
      title: f.source.title,
      description: f.source.description,
      upload_date: f.source.upload_date,
      metrics: {
        view_count: f.source.view_count,
        like_count: f.source.like_count,
        comment_count: f.source.comment_count,
        repost_count: f.source.repost_count,
      },
    },
    file: {
      sha256: f.sha256,
      md5: f.md5,
      bytes: f.size,
      width: f.video.width,
      height: f.video.height,
      fps: f.video.fps,
      vcodec: f.video.vcodec,
      acodec: f.video.acodec,
      has_audio: f.video.has_audio,
    },
    extractor: f.extractor,
  };
  const tin = sqlPlaceholders(ref.tenantIds.length);
  const leaseHolds = `EXISTS (SELECT 1 FROM tool_jobs WHERE ${LEASE_GUARD} AND tenant_id IN (${tin}) AND upload_path = ?)`;
  const leaseArgs = [ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds, path];
  return [
    {
      // `source` is unique per workspace (marketing_asset_tenant_source_unique_idx),
      // so it names this run: two downloads are two assets.
      sql: `INSERT INTO marketing_asset (id, tenant_id, title, channel, format, status, source, author_agent, author_email,
                                         brand_slug, brand_name, asset_type, media_urls, slide_count, platforms, duration_s,
                                         meta, created_at, updated_at)
            SELECT ?, ?, ?, ?, 'video', 'draft', ?, 'human', ?, 'downloads', 'Downloads', 'video', '[]', 1, '[]', ?, ?, ?, ?
            WHERE ${leaseHolds}
              AND NOT EXISTS (SELECT 1 FROM marketing_asset WHERE tenant_id = ? AND id = ?)`,
      args: [
        assetId, tenant, title, p.channel, `tool:video_download:${job.id}`,
        job.createdByEmail || `profile:${job.createdBy}`, f.video.duration_s, JSON.stringify(meta), at, at,
        ...leaseArgs, tenant, assetId,
      ],
    },
    {
      sql: `INSERT INTO marketing_asset_media (tenant_id, asset_id, kind, storage_bucket, storage_path, mime, bytes, width, height, label, created_at)
            SELECT ?, ?, 'video', ?, ?, 'video/mp4', ?, ?, ?, ?, ?
            WHERE ${leaseHolds}
              AND NOT EXISTS (SELECT 1 FROM marketing_asset_media WHERE tenant_id = ? AND asset_id = ? AND kind = 'video')`,
      args: [
        tenant, assetId, MARKETING_MEDIA_BUCKET, path, f.size, f.video.width, f.video.height,
        `${p.name}${videoId ? ` ${videoId}` : ""}`, at,
        ...leaseArgs, tenant, assetId,
      ],
    },
    {
      sql: `UPDATE tool_jobs
               SET status = 'done', stage = NULL, asset_id = ?, result_json = ?, error_code = NULL, error_message = NULL,
                   finished_at = ?, updated_at = ?
             WHERE ${LEASE_GUARD} AND tenant_id IN (${tin}) AND upload_path = ?
               AND EXISTS (SELECT 1 FROM marketing_asset WHERE tenant_id = ? AND id = ?)
               AND EXISTS (SELECT 1 FROM marketing_asset_media WHERE tenant_id = ? AND asset_id = ? AND storage_path = ?)`,
      args: [
        assetId, JSON.stringify({ asset_id: assetId, title, platform: f.source.platform }), at, at,
        ...leaseArgs, tenant, assetId, tenant, assetId, path,
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// fail
// ---------------------------------------------------------------------------

export async function handleToolsFail(req: Request, deps: RunnerDeps): Promise<Response> {
  const auth = await authenticateToolsRequest(req, deps.env, deps.now);
  if (!auth.ok) return auth.response;
  const ref = leaseRef(auth.producer, auth.body);
  if ("field" in ref) return invalid(ref.field);
  if (!isRunnerCodeShape(auth.body.error_code)) return invalid("error_code");
  const code = storedRunnerCode(auth.body.error_code);
  if (!(await toolTablesInstalled(deps.db))) return notInstalled("tables_missing");

  const at = deps.now.toISOString();
  const rs = await deps.db.execute({
    sql: `UPDATE tool_jobs SET status = 'failed', stage = NULL, error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
          WHERE ${LEASE_GUARD} AND tenant_id IN (${sqlPlaceholders(ref.tenantIds.length)})
          RETURNING tenant_id, upload_path, result_json`,
    args: [code, toolErrorLine(code, "runner"), at, at, ref.jobId, ref.runnerKey, ref.leaseId, ...ref.tenantIds],
  });
  const row = rs.rows[0];
  if (!row) {
    const job = await jobInTenants(deps.db, ref.tenantIds, ref.jobId);
    if (job && job.status === "failed" && job.claimedBy === ref.runnerKey && job.leaseId === ref.leaseId) {
      return toolsJson(200, { ok: true, duplicate: true });
    }
    return leaseLost();
  }
  const path = row.upload_path === null || row.upload_path === undefined ? null : String(row.upload_path);
  let result: unknown = null;
  try { result = JSON.parse(String(row.result_json ?? "null")); } catch { /* Non-JSON old rows have only upload_path. */ }
  const paths = [...new Set([...(path ? [path] : []), ...contentUploadPaths(result)])];
  await removeUnusedUploads(deps.storage, paths.map(p => ({ tenantId: String(row.tenant_id), path: p })), "fail");
  return toolsJson(200, { ok: true, duplicate: false });
}

// ---------------------------------------------------------------------------
// Production storage
// ---------------------------------------------------------------------------

/**
 * The marketing-media bucket on R2, or null when R2 is not configured: never
 * the Supabase fallback lib/supabase-server.ts keeps for other callers.
 */
export async function r2ToolStorage(): Promise<ToolStorage | null> {
  if (!r2Configured()) return null;
  const bucket = r2StorageSurface().from(MARKETING_MEDIA_BUCKET);
  return {
    async createSignedUploadUrl(path) {
      const r = await bucket.createSignedUploadUrl(path);
      if (r.error || !r.data?.signedUrl) throw new Error(r.error?.message || "no signed URL");
      return { signedUrl: r.data.signedUrl };
    },
    async info(path) {
      const r = await bucket.info(path);
      if (r.error) {
        if (r.error.status === 404) return null;
        throw new Error(r.error.message);
      }
      return r.data ? { size: Number(r.data.size), etag: r.data.etag } : null;
    },
    async remove(path) {
      const r = await bucket.remove([path]);
      if (r.error) throw new Error(r.error.message);
    },
  };
}
