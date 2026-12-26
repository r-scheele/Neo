import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import type { ProviderManifest, ProviderManifestRules } from "../src/neo-core/provider-manifest";
import { createProviderRegistry } from "../src/neo-core/provider-registry";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";

const secret = "synthetic-provider-publish-session-secret";
const addresses = ["8.8.8.8"];
const directory: ProviderManifestRules = {
  resolveCapability: ({ id, version }) => id === "homes.request_listing_location" && version === "neo-location-v1"
    ? { policyVersion: "neo-location-policy-v1" } : undefined,
  nativeSupports: () => false,
  lookup: async () => addresses,
};
const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "synthetic-publish",
  targetKey: "sandbox", environment: "test", adapter: { kind: "declarative" },
  regions: ["NG"], currencies: ["NGN"], auth: { profile: "none", scopes: [] },
  endpoints: [{ key: "api", origin: "https://synthetic.example" }],
  operations: [{
    key: "read", capability: { id: "homes.request_listing_location", version: "neo-location-v1" },
    endpoint: "api", scopes: [], policyRef: "neo-location-policy-v1", enabled: true, rename: [],
  }],
  tariff: "unknown", limits: { requestsPerMinute: 30, timeoutMs: 1000 },
};

let db: AppDatabase;
let schema: string;
let primary: Awaited<ReturnType<typeof createOperator>>;
let secondary: Awaited<ReturnType<typeof createOperator>>;

async function createOperator(phone: string) {
  await createUser(db, { phoneNumber: phone, roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
  return { cookie: adminSessionCookie(session, secret).split(";")[0], secret, sessionId: session.id };
}

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  primary = await createOperator("+2348050000101");
  secondary = await createOperator("+2348050000102");
});

after(async () => { await db?.close(); });

async function preparePublish(targetKey: string) {
  const registry = createProviderRegistry(db, "test", directory);
  const candidate = { ...manifest, targetKey };
  const draft = await registry.saveDraft(primary, {
    manifest: candidate, source: "direct", reason: "configuration", expectedGeneration: 0,
  });
  assert.ok(draft.digest);
  const input = { targetId: draft.targetId, expectedGeneration: draft.generation, expectedDigest: draft.digest, reason: "configuration" } as const;
  return { registry, candidate, draft, input };
}

test("publish rejects a wrong reviewed digest before DNS", async () => {
  const { input, registry } = await preparePublish("wrong-digest");
  let checks = 0;
  const publisher = createProviderRegistry(db, "test", { ...directory, lookup: async () => { checks++; return addresses; } });
  await assert.rejects(publisher.publish(primary, { ...input, expectedDigest: "0".repeat(64) }), { code: "conflict" });
  assert.equal(checks, 0);
  assert.deepEqual((await registry.inspect(primary, input.targetId)).revisions, []);
});

test("publish rejects a draft replaced during DNS", async () => {
  const { candidate, draft, input, registry } = await preparePublish("replaced");
  const publisher = createProviderRegistry(db, "test", { ...directory, lookup: async () => {
    await registry.saveDraft(secondary, {
      manifest: { ...candidate, sourceVersion: "2" }, source: "direct", reason: "configuration", expectedGeneration: draft.generation,
    });
    return addresses;
  } });
  await assert.rejects(publisher.publish(primary, input), { code: "conflict" });
  const current = await registry.inspect(primary, input.targetId);
  assert.equal(current.draft.manifest?.sourceVersion, "2");
  assert.deepEqual(current.revisions, []);
});

test("publish rejects a session revoked during DNS", async () => {
  const { input, registry } = await preparePublish("revoked");
  const revoked = await createOperator("+2348050000103");
  const publisher = createProviderRegistry(db, "test", { ...directory, lookup: async () => {
    await db.execute("UPDATE admin_sessions SET revoked_at = $2 WHERE id = $1", [revoked.sessionId, new Date().toISOString()]);
    return addresses;
  } });
  await assert.rejects(publisher.publish(revoked, input), { code: "forbidden" });
  assert.deepEqual((await registry.inspect(primary, input.targetId)).revisions, []);
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

test("competing publishers receive a winner and a conflict instead of a database error", async () => {
  const { input, registry } = await preparePublish("race");
  const options = { schema, dropSchemaOnClose: false } as const;
  const peer = openDatabase(testPostgresDatabaseUrl(), options);
  const locker = openDatabase(testPostgresDatabaseUrl(), options);
  const bothInDns = gate();
  const continuePublish = gate();
  let arrivals = 0;
  const rules = { ...directory, lookup: async () => {
    if (++arrivals === 2) bothInDns.open();
    await continuePublish.wait;
    return addresses;
  } };
  const results = Promise.allSettled([
    createProviderRegistry(db, "test", rules).publish(primary, input),
    createProviderRegistry(peer, "test", rules).publish(secondary, input),
  ]);
  try {
    await locker.transaction(async (tx) => {
      // Pause inserts while PostgreSQL shows both publishers waiting on this target or the revision table.
      // Without the target row lock, both read the same latest revision before either insert can proceed.
      await tx.execute("LOCK TABLE neo_provider_revisions IN SHARE MODE");
      const ready = await Promise.race([bothInDns.wait.then(() => true), setTimeout(10000, false, { ref: false })]);
      assert.ok(ready, "Both publishers must reach DNS");
      continuePublish.open();
      const deadline = Date.now() + 10000;
      while (true) {
        await tx.execute("SELECT pg_stat_clear_snapshot()");
        const { count } = (await tx.queryOne<{ count: number }>(`
          SELECT count(DISTINCT activity.pid)::int AS count
          FROM pg_stat_activity activity JOIN pg_locks lock ON lock.pid = activity.pid
          WHERE lock.relation = 'neo_provider_targets'::regclass AND activity.wait_event_type = 'Lock'
            AND (activity.query LIKE 'INSERT INTO neo_provider_revisions%'
              OR activity.query LIKE 'SELECT * FROM neo_provider_targets WHERE id%')`))!;
        if (count === 2) break;
        assert.ok(Date.now() < deadline, "Both publishers must reach the PostgreSQL lock boundary");
        await setTimeout(20);
      }
    });
    const settled = await results;
    assert.equal(settled.filter(({ status }) => status === "fulfilled").length, 1);
    const loser = settled.find(({ status }) => status === "rejected");
    assert.ok(loser?.status === "rejected");
    assert.equal(loser.reason.code, "conflict", "The losing publisher should receive a registry conflict");
    assert.equal((await registry.inspect(primary, input.targetId)).revisions.length, 1);
  } finally {
    continuePublish.open();
    await results;
    await peer.close();
    await locker.close();
  }
});

test("a staging registry cannot inspect, export or publish a test target", async () => {
  const { input, registry } = await preparePublish("deployment");
  const published = await registry.publish(primary, input);
  const staging = createProviderRegistry(db, "staging", directory);
  await assert.rejects(staging.inspect(primary, input.targetId), { code: "not_found" });
  await assert.rejects(staging.exportManifest(primary, input.targetId), { code: "not_found" });
  await assert.rejects(staging.exportManifest(primary, input.targetId, published.revisionId), { code: "not_found" });
  await assert.rejects(staging.publish(primary, { ...input, expectedGeneration: published.generation }), { code: "not_found" });
});
