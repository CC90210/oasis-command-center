import type { ScanStage, ScanView } from "@/lib/site-scan/types";

/**
 * The scan's stages as one rail: done in cyan, the running one with light moving through it, the
 * rest waiting. A stage the scan finished without (no close business to match, so no email) is drawn
 * dashed and says so, never dark like a fault.
 */

const SHORT: Readonly<Record<ScanStage, string>> = {
  read: "Read",
  health: "Health",
  profile: "What you sell",
  segments: "Buyers",
  prospects: "Nearby",
  email: "First email",
  score: "Score",
  done: "Report",
};

type Stage = ScanView["stages"][number];

const PLACEHOLDER: Stage[] = (Object.keys(SHORT) as ScanStage[]).map((key) => ({ key, title: SHORT[key], state: "pending" }));

export function StageRail({ stages, className = "" }: { stages: Stage[]; className?: string }) {
  const list = stages.length ? stages : PLACEHOLDER;
  const done = list.filter((s) => s.state === "done" || s.state === "skipped").length;
  return (
    <ol className={`grid gap-1.5 ${className}`} style={{ gridTemplateColumns: `repeat(${list.length}, minmax(0, 1fr))` }} role="progressbar" aria-label="Scan progress" aria-valuemin={0} aria-valuemax={list.length} aria-valuenow={done}>
      {list.map((s) => (
        <li key={s.key} className="min-w-0" title={s.state === "skipped" ? `${s.title}: skipped for this site` : s.title}>
          <span
            className={`block h-[3px] rounded-full ${s.state === "done" ? "bg-signal" : s.state === "running" ? "scan-stage-run" : s.state === "skipped" ? "scan-stage-skip" : "bg-white/[0.07]"}`}
            aria-hidden="true"
          />
          <span
            className={`mt-2 hidden truncate text-[12px] leading-none sm:block ${s.state === "running" ? "font-medium text-signal" : s.state === "done" ? "text-fg-muted" : "text-fg-dim"}`}
          >
            {SHORT[s.key]}
            {s.state === "skipped" ? <span className="sr-only"> (skipped)</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
