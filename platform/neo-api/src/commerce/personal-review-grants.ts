// Permission to review personal items. A live super admin gives it to an existing super admin for one
// tenant and a few hours. Nothing here creates an account, a role or a session.

import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { adminSessionContext, lockSuperAdminActor } from "./admin-auth";
import { eligibleOwner } from "./personal-items";

export const REVIEW_GRANT_HOURS = 8;

export class ReviewGrantError extends Error {
  constructor(public code: "denied" | "ineligible" | "stale") {
    super(`Review access ${code}.`);
    this.name = "ReviewGrantError";
  }
}

type Operator = { cookie?: string; secret?: string };
export type Reviewer = { userId: string; ending: string; grantedUntil?: Date };

const superAdmin = "jsonb_exists(u.roles_json::jsonb, 'super_admin')";
const eligible = async (db: AppDatabase, userId: string) => Boolean(await db.queryOne(
  `SELECT 1 AS active FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [userId]));

/** Super admins, and anyone still holding access in this tenant so that it can be taken away. */
export async function listReviewers(db: AppDatabase, operator: Operator, tenantId: string): Promise<Reviewer[] | undefined> {
  const staff = await adminSessionContext(db, operator.cookie, operator.secret);
  if (staff?.role !== "super_admin" || staff.session.role !== "super_admin" || !await eligible(db, staff.user.id)) return undefined;
  const rows = await db.query<{ id: string; phone_number: string | null; granted_until: Date | null }>(
    `SELECT u.id, u.phone_number, g.granted_until FROM users u LEFT JOIN personal_review_grants g
       ON g.tenant_id=$1 AND g.user_id=u.id AND g.revoked_at IS NULL AND g.granted_until > clock_timestamp()
     WHERE (${superAdmin} AND ${eligibleOwner}) OR g.user_id IS NOT NULL ORDER BY u.id LIMIT 50`, [tenantId]);
  return rows.map((row) => ({ userId: row.id, ending: row.phone_number?.slice(-4) ?? "", grantedUntil: row.granted_until ?? undefined }));
}

export async function changeReviewGrant(db: AppDatabase, operator: Operator,
  input: { tenantId: string; userId: string; action: "grant" | "revoke" }): Promise<void> {
  const { tenantId, userId, action } = input;
  await db.transaction(async (tx) => {
    const actor = await lockSuperAdminActor(tx, operator);
    if (!actor || !await eligible(tx, actor.actorId)) throw new ReviewGrantError("denied");
    // Holds the recipient's roles and account state until the grant is written.
    if (action === "grant" && !await tx.queryOne(
      `SELECT u.id FROM users u WHERE u.id=$1 AND ${superAdmin} AND ${eligibleOwner} FOR SHARE OF u`, [userId])) {
      throw new ReviewGrantError("ineligible");
    }
    const before = await tx.queryOne<{ granted_until: Date; revoked_at: Date | null }>(
      "SELECT granted_until, revoked_at FROM personal_review_grants WHERE tenant_id=$1 AND user_id=$2 FOR UPDATE",
      [tenantId, userId]);
    const after = action === "grant"
      ? await tx.queryOne<{ granted_until: Date; revoked_at: Date | null }>(
        `INSERT INTO personal_review_grants (tenant_id, user_id, granted_until)
           VALUES ($1, $2, clock_timestamp() + make_interval(hours => $3::int))
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET granted_until=EXCLUDED.granted_until, revoked_at=NULL
         RETURNING granted_until, revoked_at`, [tenantId, userId, REVIEW_GRANT_HOURS])
      : await tx.queryOne<{ granted_until: Date; revoked_at: Date | null }>(
        `UPDATE personal_review_grants SET revoked_at=clock_timestamp()
         WHERE tenant_id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING granted_until, revoked_at`, [tenantId, userId]);
    if (!after) throw new ReviewGrantError("stale");
    const snapshot = (row: { granted_until: Date; revoked_at: Date | null }) =>
      ({ grantedUntil: row.granted_until, revokedAt: row.revoked_at });
    await insertAuditLogAsync(tx, { actor, action: `personal_review_grant.${action === "grant" ? "granted" : "revoked"}`,
      entityType: "personal_review_grant", entityId: `${tenantId}:${userId}`,
      before: before ? snapshot(before) : null, after: snapshot(after) });
  });
}
