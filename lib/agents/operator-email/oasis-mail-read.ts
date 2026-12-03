/**
 * lib/agents/operator-email/oasis-mail-read.ts — the Operator Email Agent's
 * reader for a mailbox that lives on OASIS Mail (mail.oasisai.work), beside
 * gmail-read.ts (OAuth) and imap-read.ts (app password).
 *
 * WHY (2026-12-03). oasisai.work's mail moved to OASIS Mail; from the DNS
 * cutover Gmail receives nothing new, so a Gmail reader pointed at conaugh@ or
 * support@ would report an empty inbox forever. For OASIS's own workspace,
 * with the switch on (OASIS_MAIL_TRANSPORT=oasis-mail), an operator whose
 * connected mailbox is one OASIS Mail serves is read from OASIS Mail with the
 * Worker's token (scope read), and neither Gmail reader is asked. Every other
 * workspace and every other mailbox keeps the Gmail readers, unchanged.
 *
 * SAME SHAPE as the Gmail readers (MonitoredMessage), so ingest.ts is unchanged:
 *   - id / threadId are Gmail's API ids (hex of X-GM-MSGID / X-GM-THRID).
 *     OASIS Mail keeps Google's own ids for the imported history, so a message
 *     gmail-read already ingested dedupes against the same id after the switch;
 *   - internalDate is the service's receipt time (epoch ms), never the sender's
 *     Date header, so the cron's held-message cursor stays trustworthy;
 *   - the window is the newest `max` INBOX messages since the cursor, as before.
 * Read-only: the read routes never change a message (no seen flag, no label).
 * NEVER throws: { messages: [], diag } on any failure, like its siblings.
 */
import "server-only";
import { getUserIntegrationBundle } from "@/lib/user-integration-store";
import { WEBDEV_TENANT_ID } from "@/lib/oasis-tenant";
import {
  isOasisMailIdentity,
  oasisMailListMessages,
  oasisMailLookup,
  oasisMailRaw,
  oasisMailSelected,
  resolveOasisMailClient,
  type OasisMailFetcher,
  type OasisMailItem,
} from "@/lib/email/oasis-mail";
import type { MonitoredMessage } from "./gmail-read";

type Mailbox = "work" | "personal";
type Env = Record<string, string | undefined>;
type BundleReader = (tenantId: string, userId: string, service: string) => Promise<Record<string, string>>;

/** OASIS's own workspace: the only one whose agent may read an OASIS mailbox through the Worker's token. */
export const OASIS_MAIL_READER_TENANT_ID = WEBDEV_TENANT_ID;

/** Bytes of each message read for its text: enough for any real body, never a 25 MB attachment. */
const RAW_READ_BYTES = 512 * 1024;
/** uid-only pages walked to find the newest messages since the cursor (500 each). */
const MAX_UID_PAGES = 40;

/**
 * The OASIS Mail mailbox this operator's box is read from, or null to keep the
 * Gmail readers. The connected address decides, the way read-dispatch picks a
 * reader: the app-password connection when one exists, else the OAuth one.
 */
export async function oasisMailReadTarget(
  tenantId: string,
  userId: string,
  mailbox: Mailbox,
  deps: { env?: Env; bundle?: BundleReader } = {},
): Promise<string | null> {
  if (!oasisMailSelected(deps.env ?? process.env)) return null;
  if (tenantId !== OASIS_MAIL_READER_TENANT_ID) return null;
  const read = deps.bundle ?? getUserIntegrationBundle;
  const personal = mailbox === "personal";
  const imap = await read(tenantId, userId, personal ? "gmail_imap_personal" : "gmail_imap").catch(() => ({}) as Record<string, string>);
  const imapAddress = (imap.address || "").trim().toLowerCase();
  if (imapAddress && imap.app_password) return isOasisMailIdentity(imapAddress) ? imapAddress : null;
  const oauth = await read(tenantId, userId, personal ? "gmail_oauth_personal" : "gmail_oauth").catch(() => ({}) as Record<string, string>);
  const oauthAddress = (oauth.gmail_address || "").trim().toLowerCase();
  return isOasisMailIdentity(oauthAddress) ? oauthAddress : null;
}

/** The cron's Gmail-style window ("after:<unix>" / "newer_than:Nd") as epoch ms; two days by default. */
export function sinceMsFromQuery(query: string | undefined, now: number): number {
  if (query) {
    const after = query.match(/after:(\d+)/);
    if (after) return parseInt(after[1], 10) * 1000;
    const newer = query.match(/newer_than:(\d+)d/);
    if (newer) return now - parseInt(newer[1], 10) * 24 * 3600 * 1000;
  }
  return now - 2 * 24 * 3600 * 1000;
}

/** Gmail's API id for an X-GM-MSGID / X-GM-THRID in decimal (what OASIS Mail returns); "" when it is not one. */
export function gmailApiId(decimal: string): string {
  if (!/^\d{1,20}$/.test(decimal)) return "";
  try {
    return BigInt(decimal).toString(16);
  } catch {
    return "";
  }
}

function toMonitored(item: OasisMailItem, parsed: { text: string; date: string; subject: string }, identity: string): MonitoredMessage {
  const id = gmailApiId(item.msgId) || item.messageId || `oasis_uid_${item.uid}`;
  return {
    id,
    threadId: gmailApiId(item.threadId) || id,
    subject: item.subject || parsed.subject,
    from: item.from,
    to: item.to.join(", "),
    date: parsed.date,
    ...(item.internalDate > 0 ? { internalDate: String(item.internalDate) } : {}),
    body: parsed.text.slice(0, 8000),
    mailboxAddress: identity,
  };
}

async function parseRaw(bytes: Uint8Array): Promise<{ text: string; date: string; subject: string }> {
  try {
    const { simpleParser } = await import("mailparser");
    const parsed = await simpleParser(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const date = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? parsed.date.toISOString() : "";
    return { text: (parsed.text || parsed.html || "").toString(), date, subject: parsed.subject || "" };
  } catch {
    return { text: "", date: "", subject: "" };
  }
}

export async function readMailboxOasisMail(
  identity: string,
  opts: { query?: string; max?: number } = {},
  deps: { env?: Env; binding?: OasisMailFetcher | null; now?: () => number } = {},
): Promise<{ messages: MonitoredMessage[]; diag: string }> {
  try {
    const mailbox = identity.trim().toLowerCase();
    if (!isOasisMailIdentity(mailbox)) return { messages: [], diag: "oasis_mail_identity_not_served" };
    const resolved = await resolveOasisMailClient({
      env: deps.env ?? process.env,
      ...("binding" in deps ? { binding: deps.binding ?? null } : {}),
    });
    if (!resolved.ok) return { messages: [], diag: `oasis_mail_${resolved.reason}` };
    const client = resolved.client;
    const max = Math.min(opts.max || 40, 60);
    const sinceMs = sinceMsFromQuery(opts.query, (deps.now ?? Date.now)());

    // uid ascending: walk the uids since the cursor and keep the newest `max`.
    let newest: number[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_UID_PAGES; page++) {
      const list = await oasisMailListMessages(client, mailbox, { mailbox: "INBOX", sinceMs, limit: 500, pageToken, uidsOnly: true });
      if (!list.ok) return { messages: [], diag: `oasis_mail_list_${list.reason}` };
      newest = [...newest, ...list.messages.map((m) => m.uid)].slice(-max);
      pageToken = list.nextPageToken;
      if (!pageToken) break;
    }
    // Still more after the cap: these are not the newest, so read nothing rather than the wrong window.
    if (pageToken) return { messages: [], diag: `oasis_mail_window_over_${MAX_UID_PAGES * 500}` };
    if (!newest.length) return { messages: [], diag: "ok_0" };

    const found = await oasisMailLookup(client, mailbox, newest);
    if (!found.ok) return { messages: [], diag: `oasis_mail_lookup_${found.reason}` };
    const items = [...found.messages].sort((a, b) => a.uid - b.uid);

    const out: MonitoredMessage[] = [];
    let skipped = 0;
    for (const item of items) {
      const raw = await oasisMailRaw(client, mailbox, item.uid, { maxBytes: RAW_READ_BYTES });
      if (!raw.ok) {
        // As the Gmail readers do: skip one unreadable message, keep the tick alive.
        skipped += 1;
        continue;
      }
      out.push(toMonitored(item, await parseRaw(raw.bytes), mailbox));
    }
    return { messages: out, diag: skipped ? `ok_${out.length}_skipped_${skipped}` : `ok_${out.length}` };
  } catch {
    return { messages: [], diag: "oasis_mail_exception" };
  }
}
