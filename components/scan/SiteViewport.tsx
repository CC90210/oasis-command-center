"use client";

import { useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import type { ScanEvent } from "@/lib/site-scan/events";
import { isPageRead, shotsOf, type Shot } from "@/lib/site-scan/feed-view";

/**
 * What the scanner has open, in a browser frame. While it reads, a reading line travels down the
 * page; as the runner walks the site in a real browser, each new page slides in and pushes the last
 * one out, the way a browser moves to the next page, and the page it has seen drops into the tray
 * below. Finished, the frame rests on the home page. A visitor can open any page in the tray.
 * Everything drawn is a picture this scan took or a page it read: nothing is mocked up.
 */

const SPRING = { type: "spring", stiffness: 170, damping: 26, mass: 0.9 } as const;

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}` || "/";
  } catch {
    return url;
  }
}

function hostAndPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}

function pageName(shot: Shot): string {
  return shot.home ? "Home page" : shot.page ? pathOf(shot.page) : "A page";
}

type PageRead = { path: string; title: string | null; ok: boolean; ms: number | null };

function pagesOf(events: ScanEvent[]): PageRead[] {
  return events.flatMap((e) =>
    e.kind === "page" && e.data?.kind === "site_page"
      ? [{ path: typeof e.data.path === "string" ? e.data.path : "/", title: typeof e.data.title === "string" ? e.data.title : null, ok: isPageRead(e), ms: typeof e.data.ms === "number" ? e.data.ms : null }]
      : [],
  );
}

export function SiteViewport({ events, siteUrl, live }: { events: ScanEvent[]; siteUrl: string; live: boolean }) {
  const reduce = useReducedMotion();
  const shots = shotsOf(events);
  const pages = pagesOf(events);
  const [picked, setPicked] = useState<string | null>(null);
  const home = shots.find((s) => s.home) ?? null;
  const latest = shots[shots.length - 1] ?? null;
  // A visitor's own pick holds until they let it go; otherwise the frame follows the walk, then rests on home.
  const chosen = shots.find((s) => s.url === picked) ?? null;
  const shot = chosen ?? (live ? latest : (home ?? latest));
  const address = shot ? (shot.page ?? siteUrl) : siteUrl;

  return (
    <figure className="min-w-0">
      <div className="overflow-hidden rounded-xl bg-ops-raised ring-1 ring-white/[0.08] shadow-[0_24px_60px_-28px_rgba(0,212,255,0.25)]">
        <div className="flex items-center gap-3 border-b border-white/[0.06] px-3.5 py-2.5">
          <span className="flex gap-1.5" aria-hidden="true">
            <span className="h-2.5 w-2.5 rounded-full bg-white/[0.12]" />
            <span className="h-2.5 w-2.5 rounded-full bg-white/[0.12]" />
            <span className="h-2.5 w-2.5 rounded-full bg-white/[0.12]" />
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-ops-void/80 px-3 py-1.5">
            {live ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-signal" aria-hidden="true" /> : null}
            <span className="truncate font-data text-[12px] text-fg-muted" title={address}>
              {hostAndPath(address)}
            </span>
          </span>
        </div>

        <div className="relative aspect-[16/10] overflow-hidden bg-ops-void">
          {shot ? (
            <AnimatePresence initial={false} mode="sync">
              <motion.img
                key={shot.url}
                src={shot.url}
                alt={`${pageName(shot)} of ${hostAndPath(siteUrl)}, as the scanner saw it`}
                className="absolute inset-0 h-full w-full object-cover object-top"
                initial={reduce ? false : { x: "100%" }}
                animate={{ x: "0%" }}
                exit={reduce ? undefined : { x: "-100%" }}
                transition={SPRING}
              />
            </AnimatePresence>
          ) : (
            <ReadingSheet pages={pages} />
          )}
          {live && !reduce ? (
            <span className="scan-carriage pointer-events-none absolute inset-0" aria-hidden="true">
              <span className="scan-carriage-line" />
            </span>
          ) : null}
        </div>
      </div>

      {shots.length ? (
        <ul className="mt-2 flex items-center gap-2 overflow-x-auto px-0.5 pb-1.5 pt-1.5" aria-label="Pages the scanner looked at">
          {shots.map((s) => {
            const active = s.url === shot?.url;
            return (
              // Each page drops into the tray as it is seen: a short fall with a little tilt that settles.
              <motion.li key={s.id} className="shrink-0" initial={reduce ? false : { y: -28, rotate: -5 }} animate={{ y: 0, rotate: 0 }} transition={{ type: "spring", stiffness: 260, damping: 17 }}>
                <button
                  type="button"
                  onClick={() => setPicked(active && chosen ? null : s.url)}
                  className={`relative block h-[46px] w-[74px] overflow-hidden rounded-md bg-ops-void ring-1 transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${active ? "ring-signal" : "ring-white/[0.08] hover:ring-white/25"}`}
                  aria-label={`Show ${pageName(s)}`}
                  aria-pressed={active}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- our own stored picture, shown small */}
                  <img src={s.url} alt="" className="h-full w-full object-cover object-top" loading="lazy" />
                </button>
              </motion.li>
            );
          })}
        </ul>
      ) : null}

      <figcaption className="mt-2 flex items-baseline justify-between gap-3 text-[13px] text-fg-dim">
        <span className="truncate">{captionFor(shot, live, !!chosen, pages)}</span>
        {chosen ? (
          <button type="button" onClick={() => setPicked(null)} className="shrink-0 text-signal underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal">
            {live ? "Follow the scan" : "Back to the home page"}
          </button>
        ) : null}
      </figcaption>
    </figure>
  );
}

function captionFor(shot: Shot | null, live: boolean, chosen: boolean, pages: PageRead[]): string {
  if (shot) {
    if (shot.home && !live && !chosen) return "The home page, as a visitor first sees it";
    return `Looking at ${shot.home ? "the home page" : pageName(shot)}`;
  }
  if (!pages.length) return "Opening the site";
  return `${pages.filter((p) => p.ok).length} of ${pages.length} pages read`;
}

/** Before the first picture: the pages being read, as a sheet the reading line passes over. */
function ReadingSheet({ pages }: { pages: PageRead[] }) {
  const reduce = useReducedMotion();
  return (
    <ol className="absolute inset-0 flex flex-col justify-center gap-2.5 px-6 py-5 sm:px-8">
      {pages.length === 0 ? (
        <li className="text-[14px] text-fg-dim">Opening the site&hellip;</li>
      ) : (
        pages.slice(-6).map((p, i) => (
          <motion.li
            key={`${p.path}-${i}`}
            initial={reduce ? false : { x: 18 }}
            animate={{ x: 0 }}
            transition={{ type: "spring", stiffness: 220, damping: 22 }}
            className="flex min-w-0 items-baseline gap-3"
          >
            <span className={`shrink-0 font-data text-[12px] ${p.ok ? "text-signal" : "text-status-warm"}`}>{p.path}</span>
            <span className="min-w-0 truncate text-[13.5px] text-fg-muted">{p.title ?? (p.ok ? "" : "did not answer")}</span>
            {p.ms !== null && p.ok ? <span className="ml-auto shrink-0 text-[12px] tabular-nums text-fg-dim">{p.ms} ms</span> : null}
          </motion.li>
        ))
      )}
    </ol>
  );
}
