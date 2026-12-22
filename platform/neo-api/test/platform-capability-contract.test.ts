import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import {
  verifyProviderCapabilityConformance, verifyProviderCapabilityScenario, type CapabilityScenario, type ObserveCapabilityInvoke,
} from "../src/shared/platform/domain-capability-conformance";
import {
  CapabilityContractNotFoundError, capabilityCurrencyExponent, capabilityReference, createProviderCapabilityDirectory, decodeCapabilityAddress, decodeCapabilityMoney,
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
  assert.throws(() => directory.pinned({ id: next.id, version: "synthetic-delivery-v99" }), CapabilityContractNotFoundError);
  assert.throws(() => directory.pinned({ id: "synthetic-delivery.price", version: next.version }), CapabilityContractNotFoundError);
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

type Fault = "major_units" | "unknown_zero" | "retry_after_send" | "ack_as_confirmed" | "foreign_receipt"
  | "raw_error" | "leak" | "write_during_read";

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
      const privateMarker = "synthetic private response";
      function fixture(fault?: Fault) {
        return {
          expectedQuote: quote, privateMarker,
          async exercise(scenario: CapabilityScenario, observeInvoke: ObserveCapabilityInvoke) {
            const transport = { reads: 0, writes: 0 };
            const getQuote = () => {
              transport.reads++;
              if (scenario === "rate_limited") throw source.error;
              return mapSyntheticQuote(source);
            };
            const book = () => {
              transport.writes++;
              if (scenario === "lost_reply") throw new Error(privateMarker);
              return "received-1";
            };
            let revoked = false;
            let time = start;
            const read = ["quote", "unknown_quote", "wrong_units", "rate_limited"].includes(scenario);
            const contract = !read ? pay : fault !== "leak" ? quoteContract : defineProviderCapability({
              ...quoteContract, output: (value) => ({ ...decodeCapabilityQuote(value), rawProviderDetail: privateMarker }),
            });
            const createAdapter = bindProviderCapability<string, CapabilityMoney | CapabilityQuote>;
            const adapterReply = async (intent: { idempotencyKey: string }): Promise<ProviderCapabilityReply> => {
                if (contract === pay) {
                  const reference = book();
                  if (fault === "retry_after_send") {
                    return { status: "not_dispatched", code: "retryable_pre_dispatch" };
                  }
                  if (fault === "ack_as_confirmed" || fault === "foreign_receipt") {
                    return {
                      status: "confirmed", output: source.expectedTotal,
                      receipt: {
                        ...quote.evidence, reference, targetId: fault === "foreign_receipt" ? "another-target" : targetId,
                        idempotencyKey: intent.idempotencyKey, connectionGeneration: 1,
                      },
                    };
                  }
                  return scenario === "wrong_evidence" ? { status: "uncertain", reference } : { status: "dispatched", reference };
                }
                if (fault === "write_during_read") book();
                try {
                  const money = getQuote();
                  const amountMinor = fault === "major_units"
                    ? money.amountMinor / 10 ** capabilityCurrencyExponent(money.currency)
                    : scenario === "wrong_units" ? 12.5 : money.amountMinor;
                  const total = scenario === "unknown_quote"
                    ? fault === "unknown_zero" ? { status: "known", value: { ...money, amountMinor: 0 } } : { status: "unknown" }
                    : { status: "known", value: { ...money, amountMinor } };
                  return { status: "read", output: { ...quote, total } };
                } catch (error) {
                  if (source.rateLimited(error)) {
                    if (fault === "raw_error") {
                      return { status: "not_dispatched", code: privateMarker } as unknown as ProviderCapabilityReply;
                    }
                    return { status: "not_dispatched", code: "rate_limited" };
                  }
                  throw error;
                }
            };
            const capability = createAdapter(db, contract, {
              contract, providerState: "test", targetId, connectionGeneration: 1, adapterVersion: "synthetic-adapter-v1",
              owner: "workspace", dispatchTimeoutMs: 60_000,
              invoke: observeInvoke(adapterReply),
            }, async () => revoked ? "policy_denied" : "allowed", {
              clock: () => new Date(time),
              verifyReceipt: async (intent, reference) => fault === "foreign_receipt" ? {
                ...quote.evidence, reference, outcome: "succeeded",
                idempotencyKey: intent.idempotencyKey, connectionGeneration: 1,
              } : undefined,
            });
            const key = `${targetId}:${scenario}:${fault ?? "valid"}`;
            const request: CapabilityRequest = {
              tenantId: "test-workspace", actorId: "test-actor", subjectId: key, sessionId: key,
              purpose: "synthetic-certification", revision: "r1", idempotencyKey: key, input: "order-1",
              ...(contract === pay ? { quote } : {}),
            };
            if (read) return { result: await capability.execute(request), transport };
            const review = await capability.review(request, { summary: "Synthetic booking", expiresAt: expiry });
            assert.equal(review.status, "review");
            revoked = scenario === "revoked";
            if (scenario === "expired") time = expiry;
            const approval = { ...review, eventId: "synthetic-approval" };
            const queued = await capability.execute(request, { approval });
            if (queued.status !== "queued") return { result: queued, transport };
            if (scenario === "acknowledged") {
              const currency = source.expectedTotal.currency === "NGN" ? "JPY" : "NGN";
              const changedQuote: CapabilityQuote = {
                ...quote, total: { status: "known", value: { ...source.expectedTotal, currency } },
              };
              assert.deepEqual(await capability.execute({ ...request, quote: changedQuote }, { approval }),
                { status: "failed", code: "policy_denied" });
              assert.equal(transport.writes, 0);
            }
            await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: capability.dispatch }, { now: time });
            const result = await getOutboxCommand(db, queued.commandId);
            return { result: { status: result.status }, transport };
          },
        };
      }
      await verifyProviderCapabilityConformance(fixture());
      if (targetId === "synthetic-lagos") {
        for (const [fault, scenario, reason] of [
          ["major_units", "quote", /wrong canonical quote/],
          ["unknown_zero", "unknown_quote", /wrong canonical quote/],
          ["retry_after_send", "acknowledged", /retry claimed after sending/],
          ["ack_as_confirmed", "acknowledged", /unverified receipt claimed as confirmed/],
          ["foreign_receipt", "wrong_evidence", /unverified receipt claimed as confirmed/],
          ["leak", "quote", /leaked raw provider data/],
          ["write_during_read", "quote", /write during a read/],
        ] as const) {
          await assert.rejects(() => verifyProviderCapabilityScenario(fixture(fault), scenario), reason);
        }
        const malformedError = fixture("raw_error");
        const result = await malformedError.exercise("rate_limited", (invoke) => invoke);
        assert.deepEqual(result.result, { status: "failed", code: "invalid" });
        // The kit rejects the malformed adapter classification even though the boundary scrubs its raw code.
        await assert.rejects(() => verifyProviderCapabilityScenario(malformedError, "rate_limited"), /wrong failure/);
      }
      t.diagnostic(JSON.stringify(quote));
    } finally {
      await db.close();
    }
  });
}
