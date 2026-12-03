-- bravo__267_calendar_replies.sql - reading clients' Accept / Decline to our
-- booking invitations (bravo__266) back from conaugh@'s mailbox on OASIS Mail
-- (lib/calendar/replies.ts), 2026-12-03.
--
--   calendar_reply_cursor        per mailbox, the last message uid looked at;
--   calendar_invitation_replies  one row per answer considered, with its outcome
--                                (applied / stale_sequence / unauthenticated /
--                                ...), so nothing is applied twice and support
--                                can see why an answer did not count.
-- Read-only on the mailbox: no message is changed, and only the answer (who,
-- which invitation, accept/decline) is kept, never the message.
--
-- Additive only. NOT applied by this PR. Apply after bravo__266, then verify with
--   node scripts/turso_sql.mjs --db bravo-empire --json
--     "SELECT name FROM sqlite_master WHERE name IN ('calendar_reply_cursor','calendar_invitation_replies')"

CREATE TABLE IF NOT EXISTS calendar_reply_cursor (
  identity    TEXT PRIMARY KEY,
  last_uid    INTEGER NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calendar_invitation_replies (
  id              TEXT PRIMARY KEY,
  identity        TEXT NOT NULL,
  message_uid     INTEGER NOT NULL,
  invitation_id   TEXT,
  attendee_email  TEXT,
  partstat        TEXT,
  reply_sequence  INTEGER,
  outcome         TEXT NOT NULL,
  received_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS calendar_invitation_replies_invitation_idx
  ON calendar_invitation_replies (invitation_id);
