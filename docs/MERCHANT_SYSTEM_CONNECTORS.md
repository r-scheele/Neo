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

The deterministic adapters in tests prove the contract. They are not a Fisco or Bumpa implementation, sandbox qualification, deployment evidence, or production certification.

## Fisco API expectation matrix

On 31 August 2026, Fisco's official public pricing page advertised enterprise API access but did not publish an endpoint, authentication, webhook, pagination, rate-limit, or sandbox contract usable by Neo. Neo therefore has no live Fisco adapter and makes no guessed request. Exact paths, methods, schemas, scopes, and error codes remain awaiting Fisco's official contract.

| Required official contract | Status | Exact evidence Neo still needs |
| --- | --- | --- |
| Authorization | Unknown or awaiting Fisco confirmation | Authorization grant, required scopes, account binding, request/response schema |
| Token refresh | Unknown or awaiting Fisco confirmation | Refresh endpoint or documented non-refresh credential lifecycle |
| Revocation | Unknown or awaiting Fisco confirmation | Revocation endpoint, success evidence, retry and status lookup |
| Merchant/account identity | Unknown or awaiting Fisco confirmation | Account endpoint and stable merchant/account identifiers |
| Stores or locations | Unknown or awaiting Fisco confirmation | List/detail operations, stable IDs, timezone, active state |
| Products and variants | Unknown or awaiting Fisco confirmation | List/detail operations, variant model, publication state, update ordering |
| Prices and currencies | Unknown or awaiting Fisco confirmation | Minor-unit rules, supported currencies, tax/discount semantics |
| Inventory | Unknown or awaiting Fisco confirmation | Stock read, availability meaning, location scope, adjustment behavior if any |
| Orders, items, status, payment state | Unknown or awaiting Fisco confirmation | List/detail/filter operations and canonical status vocabulary |
| Sales summaries | Unknown or awaiting Fisco confirmation | Time-range summary or order filters, timezone and inclusive/exclusive boundaries |
| Customers | Unknown or awaiting Fisco confirmation | List/search operations, stable IDs, consent-safe contact fields |
| Order creation | Unknown or awaiting Fisco confirmation | Create operation, validation errors, idempotency-key support and retention window |
| Payment reminder | Unknown or awaiting Fisco confirmation | Whether an official reminder operation exists, template/consent requirements, delivery status |
| Webhooks | Unknown or awaiting Fisco confirmation | Event types, raw-body signature scheme, event ID, ordering, retries and replay |
| Pagination | Unknown or awaiting Fisco confirmation | Cursor/page contract, limits, stable ordering and stale-cursor response |
| Rate limits | Unknown or awaiting Fisco confirmation | Per-operation limits, headers, retry guidance and burst policy |
| Sandbox/test environment | Unknown or awaiting Fisco confirmation | Base URL, test accounts, reset behavior and production separation |
| Error format | Unknown or awaiting Fisco confirmation | HTTP status mapping, safe machine codes, field errors and request IDs |
| Ambiguous-write status lookup | Unknown or awaiting Fisco confirmation | Lookup by idempotency key for orders and reminders |

Official public reference: [Fisco pricing](https://www.usefisco.com/pricing). That page establishes only that an API offering is advertised; it is not an API contract.

## Adding a provider

Add one adapter, register it in the composition root, validate environment configuration, run the shared contract tests, and add provider-specific documentation. Do not branch on the provider throughout `src/whatsapp.ts` or duplicate commerce rules.
