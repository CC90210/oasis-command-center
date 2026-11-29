"use client";

import { useEffect, useState } from "react";
import { animate, motion, useReducedMotion } from "framer-motion";

/**
 * The OASIS score as a dial. The arc winds up to the score like a needle with weight (a spring
 * that settles, no overshoot past the truth) and the number counts with it. Under reduced motion
 * both are simply there.
 */

/** Green from 70, amber from 45, red below: the site's own status colours (app/globals.css). */
export function scoreTone(value: number): string {
  return value >= 70 ? "rgb(var(--c-status-engaged))" : value >= 45 ? "rgb(var(--c-status-warm))" : "rgb(var(--c-status-hot))";
}

/** The same bands as Tailwind classes, for bars and text. */
export function scoreBg(value: number): string {
  return value >= 70 ? "bg-status-engaged" : value >= 45 ? "bg-status-warm" : "bg-status-hot";
}

export function ScoreDial({ value, size = 152, stroke = 9, label = "out of 100" }: { value: number; size?: number; stroke?: number; label?: string }) {
  const reduce = useReducedMotion();
  const v = Math.max(0, Math.min(100, Math.round(value)));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const [shown, setShown] = useState(reduce ? v : 0);
  useEffect(() => {
    if (reduce) {
      setShown(v);
      return;
    }
    const controls = animate(0, v, { type: "spring", stiffness: 60, damping: 18, restDelta: 0.5, onUpdate: (x) => setShown(Math.round(x)) });
    return () => controls.stop();
  }, [v, reduce]);
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.07)" strokeWidth={stroke} />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={scoreTone(v)}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          initial={reduce ? false : { strokeDashoffset: c }}
          animate={{ strokeDashoffset: c - (v / 100) * c }}
          transition={{ type: "spring", stiffness: 60, damping: 18, restDelta: 0.5 }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display font-semibold tabular-nums leading-none tracking-[-0.03em] text-fg" style={{ fontSize: Math.round(size * 0.3) }}>
          {shown}
        </span>
        {label ? <span className="mt-1 text-[12px] text-fg-dim">{label}</span> : null}
      </div>
      <span className="sr-only">{`${v} out of 100`}</span>
    </div>
  );
}
