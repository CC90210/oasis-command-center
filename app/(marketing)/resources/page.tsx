import type { Metadata } from "next";
import { GUIDE } from "@/lib/marketing/guides/going-digital-ontario";

/**
 * /resources: the free guides. Each guide is neutral and dated (see the guide's own page); this index
 * lists them with the one free tool we make, marked as ours.
 */

export const metadata: Metadata = {
  title: "Free guides for small businesses",
  description:
    "Free, sourced guides for small businesses in Ontario: where to get help going digital or starting with AI, with official links checked by date.",
  alternates: { canonical: "/resources" },
};

const ENTRIES = [
  {
    href: GUIDE.path,
    title: GUIDE.title,
    body: GUIDE.description,
    meta: `Checked ${new Date(`${GUIDE.checked}T12:00:00Z`).toLocaleDateString("en-CA", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}`,
  },
  {
    href: "/scan",
    title: "Free website scan (ours)",
    body: "Paste your website and watch it get read the way a buyer and Google read it: what works, what is missing, and the fixes worth the most.",
    meta: "Free, no account",
  },
];

export default function ResourcesPage() {
  return (
    <>
      <section className="m-edge m-hero relative overflow-hidden px-5 sm:px-8">
        <div className="relative mx-auto w-full max-w-3xl pb-12 pt-20 sm:pt-28">
          <h1 className="font-display text-[clamp(2.1rem,5.6vw,3.4rem)] font-bold leading-[1.05] tracking-[-0.02em] text-fg">
            Free guides for small businesses
          </h1>
          <p className="mt-6 text-[17.5px] leading-relaxed text-fg-muted">
            Plain guides to the help that exists, with the official link for each program and the date we last checked it.
          </p>
        </div>
      </section>
      <section className="px-5 pb-24 sm:px-8 sm:pb-32">
        <ul className="mx-auto w-full max-w-3xl border-y border-ops-line">
          {ENTRIES.map((e) => (
            <li key={e.href} className="border-t border-ops-line py-7 first:border-t-0">
              <h2 className="font-display text-[21px] font-semibold leading-snug text-fg">
                <a href={e.href} className="underline decoration-signal/40 decoration-1 underline-offset-[6px] hover:decoration-signal">
                  {e.title}
                </a>
              </h2>
              <p className="mt-2 text-[15.5px] leading-relaxed text-fg-muted">{e.body}</p>
              <p className="mt-2 text-[13.5px] text-fg-dim">{e.meta}</p>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
