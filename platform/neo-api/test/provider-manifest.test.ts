import assert from "node:assert/strict";
import test from "node:test";
import { ProviderManifestError, validateProviderManifest, type ProviderManifest } from "../src/neo-core/provider-manifest";
import { providerRegistryRules, resolvePinnedProviderCapability } from "../src/neo-core/provider-registry-rules";


const fixture: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1",
  providerKey: "synthetic-provider", targetKey: "fixture", environment: "test",
  adapter: { kind: "declarative" }, regions: ["NG"], currencies: ["NGN"],
  auth: { profile: "oauth2", scopes: ["calendar.read"], credentialRef: "operator-secret/test/synthetic-provider/fixture/v1" },
  endpoints: [{ key: "api", origin: "https://synthetic.example" }],
  operations: [{
    key: "read", capability: { id: "homes.request_listing_location", version: "neo-location-v1" },
    endpoint: "api", scopes: ["calendar.read"], policyRef: "neo-location-policy-v1",
    enabled: true, rename: [{ from: "source", to: "destination" }],
  }],
  tariff: "unknown", limits: { requestsPerMinute: 30, timeoutMs: 2000 },
};

const contractRules = {
  ...providerRegistryRules,
  resolveCapability: ({ id, version }: ProviderManifest["operations"][number]["capability"]) =>
    id === "homes.request_listing_location" && version === "neo-location-v1"
      ? { policyVersion: "neo-location-policy-v1" as const } : undefined,
};

test("manifest rejects unsupported data with field errors before DNS", async () => {
  let lookups = 0;
  const rules = { ...contractRules, lookup: async () => { lookups++; return ["8.8.8.8"]; } };
  const cases: [unknown, string][] = [
    [{ ...fixture, auth: { ...fixture.auth, credentialRef: "synthetic-secret" } }, "manifest.auth.credentialRef"],
    [{ ...fixture, currencies: ["ZZZ"] }, "manifest.currencies.0"],
    [{ ...fixture, regions: ["ZZ"] }, "manifest.regions.0"],
    [{ ...fixture, operations: [{ ...fixture.operations[0], scopes: ["calendar.write"] }] }, "manifest.operations.0.scopes"],
    [{ ...fixture, operations: [{ ...fixture.operations[0], capability: { ...fixture.operations[0].capability, version: "neo-homes-tools-v999" } }] }, "manifest.operations.0.capability.version"],
    [{ ...fixture, operations: [{ ...fixture.operations[0], rename: [{ from: "fixture", to: "{{value}}" }] }] }, "manifest.operations.0.rename.0.to"],
    [{ ...fixture, adapter: { kind: "native", id: "unreviewed-adapter-v1" } }, "manifest.operations.0.key"],
    ...["http://synthetic.example", "https://user:token@synthetic.example", "https://synthetic.example/?token=fixture",
      "https://localhost", "https://metadata.google.internal", "https://127.0.0.1", "https://10.0.0.1", "https://169.254.169.254",
      "https://[::1]", "https://[fe80::1]", "https://[::ffff:127.0.0.1]"].map((origin): [unknown, string] =>
      [{ ...fixture, endpoints: [{ key: "api", origin }] }, "manifest.endpoints.0.origin"]),
  ];
  for (const [manifest, field] of cases) {
    await assert.rejects(validateProviderManifest(manifest, rules), { field });
  }
  assert.equal(lookups, 0);
  await assert.rejects(validateProviderManifest(fixture, rules, { environment: "production" }), { field: "manifest.environment" });
  assert.equal(lookups, 0);
  await assert.rejects(validateProviderManifest(fixture, providerRegistryRules), { field: "manifest.operations.0.capability.version" });
  assert.deepEqual(await validateProviderManifest(fixture, rules), fixture);
  assert.equal(lookups, 1);
});

test("manifest requires every resolved address to be public and fails closed on DNS error", async () => {
  for (const results of [[], ["8.8.8.8", "192.168.1.1"], ["2606:4700:4700::1111", "fc00::1"], ["8.8.8.8", "168.63.129.16"]]) {
    await assert.rejects(validateProviderManifest(fixture, { ...contractRules, lookup: async () => results }),
      { field: "manifest.endpoints.0.origin" });
  }
  await assert.rejects(validateProviderManifest(fixture, {
    ...contractRules, lookup: async () => { throw new Error("synthetic lookup failure"); },
  }), { field: "manifest.endpoints.0.origin" });
  await validateProviderManifest(fixture, {
    ...contractRules, lookup: async () => ["8.8.8.8", "2606:4700:4700::1111"],
  });
});

const specialUseAddresses = [
  ["192.31.196.1", "192.31.196.1"],
  ["192.52.193.1", "192.52.193.1"],
  ["192.175.48.1", "192.175.48.1"],
  ["2620:4f:8000::1", "[2620:4f:8000::1]"],
] as const;

test("manifest refuses the shared special-use ranges", async (t) => {
  for (const [address, host] of specialUseAddresses) {
    await t.test(address, async () => {
      const rules = { ...contractRules, lookup: async () => ["8.8.8.8", address] };
      await assert.rejects(validateProviderManifest(fixture, rules), { field: "manifest.endpoints.0.origin" });
      await assert.rejects(validateProviderManifest({
        ...fixture, endpoints: [{ key: "api", origin: `https://${host}:8443` }],
      }, rules), { field: "manifest.endpoints.0.origin" });
    });
  }
});

test("manifest allows custom HTTPS ports and public IP literals", async () => {
  const rules = { ...contractRules, lookup: async () => ["8.8.8.8"] };
  await validateProviderManifest({
    ...fixture, endpoints: [{ key: "api", origin: "https://synthetic.example:8443" }],
  }, rules);
  for (const origin of ["https://8.8.8.8:8443", "https://[2606:4700:4700::1111]:8443"]) {
    await validateProviderManifest({ ...fixture, endpoints: [{ key: "api", origin }] }, {
      ...rules, lookup: () => assert.fail("Public literals do not require DNS"),
    });
  }
});

test("manifest refuses credential-shaped identifiers without echoing their value", async () => {
  const key = "ghp_synthetic_fixture";
  const qualified = `homes.${key}`;
  const version = `${key}-v1`;
  const operation = fixture.operations[0];
  const cases: [unknown, string, string][] = [
    [{ ...fixture, providerKey: "sk_live_synthetic_fixture" }, "manifest.providerKey", "sk_live_synthetic_fixture"],
    [{ ...fixture, targetKey: key }, "manifest.targetKey", key],
    [{ ...fixture, adapter: { kind: "native", id: version } }, "manifest.adapter.id", version],
    [{ ...fixture, auth: { ...fixture.auth, scopes: [key] } }, "manifest.auth.scopes.0", key],
    [{ ...fixture, endpoints: [{ ...fixture.endpoints[0], key }] }, "manifest.endpoints.0.key", key],
    ...([
      [{ key }, "key", key], [{ endpoint: key }, "endpoint", key], [{ scopes: [key] }, "scopes.0", key],
      [{ capability: { ...operation.capability, id: qualified } }, "capability.id", qualified],
      [{ capability: { ...operation.capability, version } }, "capability.version", version],
      [{ policyRef: version }, "policyRef", version],
      [{ rename: [{ from: key, to: "name" }] }, "rename.0.from", key],
      [{ rename: [{ from: "name", to: key }] }, "rename.0.to", key],
    ] as const).map(([fields, field, value]): [unknown, string, string] =>
      [{ ...fixture, operations: [{ ...operation, ...fields }] }, `manifest.operations.0.${field}`, value]),
  ];
  for (const [manifest, field, value] of cases) {
    await assert.rejects(validateProviderManifest(manifest, contractRules), (error) => {
      assert.ok(error instanceof ProviderManifestError);
      assert.equal(error.field, field);
      assert.equal(error.message, "Use an identifier without credential material.");
      assert.ok(!error.message.includes(value));
      return true;
    });
  }
});

test("pinned resolver translates only a missing #499 contract", async () => {
  class ContractNotFound extends Error {}
  const unexpected = new Error("Synthetic directory error");
  unexpected.name = "CapabilityContractNotFoundError";
  const capability = fixture.operations[0].capability;
  const resolveCapability = resolvePinnedProviderCapability({
    pinned(reference) {
      if (reference.version === "neo-location-v999") throw new ContractNotFound();
      if (reference.version === "neo-location-v998") throw unexpected;
      return { policyVersion: "neo-location-policy-v1" };
    },
  }, ContractNotFound);
  const rules = { ...contractRules, resolveCapability, lookup: async () => ["8.8.8.8"] };
  assert.deepEqual(await validateProviderManifest(fixture, rules), fixture);
  assert.equal(resolveCapability({ ...capability, version: "neo-location-v999" }), undefined);
  await assert.rejects(validateProviderManifest({ ...fixture, operations: [{
    ...fixture.operations[0], capability: { ...capability, version: "neo-location-v999" },
  }] }, rules), { field: "manifest.operations.0.capability.version" });
  assert.throws(() => resolveCapability({ ...capability, version: "neo-location-v998" }), (error) => error === unexpected);
});
