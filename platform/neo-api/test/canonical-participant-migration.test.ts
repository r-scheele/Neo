import assert from "node:assert/strict";
import test from "node:test";

import { findUserByPhoneNumber } from "../src/commerce/commerce";
import { hashSessionToken, resolveHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  canonicalParticipantMigration,
  fixtureTime,
  insertFixtureHomesParticipant,
  insertFixtureUser,
  migrateBeforeCanonicalParticipants,
  migrateThroughCanonicalParticipants,
  seedCanonicalParticipantMigrationFixture,
} from "./canonical-participant-fixture";

const participantErasureMigration = "173_participant_erasure.sql";
const homesOnlyToken = "synthetic-homes-only-session-token";

async function seedHomesOnlySession(db: AppDatabase): Promise<void> {
  await db.execute(
    `INSERT INTO homes_mobile_sessions (id, tenant_id, route_id, participant_id, canonical_phone, token_hash,
       platform, expires_at, created_at, last_seen_at)
     VALUES ('homes-only-session', 'neo-homes', 'homes-route', 'homes-only', '+2348000000103', $1,
       'native', '2027-12-31T00:00:00.000Z', $2, $2)`,
    [hashSessionToken(homesOnlyToken), fixtureTime],
  );
}

async function insertConfirmation(db: AppDatabase, input: {
  actionId: string; chatId: string; userId: string; requestId: string; eventId: string;
}): Promise<void> {
  await db.execute(
    `INSERT INTO pending_actions (id, chat_session_id, actor_user_id, action_type, status, canonical_payload_json,
       payload_digest, displayed_summary, expires_at, confirmation_event_id, result_entity_ids_json,
       tenant_id, domain, created_at, updated_at, completed_at)
     VALUES ($1, $2, $3, 'request_privacy_deletion', 'completed', '{}', 'digest', 'Delete my Neo data', $6, $4,
       $5, 'neo', 'commerce', $6, $6, $6)`,
    [input.actionId, input.chatId, input.userId, input.eventId, JSON.stringify({ privacyRequestId: input.requestId }), fixtureTime],
  );
}

async function insertSignedOrigin(db: AppDatabase, input: { id: string; eventId: string; phone: string; order: number }): Promise<void> {
  const payload = JSON.stringify({
    providerMessageId: input.eventId,
    fromPhoneNumber: input.phone,
    channelRoute: { tenantId: "neo", domain: "commerce", routeId: "commerce-route" },
  });
  await db.execute(
    `INSERT INTO inbox_events (id, provider, event_type, provider_event_id, conversation_key, occurred_at, receipt_order,
       payload_json, payload_hash, status, next_attempt_at, created_at, updated_at, tenant_id, domain, trace_id)
     VALUES ($1, 'mock', 'whatsapp_message', $2, $3, $4, $5, $6, 'hash', 'completed', $4, $4, $4, 'neo', 'commerce', $1)`,
    [input.id, input.eventId, `commerce-route:${input.phone}`, fixtureTime, input.order, payload],
  );
}

// Scope backfill fixture. One request has exactly one completed confirmation whose chat and
// signed origin agree. A second has two confirmations and stays in review. A third has a
// confirmation whose origin phone belongs to someone else.
async function seedScopeBackfillFixture(db: AppDatabase): Promise<void> {
  await insertFixtureUser(db, "scoped-owner", "+2348000000110", '["buyer"]');
  await db.execute(
    `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, state, conversation_identity, started_at, last_message_at)
     VALUES ('scoped-chat', 'whatsapp', 'scoped-owner', '+2348000000110', 'buyer', 'identified', 'whatsapp:commerce-route:+2348000000110', $1, $1)`,
    [fixtureTime],
  );
  await db.execute(
    `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
     VALUES ('scoped-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-S', $1),
            ('ambiguous-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-T', $1),
            ('foreign-origin-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-U', $1)`,
    [fixtureTime],
  );
  await insertConfirmation(db, { actionId: "scoped-action", chatId: "scoped-chat", userId: "scoped-owner", requestId: "scoped-request", eventId: "wamid.scoped" });
  await insertSignedOrigin(db, { id: "scoped-origin", eventId: "wamid.scoped", phone: "+2348000000110", order: 9_000_001 });
  await insertConfirmation(db, { actionId: "ambiguous-action-1", chatId: "scoped-chat", userId: "scoped-owner", requestId: "ambiguous-request", eventId: "wamid.ambiguous-1" });
  await insertConfirmation(db, { actionId: "ambiguous-action-2", chatId: "scoped-chat", userId: "scoped-owner", requestId: "ambiguous-request", eventId: "wamid.ambiguous-2" });
  await insertSignedOrigin(db, { id: "ambiguous-origin-1", eventId: "wamid.ambiguous-1", phone: "+2348000000110", order: 9_000_002 });
  await insertSignedOrigin(db, { id: "ambiguous-origin-2", eventId: "wamid.ambiguous-2", phone: "+2348000000110", order: 9_000_003 });
  await insertConfirmation(db, { actionId: "foreign-action", chatId: "scoped-chat", userId: "scoped-owner", requestId: "foreign-origin-request", eventId: "wamid.foreign" });
  await insertSignedOrigin(db, { id: "foreign-origin", eventId: "wamid.foreign", phone: "+2348000000111", order: 9_000_004 });
}

test("migration 172 is inert on populated data", async () => {
  const db = openTestDatabase();
  try {
    await migrateBeforeCanonicalParticipants(db);
    await seedCanonicalParticipantMigrationFixture(db);
    await seedHomesOnlySession(db);
    const sessions = await db.query("SELECT * FROM homes_mobile_sessions ORDER BY id");
    const chats = await db.query("SELECT * FROM chat_sessions");
    const listings = await db.query("SELECT * FROM homes_listings");
    const previousUsers = await db.query("SELECT id, phone_number, roles_json, updated_at FROM users ORDER BY id");
    await migrateThroughCanonicalParticipants(db);

    assert.deepEqual(await db.query("SELECT * FROM homes_mobile_sessions ORDER BY id"), sessions);
    assert.deepEqual(await db.query("SELECT * FROM chat_sessions"), chats);
    assert.deepEqual(await db.query("SELECT * FROM homes_listings"), listings);
    assert.deepEqual(await db.query("SELECT id, phone_number, roles_json, updated_at FROM users ORDER BY id"), previousUsers);
    assert.equal(await findUserByPhoneNumber(db, "+2348000000103"), undefined);
    assert.deepEqual(await db.query("SELECT id FROM homes_participants WHERE user_id IS NOT NULL"), []);
    assert.deepEqual(await db.query(
      "SELECT id, confirmation_code, status, scope_review_required, coordinated_by_request_id FROM privacy_requests ORDER BY id",
    ), [
      { id: "old-request-a", confirmation_code: "SYNTHETIC-A", status: "pending", scope_review_required: true, coordinated_by_request_id: null },
      { id: "old-request-b", confirmation_code: "SYNTHETIC-B", status: "fulfilment_blocked", scope_review_required: true, coordinated_by_request_id: null },
    ]);
    assert.deepEqual(
      await db.query("SELECT id, phone_number, identity_state FROM users WHERE identity_state <> 'active' ORDER BY id"),
      [{ id: "deleted-commerce", phone_number: "deleted:historical-request", identity_state: "erased" }],
    );
    assert.equal(await db.queryOne("SELECT id FROM schema_migrations WHERE id = $1", [participantErasureMigration]), undefined);
  } finally {
    await db.close();
  }
});

test("migration 173 backfills links once, coordinates duplicates, backfills verified scope and erases late deleted users", async () => {
  const db = openTestDatabase();
  try {
    await migrateBeforeCanonicalParticipants(db);
    await seedCanonicalParticipantMigrationFixture(db);
    await seedHomesOnlySession(db);
    await migrateThroughCanonicalParticipants(db);
    // Written by an older Commerce fulfilment after 172 ran (R724-9).
    await insertFixtureUser(db, "late-deleted", "deleted:after-172", '["buyer"]');
    await insertFixtureUser(db, "suspended", "+2348000000109");
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = 'suspended'");
    await insertFixtureHomesParticipant(db, "homes-suspended", "+2348000000109");
    await seedScopeBackfillFixture(db);
    // Security review 5 (S725E-5): one historical inbound message holding a \u0000 escape, which
    // jsonb refuses, must not fail the migration; its request stays in scope review.
    await insertConfirmation(db, { actionId: "nul-action", chatId: "scoped-chat", userId: "scoped-owner", requestId: "nul-origin-request", eventId: "wamid.nul" });
    await db.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
       VALUES ('nul-origin-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-N', $1)`, [fixtureTime]);
    await db.execute(
      `INSERT INTO inbox_events (id, provider, event_type, provider_event_id, conversation_key, occurred_at, receipt_order,
         payload_json, payload_hash, status, next_attempt_at, created_at, updated_at, tenant_id, domain, trace_id)
       VALUES ('nul-origin', 'mock', 'whatsapp_message', 'wamid.nul', 'commerce-route:+2348000000110', $1, 9000005, $2, 'hash', 'completed', $1, $1, $1, 'neo', 'commerce', 'nul-origin')`,
      [fixtureTime, '{"providerMessageId":"wamid.nul","fromPhoneNumber":"+2348000000110","text":"a\\u0000b","channelRoute":{"tenantId":"neo","domain":"commerce","routeId":"commerce-route"}}']);
    await assert.rejects(() => db.queryOne("SELECT payload_json::jsonb FROM inbox_events WHERE id = 'nul-origin'"), /unsupported Unicode escape sequence/);
    // A lone surrogate (a split emoji) is also refused by jsonb and must not fail the migration.
    await insertConfirmation(db, { actionId: "surrogate-action", chatId: "scoped-chat", userId: "scoped-owner", requestId: "surrogate-origin-request", eventId: "wamid.surrogate" });
    // A request with one parseable and one unparseable origin must stay in review, not be scoped
    // to the origin that happened to parse (security review 5, S6-1).
    await insertConfirmation(db, { actionId: "mixed-action-1", chatId: "scoped-chat", userId: "scoped-owner", requestId: "mixed-origin-request", eventId: "wamid.mixed-valid" });
    await insertConfirmation(db, { actionId: "mixed-action-2", chatId: "scoped-chat", userId: "scoped-owner", requestId: "mixed-origin-request", eventId: "wamid.mixed-nul" });
    await db.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
       VALUES ('surrogate-origin-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-L', $1),
              ('mixed-origin-request', 'scoped-owner', '+2348000000110', 'deletion', 'completed', 'SYNTHETIC-M', $1)`, [fixtureTime]);
    await insertSignedOrigin(db, { id: "mixed-valid-origin", eventId: "wamid.mixed-valid", phone: "+2348000000110", order: 9_000_006 });
    for (const [id, eventId, text, order] of [
      ["surrogate-origin", "wamid.surrogate", "hello \\ud83d", 9_000_007],
      ["mixed-nul-origin", "wamid.mixed-nul", "a\\u0000b", 9_000_008],
    ] as const) {
      await db.execute(
        `INSERT INTO inbox_events (id, provider, event_type, provider_event_id, conversation_key, occurred_at, receipt_order,
           payload_json, payload_hash, status, next_attempt_at, created_at, updated_at, tenant_id, domain, trace_id)
         VALUES ($1, 'mock', 'whatsapp_message', $2, 'commerce-route:+2348000000110', $3, $4, $5, 'hash', 'completed', $3, $3, $3, 'neo', 'commerce', $1)`,
        [id, eventId, fixtureTime, order,
          `{"providerMessageId":"${eventId}","fromPhoneNumber":"+2348000000110","text":"${text}","channelRoute":{"tenantId":"neo","domain":"commerce","routeId":"commerce-route"}}`]);
    }
    await assert.rejects(() => db.queryOne("SELECT payload_json::jsonb FROM inbox_events WHERE id = 'surrogate-origin'"), /invalid input syntax for type json/);
    const usersBefore = (await db.query("SELECT id FROM users")).length;

    await runMigrations(db);

    assert.equal((await db.query("SELECT id FROM schema_migrations WHERE id IN ($1, $2)", [canonicalParticipantMigration, participantErasureMigration])).length, 2);
    assert.equal((await db.queryOne<{ identity_state: string }>("SELECT identity_state FROM users WHERE id = 'late-deleted'"))?.identity_state, "erased");

    const linked = await db.query<{ id: string; user_id: string; roles_json: string; phone_number: string }>(
      "SELECT p.id, p.user_id, u.roles_json, u.phone_number FROM homes_participants p JOIN users u ON u.id = p.user_id ORDER BY p.id",
    );
    assert.deepEqual(linked.map((row) => row.id), ["homes-only", "homes-overlap"]);
    assert.deepEqual([linked[0].roles_json, linked[0].phone_number], ["[]", "+2348000000103"]);
    assert.deepEqual([linked[1].user_id, linked[1].roles_json], ["existing-overlap", '["ops_admin"]']);
    assert.equal((await db.query("SELECT id FROM users")).length, usersBefore + 1);
    const resolved = await resolveHomesMobileSession(db, { tenantId: "neo-homes", token: homesOnlyToken });
    assert.equal(resolved?.userId, linked[0].user_id);
    assert.equal(resolved?.isStaff, false);

    await db.execute("SELECT backfill_canonical_participants()");
    assert.deepEqual(
      await db.query("SELECT p.id, p.user_id, u.roles_json, u.phone_number FROM homes_participants p JOIN users u ON u.id = p.user_id ORDER BY p.id"),
      linked,
    );

    assert.deepEqual(await db.query(
      "SELECT id, status, coordinated_by_request_id FROM privacy_requests WHERE user_id = 'commerce-only' ORDER BY id",
    ), [
      { id: "old-request-a", status: "pending", coordinated_by_request_id: null },
      { id: "old-request-b", status: "fulfilment_blocked", coordinated_by_request_id: "old-request-a" },
    ]);
    const coordination = await db.query<{ actor_id: string; entity_id: string; after_snapshot: string }>(
      "SELECT actor_id, entity_id, after_snapshot FROM audit_logs WHERE action = 'privacy_request.coordinated'",
    );
    assert.deepEqual(coordination.map((row) => [row.actor_id, row.entity_id, JSON.parse(row.after_snapshot).coordinatedByRequestId]), [
      ["migration:173", "old-request-b", "old-request-a"],
    ]);
    assert.ok(await db.queryOne(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_privacy_requests_one_open_per_owner'",
    ));
    assert.ok(await db.queryOne(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_privacy_requests_one_open_deletion_per_phone'",
    ));
    await assert.rejects(() => db.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
       VALUES ('third-open', 'commerce-only', '+2348000000198', 'deletion', 'pending', 'SYNTHETIC-C', $1)`,
      [fixtureTime],
    ), /idx_privacy_requests_one_open_per_owner/);
    await assert.rejects(() => db.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at, coordinated_by_request_id)
       VALUES ('nested', 'commerce-only', '+2348000000197', 'deletion', 'pending', 'SYNTHETIC-D', $1, 'old-request-b')`,
      [fixtureTime],
    ), /only be coordinated by an uncoordinated request/);

    assert.deepEqual(await db.query(
      "SELECT id, tenant_id, domain, route_id, verified_origin_id, scope_review_required FROM privacy_requests WHERE user_id = 'scoped-owner' ORDER BY id",
    ), [
      { id: "ambiguous-request", tenant_id: null, domain: null, route_id: null, verified_origin_id: null, scope_review_required: true },
      { id: "foreign-origin-request", tenant_id: null, domain: null, route_id: null, verified_origin_id: null, scope_review_required: true },
      { id: "mixed-origin-request", tenant_id: null, domain: null, route_id: null, verified_origin_id: null, scope_review_required: true },
      { id: "nul-origin-request", tenant_id: null, domain: null, route_id: null, verified_origin_id: null, scope_review_required: true },
      { id: "scoped-request", tenant_id: "neo", domain: "commerce", route_id: "commerce-route", verified_origin_id: "scoped-origin", scope_review_required: false },
      { id: "surrogate-origin-request", tenant_id: null, domain: null, route_id: null, verified_origin_id: null, scope_review_required: true },
    ]);
    assert.equal((await db.queryOne<{ scope_review_required: boolean }>("SELECT scope_review_required FROM privacy_requests WHERE id = 'old-request-a'"))?.scope_review_required, true);

    await assert.rejects(() => db.execute(
      `INSERT INTO homes_staff_authorizations (id, tenant_id, route_id, participant_id, user_id, homes_session_id, verifier_hash, expires_at)
       VALUES ('cross-tenant', 'neo', 'homes-route', 'homes-only', $1, 'homes-only-session', $2, '2027-01-01T00:00:00.000Z')`,
      [linked[0].user_id, "f".repeat(64)],
    ), /homes_staff_authorizations_participant_tenant/);

    const snapshot = await db.query("SELECT id, user_id FROM homes_participants ORDER BY id");
    await runMigrations(db);
    assert.deepEqual(await db.query("SELECT id, user_id FROM homes_participants ORDER BY id"), snapshot);
    assert.equal((await db.query("SELECT id FROM audit_logs WHERE action = 'privacy_request.coordinated'")).length, 1);
    assert.equal((await db.query("SELECT id FROM homes_participants")).length, 10);
  } finally {
    await db.close();
  }
});
