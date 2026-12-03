"use client";

/**
 * Schedule settings, "Phone calendar": the private subscription link for the
 * viewer's phone (app/api/calendar/feed-token). Show it, copy it, replace it
 * (the old link stops working at once) or turn it off. Hidden entirely while
 * the server's OASIS_CALENDAR_FEED switch is off.
 */

import { useEffect, useState } from "react";

type FeedState = { enabled: boolean; url: string | null; createdAt?: string | null; lastUsedAt?: string | null };

async function call(method: "GET" | "POST" | "DELETE"): Promise<FeedState> {
  const res = await fetch("/api/calendar/feed-token", { method, headers: { accept: "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => null)) as (FeedState & { ok?: boolean; error?: string }) | null;
  if (!res.ok || !body?.ok) throw new Error(body?.error === "calendar_feed_storage_missing" ? "The phone link is not set up on the server yet." : "The phone link could not be loaded. Try again.");
  return { enabled: body.enabled, url: body.url, createdAt: body.createdAt ?? null, lastUsedAt: body.lastUsedAt ?? null };
}

function when(iso: string | null | undefined): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never";
}

export function PhoneFeedSection() {
  const [state, setState] = useState<FeedState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    call("GET").then((s) => live && setState(s)).catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);

  if (!state?.enabled && !error) return null;

  const run = async (method: "POST" | "DELETE", confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      setState(await call(method));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const webcal = state?.url ? state.url.replace(/^https:/, "webcal:") : null;

  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 font-semibold">Phone calendar</legend>
      <p className="text-fg-muted">
        A private link your phone subscribes to. It shows the calendars switched on here, read-only, and refreshes on its own.
        On iPhone: Settings, Apps, Calendar, Calendar Accounts, Add Account, Other, Add Subscribed Calendar. On Android: the ICSx5 app.
        Anyone with the link can see your schedule, so keep it to yourself.
      </p>
      {state?.url ? (
        <>
          <div className="flex items-center gap-2">
            <input className="input h-8 min-w-0 flex-1 font-mono text-[12px]" readOnly value={state.url} aria-label="Phone calendar link" onFocus={(e) => e.currentTarget.select()} />
            <button
              type="button"
              className="btn"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(state.url ?? "");
                  setCopied(true);
                } catch {
                  setError("Copy failed: select the link and copy it by hand.");
                }
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {webcal && (
            <p>
              <a className="underline" href={webcal}>Open on this device</a>
              <span className="text-fg-dim"> &middot; made {when(state.createdAt)} &middot; last read {when(state.lastUsedAt)}</span>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn" disabled={busy} onClick={() => void run("POST", "Make a new link? The current one stops working, so phones using it must subscribe again.")}>
              New link
            </button>
            <button type="button" className="btn" data-variant="ghost" disabled={busy} onClick={() => void run("DELETE", "Turn the phone link off? Phones subscribed to it stop updating.")}>
              Turn off
            </button>
          </div>
        </>
      ) : state?.enabled ? (
        <button type="button" className="btn" disabled={busy} onClick={() => void run("POST")}>
          Make a phone link
        </button>
      ) : null}
      {error && <p role="alert" className="text-fg">{error}</p>}
    </fieldset>
  );
}
