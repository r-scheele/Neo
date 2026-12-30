import assert from "node:assert/strict";
import test from "node:test";

import {
  commerceSupplyOperationsSummary,
  createCommerceSupplyOrchestrator,
  createExternalFixtureProvider,
  createExternalSampleFixtureProvider,
  createExternalCheckoutRoute,
  externalCheckoutDestination,
  recordCommerceSupplySearch,
  type CommerceSupplyOffer,
  type CommerceSupplyProvider,
} from "../src/commerce/commerce-supply";
import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

const NOW = "2026-08-12T10:00:00.000Z";

function offer(input: Partial<CommerceSupplyOffer> = {}): CommerceSupplyOffer {
  return {
    providerId: "external-fixture",
    providerKind: "external_fixture",
    providerLabel: "External supplier (fixture)",
    externalProductId: "airpods-pro-2-usbc",
    canonicalKey: "apple-airpods-pro-2-usbc",
    title: "Apple AirPods Pro 2 USB-C",
    attributes: { connector: "USB-C" },
    price: 335_000_00,
    currency: "NGN",
    availability: "listed",
    availabilityConfidence: 0.74,
    matchConfidence: 0.96,
    deliveryDays: { minimum: 2, maximum: 4 },
    checkoutRoute: { type: "external_deep_link", url: "https://external-supply.fixture.test/airpods-pro-2-usbc" },
    fetchedAt: NOW,
    expiresAt: "2030-01-01T00:00:00.000Z",
    ...input,
  };
}

const unusedDb = undefined as unknown as AppDatabase;

test("supply orchestration retains alternatives, deduplicates provider refreshes, and ranks stronger evidence above a lower price", async () => {
  const nativeOffer = offer({
    providerId: "neo-native",
    providerKind: "neo_native_seller",
    providerLabel: "Neo Verified Seller",
    externalProductId: "native-airpods-variant",
    price: 339_000_00,
    availability: "in_stock",
    availabilityConfidence: 1,
    matchConfidence: 1,
    deliveryDays: undefined,
    checkoutRoute: { type: "neo_checkout" },
  });
  const nativeProvider: CommerceSupplyProvider = {
    id: "neo-native",
    kind: "neo_native_seller",
    label: "Neo Verified Seller",
    mode: "native",
    capabilities: { search: true, liveInventory: true, livePricing: true, checkoutInsideNeo: true, externalCheckout: false, orderTracking: true, affiliateAttribution: false },
    async search() { return [nativeOffer]; },
  };
  const refreshedFixture = offer({ fetchedAt: "2026-08-12T10:01:00.000Z", price: 335_000_00 });
  const staleFixture = offer({ fetchedAt: "2026-08-12T09:00:00.000Z", price: 325_000_00 });
  const orchestrator = createCommerceSupplyOrchestrator({ providers: [nativeProvider, createExternalFixtureProvider([staleFixture, refreshedFixture])] });

  const search = await orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: NOW, includeExternalWhenNativeAvailable: true });
  const ranked = orchestrator.rank(search.offers);

  assert.equal(search.offers.length, 2);
  assert.equal(search.offers.find((candidate) => candidate.providerKind === "external_fixture")?.price, 335_000_00);
  assert.deepEqual(ranked.map((candidate) => [candidate.providerKind, candidate.reason]), [
    ["neo_native_seller", "best_overall"],
    ["external_fixture", "cheapest_reliable"],
  ]);
  assert.deepEqual(ranked[1]?.signals, ["cheapest_reliable", "fastest_delivery"]);
});

test("a native checkout does not outrank an equally suitable cheaper offer", () => {
  const external = offer();
  const native = offer({
    providerId: "neo-native", providerKind: "neo_native_seller", price: external.price + 400_000,
    checkoutRoute: { type: "neo_checkout" },
  });
  const supply = createCommerceSupplyOrchestrator();
  for (const candidates of [[native, external], [external, native]]) {
    assert.equal(supply.rank(candidates)[0]?.providerId, external.providerId);
  }
});

test("supply orchestration rejects low-confidence or unconfirmed-availability matches and bounds unavailable providers", async () => {
  const slowProvider: CommerceSupplyProvider = {
    id: "slow-provider",
    kind: "future_provider",
    label: "Slow provider",
    mode: "api",
    capabilities: { search: true, liveInventory: false, livePricing: false, checkoutInsideNeo: false, externalCheckout: false, orderTracking: false, affiliateAttribution: false },
    async search() { return await new Promise<CommerceSupplyOffer[]>(() => undefined); },
  };
  const orchestrator = createCommerceSupplyOrchestrator({
    providers: [createExternalFixtureProvider([
      offer({ matchConfidence: 0.79 }),
      offer({ externalProductId: "availability-unknown", availability: "unknown" }),
    ]), slowProvider],
    providerTimeoutMs: 1,
  });

  const search = await orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: NOW });

  assert.equal(search.searches.find((entry) => entry.providerId === "slow-provider")?.status, "timed_out");
  assert.equal(orchestrator.rank(search.offers).length, 0);
});

test("external providers retry once and throttle a repeated request without inventing an availability result", async () => {
  let externalAttempts = 0;
  const nativeProvider: CommerceSupplyProvider = {
    id: "neo-native", kind: "neo_native_seller", label: "Neo Verified Seller", mode: "native",
    capabilities: { search: true, liveInventory: true, livePricing: true, checkoutInsideNeo: true, externalCheckout: false, orderTracking: true, affiliateAttribution: false },
    async search() { return []; },
  };
  const externalProvider: CommerceSupplyProvider = {
    id: "approved-external", kind: "external_fixture", label: "Approved provider", mode: "affiliate", minimumIntervalMs: 60_000,
    capabilities: { search: true, liveInventory: false, livePricing: false, checkoutInsideNeo: false, externalCheckout: true, orderTracking: false, affiliateAttribution: true },
    async search() {
      externalAttempts += 1;
      if (externalAttempts === 1) throw new Error("temporary provider failure");
      return [offer({ providerId: "approved-external", providerKind: "external_fixture", providerLabel: "Approved provider", expiresAt: "2026-08-12T10:00:00.001Z" })];
    },
  };
  const orchestrator = createCommerceSupplyOrchestrator({ providers: [nativeProvider, externalProvider], providerTimeoutMs: 500, providerMaxAttempts: 2 });

  const first = await orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: NOW });
  const cached = await orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: NOW });
  const throttled = await orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: "2026-08-12T10:00:00.002Z" });

  assert.equal(first.searches.find((entry) => entry.providerId === "approved-external")?.attemptCount, 2);
  assert.equal(first.offers.length, 1);
  assert.equal(cached.searches.find((entry) => entry.providerId === "approved-external")?.cacheHit, true);
  assert.equal(throttled.searches.find((entry) => entry.providerId === "approved-external")?.status, "throttled");
  assert.equal(throttled.offers.length, 0);
});

test("fixture providers fail closed for a non-approved external checkout host", async () => {
  const orchestrator = createCommerceSupplyOrchestrator({
    providers: [createExternalFixtureProvider([offer({ checkoutRoute: { type: "external_deep_link", url: "https://unapproved.fixture.test/airpods" } })])],
  });

  await assert.rejects(
    () => orchestrator.search({ db: unusedDb, query: "AirPods Pro 2 USB-C", now: NOW }),
    /not an approved provider destination/,
  );
});

test("external sample fixture has bounded electronics and fashion variants without any provider request", async () => {
  const provider = createExternalSampleFixtureProvider(NOW);

  const electronics = await provider.search({ db: unusedDb, query: "Wireless Earbuds", now: NOW });
  const fashion = await provider.search({ db: unusedDb, query: "Running Shoes", now: NOW });

  assert.deepEqual(electronics.map((item) => [item.providerLabel, item.attributes.category]), [["External supplier (fixture)", "electronics"]]);
  assert.deepEqual(fashion.map((item) => [item.providerLabel, item.attributes.category]), [["External supplier (fixture)", "fashion"]]);
});

test("demand-ledger operations summary distinguishes external click-outs from unavailable provider orders", async () => {
  await withSupplyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100012", roles: ["buyer"] });
    const now = new Date();
    const timestamp = now.toISOString();
    const sessionId = "supply-operations-session";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, state, metadata_json, started_at, last_message_at,
        conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_external_supply_results', '{}', $4, $4, $5, 1, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, timestamp, `whatsapp:${buyer.phoneNumber}`],
    );
    const recorded = await recordCommerceSupplySearch(db, {
      buyerId: buyer.id, chatSessionId: sessionId, rawRequest: "AirPods Pro 2 USB-C", normalizedQuery: "AirPods Pro 2 USB-C", category: "gadgets",
      search: {
        query: "AirPods Pro 2 USB-C", offers: [offer({ fetchedAt: timestamp })],
        searches: [{ providerId: "external-fixture", providerMode: "fixture", status: "completed", resultCount: 1, latencyMs: 2, attemptCount: 1, cacheHit: false }],
      },
      now: timestamp,
    });
    const route = await createExternalCheckoutRoute(db, {
      buyerId: buyer.id, chatSessionId: sessionId, offer: recorded.offers[0]!, appUrl: "https://shop.withneo.app", now: timestamp,
    });
    await externalCheckoutDestination(db, route.eventId, timestamp);
    await recordCommerceSupplySearch(db, {
      buyerId: buyer.id, chatSessionId: sessionId, rawRequest: "Rare headphones", normalizedQuery: "Rare headphones", category: "gadgets",
      search: { query: "Rare headphones", offers: [], searches: [{ providerId: "neo-native", providerMode: "native", status: "empty", resultCount: 0, latencyMs: 1, attemptCount: 1, cacheHit: false }] },
      now: timestamp,
    });

    const summary = await commerceSupplyOperationsSummary(db, now);

    assert.deepEqual(
      {
        searches: summary.searches,
        nativeMatches: summary.nativeMatches,
        externalOptions: summary.externalOptions,
        routes: summary.externalCheckoutRoutes,
        clicks: summary.externalCheckoutClicks,
        providerOrders: summary.providerOrderReports,
        revenueLift: summary.revenueLift,
      },
      { searches: 2, nativeMatches: 0, externalOptions: 1, routes: 1, clicks: 1, providerOrders: "not_reported", revenueLift: "not_measured" },
    );
    assert.deepEqual(summary.sellerOpportunities, [{ category: "gadgets", monthlyRequests: 2, externallyFulfilled: 1, unfulfilled: 1, estimatedGmv: 0 }]);
  });
});

test("expired external offers are neither persisted nor available for a provider handoff", async () => {
  await withSupplyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100013", roles: ["buyer"] });
    const now = "2026-08-12T10:00:00.000Z";
    const sessionId = "supply-expired-offer-session";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, state, metadata_json, started_at, last_message_at,
        conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery_search', '{}', $4, $4, $5, 1, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, now, `whatsapp:${buyer.phoneNumber}`],
    );

    const recorded = await recordCommerceSupplySearch(db, {
      buyerId: buyer.id, chatSessionId: sessionId, rawRequest: "Expired headphones", normalizedQuery: "Expired headphones",
      search: {
        query: "Expired headphones", offers: [offer({ expiresAt: "2026-08-12T09:59:59.999Z" })],
        searches: [{ providerId: "external-fixture", providerMode: "fixture", status: "completed", resultCount: 1, latencyMs: 1, attemptCount: 1, cacheHit: false }],
      },
      now,
    });

    assert.equal(recorded.demand.outcome, "unfulfilled");
    assert.equal(recorded.offers.length, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM commerce_supply_offers WHERE demand_ledger_entry_id = $1", [recorded.demand.id]))?.count, 0);
  });
});

test("an unconfirmed external offer remains ledger evidence but cannot be presented or routed as available", async () => {
  await withSupplyDb(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011100014", roles: ["buyer"] });
    const now = "2026-08-12T10:00:00.000Z";
    const sessionId = "supply-unknown-offer-session";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, state, metadata_json, started_at, last_message_at,
        conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery_search', '{}', $4, $4, $5, 1, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, now, `whatsapp:${buyer.phoneNumber}`],
    );

    const recorded = await recordCommerceSupplySearch(db, {
      buyerId: buyer.id, chatSessionId: sessionId, rawRequest: "Unknown headphones", normalizedQuery: "Unknown headphones",
      search: {
        query: "Unknown headphones", offers: [offer({ availability: "unknown" })],
        searches: [{ providerId: "external-fixture", providerMode: "fixture", status: "completed", resultCount: 1, latencyMs: 1, attemptCount: 1, cacheHit: false }],
      },
      now,
    });

    assert.deepEqual(
      { native: recorded.demand.nativeSupplyAvailable, external: recorded.demand.externalSupplyAvailable, outcome: recorded.demand.outcome },
      { native: false, external: false, outcome: "unfulfilled" },
    );
    assert.equal(recorded.offers.length, 1);
    await assert.rejects(
      () => createExternalCheckoutRoute(db, { buyerId: buyer.id, chatSessionId: sessionId, offer: recorded.offers[0]!, appUrl: "https://shop.withneo.app", now }),
      /current externally listed offer/,
    );
  });
});

async function withSupplyDb(action: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(db);
  } finally {
    await db.close();
  }
}
