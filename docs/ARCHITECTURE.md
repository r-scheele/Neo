# Neo Architecture

## Status

Neo is a WhatsApp-first conversational-commerce service built as one Node.js/TypeScript application. It combines a signed webhook API, deterministic commerce services, provider adapters, a public landing page, buyer fallback pages, seller dashboards, and operations/admin pages.

Postgres is the production runtime. SQLite remains a compatibility adapter for local development and isolated unit tests, and production environment validation rejects SQLite. The [architecture audit](audits/neo-conversational-commerce-architecture-audit.md) remains the prioritized production-hardening backlog.

Safety Programme Phases 0 and 1 are complete. Phase 2 infrastructure and real-Postgres parity are implemented, but the phase remains open until all deterministic service/test callers use the async database methods and SQLite is restricted to isolated tests. Consequential WhatsApp `place_order` actions are staged and explicitly confirmed, verified callbacks plus provider commands cross durable inbox/outbox boundaries, and Postgres provides ordered conversation processing.

## Runtime topology

```mermaid
flowchart LR
    Buyer[Buyer on WhatsApp] --> Meta[Meta WhatsApp Cloud API]
    Seller[Seller on WhatsApp] --> Meta
    Meta --> HTTP[Node HTTP service]
    Web[Buyer, seller, admin web] --> HTTP
    HTTP --> Inbox[(Durable inbox)]
    Inbox --> Worker[Database-backed worker]
    Worker --> WA[Conversation and WhatsApp orchestration]
    WA --> AI[OpenAI planner]
    WA --> Domain[Deterministic domain services]
    Web --> Domain
    Domain --> DB[(Postgres runtime)]
    Domain --> Outbox[(Transactional outbox)]
    Outbox --> Worker
    Worker --> Payment[Paystack or Flutterwave]
    Worker --> Delivery[Kwik or Sendbox]
    Domain --> Uploads[Local private storage or MinIO]
    Worker --> Meta
```

All public, app, API, and documentation hostnames may route to the same process. URL configuration keeps their link and callback responsibilities separate without introducing additional services.

## Application layers

### HTTP and web

- `src/dev-server.ts` owns HTTP parsing, body limits, routing, rate-limit entry points, health/readiness, and graceful shutdown.
- `src/web.ts` renders the public page, protected buyer pages, seller dashboard, and admin surfaces.
- `landing.html` is the public acquisition page.
- `src/buyer-auth.ts`, `src/seller-auth.ts`, and `src/admin-auth.ts` own scoped sessions and magic links.

### Conversation channel

- `src/whatsapp.ts` verifies and ingests WhatsApp events, invokes the conversation planner, routes deterministic handlers, produces native WhatsApp interactions, and records sessions/messages.
- `src/conversation-state.ts` validates and merges constrained conversational state.
- `src/conversation-review.ts` defines structured quality review; automated asynchronous sampling is still pending.
- `src/meta-commerce.ts` synchronizes catalogue SKUs and handles WhatsApp Commerce/Flow payloads.
- `src/pending-actions.ts` owns canonical consequential-action payloads, SHA-256 digests, one-time status transitions, expiry, invalidation, and result entity references.
- `src/durable-queue.ts` owns inbox/outbox receipt, claims, leases, retry/dead-letter state, reconciliation state, and audited replay.
- `src/provider-runtime.ts` verifies and redacts provider callbacks before durable receipt, supplies outbox-backed WhatsApp delivery, and dispatches worker handlers.

The model interprets language and returns structured proposals. It does not write the database or call payment, inventory, order, or delivery providers directly. Domain services validate every durable action.

### Consequential-action boundary

- Recommendation selection and catalogue-cart submission do not create an address, reserve stock, create an order, or initiate payment.
- Address Flow completion stores only a redacted Flow receipt and stages the validated address in a `place_order` pending action.
- A confirmable summary exists only when the merchant has pickup data and a current courier quote supplies provider, service, fee, delivery window, and expiry.
- Confirmation is accepted only from the action-specific WhatsApp reply ID containing the pending action ID and canonical payload digest. Free-form agreement cannot execute the action.
- Confirmation re-reads catalogue price/stock, merchant pickup binding, staged address integrity, quote terms, and expiry. A change invalidates the old action and either produces a new summary or stops with truthful recovery copy.
- A valid action creates the delivery address and order/reservation once, then queues payment initialization with a stable order/payment-attempt key. Courier booking is queued from an accepted quote with a stable quote key.
- `AUTOMATED_COMMERCE_WRITES_ENABLED` is the production kill switch. Environment validation permits it only when every provider delivery mode is `outbox`.

### Durable provider boundary

- Signed Meta, Paystack, Flutterwave, Kwik, and Sendbox callbacks are verified, normalized/redacted, and committed to `inbox_events` before HTTP 200 is returned. Invalid signatures return 401 and malformed signed payloads return sanitized 400 responses.
- `PROCESS_ROLE=all` runs HTTP and polling workers together. Postgres implements separate `web` and `worker` roles, but multi-instance deployment remains gated on the remaining async caller port. Workers claim with `FOR UPDATE SKIP LOCKED` and serialize each conversation with an advisory lock.
- WhatsApp sessions have a unique conversation identity, schema/state version, automation status, compare-and-swap updates, and latest processed provider marker. Late events are recorded as read-only and request fresh confirmation.
- Meta sends, hosted-payment initialization, and courier booking are represented by `outbox_commands`; workflow handlers select either direct or outbox delivery, never both. Production defaults to outbox.
- Stable keys bind WhatsApp responses to inbound event/response sequence, payment initialization to order/payment attempt, and courier booking to the accepted quote. Flutterwave retry references are command-derived.
- Transient failures use bounded backoff with jitter. Unknown Meta or courier timeout outcomes enter reconciliation instead of blind retry. Leases recover after restart; terminal failures become visible dead letters.
- `npm run queue:ops -- inspect|show|replay|reconcile` provides read-only inspection plus audited replay/reconciliation. `/health/queues` exposes queue counts.

### Commerce services

- Identity and workspace: `commerce.ts`, `identity.ts`
- Catalogue and inventory: `catalog.ts`
- Orders and cart: `orders.ts`, `seller-orders.ts`
- Payments and payouts: `payments.ts`, `payouts.ts`
- Delivery: `shipments.ts`
- Group deals and attribution: `group-deals.ts`, `affiliates.ts`, `creators.ts`
- Customer follow-up: `customers.ts`
- Trust and operations: `reviews.ts`, `disputes.ts`, `risk.ts`, `privacy.ts`, `admin.ts`, `audit.ts`
- Private files: `uploads.ts`

These modules form the persistence and policy boundary. HTTP and conversation handlers should compose them instead of introducing feature-specific SQL.

## Persistence

Ordered migrations live in `db/migrations/`. `src/migrate.ts` applies them to local SQLite and `src/migrate-postgres.ts` applies them to Postgres. `src/db.ts` exposes async `query`, `queryOne`, `execute`, `transaction`, `withAdvisoryLock`, and `close`; application SQL uses numbered Postgres parameters.

Important invariants:

- Monetary values use integer minor units and include currency.
- Inventory is an append-only ledger.
- Provider webhook event IDs and important business references are unique where idempotency requires it.
- Verified callback envelopes and provider commands are durable, redacted/canonicalized, leased, retryable, and uniquely keyed.
- One open pending action of a given type is allowed per conversation; action payloads are canonicalized, SHA-256 bound, expiring, and one-time.
- Commerce ownership is resolved from authenticated users, merchants, stores, and order-scoped buyer sessions.
- Important state changes produce audit records.
- Receipt and dispute files are private; only metadata and protected retrieval references live in the database.

Current limitations:

- Existing deterministic services still use a compatibility statement surface behind the async runtime contract; new runtime infrastructure and operational tooling use the async methods directly.
- Process-local health counters are not yet durable telemetry; this remains Phase 4 work.
- SQLite is not an accepted production or multi-instance runtime.

## Provider strategy

Every external system is selected behind an adapter boundary and configured by environment variables.

| Concern | Live adapters | Local/test behavior |
|---|---|---|
| WhatsApp | Meta Cloud API | Signed local provider double |
| Conversation planning | OpenAI Responses API | Deterministic test planner |
| Payment | Paystack, Flutterwave | Hosted-checkout provider double |
| Delivery | Kwik, Sendbox, explicit `manual` disablement | Courier provider double |
| Payout destination identity | Paystack bank resolution | Resolver double |
| Private uploads | MinIO-compatible object storage | Private local directory |

Production environment validation rejects mock-provider flags and direct delivery when automated commerce writes are enabled. Provider callbacks must use the canonical API origin and remain signature-verified and idempotent.

## Security boundaries

- Shared POST-body cap: 6 MB; individual private uploads: 5 MB.
- Production session cookies are HTTP-only, signed, and secure.
- Authenticated POST actions use session-bound CSRF tokens.
- Seller operations require merchant/store ownership.
- Buyer order access requires an order-scoped magic-link session and matching WhatsApp phone.
- Sensitive admin routes require operations or super-admin roles.
- Payment and courier state changes require verified callbacks.
- Paystack confirmation requires matching reference, allowed status, integer minor-unit amount, currency, order ID, and order number.
- Catalogue recommendation copy cannot infer delivery speed from stock or descriptive text; quoted delivery copy carries provider provenance and expiry.
- Neo never stores raw payment-card data.
- WhatsApp identity-number text is redacted, and ordinary chat must not request BVN/NIN.
- Local `.env`, databases, generated evaluations, and private uploads are untracked.

## Observability and operations

`src/observability.ts` emits structured JSON logs and tracks process-local provider/HTTP health counters. `/health` reports liveness, `/ready` verifies database readiness, `/health/providers` exposes provider outcomes in development, and `/health/queues` reports durable queue state.

Durable metrics, distributed tracing, alerting, queue telemetry, model cost/version telemetry, and general human conversation handoff are not yet complete. These remain part of the audit backlog.

## Deployment

The root Docker image runs as a non-root user on Node 24, exposes the configured `HOST`/`PORT`, and handles termination signals gracefully. Coolify deployments use Postgres and may split web/worker roles as described in `DEPLOY_COOLIFY.md`; private uploads remain on MinIO or a persistent local development volume.

Horizontal scaling foundations are implemented: Postgres runtime access, worker claims/leases, per-conversation locks and ordering, optimistic state versions, inventory reservation guards, and shared rate limiting. Horizontal scaling is still gated on removing synchronous service compatibility and completing the all-async caller/test port; general production approval also requires the later tool/handoff, telemetry, privacy, and release phases.

## Verification

The baseline repository gate is:

```sh
npm run env:check
npm run typecheck
npm test
npm run test:postgres
npm audit --omit=dev
```

CI runs the baseline SQLite compatibility gate plus a real Postgres migration and full parity job. Live planner/provider checks are separate because they need secrets and can contact external systems.

The Phase 2 infrastructure passes a 284-test corpus: 281 SQLite compatibility tests plus strict full-suite Postgres parity including the Postgres-only cases. It adds canonical numbered SQL, `SKIP LOCKED` claims, advisory conversation and merchant-payout locks, compare-and-swap state, duplicate/late-event handling, shared rate limits, guarded inventory reservation, a database-enforced single-active payout-account invariant, two-web/two-worker database load coverage, and verified SQLite-to-Postgres copy tooling. Twenty runtime slices now use the async contract: seller workspace/auth and direct store lookup, owner-to-merchant lookup, phone-to-user lookup, user/merchant-by-ID lookup, foundational user/address/merchant/store creation, exact and direct product/variant lookup, cart/order lookup, payment/receipt lookup, shipment/quote/tracking lookup, durable inbox/outbox and provider-runtime persistence, merchant order detail/listing, seller catalogue summary/listing, order-by-reference tracking, buyer order-auth persistence, admin-auth and admin-operations persistence, merchant payout-account persistence, group-deal persistence, creator/affiliate persistence, pending-action persistence, risk aggregation, and WhatsApp session/message/webhook/decision persistence. Role and merchant status/verification mutations, payout-account resolution/decline/confirmation/replacement and KYC promotion, product/variant and inventory changes, cart/order creation and transitions, buyer, seller, and admin auth challenge/session creation and claims, group-deal creation/join/conversion/expiry, creator profile creation/review, affiliate campaign/link/click/order attribution, pending-action replacement/claim/expiry/completion/cancellation/invalidation, payment initiation/reconciliation/webhook and receipt persistence, shipment quote/booking/tracking and linked-order transitions, queue receipt/enqueue/claim/completion/failure/replay/reconciliation, provider-runtime callback/delivery persistence, WhatsApp flow/message/decision/failure/review persistence, and their ported audit writes are async. Admin, buyer, and seller authentication consumers, identity/payout, creator/affiliate, dispute, group-deal, payment, shipment, queue worker/operations, server webhook/health, seller and buyer web, WhatsApp, conversation-review, script, fixture, and test callers await the ported APIs. Checkout and affiliate order attribution, buyer, seller, and admin auth claims, payout confirmation, group-deal join/conversion/expiry, pending-action replacement and state claims, payment/shipment callbacks, durable queue operations, WhatsApp ingestion, payment notifications, and direct WhatsApp sends use scoped async transactions; shipment tracking and WhatsApp ingestion no longer hold manual connection-wide transactions across awaited work. A strengthened regression proxy proves foundational and creator creation plus a direct product-to-order-to-payment-to-shipment lifecycle, campaign/link/click/order attribution, merchant payout submission/decryption/decline/confirmation/replacement/KYC/audits, buyer order-auth phone/order binding, resend detection, token validation, one-time claims, signed-cookie context, order scoping, replay rejection, revocation and expiry, seller phone/owner/merchant binding, token validation, one-time claims, signed-cookie context, ownership revalidation, replay rejection, revocation and expiry, admin-phone binding, token hashing and validation, role-loss rollback, current-role downgrade, step-up timestamps, one-time claims, signed-cookie context, replay rejection, revocation and expiry, populated admin dashboard/search/counts, verification/reconciliation queues, latest payment-receipt selection, dispute evidence parsing, risk aggregation, active group joins, two-order successful group conversion, group expiry, pending-action replacement/validation/claim/completion/cancellation/invalidation/expiry, callback receipt, queue processing, provider delivery, reconciliation, replay, snapshots, audits, and a first-contact WhatsApp worker conversation cannot call legacy database methods, including inside transaction callbacks. Two-connection Postgres tests prove concurrent verification of buyer, seller, and admin tokens each creates exactly one scoped session and concurrent confirmation of the same payout account succeeds exactly once. Phase 2 remains open for the rest of the async service/test caller port.
