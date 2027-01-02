# Neo Retention Integration Programme

## Status

The retention programme is implemented as guarded Commerce capabilities. It does not make proactive alerts, personalisation, provider messaging, or public retention claims live.

| Slice | Implementation status | Promotion status |
| --- | --- | --- |
| RT-00 contracts, privacy, measurement | Migrations `066`, `067`, and `069`, append-only retention evidence, typed support subjects, flags, retention-state cleanup, fail-closed privacy completion assessments, and metric queries are implemented. | Saved intents, alerts, and personalisation remain blocked until the complete Phase 4 deletion/anonymisation path is proven. |
| RT-01 Seller Attention Centre | Authoritative read model, verified-seller tool, WhatsApp list, protected `/seller/attention`, dashboard summary, and durable web follow-up queueing are implemented. | Closed-beta only when `RETENTION_SELLER_ATTENTION_ENABLED=true`. Opening an item never performs its action. |
| RT-02 post-purchase and reorder | Core owned purchase-history and item-name tracking reads, the WhatsApp post-purchase support menu, typed order support requests, reorder revalidation, and cart-only creation are implemented. | Purchase history and read-only tracking are core buyer capabilities. Support controls and reorder remain independently guarded by their flags. No old quote, inventory reservation, order, or payment is created. |
| RT-03 saved intent and alerts | Buyer-owned saved records, purpose consent, quiet hours, frequency limits, template/version binding, outbox delivery, opt-out, privacy removal, and delivery reconciliation are implemented. | No live delivery until privacy, template approval, exact-target certification, consent, opt-out, and reconciliation drills pass. |
| RT-04 personalisation and recovery | Deterministic request-time ranking and exact follow-up measurement are implemented. Current explicit constraints dominate saved preferences and verified fulfilled history. | Personalisation defaults off. Abandoned-cart outreach requires an explicitly saved cart or checkout-reminder consent. Structured seller enquiries remain a later slice. |

Loyalty points, automatic recurring purchases, inferred refill schedules, broad deal broadcasts, seller-owned WhatsApp senders, automatic courier modifications, and opaque or sensitive profiles are excluded.

## Commerce contracts

Retention policy and vocabulary remain in Commerce modules. Nothing in `src/platform/` knows about orders, carts, saved searches, seller attention, or marketing consent.

The Commerce conversation adapter is `neo-conversation-tools-v23`. It registers:

- `get_seller_attention_summary`
- `list_buyer_orders`
- `get_reorder_candidate`
- `create_reorder_cart`
- `list_buyer_saved_intents`
- `save_buyer_intent`
- `remove_buyer_saved_intent`
- `set_buyer_notification_consent`

The associated semantic goals are `seller_attention_reads`, `buyer_order_history_reads`, `buyer_reorder_action`, and `buyer_saved_intent_management`. Frozen replay carries the exact typed result and never reads the database, writes state, or calls a provider.

## Seller attention policy

`src/seller-attention.ts` computes the list from authoritative records. It does not copy order, payment, support, shipment, dispute, customer, or inventory state into another work queue.

Priority is fixed:

1. Open support subjects, disputes/returns, and failed or returned shipments.
2. Paid orders awaiting seller acceptance.
3. Ready orders awaiting dispatch.
4. Unpaid orders whose buyer granted checkout-reminder consent.
5. Consented customer follow-up opportunities.
6. Low-stock published variants.

The web and WhatsApp reads are zero-write. Existing order, customer, support, catalogue, and payout workflows remain the only action authorities. “Unanswered enquiries” is absent because Neo does not yet have a buyer-initiated, merchant-scoped enquiry record.

The seller customer-follow-up web form now uses `queueSellerCustomerFollowUpAction`, the same durable approved-template path as WhatsApp. It never sends directly from the request handler.

## Buyer post-purchase and reorder policy

Purchase history is an always-available buyer-owned read and shows up to ten recent item-first status rows. Read-only tracking accepts either an exact order reference or the item words in the buyer's message; a unique match resolves to that owned order, while an ambiguous or unmatched name shows only the current buyer's bounded choices. The retention-gated support menu offers payment state, support, delay reporting, returns/refunds, address-change requests, and delivery-rescheduling requests.

Address changes, reported delay, return help, and rescheduling create an idempotent `support_case_subjects` record bound to an owned order. Only that subject pauses until an assigned admin resolves the support case; unrelated shopping, tracking, and seller work remain usable. Resuming resolves pending subjects. These requests never update an address or shipment and never contact a courier.

A reorder revalidates every original product, variant, merchant, store, quantity, current unit price, publication/status, and available quantity. Unavailable items are shown and can be excluded only through an explicit reduced-cart choice. Changed prices require explicit acceptance. A successful action replaces one buyer-owned active cart and records append-only retention evidence. It does not reserve inventory, create an order, initiate payment, or reuse delivery evidence. The existing address, fresh quote, canonical summary, confirmation, and payment-method workflow still applies.

## Saved intent and notification policy

Saved intents are durable buyer-facing Commerce records for one product/variant, normalized explicit search, or owned cart snapshot. They do not authorize a purchase or any other action.

Each notification purpose has independent WhatsApp consent, withdrawal time, quiet hours, timezone, and approved template/version. The defaults are:

- quiet hours: 20:00–08:00 Africa/Lagos;
- one non-transactional notification per intent in 24 hours;
- three non-transactional notifications per buyer in seven days;
- immediate opt-out;
- no broad broadcasts.

Eligible events come only from authoritative transitions: unavailable-to-available stock, explicit price-target crossing or snapshot price drop, owned pending-checkout quote expiry, and an exact saved-search match. Scheduling requires all four gates: feature enabled, privacy fulfilment complete, exact template approved, and exact target certified. Delivery uses the durable WhatsApp outbox. Its local record follows the outbox through `delivered`, `reconciling`, `failed`, or `cancelled` and stores no fabricated provider success.

### Price drop notices for a watched Neo item (#686)

This is a separate path from the retention templates above. It uses the Neo notification service, so it has the 24-hour
window, cost and receipt checks, and it never sends a paid template. It is off unless a qualification is composed; see
[price drop notices in the runbook](RUNBOOK.md#price-drop-notices-for-a-watched-item).

1. A person looking at one Neo item sends “watch the price” (or “track the price”). Where notices are open and covered
   for their number, Neo names the item and today's price and offers **Watch price**. Nothing is saved before the tap.
2. The tap saves the variant with that price (`buyer_saved_intents`), marks that one record as watched and grants the
   `price_drop_alerts` purpose. An item saved any other way is not watched.
3. A worker sweep publishes one `price_drop` notice when the published variant is cheaper than the saved price, the
   person messaged in the last 24 hours, and the send is covered. The price is checked again just before sending.
4. The message says the price of a watched item dropped and asks the person to search for it. It names no item or price.
5. **Stop watching** ends one watch and keeps the saved item. “Stop price alerts” or STOP ends all of them; a later tap
   watches only the item tapped. After WhatsApp has stopped Neo’s marketing messages for a
   person, a tap says so and saves nothing, as for item alerts.

A drop seen while the window is closed or the send is not covered waits for a later sweep. A notice that ends without
being sent (quiet hours outlasting the window, a price that went back up) does not use up the watch: it is tried again
after the person next messages Neo, if the price is still down. One that WhatsApp refused is not tried again. Each watch
gets one sent notice;
tapping **Watch price** again after it starts a new watch at the new price. Only Neo catalogue items are watched: other
shops are not (#633, #497, #582, #583, #584). Check offline with
`node --import tsx --test test/saved-variant-price-drop.test.ts` from `platform/neo-api`.

## Personalisation and measurement

Ranking precedence is immutable:

1. The current explicit request and constraints.
2. Explicit active saved preferences.
3. Provider-confirmed, fulfilled, non-refunded purchase history.
4. Current backend availability, relevance, trust, and review facts.

Current result order has a dominant score, so history cannot displace the buyer's explicit request. Neo does not infer sensitive traits or persist model-created preferences. Result metadata can explain why a suggestion was made and identifies any removable saved-intent evidence.

`src/retention-metrics.ts` calculates qualified repeat purchase at 30/60/90 days, category and cross-seller repeat, reorder funnel, post-complaint return, seller week-four/week-eight activity, attention completion, exact follow-up conversion, and stock-failure rate. A qualified purchase requires provider-confirmed payment and excludes fully refunded purchases. Follow-up conversion requires the exact intent/follow-up reference on the resulting cart or order.

## Flags and rollout

All retention flags default false. Core purchase history and read-only item-name tracking do not depend on them:

- `RETENTION_SELLER_ATTENTION_ENABLED`
- `RETENTION_POST_PURCHASE_ENABLED`
- `RETENTION_REORDER_ENABLED`
- `RETENTION_SAVED_INTENTS_ENABLED`
- `RETENTION_ALERTS_ENABLED`
- `RETENTION_PERSONALIZATION_ENABLED`

Promotion order is seller attention, post-purchase controls, reorder, saved intents without alerts, alerts, then personalisation. Enabling a flag is not proof of certification. No provider call, Flow publication, deployment, money movement, or marketing promotion is part of this programme without separate approval.

## Verification

`test/retention.test.ts` covers ownership, seller isolation, zero-write reads, stale and partial reorder, concurrent/idempotent cart creation, support subject deduplication and resume, no courier mutation, consent and opt-out, quiet hours, frequency limits, outbox outcomes, append-only evidence, privacy removal, deterministic personalisation, and flagged WhatsApp paths.

The release gate is typecheck, documentation validation, the assistant benchmark, focused PostgreSQL tests, the complete PostgreSQL suite, and `git diff --check`. Live provider smoke tests are excluded unless separately approved.

Verified on 19 July 2026: `npm run typecheck`, `npm run docs:check`, the 12/12 assistant baseline with zero unintended writes, all 624 PostgreSQL tests with zero skips, and `git diff --check` passed.
