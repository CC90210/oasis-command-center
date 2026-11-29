/** The one outbound call for the OASIS Telegram webhook lane. */
import { TELEGRAM_REPLY_MAX, type OasisTelegramConfig, type OasisTelegramJob } from "./protocol";

export type TelegramSendResult =
  | { outcome: "sent"; messageId: number }
  | { outcome: "rejected"; reason: string }
  | { outcome: "ambiguous"; reason: string };

const FENCE_MARKER = /^\s*```\s*[\w+.#-]*\s*$/;
const HEADING = /^\s{0,3}(?:#{1,6}(?:\s+|$))+/;
const CLOSING_HASHES = /\s+#+$/;
const LIST_MARKER = /^(\s*)[-*]\s+/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}$/;
// Bold is a PAIR of markers around words, so a glob ("src/**/*.ts"), a power ("2**10"),
// a dunder file ("__init__.py") or a "__tests__" folder is left as it is.
const STAR_BOLD = /(^|[^\w*])\*\*(?=[^\s*])(.+?)(?<=[^\s*])\*\*(?![\w*])/g;
const UNDERSCORE_BOLD = /(^|[\s([{"'])__(?=[^\s_])(.+?)(?<=[^\s_])__(?=$|[\s)\]}"',:;!?]|\.(?!\w))/g;

function plainPass(text: string): string {
  const lines: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    // A fence marker line goes; the code between two of them stays.
    if (FENCE_MARKER.test(raw)) continue;
    const line = raw.replace(/\s+$/, "").replace(STAR_BOLD, "$1$2").replace(UNDERSCORE_BOLD, "$1$2").replace(/`/g, "");
    if (RULE.test(line)) {
      lines.push("");
    } else if (HEADING.test(line)) {
      const heading = line.replace(HEADING, "").replace(CLOSING_HASHES, "").trim();
      if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
      if (heading) lines.push(heading);
    } else {
      lines.push(line.replace(LIST_MARKER, "$1• "));
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * Markdown that slipped into a reply, as plain text: paired bold markers (** and
 * __) and backticks go, a fence marker line goes but its code stays, a "#"
 * heading becomes a plain line after a blank one, a "- " or "* " item becomes
 * "• ", and 3+ newlines become 2. PURE and idempotent (it repeats until nothing
 * changes; every change removes a marker or shortens the text, so it ends).
 * Code between fences is treated like any other line: a second pass could not
 * tell it was ever fenced, and the prompt asks for no code on a phone anyway.
 *
 * The reply is still sent with no parse_mode: with HTML or MarkdownV2 one
 * malformed entity makes Telegram refuse the whole message, and the job then
 * dead-letters. Plain text cannot be refused for its formatting.
 */
export function telegramPlainText(text: string): string {
  let out = text;
  for (let pass = 0; pass < 64; pass += 1) {
    const next = plainPass(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function fitReply(text: string): string {
  // A reply that was only markup keeps its own words rather than going out empty.
  let result = (telegramPlainText(text).trim() || text.trim()).slice(0, TELEGRAM_REPLY_MAX);
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1);
  return result.trimEnd();
}

/**
 * The exact text a reply goes out as. Idempotent: it runs on the device turn's
 * text, on a saved reply matched against the fixed replies (./jobs.ts) and again
 * before the send, and each must give the same string. A cut can leave a tail
 * the plain pass would still change (a lone "#" line), so it repeats until stable.
 */
export function telegramReplyText(text: string): string {
  let result = fitReply(text);
  for (let pass = 0; pass < 8; pass += 1) {
    const again = fitReply(result);
    if (again === result) break;
    result = again;
  }
  return result;
}

export async function sendOasisTelegramReply(input: {
  config: OasisTelegramConfig;
  job: OasisTelegramJob;
  text: string;
  fetchImpl?: typeof fetch;
}): Promise<TelegramSendResult> {
  if (input.job.chatId !== input.config.chatId) return { outcome: "rejected", reason: "chat_id_mismatch" };
  const text = telegramReplyText(input.text);
  if (!text) return { outcome: "rejected", reason: "reply_empty" };
  try {
    const response = await (input.fetchImpl ?? fetch)(
      `https://api.telegram.org/bot${input.config.botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: input.config.chatId,
          text,
          reply_parameters: { message_id: input.job.messageId, allow_sending_without_reply: true },
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { outcome: "ambiguous", reason: `telegram_http_${response.status}_invalid_json` };
    }
    const telegram = body && typeof body === "object" && !Array.isArray(body)
      ? (body as { ok?: unknown; description?: unknown; result?: unknown })
      : null;
    if (telegram?.ok !== true) {
      const description = typeof telegram?.description === "string" ? telegram.description : `http_${response.status}`;
      return { outcome: "rejected", reason: `telegram_rejected:${description}`.slice(0, 240) };
    }
    const result = telegram.result && typeof telegram.result === "object" && !Array.isArray(telegram.result)
      ? (telegram.result as { message_id?: unknown })
      : null;
    const messageId = Number(result?.message_id);
    if (!response.ok || !Number.isSafeInteger(messageId) || messageId < 1) {
      return { outcome: "ambiguous", reason: `telegram_http_${response.status}_missing_receipt` };
    }
    return { outcome: "sent", messageId };
  } catch (error) {
    // The request may have reached Telegram before the connection failed.
    return {
      outcome: "ambiguous",
      reason: `telegram_network_unknown:${error instanceof Error ? error.name : "unknown"}`,
    };
  }
}
