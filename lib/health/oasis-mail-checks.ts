/**
 * lib/health/oasis-mail-checks.ts — can the Command Center still reach OASIS Mail?
 *
 * WHY (2026-12-03). With OASIS_MAIL_TRANSPORT=oasis-mail, OASIS's person-written
 * mail (invoices, e-sign, support replies, the dashboard email sender, rep
 * email) and the operator-email agent's reads go through OASIS Mail
 * (lib/email/oasis-mail.ts). Its binding, its URL and its token can each go
 * missing on a deploy or a secrets push, and the first sign would otherwise be
 * a send that failed. This check makes the call a send depends on first,
 * GET /api/service/v1/health with the Worker's token, once per run, and names
 * the reason when it fails.
 *
 * Switch off: nothing goes through OASIS Mail, so it reports 0 with that said.
 * Outside the production Worker (local dev, CI) there is no binding or token by
 * design, so it reports 0 rather than a standing false alarm (as seo-checks.ts).
 */

import "server-only";
import {
  OASIS_MAIL_IDENTITIES,
  OASIS_MAIL_TRANSPORT_ENV,
  OASIS_MAIL_TRANSPORT_ON,
  oasisMailHealth,
  oasisMailSelected,
  resolveOasisMailClient,
  type OasisMailFetcher,
} from "@/lib/email/oasis-mail";
import type { DripCheck } from "./drip-checks";
import { isProductionRuntime } from "./runtime-environment";

export const OASIS_MAIL_CHECK_ID = "oasis_mail.service_reachable";

export async function observeOasisMail(
  deps: { env?: Record<string, string | undefined>; binding?: OasisMailFetcher | null; production?: boolean } = {},
): Promise<{ observed: number | null; reason: string }> {
  const env = deps.env ?? process.env;
  if (!oasisMailSelected(env)) {
    return { observed: 0, reason: `${OASIS_MAIL_TRANSPORT_ENV} is not ${OASIS_MAIL_TRANSPORT_ON}: OASIS mail still goes through Gmail, nothing to check` };
  }
  if (!(deps.production ?? isProductionRuntime())) {
    return { observed: 0, reason: "not production; the OASIS Mail binding and token exist only in the Worker" };
  }
  const resolved = await resolveOasisMailClient({ env, ...("binding" in deps ? { binding: deps.binding ?? null } : {}) });
  if (!resolved.ok) return { observed: 1, reason: `oasis_mail_unavailable: ${resolved.reason}` };
  const health = await oasisMailHealth(resolved.client);
  if (!health.ok) return { observed: 1, reason: `oasis_mail_unavailable: ${health.reason} (over the ${resolved.client.via})` };
  const missing = OASIS_MAIL_IDENTITIES.filter((identity) => !health.identities.includes(identity));
  if (missing.length) return { observed: 1, reason: `oasis_mail_identity_missing: the token may not use ${missing.join(", ")}` };
  return {
    observed: 0,
    reason: `OASIS Mail ${health.version || "(version not given)"} answered over the ${resolved.client.via} and allows ${OASIS_MAIL_IDENTITIES.join(", ")}`,
  };
}

/** No audience here: lib/health/runner.ts gives it OASIS's operator chat where it registers it. */
export const OASIS_MAIL_CHECKS: Array<Omit<DripCheck, "lane">> = [
  {
    id: OASIS_MAIL_CHECK_ID,
    title: "OASIS Mail reachable",
    severity: "critical",
    rule: { kind: "must_be_zero" },
    observe: async () => (await observeOasisMail()).observed,
    observeDetailed: async () => observeOasisMail(),
    describe: (r) =>
      r.observed === 0
        ? "the Command Center can reach OASIS Mail, or is not switched over to it."
        : "the Command Center cannot use OASIS Mail, so OASIS's person-written email is not going out and the operator-email agent cannot read. The `reason` column of health_check_runs names the code: token_missing (Worker secret OASIS_MAIL_TOKEN), bad_url (OASIS_MAIL_URL), http_401 / http_403 (the token is wrong, revoked or lacks a scope), oasis_mail_identity_missing (the token's mailbox list), timeout or network (the service itself). Rolling back is setting OASIS_MAIL_TRANSPORT to anything but oasis-mail.",
  },
];
