import assert from "node:assert/strict";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { reviewQueue } from "../src/commerce/owner-publication";
import { changeReviewGrant, listReviewers, REVIEW_GRANT_HOURS, ReviewGrantError } from "../src/commerce/personal-review-grants";
import { auditLogsForEntity } from "../src/shared/audit";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { UserRole } from "../src/shared/domain";

const SECRET = "personal-review-grant-secret";
const refused = (code: ReviewGrantError["code"]) => (error: unknown) => error instanceof ReviewGrantError && error.code === code;

async function open(t: test.TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  return db;
}
let next = 700;
async function person(db: AppDatabase, roles: UserRole[]) {
  const phone = `+2348000000${next++}`;
  const user = await createUser(db, { phoneNumber: phone, roles });
  if (!roles.some((role) => role.endsWith("_admin"))) return { id: user.id, operator: { secret: SECRET } };
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
  return { id: user.id, sessionId: session.id, operator: { cookie: adminSessionCookie(session, SECRET).split(";")[0]!, secret: SECRET } };
}
const grants = (db: AppDatabase) => db.query<{ tenant_id: string; user_id: string; hours: number; revoked: boolean }>(
  `SELECT tenant_id, user_id, round(extract(epoch FROM granted_until - clock_timestamp())/3600)::int AS hours,
     revoked_at IS NOT NULL AS revoked FROM personal_review_grants ORDER BY tenant_id, user_id`);
const roles = async (db: AppDatabase) => db.query("SELECT id, roles_json FROM users ORDER BY id");

test("a super admin grants and revokes review access, and both are audited", async (t) => {
  const db = await open(t);
  const admin = await person(db, ["super_admin"]);
  const reviewer = await person(db, ["super_admin"]);
  const before = await roles(db);
  await changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: reviewer.id, action: "grant" });
  assert.deepEqual(await grants(db), [{ tenant_id: "neo", user_id: reviewer.id, hours: REVIEW_GRANT_HOURS, revoked: false }]);
  const listed = await listReviewers(db, admin.operator, "neo");
  assert.ok(listed!.find((row) => row.userId === reviewer.id)!.grantedUntil);
  assert.equal(listed!.find((row) => row.userId === admin.id)!.grantedUntil, undefined);
  await changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: reviewer.id, action: "revoke" });
  assert.equal((await grants(db))[0]!.revoked, true);
  await assert.rejects(changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: reviewer.id, action: "revoke" }), refused("stale"));
  const audit = await auditLogsForEntity(db, "personal_review_grant", `neo:${reviewer.id}`);
  assert.deepEqual(audit.map((row) => [row.action, row.actor_type, row.actor_id]).sort(), [
    ["personal_review_grant.granted", "admin", admin.id], ["personal_review_grant.revoked", "admin", admin.id]]);
  await changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: admin.id, action: "grant" });
  assert.equal((await grants(db)).filter((row) => !row.revoked).length, 1);
  assert.deepEqual(await roles(db), before);
});

test("nobody else can list, grant or revoke, and only a super admin can receive access", async (t) => {
  const db = await open(t);
  const admin = await person(db, ["super_admin"]);
  const buyer = await person(db, ["buyer"]);
  const ops = await person(db, ["ops_admin"]);
  const support = await person(db, ["support_admin"]);
  const ended = await person(db, ["super_admin"]);
  const demoted = await person(db, ["super_admin"]);
  const expired = await person(db, ["super_admin"]);
  await db.execute("UPDATE admin_sessions SET revoked_at = now()::text WHERE id = $1", [ended.sessionId!]);
  await db.execute("UPDATE admin_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = $1", [expired.sessionId!]);
  await db.execute("UPDATE users SET roles_json = '[\"buyer\"]' WHERE id = $1", [demoted.id]);
  const forged = { cookie: "neo_admin_session=" + admin.sessionId + ".forged", secret: SECRET };
  for (const operator of [buyer.operator, ops.operator, support.operator, ended.operator, demoted.operator, expired.operator, forged]) {
    assert.equal(await listReviewers(db, operator, "neo"), undefined);
    for (const action of ["grant", "revoke"] as const) {
      await assert.rejects(changeReviewGrant(db, operator, { tenantId: "neo", userId: admin.id, action }), refused("denied"));
    }
  }
  for (const userId of [buyer.id, ops.id, support.id, demoted.id, "missing"]) {
    await assert.rejects(changeReviewGrant(db, admin.operator, { tenantId: "neo", userId, action: "grant" }), refused("ineligible"));
  }
  await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [ended.id]);
  await assert.rejects(changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: ended.id, action: "grant" }), refused("ineligible"));
  assert.deepEqual(await grants(db), []);
  assert.equal((await db.queryOne<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE entity_type='personal_review_grant'"))!.n, 0);
});

test("an existing grant can be revoked after its holder stops being a super admin", async (t) => {
  const db = await open(t);
  const admin = await person(db, ["super_admin"]);
  const reviewer = await person(db, ["super_admin"]);
  await changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: reviewer.id, action: "grant" });
  await db.execute("UPDATE users SET roles_json = '[\"buyer\"]' WHERE id = $1", [reviewer.id]);
  assert.ok((await listReviewers(db, admin.operator, "neo"))!.some((row) => row.userId === reviewer.id));
  await changeReviewGrant(db, admin.operator, { tenantId: "neo", userId: reviewer.id, action: "revoke" });
  assert.equal((await grants(db))[0]!.revoked, true);
  assert.equal(await reviewQueue(db, reviewer.operator), undefined);
});
