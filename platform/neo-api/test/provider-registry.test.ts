import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { webResponseForRequest } from "../src/entry/web";
import { HOMES_TOOL_REGISTRATION } from "../src/homes/homes-domain";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import type { ProviderManifest, ProviderManifestRules } from "../src/neo-core/provider-manifest";
import { providerRegistryRules } from "../src/neo-core/provider-registry-rules";
import {
  createProviderRegistry, discoverPublishedProviderCandidates, loadPublishedProviderRevision, resolveProviderTargetForConnection,
} from "../src/neo-core/provider-registry";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability } from "../src/shared/observability";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { createUploadStorageFromEnv } from "../src/shared/uploads";
import type { RuntimeEnv } from "../src/shared/env";
import { resolveDomainToolAlias, type VersionedContractId } from "../src/shared/platform/domain-tools";

type DraftResponse = { targetId: string; providerId: string; generation: number; digest: string; credentialBound: boolean; manifest: ProviderManifest };
type InspectResponse = {
  revisions: { revision: number; reason: string; changedFields: string[]; previousRevisionId: string | null }[];
  history: { action: string; actor_id: string; entity_id: string }[];
  originChanges: { key: string; from: string | null; to: string | null }[];
};
type ErrorResponse = { field: string };

const env = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web",
  AUTH_SESSION_SECRET: "synthetic-provider-registry-session-secret",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
} as const;

const credentialRef = "operator-secret/test/fixture-calendar/legacy-calendar/v1";
const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1",
  providerKey: "fixture-calendar", targetKey: "legacy-calendar", environment: "test", adapter: { kind: "declarative" },
  regions: ["NG"], currencies: ["NGN"], auth: { profile: "oauth2", scopes: ["calendar.read"], credentialRef },
  endpoints: [{ key: "api", origin: "https://8.8.8.8" }],
  operations: [{
    key: "read", capability: { id: "homes.request_listing_location", version: "neo-location-v1" },
    endpoint: "api", scopes: ["calendar.read"], policyRef: "neo-location-policy-v1", enabled: true,
    rename: [{ from: "provider_name", to: "name" }],
  }, {
    key: "disabled", capability: { id: "homes.request_listing_location", version: "neo-location-v1" },
    endpoint: "api", scopes: ["calendar.read"], policyRef: "neo-location-policy-v1", enabled: false, rename: [],
  }],
  tariff: "unknown", limits: { requestsPerMinute: 30, timeoutMs: 2000 },
};

test("provider registry authenticates staff, preserves legacy grants, publishes exactly once and exports safely", async (t) => {
  const db = openTestDatabase();
  const logs: string[] = [];
  const projectedTools = { ...HOMES_TOOL_REGISTRATION, registryVersion: HOMES_TOOL_REGISTRATION.registryVersion as VersionedContractId };
  const contract = manifest.operations[0].capability;
  const directory: ProviderManifestRules = {
    ...providerRegistryRules,
    resolveCapability: ({ id, version }) => {
      if (id !== contract.id || version !== contract.version) return;
      resolveDomainToolAlias(projectedTools, id, { allowLegacyUnqualified: false });
      return { policyVersion: "neo-location-policy-v1" };
    },
  };
  const observability = createObservability({ write: (line) => logs.push(line) });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const startedAt = Date.now();
    const result = await webResponseForRequest(db, env as RuntimeEnv, request.method, request.url,
      Buffer.concat(chunks).toString("utf8"), {
        cookie: request.headers.cookie, contentType: request.headers["content-type"], resolveProviderCapability: directory.resolveCapability,
      });
    assert.ok(result);
    const path = new URL(request.url!, env.APP_URL).pathname;
    observability.recordHttpRequest({
      path, requestId: randomUUID(), method: request.method!, status: result.status, durationMs: Date.now() - startedAt,
    });
    if (result.operationError) observability.log({ event: "provider.registry.failure", message: result.operationError.message });
    response.writeHead(result.status, { ...result.headers, "content-type": result.contentType });
    response.end(result.body);
  });
  const previousMigrations = await mkdtemp(join(tmpdir(), "neo-registry-500-"));
  let peer: ReturnType<typeof openDatabase> | undefined;
  try {
    const migrations = resolve("db/migrations");
    for (const name of (await readdir(migrations)).filter((name) => /^\d+.*\.sql$/.test(name) && Number(name.slice(0, 3)) < 176)) {
      await symlink(join(migrations, name), join(previousMigrations, name));
    }
    await runMigrations(db, previousMigrations);
    const owner = await createUser(db, { phoneNumber: "+2348050000001", roles: ["merchant_owner"] });
    const external = await createUser(db, { phoneNumber: "+2348050000002", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Synthetic operations", environment: "test" });
    const foreign = await createNeoWorkspace(db, { actorUserId: external.id, name: "Synthetic finance", environment: "test" });
    const legacyActor = { actorUserId: owner.id, workspaceId: workspace.id };
    const credentials = { token: randomBytes(32).toString("hex"), webhookSecret: randomBytes(32).toString("hex") };
    const credentialDigest = createHash("sha256").update(credentials.token).digest("hex");
    const encryptionKey = randomBytes(32);
    const binding = { provider: manifest.providerKey, targetRef: "workspace-owned-calendar-account" };
    const externalConnections = createNeoExternalConnections(db, { encryptionKey, fixtures: [
      { ...binding, workspaceId: workspace.id, scopes: ["calendar.read"], credentialDigest, outcome: "awaiting_receipt" },
    ] });
    const connection = await externalConnections.connect(legacyActor, {
      ...binding, scopes: ["calendar.read"], consented: true, credentials,
    });
    const actor = { ...legacyActor, connectionId: connection.id };
    // Seed what the previous binary left on disk, before either upgrade's columns exist.
    const commandId = randomUUID();
    const dispatchedAt = new Date().toISOString();
    await db.execute(
      `INSERT INTO neo_external_commands (id, workspace_id, connection_id, generation, idempotency_digest,
       scope, subject_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'awaiting_receipt', $8, $8)`,
      [commandId, workspace.id, connection.id, connection.generation,
        createHash("sha256").update("legacy-calendar-callback").digest("hex"), "calendar.read", randomUUID(), dispatchedAt],
    );
    const rawBody = Buffer.from(JSON.stringify({
      ...binding, contract: NEO_EXTERNAL_CONTRACT, connectionId: connection.id, commandId,
      generation: connection.generation, eventId: "legacy-synthetic-completion", status: "succeeded",
    }));
    const legacyRow = await db.queryOne<{ status: string; generation: number; credential_ciphertext: string }>(
      "SELECT status, generation, credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]);
    assert.ok(legacyRow?.credential_ciphertext);
    assert.ok(!legacyRow.credential_ciphertext.includes(credentials.token));
    await runMigrations(db);
    assert.match((await db.queryOne<{ server_version: string }>("SHOW server_version"))!.server_version, /^17\./);

    const timestamp = String(Date.now());
    const webhook = { connectionId: connection.id, rawBody, timestamp,
      signature: createHmac("sha256", Buffer.from(credentials.webhookSecret, "hex")).update(timestamp + ".").update(rawBody).digest("hex"),
    };
    assert.equal((await externalConnections.receiveWebhook(webhook)).outcome, "accepted");
    assert.equal((await externalConnections.receiveWebhook(webhook)).outcome, "duplicate");
    assert.deepEqual(await db.queryOne(
      "SELECT status, dispatch_outcome FROM neo_external_commands WHERE id = $1", [commandId],
    ), { status: "succeeded", dispatch_outcome: "unknown" });
    assert.equal(await resolveProviderTargetForConnection(db, actor), undefined);
    const otherActor = { actorUserId: external.id, workspaceId: foreign.id };
    const foreignLookup = await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: connection.id });
    const missingLookup = await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: randomUUID() });
    assert.equal(foreignLookup, undefined);
    assert.equal(foreignLookup, missingLookup);
    await assert.rejects(resolveProviderTargetForConnection(db, { ...actor, actorUserId: external.id }));

    const staffCookie = async (phone: string, role: "ops_admin" | "super_admin") => {
      const user = await createUser(db, { phoneNumber: phone, roles: [role] });
      const challenge = await createAdminAuthChallenge(db, phone);
      const session = await verifyAdminAuthChallenge(db, challenge.token);
      return { user, session, cookie: adminSessionCookie(session, env.AUTH_SESSION_SECRET).split(";")[0] };
    };
    const firstAdmin = await staffCookie("+2348050000003", "super_admin");
    const secondAdmin = await staffCookie("+2348050000004", "super_admin");
    const { cookie } = firstAdmin;
    const competingCookie = secondAdmin.cookie;
    const { cookie: opsCookie } = await staffCookie("+2348050000005", "ops_admin");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const responses: string[] = [];
    const errors: string[] = [];
    const request = async <T = unknown>(path: string, status: number, options?: { body?: unknown; cookie?: string | null }): Promise<T> => {
      const headers: Record<string, string> = {};
      if (options?.cookie !== null) headers.cookie = options?.cookie ?? cookie;
      if (options?.body !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(`http://127.0.0.1:${address.port}/admin/provider-registry${path}`, {
        headers, method: options?.body === undefined ? "GET" : "POST",
        body: options?.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const body = await response.text();
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      (status >= 400 ? errors : responses).push(body);
      return JSON.parse(body) as T;
    };

    await request("", 403, { cookie: null });
    await request("", 403, { cookie: opsCookie });
    const { csrfToken, targets } = await request<{ csrfToken: string; targets: unknown[] }>("", 200);
    assert.deepEqual(targets, []);
    const noDirectory = createProviderRegistry(db, "test");
    await assert.rejects(noDirectory.validate({ cookie, secret: env.AUTH_SESSION_SECRET }, manifest, "direct"),
      { field: "manifest.operations.0.capability.version" });
    const select = { environment: "test", region: "NG", currency: "NGN", capability: manifest.operations[0].capability } as const;
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);

    const secret = randomBytes(40).toString("hex");
    const pastedCredential = "ghp_synthetic_registry_marker";
    assert.equal((await request<ErrorResponse>("/draft", 400, { body: {
      csrfToken, source: "direct", manifest: { ...manifest, targetKey: pastedCredential },
      expectedGeneration: 0, reason: "configuration",
    } })).field, "manifest.targetKey");
    for (const source of ["direct", "import", "ai"]) {
      for (const [key, value] of [["script", "function fixture() {}"], ["sql", "SELECT synthetic_fixture"], ["shell", "printf synthetic_fixture"]]) {
        const refusal = await request<ErrorResponse>("/draft", 400, { body: {
          csrfToken, source, manifest: { ...manifest, operations: [{ ...manifest.operations[0], [key]: value }] },
          expectedGeneration: 0, reason: "configuration",
        } });
        assert.equal(refusal.field, `manifest.operations.0.${key}`);
      }
      const valid = await request<{ manifest: ProviderManifest }>("/validate", 200, { body: { csrfToken, source, manifest } });
      assert.deepEqual(valid.manifest.operations[0].rename, manifest.operations[0].rename);
    }
    assert.equal((await request<ErrorResponse>("/draft", 400, { body: {
      csrfToken, source: "direct", manifest: { ...manifest, auth: { ...manifest.auth, credentialRef: secret } },
      expectedGeneration: 0, reason: "configuration",
    } })).field, "manifest.auth.credentialRef");
    await request("/draft", 403, { body: { csrfToken: "invalid", source: "import", manifest, expectedGeneration: 0, reason: "configuration" } });
    assert.equal((await request<{ targets: unknown[] }>("", 200)).targets.length, 0);

    const save = (candidate: unknown, expectedGeneration: number, source = "direct", status = 200) =>
      request<DraftResponse>("/draft", status, { body: { csrfToken, source, manifest: candidate, expectedGeneration, reason: "configuration" } });
    const imported = await save({ ...manifest, auth: { profile: "oauth2", scopes: ["calendar.read"] } }, 0, "import");
    const publish = <T = unknown>(draft: DraftResponse, status: number) => request<T>(`/${draft.targetId}/publish`, status, {
      body: { csrfToken, reason: "configuration", expectedGeneration: draft.generation, expectedDigest: draft.digest },
    });
    assert.equal((await publish<ErrorResponse>(imported, 400)).field, "manifest.auth.credentialRef");
    const draft = await save(manifest, imported.generation);
    const legacy = { targetId: draft.targetId, providerId: draft.providerId };
    assert.deepEqual((await request<InspectResponse>(`/${legacy.targetId}`, 200)).originChanges,
      [{ key: "api", from: null, to: "https://8.8.8.8" }]);
    assert.equal(draft.credentialBound, true);
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);
    assert.deepEqual(await save(await request(`/${legacy.targetId}/export`, 200), 0, "import"), draft);

    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    const contender = createProviderRegistry(peer, "test", directory);
    const publisher = createProviderRegistry(db, "test", directory);
    const input = { targetId: legacy.targetId, expectedGeneration: draft.generation, expectedDigest: draft.digest, reason: "configuration" } as const;
    await assert.rejects(noDirectory.publish({ cookie, secret: env.AUTH_SESSION_SECRET }, input),
      { field: "manifest.operations.0.capability.version" });
    await db.execute("UPDATE admin_sessions SET step_up_at = $2 WHERE id = $1",
      [firstAdmin.session.id, new Date(Date.now() - 16 * 60_000).toISOString()]);
    await publish(draft, 403);
    await db.execute("UPDATE admin_sessions SET step_up_at = $2 WHERE id = $1", [firstAdmin.session.id, new Date().toISOString()]);
    const race = await Promise.allSettled([
      publisher.publish({ cookie, secret: env.AUTH_SESSION_SECRET }, input),
      contender.publish({ cookie: competingCookie, secret: env.AUTH_SESSION_SECRET }, input),
    ]);
    const winner = race.find((entry) => entry.status === "fulfilled");
    const loser = race.find((entry) => entry.status === "rejected");
    assert.equal(winner?.value.revision, 1);
    assert.equal(loser?.reason.code, "conflict");
    assert.ok(winner);
    await publish(draft, 409);
    const revisionId = winner.value.revisionId;
    await assert.rejects(db.execute("UPDATE neo_provider_targets SET environment = 'production' WHERE id = $1", [legacy.targetId]), { code: "55000" });
    await assert.rejects(db.execute("UPDATE neo_provider_targets SET target_key = 'changed' WHERE id = $1", [legacy.targetId]), { code: "55000" });
    await assert.rejects(db.execute("UPDATE neo_provider_definitions SET provider_key = 'changed' WHERE id = $1", [legacy.providerId]), { code: "55000" });
    await assert.rejects(db.execute("DELETE FROM neo_provider_targets WHERE id = $1", [legacy.targetId]), { code: "23503" });

    const foreignBinding = { ...binding, targetRef: "other-workspace-private-account" };
    const linkedConnections = createNeoExternalConnections(db, { encryptionKey, fixtures: [
      { ...binding, workspaceId: workspace.id, registryTargetId: legacy.targetId, scopes: ["calendar.read"], credentialDigest, outcome: "awaiting_receipt" },
      { ...foreignBinding, workspaceId: foreign.id, registryTargetId: legacy.targetId, scopes: ["calendar.read"], credentialDigest, outcome: "awaiting_receipt" },
    ] });
    const newWebhookSecret = randomBytes(32).toString("hex");
    const linked = await linkedConnections.connect(legacyActor, {
      ...binding, scopes: ["calendar.read"], consented: true, credentials: { ...credentials, webhookSecret: newWebhookSecret },
      reauthorizeConnectionId: connection.id,
    });
    assert.equal(linked.id, connection.id);
    assert.equal(linked.generation, connection.generation + 1);
    const foreignConnection = await linkedConnections.connect(otherActor, {
      ...foreignBinding, scopes: ["calendar.read"], consented: true, credentials,
    });
    assert.deepEqual(await resolveProviderTargetForConnection(db, actor), legacy);
    assert.deepEqual(await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: foreignConnection.id }), legacy);
    assert.equal(await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: connection.id }), missingLookup);
    await linkedConnections.revoke(otherActor, foreignConnection.id);
    assert.equal(await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: foreignConnection.id }), undefined);
    // Real workspace audit history restricts hard deletion. Exercise the grant cascade with a retention-free fixture.
    const deletionWorkspaceId = randomUUID();
    const deletionConnectionId = randomUUID();
    const deletedAccountKey = "retention-free-private-account";
    await db.execute(`INSERT INTO neo_workspaces
      (id, owner_user_id, name, slug, status, country_code, timezone, locale, currency, environment, created_at, updated_at)
      SELECT $1, owner_user_id, name, $1, status, country_code, timezone, locale, currency, environment, created_at, updated_at
      FROM neo_workspaces WHERE id = $2`, [deletionWorkspaceId, foreign.id]);
    await db.execute(`INSERT INTO neo_external_connections
      (id, workspace_id, provider, target_ref, scopes_json, generation, status, consented_at, updated_at, registry_target_id)
      SELECT $1, $2, provider, $3, scopes_json, generation, status, consented_at, updated_at, registry_target_id
      FROM neo_external_connections WHERE id = $4`, [deletionConnectionId, deletionWorkspaceId, deletedAccountKey, foreignConnection.id]);
    await db.execute("DELETE FROM neo_workspaces WHERE id = $1", [deletionWorkspaceId]);
    assert.equal(await db.queryOne("SELECT id FROM neo_external_connections WHERE id = $1", [deletionConnectionId]), undefined);
    assert.equal(await db.queryOne("SELECT id FROM neo_provider_targets WHERE target_key IN ($1, $2, $3)",
      [binding.targetRef, foreignBinding.targetRef, deletedAccountKey]), undefined);
    assert.ok(await db.queryOne("SELECT id FROM neo_provider_targets WHERE id = $1", [legacy.targetId]));

    const alternate = await save({
      ...manifest, providerKey: "synthetic-alternate", auth: { profile: "none", scopes: [] },
      operations: [{ ...manifest.operations[0], scopes: [] }],
    }, 0);
    await publish(alternate, 201);
    await assert.rejects(db.execute("UPDATE neo_provider_targets SET provider_id = $2 WHERE id = $1", [legacy.targetId, alternate.providerId]),
      { code: "55000" });
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);
    projectedTools.registryVersion = "neo-homes-tools-v999";
    await request("/validate", 200, { body: { csrfToken, manifest, source: "direct" } });
    assert.equal((await request<ErrorResponse>("/validate", 400, { body: {
      csrfToken, source: "direct", manifest: { ...manifest,
        operations: [{ ...manifest.operations[0], capability: { ...contract, version: projectedTools.registryVersion } }] },
    } })).field, "manifest.operations.0.capability.version");
    assert.deepEqual((await discoverPublishedProviderCandidates(db, select, directory)).map(({ providerId }) => providerId).sort(),
      [legacy.providerId, alternate.providerId].sort());

    await assert.rejects(db.execute("UPDATE neo_provider_revisions SET revision = 99 WHERE id = $1", [revisionId]), { code: "55000" });
    await assert.rejects(db.execute("DELETE FROM neo_provider_revisions WHERE id = $1", [revisionId]), { code: "55000" });
    await assert.rejects(db.execute("TRUNCATE neo_provider_revisions CASCADE"), { code: "55000" });

    const discovered = (await discoverPublishedProviderCandidates(db, select, directory)).find(({ providerId }) => providerId === legacy.providerId);
    assert.ok(discovered);
    await t.test("discovery exposes only the requested enabled operations", () => {
      assert.equal(Object.hasOwn(discovered.manifest, "operations"), false);
      assert.deepEqual(discovered.operations.map(({ key }) => key), ["read"]);
    });
    assert.equal(discovered.revisionId, revisionId);
    assert.equal(discovered.providerId, legacy.providerId);
    for (const mismatch of [{ environment: "local" }, { region: "US" }, { currency: "USD" },
      { capability: { ...select.capability, version: "neo-homes-tools-v999" } }] as const) {
      assert.deepEqual(await discoverPublishedProviderCandidates(db, { ...select, ...mismatch }, directory), []);
    }
    assert.equal(await loadPublishedProviderRevision(db, { revisionId, environment: "local" }), undefined);
    assert.equal((await loadPublishedProviderRevision(db, { revisionId, environment: "test" }))?.manifest.auth.credentialRef, credentialRef);

    const old = await request(`/${legacy.targetId}/export?revision=${revisionId}`, 200);
    assert.deepEqual(old, draft.manifest);
    const updated = { ...manifest, operations: [{ ...manifest.operations[0], enabled: false }] };
    const secondDraft = await save(updated, winner.value.generation);
    await save({ ...manifest, sourceVersion: "2" }, winner.value.generation, "direct", 409);
    await db.execute(`CREATE FUNCTION fail_synthetic_registry_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic audit write failure'; END;
      $$;
      CREATE TRIGGER fail_synthetic_registry_audit BEFORE INSERT ON audit_logs FOR EACH ROW
      WHEN (NEW.action IN ('provider_registry.published', 'provider_registry.draft_saved')) EXECUTE FUNCTION fail_synthetic_registry_audit();`);
    await save({ ...manifest, providerKey: "synthetic-rollback", auth: { profile: "none", scopes: [] },
      operations: [{ ...manifest.operations[0], scopes: [] }] }, 0, "direct", 500);
    assert.equal(await db.queryOne("SELECT id FROM neo_provider_definitions WHERE provider_key = 'synthetic-rollback'"), undefined);
    await publish(secondDraft, 500);
    const rolledBack = await request<InspectResponse>(`/${legacy.targetId}`, 200);
    assert.equal(rolledBack.history.filter(({ action }) => action === "provider_registry.published").length, 1);
    assert.deepEqual(rolledBack.revisions.map(({ revision }) => revision), [1]);
    assert.equal((await discoverPublishedProviderCandidates(db, select, directory)).find(({ targetId }) => targetId === legacy.targetId)?.revisionId, revisionId);
    await db.execute("DROP TRIGGER fail_synthetic_registry_audit ON audit_logs");
    const second = await publish<{ revision: number }>(secondDraft, 201);
    assert.equal(second.revision, 2);
    assert.deepEqual((await discoverPublishedProviderCandidates(db, select, directory)).map(({ providerId }) => providerId), [alternate.providerId]);
    const inspected = await request<InspectResponse>(`/${legacy.targetId}`, 200);
    assert.deepEqual(inspected.revisions.map(({ revision }) => revision), [2, 1]);
    assert.equal(inspected.history.filter(({ action }) => action === "provider_registry.published").length, 2);
    assert.deepEqual(inspected.revisions[0].changedFields, ["operations"]);
    assert.equal(inspected.revisions[0].reason, "configuration");
    assert.equal(inspected.revisions[0].previousRevisionId, revisionId);
    const publishedActor = inspected.history.find(({ entity_id }) => entity_id === revisionId)?.actor_id;
    const erasedAdmin = publishedActor === firstAdmin.user.id ? firstAdmin : secondAdmin;
    assert.equal(publishedActor, erasedAdmin.user.id);
    const { request: deletion } = await createPrivacyDeletionRequest(db, {
      userId: erasedAdmin.user.id, phoneNumber: erasedAdmin.user.phoneNumber,
    });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: (erasedAdmin === firstAdmin ? secondAdmin : firstAdmin).user.id },
      requestId: deletion.id, status: "completed", notes: "Synthetic registry staff erasure.",
      executionEnabled: true, uploadStorage: createUploadStorageFromEnv({ ...env, PRIVATE_UPLOAD_DIR: previousMigrations } as RuntimeEnv),
    });
    assert.equal(completed.status, "completed", JSON.stringify((await privacyFulfilmentTasksForRequest(db, deletion.id))
      .map(({ category, status, reasonCode }) => ({ category, status, reasonCode }))));
    const remainingCookie = (erasedAdmin === firstAdmin ? secondAdmin : firstAdmin).cookie;
    const afterErasure = await request<InspectResponse>(`/${legacy.targetId}`, 200, { cookie: remainingCookie });
    assert.deepEqual(afterErasure.revisions, inspected.revisions);
    assert.notEqual(afterErasure.history.find(({ entity_id }) => entity_id === revisionId)?.actor_id, erasedAdmin.user.id);
    assert.deepEqual(await request(`/${legacy.targetId}/export?revision=${revisionId}`, 200, { cookie: remainingCookie }), old);
    assert.deepEqual(await resolveProviderTargetForConnection(db, actor), legacy);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM neo_provider_definitions"))?.count, 2);
    const dnsManifest = { ...manifest, endpoints: [{ key: "api", origin: "https://synthetic.example" }] };
    let addresses = ["8.8.8.8"];
    const dnsRegistry = createProviderRegistry(db, "test", { ...directory, lookup: async () => addresses });
    const operator = { cookie: remainingCookie, secret: env.AUTH_SESSION_SECRET };
    const dnsDraft = await dnsRegistry.saveDraft(operator, {
      manifest: dnsManifest, source: "direct", reason: "configuration", expectedGeneration: secondDraft.generation + 1,
    });
    assert.ok(dnsDraft.digest);
    addresses = ["10.0.0.1"];
    await assert.rejects(dnsRegistry.publish(operator, {
      targetId: dnsDraft.targetId, expectedGeneration: dnsDraft.generation, expectedDigest: dnsDraft.digest, reason: "configuration",
    }), { field: "manifest.endpoints.0.origin" });
    const changedOrigin = await request<InspectResponse>(`/${legacy.targetId}`, 200, { cookie: remainingCookie });
    assert.equal(changedOrigin.revisions.length, 2);
    assert.deepEqual(changedOrigin.originChanges, [{ key: "api", from: "https://8.8.8.8", to: "https://synthetic.example" }]);

    const nextWebhookSecret = randomBytes(32).toString("hex");
    await t.test("connection refuses unpublished targets and clears an unconfigured link", async () => {
      const unpublished = await createProviderRegistry(db, "test", directory).saveDraft(operator, {
        manifest: { ...manifest, targetKey: "unpublished-fixture", auth: { profile: "none", scopes: [] },
          operations: [{ ...manifest.operations[0], scopes: [] }] },
        source: "direct", reason: "configuration", expectedGeneration: 0,
      });
      const unpublishedConnections = createNeoExternalConnections(db, { encryptionKey, fixtures: [
        { ...binding, workspaceId: workspace.id, registryTargetId: unpublished.targetId, scopes: ["calendar.read"],
          credentialDigest, outcome: "awaiting_receipt" },
      ] });
      const reauthorize = {
        ...binding, scopes: ["calendar.read"], consented: true,
        credentials: { ...credentials, webhookSecret: nextWebhookSecret }, reauthorizeConnectionId: connection.id,
      };
      await assert.rejects(unpublishedConnections.connect(legacyActor, reauthorize), { code: "blocked" });
      assert.deepEqual(await resolveProviderTargetForConnection(db, actor), legacy);
      await externalConnections.connect(legacyActor, reauthorize);
      assert.equal(await resolveProviderTargetForConnection(db, actor), undefined);
    });

    const audit = await db.query(`SELECT * FROM audit_logs WHERE entity_id = $1
      OR entity_id IN (SELECT id FROM neo_provider_revisions WHERE target_id = $1)`, [legacy.targetId]);
    assert.equal(audit.filter((row) => row.action === "provider_registry.published").length, 2);
    assert.ok(logs.some((line) => line.includes('"event":"http.request"')));
    const outputs = {
      "Registry HTTP": { "operator JSON responses": responses, "refusal and failure responses": errors },
      "Registry history": { "persisted audit rows": audit },
      "Registry discovery and legacy link": { "published candidate": discovered, "tenant-scoped connection link": legacy },
      "Registry logs": { "observability writer": logs },
    };
    const markers = [credentialRef, secret, pastedCredential, credentials.token, credentials.webhookSecret, newWebhookSecret, nextWebhookSecret, binding.targetRef, foreignBinding.targetRef,
      credentialDigest, legacyRow.credential_ciphertext, encryptionKey.toString("hex"), encryptionKey.toString("base64"),
      "SELECT synthetic_fixture", "function fixture() {}"];
    for (const [sink, paths] of Object.entries(outputs)) {
      for (const [path, value] of Object.entries(paths)) {
        const serialized = JSON.stringify(value);
        assert.ok(markers.every((marker) => !serialized.includes(marker)), `${sink} (${path}) exposed synthetic credential material`);
      }
    }
    const certification = await readFile(new URL("../../../docs/PROVIDER_CERTIFICATION.md", import.meta.url), "utf8");
    const table = certification.split("### Provider registry credential coverage\n")[1]?.split(/^#{2,3} /m)[0] ?? "";
    const documented = table.split("\n").filter((line) => line.trimStart().startsWith("|")).slice(2)
      .map((line) => line.split("|").slice(1, 3).map((cell) => cell.trim()));
    assert.deepEqual(documented, Object.entries(outputs).map(([sink, paths]) =>
      [sink, Object.keys(paths).map((path) => `\`${path}\``).join(", ")]));
  } finally {
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await peer?.close();
    await db.close();
    await rm(previousMigrations, { recursive: true, force: true });
  }
});
