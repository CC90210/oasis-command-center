-- bravo__266_calendar_invitations.sql - booking invitations sent as our own
-- iCalendar email through OASIS Mail, and the clients' replies (2026-12-03).
--
-- WHY. Bookings at /book used Google Calendar: Google sent the invitation and
-- held the client's Accept/Decline. With BOOKING_CALENDAR_PROVIDER=oasis (and
-- OASIS_MAIL_TRANSPORT=oasis-mail) a booking is instead an invitation of ours:
-- an RFC 5546 REQUEST / CANCEL in an RFC 6047 email from conaugh@oasisai.work
-- through OASIS Mail (Sent copy in CC's mailbox), and the client's REPLY is
-- read back from conaugh@'s mailbox (lib/calendar/replies.ts).
--
-- TABLES (all additive; nothing existing is touched):
--   calendar_invitations       one row per invitation: its UID (stable for life),
--                              SEQUENCE (bumped on every reschedule and on the
--                              cancellation), the event as last sent, and each
--                              attendee's answer (attendees JSON). The row id is
--                              the provider event id stored in
--                              call_appointments.google_event_id ("oasiscal_..."),
--                              which is how updates, cancellations and the RSVP
--                              read find their way here instead of to Google.
--   calendar_invitation_sends  the exactly-once ledger: one row per (invitation,
--                              sequence, method, recipient), keyed by the same
--                              SHA-256 Idempotency-Key OASIS Mail receives. A row
--                              that says "sent" is never sent again; "unknown"
--                              or "retry" is only retried with the SAME key, and
--                              "unknown" only inside OASIS Mail's 24-hour
--                              idempotency window. provider_uid is the Sent
--                              copy's uid in OASIS Mail.
-- (The replies' own tables, a cursor and a log, are bravo__267.)
--
-- kind = 'booking' (a real booking) or 'test' (POST /api/internal/booking/
-- test-invite). A test never counts as busy time and never reaches a feed.
--
-- PII: attendee addresses and names, the client-visible agenda. Never logged.
--
-- NOT applied by this PR. Apply, then verify with
--   node scripts/turso_sql.mjs --db bravo-empire --json
--     "SELECT name FROM sqlite_master WHERE name LIKE 'calendar_invitation%'"

CREATE TABLE IF NOT EXISTS calendar_invitations (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'booking',
  organizer_user_id  TEXT NOT NULL,
  organizer_email    TEXT NOT NULL,
  organizer_name     TEXT NOT NULL DEFAULT '',
  request_id         TEXT NOT NULL,
  ical_uid           TEXT NOT NULL,
  sequence           INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'confirmed',
  summary            TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  location           TEXT NOT NULL DEFAULT '',
  start_at           TEXT NOT NULL,
  end_at             TEXT NOT NULL,
  time_zone          TEXT NOT NULL,
  attendees          TEXT NOT NULL DEFAULT '[]',
  changed_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_invitations_uid_uq
  ON calendar_invitations (ical_uid);
CREATE UNIQUE INDEX IF NOT EXISTS calendar_invitations_request_uq
  ON calendar_invitations (tenant_id, request_id);
CREATE INDEX IF NOT EXISTS calendar_invitations_organizer_idx
  ON calendar_invitations (tenant_id, organizer_user_id, status, start_at);

CREATE TABLE IF NOT EXISTS calendar_invitation_sends (
  idempotency_key  TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  invitation_id    TEXT NOT NULL,
  sequence         INTEGER NOT NULL,
  method           TEXT NOT NULL,
  recipient        TEXT NOT NULL,
  status           TEXT NOT NULL,
  message_id       TEXT,
  provider_uid     INTEGER,
  error            TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS calendar_invitation_sends_invitation_idx
  ON calendar_invitation_sends (invitation_id, sequence);
CREATE INDEX IF NOT EXISTS calendar_invitation_sends_created_idx
  ON calendar_invitation_sends (created_at);
