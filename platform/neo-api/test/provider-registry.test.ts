import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { HOMES_TOOL_REGISTRATION } from "../src/homes/homes-domain";
import { createNeoExternalConnections } from "../src/neo-core/external-connections";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { providerRegistryRules } from "../src/neo-core/provider-registry-rules";
import {
  createProviderRegistry, discoverPublishedProviderCandidates, loadPublishedProviderRevision, resolveProviderTargetForConnection,
} from "../src/neo-core/provider-registry";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability } from "../src/shared/observability";

type DraftResponse = { generation: number; digest: string; credentialBound: boolean; manifest: ProviderManifest };
type InspectResponse = {
  revisions: { revision: number }[];
  history: { action: string; after_snapshot: string }[];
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
    key: "read", capability: { name: "homes.request_listing_location", version: HOMES_TOOL_REGISTRATION.registryVersion },
    endpoint: "api", scopes: ["calendar.read"], policyRef: "homes.public_homes_entry", enabled: true,
    rename: [{ from: "provider_name", to: "name" }],
  }],
  tariff: "unknown", limits: { requestsPerMinute: 30, timeoutMs: 2000 },
};

test("provider registry authenticates staff, preserves legacy grants, publishes exactly once and exports safely", async () => {
  const db = openTestDatabase();
  const logs: string[] = [];
  const server = createAppServer({ db, env, observability: createObservability({ write: (line) => logs.push(line) }) });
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
    const binding = { provider: manifest.providerKey, targetRef: manifest.targetKey };
    const externalConnections = createNeoExternalConnections(db, { encryptionKey, fixtures: [
      { ...binding, workspaceId: workspace.id, scopes: ["calendar.read"], credentialDigest, outcome: "awaiting_receipt" },
    ] });
    const connection = await externalConnections.connect(legacyActor, {
      ...binding, scopes: ["calendar.read"], consented: true, credentials,
    });
    const actor = { ...legacyActor, connectionId: connection.id };
    const legacyRow = await db.queryOne<{ status: string; generation: number; credential_ciphertext: string }>(
      "SELECT status, generation, credential_ciphertext FROM neo_external_connections WHERE id = $1", [connection.id]);
    assert.ok(legacyRow?.credential_ciphertext);
    assert.ok(!legacyRow.credential_ciphertext.includes(credentials.token));
    await runMigrations(db);
    assert.match((await db.queryOne<{ server_version: string }>("SHOW server_version"))!.server_version, /^17\./);

    const legacy = await resolveProviderTargetForConnection(db, actor);
    assert.ok(legacy);
    const otherActor = { actorUserId: external.id, workspaceId: foreign.id };
    const foreignLookup = await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: connection.id });
    const missingLookup = await resolveProviderTargetForConnection(db, { ...otherActor, connectionId: randomUUID() });
    assert.equal(foreignLookup, undefined);
    assert.equal(foreignLookup, missingLookup);
    await assert.rejects(resolveProviderTargetForConnection(db, { ...actor, actorUserId: external.id }));

    const staffCookie = async (phone: string, role: "ops_admin" | "super_admin") => {
      await createUser(db, { phoneNumber: phone, roles: [role] });
      const challenge = await createAdminAuthChallenge(db, phone);
      return adminSessionCookie(await verifyAdminAuthChallenge(db, challenge.token), env.AUTH_SESSION_SECRET).split(";")[0];
    };
    const cookie = await staffCookie("+2348050000003", "super_admin");
    const competingCookie = await staffCookie("+2348050000004", "super_admin");
    const opsCookie = await staffCookie("+2348050000005", "ops_admin");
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
    assert.deepEqual(targets, [{ ...legacy, providerKey: manifest.providerKey, targetKey: manifest.targetKey, generation: 0 }]);
    const select = { environment: "test", region: "NG", currency: "NGN", capability: manifest.operations[0].capability } as const;
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);

    const secret = randomBytes(40).toString("hex");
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
    assert.equal((await request<InspectResponse>(`/${legacy.targetId}`, 200)).history.length, 0);

    const save = (candidate: unknown, expectedGeneration: number, source = "direct", status = 200) =>
      request<DraftResponse>("/draft", status, { body: { csrfToken, source, manifest: candidate, expectedGeneration, reason: "configuration" } });
    const imported = await save({ ...manifest, auth: { profile: "oauth2", scopes: ["calendar.read"] } }, 0, "import");
    const publish = <T = unknown>(draft: DraftResponse, status: number) => request<T>(`/${legacy.targetId}/publish`, status, {
      body: { csrfToken, reason: "configuration", expectedGeneration: draft.generation, expectedDigest: draft.digest },
    });
    assert.equal((await publish<ErrorResponse>(imported, 400)).field, "manifest.auth.credentialRef");
    const draft = await save(manifest, imported.generation);
    assert.equal(draft.credentialBound, true);
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);
    assert.deepEqual(await save(await request(`/${legacy.targetId}/export`, 200), 0, "import"), draft);

    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    const contender = createProviderRegistry(peer, "test");
    const publisher = createProviderRegistry(db, "test");
    const input = { targetId: legacy.targetId, expectedGeneration: draft.generation, expectedDigest: draft.digest, reason: "configuration" } as const;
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
    await assert.rejects(db.execute("UPDATE neo_provider_revisions SET revision = 99 WHERE id = $1", [revisionId]), { code: "55000" });
    await assert.rejects(db.execute("DELETE FROM neo_provider_revisions WHERE id = $1", [revisionId]), { code: "55000" });
    await assert.rejects(db.execute("TRUNCATE neo_provider_revisions"), { code: "55000" });

    const [discovered] = await discoverPublishedProviderCandidates(db, select);
    assert.equal(discovered.revisionId, revisionId);
    assert.equal(discovered.providerId, legacy.providerId);
    for (const mismatch of [{ environment: "local" }, { region: "US" }, { currency: "USD" },
      { capability: { ...select.capability, version: "neo-homes-tools-v999" } }] as const) {
      assert.deepEqual(await discoverPublishedProviderCandidates(db, { ...select, ...mismatch }), []);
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
      WHEN (NEW.action = 'provider_registry.published') EXECUTE FUNCTION fail_synthetic_registry_audit();`);
    await publish(secondDraft, 500);
    const rolledBack = await request<InspectResponse>(`/${legacy.targetId}`, 200);
    assert.equal(rolledBack.history.filter(({ action }) => action === "provider_registry.published").length, 1);
    assert.deepEqual(rolledBack.revisions.map(({ revision }) => revision), [1]);
    assert.equal((await discoverPublishedProviderCandidates(db, select))[0].revisionId, revisionId);
    await db.execute("DROP TRIGGER fail_synthetic_registry_audit ON audit_logs");
    const second = await publish<{ revision: number }>(secondDraft, 201);
    assert.equal(second.revision, 2);
    assert.deepEqual(await discoverPublishedProviderCandidates(db, select), []);
    const inspected = await request<InspectResponse>(`/${legacy.targetId}`, 200);
    assert.deepEqual(inspected.revisions.map(({ revision }) => revision), [2, 1]);
    assert.equal(inspected.history.filter(({ action }) => action === "provider_registry.published").length, 2);
    assert.deepEqual(JSON.parse(inspected.history.at(-1)!.after_snapshot).fields, ["operations"]);
    assert.deepEqual(await request(`/${legacy.targetId}/export?revision=${revisionId}`, 200), old);
    assert.deepEqual(await resolveProviderTargetForConnection(db, actor), legacy);
    assert.deepEqual(await db.queryOne("SELECT status, generation, credential_ciphertext FROM neo_external_connections WHERE id = $1", [actor.connectionId]),
      legacyRow);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM neo_provider_definitions"))?.count, 1);
    const dnsManifest = { ...manifest, endpoints: [{ key: "api", origin: "https://synthetic.example" }] };
    let addresses = ["8.8.8.8"];
    const dnsRegistry = createProviderRegistry(db, "test", { ...providerRegistryRules, lookup: async () => addresses });
    const operator = { cookie, secret: env.AUTH_SESSION_SECRET };
    const dnsDraft = await dnsRegistry.saveDraft(operator, {
      manifest: dnsManifest, source: "direct", reason: "configuration", expectedGeneration: secondDraft.generation + 1,
    });
    assert.ok(dnsDraft.digest);
    addresses = ["10.0.0.1"];
    await assert.rejects(dnsRegistry.publish(operator, {
      targetId: dnsDraft.targetId, expectedGeneration: dnsDraft.generation, expectedDigest: dnsDraft.digest, reason: "configuration",
    }), { field: "manifest.endpoints.0.origin" });
    assert.equal((await request<InspectResponse>(`/${legacy.targetId}`, 200)).revisions.length, 2);

    const audit = await db.query("SELECT * FROM audit_logs WHERE entity_type = 'neo_provider_target' AND entity_id = $1", [legacy.targetId]);
    assert.equal(audit.filter((row) => row.action === "provider_registry.published").length, 2);
    assert.ok(logs.some((line) => line.includes('"event":"http.request"')));
    const outputs = {
      "Registry HTTP": { "operator JSON responses": responses, "refusal and failure responses": errors },
      "Registry history": { "persisted audit rows": audit },
      "Registry discovery and legacy link": { "published candidate": discovered, "tenant-scoped connection link": legacy },
      "Registry logs": { "observability writer": logs },
    };
    const markers = [credentialRef, secret, credentials.token, credentials.webhookSecret,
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
