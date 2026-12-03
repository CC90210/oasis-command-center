import { createHash, randomBytes } from "node:crypto";
import { cache } from "react";
import { getServiceSupabase, getSessionUser } from "@/lib/supabase-server";
import { adminGetUser } from "@/lib/turso-auth-admin";
import { dbError } from "@/lib/db-error";
import { dbBool } from "@/lib/db-bool";
import { resolveActiveProfileForUser } from "@/lib/active-profile-resolver";
import { revokeMemberFeedTokens } from "@/lib/calendar/feed-tokens";
import {
  finalizeInviteProfile,
  inviteTenantSlug,
  type InviteProfilePlan,
} from "@/lib/invite-profile-finalization";

import {
  INVITABLE_ROLES,
  isInvitableRole,
  isOasisPipelineRepRole,
  type InvitableRole,
  type TeamRole,
} from "@/lib/team-roles";

/**
 * Re-exported so every existing `from "@/lib/team"` import keeps working. The
 * declarations themselves live in lib/team-roles.ts, which has no dependencies
 * and is therefore safe for a client component to import — this module is not.
 */
export { INVITABLE_ROLES, isInvitableRole };
export type { InvitableRole, TeamRole };

/**
 * The workspace slug for a tenant id, lowercased. Null when the row is missing
 * or the read fails.
 *
 * Null is FAIL-CLOSED by construction at every current call site: both feed
 * `invitableRoleOptionsFor` / `roleAllowedForTenant`, which treat an unknown
 * workspace as "not OASIS" and therefore withhold the sales roles. A caller that
 * needs to tell "not ours" apart from "could not tell" must not use this — see
 * resolveViewerSurface's `degraded` flag, which exists for exactly that reason.
 *
 * NOTE: this lookup is inlined in roughly ten other modules. This helper is used
 * by the two surfaces added for the sales roles; consolidating the rest is a
 * separate change and not one to make while shipping a feature.
 */
export const tenantSlugFor = cache(async (tenantId: string): Promise<string | null> => {
  try {
    const supa = getServiceSupabase();
    const { data, error } = await supa
      .from("tenants")
      .select("slug")
      .eq("id", tenantId)
      .maybeSingle();
    if (error || !data) return null;
    const slug = (data as { slug?: string | null }).slug;
    return slug ? slug.trim().toLowerCase() : null;
  } catch (err) {
    console.error("[team.tenantSlugFor]", err);
    return null;
  }
});

/**
 * How long a fresh invite stays redeemable.
 *
 * THIS LIVED IN THE DATABASE AND THE DATABASE LOST IT. In Postgres the column
 * was `expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'`, so
 * createInvite() never had to supply it. The Turso port could not express that
 * expression default, dropped it, and kept the NOT NULL — leaving:
 *
 *   "expires_at" TEXT NOT NULL          <- no default, and nobody supplies it
 *
 * Every invite insert has therefore failed since the cutover with a NOT NULL
 * constraint violation, surfacing to CC as the opaque string
 * "invite_create_failed". A policy that only exists as a database default is one
 * migration away from not existing at all, and its absence is invisible until a
 * user clicks the button.
 *
 * So the policy lives here now: explicit, greppable, identical on both backends,
 * and unit-testable without a database. `inviteExpiryFrom()` is the only place
 * that computes it, and app/team/page.tsx renders THIS constant rather than a
 * hardcoded "7" that could drift away from it.
 */
export const INVITE_TTL_DAYS = 7;

/** The expiry timestamp for an invite minted at `from` (default: now). */
export function inviteExpiryFrom(from: Date = new Date()): string {
  return new Date(from.getTime() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

export type MemberRow = {
  id: string;
  auth_user_id: string | null;
  email: string;
  full_name: string;
  display_name: string | null;
  team_role: TeamRole;
  is_owner: boolean;
  /** Full-admin toggle grant — an admin elevated this member to admin_access. */
  admin_access: boolean;
  invited_by: string | null;
  joined_at: string;
  manager_user_id?: string | null;
  /** Set when a founder deactivated this teammate (migration 179). NULL = active. */
  deactivated_at?: string | null;
  deactivated_by?: string | null;
  deactivation_reason?: string | null;
};

/**
 * Active = not deactivated. Deactivated teammates keep their history but must
 * never appear in a LIVE list — assign menus, rep chips, the scorecard, form
 * routing. Every roster read below defaults to active-only, so a caller that
 * forgets to ask hides a retired rep rather than handing them new work; only
 * history views (name lookups for old records, the activity feed, the Team
 * admin page) opt in with `includeInactive`.
 */
export function isActiveMember(member: { deactivated_at?: string | null }): boolean {
  return !member.deactivated_at;
}

export type RosterOptions = { includeInactive?: boolean };

/** The refusal every live-work route returns for a deactivated target. */
export const MEMBER_DEACTIVATED_MESSAGE =
  "That teammate has been deactivated and can't take new work. Choose an active teammate.";

export type MemberStanding = "active" | "deactivated" | "not_member";

/**
 * Where one person stands in a workspace, for code about to hand them LIVE
 * work — a new owner, a collaborator, a calendar invite, a notification.
 * Before 2026-09-24 each route selected `auth_user_id` alone, so a deactivated
 * teammate passed as a member everywhere. A person with several profile rows
 * is active if any row is. A read error throws; the caller decides whether a
 * failed check refuses (writes) or skips the person (best-effort notices).
 */
export async function memberStanding(
  tenantId: string,
  authUserId: string,
): Promise<{ standing: MemberStanding; member: MemberRow | null }> {
  const { data, error } = await getServiceSupabase()
    .from("user_profiles")
    .select(MEMBER_COLUMNS)
    .eq("tenant_id", tenantId)
    .eq("auth_user_id", authUserId);
  if (error) throw dbError("memberStanding", error);
  const rows = (data ?? []) as MemberRow[];
  if (rows.length === 0) return { standing: "not_member", member: null };
  const active = rows.find(isActiveMember);
  return active ? { standing: "active", member: active } : { standing: "deactivated", member: rows[0] };
}

const MEMBER_COLUMNS =
  "id, auth_user_id, email, full_name, display_name, team_role, is_owner, admin_access, invited_by, joined_at, manager_user_id, deactivated_at, deactivated_by, deactivation_reason";

function cleanMemberName(value: string | null | undefined): string | null {
  const normalized = String(value || "").trim();
  // Several legacy profiles stored the email address (and, in one import,
  // the email plus "00") as the person's name. Never render that as identity.
  if (!normalized || normalized.includes("@")) return null;
  return normalized.slice(0, 120);
}

function nameFromMemberEmail(email: string): string {
  const local = email.split("@")[0]?.trim() || "Team member";
  return local
    .split(/[._-]+/u)
    .filter(Boolean)
    .map((part) =>
      part.length <= 2
        ? part.toUpperCase()
        : `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`,
    )
    .join(" ") || "Team member";
}

function memberPreferenceScore(member: MemberRow): number {
  return (
    // An active row outranks every deactivated one, whatever its authority:
    // the rosters filter to active AFTER this dedup, so a deactivated duplicate
    // that won here would take the person's live row with it and they would
    // vanish from every live list although they still work here.
    (isActiveMember(member) ? 10_000 : 0) +
    (dbBool(member.is_owner) ? 1_000 : 0) +
    (member.team_role === "owner" ? 500 : 0) +
    (member.team_role === "admin" ? 400 : 0) +
    (dbBool(member.admin_access) ? 200 : 0) +
    (member.auth_user_id ? 50 : 0) +
    (cleanMemberName(member.display_name) ? 20 : 0) +
    (cleanMemberName(member.full_name) ? 10 : 0)
  );
}

/**
 * Return one deterministic, human-readable row per real teammate.
 *
 * Turso contains a small amount of pre-cutover profile debt: duplicate rows
 * can share an auth id or email, and some names are email-shaped. Choosing a
 * row by database return order made Team and Activity disagree between loads.
 * Prefer the highest-authority/richest row, use the primary key as the stable
 * tiebreaker, and normalize only the returned view (no destructive data edit).
 */
export function canonicalizeTenantMembers(rows: MemberRow[]): MemberRow[] {
  const ordered = [...rows].sort(
    (left, right) =>
      memberPreferenceScore(right) - memberPreferenceScore(left) ||
      left.id.localeCompare(right.id),
  );
  const seenAuthIds = new Set<string>();
  const seenEmails = new Set<string>();
  const canonical: MemberRow[] = [];

  for (const row of ordered) {
    const authId = row.auth_user_id?.trim() || null;
    const email = row.email.trim().toLowerCase();
    if ((authId && seenAuthIds.has(authId)) || (email && seenEmails.has(email))) continue;
    if (authId) seenAuthIds.add(authId);
    if (email) seenEmails.add(email);

    const displayName = cleanMemberName(row.display_name);
    const fullName = cleanMemberName(row.full_name) || nameFromMemberEmail(email);
    canonical.push({
      ...row,
      email,
      display_name: displayName,
      full_name: fullName,
      // The two flags leave here as real booleans, as MemberRow declares them,
      // whatever shape the store handed back (lib/db-bool.ts). Every roster
      // consumer, and the members JSON the browser reads, gets true or false.
      is_owner: dbBool(row.is_owner),
      admin_access: dbBool(row.admin_access),
    });
  }

  return canonical.sort(
    (left, right) =>
      Number(dbBool(right.is_owner)) - Number(dbBool(left.is_owner)) ||
      left.joined_at.localeCompare(right.joined_at) ||
      left.id.localeCompare(right.id),
  );
}

export type InviteRow = {
  id: string;
  tenant_id: string;
  email: string | null;
  team_role: Exclude<TeamRole, "owner">;
  created_by: string;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_by: string | null;
  revoked_at: string | null;
  created_at: string;
};

export type InvitePreview = {
  tenant_id: string;
  tenant_name: string;
  /** "owner" only on an operator-minted owner-claim invite (bravo__196). */
  team_role: TeamRole;
  expires_at: string;
  email_pinned: string | null;
};

export type SessionContext = {
  authUserId: string;
  profileId: string;
  tenantId: string;
  teamRole: TeamRole;
  isOwner: boolean;
  /** admin_access toggle grant — an admin flipped this agent to full admin.
   *  Additive on top of the base team_role. */
  adminAccess: boolean;
};

/**
 * Can this member manage the team / tenant (invites, branding, integration keys,
 * cron jobs, automations, sequences, ...)? A base owner/admin, OR an agent an
 * admin has toggled `admin_access` ON.
 *
 * `adminAccess` is a SEPARATE arg (not baked into `role`) so the base role stays
 * intact for the escalation guard: setMemberRole / admin-role invites / the
 * admin_access toggle itself gate on isTrueAdminRole (below), which ignores the
 * grant, so a toggled agent can never mint a permanent admin. Admin-toggle
 * design, 2026-07-07.
 */
export function canManageTeam(role: TeamRole, adminAccess = false): boolean {
  return role === "owner" || role === "admin" || adminAccess === true;
}

/**
 * PERMANENT admin by base role (owner via is_owner, or admin/owner team_role).
 * EXCLUDES the admin_access grant. The escalation-guard predicate: only a true
 * admin may alter another member's role or grant admin. Mirrors
 * lead-scope.ts isTrueAdmin for the SessionContext shape.
 */
export function isTrueAdminRole(role: TeamRole, isOwner: boolean): boolean {
  return isOwner || role === "owner" || role === "admin";
}

export function hashInviteToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateInviteToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString("base64url");
  return { raw, hash: hashInviteToken(raw) };
}

const TEAM_INVITE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Normalize a teammate address or fail closed when it cannot pin an invite. */
export function normalizeInviteEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !TEAM_INVITE_EMAIL_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

export function inviteEmailMatchesUser(
  inviteEmail: string | null | undefined,
  userEmail: string | null | undefined,
): boolean {
  const pinned = normalizeInviteEmail(inviteEmail);
  const user = normalizeInviteEmail(userEmail);
  return pinned !== null && user !== null && pinned === user;
}

export async function getSessionContext(): Promise<SessionContext | null> {
  const user = await getSessionUser();
  if (!user) return null;
  const resolved = await resolveActiveProfileForUser(user);
  const data = resolved.profile;
  if (resolved.error || !data?.tenant_id) return null;
  return {
    authUserId: user.id,
    profileId: data.id,
    tenantId: data.tenant_id,
    teamRole: (data.team_role as TeamRole) ?? "member",
    // dbBool (lib/db-bool.ts), the same read lib/api-auth.ts makes: `!!` let the
    // string "0" pass as an owner, `=== true` refused every stored grant (1).
    isOwner: dbBool(data.is_owner),
    adminAccess: dbBool(data.admin_access),
  };
}

export async function getTenantMembers(
  tenantId: string,
  options: RosterOptions = {},
): Promise<MemberRow[]> {
  const supa = getServiceSupabase();
  const { data, error } = await supa
    .from("user_profiles")
    .select(MEMBER_COLUMNS)
    .eq("tenant_id", tenantId)
    .order("is_owner", { ascending: false })
    .order("joined_at", { ascending: true });
  if (error) throw dbError("getTenantMembers", error);
  // Canonicalize before filtering, for the same reason the sales roster does:
  // a deactivated duplicate must not knock out the authoritative row.
  const members = canonicalizeTenantMembers((data ?? []) as MemberRow[]);
  return options.includeInactive ? members : members.filter(isActiveMember);
}

/**
 * Tenant-scoped roster that defines a sales manager's cross-rep READ boundary.
 * Owner/admin/member/read-only profiles and rows without an auth identity are
 * intentionally excluded, so this list can never authorize unassigned,
 * founder, or system records.
 */
export async function getOasisSalesRepRoster(
  tenantId: string,
  managerUserId?: string,
  options: RosterOptions = {},
): Promise<MemberRow[]> {
  const supa = getServiceSupabase();
  const { data, error } = await supa
    .from("user_profiles")
    .select(MEMBER_COLUMNS)
    .eq("tenant_id", tenantId)
    .order("joined_at", { ascending: true });
  if (error) throw dbError("getOasisSalesRepRoster", error);
  // Canonicalize the FULL tenant before role filtering. Live pre-cutover data
  // contains duplicate profiles for the same auth user/email. Filtering the
  // query to sales roles first could discard the authoritative owner/admin row
  // and retain a stale manager/agent duplicate, silently admitting a founder
  // identity into the manager's cross-rep read boundary.
  const roster = canonicalizeTenantMembers((data || []) as MemberRow[]).filter(
    (member) =>
      Boolean(member.auth_user_id?.trim()) &&
      !dbBool(member.is_owner) &&
      !dbBool(member.admin_access) &&
      isOasisPipelineRepRole(member.team_role) &&
      // A deactivated manager also loses their cross-rep read boundary here.
      (options.includeInactive === true || isActiveMember(member)),
  );
  if (managerUserId === undefined) return roster;
  const managerId = managerUserId.trim().toLowerCase();
  if (!managerId) return [];
  return roster.filter((member) =>
    member.auth_user_id?.trim().toLowerCase() !== managerId &&
    member.manager_user_id?.trim().toLowerCase() === managerId,
  );
}

/**
 * The proprietor — the person who must always be assignable. Owners/admins
 * are excluded from getOasisSalesRepRoster because that function is a manager
 * authorization boundary, so they are named here rather than smuggled into it
 * through a role exception.
 */
export const OASIS_PIPELINE_ASSIGNMENT_EMAILS = [
  "conaugh@oasisai.work",
] as const;

const FORMER_OASIS_OPERATOR_AUTH_USER_IDS = new Set([
  "67036c9a-de2e-47cd-89bd-af19004585b1",
]);
const FORMER_OASIS_OPERATOR_EMAILS = new Set(["adon@oasisai.work"]);

function isFormerOasisOperator(member: Pick<MemberRow, "auth_user_id" | "email">): boolean {
  const authUserId = (member.auth_user_id || "").trim().toLowerCase();
  const email = (member.email || "").trim().toLowerCase();
  return FORMER_OASIS_OPERATOR_AUTH_USER_IDS.has(authUserId) || FORMER_OASIS_OPERATOR_EMAILS.has(email);
}

export function isOasisPipelineAssignmentMember(member: { email?: string | null }): boolean {
  const email = (member.email || "").trim().toLowerCase();
  return (OASIS_PIPELINE_ASSIGNMENT_EMAILS as readonly string[]).includes(email);
}

/**
 * Everyone a lead may be assigned to: the proprietor first, then every ACTIVE
 * rep (2026-09-24). CC owns the desk; active sales reps may receive work. This
 * one list feeds the assign menus AND the server
 * checks behind them, so the menu can never offer a person the API refuses —
 * and deactivating a rep removes them from both at once.
 *
 * Until 2026-09-24 this was the founders only, which also meant the two reps
 * who remained could not claim from the pool at all.
 */
export async function getOasisPipelineAssignmentRoster(tenantId: string): Promise<MemberRow[]> {
  const supa = getServiceSupabase();
  const { data, error } = await supa
    .from("user_profiles")
    .select(MEMBER_COLUMNS)
    .eq("tenant_id", tenantId)
    .order("joined_at", { ascending: true });
  if (error) throw dbError("getOasisPipelineAssignmentRoster", error);

  const members = canonicalizeTenantMembers((data || []) as MemberRow[]).filter(
    (member) => Boolean(member.auth_user_id?.trim()) && isActiveMember(member),
  );
  const byEmail = new Map(
    members
      .filter((member) => isOasisPipelineAssignmentMember(member))
      .map((member) => [member.email.trim().toLowerCase(), member]),
  );
  const standingOwners = OASIS_PIPELINE_ASSIGNMENT_EMAILS.flatMap((email) => {
    const member = byEmail.get(email);
    return member ? [member] : [];
  });
  if (standingOwners.length !== OASIS_PIPELINE_ASSIGNMENT_EMAILS.length) {
    throw new Error("oasis_pipeline_assignment_roster_incomplete");
  }
  const reps = members.filter(
    (member) =>
      !isOasisPipelineAssignmentMember(member) &&
      !isFormerOasisOperator(member) &&
      !dbBool(member.is_owner) &&
      isOasisPipelineRepRole(member.team_role),
  );
  return [...standingOwners, ...reps];
}

export async function listActiveInvites(tenantId: string): Promise<InviteRow[]> {
  const supa = getServiceSupabase();
  const { data, error } = await supa
    .from("tenant_invites")
    .select(
      "id, tenant_id, email, team_role, created_by, expires_at, redeemed_at, redeemed_by, revoked_at, created_at"
    )
    .eq("tenant_id", tenantId)
    .is("redeemed_at", null)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false });
  if (error) throw dbError("listActiveInvites", error);
  return (data ?? []) as InviteRow[];
}

/**
 * Revoke earlier live grants for the same tenant and normalized mailbox.
 *
 * A retry cannot resend an earlier raw token because only its hash is stored.
 * The role is deliberately NOT part of the match: correcting an Admin invite
 * to Member must revoke the older higher-privilege token. Retiring the old row
 * before minting the replacement keeps ordinary retries and double-clicks to
 * one usable grant. The browser also blocks a second submit in flight.
 */
export async function supersedeActiveInvites(args: {
  tenantId: string;
  email: string;
}): Promise<number> {
  const email = normalizeInviteEmail(args.email);
  if (!email) throw new Error("invite_email_required");

  const supa = getServiceSupabase();
  const { data, error } = await supa
    .from("tenant_invites")
    .select("id, email, team_role")
    .eq("tenant_id", args.tenantId)
    .is("redeemed_at", null)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString());
  if (error) throw dbError("invite_supersede_read_failed", error);

  const ids = ((data || []) as Array<{ id: string; email: string | null; team_role: string }>)
    .filter((row) => normalizeInviteEmail(row.email) === email)
    .map((row) => row.id);
  if (ids.length === 0) return 0;

  const update = await supa
    .from("tenant_invites")
    .update({ revoked_at: new Date().toISOString() })
    .eq("tenant_id", args.tenantId)
    .in("id", ids);
  if (update.error) throw dbError("invite_supersede_write_failed", update.error);
  return ids.length;
}

export async function createInvite(
  args: {
    tenantId: string;
    role: Exclude<TeamRole, "owner">;
    createdBy: string;
    email: string;
  },
  /**
   * Injectable for tests ONLY; every caller in the app omits it.
   *
   * The bug this exists to prevent was invisible to unit tests: the invite
   * insert omitted a NOT NULL column, which no pure function could reveal and
   * which only surfaced when a person clicked the button in production. The test
   * fake enforces the REAL column contract, so dropping a required field fails
   * here instead of in front of CC. See tests/team-invites.test.ts.
   */
  db: ReturnType<typeof getServiceSupabase> = getServiceSupabase(),
): Promise<{ id: string; rawToken: string; expiresAt: string }> {
  const supa = db;
  const email = normalizeInviteEmail(args.email);
  if (!email) throw new Error("invite_email_required");
  const { raw, hash } = generateInviteToken();
  const { data, error } = await supa
    .from("tenant_invites")
    .insert({
      tenant_id: args.tenantId,
      email,
      team_role: args.role,
      token_hash: hash,
      created_by: args.createdBy,
      // Supplied explicitly — see INVITE_TTL_DAYS. Do not remove this on the
      // assumption the column defaults: on Turso it does not, and the failure is
      // a NOT NULL violation at the moment a real person clicks Generate link.
      expires_at: inviteExpiryFrom(),
    })
    .select("id, expires_at")
    .single();
  // dbError, not `throw error`: a PostgREST/libSQL error is a PLAIN OBJECT, so
  // the route's `err instanceof Error ? err.message : "..."` fell through to the
  // generic string and hid "NOT NULL constraint failed: tenant_invites.expires_at"
  // for months. See lib/db-error.ts.
  if (error || !data) throw dbError("invite_create_failed", error);
  return { id: data.id, rawToken: raw, expiresAt: data.expires_at as string };
}

export async function previewInvite(rawToken: string): Promise<InvitePreview | null> {
  const token = rawToken.trim();
  if (!token) return null;
  const supa = getServiceSupabase();
  const { data, error } = await supa.rpc("preview_tenant_invite", {
    p_token_hash: hashInviteToken(token),
  });
  if (error || !data) return null;
  return data as InvitePreview;
}

export async function revokeInvite(inviteId: string, tenantId: string): Promise<void> {
  const supa = getServiceSupabase();
  const { error } = await supa
    .from("tenant_invites")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", inviteId)
    .eq("tenant_id", tenantId);
  if (error) throw dbError("revokeInvite", error);
}

export type RedeemInviteResult =
  | {
      ok: true;
      tenantId: string;
      teamRole: TeamRole;
      /** Where the member lands (/t/<slug>); null when it could not be read. */
      tenantSlug: string | null;
      idempotent?: boolean;
      /**
       * True when nothing was written: the caller already redeemed this invite,
       * or already belongs to this workspace. A retry after a network blip ends
       * here and succeeds instead of failing the same way twice.
       */
      alreadyMember?: boolean;
    }
  | { ok: false; error: string };

export async function redeemInvite(
  rawToken: string,
  redeemerAuthId: string
): Promise<RedeemInviteResult> {
  const supa = getServiceSupabase();
  const hash = hashInviteToken(rawToken);

  const landingSlug = async (tenantId: string): Promise<string | null> => {
    try {
      return await inviteTenantSlug(tenantId);
    } catch (err) {
      // The redemption itself is done; the member still lands on "/", which
      // resolves their workspace from the session. Logged, not hidden.
      console.error("[team.redeemInvite] landing slug lookup failed", { tenantId, err });
      return null;
    }
  };

  const preview = await previewInvite(rawToken);
  if (!preview) {
    // previewInvite returns null for invalid / expired / revoked / already-
    // redeemed tokens — the four cases are indistinguishable from its
    // shape. Before declaring failure, check whether the calling user
    // has already redeemed this exact token. That's the legitimate
    // idempotent-success case (back-button, double-submit, retry after
    // network blip, or LoginForm calling us after finalize-invite-signup
    // already ran). Without this disambiguation a real already-redeemed
    // user gets surfaced "Invite redemption failed" — Codex P2 finding.
    const { data: priorRedeem } = await supa
      .from("tenant_invites")
      .select("tenant_id, team_role")
      .eq("token_hash", hash)
      .eq("redeemed_by", redeemerAuthId)
      .not("redeemed_at", "is", null)
      .maybeSingle();
    if (priorRedeem?.tenant_id && priorRedeem.team_role) {
      // alreadyMember: this caller's profile was finished in the same write
      // that claimed the invite, so there is nothing left to do. Before
      // 2026-09-30 this branch omitted it and every retry re-ran finalization.
      const tenantId = priorRedeem.tenant_id as string;
      return {
        ok: true,
        tenantId,
        teamRole: priorRedeem.team_role as TeamRole,
        tenantSlug: await landingSlug(tenantId),
        idempotent: true,
        alreadyMember: true,
      };
    }
    return { ok: false, error: "invalid_or_expired" };
  }
  // adminGetUser, not supa.auth.admin.getUserById — GoTrue disappears with the
  // Supabase project, and this line is the FIRST thing every join path touches
  // (signup redeem, login redeem, OAuth callback, finalize-invite-signup). It
  // stays a hard requirement rather than a best-effort lookup: the email pin is
  // what stops a leaked token being redeemed onto an unrelated account.
  const authUser = await adminGetUser(supa, redeemerAuthId);
  if (!authUser.ok) return { ok: false, error: "auth_user_not_found" };
  if (!inviteEmailMatchesUser(preview.email_pinned, authUser.value.email)) {
    return { ok: false, error: "email_mismatch" };
  }
  // p_redeemer_email is REQUIRED by the Turso port. Postgres read the email
  // from auth.users inside the SECURITY DEFINER function; there is no auth.users
  // to read under Turso, so the shim takes it as an argument and fails closed
  // without it — returning "auth_user_not_found", the SAME string the lookup
  // above returns on failure. That collision is why this went unnoticed: the
  // join simply reported the error it would have reported anyway.
  // The joining member's profile (agents, primary agent, workspace name) is
  // decided HERE, before anything is claimed, and redeem_tenant_invite writes
  // it in the same batch as the claim. A failure to decide (the workspace or
  // its manifest could not be read) refuses now, with the invite untouched.
  let plan: InviteProfilePlan;
  try {
    plan = await finalizeInviteProfile({ tenantId: preview.tenant_id, teamRole: preview.team_role });
  } catch (err) {
    console.error("[team.redeemInvite] profile plan failed; invite left unclaimed", {
      tenantId: preview.tenant_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "profile_finalize_failed" };
  }
  // The value is already in hand from the adminGetUser call one line up.
  const { data, error } = await supa.rpc("redeem_tenant_invite", {
    p_token_hash: hash,
    p_redeemer_auth_id: redeemerAuthId,
    p_redeemer_email: authUser.value.email,
    // Postgres pulled this from auth.users metadata inside the function; the
    // Turso port takes it as an argument, and without it a new member's profile
    // is created with full_name set to their email address.
    p_redeemer_full_name: authUser.value.fullName,
    p_expected_tenant_id: preview.tenant_id,
    p_agents_enabled: plan.agentsEnabled,
    p_primary_agent: plan.primaryAgent,
    p_brand: plan.brand,
  });
  if (error) return { ok: false, error: error.message };
  if (!data?.ok) return { ok: false, error: data?.error ?? "invalid_or_expired" };
  const nothingWritten = data.already_member === true || data.already_redeemed === true;
  return {
    ok: true,
    tenantId: data.tenant_id,
    teamRole: data.team_role as TeamRole,
    tenantSlug: data.tenant_id === preview.tenant_id ? plan.tenantSlug : await landingSlug(data.tenant_id),
    idempotent: data.already_redeemed === true || undefined,
    alreadyMember: nothingWritten,
  };
}

export async function setMemberRole(args: {
  tenantId: string;
  targetProfileId: string;
  newRole: TeamRole;
  actor: SessionContext;
}): Promise<void> {
  // ESCALATION GUARD: altering another member's team_role is restricted to a
  // PERMANENT (true) admin — NOT the admin_access grant. A toggled agent must
  // never be able to grant/alter roles (and thereby mint an admin). Admin-toggle
  // design, 2026-07-07.
  if (!isTrueAdminRole(args.actor.teamRole, args.actor.isOwner)) {
    throw new Error("forbidden");
  }
  if (args.newRole === "owner") {
    throw new Error("ownership_transfer_not_supported");
  }
  const supa = getServiceSupabase();
  const { data: target, error: tErr } = await supa
    .from("user_profiles")
    .select("id, is_owner, tenant_id")
    .eq("id", args.targetProfileId)
    .single();
  if (tErr || !target) throw new Error("member_not_found");
  if (target.tenant_id !== args.tenantId) throw new Error("forbidden");
  if (dbBool(target.is_owner)) throw new Error("cannot_demote_owner");

  const { error } = await supa
    .from("user_profiles")
    .update({ team_role: args.newRole })
    .eq("id", args.targetProfileId);
  if (error) throw dbError("setMemberRole", error);
}

export async function removeMember(args: {
  tenantId: string;
  targetProfileId: string;
  actor: SessionContext;
}): Promise<void> {
  // Removing a member demotes + detaches them (tenant_id null, team_role
  // member). Though not a role-GRANT, it is high-consequence — a temporarily
  // elevated agent could strip real admins off the tenant — so it is restricted
  // to a PERMANENT admin; the admin_access grant does NOT confer it. The owner
  // is protected below (cannot_remove_owner).
  if (!isTrueAdminRole(args.actor.teamRole, args.actor.isOwner)) {
    throw new Error("forbidden");
  }
  const supa = getServiceSupabase();
  const { data: target, error: tErr } = await supa
    .from("user_profiles")
    .select("id, is_owner, tenant_id, auth_user_id")
    .eq("id", args.targetProfileId)
    .single();
  if (tErr || !target) throw new Error("member_not_found");
  if (target.tenant_id !== args.tenantId) throw new Error("forbidden");
  if (dbBool(target.is_owner)) throw new Error("cannot_remove_owner");

  const { error } = await supa
    .from("user_profiles")
    .update({ tenant_id: null, team_role: "member" })
    .eq("id", args.targetProfileId);
  if (error) throw dbError("removeMember", error);

  // Their phone-feed links in this workspace end with the membership
  // (lib/calendar/feed-tokens.ts), unless another active row still makes them
  // a member. An unreadable standing ends them too: a person still here can
  // issue a new link. The removal has already happened and cannot be retried
  // from here, so a failed revoke is logged, not thrown; the feed route
  // refuses a non-member's link on every request regardless.
  const authUserId = typeof target.auth_user_id === "string" ? target.auth_user_id : "";
  if (authUserId) {
    const stillMember = await memberStanding(args.tenantId, authUserId)
      .then((s) => s.standing === "active")
      .catch(() => false);
    if (!stillMember) {
      await revokeMemberFeedTokens(args.tenantId, [authUserId]).catch((revokeError: unknown) => {
        console.error("[team] removeMember: phone-feed link revoke failed", revokeError instanceof Error ? revokeError.message : "unknown");
      });
    }
  }
}
