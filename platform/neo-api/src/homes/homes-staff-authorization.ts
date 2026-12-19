import { createHash, randomBytes, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { canonicalOwnerFromHomesSession, resolveCanonicalParticipant } from "../shared/identity";
import type { HomesStaffRole } from "./homes-mobile-auth";

/**
 * Explicit Homes staff proof (ENG-PLAN-0088 "Homes staff transport").
 *
 * An ordinary Homes session never carries staff authority. Staff stage a one-use handoff
 * from their Homes session, approve it in the browser with a live, stepped-up admin
 * session for the same canonical user, and redeem it once from the original Homes client
 * with a verifier only that client holds. The resulting short-lived credential travels in
 * `X-Neo-Homes-Staff-Proof` (native) or the path-scoped `homes_staff_proof` cookie (web).
 * Every staff check re-verifies the live admin session, the current Homes link, tenant,
 * route, session and role. Erasure and revocation set `revoked_at`.
 */
export const HOMES_STAFF_PROOF_HEADER = "x-neo-homes-staff-proof";
export const HOMES_STAFF_PROOF_COOKIE = "homes_staff_proof";
const HANDOFF_TTL_MS = 10 * 60 * 1000;
const CREDENTIAL_TTL_MS = 8 * 60 * 60 * 1000;
const STEP_UP_WINDOW_MS = 15 * 60 * 1000;
const STAFF_ROLES: readonly HomesStaffRole[] = ["super_admin", "ops_admin", "support_admin"];

export class HomesStaffAuthorizationError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "HomesStaffAuthorizationError";
  }
}

export type HomesStaffProof = { authorizationId: string; userId: string; staffRole: HomesStaffRole; expiresAt: string };
type HomesSessionScope = { sessionId: string; tenantId: string; routeId: string; participantId: string };

type AuthorizationRow = {
  id: string; tenant_id: string; route_id: string; participant_id: string; user_id: string; homes_session_id: string;
  admin_session_id: string | null; verifier_hash: string; credential_hash: string | null; expires_at: string;
  approved_at: string | null; redeemed_at: string | null; revoked_at: string | null;
};

export function hashHomesStaffSecret(value: string): string {
  return createHash("sha256").update(`neo-homes-staff-v1:${value}`).digest("hex");
}

function staffRoleFromRoles(rolesJson: string): HomesStaffRole | undefined {
  let roles: unknown = [];
  try { roles = JSON.parse(rolesJson); } catch { roles = []; }
  if (!Array.isArray(roles)) return undefined;
  return STAFF_ROLES.find((role) => roles.includes(role));
}

/** Stages a handoff for the session's own linked canonical user. */
export async function stageHomesStaffHandoff(
  db: AppDatabase,
  input: { session: HomesSessionScope; verifierHash: string; now?: string },
): Promise<{ handoffId: string; expiresAt: string }> {
  if (!/^[a-f0-9]{64}$/.test(input.verifierHash)) throw new HomesStaffAuthorizationError(400, "invalid_verifier", "Send the SHA-256 of a fresh verifier.");
  const now = input.now ?? new Date().toISOString();
  const context = await canonicalOwnerFromHomesSession(db, { tenantId: input.session.tenantId, sessionId: input.session.sessionId, now });
  const owner = context ? await resolveCanonicalParticipant(db, context) : undefined;
  if (!owner?.participantId || owner.participantId !== input.session.participantId) {
    throw new HomesStaffAuthorizationError(403, "staff_link_required", "Staff access needs a Homes account linked to your Neo account.");
  }
  const user = await db.queryOne<{ roles_json: string }>("SELECT roles_json FROM users WHERE id = $1 AND identity_state = 'active'", [owner.userId]);
  if (!user || !staffRoleFromRoles(user.roles_json)) throw new HomesStaffAuthorizationError(403, "staff_required", "This action is for authorised Neo Homes staff.");
  const id = randomUUID();
  const expiresAt = new Date(Date.parse(now) + HANDOFF_TTL_MS).toISOString();
  await db.execute(
    `INSERT INTO homes_staff_authorizations (id, tenant_id, route_id, participant_id, user_id, homes_session_id, verifier_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, input.session.tenantId, input.session.routeId, owner.participantId, owner.userId, input.session.sessionId, input.verifierHash, expiresAt],
  );
  return { handoffId: id, expiresAt };
}

/** Browser approval with the live admin session. The admin user must be the handoff's user. */
export async function approveHomesStaffHandoff(
  db: AppDatabase,
  input: { handoffId: string; adminSessionId: string; now?: string },
): Promise<void> {
  const now = input.now ?? new Date().toISOString();
  await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<AuthorizationRow>("SELECT * FROM homes_staff_authorizations WHERE id = $1 FOR UPDATE", [input.handoffId]);
    if (!row || row.revoked_at || row.approved_at || Date.parse(row.expires_at) <= Date.parse(now)) {
      throw new HomesStaffAuthorizationError(404, "handoff_unavailable", "This staff sign-in request is no longer available.");
    }
    const admin = await liveAdminSession(transaction, input.adminSessionId, now);
    if (admin && Date.parse(admin.step_up_at) < Date.parse(now) - STEP_UP_WINDOW_MS) {
      throw new HomesStaffAuthorizationError(401, "step_up_required", "Step up again as an admin before approving staff access.");
    }
    if (!admin || admin.user_id !== row.user_id || !await currentLink(transaction, row)) {
      throw new HomesStaffAuthorizationError(403, "staff_owner_mismatch", "Approve staff access from the admin account that owns this Homes account.");
    }
    await transaction.execute("UPDATE homes_staff_authorizations SET admin_session_id = $1, approved_at = $2 WHERE id = $3", [admin.id, now, row.id]);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "admin", actorId: row.user_id }, action: "homes.staff_handoff_approved", entityType: "homes_staff_authorization",
      entityId: row.id, before: { approved: false }, after: { approved: true, canonicalParticipantId: row.user_id },
    });
  });
}

/** One-time redemption by the original Homes client. Returns the raw credential once. */
export async function redeemHomesStaffHandoff(
  db: AppDatabase,
  input: { handoffId: string; verifier: string; session: HomesSessionScope; now?: string },
): Promise<{ credential: string; expiresAt: string }> {
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<AuthorizationRow>("SELECT * FROM homes_staff_authorizations WHERE id = $1 FOR UPDATE", [input.handoffId]);
    const unavailable = new HomesStaffAuthorizationError(404, "handoff_unavailable", "This staff sign-in request is no longer available.");
    if (!row || row.revoked_at || row.redeemed_at || !row.approved_at || !row.admin_session_id || Date.parse(row.expires_at) <= Date.parse(now)) throw unavailable;
    // The client sent SHA-256(verifier) when staging and keeps the verifier itself.
    if (createHash("sha256").update(input.verifier).digest("hex") !== row.verifier_hash) throw unavailable;
    if (!sameSession(row, input.session)) throw new HomesStaffAuthorizationError(403, "staff_scope_mismatch", "Redeem staff access from the Homes session that requested it.");
    const admin = await liveAdminSession(transaction, row.admin_session_id, now);
    if (!admin || admin.user_id !== row.user_id || !await currentLink(transaction, row)) {
      throw new HomesStaffAuthorizationError(403, "staff_owner_mismatch", "Staff access no longer matches the approving admin account.");
    }
    const credential = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Math.min(Date.parse(now) + CREDENTIAL_TTL_MS, Date.parse(admin.expires_at))).toISOString();
    await transaction.execute(
      "UPDATE homes_staff_authorizations SET credential_hash = $1, redeemed_at = $2, expires_at = $3 WHERE id = $4",
      [hashHomesStaffSecret(credential), now, expiresAt, row.id],
    );
    return { credential, expiresAt };
  });
}

/** The single staff verifier used by requireStaffSession and requireRewardStaff. */
export async function verifyHomesStaffAuthorization(
  db: AppDatabase,
  input: ({ credential: string } | { authorizationId: string; userId: string }) & { session: HomesSessionScope; now?: string },
): Promise<HomesStaffProof | undefined> {
  const now = input.now ?? new Date().toISOString();
  const row = "credential" in input
    ? (input.credential ? await db.queryOne<AuthorizationRow>("SELECT * FROM homes_staff_authorizations WHERE credential_hash = $1", [hashHomesStaffSecret(input.credential)]) : undefined)
    : await db.queryOne<AuthorizationRow>("SELECT * FROM homes_staff_authorizations WHERE id = $1 AND user_id = $2", [input.authorizationId, input.userId]);
  if (!row?.credential_hash || !row.redeemed_at || row.revoked_at || !row.admin_session_id || Date.parse(row.expires_at) <= Date.parse(now)) return undefined;
  if (!sameSession(row, input.session)) return undefined;
  const session = await db.queryOne("SELECT id FROM homes_mobile_sessions WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND expires_at > $3", [row.homes_session_id, row.tenant_id, now]);
  const admin = await liveAdminSession(db, row.admin_session_id, now);
  if (!session || !admin || admin.user_id !== row.user_id || !await currentLink(db, row)) return undefined;
  const user = await db.queryOne<{ roles_json: string }>("SELECT roles_json FROM users WHERE id = $1 AND identity_state = 'active'", [row.user_id]);
  const staffRole = user ? staffRoleFromRoles(user.roles_json) : undefined;
  return staffRole ? { authorizationId: row.id, userId: row.user_id, staffRole, expiresAt: row.expires_at } : undefined;
}

/** Revokes every staff authorization for a participant (erasure, sign-out of staff). */
export async function revokeHomesStaffAuthorizations(db: AppDatabase, input: { tenantId: string; participantId: string; now: string }): Promise<number> {
  const result = await db.execute(
    "UPDATE homes_staff_authorizations SET revoked_at = $1, credential_hash = NULL WHERE tenant_id = $2 AND participant_id = $3 AND revoked_at IS NULL",
    [input.now, input.tenantId, input.participantId],
  );
  return Number(result.changes);
}

function sameSession(row: AuthorizationRow, session: HomesSessionScope): boolean {
  return row.homes_session_id === session.sessionId && row.tenant_id === session.tenantId
    && row.route_id === session.routeId && row.participant_id === session.participantId;
}

async function liveAdminSession(db: AppDatabase, id: string, now: string): Promise<{ id: string; user_id: string; expires_at: string; step_up_at: string } | undefined> {
  return await db.queryOne<{ id: string; user_id: string; expires_at: string; step_up_at: string }>(
    "SELECT id, user_id, expires_at, step_up_at FROM admin_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2",
    [id, now],
  );
}

async function currentLink(db: AppDatabase, row: AuthorizationRow): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT p.id FROM homes_participants p JOIN users u ON u.id = p.user_id AND u.identity_state = 'active'
     WHERE p.id = $1 AND p.tenant_id = $2 AND p.user_id = $3 AND p.erased_at IS NULL`,
    [row.participant_id, row.tenant_id, row.user_id],
  ));
}
