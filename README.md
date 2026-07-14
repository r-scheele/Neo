# Neo

![Neo](assets/brand/neo-logo.svg)

Neo is WhatsApp-first conversational commerce for Nigerian buyers and sellers. Buyers discover products, check out, pay, and track orders through WhatsApp-backed flows. Sellers can create a shop, publish products, manage orders, and review payouts without installing another app.

## Current status

Neo is a TypeScript/Node.js service with a server-rendered web fallback and admin surfaces. The commerce services, Meta WhatsApp integration, hosted payment adapters, delivery adapters, authentication, reviews, disputes, and privacy-request intake are implemented and covered by automated tests.

The current runtime still uses SQLite and must run as a single application instance. Postgres schema migrations are available, but the service query layer has not yet moved to Postgres. Durable inbox/outbox processing, distributed rate limits, and stronger conversation concurrency controls remain required before unsupervised production use. See the [architecture audit](docs/audits/neo-conversational-commerce-architecture-audit.md) for the prioritized findings.

## Stack

- Node.js 24 and TypeScript
- Built-in `node:sqlite` runtime database with plain SQL migrations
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
npm audit --omit=dev
```

The same baseline runs on every pull request and push to `main`. Live provider checks are explicit commands because they require credentials and can create external side effects.

## Database migrations

SQLite runtime migrations:

```sh
npm run db:migrate
```

Postgres schema-readiness check:

```sh
POSTGRES_DATABASE_URL=postgresql://... npm run db:migrate:postgres
```

The Postgres command migrates schema only; it does not make the current service runtime Postgres-backed.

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
