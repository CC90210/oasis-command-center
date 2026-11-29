"use client";

import { LoaderCircle } from "lucide-react";
import { motion, useReducedMotion } from "framer-motion";
import { CHECK_TITLES } from "@/lib/ai-audit/site-checks";
import { CHECK_GROUPS } from "@/lib/site-scan/feed-view";
import { automationWords, sourcesLine } from "@/lib/site-scan/narrative";
import { LEGACY_PARTIAL_DETAIL, PARTIAL_DETAIL } from "@/lib/site-scan/score";
import type { ScanView, ScorePillar } from "@/lib/site-scan/types";
import { Mark } from "@/components/scan/Mark";
import { ScoreDial, scoreBg } from "@/components/scan/ScoreDial";

/**
 * The report: one document that fills in as the work lands. It opens on the verdict (the score,
 * the weakest area, the fixes worth the most), then the evidence behind it: how the site does with
 * buyers and with Google, what the business sells, who buys it, businesses like its buyers, and a
 * first email. Each section draws only once its data exists, and every sentence comes from the scan:
 * the verdict's words are chosen by the score, never written for it.
 */

const H2 = "font-display text-[22px] font-semibold leading-[1.15] tracking-[-0.015em] text-fg sm:text-[26px]";
const PROSE = "max-w-[66ch] text-[16px] leading-[1.65] text-fg-muted";
const NOTE = "text-[13px] leading-relaxed text-fg-dim";

/** The weakest pillar, in words a business owner would use. */
const WEAK_AREA: Readonly<Record<ScorePillar["key"], string>> = {
  conversion: "making it easy for a visitor to act",
  speed: "loading quickly on a phone",
  trust: "looking real and up to date",
  findability: "being easy for Google to read",
  reach: "following up with the people who visit",
};

/**
 * A heading and a sentence for the score: the band picks the heading; the advice names the pillar with
 * the most points to gain once its weight is counted (the same arithmetic the fixes are ranked by), so
 * it never points at a low but light pillar while the fixes below sit in a heavier one.
 */
export function verdictFor(total: number, pillars: ScorePillar[]): { title: string; advice: string | null } {
  const scored = pillars.filter((p): p is ScorePillar & { score: number } => typeof p.score === "number");
  const gap = (p: (typeof scored)[number]) => (100 - p.score) * p.weight;
  const most = scored.reduce<(typeof scored)[number] | null>((w, p) => (w === null || gap(p) > gap(w) ? p : w), null);
  const title = total >= 80 ? "A strong site." : total >= 60 ? "A solid site with clear gaps." : total >= 45 ? "Some gaps here are worth fixing soon." : "This site has gaps that likely cost you enquiries.";
  return { title, advice: most && gap(most) > 0 ? `The most to gain is in ${WEAK_AREA[most.key]}.` : null };
}

function Section({ title, lead, children }: { title: string; lead?: string | null; children?: React.ReactNode }) {
  return (
    <section className="border-t border-white/[0.06] px-6 py-9 sm:px-10 sm:py-11">
      <h2 className={H2}>{title}</h2>
      {lead ? <p className={`mt-3 ${PROSE}`}>{lead}</p> : null}
      {children ? <div className="mt-7">{children}</div> : null}
    </section>
  );
}

function Pending({ what }: { what: string }) {
  return (
    <section className="border-t border-white/[0.06] px-6 py-7 sm:px-10">
      <p className="flex items-center gap-3 text-[15px] text-fg-muted">
        <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-signal" aria-hidden="true" />
        {what}&hellip;
      </p>
    </section>
  );
}

function Bar({ value, className = "bg-signal" }: { value: number; className?: string }) {
  const reduce = useReducedMotion();
  const v = Math.max(0, Math.min(100, value));
  return (
    <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden="true">
      <motion.span className={`block h-full rounded-full ${className}`} initial={reduce ? false : { width: "0%" }} whileInView={{ width: `${v}%` }} viewport={{ once: true }} transition={{ type: "spring", stiffness: 70, damping: 18 }} />
    </span>
  );
}

/** A measured distance as a reader says it: "350 m", "3.2 km", "41 km". */
function km(d: number): string {
  if (d < 1) return `${Math.max(10, Math.round((d * 1000) / 10) * 10)} m`;
  return d < 10 ? `${d.toFixed(1)} km` : `${Math.round(d)} km`;
}

function scannedOn(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-CA", { day: "numeric", month: "long", year: "numeric" });
}

export function ScanReport({ scan }: { scan: ScanView }) {
  const f = scan.facts;
  const s = f?.signals ?? null;
  const ps = f?.pagespeed && "scores" in f.pagespeed ? f.pagespeed : null;
  const stage = (k: ScanView["stages"][number]["key"]) => scan.stages.find((x) => x.key === k)?.state ?? "pending";
  const name = s?.business_name ?? scan.domain;
  const readable = !!f && !f.site.unread;
  const score = scan.score;
  const total = score?.total ?? null;
  const verdict = score && total !== null ? verdictFor(total, score.pillars) : null;
  const date = scannedOn(scan.created_at);
  // A caveat that explains several "can't tell" checks at once is said once, under them, not under each.
  const unknownDetails = (f?.checks ?? []).filter((c) => c.status === "unknown").map((c) => c.detail);
  const sharedReasons = new Set(unknownDetails.filter((d, i) => unknownDetails.indexOf(d) !== i));

  return (
    <article id="report" className="scroll-mt-24 overflow-hidden rounded-2xl bg-ops-panel/60 ring-1 ring-white/[0.07]" aria-label={`Website scan report for ${name}`}>
      <header className="px-6 pb-9 pt-9 sm:px-10 sm:pb-11 sm:pt-11">
        <p className="text-[14px] text-fg-dim">
          Free website scan of <span className="font-data text-[13px] text-fg-muted">{scan.domain}</span>
          {date ? <span>, {date}</span> : null}
        </p>
        <h1 className="mt-3 font-display text-[clamp(2.25rem,5.2vw,3.6rem)] font-semibold leading-[1.02] tracking-[-0.035em] text-fg">{name}</h1>
        {s?.tagline ? <p className="mt-4 max-w-[58ch] text-[18px] leading-[1.5] text-fg-muted">&ldquo;{s.tagline}&rdquo;</p> : null}
      </header>

      {scan.error ? (
        <section className="border-t border-status-warm/30 bg-status-warm/[0.06] px-6 py-6 sm:px-10">
          <h2 className="font-display text-[18px] font-semibold text-status-warm">The scan could not finish</h2>
          <p className="mt-2 text-[15px] leading-relaxed text-fg-muted">{scan.error}</p>
        </section>
      ) : null}

      {!f ? <Pending what="Reading the site, page by page" /> : null}

      {score ? (
        <section className="border-t border-white/[0.06] px-6 py-9 sm:px-10 sm:py-11">
          <div className="grid gap-8 md:grid-cols-[auto_minmax(0,1fr)] md:items-start md:gap-12">
            {total !== null ? <ScoreDial value={total} size={172} stroke={10} /> : null}
            <div className="min-w-0">
              <h2 className={H2}>{verdict ? verdict.title : "Too little of the site could be read to score it."}</h2>
              {verdict?.advice ? <p className={`mt-3 ${PROSE}`}>{verdict.advice}</p> : null}
              <ul className="mt-7 space-y-4">
                {score.pillars.map((p) => {
                  // A pillar scored on the little that could be read is shown as partial, never as a plain 100.
                  const partial = p.partial ?? p.detail === LEGACY_PARTIAL_DETAIL;
                  return (
                    <li key={p.key}>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="text-[15px] font-medium text-fg">{p.label}</span>
                        <span className="flex shrink-0 items-baseline gap-2 text-[13px] tabular-nums text-fg-dim">
                          {partial && p.score !== null ? <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[12px] text-fg-muted">Partly read</span> : null}
                          {p.score === null ? "Not scored" : <span className={`font-display text-[16px] font-semibold ${partial ? "text-fg-muted" : "text-fg"}`}>{p.score}</span>}
                          <span className="hidden sm:inline">{p.weight}% of the score</span>
                        </span>
                      </div>
                      {p.score !== null ? <Bar value={p.score} className={`${scoreBg(p.score)}${partial ? " opacity-40" : ""}`} /> : <span className="mt-2 block h-1.5 rounded-full bg-white/[0.04]" aria-hidden="true" />}
                      <p className="mt-1.5 text-[13.5px] leading-snug text-fg-muted">
                        {p.detail === LEGACY_PARTIAL_DETAIL ? PARTIAL_DETAIL : p.detail}
                        <span className="text-fg-dim sm:hidden"> Weighs {p.weight}% of the score.</span>
                      </p>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>

          {score.fixes.length ? (
            <div className="mt-11">
              <h3 className="font-display text-[19px] font-semibold tracking-[-0.01em] text-fg">The fixes worth the most</h3>
              {scan.narrative?.fixes_intro ? <p className={`mt-2 ${PROSE}`}>{scan.narrative.fixes_intro}</p> : null}
              <ol className="mt-6 grid gap-4 md:grid-cols-3">
                {score.fixes.map((fix, i) => (
                  <li key={fix.key} className="flex flex-col rounded-xl bg-white/[0.03] p-5 ring-1 ring-white/[0.06]">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="font-display text-[15px] font-semibold text-signal" aria-label={`Fix ${i + 1}`}>
                        {i + 1}
                      </span>
                      <span className="text-[13px] tabular-nums text-status-engaged">+{fix.impact} points</span>
                    </div>
                    <p className="mt-2 text-[16px] font-semibold leading-snug text-fg">{fix.title}</p>
                    <p className="mt-1.5 flex-1 text-[14px] leading-relaxed text-fg-muted">{fix.why}</p>
                    <p className="mt-4 text-[13px] text-fg-dim">
                      OASIS builds <span className="text-fg">{automationWords(fix.automation)}</span>
                    </p>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </section>
      ) : f && !scan.error ? (
        <Pending what="Scoring the site and ranking the fixes" />
      ) : null}

      {f ? (
        f.site.unread ? (
          <Section title="The site could not be read" lead={f.site.notes[0] ?? "No page answered as the business's own website."} />
        ) : (
          <Section title="How your site does with buyers and with Google" lead={`${f.site.pages_read} page${f.site.pages_read === 1 ? "" : "s"} read and ${f.checks.length} checks run, the way a first-time buyer and Google would.`}>
            {ps ? (
              <div className="mb-9 grid grid-cols-2 gap-6 sm:grid-cols-4">
                {([["Speed on a phone", ps.scores.performance], ["Google's SEO check", ps.scores.seo], ["Accessibility", ps.scores.accessibility], ["Best practices", ps.scores.best_practices]] as const).map(([label, v]) => (
                  <figure key={label} className="flex flex-col items-center gap-2 text-center">
                    {v === null ? <span className="flex h-[76px] w-[76px] items-center justify-center rounded-full ring-1 ring-white/[0.08] text-fg-dim">&ndash;</span> : <ScoreDial value={v} size={76} stroke={6} label="" />}
                    <figcaption className="text-[13px] text-fg-dim">{label}</figcaption>
                  </figure>
                ))}
              </div>
            ) : stage("health") === "done" ? (
              <p className={`mb-8 ${NOTE}`}>Google&rsquo;s phone test did not answer in time, so speed is judged from how fast the server answered.</p>
            ) : null}
            <div className="grid gap-x-12 gap-y-9 md:grid-cols-2">
              {CHECK_GROUPS.map((g) => {
                const items = f.checks.filter((c) => (g.keys as readonly string[]).includes(c.key));
                if (!items.length) return null;
                const inPlace = items.filter((c) => c.status === "yes").length;
                return (
                  <div key={g.key}>
                    <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.06] pb-2.5">
                      <h3 className="text-[16px] font-semibold text-fg">{g.title}</h3>
                      <span className="text-[13px] tabular-nums text-fg-dim">
                        {inPlace} of {items.length} in place
                      </span>
                    </div>
                    <ul className="mt-4 space-y-3.5">
                      {items.map((c) => (
                        <li key={c.key} className="flex gap-3">
                          <Mark status={c.status} className="mt-[3px]" />
                          <div className="min-w-0">
                            <p className="text-[15px] font-medium leading-snug text-fg">{CHECK_TITLES[c.key]}</p>
                            <p className="mt-0.5 text-[14px] leading-snug text-fg-muted">{sharedReasons.has(c.detail) && c.status === "unknown" ? "Couldn’t confirm from outside." : c.detail}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
            {[...sharedReasons].map((reason) => (
              <p key={reason} className={`mt-8 flex gap-3 ${NOTE}`}>
                <Mark status="unknown" className="mt-[1px]" />
                <span>
                  <span className="text-fg-muted">Why some items couldn&rsquo;t be confirmed: </span>
                  {reason}
                </span>
              </p>
            ))}
          </Section>
        )
      ) : null}

      {readable ? (
        stage("profile") === "running" && !scan.narrative ? (
          <Pending what="Learning what you sell" />
        ) : scan.narrative ? (
          <Section title="What you sell" lead={scan.narrative.what_you_sell}>
            {scan.enrich?.category ? (
              <p className="-mt-2 mb-6 inline-flex items-center gap-2 rounded-full bg-signal/10 px-3 py-1 text-[13.5px] text-signal ring-1 ring-signal/25">{scan.enrich.category.label}</p>
            ) : null}
            {s && s.services.length ? (
              <ul className="flex flex-wrap gap-2">
                {s.services.map((x) => (
                  <li key={x} className="rounded-full bg-white/[0.04] px-3 py-1 text-[13.5px] text-fg ring-1 ring-white/[0.06]">
                    {x}
                  </li>
                ))}
              </ul>
            ) : null}
            {scan.enrich && scan.enrich.keywords.length ? <p className={`mt-5 ${NOTE}`}>Words your site leans on: {scan.enrich.keywords.slice(0, 8).join(", ")}</p> : null}
            {scan.enrich && scan.enrich.competitors.length ? (
              <div className="mt-9">
                <h3 className="text-[16px] font-semibold text-fg">Businesses competing for the same searches</h3>
                <ul className="mt-4 grid gap-2.5 sm:grid-cols-2">
                  {scan.enrich.competitors.map((c) => (
                    <li key={`${c.name}-${c.domain}`} className="flex items-center gap-3 rounded-lg bg-white/[0.03] px-3.5 py-2.5 ring-1 ring-white/[0.05]">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a 16px favicon from a public service, not an optimisable asset */}
                      {c.domain ? <img src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(c.domain)}&sz=32`} alt="" width={16} height={16} className="h-4 w-4 shrink-0 rounded-sm" loading="lazy" /> : <span className="h-4 w-4 shrink-0 rounded-sm bg-white/[0.08]" aria-hidden="true" />}
                      <span className="min-w-0 flex-1 truncate text-[14.5px] text-fg">{c.name}</span>
                      {typeof c.distance_km === "number" ? <span className="shrink-0 text-[13px] tabular-nums text-fg-dim">{km(c.distance_km)} away</span> : c.locality ? <span className="shrink-0 text-[13px] text-fg-dim">{c.locality}</span> : null}
                    </li>
                  ))}
                </ul>
                {scan.narrative.competitors_note ? <p className={`mt-4 ${PROSE}`}>{scan.narrative.competitors_note}</p> : null}
                {/* The prospects section carries the attribution; with no prospects it is said here. */}
                {!scan.enrich.prospects.length ? <p className={`mt-3 ${NOTE}`}>{sourcesLine(scan.enrich)}</p> : null}
              </div>
            ) : null}
          </Section>
        ) : null
      ) : null}

      {readable ? (
        stage("segments") === "running" ? (
          <Pending what="Working out who buys from you" />
        ) : scan.enrich && scan.enrich.segments.length ? (
          <Section title="Who buys from you" lead={scan.narrative?.who_buys}>
            <ul className="space-y-5">
              {scan.enrich.segments.map((seg) => (
                <li key={seg.key}>
                  <div className="flex items-baseline justify-between gap-4">
                    <p className="text-[15.5px] font-medium text-fg">{seg.label}</p>
                    <span className="shrink-0 text-[13px] text-fg-dim">
                      <span className="font-display text-[17px] font-semibold tabular-nums text-fg">{seg.fit}%</span> fit
                    </span>
                  </div>
                  <Bar value={seg.fit} />
                  <p className="mt-2 text-[14px] leading-snug text-fg-muted">{seg.why}</p>
                </li>
              ))}
            </ul>
          </Section>
        ) : stage("segments") === "skipped" && scan.narrative ? (
          <Section title="Who buys from you" lead={scan.narrative.who_buys} />
        ) : null
      ) : null}

      {readable ? (
        stage("prospects") === "running" ? (
          <Pending what="Finding businesses like your buyers" />
        ) : scan.enrich && scan.enrich.prospects.length ? (
          <Section title={`${scan.enrich.prospects.length} real businesses that fit`} lead="Businesses like your buyers, found in public business listings near you.">
            <ul className="grid gap-4 sm:grid-cols-2">
              {scan.enrich.prospects.map((p) => (
                <li key={`${p.name}-${p.domain}`} className="rounded-xl bg-white/[0.03] p-5 ring-1 ring-white/[0.06]">
                  <p className="text-[16px] font-semibold leading-snug text-fg">{p.name}</p>
                  <p className="mt-1 text-[13px] text-fg-dim">
                    {[p.category_label, [p.locality, p.region].filter(Boolean).join(", "), typeof p.distance_km === "number" ? km(p.distance_km) : null].filter(Boolean).join(", ")}
                  </p>
                  <p className="mt-2.5 text-[14px] leading-relaxed text-fg-muted">{p.why}</p>
                </li>
              ))}
            </ul>
            <p className={`mt-5 ${NOTE}`}>{sourcesLine(scan.enrich)} Names and places only; nobody is contacted by this page.</p>
          </Section>
        ) : stage("prospects") === "skipped" ? (
          <Section title="Businesses like your buyers" lead="No close match near you in our business map or directory yet. On a call we pull them live." />
        ) : null
      ) : null}

      {readable ? (
        stage("email") === "running" ? (
          <Pending what="Writing a first email" />
        ) : scan.narrative?.email ? (
          <Section title="A first email, written for one of them" lead="Built from your site's own words, ready to adapt and send.">
            <div className="overflow-hidden rounded-xl bg-ops-raised ring-1 ring-white/[0.08]">
              <dl className="space-y-1.5 border-b border-white/[0.06] px-5 py-4 text-[14px]">
                {scan.narrative.email.to ? (
                  <div className="flex gap-4">
                    <dt className="w-16 shrink-0 text-fg-dim">To</dt>
                    <dd className="min-w-0 text-fg">{scan.narrative.email.to}</dd>
                  </div>
                ) : null}
                <div className="flex gap-4">
                  <dt className="w-16 shrink-0 text-fg-dim">Subject</dt>
                  <dd className="min-w-0 font-medium text-fg">{scan.narrative.email.subject}</dd>
                </div>
              </dl>
              <p className="whitespace-pre-wrap px-5 py-5 text-[15px] leading-[1.7] text-fg-muted">{scan.narrative.email.body}</p>
            </div>
          </Section>
        ) : null
      ) : null}
    </article>
  );
}
