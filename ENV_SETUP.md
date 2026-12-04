# Environment variables

The Command Center reads env vars from `.env.local` in local dev (auto-loaded by
Next.js — never committed) and from the Vercel project's Environment Variables
in production. There is **no** `.env.agents` loader anymore — the dashboard is
fully standalone.

## Required

| Variable | Value | Notes |
|---|---|---|
| `BRAVO_SUPABASE_URL` | `https://<project-ref>.supabase.co` | Server-side Supabase URL |
| `BRAVO_SUPABASE_SERVICE_ROLE_KEY` | service role JWT | Server-only; never expose to the browser |
| `BRAVO_SUPABASE_ANON_KEY` | anon JWT | Server uses this for unauthenticated reads; also mirrored to `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| `BRAVO_ANTHROPIC_API_KEY` _or_ `ANTHROPIC_API_KEY` | Anthropic API key | Required for AI lead scoring + chat tool runner |
| `BRAVO_FIELD_ENCRYPTION_KEY` | random 32+ byte string | Generate with `python -c "import secrets; print(secrets.token_urlsafe(48))"`. Rotating this orphans every encrypted DB field, so set once and treat like a master secret. |
| `CRON_SECRET` | random secret | Required to authorize `/api/cron/*` requests in production |

### Account-security email (required for Turso password reset)

Password resets use a dedicated company-domain transactional identity. They do
not fall back to e-sign, outreach, tenant SMTP, or personal Gmail credentials.
When the dedicated `AUTH_*` set is absent, the support mailbox
(`SUPPORT_GMAIL_USER` + `SUPPORT_GMAIL_APP_PASSWORD`, below) is used; without
it, the existing company-domain `GMAIL_USER` + `GMAIL_APP_PASSWORD` Google
Workspace identity is accepted as a strict compatibility path (logged as a
fallback); consumer domains such as gmail.com are rejected. Replies always go
to `support@oasisai.work`.

| Variable | Notes |
|---|---|
| `AUTH_SMTP_HOST` | SMTP host for the approved account-security mailbox/provider |
| `AUTH_SMTP_PORT` | Usually `465` (TLS) or `587` (STARTTLS) |
| `AUTH_SMTP_SECURE` | Optional; defaults to `true` for port 465 and `false` otherwise |
| `AUTH_SMTP_USER` | Provider login; consumer-email identities are rejected |
| `AUTH_SMTP_PASSWORD` | SMTP password/API credential |
| `AUTH_FROM_EMAIL` | Approved company-domain From address, normally `security@oasisai.work` |
| `AUTH_FROM_NAME` | Optional; defaults to `OASIS AI Account Security` |
| `AUTH_ALLOWED_FROM_DOMAINS` | Optional comma-separated sender-domain allowlist for dedicated `AUTH_*` providers; defaults to `oasisai.work`. The `GMAIL_*` compatibility path remains pinned to `oasisai.work`. |

### Support mailbox (`support@oasisai.work`)

`support@oasisai.work` is OASIS's one published contact
(`lib/legal/constants.ts` `OASIS_SUPPORT_EMAIL`). With these two Worker secrets
set, OASIS's client-facing system mail leaves from it: the support desk's
acknowledgements, replies and alerts, Clients-hub emails to a client, approved
emails to a client, invoices (after an explicit `INVOICE_FROM_*`), and
account-security mail (after a dedicated `AUTH_*`). Without them each of those
keeps its previous mailbox and logs one `[support-mail]` line saying so. Every
client-facing email answers to `support@oasisai.work` (Reply-To) either way.
Sales email to leads is unaffected (`OASIS_MAIL_FROM`).

### Cloud dashboard-email drain

The once-per-minute dashboard-email cron is fail-closed behind its own switch.
It remains off unless `OASIS_DASHBOARD_EMAIL_SENDER_FORWARD` is exactly a
conventional true value (`on`, `true`, `1`, or `yes`). Live mode also requires
both `OASIS_MAIL_FROM` (an OASIS sending address) and
`OASIS_MAIL_APP_PASSWORD`; the route returns a credential-readiness error before
reading the queue when either is absent. `BRAVO_FORCE_DRY_RUN` and the existing
email send-mode controls remain authoritative even when the dedicated switch is
on.

| Variable | Notes |
|---|---|
| `SUPPORT_GMAIL_USER` | Must be exactly `support@oasisai.work`; any other mailbox is refused and logged as an error (`lib/email/support-mailbox.ts`) |
| `SUPPORT_GMAIL_APP_PASSWORD` | Google app password for that account (spaces are stripped). SMTP only: no OAuth client or redirect URI is involved |

### OASIS Mail (`mail.oasisai.work`), off until switched on

oasisai.work's mail lives on OASIS Mail, our own mailbox service. With
`OASIS_MAIL_TRANSPORT=oasis-mail`, OASIS's person-written mail that signs in to
Gmail as `conaugh@` or `support@` with one of the Worker's own credentials above
leaves through OASIS Mail's `/send-raw` instead (`lib/email/oasis-mail-transport.ts`
lists exactly which sends move and why), OASIS Mail keeps the Sent copy, and the
operator-email agent reads OASIS's own mailbox from OASIS Mail. A send whose
outcome OASIS Mail cannot confirm is held as `delivery_unknown`, never resent
through Gmail. Any other value, or none, changes nothing. Keep the Gmail
app-password secrets above on the Worker while it is on: the transport uses them
only to recognise the Worker's own sign-ins. The health run reports
`oasis_mail.service_reachable` to CC's operator chat.

| Variable | Notes |
|---|---|
| `OASIS_MAIL_TRANSPORT` | The switch: exactly `oasis-mail` turns it on. Set it as a Worker secret (rollback: any other value), never also under `vars` in `wrangler.jsonc` |
| `OASIS_MAIL_TOKEN` | Worker secret: OASIS Mail's service token `occ` (scopes `send` + `read`, mailboxes `conaugh@` and `support@`; env store key `OASIS_MAIL_OCC_TOKEN`) |
| `OASIS_MAIL_URL` | Optional origin for the HTTPS route when the `OASIS_MAIL` service binding (in `wrangler.jsonc`) is missing; default `https://mail.oasisai.work` |

### OASIS Calendar (our own calendar of record, replacing Google Calendar)

The Schedule (`lib/calendar`, migration 186) is the calendar of record. Each
switch below is off unless it says exactly what the table says; any other value,
or none, changes nothing.

| Variable | Notes |
|---|---|
| `OASIS_CALENDAR_FEED` | Exactly `on`: the phone feed. Each person can make a private, revocable subscription link to their Schedule in Schedule settings › Phone calendar (`GET /api/calendar/feed/<secret>.ics`, `lib/calendar/feed-tokens.ts`). Needs migration `bravo__265` and `BRAVO_FIELD_ENCRYPTION_KEY` (the link is kept encrypted so it can be shown again). Off: every link answers 404 and the settings section is hidden; links made while it was on come back when it is turned on again |

| `BOOKING_CALENDAR_PROVIDER` | Exactly `oasis`: new bookings become our own invitations instead of Google Calendar events. Each is an iCalendar REQUEST email from `conaugh@` through OASIS Mail, with SEQUENCE bumped and the email re-sent on a reschedule, and METHOD:CANCEL on a cancellation (`lib/calendar/oasis-provider.ts`). /book's free time then comes from the Schedule plus booked appointments, not Google free/busy, and clients' Accept/Decline are read back from `conaugh@` by the reminders cron (`lib/calendar/replies.ts`). **Takes effect only together with `OASIS_MAIL_TRANSPORT=oasis-mail`**; until then bookings stay on Google. A booking keeps the provider it was made with: changes and RSVP reads route by its event id, so flipping either way is safe. Needs migration `bravo__266` |
| `BOOKING_CALENDAR_DRY_RUN` | Exactly `on`: /book computes free time both ways on every read, serves the provider in effect, and logs `[booking.calendar-dry-run]` with the slots only one side offers (slot times and counts only). A failure on the compared side never affects /book |
| `OASIS_CALENDAR_ORGANIZER_NAME` | Optional display name on invitations (default `OASIS AI Solutions`) |

`POST /api/internal/booking/test-invite` (signed like the DM setter's routes,
with `BOOKING_AGENT_SECRET_BEA`; `scripts/calendar-test-invite.mjs` signs for you)
sends ONE test invitation through the real path to an `@oasisai.work` or
`@olivet.faith` address, or to an exact address listed in
`BOOKING_TEST_INVITE_EXTRA_RECIPIENTS` (comma-separated, optional; for a test
read in a real Gmail or Outlook inbox) (at most 5 emails a day), answers with the outcome and
OASIS Mail's Sent uid, and can then update or cancel it, read the reply
(`poll-replies`) and report `status`. It refuses while `OASIS_MAIL_TRANSPORT` is
not `oasis-mail`, never needs the calendar switch, and needs migrations
`bravo__266` (and `bravo__267` for replies). The route's header describes the body.

`POST /api/internal/booking/schedule` (signed the same way, `BOOKING_AGENT_SECRET_BEA`) is Bravo's calendar: list,
create and delete events on the booking organizer's own Schedule (his "Meetings" calendar), each new event with its
own Oasis Meet room when asked (`lib/booking/agent-schedule.ts`). Bravo uses it instead of Google Calendar once
`BRAVO_CALENDAR_PROVIDER=oasis` is set in BEA's env store. Guests are recorded, never emailed; delete removes only
events this route made. It needs no switch here: it works as soon as it is deployed.

Importing the Google Calendar export into the Schedule is a script, dry run by
default: `node --conditions=react-server --import tsx scripts/import-google-calendar.ts --file <export.json>`,
then the same with `--apply` (idempotent; see the script's header).

`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are auto-derived
from the `BRAVO_*` variants in [next.config.js](next.config.js); set them
explicitly only if you want different values for browser vs server.

## Optional

| Variable | Default | Purpose |
|---|---|---|
| `OPERATOR_EMAIL` | _unset_ | Single-tenant fallback email for `getActiveProfile()`. Only consulted when `OPERATOR_EMAIL_FALLBACK_ENABLED=true`. Leave unset on multi-tenant deploys. |
| `OPERATOR_EMAIL_FALLBACK_ENABLED` | _unset_ | Set to `"true"` ONLY for single-tenant dev. On a multi-tenant deploy the fallback returns the operator's profile to anyone who hits an unauthed render — cross-tenant leak. Default is fail-closed (return null on no session). |
| `ADMIN_EMAILS` | _empty_ | Comma-separated list of admin emails |
| `OPERATOR_TIMEZONE` | `America/Toronto` | Server-side TZ for cron + date formatting |
| `NEXT_PUBLIC_OPERATOR_TIMEZONE` | `America/Toronto` | Browser-side TZ for the live clock |
| `PUBLIC_APP_URL` | `https://agent-dashboard-cc90210.vercel.app` | Used by CLI pair / provisioning routes |
| `BRAVO_DASHBOARD_URL` | falls back to `PUBLIC_APP_URL` | Pairing flow alias |
| `CRON_ALLOW_LOCAL` | _unset_ | Set to `"1"` to bypass cron auth in local dev |
| `EMPIRE_DATA_BACKEND` | `supabase` | Switch to `turso` to enable libSQL fallback |
| `TURSO_DB_PATH` / `TURSO_DB_URL` / `TURSO_AUTH_TOKEN` | _unset_ | Required when `EMPIRE_DATA_BACKEND=turso` |

## Optional — Founder-audit booking (shared OASIS calendar)

The founder handoff on `/pipeline/[id]` books a 15-minute audit and emails the
client a Calendar invite with a Meet link. A host who has connected their own
Google books as themselves; a host who has **not** — or whose token Google has
revoked — falls back to a shared OASIS workspace calendar, which is what these
variables configure. With none of them set, that fallback cannot run and any
host without a working personal connection is unbookable.

| Variable | Default | Purpose |
|---|---|---|
| `GOOGLE_SYSTEM_CALENDAR_REFRESH_TOKEN` | _unset_ | Long-lived refresh credential for the shared calendar account. Needs `calendar.events` or the broader `calendar` scope that contains it. |
| `GOOGLE_SYSTEM_CALENDAR_CLIENT_ID` | falls back to `GOOGLE_OAUTH_CLIENT_ID`, then `GOOGLE_CLIENT_ID` | The OAuth client that **minted** the refresh credential. |
| `GOOGLE_SYSTEM_CALENDAR_CLIENT_SECRET` | falls back to `GOOGLE_OAUTH_CLIENT_SECRET`, then `GOOGLE_CLIENT_SECRET` | Secret for that same client. |
| `GOOGLE_SYSTEM_CALENDAR_ADDRESS` | _empty_ | The account that owns the credential, e.g. `conaugh@oasisai.work`. |
| `GOOGLE_CALENDAR_ID` | `primary` | Target calendar on that account. |
| `GOOGLE_FOUNDER_MEETING_CC_EMAIL` | `conaugh@oasisai.work` | Ops address copied on every audit invite. |

**Two things that are easy to get wrong, and both fail confusingly:**

1. **The client must be the one that minted the credential.** A Google refresh
   grant is only valid from its own OAuth client, so a credential minted
   elsewhere is rejected with `invalid_client` however new it is. This is why
   `GOOGLE_SYSTEM_CALENDAR_CLIENT_ID/_SECRET` exist as a separate pair: the
   rep-facing client must be a **Web** client (it needs an https redirect URI
   for the consent bounce), while the shared calendar is a headless service
   identity and is perfectly happy as an installed/desktop client. One client
   cannot be the best form of both. Leave the pair unset only when the shared
   credential really was minted by `GOOGLE_CLIENT_ID`.

2. **`GOOGLE_SYSTEM_CALENDAR_ADDRESS` must be the account that owns the
   credential** — not an aspirational alias like `meetings@`. It doubles as the
   allowed "organizer echo" attendee, so a mismatch fails the booking's identity
   assertion *after* the event has already been created.

Verify a change end to end with
`node --conditions=react-server --import tsx scripts/verify-workspace-calendar-live.ts`,
which books through the calendar adapter against real Google and cancels the
event it creates. `calendar.workspace_credential_usable` in the 15-minute health
cron then watches the credential continuously and alerts on the `operator` lane.

## Optional — AI provider fallbacks

The `/api/usage` and operator-credential routes look up these "platform default"
keys when a tenant hasn't supplied their own. Leave unset for tenant-only mode.

| Variable | Provider |
|---|---|
| `PLATFORM_DEFAULT_ANTHROPIC_API_KEY` | Anthropic |
| `PLATFORM_DEFAULT_OPENAI_API_KEY` | OpenAI |
| `PLATFORM_DEFAULT_OPENROUTER_API_KEY` | OpenRouter |
| `PLATFORM_DEFAULT_GOOGLE_API_KEY` | Google |

## Optional — SMS webhooks

| Variable | Purpose |
|---|---|
| `TWILIO_AUTH_TOKEN` | Validates `/api/webhooks/twilio/sms-inbound` signatures |
| `TEXTTORRENT_WEBHOOK_SECRET` | Validates `/api/webhooks/texttorrent/sms-inbound` |

## Optional — Override approval HMAC

| Variable | Purpose |
|---|---|
| `OASIS_PROFILE_ID` | Tenant ID for the override approver flow |
| `OASIS_OUTBOUND_HMAC_SECRET` | Signs Approve/Deny callbacks on `/overrides` |

## Optional — UI feature flags

| Variable | Default | Effect |
|---|---|---|
| `NEXT_PUBLIC_TOOL_TIMELINE` | _on_ | Set to `"false"` to hide the chat tool timeline |
| `NEXT_PUBLIC_VERIFY_ACTIONS` | _on_ | Set to `"false"` to skip action-verification UI |

## Optional — Filesystem inbox fallback (legacy)

The agent-inbox layer falls back to filesystem reads under the agents' repos
only when the Supabase inbox is unavailable. These paths default to siblings of
this repo and almost never need to be set explicitly.

| Variable | Default |
|---|---|
| `BRAVO_REPO_ROOT` | `path.resolve(process.cwd(), "..", "..")` |
| `BRAVO_REPO` | `~/Business-Empire-Agent` |
| `MAVEN_REPO` | `~/CMO-Agent` |
| `ATLAS_REPO` | `~/APPS/CFO-Agent` |
| `AURA_REPO` | `~/AURA` |
| `LIFE_PRESERVATION_REPO` | `~/life-preservation` |

## Local setup

1. Create `.env.local` at the repo root
2. Paste the **Required** keys above, filling in values
3. `npm install && npm run dev` — opens at http://localhost:3100

`.env.local` is gitignored by Next.js defaults. Do not commit it.

## Vercel setup

The Vercel project `agent-dashboard` (org `cc90210`) already holds production
env values. After `vercel link`:

1. Go to https://vercel.com → `agent-dashboard` → Settings → Environment Variables
2. Confirm the **Required** keys above are present for **Production** and **Preview**
3. `vercel --prod` to deploy

## Why service role (not anon) on the server?

Every page renders on Vercel's server runtime via React Server Components. The
service role key never reaches the browser. Interactive features that need
RLS-aware behavior swap to per-request anon-key clients.

## Related
- [[README]]
