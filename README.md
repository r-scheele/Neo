# Neo

![Neo](assets/brand/neo-logo.svg)

Neo is WhatsApp-first conversational commerce for Nigerian buyers and sellers. Buyers discover products, check out, pay, receive provider-backed payment and order confirmation, review purchased-item statuses, and track an order by item name through WhatsApp-backed flows. Sellers can create a shop, publish products, manage orders, and review payouts without installing another app.

Private production-beta testers can join from a shareable `wa.me` link. The secret-bearing first message creates an audited phone enrollment, after which the existing Paystack-test and sandbox provider boundaries apply; the link does not enable live money movement or courier booking.

## Current status

Neo is a TypeScript/Node.js service with a server-rendered web fallback and admin surfaces. The commerce services, Meta WhatsApp integration, hosted payment adapters, delivery adapters, authentication, reviews, disputes, and privacy-request intake are implemented and covered by automated tests. WhatsApp privacy deletion is review-first: no request is created until the verified user taps the bound `Confirm request` action, and `View status` tracks the same durable reference without opening another intake.

The allowlist-gated `buyer_checkout@1` WhatsApp Flow is code-complete. A normal successful search first sends one Meta multi-product list with the best three-to-five current catalogue matches and no separate preview-image burst. An explicit `Show more`, `Compare`, `Change filters`, or `View options` request opens encrypted dynamic discovery: broad requests can refine explicit filters, specific searches compare up to three authoritative cross-seller offers, and offer detail locks checkout to one shop before store-scoped product selection, address, live delivery quote, payment-method review, and the existing digest-bound confirmation. Unsupported product images fail closed to a Neo placeholder. Flow completion cannot create an order, payment, inventory reservation, or shipment; public endpoint certification and deployment promotion remain separate operational gates.

When a buyer returns to an unfinished checkout, Neo re-reads the store, product price, stock, and quote expiry and shows one recap with only `Continue` and `Cancel this task`. Continuing reopens the current confirmation; cancelling closes only that shopping task and creates no order or payment.

Postgres is the runtime in every environment. Verified provider callbacks are durably received before asynchronous processing, Meta/payment/courier commands use a transactional outbox, conversation work is serialized with advisory locks and optimistic state versions, and rate limits are shared in the database. The application, worker, migration runner, scripts, fixtures, and tests use one async database contract; the synchronous compatibility surface and blocking Postgres worker have been removed. Local development and every automated test use PostgreSQL. SQLite remains only inside the historical one-way cutover reader. Safety Programme Phase 2 is complete. See the [architecture audit](docs/audits/neo-conversational-commerce-architecture-audit.md).

Financial settlement is complete through Phase 3B.6. Confirmed captures post balanced immutable allocations under `platform-collected-ngn-v1`; completion releases funded merchant/creator balances; and payout attempts can consume only the exact funded, unheld owner balance. Merchant and creator payout setup uses consented provider-hosted verification, masked/encrypted recipient references, operations review, one active recipient, and replacement cooling periods. Transfer and refund commands use stable identities and the transactional outbox, preserve ambiguous outcomes, and converge only from provider evidence. Signed payout/refund/chargeback callbacks enter the durable inbox before processing. Refunds and provider reversals post original-allocation compensating journals, reserve affected proceeds, freeze payouts, and recover already-paid losses through visible negative balances and future-settlement offsets. Both money-movement kill switches default off, and production rejects enablement until live providers and reconciliation operations are certified in Phase 4.

## Stack

- Node.js 24 and TypeScript
- PostgreSQL 17 for local development, tests, and production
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
npm run db:start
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
npm audit --omit=dev
npm run queue:ops -- inspect
npm run providers:certify -- plan
npm run ai:benchmark:baseline
```

`npm test` starts the local Docker PostgreSQL 17 database when no test URL is supplied, creates one disposable schema per test database, and runs the complete suite with no database-specific skips. CI supplies its own PostgreSQL service. Live provider checks are explicit commands because they require credentials and can create external side effects.

Before changing the production conversation model or prompt, run `npm run ai:smoke:openai` and `npm run ai:smoke:conversation` with the candidate `AI_DRAFT_MODEL`. The first checks structured planner coverage; the second runs the real WhatsApp session, router, tool plan, catalogue search, typo recovery, targeted clarification, and no-stock response against an isolated database. A planner-only pass is not sufficient deployment evidence.

`npm run ai:benchmark:baseline` is the deterministic assistant-quality transcript gate. It replays versioned recorded planner outputs through the current WhatsApp router, database, catalogue tools, and flagged AQ2 dialogue policy, writes a mode-0600 report to `artifacts/assistant-quality-baseline.json`, and measures target state/tool/response properties without calling a model or provider. The 12-turn suite covers no-result relaxation paraphrases, refinement/replacement, correction/alternatives, and goal switching while preserving the zero-write boundary.

AQ1 dual-writes versioned buyer-commerce goals, accepted constraint lifecycle/provenance, outcomes, and result references beside the authoritative conversation snapshot. Operations admins can inspect one exact redacted trace at `/admin/conversation-traces`. `npm run ai:backfill:shadow` is a read-only dry run; append `-- --apply` to copy only exact historical search outcomes. It never reconstructs historical goals, constraint provenance, or references.

AQ2 adds a strict semantic turn delta and deterministic outcome-aware policy for read-only buyer discovery and authenticated buyer order tracking. `ASSISTANT_DIALOGUE_POLICY_ENABLED` defaults to `true`; set it to `false` only as the independent rollback control. The policy validates grounded result references and constraint lifecycle operations, clears stale discovery constraints on accepted unrelated product/category switches, keeps tracking constraint-free on `get_order_status`, refuses consequential actions, preserves deterministic price parsing, and records its accepted delta, version, application result, and rejection codes on the decision trace. `ASSISTANT_GROUNDED_RESPONSE_ENABLED` remains independently default-off.

AQ3 is complete. `neo-grounded-response-v4` runs behind `ASSISTANT_GROUNDED_RESPONSE_ENABLED` and derives response purpose, grounded facts, recovery policy, next step, copy, and the actual WhatsApp surface. It covers buyer discovery, group deals, checkout, and authenticated order-tracking result/reference/access outcomes. Tracking compositions bind to a typed `verified_buyer` fact whose actor and order buyer IDs match; denied reads record only a blocker and `factsDisclosed: false`. Catalogue results remain bound to the exact registered search query and variant IDs, while checkout facts come from the exact cart/pending action and registered order/payment executions; the composer never bypasses confirmation, authorization, or idempotency. Decisions persist the versioned composition, and operations can inspect a redacted copy in `/admin/conversation-traces`. AQ4 is complete in five bounded slices. Product ordinals/demonstratives and explicit saved-cart/order referents resolve only from fresh session-scoped references. Products, carts, and orders are revalidated against the live catalogue, buyer ownership, and current state; cart resumption restores only the address or existing digest-bound confirmation checkpoint, while order resumption still passes through the phone-owned status read and secure tracking challenge. Tracking and support are recorded as child goals of the suspended buyer goal, and an open support case always keeps automation paused. Seller order and customer follow-up checkpoints suspend across buyer, seller, and support interruptions; explicit resume revalidates the seller workspace plus current merchant-owned order or customer before restoring UI state, and never counts as an order action or outbound follow-up. Migration `053_seller_workflow_checkpoints.sql` adds structured 24-hour checkpoints for pending seller verification, product drafts, and seller payout views. Product resume re-renders the exact draft without publishing it; verification and payout resume re-read current merchant ownership/status and return only the current protected link or ledger summary, without starting verification or queueing money movement. Narrow named terminal commands close only matching workflow memory, while durable cart, order, payment, refund, delivery, merchant-verification, and financial records remain authoritative.

AQ5 is complete. Migration `054_conversation_replay_envelopes.sql` and `src/conversation-replay.ts` atomically record every normal WhatsApp decision as a redacted, integrity-hashed, versioned envelope. `npm run ai:replay:conversation` exports through SELECT-only access and validates, re-executes, or diffs entirely offline. `neo-conversation-candidate-adapter-v7` reproduces the existing public-read workflows, authenticated buyer order tracking, authenticated seller order/payout reads, and authenticated seller customer list/detail reads from exact frozen executions. Replay validates the compiled verified-buyer or verified-seller read contract and actor-to-subject binding, never reads the database, never calls a provider, never mints an auth challenge, creates no buyer session or follow-up message, and rejects authorization drift, action tools, or consequential candidate authority. Other authenticated and action workflows remain unsupported.

Migration `055_conversation_quality_grading.sql` adds risk-based grading jobs, failure-layer clustering, reviewed regression intake, deterministic replay-backed fixtures, and durable deduplicated quality alerts. Corrections, repeated failures, low-confidence consequential turns, financial workflows, and support escalation are always selected; ordinary turns are deterministically sampled. Grading atomically claims each job and enforces provider-call, retry, and estimated-cost ceilings. Operations can inspect the read-only `/admin/conversation-quality` dashboard and use `npm run ai:quality:ops` to inspect signals, evaluate alerts, ingest only approved regression suggestions, or export their validated redacted fixture bundle. AQ6 is active: public group-deal discovery, authenticated buyer order tracking, and merchant-scoped seller order, payout, and customer reads now have dedicated semantic goals, typed tools, grounded responses, and replay contracts. Customer reads expose only order-derived data owned by the current merchant, never create a workspace or buyer session, and never queue/send the deferred follow-up action. The ordered AQ6 continuation protocol in `docs/NEO_ASSISTANT_ARCHITECTURE_PLAN.md` makes a bare `continue` advance the next unchecked slice through the final coverage audit, with one complete verification and handoff update per slice.

```bash
npm run ai:replay:conversation -- --session <chat-session-id> --out artifacts/production-replay.json
npm run ai:replay:conversation -- --input artifacts/production-replay.json
npm run ai:replay:conversation -- --input artifacts/production-replay.json --candidate-release neo-app@<candidate-commit> --out artifacts/candidate-replay.json --diff-out artifacts/candidate-diff.json
npm run ai:replay:conversation -- --input artifacts/production-replay.json --capture-candidate-plans --candidate-release neo-app@<candidate-commit> --max-provider-calls <turn-count> --out artifacts/candidate-plans.json
npm run ai:replay:conversation -- --input artifacts/production-replay.json --candidate-plans artifacts/candidate-plans.json --out artifacts/candidate-replay.json --diff-out artifacts/candidate-diff.json
npm run ai:quality:ops -- inspect
npm run ai:quality:ops -- export-regression-fixtures
npm run ai:replay:conversation -- --input artifacts/production-replay.json --candidate artifacts/candidate-replay.json --out artifacts/replay-diff.json
```

`npm run providers:canary` is deliberately excluded from the baseline. It contacts the exact configured Meta, payment, courier, or MinIO provider only after explicit deployed-environment and credential-version labels plus any action confirmations are present, writes redacted evidence to a mode-0600 file, and never records certification. The separate recorder rejects evidence whose capability or complete target differs from the current deployment. Courier automation is quote-only because the current Kwik/Sendbox contract has no cleanup-safe cancellation operation; MinIO uses a synthetic put/read/retry/remove lifecycle and refuses to create a missing bucket. Follow the [live-provider certification runbook](docs/PROVIDER_CERTIFICATION.md) before using it.

## Database migrations

Runtime migrations:

```sh
npm run db:migrate
```

Postgres runtime migrations and tests:

```sh
POSTGRES_DATABASE_URL=postgresql://... npm run db:migrate:postgres
POSTGRES_DATABASE_URL=postgresql://... npm test
```

Use `npm run db:copy:postgres` for a no-write SQLite cutover report, then repeat with `--apply` only during the documented write freeze.

## Documentation

- [Public engineering documentation](https://docs.shopwithneo.com)
- [Swagger API reference](https://docs.shopwithneo.com/api-reference)
- [OpenAPI 3.1 contract](https://docs.shopwithneo.com/openapi.json)
- [Product specification](docs/NEO_SPEC.md)
- [Current architecture](docs/ARCHITECTURE.md)
- [Assistant architecture plan](docs/NEO_ASSISTANT_ARCHITECTURE_PLAN.md)
- [Buyer and seller persona E2E matrix](docs/NEO_PERSONA_E2E_TEST_MATRIX.md)
- [Architecture audit and implementation priorities](docs/audits/neo-conversational-commerce-architecture-audit.md)
- [Outcome and claim guidance](docs/NEO_OUTCOME_MESSAGING.md)
- [Coolify deployment guide](docs/DEPLOY_COOLIFY.md)
- [Live-provider certification runbook](docs/PROVIDER_CERTIFICATION.md)
- [Public documentation traceability](docs/audits/documentation-traceability.md)

The public portal is rendered by `src/documentation.ts` through the existing Node service. Production serves stable deep links from `docs.shopwithneo.com`; one-origin local development uses `/docs`. `src/openapi.ts` generates the machine-readable OpenAPI 3.1 contract, and the branded `/api-reference` page renders it with a locally served, read-only Swagger UI. Validate the page inventory, links, anchors, diagrams, API operations, callback security, schemas, and disclosure rules with `npm run docs:check`.

## Repository layout

```text
src/                  Application and provider adapters
db/migrations/        Ordered PostgreSQL migrations with preserved legacy cutover dialect blocks
test/                 Unit, integration, security, and end-to-end tests
scripts/              Explicit operational and live-provider commands
assets/                Brand, landing-page, and seed catalogue assets
docs/                  Current product, architecture, deployment, and audit docs
landing.html           Public marketing page served by the Node application
```

## Security model

Neo verifies provider webhook signatures, uses hosted payment pages, keeps private uploads behind authenticated routes, applies role and ownership checks, protects authenticated form actions with CSRF tokens, and records important state transitions in audit logs. Report security issues privately to the repository owner rather than opening a public issue.
