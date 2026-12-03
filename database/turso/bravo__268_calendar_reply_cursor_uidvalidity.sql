-- bravo__268_calendar_reply_cursor_uidvalidity.sql - the reply reader's cursor
-- (lib/calendar/replies.ts) remembers WHICH numbering its uid belongs to,
-- 2026-12-03 (review before BOOKING_CALENDAR_PROVIDER=oasis).
--
-- A message uid means something only together with the mailbox's uidvalidity
-- (OASIS Mail INTEGRATION.md: constant, changes only if uids are renumbered).
-- calendar_reply_cursor (bravo__267) kept the uid alone, so after a renumbering
-- the reader would ask for "uids above the old cursor" and report "ok, scanned 0"
-- for as long as the new uids stayed below it: no Decline read, reminders still
-- sent. calendar_reply_cursor_v2 keeps both; when the mailbox's uidvalidity
-- changes, the reader rewinds by time (since_ms) and logs it once.
--
-- The existing cursor is carried over with uid_validity NULL ("not known yet"):
-- the next poll adopts the mailbox's current value without a rewind.
-- calendar_reply_cursor is no longer read or written after this; it can be
-- dropped later.
--
-- Additive and re-runnable (the carry-over never overwrites a v2 row). NOT
-- applied by this PR. Apply after bravo__267, then verify with
--   node scripts/turso_sql.mjs --db bravo-empire --json
--     "SELECT identity, uid_validity, last_uid FROM calendar_reply_cursor_v2"

CREATE TABLE IF NOT EXISTS calendar_reply_cursor_v2 (
  identity      TEXT PRIMARY KEY,
  uid_validity  INTEGER,
  last_uid      INTEGER NOT NULL,
  updated_at    TEXT NOT NULL
);

INSERT INTO calendar_reply_cursor_v2 (identity, uid_validity, last_uid, updated_at)
  SELECT identity, NULL, last_uid, updated_at FROM calendar_reply_cursor WHERE true
  ON CONFLICT(identity) DO NOTHING;
