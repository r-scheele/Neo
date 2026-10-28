# Public documentation traceability

**Documentation release:** 22 July 2026

**Public entry point:** `https://docs.shopwithneo.com`

**Local entry point:** `http://localhost:3000/docs`

This repository-only checklist maps the requested documentation coverage to its public page and present-tense evidence. It is intentionally more implementation-specific than the public portal. Public pages omit credentials, private URLs, production records, internal deployment identifiers, raw provider payloads, certification evidence, personal data, and exploit-ready operational detail.

Status values:

- **Verified:** current implementation, schema, and deterministic tests support the published explanation.
- **Partial:** the page explicitly documents an incomplete implementation or operational gate.
- **Intentionally limited:** the public page provides the safest useful abstraction; protected repository runbooks retain the operational detail.

| Requested area | Public page | Primary source evidence | Test or command evidence | Status |
| --- | --- | --- | --- | --- |
| Documentation home and orientation | `/` | `src/documentation.ts` | `npm run docs:check`, `test/documentation.test.ts` | Verified |
| Product and capability overview | `/overview` | `docs/NEO_SPEC.md`, `docs/NEO_OUTCOME_MESSAGING.md`, `AGENTS.md` | `test/phase6.e2e.test.ts` | Verified |
| Repository and module map | `/repository` | `src/`, `scripts/`, `db/migrations/`, `test/` | Typecheck and full test discovery | Verified |
| System architecture | `/system-architecture` | `docs/handbook/02-system-architecture.md`, `src/dev-server.ts`, `src/provider-runtime.ts` | `test/provider-runtime.test.ts`, `test/phase2-postgres-runtime.test.ts` | Verified |
| Runtime topology | `/runtime-topology` | `src/dev-server.ts`, `src/env.ts`, `Dockerfile` | `test/web.test.ts`, `test/env.test.ts` | Verified |
| End-to-end request lifecycle | `/request-lifecycle` | `src/dev-server.ts`, `src/durable-queue.ts`, `src/provider-runtime.ts` | `test/durable-queue.test.ts`, `test/provider-runtime.test.ts` | Verified |
| WhatsApp ingestion, delivery, and dynamic buyer checkout | `/whatsapp`, `/checkout-orders`, `/api-reference` | `src/whatsapp.ts`, `src/provider-runtime.ts`, `src/buyer-checkout-flow.ts`, `src/buyer-checkout-offers.ts`, `src/buyer-checkout-flow-image.ts`, `src/whatsapp-flow-endpoint.ts`, `src/whatsapp-flow-contracts.ts`, migration `068`, Flow asset `buyer-checkout.json` | `test/whatsapp.test.ts`, `test/provider-runtime.test.ts`, `test/buyer-checkout-flow.test.ts`, `test/whatsapp-flow-endpoint.test.ts`, `test/whatsapp-flow-contracts.test.ts` | Rich discovery and seller-locked checkout are code-verified. Repository records document closed-beta publication/enablement; current asset, flag, device, fallback, and exact-target state require protected live verification. |
| Conversation planner and decision model | `/conversation-planner` | `src/whatsapp.ts`, `src/conversation-reference.ts`, `src/conversation-policy.ts`, `src/conversation-response.ts`, `src/conversation-plan.ts`, `src/conversation-state.ts`, `src/conversation-replay.ts`, `src/conversation-replay-runtime.ts`, `src/conversation-candidate-capture.ts`, `src/conversation-review.ts`, `src/conversation-quality-operations.ts`, migrations `051`–`055`, `072` | `test/conversation-policy.test.ts`, `test/conversation-response.test.ts`, `test/assistant-quality-benchmark.test.ts`, `test/conversation-plan.test.ts`, `test/conversation-replay.test.ts`, `test/conversation-review.test.ts`, `test/conversation-quality-operations.test.ts`, `test/whatsapp.test.ts` | AQ2–AQ5 are verified: semantic policy, grounded composition, bounded references, immutable evidence, candidate replay, bounded capture, risk grading, failure clustering, approved intake, and durable alerts. AQ6 public group-deal and authorization-aware buyer order-tracking migrations are verified; scoped support composition is bound to persisted automation scope |
| Conversation state, goals, tools, pending actions | `/conversation-state` | `src/conversation-state.ts`, `src/conversation-goals.ts`, `src/conversation-shadow.ts`, `src/conversation-reference.ts`, `src/conversation-policy.ts`, `src/conversation-response.ts`, `src/conversation-plan.ts`, `src/conversation-replay.ts`, `src/conversation-replay-runtime.ts`, `src/conversation-candidate-capture.ts`, `src/conversation-review.ts`, `src/conversation-quality-operations.ts`, `src/pending-actions.ts`, `src/support.ts`, migrations `050`–`055`, `072` | `test/conversation-policy.test.ts`, `test/conversation-response.test.ts`, `test/assistant-quality-benchmark.test.ts`, `test/conversation-replay.test.ts`, `test/conversation-review.test.ts`, `test/conversation-quality-operations.test.ts`, `test/whatsapp.test.ts`, `test/web.test.ts`, `test/pending-actions.test.ts`, `test/support.test.ts` | Goal/action safety remains authoritative; support declares none, subject, or conversation automation scope; public-read replay is database/provider-free and fail-closed; grading is bounded and atomically claimed; and `/admin/conversation-quality` is a protected read-only HTML route outside the public machine-facing OpenAPI contract |
| Nigerian commerce-language handling | `/commerce-language` | `src/commerce-language.ts`, `src/whatsapp.ts` | `test/commerce-language.test.ts`, recorded eval corpus | Verified |
| Product discovery and catalogue search | `/catalogue` | `src/catalog.ts`, `src/conversation-plan.ts` | `test/catalog.test.ts`, `test/whatsapp.test.ts` | Verified |
| Meta Commerce synchronization | `/catalogue` | `src/meta-commerce.ts`, migration `023` | `test/meta-commerce.test.ts` | Verified; live target remains certification scoped |
| Cart, checkout, order, inventory | `/checkout-orders` | `src/orders.ts`, `src/catalog.ts`, `src/buyer-checkout-flow.ts`, migrations `030` and `068` | `test/orders.test.ts`, `test/phase3.e2e.test.ts`, `test/buyer-checkout-flow.test.ts` | Verified; dynamic Flow completion stages only and separate confirmation retains order/payment authority |
| Guarded retention, post-purchase, and reorder | `/checkout-orders`, `/capability-status` | `docs/NEO_RETENTION_PLAN.md`, `src/seller-attention.ts`, `src/buyer-retention.ts`, `src/saved-intents.ts`, `src/retention-notifications.ts`, `src/retention-personalization.ts`, `src/retention-metrics.ts`, migrations `066`–`067` | `test/retention.test.ts`, `test/web.test.ts`, conversation tool/replay tests | Partial: seller attention, post-purchase, and cart-only reorder are default-off closed-beta paths; alerts and personalisation remain privacy/certification gated |
| Payment architecture | `/payments-logistics` | `src/payments.ts`, `src/provider-runtime.ts`, signed payment Flow asset/contract | `test/payments.test.ts`, `test/whatsapp-flow-contracts.test.ts`, `test/whatsapp.test.ts` | Verified Paystack transfer path inside WhatsApp; live target remains certification-scoped and live refund scope is separate |
| Shipment and logistics architecture | `/payments-logistics` | `src/shipments.ts`, `src/provider-runtime.ts` | `test/shipments.test.ts` | Verified; general live booking is not claimed |
| Reviews, disputes, returns, uploads | `/trust-support` | `src/reviews.ts`, `src/disputes.ts`, `src/uploads.ts` | `test/phase5.e2e.test.ts`, `test/security.test.ts` | Verified |
| Authentication and authorization | `/authentication-security` | Buyer, seller, creator, and admin auth modules; protected HTML operations routes remain outside the read-only public OpenAPI contract | `test/security.test.ts`, `test/web.test.ts` | Verified, including ops-only redacted conversation trace access |
| Security and privacy boundaries | `/authentication-security` | `src/rate-limit.ts`, `src/uploads.ts`, `src/privacy.ts`, `src/env.ts`, migration `069` | `test/security.test.ts`, `test/env.test.ts`, `test/phase2-postgres-runtime.test.ts`, `test/web.test.ts`, `test/retention.test.ts` | Partial: false terminal completion is guarded by append-only category assessments; full deletion/anonymisation and provider fulfilment remain incomplete |
| Database architecture and migrations | `/database` | `src/db.ts`, `src/migrate.ts`, `db/migrations/` | `test/migration-sql.test.ts`, `npm run test:postgres` | Verified |
| Durable inbox/outbox and worker | `/durable-worker` | `src/durable-queue.ts`, `src/provider-runtime.ts`, migration `026` | Queue and provider runtime tests | Verified |
| Settlement policy and financial ledger | `/financial-ledger` | `src/finance/settlement-policy.ts`, `src/finance/ledger.ts`, migration `032` | Settlement and ledger tests | Verified; enablement is not implied |
| Merchant and creator payouts | `/payouts-recovery` | Paystack payout adapter plus payout verification, execution, and reconciliation modules | Payout provider/verification/execution tests | Verified machinery and selected adapter; live target disabled/uncertified |
| Refunds, chargebacks, reserves, recovery | `/payouts-recovery` | `src/payment-adjustments.ts`, migrations `035`–`036` | `test/payment-adjustments.test.ts` | Verified machinery; live delivery disabled/uncertified |
| Provider adapters and integration boundaries | `/providers-certification` | Provider modules, `src/nin-verification.ts`, and `src/provider-runtime.ts` | Provider contract, NIN verification, media transport, and Paystack callback tests | Verified; Dojah and Paystack payout live targets remain disabled/uncertified |
| Provider certification and gating | `/providers-certification` | `src/provider-certification.ts`, migration `037` | Certification and canary tests | Intentionally limited; drill evidence stays private |
| Closed-beta architecture and limitations | `/capability-status` | `src/closed-beta.ts`, migration `049`, `AGENTS.md` | Closed-beta coverage in environment/WhatsApp tests | Verified; private enrollment details omitted |
| Public, app, API, and docs routing | `/runtime-topology` | `src/env.ts`, `src/dev-server.ts`, `src/documentation.ts` | Host-routing tests in `test/web.test.ts` | Verified |
| OpenAPI contract and Swagger API reference | `/api-reference`, `/openapi.json` | `src/openapi.ts`, `src/dev-server.ts`, provider adapter contracts | `test/openapi.test.ts`, `test/documentation.test.ts`, host-routing tests | Verified; public explorer is intentionally read-only |
| Local development | `/development` | `README.md`, `.env.example`, `src/env.ts` | `npm run env:check` | Verified |
| Environment-variable reference | `/development` | `.env.example`, `src/env.ts` | `test/env.test.ts` | Verified; secret values omitted |
| Testing strategy and commands | `/testing-evaluation` | `package.json`, `.github/workflows/ci.yml`, `scripts/replay-conversation.ts`, `scripts/conversation-quality-ops.ts`, `src/conversation-review.ts`, `src/conversation-quality-operations.ts`, `test/` | Baseline gate, replay parity, risk grading ceilings, quality dashboard and alert tests | Verified; live-model threshold automation remains programme work |
| OpenAI evaluation and smoke tests | `/testing-evaluation` | Evaluation corpus and smoke scripts | Deterministic corpus; live planner and full-conversation smoke gates | Verified with 19/19 planner and 6/6 conversation scenarios |
| Deployment and rollback | `/deployment-operations` | `Dockerfile`, `docs/DEPLOY_COOLIFY.md` | Local readiness and host-routing QA | Intentionally limited; Coolify identifiers stay private |
| Operations and troubleshooting | `/deployment-operations` | Queue/provider/finance modules and protected runbooks | Queue, provider, payment, shipment, and finance tests | Intentionally limited; exploit-ready detail omitted |
| Capability/status matrix | `/capability-status` | Outcome messaging, feature flags, certification, handoff | `npm run docs:check` disclosure assertions | Verified |
| Known limitations and roadmap | `/capability-status` | `docs/handbook/08-capability-status-and-roadmap.md`, systemic reliability audit, and current implementation | Cross-file audit | Verified |
| Glossary | `/glossary-contributing` | Current domain and architecture terminology | Documentation validator | Verified |
| Documentation contribution and maintenance | `/glossary-contributing` | `src/documentation.ts`, validator, CI, this checklist | `npm run docs:check`, browser QA | Verified |

## Disclosure decisions

- Production row counts, test-user identities, phone numbers, provider references, and private operational observations are not published.
- Provider canary commands and evidence schemas remain in `docs/PROVIDER_CERTIFICATION.md`; the public page explains the contract and safety boundary only.
- Coolify project/application identifiers, private infrastructure addresses, credentials, and deployment secret values are not published.
- Public finance pages explain invariants and state transitions without exposing private reconciliation evidence or operator exception detail.
- The public privacy page states the current intake/review boundary, explains the fail-closed blocked state, and does not claim completed deletion or anonymization.

## Maintenance gate

When a provider, schema, host, process role, financial policy, feature flag, or capability status changes:

1. Update the relevant public page definition in `src/documentation.ts` and `src/openapi.ts` when the HTTP contract changes.
2. Update this traceability row, the relevant handbook chapter, and the handoff if the boundary changed.
3. Run `npm run docs:check`, typecheck, applicable focused tests, the complete test suites, and local browser QA.
4. Preserve page slugs and section IDs when possible. Add redirects before removing a published deep link.
