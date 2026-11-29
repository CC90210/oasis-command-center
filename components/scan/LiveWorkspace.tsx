"use client";

import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { ScanEvent } from "@/lib/site-scan/events";
import { liveCounts, nowLine, stagesSeen } from "@/lib/site-scan/feed-view";
import type { ScanView } from "@/lib/site-scan/types";
import { CompetitorRadar } from "@/components/scan/CompetitorRadar";
import { ScanNotes } from "@/components/scan/ScanNotes";
import { SiteViewport } from "@/components/scan/SiteViewport";
import { StageRail } from "@/components/scan/StageRail";
import { spoken, useChangedAt, usePacedCount, useSecondsSince } from "@/components/scan/usePaced";

/**
 * The scan at work: what it has found on the left (ScanNotes), the site it has open on the right
 * (SiteViewport), the stages along the top. One pace for all of it (usePacedCount), so a number never
 * runs ahead of the line that earned it. A scan that was already over when the page opened (a
 * permalink) is shown whole, and can be replayed.
 */

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="mt-1.5 text-[12.5px] text-fg-dim">{label}</dt>
      <dd className="font-display text-[26px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-fg">{value}</dd>
    </div>
  );
}

export function LiveWorkspace({ scan, events, finished, wasFinished, stopped = false }: { scan: ScanView | null; events: ScanEvent[]; finished: boolean; wasFinished: boolean; stopped?: boolean }) {
  const [replay, setReplay] = useState(0);
  // Lines wait for the scan's first state: the stream sends a permalink's lines before it, and they
  // must not be paced (and followed down the notes) as if this visitor were watching the scan run.
  const total = scan ? events.length : 0;
  const shownCount = usePacedCount(total, wasFinished && replay === 0, replay);
  const shown = events.slice(0, shownCount);
  const catching = shownCount < total;
  // `stopped`: the scan cannot be followed (an expired link): never drawn as still working.
  const live = !stopped && (!finished || catching);
  const failed = scan?.status === "failed";

  // The clock the visitor sees runs on this browser: from the first line shown, and since the newest.
  const [startedAt, setStartedAt] = useState<number | null>(null);
  useEffect(() => {
    if (shownCount === 0) setStartedAt(null);
    else setStartedAt((at) => at ?? Date.now());
  }, [shownCount]);
  const elapsed = useSecondsSince(startedAt, live);
  const quietFor = useSecondsSince(useChangedAt(shownCount), live);
  // Over: the scan's own length, from the server's first line to its last.
  const finishedIn = !live && events.length > 1 ? Math.max(1, Math.round((new Date(events[events.length - 1].at).getTime() - new Date(events[0].at).getTime()) / 1_000)) : null;

  // The server's stages, unless the screen is still revealing lines the server has finished with
  // (a replay, or a live scan's last burst): then the stages the shown lines prove.
  const stages = scan ? (finished && catching ? stagesSeen(shown, scan.stages) : scan.stages) : [];
  const running = stages.find((s) => s.state === "running") ?? null;
  // The last stage's title is "Report ready": while it is still running, it is being finished.
  const runningTitle = running ? (running.key === "done" ? "Finishing the report" : running.title) : null;
  const now = live ? (nowLine(shown, runningTitle) ?? "Starting the scan") : null;
  const headline = stopped ? "This scan has ended" : failed ? "The scan stopped" : live ? (runningTitle ?? "Starting the scan") : "Report ready";
  const c = liveCounts(shown);

  return (
    <section aria-label="The scan, live" className="overflow-hidden rounded-2xl bg-ops-panel/50 ring-1 ring-white/[0.07] backdrop-blur-sm">
      <header className="px-5 pt-5 sm:px-7 sm:pt-6">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
              {live ? <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-signal/60" /> : null}
              <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${live ? "bg-signal" : failed || stopped ? "bg-status-warm" : "bg-status-engaged"}`} />
            </span>
            <h2 className="truncate font-display text-[18px] font-semibold tracking-[-0.01em] text-fg sm:text-[19px]" aria-live="polite">
              {headline}
            </h2>
          </div>
          <div className="flex min-w-0 items-center gap-4 text-[13px] text-fg-dim">
            <span className="min-w-0 max-w-[16rem] truncate font-data text-[12.5px] text-fg-muted">{scan?.domain ?? ""}</span>
            {live && startedAt !== null ? <span className="shrink-0 whitespace-nowrap tabular-nums">{spoken(elapsed)}</span> : finishedIn !== null ? <span className="shrink-0 whitespace-nowrap tabular-nums">{spoken(finishedIn)}</span> : null}
            {!live && !stopped && events.length > 0 ? (
              <button
                type="button"
                onClick={() => setReplay((n) => n + 1)}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-fg-muted hover:bg-white/[0.05] hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Replay the scan
              </button>
            ) : null}
          </div>
        </div>
        <StageRail stages={stages} className="mt-4" />
      </header>

      <div className="grid gap-5 p-5 sm:p-7 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] lg:gap-6">
        <ScanNotes events={shown} live={live} now={now} quietFor={quietFor} finishedIn={finishedIn} className="h-[min(560px,72vh)] lg:h-[600px]" />
        <div className="order-first flex min-w-0 flex-col gap-5 lg:order-none">
          <SiteViewport events={shown} siteUrl={scan?.url ?? ""} live={live} />
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
            <Stat label="Pages read" value={String(c.pages)} />
            <Stat label="Checks in place" value={c.checks ? `${c.checksYes}/${c.checks}` : "–"} />
            <Stat label="Score" value={c.score === null ? "–" : String(c.score)} />
            {c.matched !== null ? <Stat label="Businesses matched" value={String(c.matched)} /> : c.groups ? <Stat label="Buyer groups" value={String(c.groups)} /> : null}
          </dl>
          <CompetitorRadar events={shown} />
        </div>
      </div>
    </section>
  );
}
