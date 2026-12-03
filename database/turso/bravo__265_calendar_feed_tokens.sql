-- bravo__265_calendar_feed_tokens.sql - the phone feed's private links (2026-12-03).
--
-- WHY. CC is leaving Google Workspace, and his phone showed Google Calendar.
-- The Schedule (migration 186) becomes the calendar of record, and a phone
-- reads it as a subscribed calendar: GET /api/calendar/feed/<secret> answers an
-- iCalendar file of the owner's Schedule (lib/calendar/feed.ts). The secret in
-- the URL is the only credential (a phone's calendar sends no session), so it
-- is long (32 random bytes), revocable and rotatable from the Schedule's
-- settings.
--
-- WHAT IS STORED. One row per link ever issued. token_hash is the SHA-256 (hex)
-- of the secret and is what a request is matched on. token_enc is the same
-- secret encrypted with the field key (lib/field-encryption.ts, AES-256-GCM),
-- so the settings page can show the link again; it is never logged and never
-- leaves the owner's own session. At most one live link per owner: the partial
-- unique index below, so a rotation revokes the old row and inserts the new one
-- in one batch.
--
-- OWNERSHIP. tenant_id + user_id, like every calendar table: the owner's feed
-- is built with the same owner filter as their Schedule (lib/calendar/store.ts).
--
-- Additive only: one new table. Nothing reads it until OASIS_CALENDAR_FEED is
-- "on" (lib/calendar/feed-tokens.ts). Deploy and migration may land in either
-- order: with the table missing, the settings page says the feed is not set up.
--
-- NOT applied by this PR. Apply, then verify with
--   node scripts/turso_sql.mjs --db bravo-empire --json
--     "SELECT sql FROM sqlite_master WHERE tbl_name='calendar_feed_tokens'"

CREATE TABLE IF NOT EXISTS calendar_feed_tokens (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  token_hash    TEXT NOT NULL,
  token_enc     TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  revoked_at    TEXT,
  last_used_at  TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_feed_tokens_hash_uq
  ON calendar_feed_tokens (token_hash);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_feed_tokens_live_uq
  ON calendar_feed_tokens (tenant_id, user_id)
  WHERE revoked_at IS NULL;
