/**
 * An environment switch that turns on for ONE exact value (2026-12-03 review
 * of the OASIS calendar switches: the comments said "exact value" while the
 * code ignored case and spaces).
 *
 * Whitespace around the value is forgiven (a pasted value often carries a
 * newline); case is not, so "OASIS" or "On" never quietly counts. Unset, empty
 * or one of the switch's own off values (`offValues`, e.g. "google" for the
 * calendar provider) is plainly off. Anything else is off too, and logged ONCE
 * per process per (switch, value), so a near miss is seen in the logs instead
 * of looking switched on.
 */

type Env = Record<string, string | undefined>;

const warned = new Set<string>();

export function exactSwitchOn(env: Env, name: string, onValue: string, offValues: readonly string[] = []): boolean {
  const value = (env[name] ?? "").trim();
  if (value === onValue) return true;
  if (value === "" || offValues.includes(value)) return false;
  const key = `${name}\u0000${value}`;
  if (!warned.has(key)) {
    warned.add(key);
    // A switch's value, never a secret; clipped and quoted so a stray character shows.
    console.warn(`[env-switch] ${name}=${JSON.stringify(value.slice(0, 40))} ignored: only "${onValue}" turns it on (exact, case-sensitive)`);
  }
  return false;
}
