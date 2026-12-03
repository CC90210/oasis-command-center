/**
 * lib/agents/operator-email/read-dispatch.ts — picks the read mechanism per
 * mailbox. If the operator connected the box by Gmail App Password we monitor it
 * over IMAP (imap-read); otherwise we fall back to the OAuth Gmail API reader
 * (gmail-read). Same signature + return shape as gmail-read.readMailbox, so the
 * cron and ingest are agnostic to which transport ran.
 *
 * OASIS MAIL FIRST (2026-12-03): for OASIS's own workspace with
 * OASIS_MAIL_TRANSPORT=oasis-mail, a box connected as an OASIS mailbox
 * (conaugh@ / support@) is read from OASIS Mail (oasis-mail-read), since Gmail
 * receives nothing for it after the cutover. No Gmail fallback there: an empty
 * Gmail inbox would only hide an OASIS Mail problem behind "ok_0".
 */

import "server-only";
import { readMailbox as readOAuth, type MonitoredMessage } from "./gmail-read";
import { readMailboxImap, hasImapMailbox } from "./imap-read";
import { oasisMailReadTarget, readMailboxOasisMail } from "./oasis-mail-read";

export type { MonitoredMessage };

export async function readMailbox(
  tenantId: string,
  userId: string,
  mailbox: "work" | "personal",
  opts: { query?: string; max?: number } = {},
): Promise<{ messages: MonitoredMessage[]; diag: string }> {
  const oasisMailbox = await oasisMailReadTarget(tenantId, userId, mailbox);
  if (oasisMailbox) return readMailboxOasisMail(oasisMailbox.address, opts, { ids: oasisMailbox.ids });
  if (await hasImapMailbox(tenantId, userId, mailbox)) {
    const imap = await readMailboxImap(tenantId, userId, mailbox, opts);
    if (!imap.diag.startsWith("imap_")) return imap;
    // A stale app password must not hide a valid Gmail OAuth connection.
    // OAuth remains read-only and returns its own diagnostic on failure.
    const oauth = await readOAuth(tenantId, userId, mailbox, opts);
    return oauth.messages.length > 0 || oauth.diag.startsWith("ok_")
      ? oauth
      : { messages: [], diag: `${imap.diag}; oauth=${oauth.diag}` };
  }
  return readOAuth(tenantId, userId, mailbox, opts);
}
