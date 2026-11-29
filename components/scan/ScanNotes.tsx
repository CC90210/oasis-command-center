"use client";

import { useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowDown, Check, Gauge, LoaderCircle, MapPin, TriangleAlert } from "lucide-react";
import type { ScanEvent } from "@/lib/site-scan/events";
import { CHAPTER_OF, chaptersOf, checkDetail, checkStatus, checkTitle, CHECK_GROUPS, fixOf, isPageRead, splitFinding, type Chapter } from "@/lib/site-scan/feed-view";
import { Mark } from "@/components/scan/Mark";
import { ScoreDial } from "@/components/scan/ScoreDial";
import { TechnicalLog } from "@/components/scan/TechnicalLog";
import { spoken } from "@/components/scan/usePaced";

/**
 * What the scan has found, told as it happens: one chapter per kind of work (reading the site, what
 * buyers and Google find, what the site says, the score, matching the business, the email setup),
 * each with a one-line summary and its findings drawn as what they are: pages, marks, values, bars.
 * The newest work sits at the bottom beside a "now" line that never goes quiet: it says what the scan
 * is doing and for how long. Every finding is a line the server stored (lib/site-scan/feed-view.ts);
 * the full record is one click away (TechnicalLog).
 *
 * Motion: findings arrive by rising into place on a spring and marks pop in with a little weight.
 * Nothing fades: a line that is written stays where it landed.
 */

const RISE = { initial: { y: 10 }, animate: { y: 0 }, transition: { type: "spring", stiffness: 340, damping: 28 } } as const;
const POP = { initial: { scale: 0.55, y: 6 }, animate: { scale: 1, y: 0 }, transition: { type: "spring", stiffness: 420, damping: 19 } } as const;

type Props = {
  /** The lines shown so far (paced by LiveWorkspace). */
  events: ScanEvent[];
  live: boolean;
  /** What the scan is doing now (feed-view nowLine), or null. */
  now: string | null;
  /** Seconds since the newest line appeared on this screen. */
  quietFor: number;
  /** How long the whole scan took, once it is over. */
  finishedIn: number | null;
  className?: string;
};

export function ScanNotes({ events, live, now, quietFor, finishedIn, className = "" }: Props) {
  const scroller = useRef<HTMLDivElement | null>(null);
  // A live scan follows its newest line; a finished one (a shared link) opens at the start of the
  // story, so lines only pull the view down while the scan is live. A replay follows again.
  const [pinned, setPinned] = useState(true);
  // Lines were shown while the scan was live (this visitor watched it, or a replay): its last lines,
  // landing as it ends, are followed too. A permalink opened finished never was, and stays at the top.
  const watched = useRef(false);
  useEffect(() => {
    if (live && events.length > 0) watched.current = true;
  }, [live, events.length]);
  useEffect(() => {
    if (live) setPinned(true);
  }, [live]);
  const chapters = chaptersOf(events, !live);
  const lastFinding = [...events].reverse().find((e) => e.kind !== "note");
  const activeKey = live && lastFinding && lastFinding.kind !== "note" ? CHAPTER_OF[lastFinding.kind] : undefined;

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned && (live || watched.current)) el.scrollTop = el.scrollHeight;
  }, [events.length, pinned, live]);

  return (
    <div className={`flex min-h-0 flex-col overflow-hidden rounded-xl bg-ops-panel/80 ring-1 ring-white/[0.07] ${className}`}>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
        className="relative min-h-0 flex-1 overflow-y-auto px-5 pb-3 pt-5 sm:px-6"
        role="log"
        aria-live="polite"
        aria-label="What the scan has found so far"
      >
        {chapters.length === 0 ? (
          <p className="flex items-center gap-3 text-[14px] text-fg-muted">
            <LoaderCircle className="h-4 w-4 animate-spin text-signal" aria-hidden="true" />
            {now ?? "Connecting to the scanner"}&hellip;
          </p>
        ) : (
          chapters.map((c, i) => <ChapterView key={c.key} chapter={c} active={c.key === activeKey} last={i === chapters.length - 1} finishedIn={finishedIn} />)
        )}
      </div>

      {live && chapters.length ? (
        <div className="flex items-center gap-3 border-t border-white/[0.06] bg-ops-void/40 px-5 py-3 sm:px-6">
          <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-signal" aria-hidden="true" />
          <p className="min-w-0 flex-1 truncate text-[13.5px] text-fg" title={now ?? undefined}>
            {now ?? "Working"}
          </p>
          <span className="shrink-0 text-[12.5px] tabular-nums text-fg-dim" aria-hidden="true">
            {spoken(quietFor)}
          </span>
          {!pinned ? (
            <button
              type="button"
              onClick={() => setPinned(true)}
              className="shrink-0 rounded-md px-2 py-1 text-[12.5px] text-signal hover:bg-signal/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
            >
              Back to live
            </button>
          ) : null}
        </div>
      ) : null}

      <TechnicalLog events={events} />
    </div>
  );
}

function ChapterView({ chapter, active, last, finishedIn }: { chapter: Chapter; active: boolean; last: boolean; finishedIn: number | null }) {
  const ended = chapter.key === "done";
  const failed = chapter.key === "error";
  return (
    <section className={`relative pl-8 ${last ? "pb-2" : "pb-6"}`} aria-label={chapter.title}>
      {/* The thread through the chapters: the scan is one sequence of work, in the order it happened. */}
      {!last ? <span className="absolute bottom-0 left-[8.5px] top-6 w-px bg-white/[0.07]" aria-hidden="true" /> : null}
      <span className="absolute left-0 top-[1px] flex h-[18px] w-[18px] items-center justify-center" aria-hidden="true">
        {active ? (
          <LoaderCircle className="h-[18px] w-[18px] animate-spin text-signal" />
        ) : failed ? (
          <TriangleAlert className="h-4 w-4 text-status-warm" />
        ) : (
          <span className={`flex h-[18px] w-[18px] items-center justify-center rounded-full ${ended ? "bg-status-engaged text-ops-void" : "bg-signal/15 text-signal"}`}>
            <Check className="h-3 w-3" strokeWidth={3} />
          </span>
        )}
      </span>
      <header className="flex items-baseline justify-between gap-3">
        <h3 className={`font-display text-[15.5px] font-semibold tracking-[-0.01em] ${ended ? "text-status-engaged" : "text-fg"}`}>{chapter.title}</h3>
        {chapter.summary ? <span className="shrink-0 text-[12.5px] tabular-nums text-fg-dim">{chapter.summary}</span> : null}
      </header>
      <div className="mt-2.5">
        <ChapterBody chapter={chapter} finishedIn={finishedIn} />
      </div>
    </section>
  );
}

function ChapterBody({ chapter, finishedIn }: { chapter: Chapter; finishedIn: number | null }) {
  switch (chapter.key) {
    case "read":
      return <ReadBody events={chapter.events} />;
    case "checks":
      return <ChecksBody events={chapter.events} />;
    case "says":
      return <SaysBody events={chapter.events} />;
    case "score":
      return <ScoreBody events={chapter.events} />;
    case "match":
      return <MatchBody events={chapter.events} />;
    case "mail":
      return <MailBody events={chapter.events} />;
    case "browser":
      return <BrowserBody events={chapter.events} />;
    case "done":
      return <DoneBody events={chapter.events} finishedIn={finishedIn} />;
    case "error":
      return (
        <ul className="space-y-1">
          {chapter.events.map((e) => (
            <li key={e.id} className="text-[13.5px] leading-snug text-status-warm">
              {e.text}
            </li>
          ))}
        </ul>
      );
  }
}

function useRise() {
  const reduce = useReducedMotion();
  return { rise: reduce ? { initial: false as const } : RISE, pop: reduce ? { initial: false as const } : POP };
}

const CHORE_LABEL: Record<string, string> = { robots_txt: "robots.txt", http_check: "Secure redirect", sitemap: "Sitemap file" };

function choreStatus(e: ScanEvent): "yes" | "no" | "unknown" {
  const status = typeof e.data?.status === "number" ? e.data.status : null;
  if (e.data?.kind === "http_check") return e.data.secure === true ? "yes" : "no";
  if (status === 200) return "yes";
  return e.data?.kind === "sitemap" ? "no" : "unknown";
}

function ReadBody({ events }: { events: ScanEvent[] }) {
  const { rise, pop } = useRise();
  const pages = events.filter((e) => e.data?.kind === "site_page");
  const chores = events.filter((e) => typeof e.data?.kind === "string" && e.data.kind !== "site_page" && CHORE_LABEL[e.data.kind as string]);
  return (
    <>
      {pages.length ? (
        <ul className="space-y-1.5">
          {pages.map((e) => {
            const ok = isPageRead(e);
            const path = typeof e.data?.path === "string" ? e.data.path : "/";
            const title = typeof e.data?.title === "string" ? e.data.title : null;
            const ms = typeof e.data?.ms === "number" ? e.data.ms : null;
            return (
              <motion.li key={e.id} {...rise} className="flex min-w-0 items-baseline gap-3">
                <span className={`max-w-[45%] shrink-0 truncate font-data text-[12px] ${ok ? "text-signal" : "text-status-warm"}`}>{path}</span>
                <span className="min-w-0 truncate text-[13.5px] text-fg-muted">{title ?? (ok ? "" : `answered HTTP ${String(e.data?.status ?? "")}`)}</span>
                {ok && ms !== null ? <span className="ml-auto shrink-0 text-[12px] tabular-nums text-fg-dim">{ms} ms</span> : null}
              </motion.li>
            );
          })}
        </ul>
      ) : null}
      {chores.length ? (
        <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
          {chores.map((e) => (
            <motion.li key={e.id} {...pop} className="inline-flex items-center gap-1.5 text-[12.5px] text-fg-dim" title={e.text}>
              <Mark status={choreStatus(e)} />
              {CHORE_LABEL[e.data?.kind as string]}
            </motion.li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function ChecksBody({ events }: { events: ScanEvent[] }) {
  const { rise, pop } = useRise();
  const checks = events.filter((e) => e.kind === "check");
  const speed = events.filter((e) => e.kind === "speed");
  const groups = CHECK_GROUPS.map((g) => ({ ...g, items: checks.filter((e) => (g.keys as readonly string[]).includes(String(e.data?.key))) })).filter((g) => g.items.length);
  const loose = checks.filter((e) => !CHECK_GROUPS.some((g) => (g.keys as readonly string[]).includes(String(e.data?.key))));
  return (
    <div className="space-y-3.5">
      {[...groups, ...(loose.length ? [{ key: "other", title: "Other checks", items: loose }] : [])].map((g) => (
        <div key={g.key}>
          <p className="text-[12.5px] text-fg-dim">{g.title}</p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {g.items.map((e) => {
              const detail = checkDetail(e);
              const tool = detail.match(/\(([^)]+)\)$/)?.[1] ?? null;
              return (
                <motion.li key={e.id} {...pop} title={`${checkTitle(e)}: ${detail}`} className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-white/[0.04] py-1 pl-1.5 pr-2.5 text-[13px] text-fg">
                  <Mark status={checkStatus(e)} />
                  <span className="truncate">{checkTitle(e)}</span>
                  {tool ? <span className="truncate text-fg-dim">{tool}</span> : null}
                </motion.li>
              );
            })}
          </ul>
        </div>
      ))}
      {speed.map((e) => (
        <motion.p key={e.id} {...rise} className="flex gap-2 text-[13px] leading-snug text-fg-muted">
          <Gauge className="mt-[2px] h-3.5 w-3.5 shrink-0 text-signal" aria-hidden="true" />
          {e.text}
        </motion.p>
      ))}
    </div>
  );
}

function SaysBody({ events }: { events: ScanEvent[] }) {
  const { rise } = useRise();
  return (
    <ul className="space-y-1.5 text-[13.5px] leading-snug">
      {events.map((e) => {
        const { lead, value } = splitFinding(e.text);
        return (
          <motion.li key={e.id} {...rise} className={value ? "grid gap-x-4 sm:grid-cols-[11.5rem_minmax(0,1fr)]" : undefined}>
            {value ? (
              <>
                <span className="text-fg-dim">{lead}</span>
                <span className="min-w-0 break-words text-fg">{value}</span>
              </>
            ) : (
              <span className="text-fg-muted">{lead}</span>
            )}
          </motion.li>
        );
      })}
    </ul>
  );
}

function ScoreBody({ events }: { events: ScanEvent[] }) {
  const { rise } = useRise();
  const main = events.find((e) => e.data && "total" in e.data);
  const total = typeof main?.data?.total === "number" ? main.data.total : null;
  const at = main ? main.text.indexOf(". ") : -1;
  const weakest = main && at >= 0 ? main.text.slice(at + 2) : null;
  const fixes = events.map(fixOf).filter((f): f is NonNullable<ReturnType<typeof fixOf>> => !!f);
  return (
    <div className="flex items-start gap-4">
      {total !== null ? <ScoreDial value={total} size={64} stroke={6} label="" /> : null}
      <div className="min-w-0 flex-1">
        {weakest ? <p className="text-[13.5px] leading-snug text-fg-muted">{weakest}</p> : total === null && main ? <p className="text-[13.5px] text-fg-muted">{main.text}</p> : null}
        {fixes.length ? (
          <ol className="mt-2 space-y-1">
            {fixes.map((f, i) => (
              <motion.li key={`${f.title}-${i}`} {...rise} className="flex items-baseline justify-between gap-3 text-[13.5px]">
                <span className="min-w-0 truncate text-fg">{f.title}</span>
                <span className="shrink-0 tabular-nums text-signal">+{f.impact} points</span>
              </motion.li>
            ))}
          </ol>
        ) : null}
      </div>
    </div>
  );
}

function FitBar({ value }: { value: number }) {
  const reduce = useReducedMotion();
  const v = Math.max(0, Math.min(100, value));
  return (
    <span className="mt-1 block h-1 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden="true">
      <motion.span className="block h-full rounded-full bg-signal" initial={reduce ? false : { width: "0%" }} animate={{ width: `${v}%` }} transition={{ type: "spring", stiffness: 90, damping: 20 }} />
    </span>
  );
}

function MatchBody({ events }: { events: ScanEvent[] }) {
  const { rise } = useRise();
  const geo = events.filter((e) => e.kind === "geo");
  const category = events.filter((e) => e.kind === "category");
  const segments = events.filter((e) => e.kind === "segment");
  const near = events.filter((e) => e.kind === "competitor" || e.kind === "prospect");
  const drafts = events.filter((e) => e.kind === "email");
  return (
    <div className="space-y-3">
      {geo.map((e) => (
        <motion.p key={e.id} {...rise} className="flex gap-2 text-[13.5px] leading-snug text-fg-muted">
          <MapPin className="mt-[2px] h-3.5 w-3.5 shrink-0 text-signal" aria-hidden="true" />
          {e.text}
        </motion.p>
      ))}
      {category.map((e) => (
        <motion.p key={e.id} {...rise} className="text-[14px] leading-snug text-fg">
          {e.text}
        </motion.p>
      ))}
      {segments.length ? (
        <ul className="space-y-2">
          {segments.map((e) => {
            const label = typeof e.data?.label === "string" ? e.data.label : e.text;
            const fit = Number(e.data?.fit);
            return (
              <motion.li key={e.id} {...rise}>
                <span className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="min-w-0 truncate text-fg-muted">{label}</span>
                  {Number.isFinite(fit) ? <span className="shrink-0 tabular-nums text-fg-dim">{fit}% fit</span> : null}
                </span>
                {Number.isFinite(fit) ? <FitBar value={fit} /> : null}
              </motion.li>
            );
          })}
        </ul>
      ) : null}
      {near.length ? (
        <ul className="space-y-1">
          {near.map((e) => (
            <motion.li key={e.id} {...rise} className="text-[13px] leading-snug text-fg-muted">
              {e.text}
            </motion.li>
          ))}
        </ul>
      ) : null}
      {drafts.map((e) => (
        <motion.p key={e.id} {...rise} className="text-[13px] leading-snug text-fg-muted">
          {e.text}
        </motion.p>
      ))}
    </div>
  );
}

const MAIL_RECORDS: ReadonlyArray<readonly [string, string, string]> = [
  ["mx", "Mail server", "MX"],
  ["spf", "Sender check", "SPF"],
  ["dmarc", "Spoofing policy", "DMARC"],
];

function MailBody({ events }: { events: ScanEvent[] }) {
  const { pop } = useRise();
  const d: Record<string, unknown> = events[events.length - 1]?.data ?? {};
  return (
    <ul className="flex flex-wrap gap-1.5">
      {MAIL_RECORDS.map(([key, label, tech]) => (
        <motion.li key={key} {...pop} className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.04] py-1 pl-1.5 pr-2.5 text-[13px] text-fg">
          <Mark status={d[key] === true ? "yes" : d[key] === false ? "no" : "unknown"} />
          {label}
          <span className="text-fg-dim">{tech}</span>
        </motion.li>
      ))}
    </ul>
  );
}

function shotLabel(e: ScanEvent): string {
  const page = typeof e.data?.page === "string" ? e.data.page : null;
  if (!page || e.data?.seq === 0) return "Home page";
  try {
    return new URL(page).pathname || "/";
  } catch {
    return page;
  }
}

function BrowserBody({ events }: { events: ScanEvent[] }) {
  const { pop } = useRise();
  return (
    <ul className="flex flex-wrap gap-1.5">
      {events.map((e) => (
        <motion.li key={e.id} {...pop} className="max-w-full truncate rounded-md bg-white/[0.04] px-2 py-1 font-data text-[12px] text-fg-muted">
          {shotLabel(e)}
        </motion.li>
      ))}
    </ul>
  );
}

function DoneBody({ events, finishedIn }: { events: ScanEvent[]; finishedIn: number | null }) {
  const said = events.map((e) => e.text).find((t) => t !== "Report ready");
  return (
    <div className="space-y-2.5">
      {said ? <p className="text-[13.5px] leading-snug text-fg-muted">{said}.</p> : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {finishedIn !== null ? <p className="text-[13.5px] text-fg-muted">Finished in {spoken(finishedIn)}.</p> : null}
        <a
          href="#report"
          className="inline-flex items-center gap-1.5 rounded-md bg-signal/10 px-3 py-1.5 text-[13px] font-medium text-signal ring-1 ring-signal/30 hover:bg-signal/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
        >
          Read the report
          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
