# Neo Architecture

## Status

Neo is a WhatsApp-first conversational-commerce service built as one Node.js/TypeScript application. It combines a signed webhook API, deterministic commerce services, provider adapters, a public landing page, buyer fallback pages, seller dashboards, and operations/admin pages.

The runtime database is SQLite. This is acceptable for local development and a supervised single-instance pilot, but not for horizontal scaling. Postgres-compatible schema migration support exists; the runtime query layer has not yet been ported. The [architecture audit](audits/neo-conversational-commerce-architecture-audit.md) is the prioritized production-hardening backlog.

## Runtime topology

```mermaid
flowchart LR
    Buyer[Buyer on WhatsApp] --> Meta[Meta WhatsApp Cloud API]
    Seller[Seller on WhatsApp] --> Meta
    Meta --> HTTP[Node HTTP service]
    Web[Buyer, seller, admin web] --> HTTP
    HTTP --> WA[Conversation and WhatsApp orchestration]
    WA --> AI[OpenAI planner]
    WA --> Domain[Deterministic domain services]
    Web --> Domain
    Domain --> DB[(SQLite runtime)]
    Domain --> Payment[Paystack or Flutterwave]
    Domain --> Delivery[Kwik or Sendbox]
    Domain --> Uploads[Local private storage or MinIO]
    Domain --> Meta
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

The model interprets language and returns structured proposals. It does not write the database or call payment, inventory, order, or delivery providers directly. Domain services validate every durable action.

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

Ordered migrations live in `db/migrations/`. `src/migrate.ts` applies them to SQLite and `src/migrate-postgres.ts` applies their Postgres form to `POSTGRES_DATABASE_URL`.

Important invariants:

- Monetary values use integer minor units and include currency.
- Inventory is an append-only ledger.
- Provider webhook event IDs and important business references are unique where idempotency requires it.
- Commerce ownership is resolved from authenticated users, merchants, stores, and order-scoped buyer sessions.
- Important state changes produce audit records.
- Receipt and dispute files are private; only metadata and protected retrieval references live in the database.

Current limitations:

- Application database types and queries are coupled to synchronous `node:sqlite`.
- Conversation processing lacks a durable inbox, transactional outbox, worker queue, dead-letter queue, and replay tooling.
- In-process rate limiting and process-local metrics do not coordinate across replicas.
- Same-conversation concurrent events do not yet have Postgres row locking or optimistic state versions.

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

Production environment validation rejects mock-provider flags. Provider callbacks must use the canonical API origin and remain signature-verified and idempotent.

## Security boundaries

- Shared POST-body cap: 6 MB; individual private uploads: 5 MB.
- Production session cookies are HTTP-only, signed, and secure.
- Authenticated POST actions use session-bound CSRF tokens.
- Seller operations require merchant/store ownership.
- Buyer order access requires an order-scoped magic-link session and matching WhatsApp phone.
- Sensitive admin routes require operations or super-admin roles.
- Payment and courier state changes require verified callbacks.
- Neo never stores raw payment-card data.
- WhatsApp identity-number text is redacted, and ordinary chat must not request BVN/NIN.
- Local `.env`, databases, generated evaluations, and private uploads are untracked.

## Observability and operations

`src/observability.ts` emits structured JSON logs and tracks process-local provider/HTTP health counters. `/health` reports liveness, `/ready` verifies database readiness, and `/health/providers` exposes provider outcomes in development.

Durable metrics, distributed tracing, alerting, queue telemetry, model cost/version telemetry, and general human conversation handoff are not yet complete. These remain part of the audit backlog.

## Deployment

The root Docker image runs as a non-root user on Node 24, exposes the configured `HOST`/`PORT`, and handles termination signals gracefully. Current Coolify deployments must run one replica and mount persistent SQLite/private-upload storage as described in `DEPLOY_COOLIFY.md`.

Horizontal scaling requires, at minimum:

1. a Postgres runtime service adapter;
2. durable inbox/outbox workers and replay;
3. shared rate limiting;
4. per-conversation ordering/concurrency controls;
5. durable telemetry and operational handoff.

## Verification

The baseline repository gate is:

```sh
npm run env:check
npm run typecheck
npm test
npm audit --omit=dev
```

CI runs this gate on pull requests and pushes to `main`, plus a clean SQLite migration smoke test. Live planner/provider checks are separate because they need secrets and can contact external systems.
