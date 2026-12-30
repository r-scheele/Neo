# Merchant-system connectors

This contract covers continuous connections to merchant systems. It does not cover Meta catalogue import, payment providers, marketplaces, logistics, or wholesalers.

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

The deterministic adapters in tests prove the contract. They are not a provider implementation, sandbox qualification, deployment evidence, or production certification.

## Status

No live adapter exists and no partner integration is planned ([#954](https://github.com/r-scheele/Neo/issues/954)). No composition root passes a connector registry, so no running service calls a provider. The foundation and migration `084_merchant_system_connectors.sql` stay because the Commerce seller-read bridge imports them and their records remain subject to privacy and deletion rules.

To check the contract, run `test/merchant-system-connectors.test.ts` from `platform/neo-api` against a test database.

## Adding a provider

Adding one needs a new product decision first. An approved adapter is registered in the composition root, validates its environment configuration, passes the shared contract tests, and has its own documentation. Do not branch on the provider throughout the WhatsApp channel code or duplicate commerce rules.
