import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { hashChallengeCode, verifyHomesMobileChallengeAndCreateSession } from "../src/homes/homes-mobile-auth";
import { createHomesMobileRouter } from "../src/homes/homes-mobile-router";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { registerHomesDeviceToken } from "../src/homes/mobile-privacy-notifications/devices";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "../src/homes/mobile-privacy-notifications/routes";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { enqueueOutboxCommand, receiveInboxEvent, replayInboxEvent, replayOutboxCommand } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { grantHomesStaffProof, homesErasureAuthority } from "./homes-erasure-fixture";

const TENANT = "neo-homes";
const ROUTE = "homes-primary";
const OTHER_TENANT = "other-homes-tenant";

async function startRuntime() {
  const db = openTestDatabase();
  await runMigrations(db);
  const env = readEnv({ APP_ENV: "test", PROVIDER_MODE: "mock", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL });
  const whatsappProvider = { name: "mock", sendMessage: async () => { throw new Error("External sends are disabled in erasure tests."); } } as unknown as WhatsAppProvider;
  const router = createHomesMobileRouter({ db, env, whatsappProvider, featureHandlers: [HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER] });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await router.handle({ req, res, url, method: req.method || "GET", pathname: url.pathname, db, env });
      if (!handled) { res.writeHead(404); res.end(); }
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("HTTP server did not bind.");
  const base = `http://127.0.0.1:${address.port}`;
  const request = async (path: string, token?: string, body?: unknown) => {
    const response = await fetch(`${base}/api/homes/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}), "x-roam-platform": "native" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const signIn = async (phone: string) => {
    const challenge = await request("auth/challenge", undefined, { phone });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
    const verified = await request("auth/verify", undefined, { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    return { token: verified.body.token as string, session: verified.body.session as { participantId: string; userId?: string | null; sessionId: string; routeId: string; tenantId: string } };
  };
  const eraseOverHttp = async (token: string, suffix: string) => {
    const opened = await request("privacy/requests", token, { requestType: "homes_information_deletion", sourceEventId: `erase-${suffix}` });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const confirmed = await request(`privacy/requests/${opened.body.request.id}/confirm`, token, { confirmationEventId: `erase-${suffix}-confirm` });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    return confirmed.body.request as { id: string; status: string };
  };
  const close = async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await db.close(); };
  return { db, request, signIn, eraseOverHttp, close };
}

/** Homes WhatsApp history for a number: participant, listing and search drafts with their immutable events. */
async function seedWhatsAppHistory(db: AppDatabase, phone: string, tenantId = TENANT, suffix = "a") {
  const conversationIdentity = `${ROUTE}:${phone}`;
  const listing = await createOrResumeHomesListingDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity, sourceRouteId: ROUTE, sourceEventId: `listing-${suffix}`, traceId: `trace-listing-${suffix}` });
  await createOrResumeHomesSearchDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity, sourceRouteId: ROUTE, sourceEventId: `search-${suffix}`, traceId: `trace-search-${suffix}` });
  return listing;
}

/** Signed Homes inbox events and a queued reply bound to the number's conversation. */
async function seedQueue(db: AppDatabase, phone: string, suffix: string) {
  const conversationKey = `${ROUTE}:${phone}`;
  const inbound = (id: string) => ({
    tenantId: TENANT, domain: "homes", provider: "mock", eventType: "whatsapp_message" as const, providerEventId: id, conversationKey,
    payload: { providerMessageId: id, fromPhoneNumber: phone, text: `call me on ${phone}`, channelRoute: { tenantId: TENANT, domain: "homes", routeId: ROUTE } },
  });
  const pending = await receiveInboxEvent(db, inbound(`wamid.pending-${suffix}`));
  const dead = await receiveInboxEvent(db, inbound(`wamid.dead-${suffix}`));
  await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [dead.event.id]);
  const reply = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
    payload: { to: phone, body: `We will call ${phone}` }, idempotencyKey: `reply-${suffix}`, orderingSequence: 1, provider: "mock",
  });
  const deadReply = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
    payload: { to: phone, body: "Second" }, idempotencyKey: `reply-dead-${suffix}`, orderingSequence: 2, provider: "mock",
  });
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE id = $1", [deadReply.command.id]);
  return { pending: pending.event.id, dead: dead.event.id, reply: reply.command.id, deadReply: deadReply.command.id };
}

/** Every table row whose text still contains the national digits, outside the named control tenant. */
async function rowsContaining(db: AppDatabase, digits: string, exclude: string): Promise<Record<string, number>> {
  const tables = await db.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p') ORDER BY relname",
  );
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const row = await db.queryOne<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM "${name}" x WHERE x::text LIKE $1 AND x::text NOT LIKE $2`,
      [`%${digits}%`, `%${exclude}%`],
    );
    if (Number(row?.count ?? 0) > 0) found[name] = Number(row?.count);
  }
  return found;
}

async function insertPendingChallenge(db: AppDatabase, phone: string, code = "123456"): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    "INSERT INTO homes_mobile_auth_challenges (id, tenant_id, route_id, canonical_phone, mode, code_hash, attempts, expires_at, consumed_at, created_at) VALUES ($1,$2,$3,$4,'whatsapp_code',$5,0,$6,NULL,$7)",
    [id, TENANT, ROUTE, phone, hashChallengeCode(TENANT, id, code), new Date(Date.now() + 10 * 60 * 1000).toISOString(), now],
  );
  return id;
}

function memoryStorage(): UploadStorage {
  const objects = new Map<string, Buffer>();
  return {
    async get(key) { const value = objects.get(key); if (!value) throw new Error(`Missing object ${key}`); return value; },
    async put(key, file) { objects.set(key, file.data); },
    async remove(key) { objects.delete(key); },
  };
}

test("mobile erasure removes every credential and queued effect, redacts immutable history and the old token gets 401", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073001";
    const digits = "8000073001";
    const before = await seedWhatsAppHistory(db, phone);
    // The same number in another tenant is a separate control participant.
    await seedWhatsAppHistory(db, phone, OTHER_TENANT, "control");
    const control = await db.query(`SELECT * FROM homes_participants WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]);
    const controlEvents = await db.query(`SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]);
    const controlUser = await createUser(db, { phoneNumber: "+2348000073099", name: "Commerce control", roles: ["buyer"] });
    await db.execute(
      `INSERT INTO homes_approved_testers (id, tenant_id, phone_number, note, status, version, added_by_user_id, created_at, updated_at)
       VALUES ('tester-a', $1, $2, $3, 'active', 1, $4, $5, $5)`,
      [TENANT, phone, `Invited ${phone} from the beta list`, controlUser.id, new Date().toISOString()],
    );

    const { token, session } = await runtime.signIn(phone);
    assert.equal(session.participantId, before.participant.id, "sign-in resumes the WhatsApp participant");
    assert.ok(session.userId);
    assert.equal(
      (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute({ routeId: "commerce-primary", tenantId: "neo", domain: "commerce" }, phone)!))?.userId,
      session.userId, "Commerce resolves the same canonical user as Homes",
    );
    for (const table of ["carts", "orders", "merchants"]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count), 0, table);
    }
    assert.equal((await runtime.request("me", token)).status, 200);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: session.participantId, sessionId: session.sessionId, platform: "ios", pushToken: "ExponentPushToken[erasure-0001]" });
    const queue = await seedQueue(db, phone, "a");
    const outstanding = await insertPendingChallenge(db, phone);
    const sessionEvents = await db.query("SELECT id FROM homes_mobile_session_events WHERE participant_id = $1", [session.participantId]);
    assert.ok(sessionEvents.length > 0);

    const exposed = await rowsContaining(db, digits, OTHER_TENANT);
    for (const table of ["homes_participants", "homes_listings", "homes_search_subscriptions", "homes_listing_events", "homes_search_events", "homes_mobile_sessions", "homes_mobile_auth_challenges", "inbox_events", "outbox_commands", "homes_approved_testers", "users"]) {
      assert.ok(exposed[table], `${table} should hold the number before erasure`);
    }
    const completed = await runtime.eraseOverHttp(token, "a");
    assert.match(completed.status, /^completed/);

    assert.equal((await runtime.request("me", token)).status, 401, "the old token no longer authenticates");
    await assert.rejects(
      () => verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId: outstanding, code: "123456", platform: "native" }),
      /not available/, "an outstanding code cannot restart a session",
    );
    const participant = await db.queryOne<{ canonical_phone: string; user_id: string | null; erased_at: string | null }>(
      "SELECT canonical_phone, user_id, erased_at FROM homes_participants WHERE id = $1", [session.participantId],
    );
    assert.deepEqual([participant?.canonical_phone, participant?.user_id], [`deleted:participant:${session.participantId}`, null]);
    assert.ok(participant?.erased_at);
    for (const [table, column] of [["homes_mobile_sessions", "participant_id"], ["homes_mobile_device_tokens", "participant_id"], ["homes_mobile_session_events", "participant_id"], ["homes_staff_authorizations", "participant_id"]]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = $1`, [session.participantId]))?.count), 0, table);
    }
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_auth_challenges WHERE tenant_id = $1", [TENANT]))?.count), 0);

    const inbox = await db.query<{ id: string; status: string; payload_json: string; privacy_erased_at: string | null; conversation_key: string }>(
      "SELECT id, status, payload_json, privacy_erased_at, conversation_key FROM inbox_events WHERE id = ANY($1::text[]) ORDER BY id", [[queue.pending, queue.dead]],
    );
    assert.ok(inbox.every((row) => row.privacy_erased_at && row.payload_json === "{}" && row.status === "dead_letter" && row.conversation_key === `erased:${row.id}`));
    const outbox = await db.query<{ id: string; status: string; canonical_payload_json: string; privacy_erased_at: string | null }>(
      "SELECT id, status, canonical_payload_json, privacy_erased_at FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY id", [[queue.reply, queue.deadReply]],
    );
    assert.deepEqual(outbox.map((row) => [row.id === queue.reply ? "cancelled" : "dead_letter", row.canonical_payload_json, Boolean(row.privacy_erased_at)]).sort(),
      outbox.map((row) => [row.status, "{}", true]).sort());
    await assert.rejects(() => replayInboxEvent(db, queue.dead, { actorType: "admin", actorId: "ops" }), /no longer available/);
    await assert.rejects(() => replayOutboxCommand(db, queue.deadReply, { actorType: "admin", actorId: "ops" }), /no longer available/);

    // Nothing that belongs to the erased participant still carries the number. The canonical
    // Neo account is preserved by Homes-only erasure; the other tenant is the control.
    assert.deepEqual(await rowsContaining(db, digits, OTHER_TENANT), { users: 1 });
    assert.deepEqual(await db.queryOne("SELECT phone_number, note, status, added_by_user_id FROM homes_approved_testers WHERE id = 'tester-a'"),
      { phone_number: "deleted:tester:tester-a", note: "Invited [erased] from the beta list", status: "revoked", added_by_user_id: controlUser.id });
    assert.deepEqual(await db.query(`SELECT * FROM homes_participants WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]), control);
    assert.deepEqual(await db.query(`SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]), controlEvents);
    assert.equal((await db.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE phone_number = '+2348000073099'"))?.phone_number, "+2348000073099");
    const audit = await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action = 'homes.privacy_deleted' AND entity_id = $1", [session.participantId]);
    assert.doesNotMatch(audit!.after_snapshot, new RegExp(digits));
    assert.equal(JSON.parse(audit!.after_snapshot).canonicalParticipantId, session.userId);

    // The immutable history stays immutable outside the restricted erasure routine.
    const event = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_events WHERE tenant_id = $1 AND listing_id = $2 LIMIT 1", [TENANT, before.listing.id]);
    await assert.rejects(() => db.execute("UPDATE homes_listing_events SET actor_id = 'tampered' WHERE id = $1", [event!.id]));
    await assert.rejects(() => db.execute("DELETE FROM homes_listing_events WHERE id = $1", [event!.id]));
    await assert.rejects(() => db.execute("UPDATE homes_search_events SET actor_id = 'tampered' WHERE participant_id = $1", [session.participantId]));

    // Repeating the erasure is a no-op.
    const authority = await homesErasureAuthority(db, TENANT, session.participantId);
    assert.deepEqual(await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: session.participantId, actorId: "privacy-fulfilment", sourceEventId: "again", traceId: "again", authority }),
      { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, alreadyErased: true });
  } finally { await runtime.close(); }
});

test("a forged erasure scope cannot rewrite a live participant's immutable history", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073011";
    const seeded = await seedWhatsAppHistory(db, phone);
    const authority = await homesErasureAuthority(db, TENANT, seeded.participant.id);
    const events = await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]);
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [`${TENANT}|${seeded.participant.id}|8000073011|homes:${authority.requestId}`]);
      await transaction.execute("UPDATE homes_listing_events SET actor_id = $1 WHERE listing_id = $2", [`deleted:participant:${seeded.participant.id}`, seeded.listing.id]);
    }));
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute("SELECT homes_privacy_redact_participant_history($1, $2, $3, $4)", [TENANT, seeded.participant.id, phone, `homes:${authority.requestId}`]);
    }));
    assert.deepEqual(await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]), events);
  } finally { await runtime.close(); }
});

test("a failed erasure rolls back every revocation and keeps the session usable", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073021";
    await seedWhatsAppHistory(db, phone);
    const { token, session } = await runtime.signIn(phone);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: session.participantId, sessionId: session.sessionId, platform: "ios", pushToken: "ExponentPushToken[erasure-0021]" });
    const queue = await seedQueue(db, phone, "rollback");
    const snapshot = async () => ({
      participant: await db.query("SELECT * FROM homes_participants WHERE id = $1", [session.participantId]),
      sessions: await db.query("SELECT * FROM homes_mobile_sessions WHERE participant_id = $1", [session.participantId]),
      devices: await db.query("SELECT * FROM homes_mobile_device_tokens WHERE participant_id = $1", [session.participantId]),
      inbox: await db.query("SELECT id, status, payload_json, privacy_erased_at FROM inbox_events WHERE id = $1", [queue.pending]),
      outbox: await db.query("SELECT id, status, canonical_payload_json, privacy_erased_at FROM outbox_commands WHERE id = $1", [queue.reply]),
      listings: await db.query("SELECT * FROM homes_listings WHERE owner_participant_id = $1", [session.participantId]),
      events: await db.query("SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id", [TENANT]),
    });
    const before = await snapshot();
    // No stored request backs this authority, so the redaction trigger refuses and the whole erasure rolls back.
    await assert.rejects(() => deleteHomesParticipantData(db, {
      tenantId: TENANT, participantId: session.participantId, actorId: "privacy-fulfilment", sourceEventId: "bogus", traceId: "bogus",
      authority: { kind: "homes_privacy_request", requestId: randomUUID() },
    }), /immutable|cannot be changed|append-only|not allowed/i);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await runtime.request("me", token)).status, 200);
  } finally { await runtime.close(); }
});

test("issuance racing erasure never leaves a usable session", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073031";
    const { token } = await runtime.signIn(phone);
    const challengeId = await insertPendingChallenge(db, phone, "654321");
    const opened = await runtime.request("privacy/requests", token, { requestType: "homes_information_deletion", sourceEventId: "race" });
    const [issued, erased] = await Promise.allSettled([
      verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId, code: "654321", platform: "native" }),
      runtime.request(`privacy/requests/${opened.body.request.id}/confirm`, token, { confirmationEventId: "race-confirm" }),
    ]);
    assert.equal(erased.status, "fulfilled");
    assert.equal((erased as PromiseFulfilledResult<{ status: number }>).value.status, 200);
    if (issued.status === "fulfilled") assert.equal((await runtime.request("me", issued.value.token)).status, 401);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_sessions s JOIN homes_participants p ON p.id = s.participant_id WHERE p.erased_at IS NOT NULL"))?.count), 0);
    assert.equal((await runtime.request("me", token)).status, 401);
  } finally { await runtime.close(); }
});

test("erase, re-enrol the same verified number, and erase again", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073041";
    const legacy = randomUUID();
    await db.execute(
      "INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, $2, $3, 'whatsapp', $4, $4)",
      [legacy, TENANT, `deleted:${"b".repeat(64)}`, "2026-01-01T00:00:00.000Z"],
    );
    const legacyRow = await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]);

    const first = await runtime.signIn(phone);
    await runtime.eraseOverHttp(first.token, "first");
    assert.equal((await runtime.request("me", first.token)).status, 401);

    const second = await runtime.signIn(phone);
    assert.notEqual(second.session.participantId, first.session.participantId);
    assert.equal(second.session.userId, first.session.userId, "the preserved canonical account links the new participant");
    assert.equal((await runtime.request("me", second.token)).status, 200);
    assert.equal((await runtime.request("me", first.token)).status, 401);
    await runtime.eraseOverHttp(second.token, "second");
    assert.equal((await runtime.request("me", second.token)).status, 401);
    assert.equal((await runtime.request("me", first.token)).status, 401);

    const markers = await db.query<{ id: string; canonical_phone: string; user_id: string | null }>(
      "SELECT id, canonical_phone, user_id FROM homes_participants WHERE id = ANY($1::text[]) ORDER BY canonical_phone", [[first.session.participantId, second.session.participantId]],
    );
    assert.deepEqual(markers.map((row) => [row.canonical_phone, row.user_id]).sort(), [
      [`deleted:participant:${first.session.participantId}`, null], [`deleted:participant:${second.session.participantId}`, null],
    ].sort());
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_sessions WHERE participant_id = ANY($1::text[])", [[first.session.participantId, second.session.participantId]]))?.count), 0);

    assert.deepEqual(await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]), legacyRow);
    const authority = await homesErasureAuthority(db, TENANT, legacy);
    assert.equal((await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: legacy, actorId: "privacy-fulfilment", sourceEventId: "legacy", traceId: "legacy", authority })).alreadyErased, true);
    assert.deepEqual(await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]), legacyRow);
  } finally { await runtime.close(); }
});

test("canonical account erasure reaches the linked Homes participant, its proofs and staff access", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073051";
    await createUser(db, { phoneNumber: phone, name: "Canonical staff", roles: ["buyer", "ops_admin"] });
    const { token, session } = await runtime.signIn(phone);
    assert.ok(session.userId);
    const proof = await grantHomesStaffProof(db, session);
    assert.ok(proof.credential);
    await db.execute(
      `INSERT INTO web_checkout_identity_proofs (id, tenant_id, route_id, canonical_phone, intent_type, subject_id, intent_digest, browser_verifier_hash, token_hash, expires_at)
       VALUES ('canonical-proof', 'neo', 'commerce-primary', '2348000073051', 'checkout', 'cart', 'd', 'v', 'canonical-proof', $1)`,
      [new Date(Date.now() + 3600000).toISOString()],
    );
    const admin = await createUser(db, { phoneNumber: "+2348099900051", name: "Privacy admin", roles: ["ops_admin"] });
    const opened = await createPrivacyDeletionRequest(db, { userId: session.userId!, phoneNumber: phone });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed", notes: "Execute canonical erasure.",
      executionEnabled: true, uploadStorage: memoryStorage(),
    });
    assert.equal(completed.status, "completed");
    assert.equal((await db.queryOne<{ identity_state: string }>("SELECT identity_state FROM users WHERE id = $1", [session.userId]))?.identity_state, "erased");
    const participant = await db.queryOne<{ canonical_phone: string; user_id: string | null; erased_at: string | null }>(
      "SELECT canonical_phone, user_id, erased_at FROM homes_participants WHERE id = $1", [session.participantId],
    );
    assert.deepEqual([participant?.canonical_phone, participant?.user_id, Boolean(participant?.erased_at)], [`deleted:participant:${session.participantId}`, null, true]);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_staff_authorizations WHERE user_id = $1", [session.userId]))?.count), 0);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM web_checkout_identity_proofs WHERE id = 'canonical-proof'"))?.count), 0);
    assert.equal((await runtime.request("me", token)).status, 401);
    const audit = await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action = 'homes.privacy_deleted' AND entity_id = $1", [session.participantId]);
    assert.equal(JSON.parse(audit!.after_snapshot).authority, "canonical_privacy_request");
    // Erasure is not a ban: the number can enrol again, but only as a new identity with no restored link.
    const reenrolled = await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute({ routeId: ROUTE, tenantId: TENANT, domain: "homes" }, phone)!);
    assert.ok(reenrolled?.userId && reenrolled.participantId);
    assert.notEqual(reenrolled.userId, session.userId);
    assert.notEqual(reenrolled.participantId, session.participantId);
    assert.equal((await db.queryOne<{ user_id: string | null }>("SELECT user_id FROM homes_participants WHERE id = $1", [session.participantId]))?.user_id, null);
  } finally { await runtime.close(); }
});

test("erasure queues on the canonical participant lock that credential issuance takes", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const primary = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  let observer: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(primary);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await Promise.all([primary.query("SELECT 1"), peer.query("SELECT 1"), observer.query("SELECT 1")]);
    const phone = "+2348000073061";
    const seeded = await seedWhatsAppHistory(primary, phone);
    const authority = await homesErasureAuthority(primary, TENANT, seeded.participant.id);
    let erased = false;
    let attempt: Promise<unknown> | undefined;
    let waiting = 0;
    // Hold the lock as a concurrent sign-in would, using another spelling of the number.
    await withCanonicalParticipantLock(primary, "0800 007 3061", async () => {
      attempt = deleteHomesParticipantData(peer!, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "lock", traceId: "lock", authority })
        .then(() => { erased = true; });
      for (let tries = 0; tries < 250 && !erased && waiting === 0; tries += 1) {
        waiting = Number((await observer!.queryOne<{ waiting: number }>(
          `SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND objid = ((hashtext($1)::bigint & 4294967295)::text)::oid`,
          [`canonical-participant:${phone}`],
        ))?.waiting ?? 0);
        if (waiting === 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      assert.equal(erased, false, "erasure ran while the canonical participant lock was held");
      assert.equal(waiting, 1, "erasure never queued on the canonical participant lock");
    });
    await attempt;
    assert.equal(erased, true);
  } finally {
    await observer?.close();
    await peer?.close();
    await primary.close();
  }
});
