import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { verifyProviderCapabilityConformance } from "../src/shared/platform/domain-capability-conformance";
import {
  capabilityReference, createProviderCapabilityDirectory, decodeCapabilityAddress, decodeCapabilityMoney,
  decodeCapabilityQuote, decodeCapabilityTime, defineProviderCapability, projectProviderCapabilityTools,
  type CapabilityMoney, type CapabilityQuote,
} from "../src/shared/platform/domain-capability-contract";
import {
  bindProviderCapability, type CapabilityRequest, type ProviderCapabilityReply,
} from "../src/shared/platform/domain-capability-provider";
import { compileDomainToolPlan, resolveDomainToolAlias } from "../src/shared/platform/domain-tools";

const start = "2026-12-22T09:00:00.000Z";
const expiry = "2026-12-22T09:05:00.000Z";
const quoteContract = defineProviderCapability({
  id: "synthetic-delivery.quote", version: "synthetic-delivery-v1", resultSchemaVersion: "delivery-quote-v1",
  effect: "read", permissions: ["delivery.quote"], policyVersion: "synthetic-delivery-policy-v1",
  input: capabilityReference, output: decodeCapabilityQuote,
});
// Approval tokens use the existing domain grammar, including a hyphen in the domain.
const pay = defineProviderCapability({
  ...quoteContract, id: "synthetic-delivery.book", effect: "financial", permissions: ["delivery.book"], output: decodeCapabilityMoney,
});

test("canonical values reject malformed currency, dates and time zones, and preserve unavailable facts", () => {
  assert.deepEqual(decodeCapabilityAddress({
    addressRef: { status: "unknown", value: "private synthetic address" }, coverage: { status: "unsupported" },
  }), { addressRef: { status: "unknown" }, coverage: { status: "unsupported" } });
  assert.deepEqual(decodeCapabilityTime({ instant: start, timeZone: "Africa/Lagos" }), { instant: start, timeZone: "Africa/Lagos" });
  assert.throws(() => decodeCapabilityTime({ instant: start, timeZone: "Lagos" }));
  assert.throws(() => decodeCapabilityTime({ instant: "2026-02-31T09:00:00.000Z", timeZone: "Africa/Lagos" }));
  assert.throws(() => decodeCapabilityMoney({ amountMinor: 100, currency: "ZZZ" }));
  assert.throws(() => decodeCapabilityMoney({ amountMinor: 2 ** 53, currency: "NGN" }));
  assert.throws(() => decodeCapabilityQuote({
    total: { status: "unknown" }, expiresAt: start, freshnessMs: 300_000,
    evidence: { targetId: "fixture", revision: "r1", reference: "q1", observedAt: start },
  }));
});

test("qualified aliases compile with both versions and duplicate contract versions are refused", () => {
  const next = defineProviderCapability({
    ...quoteContract, version: "synthetic-delivery-v2", resultSchemaVersion: "delivery-quote-v2", output: decodeCapabilityMoney,
  });
  const registration = {
    domain: "synthetic-delivery", adapterVersion: "delivery-adapter-v1", registryVersion: "delivery-tools-v1",
    aliases: { "synthetic-delivery.price": "quote" },
  } as const;
  const oldTools = projectProviderCapabilityTools(registration, [quoteContract, pay]);
  const newTools = projectProviderCapabilityTools(registration, [next, pay]);
  const directory = createProviderCapabilityDirectory([quoteContract, next]);
  for (const tools of [oldTools, newTools]) {
    assert.equal(resolveDomainToolAlias(tools, "synthetic-delivery.quote", { allowLegacyUnqualified: false }), "quote");
    const alias = resolveDomainToolAlias(tools, "synthetic-delivery.price", { allowLegacyUnqualified: false });
    assert.equal(compileDomainToolPlan(tools, [alias])[0].kind, "read");
    assert.equal(compileDomainToolPlan(tools, ["book"])[0].confirmation, "exact_action_digest");
    assert.equal(directory.resolve(tools, { id: "synthetic-delivery.price", version: quoteContract.version }), quoteContract);
    assert.equal(directory.resolve(tools, next), next);
  }
  assert.throws(() => createProviderCapabilityDirectory([quoteContract, { ...quoteContract, output: decodeCapabilityMoney }]));
  assert.throws(() => directory.resolve(newTools, { id: next.id, version: "synthetic-delivery-v99" }), { code: "unsupported" });
  assert.throws(() => projectProviderCapabilityTools({ ...registration, aliases: { "synthetic-delivery.quote": "book" } }, [next, pay]));
});

const syntheticAdapters = [
  {
    targetId: "synthetic-lagos", expectedTotal: { amountMinor: 125_000, currency: "NGN" },
    quote: { kobo: 125_000, currency: "NGN" }, error: { statusCode: 429, detail: "synthetic private response" },
    map: (reply: { kobo: number; currency: string }) => ({ amountMinor: reply.kobo, currency: reply.currency }),
    rateLimited: (error: unknown) => (error as { statusCode?: number }).statusCode === 429,
  },
  {
    targetId: "synthetic-tokyo", expectedTotal: { amountMinor: 1_250, currency: "JPY" },
    quote: { yen: 1_250, iso: "JPY" }, error: { error: { type: "THROTTLED", payload: "synthetic private response" } },
    map: (reply: { yen: number; iso: string }) => ({ amountMinor: reply.yen, currency: reply.iso }),
    rateLimited: (error: unknown) => (error as { error?: { type: string } }).error?.type === "THROTTLED",
  },
] as const;

function mapSyntheticQuote(source: (typeof syntheticAdapters)[number]) {
  if (source.targetId === "synthetic-lagos") return source.map(source.quote);
  return source.map(source.quote);
}

for (const source of syntheticAdapters) {
  test(`${source.targetId} passes the common provider conformance kit`, async (t) => {
    const db = openTestDatabase();
    try {
      await runMigrations(db);
      const targetId = source.targetId;
      const quote: CapabilityQuote = {
        total: { status: "known", value: source.expectedTotal },
        evidence: { targetId, revision: "r1", reference: "quote-1", observedAt: start },
        expiresAt: expiry, freshnessMs: 60_000,
      };
      await verifyProviderCapabilityConformance({
        expectedQuote: quote,
        exercise: async (scenario) => {
          let calls = 0;
          let revoked = false;
          let time = start;
          const contract = ["quote", "wrong_units", "rate_limited"].includes(scenario) ? quoteContract : pay;
          const capability = bindProviderCapability<string, CapabilityMoney | CapabilityQuote>(db, contract, {
            contract, providerState: "test", targetId,
            invoke: async (intent): Promise<ProviderCapabilityReply> => {
              calls++;
              try {
                if (scenario === "rate_limited") throw source.error;
                if (scenario === "lost_reply") throw new Error("synthetic private response");
                if (scenario === "acknowledged") return { status: "dispatched", reference: "received-1" };
                if (scenario === "wrong_evidence") return {
                  status: "confirmed", output: source.expectedTotal,
                  receipt: { ...quote.evidence, targetId: "another-target", idempotencyKey: intent.idempotencyKey },
                };
                const money = mapSyntheticQuote(source);
                const total = scenario === "wrong_units" ? { ...money, amountMinor: 12.5 } : money;
                return { status: "read", output: { ...quote, total: { status: "known", value: total } } };
              } catch (error) {
                if (source.rateLimited(error)) return { status: "not_dispatched", code: "rate_limited" };
                throw error;
              }
            },
          }, async () => revoked ? "policy_denied" : "allowed", () => new Date(time));
          const key = `${source.targetId}:${scenario}`;
          const request: CapabilityRequest = {
            tenantId: "test-workspace", actorId: "test-actor", subjectId: "test-subject", sessionId: key,
            purpose: "synthetic-certification", revision: "r1", idempotencyKey: key, input: "order-1",
            ...(contract === pay ? { quote } : {}),
          };
          if (contract === quoteContract) return { result: await capability.execute(request), calls };
          const review = await capability.review(request, { summary: "Synthetic booking", expiresAt: expiry });
          assert.equal(review.status, "review");
          revoked = scenario === "revoked";
          if (scenario === "expired") time = expiry;
          const approval = { ...review, eventId: "synthetic-approval" };
          if (scenario === "acknowledged") {
            const currency = source.expectedTotal.currency === "NGN" ? "JPY" : "NGN";
            const changedQuote: CapabilityQuote = { ...quote, total: { status: "known", value: { ...source.expectedTotal, currency } } };
            assert.deepEqual(await capability.execute({ ...request, quote: changedQuote }, { approval }),
              { status: "failed", code: "policy_denied" });
            assert.equal(calls, 0);
          }
          const result = await capability.execute(request, { approval });
          if (result.status === "uncertain_outcome") {
            assert.deepEqual(await capability.execute(request, { approval }), result);
            assert.equal(result.targetId, targetId);
            assert.equal(result.idempotencyKey, key);
          }
          return { result, calls };
        },
      });
      t.diagnostic(JSON.stringify(quote));
    } finally {
      await db.close();
    }
  });
}
