import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import {
  canonicalEntryFromVerifiedRoute,
  canonicalOwnerFromChatSession,
  canonicalOwnerFromHomesSession,
  canonicalParticipantPhoneKeyOf,
  resolveCanonicalParticipant,
  withCanonicalParticipantLock,
  type CanonicalParticipant,
  type CanonicalParticipantContext,
} from "../src/shared/identity";
import { insertFixtureHomesParticipant, insertFixtureUser } from "./canonical-participant-fixture";
import { CANONICAL_PARTICIPANT_PHONE_CASES } from "./canonical-participant-phone-cases";

type Route = { routeId: string; tenantId: string; domain: string };
const entry = (route: Route, phoneNumber: string): CanonicalParticipantContext => {
  const context = canonicalEntryFromVerifiedRoute(route, phoneNumber);
  assert.ok(context, "a verified route binding builds a context");
  return context;
};

test("verified concurrent first contact converges and stored owner resolution does not provision", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const primary = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  const homes = { tenantId: "neo-homes", routeId: "homes-route", domain: "homes" } as const;
  const commerce = { tenantId: "neo", routeId: "commerce-route", domain: "commerce" } as const;
  const phone = "+2348000000201";

  try {
    await runMigrations(primary);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await Promise.all([primary.query("SELECT 1"), peer.query("SELECT 1")]);
    const [mobile, whatsapp] = await Promise.all([
      resolveCanonicalParticipant(primary, entry(homes, "0800 000 0201")),
      resolveCanonicalParticipant(peer, entry(homes, phone)),
    ]);
    assert.ok(mobile?.participantId);
    assert.deepEqual(whatsapp, mobile);
    assert.equal((await resolveCanonicalParticipant(peer, entry(commerce, phone)))?.userId, mobile.userId);

    // Stored-owner resolution loads the session row by ID; nothing the caller supplies can name an owner.
    const created = await createHomesMobileSession(primary, { tenantId: "neo-homes", routeId: "homes-route", participantId: mobile.participantId, canonicalPhone: phone, platform: "native" });
    const sessionId = created.session.sessionId;
    const bound = await canonicalOwnerFromHomesSession(primary, { tenantId: "neo-homes", sessionId });
    assert.ok(bound);
    assert.deepEqual(await resolveCanonicalParticipant(primary, bound), mobile);
    assert.equal(await canonicalOwnerFromHomesSession(primary, { tenantId: "outside", sessionId }), undefined);
    assert.equal(await canonicalOwnerFromHomesSession(primary, { tenantId: "neo-homes", sessionId: "forged-session" }), undefined);
    // Hand-built, copied or spread contexts are not issued by a constructor and resolve nothing.
    const forged = { ...bound, claim: { kind: "verified_entry" } } as unknown as CanonicalParticipantContext;
    assert.equal(await resolveCanonicalParticipant(primary, forged), undefined);
    assert.equal(await resolveCanonicalParticipant(primary, { ...entry(homes, "+2348000000209") }), undefined);
    assert.equal(await resolveCanonicalParticipant(primary, JSON.parse(JSON.stringify(bound)) as CanonicalParticipantContext), undefined);
    // A changed stored route, or a stored owner for another domain, refuses.
    await primary.execute("UPDATE homes_mobile_sessions SET route_id = 'different-homes-route' WHERE id = $1", [sessionId]);
    assert.equal(await resolveCanonicalParticipant(primary, bound), undefined);
    await primary.execute("UPDATE homes_mobile_sessions SET route_id = 'homes-route' WHERE id = $1", [sessionId]);
    assert.equal(await canonicalOwnerFromChatSession(primary, { chatSessionId: sessionId, route: homes }), undefined);
    assert.equal((await primary.query("SELECT id FROM users")).length, 1);
    assert.equal((await primary.query("SELECT id FROM homes_participants")).length, 1);
    // A Commerce chat resumes only through its stored user.
    await primary.execute(`INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, state, started_at, last_message_at, conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status)
      VALUES ('chat-1', 'whatsapp', $1, $2, 'buyer', 'new', $3, $3, 'chat-1', 'chat-1', 0, 1, 'active')`, [mobile.userId, phone, new Date().toISOString()]);
    const chatOwner = await canonicalOwnerFromChatSession(primary, { chatSessionId: "chat-1", route: commerce });
    assert.equal((await resolveCanonicalParticipant(primary, chatOwner!))?.userId, mobile.userId);

    await primary.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [mobile.userId]);
    assert.equal(await resolveCanonicalParticipant(peer, bound), undefined);
    assert.equal(await resolveCanonicalParticipant(peer, chatOwner!), undefined);
    assert.equal(await resolveCanonicalParticipant(peer, entry(commerce, phone)), undefined);

    await insertFixtureUser(primary, "legacy-alias", "08000000203");
    await insertFixtureHomesParticipant(primary, "legacy-participant", "+2348000000203");
    assert.equal(await resolveCanonicalParticipant(peer, entry(homes, "+2348000000203")), undefined);
    assert.equal((await primary.queryOne("SELECT user_id FROM homes_participants WHERE id = 'legacy-participant'"))?.user_id, null);
    assert.equal(await resolveCanonicalParticipant(peer, entry(homes, "+2348000000204 ext 1")), undefined);
    assert.equal(canonicalEntryFromVerifiedRoute({ ...homes, domain: "neo" }, phone), undefined);
    assert.equal(canonicalEntryFromVerifiedRoute(undefined, phone), undefined);
    const nextTenant = { ...homes, tenantId: "first-party-next", routeId: "homes-route-next" };
    assert.equal(await resolveCanonicalParticipant(peer, entry(nextTenant, "+2348000000204")), undefined);
    await primary.execute("INSERT INTO canonical_participant_tenants (tenant_id) VALUES ($1)", [nextTenant.tenantId]);
    assert.ok((await resolveCanonicalParticipant(peer, entry(nextTenant, "+2348000000204")))?.participantId);
  } finally {
    await peer?.close();
    await primary.close();
  }
});

test("SQL and TypeScript agree on the shared phone fixture table", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  try {
    await runMigrations(db);
    for (const fixture of CANONICAL_PARTICIPANT_PHONE_CASES) {
      const sql = (await db.queryOne<{ key: string | null }>("SELECT canonical_participant_phone_key($1) AS key", [fixture.input]))?.key ?? undefined;
      assert.equal(sql, fixture.canonical, `SQL key for ${JSON.stringify(fixture.input)}`);
      assert.equal(canonicalParticipantPhoneKeyOf(fixture.input), fixture.canonical, `TypeScript key for ${JSON.stringify(fixture.input)}`);
      const homesEligible = (await db.queryOne<{ eligible: boolean }>(
        "SELECT COALESCE(canonical_participant_phone_key($1) ~ '^\\+234[789][0-9]{9}$', FALSE) AS eligible", [fixture.input],
      ))?.eligible;
      assert.equal(homesEligible, fixture.homesEligible, `Homes eligibility for ${JSON.stringify(fixture.input)}`);
    }
  } finally {
    await db.close();
  }
});

test("warmed concurrent first contacts take one canonical lock for every spelling of a number", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const primary = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  let observer: ReturnType<typeof openDatabase> | undefined;
  const homes = { tenantId: "neo-homes", routeId: "homes-route", domain: "homes" } as const;
  const commerce = { tenantId: "neo", routeId: "commerce-route", domain: "commerce" } as const;
  const verified = { kind: "verified_entry" } as const;
  const counts = async (phone: string) => ({
    users: (await primary.query("SELECT id FROM users WHERE phone_number = $1", [phone])).length,
    participants: (await primary.query("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone])).length,
  });

  try {
    await runMigrations(primary);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    // Warm every worker connection so the race is decided by the lock, not by connection start-up.
    await Promise.all([primary.query("SELECT 1"), peer.query("SELECT 1"), observer.query("SELECT 1")]);

    for (let index = 0; index < 12; index += 1) {
      const digits = String(3000 + index);
      const phone = `+234800000${digits}`;
      const local = `0800 000 ${digits}`;
      const [first, second]: Array<CanonicalParticipant | undefined> = await Promise.all(index % 2 === 0
        ? [resolveCanonicalParticipant(primary, entry(homes, local)),
          resolveCanonicalParticipant(peer, entry(homes, phone))]
        : [resolveCanonicalParticipant(peer, entry(homes, phone)),
          resolveCanonicalParticipant(primary, entry(homes, local))]);
      assert.ok(first?.userId && first.participantId, `${phone}: first homes contact resolved nothing`);
      assert.deepEqual(second, first, `${phone}: concurrent homes contacts diverged`);
      assert.deepEqual(await counts(phone), { users: 1, participants: 1 }, phone);
    }

    for (let index = 0; index < 8; index += 1) {
      const digits = String(3100 + index);
      const phone = `+234800000${digits}`;
      const [buyer, renter]: Array<CanonicalParticipant | undefined> = await Promise.all([
        resolveCanonicalParticipant(primary, entry(commerce, `234 800 000 ${digits}`)),
        resolveCanonicalParticipant(peer, entry(homes, phone)),
      ]);
      assert.ok(buyer?.userId && renter?.participantId, `${phone}: a concurrent cross-domain contact resolved nothing`);
      assert.equal(renter.userId, buyer.userId, `${phone}: Commerce and Homes resolved different users`);
      assert.deepEqual(await counts(phone), { users: 1, participants: 1 }, phone);
    }

    // The helper derives its key from the canonical phone, so a second spelling must wait.
    const lockKey = "canonical-participant:+2348000004000";
    let peerEntered = false;
    let peerAttempt: Promise<void> | undefined;
    let waiting = 0;
    await withCanonicalParticipantLock(primary, "0800 000 4000", async (_transaction, canonicalPhone) => {
      assert.equal(canonicalPhone, "+2348000004000");
      peerAttempt = withCanonicalParticipantLock(peer!, "+234 (800) 000-4000", async (_peerTransaction, peerPhone) => {
        assert.equal(peerPhone, canonicalPhone);
        peerEntered = true;
      });
      for (let attempt = 0; attempt < 250 && !peerEntered && waiting === 0; attempt += 1) {
        waiting = Number((await observer!.queryOne<{ waiting: number }>(
          `SELECT count(*) AS waiting FROM pg_locks
           WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND objid = ((hashtext($1)::bigint & 4294967295)::text)::oid`,
          [lockKey],
        ))?.waiting ?? 0);
        if (waiting === 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      assert.equal(peerEntered, false, "a different spelling of the same number entered the canonical lock");
      assert.equal(waiting, 1, "the second spelling never queued on the canonical lock");
    });
    await peerAttempt;
    assert.equal(peerEntered, true);
    await assert.rejects(
      () => withCanonicalParticipantLock(primary, "+2348000004000 ext 1", async () => undefined),
      /canonical key/,
    );
  } finally {
    await observer?.close();
    await peer?.close();
    await primary.close();
  }
});
