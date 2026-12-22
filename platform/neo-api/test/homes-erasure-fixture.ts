import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { AppDatabase } from "../src/shared/db";
import type { HomesErasureAuthority } from "../src/homes/homes-privacy";
import { approveHomesStaffHandoff, redeemHomesStaffHandoff, stageHomesStaffHandoff } from "../src/homes/homes-staff-authorization";

/** A stored Homes information-deletion request, the authority an erasure must cite. */
export async function homesErasureAuthority(db: AppDatabase, tenantId: string, participantId: string): Promise<HomesErasureAuthority> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO homes_privacy_requests (id, tenant_id, participant_id, request_type, subject_id, status, acknowledgement, deleted_summary,
       retained_records, source_event_id, confirmation_token, created_at, updated_at)
     VALUES ($1, $2, $3, 'homes_information_deletion', '', 'received', '', '', '[]', $4, NULL, $5, $5)`,
    [id, tenantId, participantId, `fixture:${id}`, now],
  );
  return { kind: "homes_privacy_request", requestId: id };
}

/** A live, freshly stepped-up admin session row for a user, as the admin step-up flow creates. */
export async function insertAdminSession(db: AppDatabase, userId: string, role = "super_admin"): Promise<string> {
  const id = randomUUID();
  const now = Date.now();
  await db.execute(
    "INSERT INTO admin_sessions (id, user_id, role, step_up_at, expires_at, revoked_at, created_at) VALUES ($1,$2,$3,$4,$5,NULL,$4)",
    [id, userId, role, new Date(now).toISOString(), new Date(now + 60 * 60 * 1000).toISOString()],
  );
  return id;
}

/** Runs the real staff handoff (stage, admin approve, redeem) and returns the staff proof. */
export async function grantHomesStaffProof(
  db: AppDatabase,
  session: { sessionId: string; tenantId: string; routeId: string; participantId: string; userId?: string | null },
): Promise<{ credential: string; authorizationId: string }> {
  if (!session.userId) throw new Error("Staff proof needs a linked Homes session.");
  const verifier = randomBytes(32).toString("base64url");
  const staged = await stageHomesStaffHandoff(db, { session, verifierHash: createHash("sha256").update(verifier).digest("hex") });
  await approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: await insertAdminSession(db, session.userId) });
  const { credential } = await redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier, session });
  return { credential, authorizationId: staged.handoffId };
}

/**
 * Active erasure holds keeping the given canonical phones, inserted directly for tests that only
 * need the tenant-wide staff-text cut to see them (foreign keys and triggers are bypassed for the
 * fixture rows only). Returns the hold IDs.
 */
export async function seedActiveErasureHolds(db: AppDatabase, tenantId: string, phones: readonly string[]): Promise<string[]> {
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 86_400_000).toISOString();
  const ids = phones.map(() => randomUUID());
  await db.transaction(async (transaction) => {
    await transaction.execute("SET LOCAL session_replication_role = replica");
    await transaction.execute(`INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, created_at, updated_at)
      SELECT 'fixture-report-' || id, $1, 'fixture-listing', 'fixture-reporter', 'fixture', 'fixture', 'open', 'fixture-report-' || id, $2, $2 FROM unnest($3::text[]) AS id`, [tenantId, now, ids]);
    await transaction.execute(`INSERT INTO homes_privacy_erasure_holds (id, tenant_id, participant_id, authority_ref, report_id, listing_id, retained_phone, status, expires_at, created_at)
      SELECT hold.id, $1, 'fixture-participant-' || hold.id, 'homes:fixture', 'fixture-report-' || hold.id, NULL, hold.phone, 'active', $2, $3
      FROM unnest($4::text[], $5::text[]) AS hold(id, phone)`, [tenantId, later, now, ids, phones]);
  });
  return ids;
}
