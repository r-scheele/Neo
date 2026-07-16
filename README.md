# Neo

![Neo](assets/brand/neo-logo.svg)

Neo is WhatsApp-first conversational commerce for Nigerian buyers and sellers. Buyers discover products, check out, pay, and track orders through WhatsApp-backed flows. Sellers can create a shop, publish products, manage orders, and review payouts without installing another app.

Private production-beta testers can join from a shareable `wa.me` link. The secret-bearing first message creates an audited phone enrollment, after which the existing Paystack-test and sandbox provider boundaries apply; the link does not enable live money movement or courier booking.

## Current status

Neo is a TypeScript/Node.js service with a server-rendered web fallback and admin surfaces. The commerce services, Meta WhatsApp integration, hosted payment adapters, delivery adapters, authentication, reviews, disputes, and privacy-request intake are implemented and covered by automated tests.

Postgres is the runtime in every environment. Verified provider callbacks are durably received before asynchronous processing, Meta/payment/courier commands use a transactional outbox, conversation work is serialized with advisory locks and optimistic state versions, and rate limits are shared in the database. The application, worker, migration runner, scripts, fixtures, and tests use one async database contract; the synchronous compatibility surface and blocking Postgres worker have been removed. SQLite is available only when a test or migration-source reader opts into it explicitly. Safety Programme Phase 2 is complete. See the [architecture audit](docs/audits/neo-conversational-commerce-architecture-audit.md).

Financial settlement is complete through Phase 3B.6. Confirmed captures post balanced immutable allocations under `platform-collected-ngn-v1`; completion releases funded merchant/creator balances; and payout attempts can consume only the exact funded, unheld owner balance. Merchant and creator payout setup uses consented provider-hosted verification, masked/encrypted recipient references, operations review, one active recipient, and replacement cooling periods. Transfer and refund commands use stable identities and the transactional outbox, preserve ambiguous outcomes, and converge only from provider evidence. Signed payout/refund/chargeback callbacks enter the durable inbox before processing. Refunds and provider reversals post original-allocation compensating journals, reserve affected proceeds, freeze payouts, and recover already-paid losses through visible negative balances and future-settlement offsets. Both money-movement kill switches default off, and production rejects enablement until live providers and reconciliation operations are certified in Phase 4.

## Stack

- Node.js 24 and TypeScript
- Postgres runtime, with SQLite limited to isolated tests and migration-source reads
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

The application is available at [http://localhost:3000](http://localhost:3000). Local configuration uses test providers by default, so external provider credentials are optional until you intentionally enable a live adapter. A local Postgres database is required.

Do not commit `.env` or provider secrets. Production configuration rejects test-provider fallbacks.

## Quality checks

```sh
npm run env:check
npm run typecheck
npm test
npm run test:postgres
npm audit --omit=dev
npm run queue:ops -- inspect
npm run providers:certify -- plan
```

The same baseline runs on every pull request and push to `main`. Live provider checks are explicit commands because they require credentials and can create external side effects.

Before changing the production conversation model or prompt, run `npm run ai:smoke:openai` and `npm run ai:smoke:conversation` with the candidate `AI_DRAFT_MODEL`. The first checks structured planner coverage; the second runs the real WhatsApp session, router, tool plan, catalogue search, typo recovery, targeted clarification, and no-stock response against an isolated database. A planner-only pass is not sufficient deployment evidence.

`npm run providers:canary` is deliberately excluded from the baseline. It contacts the exact configured Meta, payment, courier, or MinIO provider only after explicit deployed-environment and credential-version labels plus any action confirmations are present, writes redacted evidence to a mode-0600 file, and never records certification. The separate recorder rejects evidence whose capability or complete target differs from the current deployment. Courier automation is quote-only because the current Kwik/Sendbox contract has no cleanup-safe cancellation operation; MinIO uses a synthetic put/read/retry/remove lifecycle and refuses to create a missing bucket. Follow the [live-provider certification runbook](docs/PROVIDER_CERTIFICATION.md) before using it.

## Database migrations

Runtime migrations:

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

- [Public engineering documentation](https://docs.shopwithneo.com)
- [Swagger API reference](https://docs.shopwithneo.com/api-reference)
- [OpenAPI 3.1 contract](https://docs.shopwithneo.com/openapi.json)
- [Product specification](docs/NEO_SPEC.md)
- [Current architecture](docs/ARCHITECTURE.md)
- [Architecture audit and implementation priorities](docs/audits/neo-conversational-commerce-architecture-audit.md)
- [Outcome and claim guidance](docs/NEO_OUTCOME_MESSAGING.md)
- [Coolify deployment guide](docs/DEPLOY_COOLIFY.md)
- [Live-provider certification runbook](docs/PROVIDER_CERTIFICATION.md)
- [Public documentation traceability](docs/audits/documentation-traceability.md)

The public portal is rendered by `src/documentation.ts` through the existing Node service. Production serves stable deep links from `docs.shopwithneo.com`; one-origin local development uses `/docs`. `src/openapi.ts` generates the machine-readable OpenAPI 3.1 contract, and the branded `/api-reference` page renders it with a locally served, read-only Swagger UI. Validate the page inventory, links, anchors, diagrams, API operations, callback security, schemas, and disclosure rules with `npm run docs:check`.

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
