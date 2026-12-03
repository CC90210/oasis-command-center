/**
 * The phone feed's private links (migration bravo__265): issue, show, rotate,
 * revoke, and resolve a request's secret to its owner.
 *
 * THE SWITCH. OASIS_CALENDAR_FEED must be exactly "on". Off (the default):
 * the feed route answers 404 for every link, and the settings route neither
 * shows nor issues one. Links issued while it was on keep their rows, so
 * switching it back on brings the same links back.
 *
 * THE SECRET. 32 random bytes, base64url (43 characters). Matched by its
 * SHA-256; kept encrypted (lib/field-encryption.ts) only so its owner can see
 * the link again. Never logged. A request whose secret has the wrong shape is
 * refused before any query.
 */

import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { exactSwitchOn } from "@/lib/env-switch";
import { decryptField, encryptField } from "@/lib/field-encryption";
import { getTursoClient } from "@/lib/turso";
import type { Owner } from "./store";

export const CALENDAR_FEED_ENV = "OASIS_CALENDAR_FEED";
export const CALENDAR_FEED_ON = "on";

/** Don't write last_used_at more often than this per link (a phone polls every few minutes). */
const LAST_USED_GRANULARITY_MS = 10 * 60_000;

type Env = Record<string, string | undefined>;

/** On only for exactly "on" (spaces around it forgiven, case not); any other value but "off" is logged once as ignored. */
export function calendarFeedEnabled(env: Env = process.env): boolean {
  return exactSwitchOn(env, CALENDAR_FEED_ENV, CALENDAR_FEED_ON, ["off"]);
}

export class FeedTokenError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "FeedTokenError";
  }
}

const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isFeedSecretShaped(value: unknown): value is string {
  return typeof value === "string" && SECRET_SHAPE.test(value);
}

export function newFeedSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function hashFeedSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** The link a phone subscribes to. `origin` is this deployment's public origin. */
export function feedUrl(origin: string, secret: string): string {
  return `${origin.replace(/\/+$/, "")}/api/calendar/feed/${secret}.ics`;
}

function storageFailure(error: unknown): never {
  const msg = error instanceof Error ? error.message : String(error);
  if (/no such table/i.test(msg)) throw new FeedTokenError("calendar_feed_storage_missing", 503);
  throw new FeedTokenError("calendar_feed_storage_failed", 500);
}

export type LiveFeedToken = { id: string; secret: string; createdAt: string; lastUsedAt: string | null };

/** The owner's live link, or null. A row whose secret cannot be decrypted is reported, never shown half-made. */
export async function getLiveFeedToken(owner: Owner): Promise<LiveFeedToken | null> {
  let row: Record<string, unknown> | undefined;
  try {
    const result = await getTursoClient().execute({
      sql: "SELECT id, token_enc, created_at, last_used_at FROM calendar_feed_tokens WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1",
      args: [owner.tenantId, owner.userId],
    });
    row = result.rows[0] as Record<string, unknown> | undefined;
  } catch (error) {
    storageFailure(error);
  }
  if (!row) return null;
  let secret: string;
  try {
    secret = decryptField(String(row.token_enc));
  } catch {
    throw new FeedTokenError("calendar_feed_token_unreadable", 500);
  }
  return {
    id: String(row.id),
    secret,
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
  };
}

/**
 * Issues a new link and revokes the old one (if any) in ONE batch, so there is
 * never a moment with two live links or with none after a failure.
 */
export async function rotateFeedToken(owner: Owner, now: Date = new Date()): Promise<LiveFeedToken> {
  const secret = newFeedSecret();
  let enc: string;
  try {
    enc = encryptField(secret);
  } catch {
    // Without the field key the link could not be shown again; refuse rather than store it in the clear.
    throw new FeedTokenError("calendar_feed_encryption_unavailable", 503);
  }
  const at = now.toISOString();
  const id = randomUUID();
  try {
    await getTursoClient().batch(
      [
        {
          sql: "UPDATE calendar_feed_tokens SET revoked_at = ? WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL",
          args: [at, owner.tenantId, owner.userId],
        },
        {
          sql: "INSERT INTO calendar_feed_tokens (id, tenant_id, user_id, token_hash, token_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          args: [id, owner.tenantId, owner.userId, hashFeedSecret(secret), enc, at],
        },
      ],
      "write",
    );
  } catch (error) {
    storageFailure(error);
  }
  return { id, secret, createdAt: at, lastUsedAt: null };
}

/** Revokes the owner's live link. Idempotent: no live link is not an error. */
export async function revokeFeedToken(owner: Owner, now: Date = new Date()): Promise<{ revoked: number }> {
  try {
    const result = await getTursoClient().execute({
      sql: "UPDATE calendar_feed_tokens SET revoked_at = ? WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL",
      args: [now.toISOString(), owner.tenantId, owner.userId],
    });
    return { revoked: result.rowsAffected };
  } catch (error) {
    storageFailure(error);
  }
}

/**
 * Membership ended (deactivated or removed): every live link these logins hold
 * in this workspace stops working, whatever the switch says, because a link
 * issued while it was on would come back with it. No table yet = no links:
 * nothing to revoke. Any other storage failure throws (FeedTokenError).
 */
export async function revokeMemberFeedTokens(tenantId: string, userIds: readonly string[], now: Date = new Date()): Promise<{ revoked: number }> {
  const ids = [...new Set(userIds.filter((id) => typeof id === "string" && id))];
  if (!tenantId || !ids.length) return { revoked: 0 };
  try {
    const result = await getTursoClient().execute({
      sql: `UPDATE calendar_feed_tokens SET revoked_at = ? WHERE tenant_id = ? AND user_id IN (${ids.map(() => "?").join(",")}) AND revoked_at IS NULL`,
      args: [now.toISOString(), tenantId, ...ids],
    });
    return { revoked: result.rowsAffected };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(msg)) return { revoked: 0 };
    storageFailure(error);
  }
}

/**
 * The owner a feed request's secret belongs to, or null (wrong shape, unknown,
 * or revoked). The route also checks the owner is still an active member. Notes the use at most every ten minutes; a failure to note it
 * never refuses the read.
 */
export async function resolveFeedSecret(secret: unknown, now: Date = new Date()): Promise<Owner | null> {
  if (!isFeedSecretShaped(secret)) return null;
  let row: Record<string, unknown> | undefined;
  try {
    const result = await getTursoClient().execute({
      sql: "SELECT id, tenant_id, user_id FROM calendar_feed_tokens WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1",
      args: [hashFeedSecret(secret)],
    });
    row = result.rows[0] as Record<string, unknown> | undefined;
  } catch (error) {
    storageFailure(error);
  }
  if (!row) return null;
  try {
    await getTursoClient().execute({
      sql: "UPDATE calendar_feed_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)",
      args: [now.toISOString(), String(row.id), new Date(now.getTime() - LAST_USED_GRANULARITY_MS).toISOString()],
    });
  } catch {
    // Bookkeeping only.
  }
  return { tenantId: String(row.tenant_id), userId: String(row.user_id) };
}
