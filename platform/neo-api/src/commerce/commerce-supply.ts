import { randomUUID } from "node:crypto";

import { searchPublishedProducts, type CatalogueSearchResult } from "./catalog";
import type { AppDatabase } from "../shared/db";

export const COMMERCE_SUPPLY_ROUTING_VERSION = "neo-commerce-supply-routing-v1" as const;

export type SupplyProviderKind = "neo_native_seller" | "external_fixture" | "external_affiliate" | "wholesaler" | "distributor" | "manual_operator" | "future_provider";
export type SupplyProviderMode = "native" | "fixture" | "manual_assisted" | "affiliate" | "api";
export type SupplyAvailability = "in_stock" | "listed" | "unknown" | "unavailable";
export type SupplySearchStatus = "completed" | "empty" | "timed_out" | "failed" | "skipped" | "throttled";
export type SupplyCheckoutRoute =
  | { type: "neo_checkout" }
  | { type: "external_deep_link"; url: string; attribution?: { affiliateId?: string; campaignId?: string } }
  | { type: "operator_assisted" };

export type SupplyProviderCapabilities = {
  search: boolean;
  liveInventory: boolean;
  livePricing: boolean;
  checkoutInsideNeo: boolean;
  externalCheckout: boolean;
  orderTracking: boolean;
  affiliateAttribution: boolean;
};

export type CommerceSupplyOffer = {
  providerId: string;
  providerKind: SupplyProviderKind;
  providerLabel: string;
  externalProductId?: string;
  canonicalKey: string;
  title: string;
  attributes: Record<string, string>;
  price: number;
  currency: string;
  availability: SupplyAvailability;
  availabilityConfidence: number;
  matchConfidence: number;
  deliveryDays?: { minimum: number; maximum: number };
  checkoutRoute: SupplyCheckoutRoute;
  fetchedAt: string;
  inventoryCheckedAt?: string;
  priceCheckedAt?: string;
  expiresAt: string;
};

export type CommerceSupplyProvider = {
  id: string;
  kind: SupplyProviderKind;
  label: string;
  mode: SupplyProviderMode;
  capabilities: SupplyProviderCapabilities;
  minimumIntervalMs?: number;
  search(input: { db: AppDatabase; query: string; nativeResults?: CatalogueSearchResult[]; now: string }): Promise<CommerceSupplyOffer[]>;
};

export type CommerceSupplySearch = {
  query: string;
  offers: CommerceSupplyOffer[];
  searches: Array<{ providerId: string; providerMode: SupplyProviderMode; status: SupplySearchStatus; resultCount: number; latencyMs: number; attemptCount: number; cacheHit: boolean; safeErrorCode?: string }>;
};

export type SupplyRankingReason = "best_overall" | "cheapest_reliable" | "fastest_delivery" | "alternative";
export type RankedCommerceSupplyOffer = CommerceSupplyOffer & { rank: number; reason: SupplyRankingReason; signals: SupplyRankingReason[] };

export type CommerceSupplyOrchestrator = {
  search(input: { db: AppDatabase; query: string; nativeResults?: CatalogueSearchResult[]; now?: string; includeExternalWhenNativeAvailable?: boolean }): Promise<CommerceSupplySearch>;
  rank(offers: CommerceSupplyOffer[]): RankedCommerceSupplyOffer[];
};

const NATIVE_PROVIDER_ID = "neo-native";
const DEFAULT_TIMEOUT_MS = 1_500;
const MINIMUM_RECOMMENDATION_MATCH = 0.8;
const NATIVE_PREFERENCE_PRICE_TOLERANCE = 5_000_00;

export function createCommerceSupplyOrchestrator(input: { providers?: CommerceSupplyProvider[]; providerTimeoutMs?: number; providerMaxAttempts?: number; nativePreferencePriceTolerance?: number } = {}): CommerceSupplyOrchestrator {
  const configuredProviders = input.providers ?? [];
  const providers = configuredProviders.some((provider) => provider.kind === "neo_native_seller")
    ? configuredProviders
    : [nativeSupplyProvider(), ...configuredProviders];
  const timeoutMs = input.providerTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Math.min(input.providerMaxAttempts ?? 2, 3));
  const nativePreferencePriceTolerance = input.nativePreferencePriceTolerance ?? NATIVE_PREFERENCE_PRICE_TOLERANCE;
  const lastAttemptAtByProvider = new Map<string, number>();
  const resultCache = new Map<string, { offers: CommerceSupplyOffer[]; expiresAt: string }>();

  return {
    async search(request) {
      const now = request.now ?? new Date().toISOString();
      const native = providers.filter((provider) => provider.kind === "neo_native_seller");
      const external = providers.filter((provider) => provider.kind !== "neo_native_seller");
      const nativeResults = await searchProviders(native, { ...request, now }, { timeoutMs, maxAttempts, lastAttemptAtByProvider, resultCache });
      const nativeOffers = nativeResults.flatMap((result) => result.offers);
      const shouldSearchExternal = nativeOffers.length === 0 || request.includeExternalWhenNativeAvailable === true;
      const externalResults: ProviderSearchResult[] = shouldSearchExternal
        ? await searchProviders(external, { ...request, now }, { timeoutMs, maxAttempts, lastAttemptAtByProvider, resultCache })
        : external.map((provider) => ({ provider, offers: [], status: "skipped" as const, latencyMs: 0, attemptCount: 0, cacheHit: false }));
      return {
        query: request.query.trim(),
        offers: deduplicateOffers([...nativeOffers, ...externalResults.flatMap((result) => result.offers)]).filter((offer) => offer.expiresAt > now),
        searches: [...nativeResults, ...externalResults].map((result) => ({
          providerId: result.provider.id,
          providerMode: result.provider.mode,
          status: result.status,
          resultCount: result.offers.length,
          latencyMs: result.latencyMs,
          attemptCount: result.attemptCount,
          cacheHit: result.cacheHit,
          ...(result.safeErrorCode ? { safeErrorCode: result.safeErrorCode } : {}),
        })),
      };
    },
    rank(offers) {
      return rankCommerceSupplyOffers(offers, nativePreferencePriceTolerance);
    },
  };
}

export function nativeSupplyProvider(): CommerceSupplyProvider {
  return {
    id: NATIVE_PROVIDER_ID,
    kind: "neo_native_seller",
    label: "Neo Verified Seller",
    mode: "native",
    capabilities: {
      search: true,
      liveInventory: true,
      livePricing: true,
      checkoutInsideNeo: true,
      externalCheckout: false,
      orderTracking: true,
      affiliateAttribution: false,
    },
    async search({ db, query, nativeResults, now }) {
      const results = nativeResults ?? await searchPublishedProducts(db, query, 20);
      return results.map((result) => nativeOffer(result, now));
    },
  };
}

export function createExternalFixtureProvider(fixtures: readonly CommerceSupplyOffer[]): CommerceSupplyProvider {
  return {
    id: "external-fixture",
    kind: "external_fixture",
    label: "External supplier (fixture)",
    mode: "fixture",
    minimumIntervalMs: 250,
    capabilities: {
      search: true,
      liveInventory: false,
      livePricing: false,
      checkoutInsideNeo: false,
      externalCheckout: true,
      orderTracking: false,
      affiliateAttribution: true,
    },
    async search({ query }) {
      const terms = searchTerms(query);
      return fixtures.filter((offer) => terms.every((term) => searchableOfferText(offer).includes(term)));
    },
  };
}

export function externalSampleFixtureOffers(now = new Date().toISOString()): CommerceSupplyOffer[] {
  const expiresAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
  return [
    {
      providerId: "external-fixture", providerKind: "external_fixture", providerLabel: "External supplier (fixture)", externalProductId: "wireless-earbuds-fixture",
      canonicalKey: "wireless-earbuds", title: "Wireless Earbuds", attributes: { category: "electronics", colour: "Silver", connectivity: "Bluetooth" },
      price: 249_900_00, currency: "NGN", availability: "listed", availabilityConfidence: 0.72, matchConfidence: 0.94,
      deliveryDays: { minimum: 2, maximum: 4 }, checkoutRoute: { type: "external_deep_link", url: "https://external-supply.fixture.test/wireless-earbuds" },
      fetchedAt: now, expiresAt,
    },
    {
      providerId: "external-fixture", providerKind: "external_fixture", providerLabel: "External supplier (fixture)", externalProductId: "running-shoes-fixture",
      canonicalKey: "running-shoes", title: "Running Shoes", attributes: { category: "fashion", colour: "Black", size: "42" },
      price: 78_500_00, currency: "NGN", availability: "listed", availabilityConfidence: 0.7, matchConfidence: 0.91,
      deliveryDays: { minimum: 3, maximum: 5 }, checkoutRoute: { type: "external_deep_link", url: "https://external-supply.fixture.test/running-shoes" },
      fetchedAt: now, expiresAt,
    },
    {
      providerId: "external-fixture", providerKind: "external_fixture", providerLabel: "External supplier (fixture)", externalProductId: "power-bank-fixture",
      canonicalKey: "power-bank-20000mah", title: "20,000mAh Power Bank", attributes: { category: "electronics", capacity: "20,000mAh", colour: "Black" },
      price: 29_900_00, currency: "NGN", availability: "listed", availabilityConfidence: 0.73, matchConfidence: 0.9,
      deliveryDays: { minimum: 2, maximum: 4 }, checkoutRoute: { type: "external_deep_link", url: "https://external-supply.fixture.test/power-bank-20000mah" },
      fetchedAt: now, expiresAt,
    },
  ];
}

export function createExternalSampleFixtureProvider(now?: string): CommerceSupplyProvider {
  return createExternalFixtureProvider(externalSampleFixtureOffers(now));
}

export function rankCommerceSupplyOffers(offers: CommerceSupplyOffer[], nativePreferencePriceTolerance = NATIVE_PREFERENCE_PRICE_TOLERANCE): RankedCommerceSupplyOffer[] {
  const eligible = deduplicateOffers(offers).filter((offer) => offer.matchConfidence >= MINIMUM_RECOMMENDATION_MATCH && offer.availability !== "unavailable" && offer.availability !== "unknown");
  const cheapest = eligible.filter((offer) => offer.availabilityConfidence >= 0.6).sort(compareByPrice)[0];
  const best = [...eligible].sort((left, right) => scoreOffer(right, cheapest, nativePreferencePriceTolerance) - scoreOffer(left, cheapest, nativePreferencePriceTolerance) || compareByPrice(left, right))[0];
  const fastest = eligible.filter((offer) => offer.deliveryDays).sort((left, right) => (left.deliveryDays!.maximum - right.deliveryDays!.maximum) || compareByPrice(left, right))[0];
  const picked = new Map<string, Omit<RankedCommerceSupplyOffer, "rank" | "signals"> & { signals: SupplyRankingReason[] }>();
  for (const [offer, reason] of [[best, "best_overall"], [cheapest, "cheapest_reliable"], [fastest, "fastest_delivery"]] as const) {
    if (!offer) continue;
    const key = offerKey(offer);
    const existing = picked.get(key);
    if (existing) existing.signals.push(reason);
    else picked.set(key, { ...offer, reason, signals: [reason] });
  }
  const remaining = eligible.filter((offer) => !picked.has(offerKey(offer))).sort((left, right) => scoreOffer(right, cheapest, nativePreferencePriceTolerance) - scoreOffer(left, cheapest, nativePreferencePriceTolerance) || compareByPrice(left, right));
  return [...picked.values(), ...remaining.map((offer) => ({ ...offer, reason: "alternative" as const, signals: ["alternative" as const] }))]
    .map((offer, index) => ({ ...offer, rank: index + 1 }));
}

export type DemandLedgerEntry = {
  id: string;
  buyerId: string;
  chatSessionId: string;
  normalizedQuery: string;
  nativeSupplyAvailable: boolean;
  externalSupplyAvailable: boolean;
  outcome: "searched" | "options_shown" | "checkout_routed" | "unfulfilled" | "abandoned";
  createdAt: string;
};

export type PersistedCommerceSupplyOffer = CommerceSupplyOffer & { id: string; demandLedgerEntryId: string };

export async function recordCommerceSupplySearch(
  db: AppDatabase,
  input: {
    buyerId: string;
    chatSessionId: string;
    rawRequest: string;
    normalizedQuery: string;
    category?: string;
    requirements?: Record<string, unknown>;
    search: CommerceSupplySearch;
    now?: string;
  },
): Promise<{ demand: DemandLedgerEntry; offers: PersistedCommerceSupplyOffer[] }> {
  const now = input.now ?? new Date().toISOString();
  const id = randomUUID();
  const offers = input.search.offers.filter((offer) => offer.matchConfidence >= MINIMUM_RECOMMENDATION_MATCH && offer.availability !== "unavailable" && offer.expiresAt > now);
  const currentlyAvailableOffers = offers.filter((offer) => offer.availability !== "unknown");
  const nativeSupplyAvailable = currentlyAvailableOffers.some((offer) => offer.providerKind === "neo_native_seller");
  const externalSupplyAvailable = currentlyAvailableOffers.some((offer) => offer.providerKind !== "neo_native_seller");
  const outcome = currentlyAvailableOffers.length ? "options_shown" : "unfulfilled";
  await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO commerce_demand_ledger_entries
        (id, buyer_id, chat_session_id, raw_request, normalized_query, category, requirements_json,
         native_supply_available, external_supply_available, outcome, reason_unfulfilled, estimated_order_value, currency, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'NGN', $12, $12)`,
      [id, input.buyerId, input.chatSessionId, boundedText(input.rawRequest, 512), boundedText(input.normalizedQuery, 240), input.category?.trim() || null,
        JSON.stringify(input.requirements ?? {}), nativeSupplyAvailable ? 1 : 0, externalSupplyAvailable ? 1 : 0, outcome,
        offers.length ? null : unfulfilledReason(input.search.searches), now],
    );
    for (const search of input.search.searches) {
      await transaction.execute(
        `INSERT INTO commerce_provider_searches
          (id, demand_ledger_entry_id, provider_id, provider_mode, status, result_count, latency_ms, attempt_count, cache_hit, safe_error_code, searched_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [randomUUID(), id, search.providerId, search.providerMode, search.status, search.resultCount, search.latencyMs, search.attemptCount, search.cacheHit ? 1 : 0, search.safeErrorCode ?? null, now],
      );
    }
    for (const offer of offers) await insertCommerceSupplyOffer(transaction, id, offer, now);
  });
  return {
    demand: { id, buyerId: input.buyerId, chatSessionId: input.chatSessionId, normalizedQuery: input.normalizedQuery, nativeSupplyAvailable, externalSupplyAvailable, outcome, createdAt: now },
    offers: await commerceSupplyOffersForDemand(db, id),
  };
}

export async function commerceSupplyOffersForDemand(db: AppDatabase, demandLedgerEntryId: string): Promise<PersistedCommerceSupplyOffer[]> {
  const rows = await db.query<SupplyOfferRow>("SELECT * FROM commerce_supply_offers WHERE demand_ledger_entry_id = $1 ORDER BY created_at, id", [demandLedgerEntryId]);
  return rows.map(mapSupplyOffer);
}

export async function selectExternalSupplyOffer(
  db: AppDatabase,
  input: { buyerId: string; chatSessionId: string; demandLedgerEntryId: string; supplyOfferId: string; now?: string },
): Promise<PersistedCommerceSupplyOffer> {
  const now = input.now ?? new Date().toISOString();
  const row = await db.queryOne<SupplyOfferRow>(
    `SELECT offer.*
       FROM commerce_supply_offers offer
       JOIN commerce_demand_ledger_entries demand ON demand.id = offer.demand_ledger_entry_id
      WHERE offer.id = $1 AND offer.demand_ledger_entry_id = $2 AND demand.buyer_id = $3 AND demand.chat_session_id = $4
        AND offer.provider_kind <> 'neo_native_seller' AND offer.expires_at > $5`,
    [input.supplyOfferId, input.demandLedgerEntryId, input.buyerId, input.chatSessionId, now],
  );
  if (!row) throw new Error("That external option is no longer current. Search again for fresh options.");
  const offer = mapSupplyOffer(row);
  if (offer.checkoutRoute.type !== "external_deep_link") throw new Error("That option does not have an external checkout route.");
  await db.execute(
    `UPDATE commerce_demand_ledger_entries
        SET selected_provider_id = $1, selected_offer_id = $2, outcome = 'checkout_routed', estimated_order_value = $3, updated_at = $4
      WHERE id = $5`,
    [offer.providerId, offer.id, offer.price, now, input.demandLedgerEntryId],
  );
  return offer;
}

export async function createExternalCheckoutRoute(
  db: AppDatabase,
  input: { buyerId: string; chatSessionId: string; offer: PersistedCommerceSupplyOffer; appUrl: string; now?: string },
): Promise<{ eventId: string; trackedUrl: string }> {
  const now = input.now ?? new Date().toISOString();
  if ((input.offer.availability !== "listed" && input.offer.availability !== "in_stock") || input.offer.expiresAt <= now) {
    throw new Error("External checkout route requires a current externally listed offer.");
  }
  if (input.offer.checkoutRoute.type !== "external_deep_link") throw new Error("External checkout route is required.");
  assertTrustedExternalDestination(input.offer.checkoutRoute.url, input.offer.providerKind);
  const eventId = randomUUID();
  await db.execute(
    `INSERT INTO commerce_external_checkout_events
      (id, demand_ledger_entry_id, supply_offer_id, buyer_id, chat_session_id, provider_id, status, destination_url, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'route_generated', $7, $8)`,
    [eventId, input.offer.demandLedgerEntryId, input.offer.id, input.buyerId, input.chatSessionId, input.offer.providerId, input.offer.checkoutRoute.url, now],
  );
  return { eventId, trackedUrl: new URL(`/r/external/${encodeURIComponent(eventId)}`, input.appUrl).toString() };
}

export async function externalCheckoutDestination(db: AppDatabase, eventId: string, now = new Date().toISOString()): Promise<string | undefined> {
  const event = await db.queryOne<{ destination_url: string; status: "route_generated" | "clicked" | "expired"; expires_at: string; provider_kind: SupplyProviderKind }>(
    `SELECT event.destination_url, event.status, offer.expires_at, offer.provider_kind
       FROM commerce_external_checkout_events event
       JOIN commerce_supply_offers offer ON offer.id = event.supply_offer_id
      WHERE event.id = $1`,
    [eventId],
  );
  if (!event || event.status === "expired" || event.expires_at <= now) {
    if (event?.status !== "expired") await db.execute("UPDATE commerce_external_checkout_events SET status = 'expired' WHERE id = $1", [eventId]);
    return undefined;
  }
  try {
    assertTrustedExternalDestination(event.destination_url, event.provider_kind);
  } catch {
    await db.execute("UPDATE commerce_external_checkout_events SET status = 'expired' WHERE id = $1 AND status <> 'expired'", [eventId]);
    return undefined;
  }
  if (event.status === "route_generated") {
    await db.execute("UPDATE commerce_external_checkout_events SET status = 'clicked', clicked_at = $1 WHERE id = $2 AND status = 'route_generated'", [now, eventId]);
  }
  return event.destination_url;
}

export type SellerSupplyOpportunity = { category: string; monthlyRequests: number; externallyFulfilled: number; unfulfilled: number; estimatedGmv: number };
export type CommerceSupplyOperationsSummary = {
  windowDays: number;
  searches: number;
  nativeMatches: number;
  externalOptions: number;
  externalCheckoutRoutes: number;
  externalCheckoutClicks: number;
  providerOrderReports: "not_reported";
  revenueLift: "not_measured";
  sellerOpportunities: SellerSupplyOpportunity[];
};

export async function sellerOpportunities(db: AppDatabase, limit = 20, now = new Date()): Promise<SellerSupplyOpportunity[]> {
  const rows = await db.query<SellerSupplyOpportunity>(
    `SELECT COALESCE(NULLIF(category, ''), 'Uncategorised') AS category,
            COUNT(*) AS "monthlyRequests",
            SUM(CASE WHEN external_supply_available = 1 THEN 1 ELSE 0 END) AS "externallyFulfilled",
            SUM(CASE WHEN outcome = 'unfulfilled' THEN 1 ELSE 0 END) AS unfulfilled,
            COALESCE(SUM(estimated_order_value), 0) AS "estimatedGmv"
       FROM commerce_demand_ledger_entries
      WHERE created_at >= $1
      GROUP BY COALESCE(NULLIF(category, ''), 'Uncategorised')
      ORDER BY "monthlyRequests" DESC, category ASC
      LIMIT $2`,
    [new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000).toISOString(), Math.max(1, Math.min(limit, 100))],
  );
  return rows.map((row) => ({
    category: row.category,
    monthlyRequests: Number(row.monthlyRequests),
    externallyFulfilled: Number(row.externallyFulfilled),
    unfulfilled: Number(row.unfulfilled),
    estimatedGmv: Number(row.estimatedGmv),
  }));
}

export async function commerceSupplyOperationsSummary(db: AppDatabase, now = new Date()): Promise<CommerceSupplyOperationsSummary> {
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000).toISOString();
  const counts = await db.queryOne<{
    searches: number;
    native_matches: number;
    external_options: number;
    external_checkout_routes: number;
    external_checkout_clicks: number;
  }>(
    `SELECT
       COUNT(*)::int AS searches,
       COALESCE(SUM(native_supply_available), 0)::int AS native_matches,
       COALESCE(SUM(external_supply_available), 0)::int AS external_options,
       (SELECT COUNT(*)::int FROM commerce_external_checkout_events WHERE created_at >= $1) AS external_checkout_routes,
       (SELECT COUNT(*)::int FROM commerce_external_checkout_events WHERE clicked_at >= $1) AS external_checkout_clicks
     FROM commerce_demand_ledger_entries
     WHERE created_at >= $1`,
    [since],
  );
  return {
    windowDays: 30,
    searches: Number(counts?.searches ?? 0),
    nativeMatches: Number(counts?.native_matches ?? 0),
    externalOptions: Number(counts?.external_options ?? 0),
    externalCheckoutRoutes: Number(counts?.external_checkout_routes ?? 0),
    externalCheckoutClicks: Number(counts?.external_checkout_clicks ?? 0),
    providerOrderReports: "not_reported",
    revenueLift: "not_measured",
    sellerOpportunities: await sellerOpportunities(db, 10, now),
  };
}

type SupplyOfferRow = {
  id: string;
  demand_ledger_entry_id: string;
  provider_id: string;
  provider_kind: SupplyProviderKind;
  provider_label: string;
  external_product_id: string | null;
  canonical_key: string;
  title: string;
  attributes_json: string;
  price: number;
  currency: string;
  availability: SupplyAvailability;
  availability_confidence: number;
  match_confidence: number;
  delivery_days_min: number | null;
  delivery_days_max: number | null;
  checkout_route_json: string;
  fetched_at: string;
  inventory_checked_at: string | null;
  price_checked_at: string | null;
  expires_at: string;
};

function nativeOffer(result: CatalogueSearchResult, now: string): CommerceSupplyOffer {
  return {
    providerId: NATIVE_PROVIDER_ID,
    providerKind: "neo_native_seller",
    providerLabel: result.merchantVerificationStatus === "verified" ? "Neo Verified Seller" : "Neo Seller",
    externalProductId: result.variant.id,
    canonicalKey: canonicalKey(result.product.title, result.variant.attributes),
    title: result.product.title,
    attributes: result.variant.attributes,
    price: result.variant.price,
    currency: result.product.currency,
    availability: "in_stock",
    availabilityConfidence: 1,
    matchConfidence: 1,
    checkoutRoute: { type: "neo_checkout" },
    fetchedAt: now,
    inventoryCheckedAt: now,
    priceCheckedAt: now,
    expiresAt: new Date(Date.parse(now) + 5 * 60_000).toISOString(),
  };
}

type ProviderSearchResult = { provider: CommerceSupplyProvider; offers: CommerceSupplyOffer[]; status: SupplySearchStatus; latencyMs: number; attemptCount: number; cacheHit: boolean; safeErrorCode?: string };

async function searchProviders(
  providers: CommerceSupplyProvider[],
  input: { db: AppDatabase; query: string; nativeResults?: CatalogueSearchResult[]; now: string },
  controls: { timeoutMs: number; maxAttempts: number; lastAttemptAtByProvider: Map<string, number>; resultCache: Map<string, { offers: CommerceSupplyOffer[]; expiresAt: string }> },
): Promise<ProviderSearchResult[]> {
  return await Promise.all(providers.map(async (provider) => {
    if (!provider.capabilities.search) return { provider, offers: [], status: "skipped" as const, latencyMs: 0, attemptCount: 0, cacheHit: false };
    const key = providerCacheKey(provider, input.query);
    const cached = controls.resultCache.get(key);
    if (cached && cached.expiresAt > input.now) {
      return { provider, offers: cached.offers, status: "completed" as const, latencyMs: 0, attemptCount: 0, cacheHit: true };
    }
    if (cached) controls.resultCache.delete(key);
    const attemptedAt = controls.lastAttemptAtByProvider.get(provider.id);
    if (attemptedAt !== undefined && Date.now() - attemptedAt < (provider.minimumIntervalMs ?? 0)) {
      return { provider, offers: [], status: "throttled" as const, latencyMs: 0, attemptCount: 0, cacheHit: false, safeErrorCode: "provider_throttled" };
    }
    controls.lastAttemptAtByProvider.set(provider.id, Date.now());
    const startedAt = performance.now();
    try {
      const result = await retryProviderSearch(provider, input, controls);
      const offers = result.offers.filter((offer) => offer.expiresAt > input.now);
      if (offers.length) controls.resultCache.set(key, { offers, expiresAt: offers.reduce((earliest, offer) => offer.expiresAt < earliest ? offer.expiresAt : earliest, offers[0]!.expiresAt) });
      return { provider, offers, status: offers.length ? "completed" as const : "empty" as const, latencyMs: Math.round(performance.now() - startedAt), attemptCount: result.attemptCount, cacheHit: false };
    } catch (error) {
      const timedOut = error instanceof SupplyProviderTimeoutError;
      return {
        provider,
        offers: [],
        status: timedOut ? "timed_out" as const : "failed" as const,
        latencyMs: Math.round(performance.now() - startedAt),
        attemptCount: controls.maxAttempts,
        cacheHit: false,
        safeErrorCode: timedOut ? "provider_timeout" : "provider_unavailable",
      };
    }
  }));
}

async function retryProviderSearch(
  provider: CommerceSupplyProvider,
  input: { db: AppDatabase; query: string; nativeResults?: CatalogueSearchResult[]; now: string },
  controls: { timeoutMs: number; maxAttempts: number },
): Promise<{ offers: CommerceSupplyOffer[]; attemptCount: number }> {
  let lastError: unknown;
  const timeoutPerAttempt = Math.max(100, Math.floor(controls.timeoutMs / controls.maxAttempts));
  for (let attempt = 1; attempt <= controls.maxAttempts; attempt += 1) {
    try {
      return { offers: await withTimeout(provider.search(input), timeoutPerAttempt), attemptCount: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < controls.maxAttempts) await waitForRetry(25 * attempt);
    }
  }
  throw lastError;
}

function waitForRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

class SupplyProviderTimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => { timeout = setTimeout(() => reject(new SupplyProviderTimeoutError()), timeoutMs); }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function scoreOffer(offer: CommerceSupplyOffer, cheapest: CommerceSupplyOffer | undefined, nativePreferencePriceTolerance: number): number {
  const priceScore = cheapest && offer.price > 0 ? Math.min(1, cheapest.price / offer.price) * 2_000 : 0;
  const availabilityScore = offer.availabilityConfidence * 1_000;
  const matchScore = offer.matchConfidence * 3_000;
  const deliveryScore = offer.deliveryDays ? Math.max(0, 500 - offer.deliveryDays.maximum * 50) : 0;
  const nativeBonus = offer.providerKind === "neo_native_seller" && cheapest && offer.price <= cheapest.price + nativePreferencePriceTolerance ? 600 : 0;
  return matchScore + availabilityScore + priceScore + deliveryScore + nativeBonus;
}

function compareByPrice(left: CommerceSupplyOffer, right: CommerceSupplyOffer): number {
  return left.price - right.price || right.availabilityConfidence - left.availabilityConfidence || left.providerId.localeCompare(right.providerId) || left.title.localeCompare(right.title);
}

function deduplicateOffers(offers: CommerceSupplyOffer[]): CommerceSupplyOffer[] {
  const deduplicated = new Map<string, CommerceSupplyOffer>();
  for (const offer of offers) {
    validateOffer(offer);
    const key = offerKey(offer);
    const existing = deduplicated.get(key);
    if (!existing || offer.fetchedAt > existing.fetchedAt || (offer.fetchedAt === existing.fetchedAt && offer.price < existing.price)) deduplicated.set(key, offer);
  }
  return [...deduplicated.values()];
}

function offerKey(offer: CommerceSupplyOffer): string {
  return `${offer.providerId}:${offer.externalProductId ?? `${offer.canonicalKey}:${offer.title}`}`;
}

function validateOffer(offer: CommerceSupplyOffer): void {
  if (!offer.providerId.trim() || !offer.title.trim() || !offer.canonicalKey.trim()) throw new Error("Supply offer requires provider, title, and canonical key.");
  if (!Number.isInteger(offer.price) || offer.price < 0) throw new Error("Supply offer price must be non-negative minor units.");
  if (offer.matchConfidence < 0 || offer.matchConfidence > 1 || offer.availabilityConfidence < 0 || offer.availabilityConfidence > 1) throw new Error("Supply confidence must be between zero and one.");
  if (offer.checkoutRoute.type === "external_deep_link") assertTrustedExternalDestination(offer.checkoutRoute.url, offer.providerKind);
}

function insertCommerceSupplyOffer(db: AppDatabase, demandId: string, offer: CommerceSupplyOffer, now: string): Promise<unknown> {
  return db.execute(
    `INSERT INTO commerce_supply_offers
      (id, demand_ledger_entry_id, provider_id, provider_kind, provider_label, external_product_id, canonical_key, title,
       attributes_json, price, currency, availability, availability_confidence, match_confidence, delivery_days_min, delivery_days_max,
       checkout_route_json, fetched_at, inventory_checked_at, price_checked_at, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [randomUUID(), demandId, offer.providerId, offer.providerKind, offer.providerLabel, offer.externalProductId ?? null, offer.canonicalKey,
      boundedText(offer.title, 240), JSON.stringify(offer.attributes), offer.price, offer.currency, offer.availability, offer.availabilityConfidence,
      offer.matchConfidence, offer.deliveryDays?.minimum ?? null, offer.deliveryDays?.maximum ?? null, JSON.stringify(offer.checkoutRoute),
      offer.fetchedAt, offer.inventoryCheckedAt ?? null, offer.priceCheckedAt ?? null, offer.expiresAt, now],
  );
}

function mapSupplyOffer(row: SupplyOfferRow): PersistedCommerceSupplyOffer {
  const checkoutRoute = JSON.parse(row.checkout_route_json) as SupplyCheckoutRoute;
  return {
    id: row.id,
    demandLedgerEntryId: row.demand_ledger_entry_id,
    providerId: row.provider_id,
    providerKind: row.provider_kind,
    providerLabel: row.provider_label,
    ...(row.external_product_id ? { externalProductId: row.external_product_id } : {}),
    canonicalKey: row.canonical_key,
    title: row.title,
    attributes: JSON.parse(row.attributes_json) as Record<string, string>,
    price: row.price,
    currency: row.currency,
    availability: row.availability,
    availabilityConfidence: row.availability_confidence,
    matchConfidence: row.match_confidence,
    ...(row.delivery_days_min === null || row.delivery_days_max === null ? {} : { deliveryDays: { minimum: row.delivery_days_min, maximum: row.delivery_days_max } }),
    checkoutRoute,
    fetchedAt: row.fetched_at,
    ...(row.inventory_checked_at ? { inventoryCheckedAt: row.inventory_checked_at } : {}),
    ...(row.price_checked_at ? { priceCheckedAt: row.price_checked_at } : {}),
    expiresAt: row.expires_at,
  };
}

function canonicalKey(title: string, attributes: Record<string, string>): string {
  return `${title} ${Object.values(attributes).join(" ")}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 160);
}

function searchTerms(query: string): string[] {
  return query.toLowerCase().match(/[a-z0-9]+/g)?.filter((term) => term.length > 1 && !["need", "want", "find", "buy", "get", "the", "and", "for", "under"].includes(term)) ?? [];
}

function providerCacheKey(provider: CommerceSupplyProvider, query: string): string {
  return `${provider.id}:${boundedText(query, 240).toLowerCase()}`;
}

function searchableOfferText(offer: CommerceSupplyOffer): string {
  return `${offer.title} ${offer.canonicalKey} ${Object.values(offer.attributes).join(" ")}`.toLowerCase();
}

function boundedText(value: string, length: number): string {
  return value.trim().replace(/\s+/g, " ").slice(0, length);
}

function unfulfilledReason(searches: CommerceSupplySearch["searches"]): string {
  if (searches.some((search) => search.status === "timed_out" || search.status === "failed" || search.status === "throttled")) return "providers_unavailable";
  return "no_satisfactory_offer";
}

function assertTrustedExternalDestination(value: string, providerKind: SupplyProviderKind): void {
  const url = new URL(value);
  const allowedHosts = providerKind === "external_fixture" ? new Set(["external-supply.fixture.test"]) : new Set<string>();
  if (url.protocol !== "https:" || !allowedHosts.has(url.hostname.toLowerCase())) throw new Error("External checkout URL is not an approved provider destination.");
}
