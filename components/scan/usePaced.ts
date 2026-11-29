"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";

/**
 * How many of `total` feed lines to show. Lines land in bursts (sixteen checks at once), so they are
 * revealed one at a time, faster the further behind, and the page never runs ahead of the server.
 * `instant` shows everything at once (a scan that was over when the page opened). A new `replayKey`
 * starts again from the first line: the permalink's "Replay the scan".
 */
export function usePacedCount(total: number, instant: boolean, replayKey = 0): number {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(instant ? total : 0);
  const key = useRef(replayKey);
  useEffect(() => {
    if (key.current !== replayKey) {
      key.current = replayKey;
      setShown(0);
      return;
    }
    if (instant || reduce) {
      setShown(total);
      return;
    }
    if (shown >= total) return;
    const backlog = total - shown;
    const delay = backlog > 24 ? 30 : backlog > 10 ? 90 : 220;
    const t = setTimeout(() => setShown((s) => Math.min(total, s + 1)), delay);
    return () => clearTimeout(t);
  }, [total, shown, instant, reduce, replayKey]);
  return Math.min(shown, total);
}

/** The browser's clock when `value` last changed: when the newest line appeared on this screen. */
export function useChangedAt(value: unknown): number | null {
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    setAt(Date.now());
  }, [value]);
  return at;
}

/** Whole seconds since `since` (the browser's clock), ticking once a second while `running`. */
export function useSecondsSince(since: number | null, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [running, since]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1_000));
}

/** "48 s", "1 min 12 s". */
export function spoken(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s ? `${m} min ${s} s` : `${m} min`;
}
