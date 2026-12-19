import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { resolveCanonicalParticipant } from "../src/shared/identity";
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
