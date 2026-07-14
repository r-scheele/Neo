# Neo

![Neo](assets/brand/neo-logo.svg)

Neo is WhatsApp-first conversational commerce for Nigerian buyers and sellers. Buyers discover products, check out, pay, and track orders through WhatsApp-backed flows. Sellers can create a shop, publish products, manage orders, and review payouts without installing another app.

## Current status

Neo is a TypeScript/Node.js service with a server-rendered web fallback and admin surfaces. The commerce services, Meta WhatsApp integration, hosted payment adapters, delivery adapters, authentication, reviews, disputes, and privacy-request intake are implemented and covered by automated tests.

Postgres is the production runtime. Verified provider callbacks are durably received before asynchronous processing, Meta/payment/courier commands use a transactional outbox, conversation work is serialized with advisory locks and optimistic state versions, and rate limits are shared in the database. Production validation rejects SQLite. Seller workspace/auth-session, admin auth-session and operations pages, store, owner-merchant, phone-user, user/merchant, direct product/variant, cart/order, payment/receipt, shipment/quote/tracking, durable queue/provider-runtime, catalogue summary/listing, buyer order-reference/auth-session, merchant payout-account, group-deal, creator/affiliate, pending-action, risk aggregation, and WhatsApp session/message/decision reads are async; user/address/merchant/store and creator profile creation plus related identity, payout-account resolution/confirmation/replacement, catalogue, inventory, checkout/order, buyer, seller, and admin auth challenge/session persistence, group-deal join/conversion/expiry, affiliate campaign/link/click/order attribution, creator review, pending-action state transitions, payment reconciliation/webhooks, shipment booking/tracking, queue receipt/worker/replay/reconciliation, audit, webhook, message, flow, conversation-decision, failure, and review writes use the async contract. Phase 2 is not yet closed because other deterministic services retain a synchronous compatibility surface and local development still permits SQLite; keep deployment single-instance until callers/tests are fully async and SQLite is test-only. See the [architecture audit](docs/audits/neo-conversational-commerce-architecture-audit.md).

## Stack

- Node.js 24 and TypeScript
- Postgres production runtime, with a local/test SQLite compatibility adapter and plain SQL migrations
- Meta WhatsApp Cloud API and Commerce Catalog
- OpenAI Responses API for constrained conversation planning
- Paystack and Flutterwave hosted checkout
- Kwik and Sendbox delivery adapters
- MinIO-compatible private object storage
- Node's built-in test runner

## Run locally

Requirements: Node.js 24 and npm.

```sh
cp .env.example .env
npm ci
npm run env:check
npm run db:migrate
npm run dev
```

The application is available at [http://localhost:3000](http://localhost:3000). Local configuration uses test providers by default, so external credentials are optional until you intentionally enable a live adapter.

Do not commit `.env` or provider secrets. Production configuration rejects test-provider fallbacks.

## Quality checks

```sh
npm run env:check
npm run typecheck
npm test
npm run test:postgres
npm audit --omit=dev
npm run queue:ops -- inspect
```

The same baseline runs on every pull request and push to `main`. Live provider checks are explicit commands because they require credentials and can create external side effects.

## Database migrations

Local SQLite migrations:

```sh
npm run db:migrate
```

Postgres runtime migrations and parity:

```sh
POSTGRES_DATABASE_URL=postgresql://... npm run db:migrate:postgres
POSTGRES_DATABASE_URL=postgresql://... npm run test:postgres
```

Use `npm run db:copy:postgres` for a no-write SQLite cutover report, then repeat with `--apply` only during the documented write freeze.

## Documentation

- [Product specification](docs/NEO_SPEC.md)
- [Current architecture](docs/ARCHITECTURE.md)
- [Architecture audit and implementation priorities](docs/audits/neo-conversational-commerce-architecture-audit.md)
- [Outcome and claim guidance](docs/NEO_OUTCOME_MESSAGING.md)
- [Coolify deployment guide](docs/DEPLOY_COOLIFY.md)

## Repository layout

```text
src/                  Application and provider adapters
db/migrations/        Ordered SQLite/Postgres-compatible SQL migrations
test/                 Unit, integration, security, and end-to-end tests
scripts/              Explicit operational and live-provider commands
assets/                Brand, landing-page, and seed catalogue assets
docs/                  Current product, architecture, deployment, and audit docs
landing.html           Public marketing page served by the Node application
```

## Security model

Neo verifies provider webhook signatures, uses hosted payment pages, keeps private uploads behind authenticated routes, applies role and ownership checks, protects authenticated form actions with CSRF tokens, and records important state transitions in audit logs. Report security issues privately to the repository owner rather than opening a public issue.
