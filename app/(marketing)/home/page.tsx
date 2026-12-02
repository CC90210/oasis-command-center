import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { CTA_INLINE } from "@/components/marketing/Cta";
import { AcronymMark } from "@/components/marketing/AcronymMark";
import { HarnessBuilder } from "@/components/marketing/HarnessBuilder";
import { FleetRoster } from "@/components/marketing/FleetRoster";
import { Reveal } from "@/components/marketing/Reveal";
import { Section, SectionHead, Eyebrow } from "@/components/marketing/Section";
import { AuditForm } from "@/components/marketing/AuditForm";
import { HeroScan } from "@/components/marketing/HeroScan";
import { CLIENT_BUILDS, DIFFERENTIATORS, ECONOMICS } from "@/lib/marketing/fleet";
import { AUDIT_FUNNEL } from "@/lib/marketing/routes";
import { resolveConsentIdentity } from "@/lib/consent/ledger-identity";

/**
 * The marketing home page.
 *
 * Served at "/" via a middleware rewrite, NOT at /home — see
 * lib/marketing/routes.ts. Two consequences worth remembering before
 * editing this file:
 *   - canonical is "/", not "/home"
 *   - it must never carry a noindex, or the homepage leaves the index
 */

export const metadata: Metadata = {
  // `absolute` bypasses the layout's "%s · OASIS AI" template — the brand
  // is already the first words of this title, and the template would repeat it.
  // Search Console, 2026-10-31 → 11-27: "oasis ai" was the home page's search
  // (2,544 impressions) at position 6.7 with a 4.4% click rate, beside other
  // products called Oasis. The title now carries the full name and what we do
  // in plain words, so a searcher can tell this OASIS from the others; the
  // acronym stays on the page itself, in the share card and in the entity data.
  title: { absolute: "OASIS AI Solutions · Custom AI agents for your business" },
  description:
    "OASIS AI Solutions builds AI agents that hold a seat in your business (operations, marketing, finance, legal) and the systems they run on. Based in Collingwood, Ontario; working internationally.",
  alternates: { canonical: "/" },
  // No openGraph override here on purpose. Next merges metadata shallowly:
  // a page-level openGraph object REPLACES the layout's, and that includes
  // dropping the file-based opengraph-image.tsx the route group provides.
  // The previous version of this file set url/title/description here and
  // silently shipped the homepage — the single most-shared URL on the site
  // — with no share image at all, while every other marketing page had one.
  // Verified by diffing the rendered og: tags on / against /fleet.
  // og:title and og:description are derived from the fields above anyway.
};

const STEPS = [
  {
    label: "Discovery",
    when: "Day one",
    body: "We map how the work actually moves through your business, not how the org chart says it does. You leave the call knowing what to automate first, what it is worth, and what to leave alone.",
  },
  {
    label: "Build",
    when: "Weeks one to two",
    body: "We design and build the system around your real data and your real tools. Custom, not a template with your logo dropped into it, because your process is the thing that makes you money.",
  },
  {
    label: "Deploy",
    when: "Week three",
    body: "The agents go in behind guardrails. What they may do alone, what needs your approval, what they can never touch. You set those lines, and they are enforced in code rather than in a prompt.",
  },
  {
    label: "Run",
    when: "Ongoing",
    body: "It keeps running, and we keep tuning it against what it actually does in production. A system nobody maintains stops being an asset and starts being a liability.",
  },
];

export default function MarketingHome() {
  const consentIdentity = resolveConsentIdentity({ tenantSlug: AUDIT_FUNNEL.tenantSlug }).identity;

  return (
    <>
      {/* ── Hero ─────────────────────────────────────────────────────── */}
      <section className="m-edge m-hero relative overflow-hidden">

        <div className="relative mx-auto w-full max-w-6xl px-5 pb-24 pt-24 sm:px-8 sm:pb-32 sm:pt-32">
          {/* The name, spelling itself out. This replaced a plain
              "Operational agentic systems" eyebrow that never connected the
              phrase to the five letters it comes from. */}
          <Reveal>
            <AcronymMark />
          </Reveal>

          <Reveal delay={90}>
            <h1 className="mt-8 max-w-4xl font-display text-[clamp(2.4rem,7vw,4.6rem)] font-bold leading-[1.02] tracking-[-0.02em] text-fg">
              You don&rsquo;t hire a tool.
              <br />
              <span className="text-signal">You staff a company.</span>
            </h1>
          </Reveal>

          <Reveal delay={180}>
            <p className="mt-7 max-w-xl text-[17px] leading-relaxed text-fg-muted sm:text-lg">
              OASIS builds AI agents that hold a seat in your business:
              operations, marketing, finance, legal. We build the systems they
              run on too. Each one owns a function, works from your real data,
              and reports back in plain English.
            </p>
          </Reveal>

          {/* The free scan is the front door (CC, 2026-11-13): paste a site and the scan starts.
              The audit and the fleet stay one click away beside it. */}
          <Reveal delay={270}>
            <div className="mt-10">
              <HeroScan />
              <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 text-[14px]">
                <Link href="/contact" className="text-fg underline decoration-ops-edge underline-offset-4 hover:text-signal">
                  Start the full audit
                </Link>
                <Link href="/fleet" className="text-fg-muted underline decoration-ops-edge underline-offset-4 hover:text-fg">
                  Meet the fleet
                </Link>
              </div>
            </div>
          </Reveal>

          <Reveal delay={360}>
            <p className="mt-14 max-w-2xl border-l border-ops-line pl-4 font-data text-[11px] leading-relaxed tracking-[0.08em] text-fg-dim">
              Working internationally. Systems running in production for
              lending, property management, wholesale distribution, and
              consumer health.
            </p>
          </Reveal>
        </div>
      </section>

      {/* ── The arithmetic ───────────────────────────────────────────── */}
      <Section className="m-edge">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-16">
          <Reveal>
            <h2 className="font-display text-[clamp(1.9rem,4vw,2.9rem)] font-bold leading-[1.08] tracking-tight text-fg">
              Software waits to be used.
              <br />
              A seat doesn&rsquo;t.
            </h2>
          </Reveal>
          <Reveal delay={120}>
            <div className="space-y-5 text-[16px] leading-relaxed text-fg-muted sm:text-[17px]">
              <p>
                Most AI you can buy is a feature. It sits there until someone
                opens it, prompts it, copies the output somewhere useful, and
                remembers to do it again tomorrow. That someone is still you.
              </p>
              <p>
                Which leaves the arithmetic of your business exactly where it
                was: to do twice as much, hire roughly twice the people. Every
                tool of the last twenty years made each person faster and left
                that ratio untouched.
              </p>
              <p>
                An agent breaks it in one specific way. It owns an outcome
                rather than a screen. It knows what happened last week, it has
                access to the systems the work lives in, and it comes back to
                you with the answer instead of waiting to be asked.
              </p>
              <p className="text-fg">
                That difference is the entire product. Everything below is how
                we make it survive contact with a real business.
              </p>
            </div>
          </Reveal>
        </div>
      </Section>

      {/* ── The harness ──────────────────────────────────────────────── */}
      <Section id="harness" className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="How it fits together"
            title="The harness is the agent. The engine is the model."
            lede="Here is the whole thing as a car, because it is the fastest way to explain it. The engine is the AI model. The body is the agent that does a specific job for you. The platform underneath is everything that makes it survive contact with your business, and it is the part we actually build. Take it apart below."
          />
        </Reveal>

        <div className="mt-12">
          <HarnessBuilder />
        </div>
      </Section>

      {/* ── The fleet ────────────────────────────────────────────────── */}
      <Section id="fleet" className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="The fleet"
            title="Seven seats. Pick the ones you're missing."
            lede="These are the agents we run our own company on. You get the same ones, scoped to your business, or a custom seat built for a job only you have."
          />
        </Reveal>

        <div className="mt-12">
          <FleetRoster />
        </div>

        <Reveal>
          <Link
            href="/fleet"
            className={`mt-10 ${CTA_INLINE}`}
          >
            Full fleet detail
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </Reveal>
      </Section>

      {/* ── What's actually different ────────────────────────────────── */}
      <Section className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="Under the hood"
            title="Six reasons this is still running in a year."
            lede="Anyone can show you a clever demo. These are the six things that decide whether it is still earning its keep next quarter."
          />
        </Reveal>

        <div className="mt-12 grid gap-px border border-ops-line bg-ops-line md:grid-cols-2">
          {DIFFERENTIATORS.map((d, i) => (
            <Reveal key={d.title} delay={(i % 2) * 90}>
              <article className="h-full bg-ops-void p-7 sm:p-8">
                <h3 className="font-display text-lg font-bold tracking-tight text-fg">
                  {d.title}
                </h3>
                <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
                  {d.body}
                </p>
              </article>
            </Reveal>
          ))}
        </div>
      </Section>

      {/* ── The economics ────────────────────────────────────────────── */}
      <Section className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="What it changes"
            title="Time back. Cost flat. Headcount off the critical path."
          />
        </Reveal>

        <div className="mt-12 grid gap-10 md:grid-cols-3 md:gap-8">
          {ECONOMICS.map((e, i) => (
            <Reveal key={e.label} delay={i * 90}>
              <div>
                <p className="font-data text-[10px] uppercase tracking-[0.26em] text-signal">
                  {e.label}
                </p>
                <h3 className="mt-4 font-display text-xl font-bold leading-snug tracking-tight text-fg">
                  {e.headline}
                </h3>
                <p className="mt-3 text-[15px] leading-relaxed text-fg-muted">
                  {e.body}
                </p>
              </div>
            </Reveal>
          ))}
        </div>

        <Reveal>
          <p className="mt-12 max-w-2xl border-l border-signal-dim pl-5 text-[15px] leading-relaxed text-fg-dim">
            None of this is free, and it isn&rsquo;t instant. It is a build,
            and then a system you own and run. What it is not is another
            subscription that quietly becomes someone&rsquo;s job to babysit.
          </p>
        </Reveal>
      </Section>

      {/* ── In production ────────────────────────────────────────────── */}
      <Section className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="In production"
            title="Not demos. Systems people run their business on."
            lede="Three builds currently live, described by what they do rather than who bought them."
          />
        </Reveal>

        <div className="mt-12 grid gap-px border border-ops-line bg-ops-line md:grid-cols-3">
          {CLIENT_BUILDS.map((b, i) => (
            <Reveal key={b.name} delay={i * 90}>
              <article className="h-full bg-ops-void p-7">
                <h3 className="font-display text-lg font-bold tracking-tight text-fg">
                  {b.name}
                </h3>
                <p className="mt-4 text-[15px] leading-relaxed text-fg-muted">
                  {b.summary}
                </p>
                <p className="mt-5 border-t border-ops-line pt-4 font-data text-[11px] leading-relaxed tracking-[0.06em] text-fg-dim">
                  {b.proof}
                </p>
              </article>
            </Reveal>
          ))}
        </div>
      </Section>

      {/* ── How it goes. Numbered because it genuinely is a sequence —
             the only place on the site that uses ordinals. ───────────── */}
      <Section className="m-edge">
        <Reveal>
          <SectionHead
            eyebrow="How it goes"
            title="Three weeks from first call to something running."
          />
        </Reveal>

        <ol className="mt-12 border-t border-ops-line">
          {STEPS.map((s, i) => (
            <Reveal as="li" key={s.label} delay={i * 80}>
              <div className="grid gap-3 border-b border-ops-line py-7 sm:grid-cols-[4rem_1fr_9rem] sm:gap-8">
                <span className="font-data text-[11px] tracking-[0.16em] text-signal-dim">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div>
                  <h3 className="font-display text-lg font-bold tracking-tight text-fg">
                    {s.label}
                  </h3>
                  <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-fg-muted">
                    {s.body}
                  </p>
                </div>
                <span className="font-data text-[11px] uppercase tracking-[0.16em] text-fg-dim sm:text-right">
                  {s.when}
                </span>
              </div>
            </Reveal>
          ))}
        </ol>
      </Section>

      {/* ── CTA ──────────────────────────────────────────────────────── */}
      <Section id="start" className="relative overflow-hidden">
        <div className="relative grid gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-20">
          <Reveal>
            <div>
              <Eyebrow>Start here</Eyebrow>
              <h2 className="mt-5 font-display text-[clamp(1.9rem,4vw,2.9rem)] font-bold leading-[1.08] tracking-tight text-fg">
                Tell us what&rsquo;s eating your week.
              </h2>
              <p className="mt-5 max-w-md text-[16px] leading-relaxed text-fg-muted sm:text-[17px]">
                Four questions about how your business actually runs. We read
                every one and come back with where an agent would pay for
                itself first, and where it wouldn&rsquo;t.
              </p>
              <p className="mt-6 font-data text-[11px] leading-relaxed tracking-[0.08em] text-fg-dim">
                No call required to get the answer.
              </p>
            </div>
          </Reveal>

          <Reveal delay={120}>
            <div className="border border-ops-edge bg-ops-panel/80 p-6 backdrop-blur-sm sm:p-8">
              <AuditForm consentIdentity={consentIdentity} />
            </div>
          </Reveal>
        </div>
      </Section>
    </>
  );
}
