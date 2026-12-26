import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT, type NeoExternalEvent, type NeoExternalFixture } from "../src/neo-core/external-connections";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import type { NeoInsightSelector } from "../src/neo-core/programme-insights";
import { createProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { exportNeoCoreWorkspaceSnapshot } from "../src/neo-core/tenant-isolation";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { archiveNeoWorkspace, createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability } from "../src/shared/observability";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

const credentials = () => ({ token: randomBytes(32).toString("hex"), webhookSecret: randomBytes(32).toString("hex") });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// Every longer leaked fragment contains a window of this length. Ten hex characters keep a
// chance collision with unrelated hex output negligible.
const FRAGMENT_LENGTH = 10;

function credentialMarkers(secrets: string[], binarySecrets: Buffer[]) {
  const markers = new Set<string>();
  for (const secret of secrets) {
    markers.add(secret);
    markers.add(encodeURIComponent(secret));
    markers.add(JSON.stringify(secret).slice(1, -1));
    for (const form of new Set([secret, secret.toUpperCase()])) {
      for (let start = 0; start <= form.length - FRAGMENT_LENGTH; start++) markers.add(form.slice(start, start + FRAGMENT_LENGTH));
    }
  }
  for (const bytes of [...secrets.map((secret) => Buffer.from(secret)), ...binarySecrets]) {
    for (const encoding of ["base64", "base64url", "hex"] as const) markers.add(bytes.toString(encoding));
  }
  return markers;
}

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
    assert.deepEqual(await service.enqueue(actor, { ...intent, subjectId: randomUUID() }), { id: first.id, status: "queued", duplicate: true });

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
    assert.deepEqual(await service.receiveWebhook(signed({ ...event, generation: Number.MAX_SAFE_INTEGER })), ignored);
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
    assert.deepEqual(await rotated.enqueue(actor, rotatingIntent), { id: cancelled.id, status: "cancelled", duplicate: true });
    const secondIntent = { ...rotatingIntent, idempotencyKey: "rotation-request-second" };
    const afterRotation = await rotated.enqueue(actor, secondIntent);
    assert.notEqual(afterRotation.id, cancelled.id);
    assert.deepEqual(afterRotation, { id: afterRotation.id, status: "queued", duplicate: false });
    assert.deepEqual(await rotated.enqueue(actor, secondIntent), { id: afterRotation.id, status: "queued", duplicate: true });
    assert.deepEqual(await rotated.enqueue(actor, { ...secondIntent, subjectId: randomUUID() }), { id: afterRotation.id, status: "queued", duplicate: true });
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
    assert.deepEqual(await rotated.enqueue(actor, secondIntent), { id: afterRotation.id, status: "succeeded", duplicate: true });
    const thirdCommand = await rotated.enqueue(actor, { ...rotatingIntent, idempotencyKey: "rotation-request-third" });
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
    const pendingOther = await service.enqueue(outsider, { ...intent, connectionId: otherConnection.id, idempotencyKey: "pending-before-disable" });
    const pendingFixtureService = createNeoExternalConnections(db, { encryptionKey: key, fixtures: [
      { ...fixture, ...alternate, workspaceId: foreign.id, credentialDigest: hash(otherCredentials.token), outcome: "awaiting_receipt" },
    ], now });
    assert.deepEqual(await pendingFixtureService.dispatch(outsider, { connectionId: otherConnection.id, commandId: pendingOther.id }),
      { id: pendingOther.id, status: "awaiting_receipt" });
    const currentCiphertext = (await db.queryOne<{ credential_ciphertext: string }>(
      "SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id],
    ))?.credential_ciphertext;
    assert.ok(currentCiphertext);
    await db.execute("UPDATE neo_external_connections SET credential_ciphertext = $1 WHERE id = $2", [currentCiphertext, otherConnection.id]);
    const tampered = await service.enqueue(outsider, { ...intent, connectionId: otherConnection.id, idempotencyKey: "tampered" });
    assert.deepEqual(await service.dispatch(outsider, { connectionId: otherConnection.id, commandId: tampered.id }),
      { id: tampered.id, status: "cancelled" });
    assert.equal((await service.inspect(outsider, otherConnection.id)).status, "reauth_required");
    const [unverifiable] = await service.listPendingReceipts(outsider, otherConnection.id);
    assert.equal(unverifiable?.id, pendingOther.id);
    assert.equal(unverifiable?.unverifiable, true);
    assert((await listNeoWorkspaceAuditEvents(db, outsider)).some((entry) => entry.action === "neo.external.command_receipt_unverifiable"));

    const outstanding = await rotated.enqueue(actor, { ...intent, idempotencyKey: "revoked-request" });
    const unsent = await rotated.enqueue(actor, { ...intent, idempotencyKey: "revoked-unsent" });
    await rotated.dispatch(actor, { connectionId: connection.id, commandId: outstanding.id });
    await rotated.revoke(actor, connection.id);
    await rotated.revoke(actor, connection.id);
    assert.equal((await rotated.inspect(actor, connection.id)).status, "revoked");
    assert.equal((await db.queryOne("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]))?.credential_ciphertext, null);
    await assert.rejects(rotated.enqueue(actor, { ...intent, idempotencyKey: "new-while-revoked" }), { code: "blocked" });
    assert.deepEqual(await rotated.dispatch(actor, { connectionId: connection.id, commandId: outstanding.id }), { id: outstanding.id, status: "awaiting_receipt" });
    assert.deepEqual(await rotated.dispatch(actor, { connectionId: connection.id, commandId: unsent.id }), { id: unsent.id, status: "cancelled" });
    assert.deepEqual(await rotated.listPendingReceipts(actor, connection.id), [{
      id: outstanding.id, generation: 3, status: "awaiting_receipt", scope: intent.scope, subjectId: intent.subjectId,
      ageMs: 0, outcome: "answered", unverifiable: false,
    }]);
    const late = { ...thirdEvent, eventId: "fixture-revoked-late", commandId: outstanding.id };
    assert.deepEqual(await rotated.receiveWebhook(signed(late, secondCredentials.webhookSecret)), ignored);
    assert.deepEqual(await rotated.receiveWebhook(signed(late, thirdCredentials.webhookSecret)), { outcome: "accepted" });
    assert.deepEqual(await rotated.listPendingReceipts(actor, connection.id), []);
    for (const credentials of [firstCredentials, secondCredentials, thirdCredentials]) {
      await assert.rejects(rotated.connect(actor, { ...thirdGrant, credentials: { ...credentials, token: thirdCredentials.token } }),
        { code: "invalid_input" });
    }
    assert.equal((await rotated.inspect(actor, connection.id)).status, "revoked");
    assert.equal((await db.queryOne("SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]))?.credential_ciphertext, null);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS receipts FROM neo_external_receipts"))?.receipts, 4);

    const audit = await listNeoWorkspaceAuditEvents(db, actor);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.revoked").length, 1);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.reauthorized").length, 2);
    assert.equal(audit.filter((entry) => entry.action === "neo.external.command_reconciled").length, 4);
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

const capturingOutput = new AsyncLocalStorage<boolean>();
test("sandbox connection credentials stay out of entry-point results, logs, projections, exports and planner input", (t) => capturingOutput.run(true, async () => {
  const db = openTestDatabase();
  const logs: string[] = [];
  const processOutput = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  for (const stream of ["stdout", "stderr"] as const) {
    const write = process[stream].write.bind(process[stream]);
    t.mock.method(process[stream], "write", (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | (() => void),
      callback?: () => void,
    ) => {
      // Keep test-runner output outside the capture.
      if (!capturingOutput.getStore()) {
        return typeof encoding === "function" ? write(chunk, encoding) : write(chunk, encoding, callback);
      }
      processOutput[stream].push(typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
        : Buffer.from(chunk));
      const done = typeof encoding === "function" ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    });
  }
  const observability = createObservability({ write: (line) => logs.push(line) });
  const env = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web",
    AUTH_SESSION_SECRET: "connection-fixture-session-secret-for-tests",
    RUN_LIVE_INTEGRATION_TESTS: false,
    MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
    MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  } as const;
  const server = createAppServer({ db, env, observability });
  try {
    await runMigrations(db);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const get = async (path: string, cookie?: string, status = 200) => {
      const response = await fetch(origin + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
      assert.equal(response.status, status, path.split("?")[0]);
      return { headers: Object.fromEntries(response.headers), body: await response.text() };
    };

    const phoneNumber = "+2348016400004";
    const owner = await createUser(db, { phoneNumber, name: "Tournament organiser", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Tournament office", environment: "test" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const first = {
      ...credentials(),
      token: [randomBytes(24).toString("base64url"), randomBytes(24).toString("base64url")].join('"\\'),
    };
    const rotatedSecret = credentials().webhookSecret;
    const target = { provider: "fixture-calendar", targetRef: "calendar-tournament" };
    const fixture: NeoExternalFixture = {
      ...target, workspaceId: workspace.id, scopes: ["calendar.sync"], credentialDigest: hash(first.token), outcome: "awaiting_receipt",
    };
    const config = { encryptionKey: randomBytes(32), now: () => new Date("2026-12-17T03:00:00Z") };
    const alternate = { ...fixture, targetRef: "calendar-alternate" };
    const service = createNeoExternalConnections(db, { ...config, fixtures: [fixture, alternate] });
    const grant = { ...target, scopes: fixture.scopes, consented: true, credentials: first };
    const refused: string[] = [];
    function captureRefusal(code: string) {
      return (error: unknown) => {
        assert.ok(error instanceof Error);
        refused.push(error.message, inspect(error, {
          showHidden: true, depth: null, customInspect: false, getters: true, maxArrayLength: null, maxStringLength: null,
        }), JSON.stringify(error));
        return "code" in error && error.code === code;
      };
    }

    const production = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Production office", environment: "production" });
    const liveFixture = { ...fixture, workspaceId: production.id, targetRef: "calendar-production" };
    const productionService = createNeoExternalConnections(db, { ...config, fixtures: [liveFixture] });
    const unconfigured = createNeoExternalConnections(db, { ...config, fixtures: [] });
    const productionActor = { ...actor, workspaceId: production.id };
    await assert.rejects(service.connect(actor, { ...grant, consented: false }), captureRefusal("invalid_input"));
    await assert.rejects(unconfigured.connect(actor, grant), captureRefusal("blocked"));
    await assert.rejects(productionService.connect(productionActor,
      { ...grant, targetRef: liveFixture.targetRef }), captureRefusal("forbidden"));
    assert.deepEqual(await service.list(actor), []);
    assert.equal(await db.queryOne("SELECT id FROM neo_external_connections LIMIT 1"), undefined);

    const missingId = randomUUID();
    async function storedEnvelope(connectionId: string) {
      const row = await db.queryOne<{ credential_ciphertext: string }>(
        "SELECT credential_ciphertext FROM neo_external_connections WHERE id = $1", [connectionId],
      );
      assert.ok(row?.credential_ciphertext);
      return row.credential_ciphertext;
    }
    const connected = await service.connect(actor, grant);
    const firstEnvelope = await storedEnvelope(connected.id);
    await assert.rejects(service.connect(actor, grant), captureRefusal("conflict"));
    await assert.rejects(service.connect(actor, { ...grant, reauthorizeConnectionId: missingId }), captureRefusal("not_found"));
    const reauthorization = { ...grant, reauthorizeConnectionId: connected.id };
    await assert.rejects(service.connect(actor, { ...reauthorization, targetRef: alternate.targetRef }), captureRefusal("blocked"));
    await assert.rejects(service.connect(actor, reauthorization), captureRefusal("invalid_input"));
    const reauthorized = await service.connect(actor, {
      ...reauthorization, credentials: { ...first, webhookSecret: rotatedSecret },
    });
    const inspected = await service.inspect(actor, connected.id);
    const listed = await service.list(actor);
    await assert.rejects(service.inspect(productionActor, connected.id), captureRefusal("forbidden"));
    await assert.rejects(service.inspect(actor, missingId), captureRefusal("not_found"));
    await assert.rejects(service.list(productionActor), captureRefusal("forbidden"));
    assert.equal(reauthorized.generation, 2);
    assert.deepEqual(inspected, reauthorized);
    assert.deepEqual(listed, [reauthorized]);
    const rotatedEnvelope = await storedEnvelope(connected.id);
    const secrets = [first.token, first.webhookSecret, rotatedSecret];
    for (const envelope of [firstEnvelope, rotatedEnvelope]) {
      assert.equal(secrets.some((secret) => envelope.includes(secret)), false, "plaintext in storage");
    }
    const markers = credentialMarkers([
      ...secrets, firstEnvelope, rotatedEnvelope, fixture.credentialDigest, hash(first.webhookSecret), hash(rotatedSecret),
    ], [
      config.encryptionKey, Buffer.from(first.webhookSecret, "hex"), Buffer.from(rotatedSecret, "hex"),
      Buffer.from(firstEnvelope, "base64"), Buffer.from(rotatedEnvelope, "base64"),
    ]);

    const intent = {
      connectionId: connected.id, scope: fixture.scopes[0]!, subjectId: randomUUID(), idempotencyKey: "calendar-sync",
    };
    await assert.rejects(service.enqueue(actor, { ...intent, subjectId: first.token }), captureRefusal("invalid_input"));
    await assert.rejects(service.enqueue(productionActor, intent), captureRefusal("forbidden"));
    await assert.rejects(service.enqueue(actor, { ...intent, connectionId: missingId }), captureRefusal("not_found"));
    await assert.rejects(service.enqueue(actor, { ...intent, scope: "calendar.write" }), captureRefusal("blocked"));
    const command = await service.enqueue(actor, intent);
    assert.deepEqual(await service.enqueue(actor, { ...intent, subjectId: randomUUID() }), { id: command.id, status: "queued", duplicate: true });
    const dispatch = { connectionId: connected.id, commandId: command.id };
    await assert.rejects(service.dispatch(productionActor, dispatch), captureRefusal("forbidden"));
    await assert.rejects(service.dispatch(actor, { ...dispatch, connectionId: missingId }), captureRefusal("not_found"));
    await assert.rejects(service.dispatch(actor, { ...dispatch, commandId: missingId }), captureRefusal("not_found"));
    await assert.rejects(unconfigured.dispatch(actor, dispatch), captureRefusal("blocked"));
    const event: NeoExternalEvent = {
      contract: NEO_EXTERNAL_CONTRACT, ...target, connectionId: connected.id, generation: reauthorized.generation,
      commandId: command.id, eventId: "calendar-completed", status: "succeeded",
    };
    const timestamp = String(config.now().getTime());
    function signed(body: string, secret = rotatedSecret) {
      const rawBody = Buffer.from(body);
      const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(timestamp + ".").update(rawBody).digest("hex");
      return { connectionId: connected.id, rawBody, timestamp, signature };
    }
    const webhook = signed(JSON.stringify(event));
    const wrongKey = createNeoExternalConnections(db, { ...config, encryptionKey: randomBytes(32), fixtures: [fixture] });
    const wrongDigest = createNeoExternalConnections(db, { ...config, fixtures: [{ ...fixture, credentialDigest: hash(rotatedSecret) }] });
    const wrongScope = createNeoExternalConnections(db, { ...config, fixtures: [{ ...fixture, scopes: ["calendar.read"] }] });
    const rejectedWebhooks = [
      await service.receiveWebhook({ ...webhook, signature: "invalid" }),
      await service.receiveWebhook({ ...webhook, connectionId: missingId }),
      await unconfigured.receiveWebhook(webhook),
      await wrongKey.receiveWebhook(webhook),
      await wrongDigest.receiveWebhook(webhook),
      await service.receiveWebhook(signed(JSON.stringify(event), first.webhookSecret)),
      await service.receiveWebhook(signed(first.token)),
      await service.receiveWebhook(signed(JSON.stringify({ ...event, generation: 1 }))),
      await service.receiveWebhook(signed(JSON.stringify({ ...event, commandId: missingId }))),
      await wrongScope.receiveWebhook(webhook),
      await service.receiveWebhook(webhook),
    ];
    const dispatched = await service.dispatch(actor, dispatch);
    assert.equal(dispatched.status, "awaiting_receipt");
    const acceptedWebhook = await service.receiveWebhook(webhook);
    const duplicateWebhook = await service.receiveWebhook(webhook);
    rejectedWebhooks.push(
      await service.receiveWebhook(signed(JSON.stringify({ ...event, status: "failed" }))),
      await service.receiveWebhook(signed(JSON.stringify({ ...event, eventId: "calendar-late" }))),
    );
    for (const result of rejectedWebhooks) assert.equal(result.outcome, "ignored");
    assert.equal(acceptedWebhook.outcome, "accepted");
    assert.equal(duplicateWebhook.outcome, "duplicate");

    const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    definition.capacity.registrationClosesAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "tournament", name: "Credential test tournament", definition });
    const preview = await previewNeoApplicationDefinition(db, { ...actor, definitionId: draft.id });
    await publishNeoApplicationDefinition(db, { ...actor, definitionId: draft.id, expectedDigest: preview.digestSha256 });
    const { id: instanceId } = await createProgrammeInstance(db, { ...actor, definitionId: draft.id, key: draft.key, name: draft.name });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId, to: "open" });

    const token = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: instanceId, capabilities: ["form.submit"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const registration = await get(`/register/${workspace.id}/${instanceId}/join?token=${token.token}&page=registration&form=team_registration`, undefined, 303);
    const publicPage = await get(registration.headers.location!, registration.headers["set-cookie"]?.split(";")[0]);
    assert.match(publicPage.body, /Team registration/);
    const participant = await verifiedHomesParticipant(db, phoneNumber);
    const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
    const cookie = homesMobileSessionCookie(session.token).split(";")[0];
    const reportPath = `/workspace/reports/${workspace.id}?programme=${instanceId}&metric=completion`;
    const operatorPage = await get(reportPath, cookie);
    const reportCsv = await get(`${reportPath}&format=csv`, cookie);
    assert.match(operatorPage.body, /Credential test tournament/);
    assert.match(reportCsv.headers["content-type"] ?? "", /^text\/csv/);
    assert.match(reportCsv.body, /Credential test tournament/);
    const workspaceExport = await exportNeoCoreWorkspaceSnapshot(db, actor);
    assert.equal(workspaceExport.workspace.id, workspace.id);

    const plannerInputs: unknown[] = [];
    const selectInsightHighlights: NeoInsightSelector = async (facts) => {
      plannerInputs.push(facts);
      return facts.slice(0, 1).map(({ id }) => id);
    };
    const insights = await webResponseForRequest(db, env, "GET", `${reportPath}&view=insights&format=json`, undefined, {
      cookie, selectInsightHighlights,
    });
    assert.equal(insights?.status, 200);
    assert.equal(JSON.parse(String(insights.body)).explanation.method, "ai_selected");
    assert.equal(plannerInputs.length, 1);
    const providerHealth = await get("/health/providers");
    assert.deepEqual(JSON.parse(providerHealth.body).observed, []);
    assert.ok(logs.some((line) => line.includes('"event":"http.request"')), "HTTP logger was reached");

    const failingCommand = await service.enqueue(actor, { ...intent, idempotencyKey: "cannot-decrypt" });
    const cancelled = await wrongKey.dispatch(actor, { ...dispatch, commandId: failingCommand.id });
    assert.equal(cancelled.status, "cancelled");
    await assert.rejects(service.revoke(productionActor, connected.id), captureRefusal("forbidden"));
    await assert.rejects(service.revoke(actor, missingId), captureRefusal("not_found"));
    const revoked = await service.revoke(actor, connected.id);
    const afterRevoke = await service.inspect(actor, connected.id);
    assert.equal(afterRevoke.status, "revoked");
    const pendingReceipts = await service.listPendingReceipts(actor, connected.id);
    const auditRecords = await listNeoWorkspaceAuditEvents(db, actor);
    assert.deepEqual(auditRecords.filter(({ action }) => action.startsWith("neo.external.")).map(({ action }) => action).sort(), [
      "connected", "reauthorized", "command_queued", "command_queued", "command_dispatched", "command_reconciled",
      "reauth_required", "revoked",
    ].map((action) => `neo.external.${action}`).sort());

    const closeRefusal = await assert.rejects(service.closeUnknown(actor, dispatch), captureRefusal("blocked"));
    await archiveNeoWorkspace(db, actor);
    await assert.rejects(service.list(actor), captureRefusal("workspace_inactive"));
    const inactiveWebhook = await service.receiveWebhook(webhook);
    assert.equal(inactiveWebhook.outcome, "ignored");

    const entryPoints = {
      connect: [connected, reauthorized], inspect: [inspected, afterRevoke], list: listed,
      enqueue: [command, failingCommand], dispatch: [dispatched, cancelled],
      receiveWebhook: [acceptedWebhook, duplicateWebhook, ...rejectedWebhooks, inactiveWebhook],
      revoke: revoked,
      listPendingReceipts: pendingReceipts,
      closeUnknown: closeRefusal,
    } satisfies Record<keyof typeof service, unknown>;
    const json = (value: unknown) => [JSON.stringify(value) ?? ""];
    const outputs: Record<string, Record<string, string[]>> = {
      "Connection entry points": {
        ...Object.fromEntries(Object.entries(entryPoints).map(([path, value]) => [path, json(value)])),
        "thrown refusals": refused,
      },
      "Structured logs and process output": {
        "observability writer": logs,
        stdout: [Buffer.concat(processOutput.stdout).toString()],
        stderr: [Buffer.concat(processOutput.stderr).toString()],
      },
      "Provider health and metrics": { "/health/providers": json(providerHealth) },
      "Workspace audit": { "audit events": json(auditRecords) },
      "Public registration": { "registration redirect": json(registration), "registration page": json(publicPage) },
      "Operator programme reports": { "report page": json(operatorPage), "insights response": json(insights) },
      "Workspace snapshot and report CSV": { "workspace snapshot": json(workspaceExport), "report CSV": json(reportCsv) },
      "Programme insights planner input": { "selector input": json(plannerInputs) },
    };
    for (const [sink, paths] of Object.entries(outputs)) {
      for (const [path, texts] of Object.entries(paths)) {
        for (const marker of markers) {
          assert.equal(texts.some((text) => text.includes(marker)), false, `${sink} (${path}) exposed connection credential material`);
        }
      }
    }

    const certification = readFileSync(new URL("../../../docs/PROVIDER_CERTIFICATION.md", import.meta.url), "utf8");
    const table = certification.split("### Connection credential coverage\n")[1]?.split(/^#{2,3} /m)[0] ?? "";
    const documented = table.split("\n").filter((line) => line.trimStart().startsWith("|")).slice(2)
      .map((line) => line.split("|").slice(1, 3).map((cell) => cell.trim()));
    const scanned = Object.entries(outputs).map(([sink, paths]) =>
      [sink, Object.keys(paths).map((path) => `\`${path}\``).join(", ")]);
    assert.deepEqual(documented, scanned,
      "Provider certification coverage table must match the scanned sinks and paths");
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } finally {
      await db.close();
    }
  }
}));

test("new external connection consumers require explicit leakage coverage", () => {
  const root = new URL("../../../", import.meta.url);
  const references = /external-connections|createNeoExternalConnections|neo_external_/;
  const coverage = new Map([
    ["platform/neo-api/src/neo-core/mcp-client.ts", {
      file: "platform/neo-api/test/neo-mcp-client.test.ts",
      name: "authorization, restart, one dispatch, verified reconciliation and credential leakage coverage",
    }],
  ]);
  const registered = new Set<string>();
  for (const source of ["platform/neo-api/src", "platform/neo-api/scripts", "mobile/neo-homes/src", "whatsapp"]) {
    const directory = new URL(`${source}/`, root);
    for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !/\.[cm]?[jt]sx?$/.test(file.name) || file.parentPath.split("/").includes("test")) continue;
      const path = join(file.parentPath, file.name);
      if (path.endsWith("/neo-core/external-connections.ts") || path.endsWith("/neo-core/data-classification.ts")) continue;
      const sourceText = readFileSync(path, "utf8");
      const registry = fileURLToPath(new URL("platform/neo-api/src/neo-core/provider-registry.ts", root));
      let uncovered = sourceText;
      if (path === registry) {
        // The registry integration test uses an encrypted legacy connection and scans this projection.
        const joins = [...sourceText.matchAll(/`\s*SELECT ([^\n]+)\n\s+FROM neo_external_connections connection\b[^`]+`/g)];
        assert.deepEqual(joins.map((match) => match[1]), ['definition.id AS "providerId", target.id AS "targetId"']);
        assert.doesNotMatch(joins[0][0], /credential|token|ciphertext|webhook|secret|(?<!provider_|target_)key/i);
        assert.match(joins[0][0], /WHERE connection\.workspace_id = \$1 AND connection\.id = \$2/);
        uncovered = sourceText.replace(joins[0][0], "");
      }
      if (!references.test(uncovered)) continue;
      const relative = path.slice(fileURLToPath(root).length);
      const entry = coverage.get(relative);
      assert.ok(entry, `Add credential leakage coverage for ${path}`);
      assert(readFileSync(new URL(entry.file, root), "utf8").includes(`test("${entry.name}"`), `Missing leakage test for ${relative}`);
      registered.add(relative);
    }
  }
  assert.deepEqual([...registered], [...coverage.keys()]);
});
