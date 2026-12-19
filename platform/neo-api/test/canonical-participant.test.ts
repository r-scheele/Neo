import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { resolveCanonicalParticipant, withCanonicalParticipantLock, type CanonicalParticipant } from "../src/shared/identity";
import { insertFixtureHomesParticipant, insertFixtureUser } from "./canonical-participant-fixture";

test("verified concurrent first contact converges and stored owner resolution does not provision", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const primary = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  const homes = { tenantId: "neo-homes", routeId: "homes-route", domain: "homes" } as const;
  const commerce = { tenantId: "neo", routeId: "commerce-route", domain: "commerce" } as const;
  const verified = { kind: "verified_entry" } as const;
  const phone = "+2348000000201";

  try {
    await runMigrations(primary);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await Promise.all([primary.query("SELECT 1"), peer.query("SELECT 1")]);
    const [mobile, whatsapp] = await Promise.all([
      resolveCanonicalParticipant(primary, { ...homes, phoneNumber: "0800 000 0201", claim: verified }),
      resolveCanonicalParticipant(peer, { ...homes, phoneNumber: phone, claim: verified }),
    ]);
    assert.ok(mobile?.participantId);
    assert.deepEqual(whatsapp, mobile);
    assert.equal((await resolveCanonicalParticipant(peer, { ...commerce, phoneNumber: phone, claim: verified }))?.userId, mobile.userId);
    const bound = { kind: "stored_owner", ...homes, userId: mobile.userId, participantId: mobile.participantId } as const;
    assert.deepEqual(await resolveCanonicalParticipant(primary, { ...homes, phoneNumber: phone, claim: bound }), mobile);
    assert.equal(await resolveCanonicalParticipant(primary, { ...homes, tenantId: "outside", phoneNumber: phone, claim: bound }), undefined);
    assert.equal(await resolveCanonicalParticipant(primary, { ...homes, routeId: "different-homes-route", phoneNumber: phone, claim: bound }), undefined);
    assert.equal(await resolveCanonicalParticipant(primary, { ...homes, phoneNumber: phone, claim: { ...bound, userId: "other-user" } }), undefined);
    assert.equal(await resolveCanonicalParticipant(peer, { ...homes, phoneNumber: "+2348000000202", claim: bound }), undefined);
    assert.equal((await primary.query("SELECT id FROM users")).length, 1);
    assert.equal((await primary.query("SELECT id FROM homes_participants")).length, 1);

    await primary.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [mobile.userId]);
    assert.equal(await resolveCanonicalParticipant(peer, { ...homes, phoneNumber: phone, claim: bound }), undefined);
    assert.equal(await resolveCanonicalParticipant(peer, { ...commerce, phoneNumber: phone, claim: verified }), undefined);

    await insertFixtureUser(primary, "legacy-alias", "08000000203");
    await insertFixtureHomesParticipant(primary, "legacy-participant", "+2348000000203");
    assert.equal(await resolveCanonicalParticipant(peer, { ...homes, phoneNumber: "+2348000000203", claim: verified }), undefined);
    assert.equal((await primary.queryOne("SELECT user_id FROM homes_participants WHERE id = 'legacy-participant'"))?.user_id, null);
    assert.equal(await resolveCanonicalParticipant(peer, { ...homes, phoneNumber: "+2348000000204 ext 1", claim: verified }), undefined);
    const nextTenant = { ...homes, tenantId: "first-party-next", routeId: "homes-route-next" };
    assert.equal(await resolveCanonicalParticipant(peer, { ...nextTenant, phoneNumber: "+2348000000204", claim: verified }), undefined);
    await primary.execute("INSERT INTO canonical_participant_tenants (tenant_id) VALUES ($1)", [nextTenant.tenantId]);
    assert.ok((await resolveCanonicalParticipant(peer, { ...nextTenant, phoneNumber: "+2348000000204", claim: verified }))?.participantId);
  } finally {
    await peer?.close();
    await primary.close();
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
        ? [resolveCanonicalParticipant(primary, { ...homes, phoneNumber: local, claim: verified }),
          resolveCanonicalParticipant(peer, { ...homes, phoneNumber: phone, claim: verified })]
        : [resolveCanonicalParticipant(peer, { ...homes, phoneNumber: phone, claim: verified }),
          resolveCanonicalParticipant(primary, { ...homes, phoneNumber: local, claim: verified })]);
      assert.ok(first?.userId && first.participantId, `${phone}: first homes contact resolved nothing`);
      assert.deepEqual(second, first, `${phone}: concurrent homes contacts diverged`);
      assert.deepEqual(await counts(phone), { users: 1, participants: 1 }, phone);
    }

    for (let index = 0; index < 8; index += 1) {
      const digits = String(3100 + index);
      const phone = `+234800000${digits}`;
      const [buyer, renter]: Array<CanonicalParticipant | undefined> = await Promise.all([
        resolveCanonicalParticipant(primary, { ...commerce, phoneNumber: `234 800 000 ${digits}`, claim: verified }),
        resolveCanonicalParticipant(peer, { ...homes, phoneNumber: phone, claim: verified }),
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
