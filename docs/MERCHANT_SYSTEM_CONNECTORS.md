# Merchant-system connectors

This contract covers continuous connections to merchant systems such as Fisco and a future Bumpa adapter. It does not cover Meta catalogue import, payment providers, marketplaces, logistics, or wholesalers.

## Ownership

| Record or behavior | Authoritative owner | What Neo may retain |
| --- | --- | --- |
| Products and variants | Connected merchant system | Stable Neo projection IDs, external-ID mappings, normalized display fields, observed time, freshness, and source fingerprint |
| Price and currency | Connected merchant system | A time-bounded discovery projection; never evidence for a later action |
| Inventory and availability | Connected merchant system | A time-bounded discovery projection; Neo does not write its inventory ledger for provider-owned stock |
| Orders, items, status, and payment state | Connected merchant system | Read projections, external mappings, pending-action and reconciliation evidence |
| Customers and provider contact data | Connected merchant system | Minimum normalized read projection, optional Neo-user mapping, and contact digest; not an independent address book |
| WhatsApp identity and conversation state | Neo | Verified sender, session, checkpoints, consent, redacted replay, and message evidence |
| Merchant authorization | Neo | Owner-bound connection, declared capabilities, protected secret reference, adapter/credential labels, and revocation evidence |
| Discovery and recommendations | Neo | Ranked results made only from current normalized projections |
| Explicit confirmation, consent, idempotency, audit, and replay | Neo | Pending actions, exact payload digest, stable key, outcome state, and redacted evidence |
| Neo-native checkout, payment, and delivery | Neo | Remains separate. A provider-owned offer cannot enter the native order authority. |

Every provider-owned fact used by Neo carries the provider ID, external account ID, external entity ID, observed time, and freshness deadline. A stale fact is unavailable, not current. Before an order or reminder, Neo re-reads the provider records required for that action.

## Reconciliation rules

| Field present in both systems | Reconciliation rule |
| --- | --- |
| Product title, description, category, image, and publication state | The next valid provider snapshot or ordered webhook replaces the projection. Neo may hide malformed, stale, unpublished, or unavailable rows. |
| Variant identity and SKU | `(connection_id, external_variant_id)` is stable. A provider identity is never merged because a title or SKU looks similar. |
| Price and currency | Provider value wins after validation. A changed value invalidates the prior confirmation. The current foundation accepts NGN only. |
| Stock and availability | Provider value wins. Stale or unavailable stock hides the offer. Neo never decrements the native inventory ledger for this stock. |
| Customer identity | Provider external customer ID is the mapping key. A phone number may bind to an existing verified Neo user but does not transfer customer ownership to Neo. |
| Order identity | Provider external order ID is authoritative. Neo's pending action and delivery record map the exact idempotency key to that ID. |
| Order and payment status | Provider evidence wins. Neo never promotes a status from model output, seller text, or an assumed timeout result. |
| Sync cursor | The provider cursor is opaque. A loop, malformed cursor, or bounded-page exhaustion fails the sync without inventing progress. |
| Duplicate event | Provider event ID deduplicates durable receipt; applying the same projection repeatedly converges. |
| Unknown write outcome | The action remains `reconciling`. Neo uses the provider's idempotency-status lookup and never blindly repeats the write. |
| Connection state | Revoked, disconnected, failed, or disabled state stops new reads/sync/writes according to the independent switches. Webhook recovery reads remain a separately declared capability. |

## Connector contract

Adapters register one stable provider ID, adapter version, and only the operations they support:

- reads: `catalogue.read`, `inventory.read`, `orders.read`, `sales.read`, `customers.read`;
- actions: `orders.create`, `payment_reminders.send`;
- optional transport: `webhooks.receive`, `incremental_sync`.

Missing capabilities return `capability_unsupported` before a provider call. Connections are created disabled. Read, synchronization, and write switches are independent. Credentials are represented only by a protected secret reference plus non-secret version labels; tokens cannot enter chat, browser forms, health output, logs, audit payloads, replay, or this document.

Provider reads are bounded to 20 pages and 500 records per page, validate every response, and use a ten-second timeout. Provider webhooks must verify the raw body, bind the external account to one exact connection, enter the durable inbox before processing, and deduplicate by provider event ID. Replay uses frozen normalized results and performs zero provider calls and zero database effects.

The deterministic adapters in tests prove the general contract. `src/fisco.ts` is the first networked adapter, deliberately limited to the Fisco behavior verified on 2 September 2026. It is not deployment evidence or production certification, and there is no Bumpa implementation.

## Current Fisco sandbox contract

On 2 September 2026, Neo received a provider-supplied Partner OpenAPI file, an enterprise sandbox API key, and direct confirmation that Partner API requests use `x-api-key`. Live sandbox checks established the base URL `https://api-dev.usefisco.com/api/v1`, a successful paginated inventory read, and the top-level empty-response shapes for orders, customers, and sales. The supplied OpenAPI's bearer scheme conflicts with the working `x-api-key` behavior, so the working provider-confirmed header is the adapter contract until Fisco publishes a corrected specification.

The adapter exposes only `catalogue.read`, `inventory.read`, and `webhooks.receive`. It maps each currently proven base inventory item to one Neo provider projection and treats the returned integer `price` as NGN minor units. It does not claim variant support. The API key and webhook secret remain environment secrets and never enter health, logs, documentation, or projection payloads.

After migrations and protected environment configuration, an operator binds the captured Fisco `business_id` to the exact Neo Commerce merchant with `npm run fisco:connect:sandbox -- --confirm-sandbox-connection`. The command fails if another provider/account is already bound, enables reads/sync/webhooks only, leaves writes disabled, and performs one read-only catalogue synchronization.

Fisco sends inventory callbacks to `POST /webhooks/fisco`. Neo verifies lowercase hexadecimal `HMAC-SHA256(secret, exact_raw_body)` from `x-fisco-signature`, binds `business_id` to one connected merchant-system connection, durably stores the normalized event, deduplicates by event `id`, and applies it through the `merchant-system` queue. Confirmed event headers are `x-fisco-event-id`, `x-fisco-event-type`, and `x-fisco-signature`; the confirmed user agent is `Fisco-Webhooks/1.0`.

Captured and signature-verified sandbox events were `inventory.created`, `inventory.updated`, and `inventory.deleted`. A direct inventory update from quantity two to zero produced `inventory.updated` but no `inventory.low_stock` delivery, so low-stock callback behavior remains unproven. Temporary inventory and category records used for the check were deleted afterward. A temporary inventory-only Webhook.site receiver remains an external diagnostic fallback, not the Neo endpoint.

| Required official contract | Status | Exact evidence Neo still needs |
| --- | --- | --- |
| Authorization | Partially verified | Enterprise sandbox API key works in `x-api-key`; final least-privilege scopes and production account binding still need review |
| Token refresh | Not applicable to current key; OAuth pending | OAuth grant and refresh lifecycle when Fisco supplies it |
| Revocation | Unknown or awaiting Fisco confirmation | Revocation endpoint, success evidence, retry and status lookup |
| Merchant/account identity | Partially verified | Webhooks carry stable-looking `business_id`; an authenticated account-detail operation is still needed |
| Stores or locations | Unverified and not required for current Partner API reads | Storefront UI/API lifecycle, location scope, timezone, and relationship to the Partner API business |
| Products and variants | Base items verified; variants unproven | Variant and combination examples, stable variant IDs, publication state, update ordering |
| Prices and currencies | NGN item price observed in minor units | Formal currency/minor-unit guarantee plus tax and discount semantics |
| Inventory | Read and core lifecycle callbacks verified | Location scope, adjustment semantics, low-stock trigger contract, retry/replay behavior |
| Orders, items, status, payment state | Empty list shape observed; adapter intentionally disabled | Non-empty examples, filters, canonical status vocabulary, and ownership semantics |
| Sales summaries | Empty list shape observed; adapter intentionally disabled | Non-empty examples, time boundaries, timezone, aggregates, and currency semantics |
| Customers | Empty list shape observed; adapter intentionally disabled | Non-empty examples, search behavior, stable identity, and consent-safe contact fields |
| Order creation | Unknown or awaiting Fisco confirmation | Create operation, validation errors, idempotency-key support and retention window |
| Payment reminder | Unknown or awaiting Fisco confirmation | Whether an official reminder operation exists, template/consent requirements, delivery status |
| Webhooks | Inventory lifecycle and signature verified | Retry cadence, delivery timeout, ordering, replay, secret rotation, and low-stock trigger |
| Pagination | Page number, page size, `total_items`, and `inventory` verified | Maximum page size, stable ordering, concurrent-change behavior, and error cases |
| Rate limits | Unknown or awaiting Fisco confirmation | Per-operation limits, headers, retry guidance and burst policy |
| Sandbox/test environment | Base URL and enterprise test business verified | Reset policy, data isolation guarantees, and production separation |
| Error format | Authentication failure and missing-storefront errors observed | Complete HTTP/status schema, safe machine codes, field errors and request IDs |
| Ambiguous-write status lookup | Unknown or awaiting Fisco confirmation | Lookup by idempotency key for orders and reminders |

Official public reference: [Fisco pricing](https://www.usefisco.com/pricing). That page establishes only that an API offering is advertised; the provider-supplied contract and dated sandbox observations above are the current integration evidence.

## Adding a provider

Add one adapter, register it in the composition root, validate environment configuration, run the shared contract tests, and add provider-specific documentation. Do not branch on the provider throughout `src/whatsapp.ts` or duplicate commerce rules.
