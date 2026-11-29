"use client";

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { ScanEvent } from "@/lib/site-scan/events";

/**
 * Every line the scan wrote, word for word with its time, behind a toggle: the notes above tell the
 * story, and this is the record for anyone who wants to check it.
 */

function stamp(ev: ScanEvent, t0: number): string {
  return `+${Math.max(0, (new Date(ev.at).getTime() - t0) / 1_000).toFixed(1)}s`;
}

export function TechnicalLog({ events }: { events: ScanEvent[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!events.length) return null;
  const t0 = new Date(events[0].at).getTime();
  return (
    <div className="border-t border-white/[0.06]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center justify-between gap-3 px-5 py-2.5 text-left text-[12.5px] text-fg-dim hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal sm:px-6"
      >
        <span>
          Technical log <span className="tabular-nums">({events.length} lines)</span>
        </span>
        <ChevronDown className={`h-4 w-4 transition-transform duration-200 ${open ? "rotate-180" : ""}`} aria-hidden="true" />
      </button>
      {open ? (
        <ol id={id} className="max-h-64 overflow-y-auto px-5 pb-4 font-data text-[11.5px] leading-[1.7] text-fg-muted sm:px-6">
          {events.map((ev) => (
            <li key={ev.id} className="grid grid-cols-[52px_minmax(0,1fr)] gap-x-2">
              <span className="tabular-nums text-fg-dim">{stamp(ev, t0)}</span>
              <span className="break-words">{ev.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
