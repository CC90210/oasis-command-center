import type { Metadata } from "next";
import { SITE_ORIGIN, CONTACT_EMAIL } from "@/lib/marketing/routes";
import { LEGAL_ENTITY, LEGAL_PRINCIPAL_PLACE } from "@/lib/legal/constants";
import {
  GUIDE,
  CDAP_STORY,
  PROGRAM_GROUPS,
  OLD_LINKS,
  STARTER_STEPS,
  STATUS_LABEL,
  type Program,
  type ProgramStatus,
} from "@/lib/marketing/guides/going-digital-ontario";

/**
 * /resources/going-digital-ontario: a neutral, sourced guide that a town, a business centre or a library
 * can link in place of a dead link to the Canada Digital Adoption Program. Every program carries its
 * official link and the date it was last checked; the content lives in lib/marketing/guides and its test
 * (tests/resources-guide.test.ts) holds it to that. OASIS appears once among the free tools, marked as
 * ours, and in the note at the end. No prices, no client names, no pitch.
 *
 * One column, one left edge: every section sits in the same container and prose stays at reading width
 * inside it; only the program lists and the old-links table use the full width.
 */

export const metadata: Metadata = {
  title: GUIDE.title,
  description: GUIDE.description,
  alternates: { canonical: GUIDE.path },
};

const WRAP = "mx-auto w-full max-w-5xl";
const PROSE = "max-w-3xl";
const H2 = "font-display text-[clamp(1.5rem,3vw,2rem)] font-bold leading-tight tracking-tight text-fg";
const LINK = "underline decoration-signal/40 decoration-1 underline-offset-[5px] transition-colors hover:decoration-signal";

const DOT: Record<ProgramStatus, string> = {
  open: "bg-status-engaged",
  ongoing: "bg-signal",
  rounds: "bg-status-warm",
  closed: "bg-status-hot",
};

const LT = "\\" + "u003c";

function articleJsonLd(): string {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Article",
    headline: GUIDE.title,
    description: GUIDE.description,
    datePublished: GUIDE.published,
    dateModified: GUIDE.checked,
    inLanguage: "en-CA",
    mainEntityOfPage: `${SITE_ORIGIN}${GUIDE.path}`,
    author: { "@id": `${SITE_ORIGIN}/#organization` },
    publisher: { "@id": `${SITE_ORIGIN}/#organization` },
  }).replace(/</g, LT);
}

/** "November 29, 2026", the way the date is said on the page. */
function spokenDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-CA", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function Status({ status, note }: { status: ProgramStatus; note?: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 text-[13px] text-fg-muted">
      <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[status]}`} aria-hidden="true" />
      <span className="whitespace-nowrap">{STATUS_LABEL[status]}</span>
      {note ? <span className="text-fg-dim">({note})</span> : null}
    </span>
  );
}

function ProgramRow({ p }: { p: Program }) {
  return (
    <li className="grid gap-x-8 gap-y-2 border-t border-ops-line py-6 first:border-t-0 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_minmax(0,11rem)]">
      <div className="min-w-0">
        <h3 className="font-display text-[17px] font-semibold leading-snug text-fg">
          <a href={p.url} className={LINK}>
            {p.name}
          </a>
          {p.ours ? <span className="ml-2 align-middle text-[12.5px] font-normal text-fg-dim">(ours)</span> : null}
        </h3>
        <p className="mt-1 text-[13.5px] leading-snug text-fg-dim">{p.by}</p>
      </div>
      <div className="min-w-0 space-y-1.5 text-[15px] leading-relaxed text-fg-muted">
        <p>{p.what}</p>
        <p className="text-fg-dim">{p.who}</p>
      </div>
      <div className="md:pt-0.5">
        <Status status={p.status} note={p.statusNote} />
      </div>
    </li>
  );
}

export default function GoingDigitalOntarioPage() {
  const checked = spokenDate(GUIDE.checked);
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: articleJsonLd() }} />

      <section className="m-edge m-hero relative overflow-hidden px-5 sm:px-8">
        <div className={`relative ${WRAP} pb-14 pt-20 sm:pb-16 sm:pt-28`}>
          <div className={PROSE}>
            <p className="text-[14px] text-fg-dim">
              <a href="/resources" className="underline decoration-white/20 underline-offset-4 hover:decoration-white/60">
                Free guides
              </a>
            </p>
            <h1 className="mt-5 font-display text-[clamp(2.1rem,5.6vw,3.5rem)] font-bold leading-[1.05] tracking-[-0.02em] text-fg">
              {GUIDE.title}
            </h1>
            <p className="mt-6 text-[17.5px] leading-relaxed text-fg-muted">{GUIDE.lede}</p>
            <p className="mt-6 text-[14px] leading-relaxed text-fg-dim">
              Every program below was checked on its official page on{" "}
              <time dateTime={GUIDE.checked} className="text-fg-muted">
                {checked}
              </time>
              . Free to share and to link.
            </p>
          </div>
        </div>
      </section>

      <section className="px-5 sm:px-8" aria-labelledby="cdap">
        <div className={`${WRAP} border-t border-ops-line pt-12`}>
          <div className={PROSE}>
            <h2 id="cdap" className={H2}>
              What happened to CDAP
            </h2>
            <div className="mt-5 space-y-4 text-[16.5px] leading-relaxed text-fg-muted">
              {CDAP_STORY.map((para) => (
                <p key={para.slice(0, 32)}>{para}</p>
              ))}
            </div>
          </div>
        </div>
      </section>

      {PROGRAM_GROUPS.map((group) => (
        <section key={group.id} className="px-5 pt-16 sm:px-8 sm:pt-20" aria-labelledby={group.id}>
          <div className={WRAP}>
            <div className={PROSE}>
              <h2 id={group.id} className={H2}>
                {group.title}
              </h2>
              <p className="mt-3 text-[16px] leading-relaxed text-fg-muted">{group.intro}</p>
            </div>
            <ul className="mt-6 border-y border-ops-line">
              {group.programs.map((p) => (
                <ProgramRow key={p.name} p={p} />
              ))}
            </ul>
          </div>
        </section>
      ))}

      <section className="px-5 pt-16 sm:px-8 sm:pt-20" aria-labelledby="old-links">
        <div className={WRAP}>
          <div className={PROSE}>
            <h2 id="old-links" className={H2}>
              Where the old links went
            </h2>
            <p className="mt-3 text-[16px] leading-relaxed text-fg-muted">
              For anyone who keeps a list of business links: these addresses still appear on Ontario resource pages and no
              longer work. Each one has the page to link instead.
            </p>
          </div>
          {/* Phones: one block per old link, the replacement in view (a table would hide it off to the side). */}
          <ul className="mt-6 border-y border-ops-line md:hidden">
            {OLD_LINKS.map((row) => (
              <li key={row.old} className="border-t border-ops-line py-4 first:border-t-0">
                <p className="break-all font-data text-[12.5px] text-fg-dim line-through decoration-fg-dim/60">{row.old}</p>
                <p className="mt-1.5 text-[14.5px] leading-relaxed text-fg-muted">{row.was}</p>
                <p className="mt-2 text-[14.5px]">
                  <span className="text-fg-dim">Now: </span>
                  {row.now ? (
                    <a href={row.now.url} className={`text-fg ${LINK}`}>
                      {row.now.label}
                    </a>
                  ) : (
                    <span className="text-fg-dim">{row.note ?? "No direct replacement"}</span>
                  )}
                </p>
                {row.now && row.note ? <p className="mt-1 text-[13px] text-fg-dim">{row.note}</p> : null}
              </li>
            ))}
          </ul>
          <div className="mt-6 hidden md:block">
            <table className="w-full border-y border-ops-line text-left text-[14.5px]">
              <thead>
                <tr className="text-[13px] text-fg-dim">
                  <th scope="col" className="py-3 pr-6 font-normal">
                    Old link
                  </th>
                  <th scope="col" className="py-3 pr-6 font-normal">
                    What it was
                  </th>
                  <th scope="col" className="py-3 font-normal">
                    Link this instead
                  </th>
                </tr>
              </thead>
              <tbody>
                {OLD_LINKS.map((row) => (
                  <tr key={row.old} className="border-t border-ops-line align-top">
                    <td className="w-[34%] py-4 pr-6">
                      <span className="break-all font-data text-[12.5px] text-fg-dim line-through decoration-fg-dim/60">{row.old}</span>
                    </td>
                    <td className="py-4 pr-6 text-fg-muted">{row.was}</td>
                    <td className="py-4">
                      {row.now ? (
                        <a href={row.now.url} className={`text-fg ${LINK}`}>
                          {row.now.label}
                        </a>
                      ) : (
                        <span className="text-fg-dim">{row.note ?? "No direct replacement"}</span>
                      )}
                      {row.now && row.note ? <p className="mt-1 text-[13px] text-fg-dim">{row.note}</p> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="px-5 pt-16 sm:px-8 sm:pt-20" aria-labelledby="start">
        <div className={WRAP}>
          <div className={PROSE}>
            <h2 id="start" className={H2}>
              Where to start, in order
            </h2>
            <ol className="mt-6 space-y-5">
              {STARTER_STEPS.map((step, i) => (
                <li key={step.title} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3">
                  <span className="font-display text-[17px] font-semibold tabular-nums text-signal" aria-hidden="true">
                    {i + 1}.
                  </span>
                  <div>
                    <h3 className="font-display text-[17px] font-semibold text-fg">{step.title}</h3>
                    <p className="mt-1 text-[15.5px] leading-relaxed text-fg-muted">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section className="px-5 pb-24 pt-16 sm:px-8 sm:pb-32 sm:pt-20" aria-labelledby="about-guide">
        <div className={`${WRAP} border-t border-ops-line pt-10`}>
          <div className={PROSE}>
            <h2 id="about-guide" className="font-display text-[19px] font-semibold text-fg">
              About this guide
            </h2>
            <div className="mt-3 space-y-3 text-[15px] leading-relaxed text-fg-muted">
              <p>
                Written by {LEGAL_ENTITY}, a small AI and automation company in {LEGAL_PRINCIPAL_PLACE.split(", ")[0]}, Ontario.
                No program here pays to be listed, and each one links to its official page. Programs change, so the date every
                link and status was last checked is at the top of this page.
              </p>
              <p>
                Spotted a change, or run a program that belongs here? Write to{" "}
                <a href={`mailto:${CONTACT_EMAIL}`} className={`text-fg ${LINK}`}>
                  {CONTACT_EMAIL}
                </a>
                .
              </p>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
