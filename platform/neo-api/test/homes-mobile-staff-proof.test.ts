import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import {
  createHomesMobileAuthChallenge,
  createHomesMobileSession,
  verifyHomesMobileChallengeAndCreateSession,
  type HomesMobileSession,
} from "../src/homes/homes-mobile-auth";
import { requireRewardStaff } from "../src/homes/homes-mover-rewards";
import {
  approveHomesStaffHandoff,
  HomesStaffAuthorizationError,
  redeemHomesStaffHandoff,
  stageHomesStaffHandoff,
  verifyHomesStaffAuthorization,
} from "../src/homes/homes-staff-authorization";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { insertAdminSession } from "./homes-erasure-fixture";

const STAFF_PHONE = "+2348000072001";
const OTHER_STAFF_PHONE = "+2348000072002";
const SUPPORT_PHONE = "+2348000072003";

async function signIn(db: AppDatabase, phone: string, tenantId = "neo-homes"): Promise<HomesMobileSession> {
  const challenge = await createHomesMobileAuthChallenge(db, { tenantId, phoneNumber: phone });
  const { session } = await verifyHomesMobileChallengeAndCreateSession(db, { tenantId, challengeId: challenge.challengeId, code: challenge.code, platform: "native" });
  return session;
}

function rejectsWith(status: number, code: string) {
  return (error: unknown) => error instanceof HomesStaffAuthorizationError && error.status === status && error.code === code;
}

async function stage(db: AppDatabase, session: HomesMobileSession) {
  const verifier = randomBytes(32).toString("base64url");
  const staged = await stageHomesStaffHandoff(db, { session, verifierHash: createHash("sha256").update(verifier).digest("hex") });
  return { ...staged, verifier };
}

async function grant(db: AppDatabase, session: HomesMobileSession) {
  const staged = await stage(db, session);
  const adminSessionId = await insertAdminSession(db, session.userId!);
  await approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId });
  const redeemed = await redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier: staged.verifier, session });
  return { ...redeemed, authorizationId: staged.handoffId, adminSessionId };
}

function rewardScope(session: HomesMobileSession, authorizationId: string) {
  return { sessionId: session.sessionId, tenantId: session.tenantId, routeId: session.routeId, participantId: session.participantId, userId: session.userId!, authorizationId };
}

test("an ordinary Homes session for an admin user carries no staff authority and cannot stage without a role", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    await createUser(db, { phoneNumber: STAFF_PHONE, name: "Staff", roles: ["super_admin"] });
    const session = await signIn(db, STAFF_PHONE);
    assert.ok(session.userId);
    assert.equal(session.isStaff, false);
    assert.equal(session.staffRole, null);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: "", session }), undefined);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: randomBytes(32).toString("base64url"), session }), undefined);
    await assert.rejects(() => requireRewardStaff(db, rewardScope(session, randomUUID()), false), /Current authorised staff access is required/);

    const ordinary = await signIn(db, "+2348000072009");
    await assert.rejects(() => stage(db, ordinary), rejectsWith(403, "staff_required"));
    await assert.rejects(() => stageHomesStaffHandoff(db, { session, verifierHash: "not-a-hash" }), rejectsWith(400, "invalid_verifier"));
  } finally { await db.close(); }
});

test("approval needs a live, recently stepped-up admin session of the same canonical user", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    await createUser(db, { phoneNumber: STAFF_PHONE, name: "Staff", roles: ["super_admin"] });
    const other = await createUser(db, { phoneNumber: OTHER_STAFF_PHONE, name: "Other staff", roles: ["super_admin"] });
    const session = await signIn(db, STAFF_PHONE);
    const staged = await stage(db, session);

    const foreignAdmin = await insertAdminSession(db, other.id);
    await assert.rejects(() => approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: foreignAdmin }), rejectsWith(403, "staff_owner_mismatch"));
    const stale = await insertAdminSession(db, session.userId!);
    await db.execute("UPDATE admin_sessions SET step_up_at = $1 WHERE id = $2", [new Date(Date.now() - 16 * 60 * 1000).toISOString(), stale]);
    await assert.rejects(() => approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: stale }), rejectsWith(401, "step_up_required"));
    const revoked = await insertAdminSession(db, session.userId!);
    await db.execute("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), revoked]);
    await assert.rejects(() => approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: revoked }), rejectsWith(403, "staff_owner_mismatch"));
    assert.equal((await db.queryOne<{ approved_at: string | null }>("SELECT approved_at FROM homes_staff_authorizations WHERE id = $1", [staged.handoffId]))?.approved_at, null);

    const live = await insertAdminSession(db, session.userId!);
    await approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: live });
    await assert.rejects(() => approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId: live }), rejectsWith(404, "handoff_unavailable"));
    const audit = await db.queryOne<{ actor_id: string; entity_id: string }>("SELECT actor_id, entity_id FROM audit_logs WHERE action = 'homes.staff_handoff_approved'");
    assert.deepEqual(audit, { actor_id: session.userId, entity_id: staged.handoffId });

    const expired = await stage(db, session);
    await db.execute("UPDATE homes_staff_authorizations SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), expired.handoffId]);
    await assert.rejects(() => approveHomesStaffHandoff(db, { handoffId: expired.handoffId, adminSessionId: live }), rejectsWith(404, "handoff_unavailable"));
  } finally { await db.close(); }
});

test("redemption needs the client's verifier, the original Homes session and a still-matching admin owner", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    await createUser(db, { phoneNumber: STAFF_PHONE, name: "Staff", roles: ["super_admin"] });
    const other = await createUser(db, { phoneNumber: OTHER_STAFF_PHONE, name: "Other staff", roles: ["super_admin"] });
    const session = await signIn(db, STAFF_PHONE);
    const sibling = (await createHomesMobileSession(db, { tenantId: session.tenantId, routeId: session.routeId, participantId: session.participantId, canonicalPhone: session.canonicalPhone, platform: "native" })).session;

    const unapproved = await stage(db, session);
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: unapproved.handoffId, verifier: unapproved.verifier, session }), rejectsWith(404, "handoff_unavailable"));

    const staged = await stage(db, session);
    const adminSessionId = await insertAdminSession(db, session.userId!);
    await approveHomesStaffHandoff(db, { handoffId: staged.handoffId, adminSessionId });
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier: "guessed", session }), rejectsWith(404, "handoff_unavailable"));
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier: staged.verifier, session: sibling }), rejectsWith(403, "staff_scope_mismatch"));

    // Wrong owner at redemption: the Homes link moved to another user after approval.
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [other.id, session.participantId]);
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier: staged.verifier, session }), rejectsWith(403, "staff_owner_mismatch"));
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [session.userId, session.participantId]);
    // The approving admin session was revoked after approval.
    await db.execute("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), adminSessionId]);
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: staged.handoffId, verifier: staged.verifier, session }), rejectsWith(403, "staff_owner_mismatch"));

    const granted = await grant(db, session);
    const admin = await db.queryOne<{ expires_at: string }>("SELECT expires_at FROM admin_sessions WHERE id = $1", [granted.adminSessionId]);
    assert.ok(Date.parse(granted.expiresAt) <= Date.parse(admin!.expires_at));
    const stored = await db.queryOne<{ credential_hash: string; verifier_hash: string }>("SELECT credential_hash, verifier_hash FROM homes_staff_authorizations WHERE id = $1", [granted.authorizationId]);
    assert.ok(stored && !stored.credential_hash.includes(granted.credential) && stored.credential_hash.length === 64);
    await assert.rejects(() => redeemHomesStaffHandoff(db, { handoffId: granted.authorizationId, verifier: "replay", session }), rejectsWith(404, "handoff_unavailable"));
  } finally { await db.close(); }
});

test("the shared staff verifier fails closed on every drift, for staff routes and the reward inner guard", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const staffUser = await createUser(db, { phoneNumber: STAFF_PHONE, name: "Staff", roles: ["super_admin"] });
    await createUser(db, { phoneNumber: SUPPORT_PHONE, name: "Support", roles: ["support_admin"] });
    const session = await signIn(db, STAFF_PHONE);
    // One canonical Homes participant per number: another tenant gets a domain-only session.
    const otherTenant = await signIn(db, STAFF_PHONE, "other-homes-tenant");
    assert.equal(otherTenant.userId, null);
    assert.notEqual(otherTenant.participantId, session.participantId);
    const sibling = (await createHomesMobileSession(db, { tenantId: session.tenantId, routeId: session.routeId, participantId: session.participantId, canonicalPhone: session.canonicalPhone, platform: "native" })).session;

    let granted = await grant(db, session);
    assert.deepEqual(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), { authorizationId: granted.authorizationId, userId: session.userId, staffRole: "super_admin", expiresAt: granted.expiresAt });
    await requireRewardStaff(db, rewardScope(session, granted.authorizationId), true);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session: otherTenant }), undefined, "wrong tenant");
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session: sibling }), undefined, "another session of the same participant");
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session: { ...session, routeId: "other-route" } }), undefined, "wrong route");
    await assert.rejects(() => requireRewardStaff(db, { ...rewardScope(session, granted.authorizationId), userId: randomUUID() }, false), /Current authorised staff access/);
    await assert.rejects(() => requireRewardStaff(db, rewardScope(sibling, granted.authorizationId), false), /Current authorised staff access/);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session, now: new Date(Date.parse(granted.expiresAt) + 1).toISOString() }), undefined, "expired");

    await db.execute("UPDATE users SET roles_json = '[]' WHERE id = $1", [staffUser.id]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "role removed");
    await db.execute("UPDATE users SET roles_json = '[\"super_admin\"]' WHERE id = $1", [staffUser.id]);
    assert.ok(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }));

    await db.execute("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), granted.adminSessionId]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "admin session revoked");
    await assert.rejects(() => requireRewardStaff(db, rewardScope(session, granted.authorizationId), false), /Current authorised staff access/);

    granted = await grant(db, session);
    await db.execute("UPDATE admin_sessions SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), granted.adminSessionId]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "admin session expired");

    granted = await grant(db, session);
    assert.equal(Number((await db.execute("UPDATE homes_staff_authorizations SET revoked_at = $1, credential_hash = NULL WHERE participant_id = $2 AND revoked_at IS NULL", [new Date().toISOString(), session.participantId])).changes), 3);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "revoked");

    // The Homes participant must still be linked to the approving canonical user.
    granted = await grant(db, session);
    await db.execute("UPDATE homes_participants SET user_id = NULL WHERE id = $1", [session.participantId]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "participant unlinked");
    await assert.rejects(() => requireRewardStaff(db, rewardScope(session, granted.authorizationId), false), /Current authorised staff access/);
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [staffUser.id, session.participantId]);
    assert.ok(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), "relinked");
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [staffUser.id]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "canonical user no longer active");
    await db.execute("UPDATE users SET identity_state = 'active' WHERE id = $1", [staffUser.id]);

    granted = await grant(db, session);
    await db.execute("UPDATE homes_mobile_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), session.sessionId]);
    assert.equal(await verifyHomesStaffAuthorization(db, { credential: granted.credential, session }), undefined, "Homes session revoked");

    const support = await signIn(db, SUPPORT_PHONE);
    const supportProof = await grant(db, support);
    await requireRewardStaff(db, rewardScope(support, supportProof.authorizationId), false);
    await assert.rejects(() => requireRewardStaff(db, rewardScope(support, supportProof.authorizationId), true), /Current authorised staff access/);
  } finally { await db.close(); }
});
