import { Check, Minus, X } from "lucide-react";

/**
 * A check's verdict as a mark: a tick only when it passed, a cross when it is missing, a dash when
 * it cannot be told from outside. Colour is never the only signal: the shape differs and the label
 * says it.
 */
export function Mark({ status, className = "" }: { status: "yes" | "no" | "unknown"; className?: string }) {
  const Icon = status === "yes" ? Check : status === "no" ? X : Minus;
  const tone = status === "yes" ? "bg-status-engaged/15 text-status-engaged" : status === "no" ? "bg-status-warm/15 text-status-warm" : "bg-white/[0.06] text-fg-dim";
  const label = status === "yes" ? "In place" : status === "no" ? "Missing" : "Can’t tell from outside";
  return (
    <span className={`inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full ${tone} ${className}`} role="img" aria-label={label}>
      <Icon className="h-3 w-3" strokeWidth={2.6} aria-hidden="true" />
    </span>
  );
}
