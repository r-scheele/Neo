# Neo hybrid supply routing

## Decision

Rank eligible offers by match, availability evidence, price and delivery time. Checkout location gives no ranking advantage. The existing comparison flag still controls whether external sources can be queried alongside Neo results. WhatsApp keeps checkout choices separate and ranks results before selecting up to three external options. A provider handoff creates no Neo order, payment, stock reservation or delivery promise.

The code path is deliberately small:

- `src/commerce-supply.ts` owns provider-neutral search, normalisation, confidence filtering, ranking, bounded retries/timeouts/throttling, and demand-ledger writes.
- The native provider reads the existing published Neo catalogue. It remains the only provider with `neo_checkout` and order tracking.
- `createExternalFixtureProvider` is a local test adapter. `createExternalSampleFixtureProvider` supplies bounded electronics and fashion variants for deterministic journeys. Both make no network request, scraper request, or live API call; their product URLs use the reserved `.test` domain and are not live listings.
- `src/whatsapp.ts` shows external options only after the native catalogue has no current match. The optional comparison path puts native and external options in different sections and labels their checkout boundary.
- `/r/external/:eventId` records the handoff click and redirects only to an allow-listed HTTPS provider host. It is no-store and noindex.

## Current external-source posture

No external provider is integrated. The local fixture exists solely for deterministic tests and uses a reserved `.test` host, so it cannot represent a live listing or make a provider request. A live adapter requires the approved contract and evidence listed below.

## Supply-source posture

| Source type | Current posture | Buyer checkout | Next evidence needed |
| --- | --- | --- | --- |
| Neo sellers | Active native adapter | Neo checkout | Existing stock/payment/delivery gates still apply. |
| External supplier fixture | Local fixture only | Fixture may exercise a provider handoff; no live route is enabled | Written partner/affiliate approval and documented contract. |
| Affiliate/deep link | Modelled route type only | Provider checkout | Approved attribution/link process and disclosure review. |
| Wholesaler/distributor | Provider interface only | Future operator-assisted or reviewed route | Commercial agreement, availability feed, fulfilment and returns process. |
| Other marketplaces | Provider interface only | None | Specific documented API/feed and approval. |

Neo may show outside supply, but it does not become the reseller, merchant of record, payment processor, fulfilment provider, or owner of external inventory.

## Rollout and configuration

Both runtime controls are default-off:

| Control | Effect |
| --- | --- |
| `COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED` | Allows a deliberately injected, reviewed supply adapter to run in the worker. It does not configure a provider itself. |
| `COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED` | Allows the injected adapter to return external options beside a native result. It requires the routing control. |

There is no environment variable that creates an external-provider client. Enabling a flag without a reviewed injected adapter does nothing. The current fixture is for local deterministic tests only.

Before an approved live provider is added, confirm all of the following:

1. Written provider permission and affiliate/partner terms permit the exact search and link-creation use case.
2. A documented API or approved feed provides the specific fields Neo will show; no HTML scraping or undocumented endpoints.
3. Token scopes, storage, rotation, attribution rules, rate limits, failure handling, and consent/privacy terms are reviewed.
4. The adapter has an allow-list for checkout destinations, bounded timeout/retry/throttle behaviour, current-price/availability timestamps, and a disabled-by-default rollout.
5. A controlled test proves the wording, click attribution, failure recovery, privacy fulfilment, and that no Neo order/payment/shipment is created for an external route.

## Buyer behaviour

1. A buyer asks for an item in WhatsApp.
2. Neo reads the native catalogue first.
3. If an in-stock native result exists, the normal Neo checkout journey is unchanged.
4. If there is no native result and a reviewed external adapter has a high-confidence current listing, Neo labels the provider, price, freshness, and any available delivery estimate as a listing—not as Neo stock.
5. Choosing an external option presents a provider CTA. The message says the buyer will complete checkout with that provider and that Neo has not created an order, taken payment, or confirmed availability.
6. The tracking redirect records a `clicked` event before opening the provider's allow-listed HTTPS URL. If the offer expired or the URL fails the allow-list, Neo returns a refresh-search message instead.

The controlled comparison variant shows `Neo sellers` and `External checkout` as separate list sections. A native selection continues to Neo checkout; an external selection uses the transparent provider handoff.

## Provider and ranking contract

Every adapter returns the same structured offer:

- provider identity, source mode, canonical product key, product ID, and attributes;
- price and currency;
- availability and confidence, with fetched/checked/expiry timestamps;
- optional delivery range; and
- one route: `neo_checkout`, approved `external_deep_link`, or future `operator_assisted`.

Low-confidence matches and unavailable offers are never presented. Duplicate provider results are collapsed. Ranking exposes best-overall, cheapest-reliable, fastest-delivery, and alternative signals; compare equally suitable offers with different checkout routes in `platform/neo-api/test/commerce-supply.test.ts` to verify that the cheaper one wins. Unexpired provider results are cached per adapter/query, so a rate-limited repeat can reuse a fresh result rather than inventing a no-stock state. Provider search calls are bounded as a group, retry at most twice by default, and apply a per-provider minimum interval.

## Demand and operations

Migration `085_commerce_supply_routing.sql` adds a privacy-owned demand ledger:

- normalized and raw request, requirements, native/external availability, selected offer, outcome, unfulfilled reason, and estimated value;
- each provider search with mode, status, latency, cache use, safe error code, and attempt count;
- normalized offers and their freshness; and
- external checkout route generation/click evidence.

`sellerOpportunities` aggregates the last 30 days by category for request volume, external fulfilment signals, unfulfilled demand, and estimated GMV. This is seller opportunity evidence, not a claim that an external purchase completed.

Privacy fulfilment deletes the buyer's demand-ledger records (and their cascaded provider searches, offers, and click records) before it completes. Do not add new external demand fields without adding them to that category's inventory, execution, and postcondition checks.

## Commercial sequence

1. Prove demand and local seller conversion first. The dashboard distinguishes a provider click-out from a provider order, so operations cannot mistake traffic for revenue.
2. After provider permission, run a narrow approved affiliate/deep-link pilot with transparent buyer wording and explicit attribution reporting.
3. Use aggregated unmet demand to recruit the next sellers, distributors, or wholesalers; do not expose individual buyer requests as a supplier feed.
4. Consider affiliate revenue, promoted placement, supplier tools, or transaction fees only after the relevant provider contract, pricing disclosure, consent, reconciliation, and buyer-protection path are independently proven. No such monetisation is active in this slice.

## Explicit non-goals

- No live external marketplace, wholesale, or distributor integration is active.
- No scraping, browser automation, undocumented API, checkout embedding, price re-markup, or automatic external order ingestion exists.
- Neo does not synchronize external inventory, delivery, returns, payments, tracking, or customer data.
- The default buyer journey does not compare external results when a native seller has stock.

## Verification

Focused coverage proves native-first fallback, transparent provider handoff, comparison separation, URL allow-listing, retry/timeout/throttle behaviour, the demand ledger, click recording, no accidental Neo checkout records, feature-flag ordering, and privacy erasure. The full repository gates remain required before any production promotion.
