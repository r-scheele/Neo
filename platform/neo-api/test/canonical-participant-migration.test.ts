import assert from "node:assert/strict";
import test from "node:test";

import { findUserByPhoneNumber } from "../src/commerce/commerce";
import { createHomesMobileSession, resolveHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  canonicalParticipantMigration,
  insertFixtureHomesParticipant,
  insertFixtureUser,
  migrateBeforeCanonicalParticipants,
  seedCanonicalParticipantMigrationFixture,
} from "./canonical-participant-fixture";

test("migration 172 is inert on populated data and the dormant backfill preserves eligibility", async () => {
  const db = openTestDatabase();
  try {
    await migrateBeforeCanonicalParticipants(db);
    await seedCanonicalParticipantMigrationFixture(db);
    const existingHomesOnlySession = await createHomesMobileSession(db, {
      tenantId: "neo-homes",
      routeId: "homes-route",
      participantId: "homes-only",
      canonicalPhone: "+2348000000103",
      platform: "native",
    });
    const sessions = await db.query("SELECT * FROM homes_mobile_sessions");
    const chats = await db.query("SELECT * FROM chat_sessions");
    const listings = await db.query("SELECT * FROM homes_listings");
    const previousUsers = await db.query("SELECT id, phone_number, roles_json, updated_at FROM users ORDER BY id");
    await runMigrations(db);

    assert.deepEqual(await db.query("SELECT * FROM homes_mobile_sessions"), sessions);
    assert.deepEqual(await db.query("SELECT * FROM chat_sessions"), chats);
    assert.deepEqual(await db.query("SELECT * FROM homes_listings"), listings);
    assert.deepEqual(await db.query("SELECT id, phone_number, roles_json, updated_at FROM users ORDER BY id"), previousUsers);
    assert.equal(existingHomesOnlySession.session.userId, null);
    assert.deepEqual(await resolveHomesMobileSession(db, {
      tenantId: "neo-homes",
      token: existingHomesOnlySession.token,
    }), existingHomesOnlySession.session);
    assert.equal(await findUserByPhoneNumber(db, "+2348000000103"), undefined);
    assert.deepEqual(await db.query("SELECT id FROM homes_participants WHERE user_id IS NOT NULL"), []);
    const retainedRequests = await db.query(
      "SELECT id, confirmation_code, status, scope_review_required, coordinated_by_request_id FROM privacy_requests ORDER BY id",
    );
    assert.deepEqual(retainedRequests, [
      { id: "old-request-a", confirmation_code: "SYNTHETIC-A", status: "pending", scope_review_required: true, coordinated_by_request_id: null },
      { id: "old-request-b", confirmation_code: "SYNTHETIC-B", status: "fulfilment_blocked", scope_review_required: true, coordinated_by_request_id: null },
    ]);
    assert.ok(await db.queryOne(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_privacy_requests_one_open_deletion_per_phone'",
    ));
    assert.deepEqual(
      await db.query("SELECT id, phone_number, identity_state FROM users WHERE identity_state <> 'active' ORDER BY id"),
      [{ id: "deleted-commerce", phone_number: "deleted:historical-request", identity_state: "erased" }],
    );
    await insertFixtureUser(db, "suspended", "+2348000000109");
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = 'suspended'");
    await insertFixtureHomesParticipant(db, "homes-suspended", "+2348000000109");
    await db.execute("SELECT backfill_canonical_participants()");
    const linked = await db.query<{ id: string; user_id: string | null; roles_json: string }>(
      `SELECT p.id, p.user_id, u.roles_json FROM homes_participants p JOIN users u ON u.id = p.user_id ORDER BY p.id`,
    );
    assert.deepEqual(linked.map((row) => row.id), ["homes-only", "homes-overlap"]);
    assert.equal(linked[0].roles_json, "[]");
    assert.equal(linked[1].user_id, "existing-overlap");
    assert.equal(linked[1].roles_json, '["ops_admin"]');
    await db.execute("SELECT backfill_canonical_participants()");
    assert.deepEqual(
      await db.query("SELECT p.id, p.user_id, u.roles_json FROM homes_participants p JOIN users u ON u.id = p.user_id ORDER BY p.id"),
      linked,
    );
    await runMigrations(db);
    assert.equal(
      (await db.query("SELECT id FROM schema_migrations WHERE id = $1", [canonicalParticipantMigration])).length, 1,
    );
    assert.equal((await db.queryOne("SELECT phone_number FROM users WHERE id = 'deleted-commerce'"))?.phone_number, "deleted:historical-request");
    assert.equal((await db.query("SELECT id FROM users")).length, previousUsers.length + 2);
    assert.equal((await db.query("SELECT id FROM homes_participants")).length, 10);
  } finally {
    await db.close();
  }
});
