import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT, type NeoExternalEvent, type NeoExternalFixture } from "../src/neo-core/external-connections";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { exportNeoCoreWorkspaceSnapshot } from "../src/neo-core/tenant-isolation";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { archiveNeoWorkspace, createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

const credentials = () => ({ token: randomBytes(32).toString("hex"), webhookSecret: randomBytes(32).toString("hex") });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("sandbox connection consent, command outbox, verified reconciliation, key rotation, revocation and tenant isolation", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348016400001", name: "Operations Lead", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348016400002", name: "Finance Lead", roles: ["merchant_owner"] });
    const reviewerPhone = "+2348016400003";
    const reviewer = await createUser(db, { phoneNumber: reviewerPhone, name: "Operations Reviewer" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Operations", environment: "test" });
    const foreign = await createNeoWorkspace(db, { actorUserId: other.id, name: "Finance", environment: "local" });
    const production = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Live Operations", environment: "production" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const outsider = { actorUserId: other.id, workspaceId: foreign.id };
    const stolenActor = { ...actor, actorUserId: other.id };
    const key = randomBytes(32);
    const firstCredentials = credentials();
    const secondCredentials = credentials();
    const thirdCredentials = { ...credentials(), token: secondCredentials.token };
    const otherCredentials = credentials();
    const target = { provider: "fixture-calendar", targetRef: "calendar-operations" };
    const alternate = { provider: "fixture-calendar", targetRef: "calendar-finance" };
    const scopes = ["calendar.sync"];
    const fixture: NeoExternalFixture = {
      ...target, workspaceId: workspace.id, scopes: [...scopes, "calendar.read"],
      credentialDigest: hash(firstCredentials.token), outcome: "awaiting_receipt",
    };
    const foreignFixture: NeoExternalFixture = {
      ...fixture, ...alternate, workspaceId: foreign.id, outcome: "succeeded", credentialDigest: hash(otherCredentials.token),
    };
    const liveFixture = { ...fixture, workspaceId: production.id, targetRef: "calendar-live" };
    const now = () => new Date("2026-12-17T03:00:00Z");
    const service = createNeoExternalConnections(db, { encryptionKey: key, fixtures: [fixture, foreignFixture, liveFixture], now });
    const noFixtures = createNeoExternalConnections(db, { encryptionKey: key, fixtures: [], now });
    const grant = { ...target, credentials: firstCredentials, scopes, consented: true };
    const invitation = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: reviewerPhone, roleKey: "reviewer",
      now: now().toISOString(), expiresAt: "2026-12-18T03:00:00Z",
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invitation.token, now: now().toISOString() });
    const reader = { actorUserId: reviewer.id, workspaceId: workspace.id };

    await assert.rejects(service.connect(reader, grant), { code: "forbidden" });
    await assert.rejects(noFixtures.connect(actor, grant), { code: "blocked" });
    await assert.rejects(service.connect(actor, { ...grant, consented: false }), { code: "invalid_input" });
    await assert.rejects(service.connect(actor, { ...grant, scopes: ["calendar.write"] }), { code: "blocked" });
    await assert.rejects(service.connect(actor, { ...grant, credentials: credentials() }), { code: "blocked" });
    await assert.rejects(service.connect(outsider, grant), { code: "blocked" });
    await assert.rejects(service.connect({ ...actor, workspaceId: production.id }, { ...grant, targetRef: liveFixture.targetRef }), { code: "forbidden" });

    const connection = await service.connect(actor, grant);
    assert.deepEqual(connection, {
      id: connection.id, ...target, status: "active", generation: 1, scopes,
      consentedAt: now().toISOString(), updatedAt: now().toISOString(),
    });
    const otherConnection = await service.connect(outsider, { ...grant, ...alternate, credentials: otherCredentials });
    await assert.rejects(service.connect(actor, grant), { code: "conflict" });
    assert.deepEqual(await service.list(actor), [connection]);
    assert.deepEqual(await service.list(reader), [connection]);
    assert.deepEqual(await service.inspect(reader, connection.id), connection);
    await assert.rejects(service.connect(reader, {
      ...grant, credentials: { ...firstCredentials, webhookSecret: thirdCredentials.webhookSecret }, reauthorizeConnectionId: connection.id,
    }), { code: "forbidden" });
    await assert.rejects(service.revoke(reader, connection.id), { code: "forbidden" });
    assert.deepEqual(await service.list(outsider), [otherConnection]);
    await assert.rejects(service.list(stolenActor), { code: "forbidden" });
    await assert.rejects(service.inspect(stolenActor, connection.id), { code: "forbidden" });
    await assert.rejects(service.inspect(outsider, connection.id), { code: "not_found" });
    await assert.rejects(service.revoke(outsider, connection.id), { code: "not_found" });
    await assert.rejects(service.connect(actor, { ...grant, reauthorizeConnectionId: connection.id }), { code: "invalid_input" });

    const stored = await db.queryOne<{ credential_ciphertext: string }>("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]);
    assert.ok(stored?.credential_ciphertext);
    assert.ok(!stored.credential_ciphertext.includes(firstCredentials.token));
    assert.ok(!stored.credential_ciphertext.includes(firstCredentials.webhookSecret));
    const intent = { connectionId: connection.id, subjectId: randomUUID(), scope: scopes[0]!, idempotencyKey: "sync-request" };
    await assert.rejects(service.enqueue(reader, intent), { code: "forbidden" });
    await assert.rejects(service.enqueue(actor, { ...intent, scope: "calendar.read" }), { code: "blocked" });
    await assert.rejects(service.enqueue(outsider, intent), { code: "not_found" });
    const [first, retry] = await Promise.all([service.enqueue(actor, intent), service.enqueue(actor, intent)]);
    assert.equal(retry.id, first.id);
    assert.equal(Number(first.duplicate) + Number(retry.duplicate), 1);
    await assert.rejects(service.enqueue(actor, { ...intent, subjectId: randomUUID() }), { code: "conflict" });

    const event: NeoExternalEvent = {
      contract: NEO_EXTERNAL_CONTRACT, ...target, eventId: "fixture-event-1", connectionId: connection.id,
      generation: connection.generation, commandId: first.id, status: "succeeded",
    };
    function signed(body: NeoExternalEvent, secret = firstCredentials.webhookSecret, time = now().getTime()) {
      const rawBody = Buffer.from(JSON.stringify(body));
      const timestamp = String(time);
      const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(timestamp + ".").update(rawBody).digest("hex");
      return { connectionId: body.connectionId, rawBody, timestamp, signature };
    }
    const ignored = { outcome: "ignored" };
    const dispatch = { connectionId: connection.id, commandId: first.id };
    assert.deepEqual(await service.receiveWebhook(signed(event)), ignored);
    await assert.rejects(service.dispatch(reader, dispatch), { code: "forbidden" });
    await assert.rejects(service.dispatch(outsider, dispatch), { code: "not_found" });
    await assert.rejects(service.dispatch(actor, { ...dispatch, commandId: randomUUID() }), { code: "not_found" });
    assert.deepEqual(await service.dispatch(actor, dispatch), { id: first.id, status: "awaiting_receipt" });
    assert.deepEqual(await service.dispatch(actor, dispatch), { id: first.id, status: "awaiting_receipt" });
    assert.deepEqual(await service.receiveWebhook(signed(event, otherCredentials.webhookSecret)), ignored);
    assert.deepEqual(await service.receiveWebhook({ ...signed(event), rawBody: Buffer.from(JSON.stringify({ ...event, status: "failed" })) }), ignored);
    assert.deepEqual(await service.receiveWebhook(signed(event, firstCredentials.webhookSecret, now().getTime() - 301_000)), ignored);
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, commandId: randomUUID() })), ignored);
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, targetRef: alternate.targetRef })), ignored);
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, provider: "fixture-email" })), ignored);
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, connectionId: otherConnection.id })), ignored);
    const schema = await db.queryOne<{ name: string }>("SELECT current_schema() AS name");
    assert.ok(schema);
    const otherDb = openDatabase(testPostgresDatabaseUrl(), { schema: schema.name, dropSchemaOnClose: false });
    try {
      const otherWorker = createNeoExternalConnections(otherDb, { encryptionKey: key, fixtures: [fixture], now });
      const results = await Promise.all([service.receiveWebhook(signed(event)), otherWorker.receiveWebhook(signed(event))]);
      assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ["accepted", "duplicate"]);
    } finally {
      await otherDb.close();
    }
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, status: "failed" })), ignored);
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, eventId: "fixture-late-event", status: "failed" })), ignored);
    assert.deepEqual(await service.dispatch(actor, dispatch), { id: first.id, status: "succeeded" });

    const otherWork = await service.enqueue(outsider, { ...intent, connectionId: otherConnection.id });
    assert.deepEqual(await service.dispatch(outsider, { connectionId: otherConnection.id, commandId: otherWork.id }),
      { id: otherWork.id, status: "succeeded" });
    const rotatingIntent = { ...intent, idempotencyKey: "rotation-request" };
    const cancelled = await service.enqueue(actor, rotatingIntent);
    const rotatedFixture = { ...fixture, credentialDigest: hash(secondCredentials.token) };
    const rotated = createNeoExternalConnections(db, { encryptionKey: key, fixtures: [rotatedFixture], now });
    const cancelledDispatch = { connectionId: connection.id, commandId: cancelled.id };
    assert.deepEqual(await rotated.dispatch(actor, cancelledDispatch), { id: cancelled.id, status: "cancelled" });
    assert.equal((await rotated.inspect(actor, connection.id)).status, "reauth_required");
    assert.equal((await db.queryOne("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]))?.credential_ciphertext, null);
    await assert.rejects(rotated.connect(actor, {
      ...grant, credentials: { ...firstCredentials, token: secondCredentials.token }, reauthorizeConnectionId: connection.id,
    }), { code: "invalid_input" });
    const reauthorized = await rotated.connect(actor, { ...grant, credentials: secondCredentials, reauthorizeConnectionId: connection.id });
    assert.equal(reauthorized.generation, 2);
    assert.deepEqual(await rotated.dispatch(actor, cancelledDispatch), { id: cancelled.id, status: "cancelled" });
    const afterRotation = await rotated.enqueue(actor, rotatingIntent);
    assert.notEqual(afterRotation.id, cancelled.id);
    assert.deepEqual(afterRotation, { id: afterRotation.id, status: "queued", duplicate: false });
    assert.deepEqual(await rotated.enqueue(actor, rotatingIntent), { id: afterRotation.id, status: "queued", duplicate: true });
    await assert.rejects(rotated.enqueue(actor, { ...rotatingIntent, subjectId: randomUUID() }), { code: "conflict" });
    const rotatedDispatch = { connectionId: connection.id, commandId: afterRotation.id };
    await rotated.dispatch(actor, rotatedDispatch);
    await assert.rejects(rotated.connect(actor, {
      ...grant, credentials: { ...secondCredentials, webhookSecret: firstCredentials.webhookSecret }, reauthorizeConnectionId: connection.id,
    }), { code: "invalid_input" });
    assert.deepEqual(await rotated.inspect(actor, connection.id), reauthorized);
    assert.deepEqual(await rotated.dispatch(actor, rotatedDispatch), { id: afterRotation.id, status: "awaiting_receipt" });
    assert.deepEqual(await rotated.receiveWebhook(signed({ ...event, commandId: afterRotation.id }, secondCredentials.webhookSecret)), ignored);
    const currentEvent = { ...event, generation: 2, commandId: afterRotation.id };
    assert.deepEqual(await rotated.receiveWebhook(signed(currentEvent)), ignored);
    assert.deepEqual(await rotated.receiveWebhook(signed(currentEvent, secondCredentials.webhookSecret)), { outcome: "accepted" });

    const thirdGrant = { ...grant, credentials: thirdCredentials, reauthorizeConnectionId: connection.id };
    const third = await rotated.connect(actor, thirdGrant);
    assert.equal(third.generation, 3);
    const thirdCommand = await rotated.enqueue(actor, rotatingIntent);
    assert.notEqual(thirdCommand.id, afterRotation.id);
    await rotated.dispatch(actor, { connectionId: connection.id, commandId: thirdCommand.id });
    const thirdEvent = { ...currentEvent, generation: third.generation, commandId: thirdCommand.id };
    for (const { webhookSecret } of [firstCredentials, secondCredentials]) {
      await assert.rejects(rotated.connect(actor, { ...thirdGrant, credentials: { ...thirdCredentials, webhookSecret } }),
        { code: "invalid_input" });
      assert.deepEqual(await rotated.receiveWebhook(signed(thirdEvent, webhookSecret)), ignored);
    }
    assert.deepEqual(await rotated.receiveWebhook(signed(thirdEvent, thirdCredentials.webhookSecret)), { outcome: "accepted" });

    // Copying a valid ciphertext to another binding must fail authenticated decryption.
    const currentCiphertext = (await db.queryOne<{ credential_ciphertext: string }>(
      "SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id],
    ))?.credential_ciphertext;
    assert.ok(currentCiphertext);
    await db.execute("UPDATE neo_external_connections SET credential_ciphertext = $1 WHERE id = $2", [currentCiphertext, otherConnection.id]);
    const tampered = await service.enqueue(outsider, { ...intent, connectionId: otherConnection.id, idempotencyKey: "tampered" });
    assert.deepEqual(await service.dispatch(outsider, { connectionId: otherConnection.id, commandId: tampered.id }),
      { id: tampered.id, status: "cancelled" });
    assert.equal((await service.inspect(outsider, otherConnection.id)).status, "reauth_required");

    const outstanding = await rotated.enqueue(actor, { ...intent, idempotencyKey: "revoked-request" });
    await rotated.dispatch(actor, { connectionId: connection.id, commandId: outstanding.id });
    await rotated.revoke(actor, connection.id);
    await rotated.revoke(actor, connection.id);
    assert.equal((await rotated.inspect(actor, connection.id)).status, "revoked");
    assert.equal((await db.queryOne("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]))?.credential_ciphertext, null);
    await assert.rejects(rotated.enqueue(actor, intent), { code: "blocked" });
    assert.deepEqual(await rotated.dispatch(actor, { connectionId: connection.id, commandId: outstanding.id }), { id: outstanding.id, status: "cancelled" });
    assert.deepEqual(await rotated.receiveWebhook(signed({ ...thirdEvent, commandId: outstanding.id }, thirdCredentials.webhookSecret)), ignored);
    for (const credentials of [firstCredentials, secondCredentials, thirdCredentials]) {
      await assert.rejects(rotated.connect(actor, { ...thirdGrant, credentials: { ...credentials, token: thirdCredentials.token } }),
        { code: "invalid_input" });
    }
    assert.equal((await rotated.inspect(actor, connection.id)).status, "revoked");
    assert.equal((await db.queryOne("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]))?.credential_ciphertext, null);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS receipts FROM neo_external_receipts"))?.receipts, 3);

    const audit = await listNeoWorkspaceAuditEvents(db, actor);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.revoked").length, 1);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.reauthorized").length, 2);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.command_reconciled").length, 3);
    assert.equal((await verifyNeoWorkspaceAuditChain(db, actor)).valid, true);
    const exported = await exportNeoCoreWorkspaceSnapshot(db, actor);
    const projections = JSON.stringify([audit, exported, reauthorized, third, await rotated.inspect(actor, connection.id)]);
    for (const secret of [stored.credential_ciphertext, currentCiphertext, firstCredentials.token, secondCredentials.token]) {
      assert.ok(!projections.includes(secret));
    }
    for (const { webhookSecret } of [firstCredentials, secondCredentials, thirdCredentials]) {
      assert.ok(!projections.includes(webhookSecret));
      assert.ok(!projections.includes(hash(webhookSecret)));
    }
    await archiveNeoWorkspace(db, actor);
    await assert.rejects(rotated.inspect(actor, connection.id), { code: "workspace_inactive" });
    assert.deepEqual(await rotated.receiveWebhook(signed(thirdEvent, thirdCredentials.webhookSecret)), ignored);
  } finally {
    await db.close();
  }
});
