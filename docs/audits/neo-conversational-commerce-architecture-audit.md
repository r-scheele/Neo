# Neo Conversational Commerce Architecture Audit

> **Historical audit and remediation ledger.** This document preserves the 14 July 2026 findings, original runtime evidence, and phased remediation. Many “actual,” “missing,” and “incorrect” statements below intentionally describe the pre-remediation system and are not current architecture. Use the [engineering handbook](../handbook/README.md) for current behavior and the [21 July systemic reliability audit](neo-systemic-product-reliability-audit.md) for the active programme.

**Audit date:** 14 July 2026  
**Scope:** complete `neo-app` repository, with emphasis on WhatsApp ingestion, AI planning, commerce state, deterministic services, payments, delivery, observability, privacy, resilience, and evaluation.  
**Method:** source and schema inspection, documentation reconciliation, full automated verification, and targeted failure/concurrency probes.  
**Original change policy:** audit and implementation plan only. No production code was changed during the audit.

> Repository maintenance update, 14 July 2026: the project is now tracked in a private GitHub repository, has a baseline CI workflow, README, security guidance, dependency updates, and branch checks. The architectural findings below describe the audited runtime and remain open unless their implementation status is explicitly changed in a later audit.

## Implementation status

Safety Programme Phases 0, 1, and 2 are complete. PostgreSQL 17 is the only local, test, and production database; the current 648-test corpus runs with zero database-specific skips. Postgres owns runtime persistence, ordered worker claims, conversation locks/versions, payout-row, merchant payout-account, privacy-request, seller-waitlist, and Meta-catalogue synchronization serialization, payout/canonical-waitlist uniqueness, single-active payout-account and one-open privacy-request enforcement, and shared rate limits. Twenty-seven service slices plus the final compatibility-retirement slice cover all application, web, WhatsApp, worker, script, migration, fixture, and test callers. The public database contract is async-only, the blocking Postgres worker bridge and isolated SQLite test adapter are removed, and SQLite remains only in the historical one-way cutover reader.

The 18 July 2026 Conversational Execution Platform Core extraction programme is complete in `docs/NEO_PLATFORM_EXTRACTION_PLAN.md`. PX-00 through PX-14 establish Commerce-independent compilation/execution, runtime and composition-root turn dispatch, planner-provider contracts, goals/workflows/references/memory, policy and exact bindings, generic confirmations, grounded responses, tenant/domain/conversation/subject/payload-version persistence, deterministic state/replay migration, offline replay/evaluation directories, redaction/retention, interruption/resume, transition journals, correlated telemetry, and registered durable provider queues. Commerce dialogue, business, response, and provider meaning remain domain-owned while Core owns fail-closed lifecycle order. Historical Commerce application shapes remain compatible. Generic immutable execution records are separate from business records and verified legacy records migrate forward as Neo Commerce. No Finance, Healthcare, or other non-Commerce business module is implemented; neutral contract fixtures qualify Core boundaries without making a multi-domain product claim. Boundary tests reject Commerce imports and vocabulary from supported Core modules.

The implementation plan now extends through Phase 6. Phase 3B's guarded financial settlement, payout, refund, chargeback, reserve, and recovery paths are complete behind disabled production kill switches. Phase 4 adds deployed-provider certification and continuous financial reconciliation gates; Phase 5 owns seller operations and monetization; Phase 6 owns the later wishlists, gifts, negotiation, supplier-discovery, and geospatial-discovery backlog. Roadmap placement alone does not change marketable capability claims.

The guarded retention lane in `docs/NEO_RETENTION_PLAN.md` is implemented without changing the audit priority. Migrations `066` and `067`, `neo-conversation-tools-v23`, authoritative seller attention, buyer recent-order/post-purchase controls, cart-only reorder, saved intents, purpose consent, durable notification outcomes, deterministic personalisation, and retention metrics are present behind default-off flags. Seller attention, post-purchase, and reorder can be promoted sequentially to closed beta after their local gates. Saved-intent alerts and personalisation remain blocked by the open Phase 4 privacy-deletion/anonymisation finding plus exact template, provider-target, opt-out, and delivery-reconciliation evidence. No automatic courier modification, broad promotion, loyalty, or seller enquiry entity was added.

| Finding | Status | Implementation evidence |
|---|---|---|
| P0-1 address/order confirmation | Resolved in Safety Phase 0 | Migration `025_pending_actions.sql`, `src/pending-actions.ts`, staged address/cart handling, live pre-order quote, digest-bound WhatsApp confirmation, revalidation, replay/expiry/change tests. |
| P0-2 provider atomicity/recovery | Resolved in Safety Phase 1 | Migration `026_conversation_inbox_outbox.sql`, `src/durable-queue.ts`, `src/provider-runtime.ts`, transactional provider commands, stable keys, leases, reconciliation, dead letters, and audited CLI replay. |
| P1-1 durable receipt before planning | Resolved in Safety Phase 1 | Signed callbacks commit normalized/redacted `inbox_events` and return HTTP 200 before worker planning; invalid signatures return 401 and malformed signed events return sanitized 400 responses. |
| P1-2 conversation concurrency/order | Resolved in Safety Phase 2 | Unique conversation identity, provider occurrence/sequence markers, `SKIP LOCKED` claims, advisory locks, optimistic state versions, late read-only outcomes, and duplicate/multi-instance tests. |
| P1-3 production SQLite runtime | Resolved in Safety Phase 2 | Postgres is required for local, test, and production; the application contract, migration runner, scripts, fixtures, and workers are async-only; the blocking Postgres worker bridge, compatibility methods, and isolated SQLite test adapter are removed; load and historical copy gates remain covered. |
| P1-4 Paystack value validation | Resolved in Safety Phase 0 | Paystack now requires reference, allowed status, integer minor-unit amount, currency, order ID, and order number before confirmation. |
| P1-6 fabricated delivery claims | Resolved in Safety Phase 0 | Recommendation labels are neutral; delivery provider/service/fee/window/expiry appear only from a current quote. |
| Retention integration lane | Implemented but activation-gated | `docs/NEO_RETENTION_PLAN.md`, migrations `066`–`067`, Commerce retention modules, protected seller attention, WhatsApp post-purchase/reorder paths, and `test/retention.test.ts`. Proactive activation remains blocked by Phase 4 privacy and certification. |
| Rich buyer discovery Flow | Implemented but activation-gated | The unpublished default-off `buyer_checkout@1` now provides authoritative filters, up to twenty offers, bounded comparison, product detail, safe image preparation, and a one-store checkout lock. Selection remains Flow-local, completion stages only, and separate digest-bound confirmation retains order/payment authority. Meta asset validation/publication, physical-device testing, endpoint certification, and production enablement remain operational gates. |
| All other findings | Open | Retain their phased ownership below. |

## Executive verdict

Neo has the Phase 0/1 safety boundary, the completed Phase 2 async/Postgres cutover, five bounded Phase 3 slices, and all six guarded Phase 3B finance slices, but it is **not approved for general production money movement**. Live-provider certification, continuous financial reconciliation, risk-triggered escalation, privacy fulfilment, and the remaining quality/SRE gates still remain.

The strongest parts are the deterministic domain services, action-bound confirmation, durable provider boundary, Postgres concurrency controls, strict OpenAI structured-output schema, allowlisted state changes, inventory-ledger accounting, ownership checks, authenticated web surfaces, audit records, and broad unit/E2E coverage.

**Priority counts:** 2 P0, 8 P1, 7 P2, 3 P3.

**Top five remaining programme boundaries:**

1. Complete Phase 4.7 continuous provider-to-ledger reconciliation, owned financial alerts, ageing, and divergence drills.
2. Complete Phase 4.6 environment-scoped certification before enabling each Meta, payment/refund, courier, storage, or payout provider path in a deployed environment.
3. Complete privacy deletion/anonymization, replay/grading, durable telemetry, and deterministic release gates.
4. Finish automatic risk/failure escalation, external staff notification, broader goal dependencies, and conversational item-level cart mutation.
5. Keep Phase 5 seller operations/monetization and Phase 6 marketplace expansion outside public claims until their own end-to-end gates pass.

## Audit boundaries and evidence quality

- The local `.env` was used without exposing secrets. It is `APP_ENV=local`, SQLite, live Meta and OpenAI, mocked payments and logistics, and live integration tests disabled.
- At audit time the workspace contained no `.git` metadata, so branch/commit provenance and diff history could not be verified. The repository has since been initialized and published privately.
- At audit time no CI workflow existed under `.github/`. A baseline environment, typecheck, migration, test, and dependency-audit workflow has since been added; live-provider verification remains separate.
- Live Meta, OpenAI, Paystack, Flutterwave, Kwik, Sendbox, MinIO, Coolify, alerting, and production traffic behavior were not exercised. Where repository configuration exists but deployed state cannot be established, the status is **Cannot verify**.
- `graphify-out/graph.json` was useful for orientation but was stale relative to the live source. All conclusions below were rechecked against current files.

## Verification performed

| Check | Result |
|---|---|
| `npm test` | 272/272 passed after Safety Phases 0 and 1 |
| `npm run typecheck` | Passed |
| `npm run env:check` | Passed for the current local environment |
| `npm audit --omit=dev` | 0 known vulnerabilities |
| OpenAI planner quota-failure probe | Failure left 0 message events, 0 webhook events, and 0 processing-failure rows |
| Concurrent same-phone inbound probe | One request succeeded; one failed with `cannot start a transaction within a transaction`; only one inbound event persisted |
| Outbound provider-success/local-rollback probe | Provider send occurred twice across retries while no outbound event survived; one processing-failure row existed |

The dynamic probes used in-memory/test databases and injected provider doubles. They did not mutate the repository or live provider state.

## Original audited runtime map

The following map records the pre-remediation runtime inspected by the audit. It is retained as historical evidence and is superseded for P0-1, P0-2, P1-1, P1-4, and P1-6 by the implementation-status table and finding status notes above.

### Inbound WhatsApp path

1. `src/dev-server.ts:143-173` reads the complete POST body, obtains the signature, constructs provider adapters, and awaits `ingestWhatsAppWebhook()` before returning HTTP 202.
2. `src/whatsapp.ts:625-658` verifies the signature, parses/redacts the event, checks duplicate delivery, loads the most recent phone session, and calls `conversationPlanner.plan()` **before durable receipt**.
3. `src/whatsapp.ts:659-1045` begins a SQLite transaction, repeats the duplicate check, creates/reuses the user and session, applies structured state proposals, routes one primary intent, invokes a deterministic handler, sends the WhatsApp response, writes decision/failure records, updates session state, and commits.
4. `src/whatsapp.ts:2291-2321` sends to Meta before inserting the outbound `message_events` row.
5. `src/dev-server.ts:169-172` converts every non-signature failure—including model quota, timeout, provider failure, lock contention, or database errors—to HTTP 400.

### AI planning and validation

- `src/whatsapp.ts:3204-3344` defines a strict OpenAI Responses JSON schema and system prompt.
- `src/whatsapp.ts:2717-3151` normalizes enums/entities, constrains state paths, and blocks unrecognized values.
- `src/conversation-state.ts:183-257` merges allowlisted proposals into `metadata_json.commerceState` and synchronizes selected product/cart facts.
- `src/whatsapp.ts:2605-2675` reduces the rich plan to one legacy route and infers “executed tools” after handler execution; it does not execute a planner-produced dependency plan.
- `src/conversation-state.ts:286-307` derives a small set of failure flags.
- `src/conversation-review.ts:39-148` implements a structured grader, but only the manually invoked `scripts/review-conversations.ts` runs it.

### Commerce and provider boundaries

- Catalogue and stock: `src/catalog.ts`; tables `products`, `product_variants`, `inventory_ledger`, `meta_catalog_items`.
- Order and cart: `src/orders.ts`; tables `carts`, `orders`, `order_items`, `addresses`.
- Payment: `src/payments.ts`; tables `payments`, `payment_webhook_events`, `payment_receipts`.
- Delivery: `src/shipments.ts`; tables `shipment_quotes`, `shipments`, `tracking_events`, `shipment_webhook_events`.
- WhatsApp/decisions: migrations `006_whatsapp_channel.sql` and `024_conversation_decisions.sql`; tables `chat_sessions`, `message_events`, `whatsapp_webhook_events`, `conversation_decisions`, `conversation_failures`, `conversation_quality_reviews`, `conversation_processing_failures`.
- Human operations: admin reconciliation, disputes, identity review, and privacy review exist in `src/admin.ts`, `src/disputes.ts`, `src/identity.ts`, `src/privacy.ts`, and `src/web.ts`; there is no general conversational handoff case.
- Persistence: `src/db.ts:3-20` fixes `AppDatabase` to Node `DatabaseSync`; `src/env.ts:183-189` explicitly rejects a non-SQLite runtime URL. `src/postgres-migrations.ts` migrates schemas only.

```mermaid
sequenceDiagram
    participant M as Meta WhatsApp
    participant H as Node HTTP server
    participant P as OpenAI planner
    participant DB as SQLite
    participant D as Deterministic services
    participant X as Payment, courier, or Meta API

    M->>H: Signed webhook
    H->>H: Read body and verify signature
    H->>DB: Duplicate lookup
    H->>P: Plan current turn
    Note over H,P: No durable inbound receipt yet
    P-->>H: Strict structured plan
    H->>DB: BEGIN
    H->>DB: Insert inbound and webhook rows
    H->>D: Route one primary intent
    D->>DB: State, inventory, order, payment writes
    D->>X: External side effect
    X-->>D: Provider success
    D->>DB: Persist provider result/outbound event
    H->>DB: Persist decision and session, COMMIT
    H-->>M: HTTP 202
    Note over DB,X: DB rollback cannot undo provider success
```

## Capability matrix

The allowed status vocabulary is used exactly as requested.

| Capability | Status | Evidence and gap |
|---|---|---|
| Structured conversation state | Implemented for supported WhatsApp workflows | Rich buyer state carries durable cart/version data, while goal rows and tool runs record exact progress for every supported buyer/seller intent. AQ4 provides bounded references and named resume checkpoints; AQ6 completes the route inventory and exact completed-tool evidence, including seller catalogue, customer-follow-up, and protected-handoff goals. Platform-wide tenant expansion remains separate work. |
| Model-assisted interpretation | Implemented | The strict Responses JSON schema now includes a semantic turn delta with dialogue acts, goal/constraint operations, references, and clarification intent beside confidence, entities, intents, and confirmation proposal. Backend normalization and policy validation remain authoritative. |
| Multi-intent handling | Partially implemented | Multiple intents/entities are stored, but runtime executes one primary legacy route and no dependency graph. |
| Deterministic tools and validation | Implemented for supported WhatsApp workflows | `neo-conversation-tools-v20` registers every supported buyer/seller read and action with explicit dependencies, authorization, and idempotency. Backend execution and grounded response facts are persisted and validated; the model cannot call a domain service directly. |
| Resumable goals | Implemented for supported WhatsApp workflows | `conversation_goals`, `conversation_tool_runs`, bounded references, and shadow checkpoints cover buyer cart/order/support recovery plus seller registration/product/payout/order/customer workflows. Every resume revalidates actor/subject ownership and current state before a read or explicitly confirmed action. General compensation graphs remain separate work. |
| Confidence and recovery | Implemented for supported WhatsApp workflows | AQ3/AQ4 provide persisted recovery and safe interruption/resume; AQ5 adds offline diff, grading, failure clustering, reviewed regression intake, and quality alerts. AQ6 completes shared-contract coverage for all inventoried WhatsApp routes. |
| Human escalation | Foundation implemented | Direct requests create an owned SLA-bound support case with explicit none, subject, or conversation automation scope. AQ5 makes repeated failures, low-confidence consequential turns, and support cases automatically eligible for escalation in the quality dashboard; external staff notification remains open. |
| Failure detection | Partially implemented | Deterministic flags plus durable quality operations now surface loops, stale constraints, failed no-result recovery, corrections, tool/provider errors, overdue support SLA, and escalation eligibility. Full latency/distributed/provider and abandonment telemetry remains open. |
| Asynchronous grader | Implemented with bounded operations | Durable jobs apply an always-grade risk policy plus deterministic ordinary sampling. Atomic claims, cross-run attempt ceilings, per-run provider-call and estimated-cost ceilings, outage persistence, versioned rubric/layer results, human approval, and idempotent regression intake are tested. Scheduling and live provider operations remain deployment concerns. |
| Evaluation suite | Implemented for supported WhatsApp workflows | The 12-turn full-runtime benchmark, live planner corpus, replay parity/tamper tests, grading ceilings, clustering/intake, dashboard signals, alerts, and complete isolated/PostgreSQL corpus cover every AQ6 route. Success, empty/denied/stale, retry/concurrency, provider ambiguity, action binding, receipt binding, redaction, and zero-effect replay boundaries are exercised. Mandatory live-model thresholds and exhaustive external-provider matrices remain deployment gates. |
| Versioning and replay | Implemented for supported WhatsApp workflows | AQ5 records one redacted integrity-hashed envelope per decision and provides SELECT-only export, offline integrity/layer diff, and strict candidate capture. `neo-conversation-candidate-adapter-v21` replays every inventoried WhatsApp read/action with zero database/provider effects. Governance and buyer actions require HMAC-attested exact result evidence; seller actions require independently loaded durable receipts plus authority/checkpoint/fulfilment bindings. Authorization, result, receipt, session, actor, subject, and redaction tampering fail closed. |
| Tracing and observability | Partially implemented | JSON logs and in-process counters remain, while AQ5 adds persistent grading state, cost/provider-attempt accounting, durable quality signals, deduplicated alerts, and a protected dashboard. Distributed traces, global SLOs, queue/provider latency telemetry, and business-funnel observability remain open. |
| Privacy and deletion | Incorrectly implemented | Intake/review exists, but “completed” only changes request status; no deletion/anonymization or retention enforcement exists. |
| Idempotency | Implemented for the current single-instance provider boundary | Callback receipts and Meta/payment/courier commands have durable unique keys, ordering, leases, restart recovery, reconciliation, dead letters, and audited replay. Multi-instance proof remains Phase 2. |
| Concurrency and message ordering | Missing | No per-session queue/lock, provider timestamp/sequence, optimistic version, or conflict retry. Concurrent use of one SQLite connection fails. |
| Provider failure handling | Partially implemented | Durable receipt, asynchronous processing, bounded retries, dead letters, stable payment references, and ambiguous Meta/courier reconciliation are implemented. Circuit breaking and production telemetry remain later gates. |
| End-to-end production behavior | Cannot verify | Local mocked E2E is strong, but deployed callbacks, credentials, worker recovery, load, alerts, and live PSP/courier behavior were not run. |

## Prioritized findings

### P0-1 — Address completion is treated as order/payment confirmation

- **Status (14 July 2026): Resolved in Safety Programme Phase 0.** Address and cart payloads stage validated data only. `place_order` uses a one-time canonical payload digest and action-specific WhatsApp reply ID; execution revalidates price, stock, pickup/address binding, quote, and expiry before creating the address/order/payment.

- **Expected:** address collection is a data step; a buyer must see and explicitly confirm a server-calculated order summary bound to product, variant, quantity, address, delivery choice/quote, total, currency, and expiry before Neo creates an order or initiates payment.
- **Actual/evidence:** `src/whatsapp.ts:1514-1559` creates the address, reserves inventory via `createOrderFromVariant()`, calls `initiatePaymentAsync()`, and sends payment instructions immediately when the address Flow returns. `src/whatsapp.ts:3184-3193` globally counts any address Flow, catalogue order, or recommendation selection as confirmation.
- **Reproduction:** select a native catalogue item, submit the address Flow, and observe an order/payment in `buyer_order_payment_pending` without a final “place order” response.
- **Impact/root cause:** a data-entry response authorizes a consequential action; confirmation is inferred from transport/UI state rather than a backend-owned action digest.
- **Remediation/test:** introduce `pending_actions` with action type, canonical payload hash, displayed total, expiry, and status; accept only a matching one-time confirmation. Add negative tests for selection, cart, address submission, stale confirmation, changed stock/price/address, and replay.

### P0-2 — External side effects are not atomic or idempotently recoverable

- **Status (14 July 2026): Resolved in Safety Programme Phase 1 for the supported single-instance runtime.** Provider commands are committed to `outbox_commands` with stable keys before delivery. Worker leases recover after restart; known transient failures back off; ambiguous Meta/courier outcomes reconcile; completed commands persist provider references; dead letters and replay/reconciliation actions are visible and audited.

- **Expected:** durable state commits before provider delivery through a transactional outbox; every external command has a stable idempotency key and retry/reconciliation state.
- **Actual/evidence:** `src/whatsapp.ts:2291-2321`, `src/payments.ts:625-653`, and `src/shipments.ts:256-355` call providers before local persistence. WhatsApp calls often occur inside the outer transaction. Flutterwave generates a new random `tx_ref` per call (`src/payments.ts:280-306`). Shipment booking uses a process-local `Map` guard only.
- **Reproduction:** inject an outbound provider that succeeds, then force the `message_events` insert to violate its unique key. Retrying the inbound event sends twice while no outbound row from the failed attempts survives. The audit probe observed exactly that.
- **Impact/root cause:** duplicate messages, payment sessions, or courier bookings and unreconcilable provider/local divergence after crash, lock error, or constraint failure.
- **Remediation/test:** add `inbox_events`, `outbox_commands`, command status/attempts, stable idempotency keys, provider reconciliation IDs, and a worker. Test provider-success/DB-failure, crash after claim, timeout with later success, duplicate worker claim, and replay.

### P1-1 — OpenAI runs before durable inbound receipt

- **Status (14 July 2026): Resolved in Safety Programme Phase 1.** The HTTP layer verifies and durably stores a redacted provider envelope before returning HTTP 200. Planning and callback processing run from `inbox_events` in the database-backed worker, with leases, typed errors, retries, dead letters, and replay.

- **Expected:** verify and durably store the provider event, acknowledge Meta quickly, then plan asynchronously with retries/dead-letter handling.
- **Actual/evidence:** `src/whatsapp.ts:625-658` invokes the planner before `BEGIN` or any insert. `src/dev-server.ts:143-173` waits synchronously and maps non-signature failures to HTTP 400.
- **Reproduction:** a planner double throwing `429 insufficient_quota` produced zero inbound messages, zero webhook rows, and zero processing failures.
- **Impact/root cause:** quota, timeout, malformed structured output, or process death can lose visibility and depend on undocumented provider redelivery behavior.
- **Remediation/test:** persist a minimal redacted inbox envelope first, return 200/202 after commit, and process in a worker with typed retryability. Assert durable receipt and later recovery for every planner failure class.

### P1-2 — Same-conversation concurrency and out-of-order messages are unsafe

- **Status (14 July 2026): Resolved in Safety Programme Phase 2.** Postgres inbox claims partition conversations, advisory locks serialize handlers, state updates compare versions, and provider ordering markers classify late events as read-only with fresh-confirmation recovery.

- **Expected:** events for one conversation are serialized by provider timestamp/sequence; duplicates and stale events are deterministically rejected or reconciled; state updates use optimistic versions.
- **Actual/evidence:** `chat_sessions` has only a non-unique `(channel, phone_number)` index (`db/migrations/006_whatsapp_channel.sql`), no version, and no provider occurrence time. `ingestWhatsAppWebhook()` uses one shared `DatabaseSync` connection and unconditional session updates.
- **Reproduction:** two distinct simultaneous events for the same phone caused one success and one `cannot start a transaction within a transaction`; the failure was not recorded because it occurred before the decision catch boundary.
- **Impact/root cause:** dropped turns, state overwrite, duplicate sessions, incorrect selection/order context, and unsafe horizontal scaling.
- **Remediation/test:** Postgres unique session identity, inbox sequence/timestamp, advisory lock or partitioned queue by conversation ID, `state_version`, compare-and-swap update, and conflict retry. Add concurrent, late, and duplicate-delivery tests.

### P1-3 — Production runtime is SQLite-only

- **Status (15 July 2026; PostgreSQL-only test retirement 18 July 2026): Resolved in Safety Programme Phase 2.** Postgres is required for local, test, and production, the public database contract and every caller are async-only, and blocking Postgres worker operations, compatibility methods, and the isolated SQLite test adapter are removed. The full current suite runs on PostgreSQL; the historical one-way cutover reader and its copy-verification gate remain separate.

- **Expected:** the documented production Postgres target backs all runtime services and supports multiple workers/instances safely.
- **Actual/evidence:** `src/db.ts:3-20` aliases every service to `DatabaseSync`; `src/db.ts:66-81` accepts only `file:` URLs; `src/env.ts:183-189` rejects Postgres runtime URLs. `src/postgres-migrations.ts` only applies schema.
- **Reproduction:** configure `DATABASE_URL=postgres://...`; environment validation rejects it before startup.
- **Impact/root cause:** single-instance deployment, process-local locking/rate limits, write contention, weak failover, and inability to implement reliable workers.
- **Remediation/test:** introduce a small async query/transaction interface, port services incrementally, run the suite against real Postgres, and remove production SQLite acceptance only after parity/load/recovery tests.

### P1-4 — Paystack success is accepted without amount/currency validation

- **Status (14 July 2026): Resolved in Safety Programme Phase 0.** Signed Paystack events fail closed when reference, status, minor-unit amount, currency, order ID, or order number is missing or mismatched.

- **Expected:** every PSP confirmation is signed and must match provider reference, order identity, amount, currency, and allowed status.
- **Actual/evidence:** `src/payments.ts:238-269` parses Paystack reference/status/customer but not `data.amount` or `data.currency`. Generic checks at `src/payments.ts:745-750` run only when those optional fields are present. Flutterwave does supply them.
- **Reproduction:** send a correctly signed Paystack `charge.success` fixture with the stored reference but a different amount; the parser omits the mismatched amount and the payment can be confirmed.
- **Impact/root cause:** underpayment can mark an order paid if a reference is reused or provider payload/account state is inconsistent.
- **Remediation/test:** require and normalize Paystack amount/currency; reject absent or mismatched values; optionally verify transaction server-to-server before fulfilment. Add signed mismatch, missing field, replay, and cross-order tests.

### P1-5 — Rich multi-intent plans do not drive deterministic tool execution

- **Status (15 July 2026): Resolved across Phase 3 slices 1–2 for the current tool inventory.** A typed registry classifies every declared tool by read/action kind, dependencies, authorization, and idempotency. Backend-owned requirements supplement model output for authenticated order status, privacy deletion, and digest-bound order confirmation. Catalogue, inventory, reputation, and buyer-owned order facts execute before response composition; privacy/order/payment actions use registered executors; confirmed checkout records revalidated product/inventory/courier facts; missing or unauthorized tools persist explicit blockers. Post-handler result-shape inference has been removed.

- **Expected:** a compound turn becomes an ordered read/action plan; every required fact is produced by a typed tool before response generation.
- **Actual/evidence:** `compileConversationToolPlan()` expands dependencies in a stable order, `executeConversationReadPlan()` performs public and buyer-authenticated reads, and `executeRegisteredConversationAction()` enforces registry authorization/idempotency metadata around privacy and claimed pending-action writes. WhatsApp merges explicit executions only; missing delivery evidence fails closed until exact-address quote revalidation succeeds.
- **Reproduction:** “Make it blue size 42, two pieces, deliver tomorrow to Lekki, and is the seller trusted?” preserves some entities but does not execute delivery/trust dependencies or compose a grounded answer.
- **Impact/root cause:** stored structured plans overstate runtime capability; compound questions can be partially ignored while the commerce flow advances.
- **Remediation/test:** build a backend plan compiler with read dependencies, action dependencies, authorization, confirmation gates, and response composition. Fail closed when a required tool is absent.

### P1-6 — Delivery speed and promises are fabricated from unrelated data

- **Status (14 July 2026): Resolved in Safety Programme Phase 0.** Catalogue ranking uses `Best value`, `In stock`, and `Popular`; free-text delivery promises are not rendered. Confirmable delivery copy requires a current adapter quote with provider, service, fee, window, and expiry.

- **Expected:** delivery labels and promises come only from a courier/serviceability quote or explicit seller fulfilment data with provenance and expiry.
- **Actual/evidence:** `src/whatsapp.ts:1048-1069` labels the highest-stock result “Fastest delivery.” `deliveryPromiseFromResult()` at `src/whatsapp.ts:4849-4857` extracts “today/tomorrow/delivery” from free-text catalogue/store/merchant text.
- **Reproduction:** create a high-stock product with no courier quote and observe “Fastest delivery”; add “tomorrow” to descriptive copy and observe a tomorrow promise.
- **Impact/root cause:** misleading buyer commitments, support burden, and loss of trust; ranking conflates availability with logistics performance.
- **Remediation/test:** remove the label until `getDeliveryOptions` returns a quote; store provider/service/fee/window/expiry; test no-quote, expired quote, unsupported route, and changed address.

### P1-7 — General human escalation was missing

- **Status (15 July 2026): Partially resolved by the Phase 3 slice 4 foundation.** Migration `031_support_cases.sql` and `src/support.ts` provide one idempotent open case per conversation, append-only events, support ownership, severity-based SLA deadlines, transcript and resume checkpoints, audited assignment/resume, and durable automation pause. WhatsApp detects direct handoff before planning, suppresses planner and tool execution for every message while open, and appends the conversation. The protected support-admin queue requires CSRF, self-assignment, resolution notes, and matching ownership before it reactivates automation. A two-connection Postgres race proves one case and one creation audit. Automatic high-risk, repeated-failure, dispute, and payment routing plus external staff notification remain open. The 306-test corpus passes across 302 applicable isolated-SQLite tests and all 306 real-Postgres tests.

- **Expected:** high-risk, low-confidence, repeated-failure, user-requested, dispute, and payment cases can pause automation and create an owned support case with transcript, SLA, status, and resume control.
- **Actual/evidence:** `src/conversation-state.ts:301-303` only adds `human_escalation` to a decision flag. No support/handoff table, queue, owner, notification, or routing module exists. Admin dispute workflows do not cover general conversation handoff.
- **Reproduction:** send “I need a human”; Neo records a flag but does not create an operational case or stop autonomous routing.
- **Impact/root cause:** users can be trapped in failing or sensitive flows; staff cannot discover, own, or safely resume cases.
- **Remediation/test:** add `support_cases`/`support_case_events`, risk rules, ops inbox, notification, automation pause, assignee/SLA, transcript snapshot, and explicit resume/close. Test escalation idempotency and AI suppression while open.

### P1-8 — Privacy completion does not delete or anonymize data

- **Expected:** a completed verified deletion request executes a documented retention policy across messages, raw webhooks, state, uploads, AI review data, audit snapshots, and provider data, preserving only legally required pseudonymized records.
- **Actual/evidence:** `src/privacy.ts:79-107` changes request status and notes only. Raw payload is duplicated in `message_events.raw_payload` and `whatsapp_webhook_events.payload_json`; no retention/purge job exists. Reviewer redaction only covers email, Nigerian phone, and labeled NIN/BVN (`src/conversation-state.ts:543-548`).
- **Reproduction:** mark a privacy request completed and query the related session/messages/raw payloads; they remain unchanged.
- **Impact/root cause:** the UI can claim completion without executing data-subject deletion; addresses, order references, payloads, and audit snapshots remain exposed.
- **Remediation/test:** define field-level retention, build a deletion/anonymization orchestrator with legal holds and provider callbacks, minimize raw payload duplication, and prove post-condition queries in tests.

### P2-1 — Commerce state is a snapshot, not a resumable goal model

- **Status (16 July 2026): Partially resolved through Phase 3 slice 4, completed AQ3, and completed five-slice AQ4.** Normalized buyer-owned carts, versioned totals, durable executable-goal checkpoints/blockers, per-decision tool runs, backend hydration, and operational human handoff are implemented. Migrations `050`–`052` and the conversation shadow/policy/response modules provide versioned goals, grounded facts, bounded references, semantic operations, and response composition. Migration `053` adds structured seller workflow checkpoint data. Buyer product/cart/order references and seller registration/product/payout/order/customer references are fresh, session bounded, and revalidated against live catalogue, ownership, mapping, or state facts. Product draft resume survives session-metadata expiry but cannot publish; verification and payout resume only return current protected reads and cannot create provider evidence or money movement. Seller order/customer resume remains UI-only. Buyer termination preserves durable cart/address/order/payment/refund/delivery state and an awaiting checkout requires its exact cancellation. Support suppresses all referent routing until admin resume. Transcripts prove expiry, cross-session isolation, support suppression, checkout precedence, and zero accidental product, financial, order, or customer-message actions. General compensation and complete legacy-workflow coverage remain open.

- **Expected:** explicit goals have IDs, dependencies, status, checkpoint, blocking question, expiry, and safe resume policy.
- **Actual/evidence:** `activeGoals` contains only type/status and is overwritten each turn (`src/conversation-state.ts:97-103,220-223`). Cart synchronization replaces the cart with one item (`:246-249`). Checkout data is split among ad hoc metadata objects.
- **Impact:** cross-topic interruptions, multi-item requests, and long-running checkout cannot resume reliably.
- **Remediation/test:** versioned `conversation_state` plus normalized `conversation_goals`, `goal_steps`, and `pending_actions`; test interruption/resume, changed facts, expiry, and compensation.

### P2-2 — Failure detection and grading are not operational

- **Expected:** typed failure taxonomy, severity, first-failure stage, automated sampling, always-grade high-risk actions, retry/cost controls, clusters, and alert thresholds.
- **Actual/evidence:** `detectConversationFailures()` checks a few regex/state conditions; `conversation_processing_failures` hardcodes `tool_error`; `reviewPendingConversations()` is only called by a manual script.
- **Impact:** loops, abandonment, latency, malformed outputs, provider outages, and unsafe near-misses are not found automatically.
- **Remediation/test:** emit stage-specific failure events, queue reviewer jobs, version rubrics, sample routine turns, always grade financial/escalated turns, and test reviewer outage/budget exhaustion.

### P2-3 — Decisions are not fully versioned or replayable

- **Expected:** immutable input envelope and versions for model snapshot, prompt, response schema, tool schemas, policy, state schema, and release, plus latency/tokens/cost/retry trace.
- **Actual/evidence:** migration `024_conversation_decisions.sql` records planner and provider response ID, AQ2 migration `051` adds semantic-delta and dialogue-policy evidence, and AQ3 migration `052` adds the grounded composer version and structured response composition. Prompt schema, tool schema, state schema, release, token, cost, latency, and retry versions/metrics remain absent.
- **Impact:** a historical failure cannot be reproduced or compared safely after prompts/models/tools change.
- **Remediation/test:** add version columns and `conversation_runs`/`tool_invocations`; provide offline replay that never executes writes or external sends.

### P2-4 — Observability is insufficient for production operations

- **Expected:** persistent metrics/traces and alerts for ingest age, queue depth, lock conflicts, provider latency/error, tool failure, abandonment, payment divergence, cost, and handoff SLA.
- **Actual/evidence:** `src/observability.ts` still provides JSON logs and in-memory runtime counters. AQ5 separately persists conversation grading/cost state and deduplicated quality alerts, with a protected dashboard for loops, stale constraints, no-result recovery, corrections, tool/provider errors, and handoff SLA. End-to-end distributed traces and global provider/queue/payment SLO telemetry remain absent.
- **Impact:** incidents can remain invisible until customer reports arrive.
- **Remediation/test:** OpenTelemetry trace IDs from provider event through tool/outbox, durable metrics, SLOs, redacted logs, dashboards, and synthetic canaries.

### P2-5 — Evaluation is planner-heavy and not a release gate

- **Status (17 July 2026): Partially resolved through completed AQ5 and four AQ6 slices.** The versioned 12-turn contract runs recorded outputs through the real isolated WhatsApp/database/catalogue path and proves state/tool/response properties plus zero order/payment/outbox writes. AQ5 adds immutable replay evidence, SELECT-only export, offline layer diff, exact-budget candidate capture, risk-based grading, first-failure clustering, reviewed regression intake, and durable dashboard/alert signals. AQ6 adds typed public group-deal replay, authorization-aware buyer order tracking replay with frozen actor/order-buyer evidence and no auth-challenge creation, merchant-owner-bound seller order list/detail replay, and merchant-owner-bound seller payout summary replay. Payout replay reuses only persisted ledger totals, balances, and eligibility/readiness with no database/provider access, financial write, verification/account mutation, transfer, reconciliation, or money-moved claim. The architecture plan owns an explicit read-first, action-later slice queue through a final inventory of every WhatsApp buyer/seller route; bare continuation work must follow that queue and its full verification gate. Live-model CI threshold gating and broader authenticated/action workflow coverage remain open.

- **Expected:** deterministic unit, multi-turn transcript, safety, concurrency, replay, failure injection, Postgres integration, live contract, and regression gates in CI.
- **Actual/evidence:** AQ0–AQ5 add deterministic full-runtime transcripts, policy/composition evidence, failure-path tests, immutable replay, public-read candidate execution, bounded live candidate capture, risk grading, reviewed intake, and durable quality alerts. The benchmark is not yet a mandatory live-model release threshold and most authenticated/action workflows still lack replay adapters.
- **Impact:** excellent intent accuracy can mask unsafe runtime behavior.
- **Remediation/test:** add scenario fixtures that assert state diffs, tool calls, messages, and side effects; make offline gates mandatory and run budgeted live canaries separately.

### P2-6 — Buyer cancellation/refund and real cart mutation are absent from conversation tools

- **Status (15 July 2026): Partially resolved through Phase 3 slice 5 and Phase 3B.6.** Native WhatsApp carts persist every same-shop item with buyer ownership, versioned totals, idempotent replacement, audit history, and pending-action revalidation. Cross-seller and cross-shop carts fail without writes. Same-shop multi-item checkout now binds every item and its stock/price version, aggregates delivery weight, atomically reserves inventory, creates one order/payment, and converts only the confirmed cart version. Buyer-owned unpaid cancellation and refund intake use registered tools, exact snapshot revalidation, digest-bound confirmation, audit records, and per-order advisory locks. Cancellation releases inventory atomically and concurrent replay compensates once. Refund intake requires a captured payment and legal order state; the separate 3B.6 finance lifecycle now adds stable PSP refund commands, durable evidence, compensation, payout holds, and buyer/seller/operations notification. Conversational item-level cart mutation remains open.

- **Expected:** authenticated, state-valid, idempotent cancellation/refund requests and add/update/remove cart tools.
- **Actual/evidence:** `cancel_order` and `request_refund` have buyer-owned WhatsApp execution routes and registered pending-action contracts; normalized carts are live. Phase 3B.6 adds refund outbox commands, durable callbacks, reserve/negative-balance handling, original-allocation compensation, provider polling, and protected operations. Item-level add/update/remove conversation tools remain absent.
- **Impact:** incomplete post-order recovery and misleading multi-item/cart state.
- **Remediation/test:** implement normalized cart/items, cancellation eligibility, refund command/outbox, payout hold/stock compensation, and buyer/seller notices.

### P2-7 — Provider failure policies are inconsistent

- **Status (14 July 2026): Partially resolved in Safety Programme Phase 1.** Provider command requests now carry command ID, stable idempotency key, attempt, timeout, and trace context. Flutterwave references are stable; queue failures use bounded backoff; unknown Meta/courier timeout outcomes reconcile. Circuit breakers and durable provider SLO telemetry remain open.

- **Expected:** each adapter declares timeout, retryability, idempotency, reconciliation, circuit breaking, and safe customer copy.
- **Actual/evidence:** OpenAI has bounded retry and timeout; Meta has timeout but no durable retry; Paystack initialization has no timeout signal; Flutterwave has timeout but random retry reference; image-send failures are swallowed while other send failures roll back; HTTP errors expose internal messages.
- **Impact:** unpredictable recovery and poor customer/provider behavior during partial outages.
- **Remediation/test:** common provider error types and command policy, bounded exponential backoff with jitter, circuit breaker, reconciliation jobs, and sanitized responses.

### P3-1 — Core orchestration modules are too large

- **Evidence:** `src/whatsapp.ts` is about 4,874 lines and `src/web.ts` about 4,398 lines.
- **Impact:** ownership boundaries, side-effect review, and focused testing are difficult.
- **Remediation:** after safety architecture lands, extract ingest, planning, plan compiler, workflow handlers, response rendering, and provider delivery behind explicit interfaces; do not perform a cosmetic rewrite first.

### P3-2 — Typecheck excludes operational scripts

- **Evidence:** `tsconfig.json` includes only `src/**/*.ts` and `test/**/*.ts`, while eval, review, seed, Meta, and repair scripts live under `scripts/`.
- **Impact:** production-adjacent tooling can drift without compiler enforcement.
- **Remediation:** add a scripts tsconfig or include scripts in the main typecheck and CI.

### P3-3 — Generated architecture graph and docs can drift

- **Evidence:** `graphify-out/graph.json` line/function references did not match current source; documentation still describes claims that stronger runtime evidence qualifies.
- **Impact:** future implementation may start from stale topology or capability assumptions.
- **Remediation:** regenerate the graph after architecture changes and add lightweight documentation assertions/review ownership.

## Deterministic tool inventory

| Tool/capability | Current implementation | Authorization/validation | Idempotency | Failure behavior | Status |
|---|---|---|---|---|---|
| `searchProducts` | `searchPublishedProducts()` in `src/catalog.ts` | Published, active, in-stock filtering; normalized query | Read-only | Empty result/recovery UI | Implemented |
| `getProductDetails` | `publishedCatalogueVariant()` | Published/in-stock lookup | Read-only | Missing selection recovery | Implemented |
| `checkInventory` | Embedded catalogue query and `reserveInventory()` | Server-side stock ledger | Transactional locally | Rejects insufficient stock | Partially implemented |
| `calculateDeliveryQuote` | Shipment quote for seller dispatch | Order/merchant/address checks | Persisted quote, process-local booking lock | Not available in buyer planning | Partially implemented |
| `getSellerReputation` | Verification field in catalogue result | Server-side merchant record | Read-only | Review metrics not used | Incorrectly implemented |
| `createCart` | `replaceActiveBuyerCart()` and normalized `carts`/`cart_items` | Buyer and merchant scope; published active stock validation | Advisory lock, one-active partial index, idempotent same-content replay | Rejects cross-seller, unavailable, and insufficient-stock items | Implemented for native WhatsApp carts |
| `updateCart` | `replaceActiveBuyerCart()` | Buyer ownership plus merchant/channel scope | Versioned atomic replacement and audit | Multi-item order conversion remains deliberately blocked | Partially implemented |
| `createOrder` | `createOrderFromVariant()` | Caller ownership/context; stock/price server-side | Inventory transaction, no command key | Rejects invalid state/stock | Partially implemented |
| `getOrderStatus` | `advanceOrderTracking()`/order services | Phone ownership and magic-link session | Read-only; repeated link suppression | Safe not-found/ownership copy | Implemented |
| `initiatePayment` | Paystack/Flutterwave adapters | Order state and server total | Existing local payment check; provider gaps | Provider success may precede DB persistence | Incorrectly implemented |
| `verifyPayment` | Signed webhooks and event dedup | Reference/status; Flutterwave amount/currency | Unique provider event | Paystack omits amount/currency | Partially implemented |
| `cancelOrder` | `cancelUnpaidOrderByBuyer()` | Buyer ownership, exact snapshot, advisory lock, pending action | Digest-bound command key | WhatsApp route | Implemented for unpaid pre-fulfilment orders |
| `requestRefund` | `requestOrderRefundByBuyer()` | Buyer ownership, captured payment, legal state, pending action | Digest-bound command key; PSP command disabled | WhatsApp intake route | Intake implemented; provider movement deferred to Phase 3B |
| `requestHumanSupport` | Failure flag only | None | None | No operational case | Missing |

Additional seller-order, payout-account, privacy, review, dispute, catalogue, customer-follow-up, Meta catalogue/Flow, and admin reconciliation functions exist. They should be registered in the same typed command/read-tool registry rather than inferred from a completed handler.

## Data model assessment

### What is sound

- UUID primary keys, foreign keys, append-only inventory ledger, order items, payment/shipment webhook event IDs, and audit logs provide a useful deterministic base.
- Provider webhook event uniqueness protects sequential duplicate payment, shipment, and WhatsApp deliveries.
- Private upload metadata and protected readback separate evidence from public assets.
- Conversation decisions preserve previous/next commerce snapshots and tool/failure summaries.

### Required schema changes

1. `inbox_events`: provider/channel/event/message IDs, conversation key, occurred time/sequence, payload hash/redacted envelope, receive status, attempts, next attempt, error class, lease, and timestamps.
2. `outbox_commands`: command type, aggregate/action IDs, stable idempotency key, canonical payload, provider, status, attempts, lease, provider reference, reconciliation status, and error.
3. `chat_sessions`: unique channel/phone identity (or tenant/channel/external-user), `state_version`, state schema version, automation status, and latest ordered event marker.
4. `conversation_goals`, `goal_steps`, and `pending_actions`: dependencies, blockers, canonical action digest, displayed summary, expiry, confirmation, completion/compensation.
5. `tool_invocations`: tool/schema version, validated input/output, authorization decision, latency, retries, error class, and side-effect command ID.
6. `conversation_runs`: model/prompt/schema/policy/release versions, token/cost/latency, replay envelope, and trace ID.
7. `support_cases` and events: reason/severity, owner, SLA, transcript snapshot, paused automation, resolution, and resume point.
8. Normalized `cart_items`; explicit cart version and totals. Avoid pretending a metadata singleton is a durable cart.
9. Retention/legal-hold metadata and deletion execution ledger.

Use Postgres constraints for enums/statuses where practical, partial unique indexes for one open payment/action/case, row-level locking for inventory/order transitions, and unique business idempotency keys. Tenant/store/user scope must be explicit on every write command even if Neo initially operates one platform tenant.

## Test and evaluation assessment

### Existing strengths

- The 393-test corpus passes against real Postgres; 383 applicable tests pass in isolated SQLite with 10 Postgres-only concurrency cases skipped. Coverage includes domain transitions, signed webhooks, duplicate event IDs, ownership, CSRF/rate limits, private uploads, Meta catalogue/Flow behavior, grounded literal product follow-ups, seller workflows, checkout, payment, shipment, reviews, privacy intake, and migration transformations.
- The OpenAI planner schema is strict and its live corpus is unusually broad for intent, Nigerian English/Pidgin interpretation, typos, role switching, and unsafe direct payment/refund requests.
- The live full-conversation canary now seeds an isolated catalogue and runs exact product language, obvious typo recovery, targeted-or-grounded ambiguous spelling, and explicit no-stock behavior through the actual WhatsApp session, deterministic router, tool plan, and catalogue search. Moderate planner confidence no longer overrides a complete read-only product query. The candidate model must also pass the existing 18-scenario buyer/seller planner smoke before deployment.
- Service modules are testable with in-memory SQLite and provider doubles.

### Critical missing tests

- Same-conversation concurrency with distinct events; duplicate race; out-of-order and late events.
- Durable receipt during model timeout/quota/malformed output; replay after restart.
- Provider success followed by local crash/rollback for WhatsApp, payment, and shipment.
- Action-bound confirmation: stale/changed summary, replay, wrong action, address-only response, selection-only response.
- Paystack amount/currency mismatch and missing required fields.
- Multi-turn compound flows asserting state, required tools, final grounded response, and no unintended action.
- Automatic risk-triggered escalation, staff notification, and SLA alert delivery beyond the implemented queue overdue count.
- Deletion/anonymization post-conditions and legal hold.
- Real Postgres transactions, isolation, advisory locks, worker leasing, and migration parity.
- Model refusal, context overflow, invalid JSON/schema, high latency, tool timeout, provider 429/5xx, circuit breaker, and safe customer copy.
- Payment/order/shipment reconciliation after duplicate, conflicting, or out-of-order callbacks.
- Load/soak tests for webhook acknowledgment latency and worker backlog.

The live AI corpus remains a separate cost-controlled canary. The mandatory release gate is deterministic: versioned recorded planner fixtures, plan-compiler tests, transcript/state/tool assertions, and failure-injection tests. Any conversation-model or prompt change additionally runs both live planner coverage and the isolated full-conversation canary; neither replaces the deterministic gate. High-risk production conversations should also be sampled to the asynchronous grader, with all financial and escalated turns always reviewed.

## Target architecture

```mermaid
flowchart LR
    Meta["Meta webhook"] --> Ingest["Thin verified ingest"]
    Ingest --> Inbox[("Postgres inbox_events")]
    Ingest --> Ack["Immediate 200/202"]
    Inbox --> Seq["Conversation-partitioned worker"]
    Seq --> Planner["Versioned model interpreter"]
    Planner --> Compiler["Deterministic plan compiler"]
    Compiler --> Reads["Read tools"]
    Compiler --> Confirm["Pending action and confirmation gate"]
    Confirm --> Domain["Transactional domain commands"]
    Domain --> State[("Versioned commerce state/goals")]
    Domain --> Outbox[("Transactional outbox_commands")]
    Outbox --> Delivery["Provider workers with stable keys"]
    Delivery --> Providers["Meta / PSP / courier"]
    Delivery --> Reconcile["Retry, reconcile, dead letter"]
    Seq --> Trace["Runs, tool invocations, metrics"]
    Trace --> Grader["Sampled asynchronous grader"]
    Trace --> Handoff["Human support queue"]
```

The model remains an interpreter, never a commerce authority. A deterministic compiler converts its validated proposal into read tools, blockers, and at most one confirmed write action. All prices, stock, delivery, reputation, permissions, order/payment/refund state, and final response claims originate from typed backend results. The webhook process never waits for the model or provider delivery.

## Phased implementation plan

### Phase 0 — Stop unsafe action authorization (complexity: M)

**Status: Complete on 14 July 2026.** Acceptance passed with the full 260-test suite. Production commerce writes remain disabled pending Phase 1.

- **Tasks:** remove address/cart/selection as universal confirmation; define consequential-action policy; add canonical action summaries/digests and one-time confirmation; require Paystack amount/currency; remove heuristic delivery labels/promises.
- **Primary files:** `src/whatsapp.ts`, `src/payments.ts`, `src/catalog.ts`, `src/conversation-state.ts`, tests.
- **Migration:** `025_pending_actions.sql` with action ID/type, actor/session, canonical payload hash, displayed payload, status, expiry, confirmation event, and unique open-action constraints.
- **Dependencies:** none beyond current runtime.
- **Acceptance:** no order, payment, cancellation, refund, address mutation, or booking can occur from selection/address submission alone; Paystack mismatches fail closed; no unquoted delivery speed claim appears.
- **Tests:** all P0/P1-4/P1-6 reproductions plus replay/staleness/changed-price scenarios.

### Phase 1 — Durable inbox/outbox on the current single instance (complexity: L)

**Status: Complete on 14 July 2026.** Acceptance passed with the full 272-test suite, focused crash/restart/duplicate/timeout/reconciliation coverage, typecheck, environment validation, migration checks, and dependency audit.

- **Tasks:** thin webhook acknowledgment; persist verified inbound first; queue planner work; transactional outbox for Meta/payment/courier commands; stable idempotency keys; typed retries, leases, dead letters, and reconciliation UI/CLI.
- **Primary files:** new `src/inbox.ts`, `src/outbox.ts`, `src/workers/*`; refactor `src/dev-server.ts`, `src/whatsapp.ts`, `src/payments.ts`, `src/shipments.ts`, `src/observability.ts`.
- **Migration:** `026_conversation_inbox_outbox.sql`.
- **Dependencies:** a simple database-backed worker loop is sufficient initially; no broker is required.
- **Acceptance:** Meta is acknowledged after durable receipt; injected crash at every boundary neither loses an event nor repeats a provider action; dead letters are visible/replayable.
- **Tests:** crash matrix, timeout-later-success, duplicate claims, restart recovery, provider reconciliation.

### Phase 2 — Postgres runtime and ordered concurrency (complexity: XL)

**Status: Complete on 15 July 2026.** The 292-test corpus passes across 289 explicit isolated-SQLite tests and strict full-suite real-Postgres parity, including two-web/two-worker database load coverage, lock/lease/late/duplicate tests, guarded inventory reservation, payout-row, payout-account, privacy-request, seller-waitlist, and Meta-catalogue synchronization serialization, copy verification, typecheck, async migrations, runtime environment validation, and dependency audit. The final closure ports audit reads, migration and fixture setup, scripts, and remaining callers; removes the synchronous compatibility API and blocking Postgres worker operations; requires Postgres for runtime configuration; and keeps SQLite behind explicit isolated-test and migration-source purposes. Sortable UUIDs replace hidden `rowid` tie ordering for append-only audit, inventory, review, payout-account, and message records.

- **Tasks:** async database interface; port all runtime queries; conversation partitioning/advisory locks; unique session key; optimistic state versions; occurred-at/sequence handling; shared rate limits.
- **Primary files:** `src/db.ts`, all service modules, `src/dev-server.ts`, migration tooling, Docker/deploy docs.
- **Migration:** Postgres-native constraints/indexes for migrations 001–026 plus `027_conversation_versions.sql`, `028_single_active_payout_account.sql`, and `029_one_open_privacy_request.sql`.
- **Dependencies:** Postgres in local/test/CI; optional Redis only if database rate limits/worker leases prove insufficient.
- **Acceptance:** full suite against Postgres; two app and worker instances safely process duplicates/concurrent/late events; zero SQLite runtime use in production.
- **Tests:** isolation, lock conflict/retry, inventory oversell, worker lease expiry, load/soak and failover.

### Phase 3 — Real plan execution, goals, cart, and handoff (complexity: XL)

**Status: Five bounded foundation slices complete from 15 July 2026.** Slices 1–2 implement the typed registry and deterministic compiler for catalogue, inventory, seller-reputation, buyer-owned order-status, privacy, order-creation, and payment-initiation tools. Slice 3 adds `030_goals_tools_cart.sql`, normalized carts/items, durable goal checkpoints, and per-decision tool runs. Slice 4 adds `031_support_cases.sql`, idempotent support cases/events, SLA and transcript/resume checkpoints, planner/tool suppression, and the protected admin queue. Slice 5 adds registered cancellation/refund tools with buyer ownership, exact order/payment snapshot binding, digest-bound confirmation, serialized idempotent cancellation, atomic stock compensation, audited refund intake, and an explicit no-provider/no-money boundary. Phase 3B.6 now consumes that intake through a separately gated provider-money lifecycle. The original Phase 3 gate passed as 309 applicable isolated-SQLite tests and all 313 real-Postgres tests.

The cross-cutting [assistant architecture plan](../NEO_ASSISTANT_ARCHITECTURE_PLAN.md) now owns the AQ0–AQ6 path from this foundation to general assistant behavior: transcript benchmarks, goal-scoped constraint/outcome memory, a semantic turn delta, deterministic dialogue policy, grounded response composition, interruption/resume, and replay/grading. AQ0–AQ3 should precede broad new conversational capability. This plan extends Phase 3 and the Phase 4 quality/replay slices; it does not weaken the deterministic tool, authorization, confirmation, or provider boundaries below.

- **Tasks:** tool registry with schemas/auth/idempotency; deterministic plan compiler; normalized cart; resumable goal graph; buyer delivery options/reputation; cancellation/refund workflow; operational human handoff.
- **Primary files:** new `src/conversation-plan.ts`, `src/tools/*`, `src/support.ts`; refactor `src/conversation-state.ts`, `src/whatsapp.ts`, `src/orders.ts`, `src/payments.ts`, `src/shipments.ts`, `src/web.ts`.
- **Migrations:** `030_goals_tools_cart.sql`, `031_support_cases.sql`, refund/outbox fields as needed.
- **Dependencies:** courier quote contract, PSP refund APIs, ops ownership/SLA definitions.
- **Acceptance:** compound turns execute all required reads in dependency order, missing tools fail closed, interruptions resume safely, multi-item carts are truthful, and escalated conversations pause automation.
- **Tests:** golden multi-turn traces, authorization matrix, cancellation/refund compensation, handoff/resume, delivery/reputation provenance.

### Phase 3B — Financial settlement and payouts (complexity: XL)

**Gate:** Phase 3B is required before Neo can claim that sellers or creators get paid through Neo. No transfer command may be enabled until the settlement policy, balanced ledger, payout-grade verification, reversal handling, and provider reconciliation paths below are complete.

**Status:** All six Phase 3B slices are complete from 15 July 2026. Immutable `platform-collected-ngn-v1` assigns captured NGN amounts to merchant, creator, courier, and Neo owners and defines discounts, PSP charges, reversals, holds, tax failure, rounding, and provider-bound payout limits. Migrations `032_financial_ledger.sql` through `035_payout_reconciliation.sql` plus the finance, payout-verification, payout-execution, and payout-reconciliation services provide immutable balanced allocation, funded availability, payout-grade recipients, stable outbox transfers, durable signed callbacks, immutable evidence, provider polling, and protected admin convergence. Migration `036_payment_reversals_reserves.sql` plus `src/payment-adjustments.ts` add stable full/partial refund commands, durable refund/reversal/chargeback evidence, exact original-owner compensating journals, reserve/release lots, payout freezes, negative balances, atomic future-capture recovery, truthful notifications, and operations alerts. Generic queue replay/resolution fails closed for financial commands. The 358-test corpus passes as 349 applicable isolated-SQLite tests and all 358 real-Postgres tests. Live payout/refund providers still require Phase 4 certification and continuous financial reconciliation; both production money-movement kill switches remain off.

- **Execution order:** complete 3B.1 before ledger schema/code; complete 3B.2 and 3B.3 before transfer execution; build 3B.4 and 3B.5 as one provider lifecycle; complete 3B.6 before releasing automatic payouts beyond a controlled drill.
- **Dependencies:** Phase 2 async/Postgres cutover, Phase 3 cancellation/refund command policy, selected PSP payout/refund contracts, finance/operations ownership, and reviewed funds-flow/compliance assumptions.

#### Slice 3B.1 — Money-flow and settlement policy

**Complete.** The reviewed v1 choice is platform-collected settlement. The implementation is `src/finance/settlement-policy.ts`; allocation-table and payout regression coverage proves ordinary, discounted, delivery-fee, service-fee, creator-attributed, refunded, disputed/held, mixed, rounding, zero/negative, audit, and execution-gate cases.

- **Scope:** choose and document the provider-supported funds-flow model (split settlement/subaccounts or platform-collected settlement); define ownership of seller proceeds, delivery charges, Neo transaction fees, creator commissions, PSP charges, discounts, refunds, reserves, and taxes; define settlement timing, return/dispute holds, minimum/maximum payout rules, and currency/rounding policy.
- **Primary files:** `docs/NEO_SPEC.md`, `docs/ARCHITECTURE.md`, new versioned settlement-policy module under `src/finance/`, `src/orders.ts`, `src/payments.ts`, `src/payouts.ts`.
- **Acceptance:** every captured minor unit is assigned exactly once; the policy explains who bears every fee and loss; payout execution fails closed when a policy version or allocation is missing; policy changes are versioned and audited.
- **Tests:** allocation tables for ordinary, discounted, delivery-fee, service-fee, creator-attributed, refunded, disputed, and mixed-adjustment orders, including rounding and zero/negative boundary cases.

#### Slice 3B.2 — Immutable financial ledger and net-payout calculation

**Complete.** Capture/allocation journals commit atomically with provider/admin payment confirmation; completion reclassifies held merchant/creator liabilities into available balances. Generic balanced posting covers the account model required by later PSP-fee, refund, reserve, chargeback, transfer, and reversal flows without enabling those flows early. Database triggers make accounts, transaction headers, and entries append-only; one reversal link corrects a posting without mutation. The backfill command, SQLite-to-Postgres copy totals, changed-replay rejection, rollback tests, and a two-connection Postgres race cover the operational boundary.

- **Scope:** add balanced, append-only journal transactions and entries for capture, seller payable, creator payable, courier payable, Neo revenue, PSP fees, refunds, reserves, releases, chargebacks, transfers, and reversals; derive merchant and creator payout amounts from ledger balances instead of copying the full payment amount.
- **Primary files:** new `src/finance/ledger.ts`, `src/payouts.ts`, `src/payments.ts`, `src/orders.ts`, finance/admin read models.
- **Migration:** `032_financial_ledger.sql` with ledger accounts, transactions, entries, policy version, source/idempotency keys, and immutable reversal links.
- **Acceptance:** each journal transaction balances per currency; posted entries are never edited or deleted; corrections use reversing entries; one source event cannot post twice; merchant payout never includes delivery charges, Neo fees, creator commission, refunded value, or held reserves unless the settlement policy explicitly assigns it.
- **Tests:** balance invariants, duplicate/race posting, reversal chains, historical backfill verification, order-to-ledger-to-payout reconciliation, and failure rollback.

#### Slice 3B.3 — Merchant/creator verification and recipient management

**Complete.** `src/payout-provider.ts` defines the hosted-provider boundary and safe disabled production fallback; `src/payout-verification.ts` owns consent, idempotent attempts, recipient binding, eligibility, risk review, cooling, revocation, and redacted audits. Merchant and creator web sessions are owner scoped, WhatsApp provides protected web entry points, and operations sees only masked destination/provider references. Provider references and hosted URLs are encrypted, hash-bound for uniqueness, and never copied to audits. A two-connection Postgres race proves one approval, one review, and one active recipient. No payout/transfer command or outbox row is created by this lifecycle.

- **Scope:** add provider-hosted, protected, consent-based identity/business verification; merchant and creator payout eligibility; transfer-recipient creation; encrypted/masked recipient references; account-change cooling periods; risk/admin review; rejection/remediation; and single-active recipient enforcement.
- **Primary files:** `src/identity.ts`, `src/creators.ts`, new payout-provider adapter, seller/creator/admin web surfaces, WhatsApp protected-flow entry points.
- **Migration:** recipient, verification-attempt, consent, eligibility, cooling-period, review, and provider-reference fields in `033_payout_execution.sql`.
- **Acceptance:** ordinary chat never requests or stores BVN/NIN; regulated data stays in the provider-hosted protected flow; name resolution alone does not grant payout eligibility; recipient creation is merchant/creator scoped and idempotent; a recent account change blocks payout until the configured review/cooling gate passes.
- **Tests:** consent, ownership, redaction/encryption, provider mismatch, duplicate recipient, replacement race, cooling period, admin approval/rejection, and revoked eligibility.

#### Slice 3B.4 — Payout execution through the outbox

**Complete.** `src/payout-execution.ts` owns the owner/admin authorization, exact ledger/recipient/risk gates, stable attempt identity, transactional enqueue, delivery-time revalidation, paid/failed/reconciling transitions, provider-confirmed transfer journal, and merchant/creator notification. `src/payout-provider.ts` exposes reviewed NGN limits and stable-key transfer delivery; the production fallback is disabled. Seller and creator forms are protected and owner scoped, WhatsApp only links into those pages, and operations has read-only attempt visibility. Migration `034_payout_transfer_outbox.sql` was added separately because `033_payout_execution.sql` had already shipped for recipient verification.

- **Scope:** implement seller and creator transfer commands with a stable payout-attempt key, provider recipient reference, transactional outbox delivery, bounded retry, explicit ambiguity/reconciliation state, kill switch, and WhatsApp/web notifications.
- **Primary files:** `src/payouts.ts`, new `src/providers/payouts/*`, `src/durable-queue.ts`, `src/provider-runtime.ts`, seller/creator/admin surfaces.
- **Migration:** payout attempts, command/provider references, status history, notification state, and unique active-attempt constraints in `034_payout_transfer_outbox.sql`.
- **Acceptance:** only an eligible, funded, unheld ledger balance with an active verified recipient can move `eligible -> processing`; provider confirmation moves it to `paid`; terminal provider rejection moves it to `failed`; direct and outbox execution cannot both run; retries cannot create a second transfer.
- **Tests:** provider success/local crash, duplicate worker claim, ambiguous timeout, later provider success, terminal failure, kill switch, held balance, recipient replacement, seller/creator notification, and replay rejection.

#### Slice 3B.5 — Callback reconciliation and admin operations

**Complete.** Payout callbacks verify the configured provider signature and cross the durable inbox before processing. The reconciliation service matches by provider reference or stable idempotency key, validates amount/currency/provider identity, records immutable callback/poll/manual evidence, preserves paid terminal state against late failure, recovers signed late success without another transfer, and leaves unmatched/conflicting evidence visible to operations. Provider not-found polling is required before replay; generic queue replay and success/failure resolution reject payout commands. The protected admin page exposes attempt/evidence history, unresolved events, latest immutable provider balance snapshots, polling, safe replay, and audited paid/failed resolution. Paid resolution requires a provider reference or a super-admin-only explicit manual exception.

- **Scope:** durably ingest signed payout callbacks before processing; reconcile ambiguous timeouts and provider/local divergence; expose provider balance, attempt history, unresolved items, safe retry/replay, manual evidence, and audited resolution in admin operations.
- **Primary files:** `src/provider-runtime.ts`, `src/durable-queue.ts`, `src/payouts.ts`, `src/admin.ts`, `src/web.ts`, `scripts/queue-ops.ts` or a finance-specific operations command.
- **Acceptance:** duplicate, late, conflicting, and out-of-order payout events converge on one legal state; an operator cannot mark a payout paid without a provider reference or an explicitly audited manual exception; unknown outcomes never trigger blind transfer retries.
- **Tests:** signature failure, durable-receipt crash matrix, duplicate/conflicting callbacks, timeout-then-success, reconciliation polling, manual-resolution authorization, and complete audit snapshots.

#### Slice 3B.6 — Refunds, chargebacks, reserves, and negative balances

**Complete.** `src/payment-adjustments.ts` connects the existing refund-request policy to one stable outbox command, independently gated by `PAYMENT_REFUNDS_ENABLED`. Delivery revalidates provider and internal clearing balances, preserves ambiguous outcomes for polling, and never uses blind generic replay. Signed refund/reversal/chargeback events cross the durable inbox before processing; immutable evidence records duplicate, late, unmatched, conflicting, callback, poll, and operator context. Balanced compensating journals reverse the exact original allocation, reserve affected ownership, block/cancel payout delivery under the same payment lock, and converge order/payment/payout state. Already-paid merchant/creator losses post visible negative balances and are atomically offset against future captures without mutating history. Protected admin operations require role and CSRF checks; buyer, seller, and operations notifications are emitted only from confirmed state. SQLite/Postgres immutability triggers, async-only lifecycle coverage, full/partial/duplicate refund cases, chargeback reserve/loss recovery, insufficient-balance alerts, timeout polling, durable receipt, duplicate-callback serialization, and payout-versus-dispute serialization pass in the 358-test corpus.

- **Scope:** connect Phase 3 cancellation/refund eligibility to PSP refund commands; ingest provider reversals/chargebacks; post balanced compensating ledger entries; hold/release reserves; freeze affected payouts; recover already-paid losses through a negative merchant balance and future-settlement offsets; notify buyer, seller, and operations truthfully.
- **Primary files:** `src/payments.ts`, `src/payouts.ts`, `src/disputes.ts`, finance ledger/policy modules, provider adapters, admin/seller/buyer surfaces.
- **Migration:** `036_payment_reversals_reserves.sql` with refund/chargeback attempts, reserve lots, negative balances, recovery allocations, and provider case references.
- **Acceptance:** a refund, reversal, or chargeback is posted once; no payout can spend held or reversed value; already-paid losses remain visible and recoverable without mutating historical entries; insufficient provider/platform balance fails closed and alerts operations.
- **Tests:** full/partial refund, duplicate refund, chargeback before/after payout, reserve release, negative-balance offset, insufficient balance, dispute race, provider timeout, and order/payment/payout state convergence.

### Phase 4 — Quality, privacy, replay, and production SRE gates (complexity: L)

- **Existing completed AQ5 slices:** every normal WhatsApp decision has versioned redacted replay evidence; export/validation/diff are read-only and offline; bounded public catalogue, selection/context, and group-deal turns re-execute against frozen facts; candidate capture is strict, redacted, no-retry, and exact-budget. Durable risk grading, first-failure clustering, human-approved regression intake, cost/provider-attempt accounting, protected quality dashboards, and deduplicated quality alerts are implemented. Authenticated/action replay, deletion/anonymization/retention/legal holds, OpenTelemetry, global SLOs, and broader live release gates remain.
- **Primary files:** `src/conversation-review.ts`, `src/conversation-state.ts`, `src/privacy.ts`, `src/observability.ts`, scripts, new CI workflows.
- **Migrations:** `038_conversation_runtime_observability.sql`, `039_privacy_retention.sql` (`037_provider_certification.sql` is now assigned to Slice 4.6).
- **Dependencies:** telemetry/alert backend and agreed retention schedule.
- **Base acceptance:** any historical turn is safely replayable offline; all high-risk turns are graded; privacy completion proves deletion post-conditions; alert drills detect backlog/provider/payment divergence; required tests block release.
- **Base tests:** rubric/version replay, reviewer budget/outage, retention/legal hold, trace continuity, SLO and alert canaries.

#### Slice 4.6 — Live-provider certification drills

Four bounded foundations are implemented: migration `037_provider_certification.sql` stores immutable environment/capability/provider/adapter/credential/callback runs and checks; production adapters fail closed on absent, expired, revoked, or mismatched evidence; callbacks, reconciliation reads, and cleanup remain available for recovery; a non-default operator command records reviewed `live=true` evidence; and an evidence-only runner performs bounded Meta/payment probes, explicitly confirmed courier quotes, and a cleanup-proven MinIO lifecycle without recording certification. The runner rejects implicit local/test and unversioned targets before provider contact, while the recorder independently requires the evidence's embedded capability and complete target to equal the current deployment so stale or cross-target evidence cannot be relabelled. Courier booking is deliberately excluded because the current Kwik/Sendbox adapter contract has no cleanup-safe cancellation operation. Deterministic SQLite/Postgres tests cover the gate, runner, and target binding. This does **not** certify any deployed provider. Reviewed deployed runs remain required, and payout remains blocked until a live adapter exists.

- **Scope:** provide explicit, environment-scoped certification runbooks and non-default commands for deployed Meta, payment, courier, private-object-storage, and payout adapters; cover credentials and rotation, callback routing/signatures, duplicate delivery, timeout, retry, ambiguous outcome, reconciliation, provider outage, and recovery without exposing secrets or creating uncontrolled side effects.
- **Primary files:** provider adapters, `src/env.ts`, `src/provider-runtime.ts`, operational scripts, `docs/DEPLOY_COOLIFY.md`, incident/runbook documentation.
- **Acceptance:** each enabled production adapter has a recorded certification result tied to environment, adapter version, credential version, callback URL, and timestamp; failed/expired certification keeps the related production capability disabled; live drills prove callback receipt, idempotency, reconciliation, credential rotation, and rollback/recovery.
- **Tests:** deterministic contract tests in CI plus deliberate credentialed smoke/canary drills outside the default gate for Meta, each enabled PSP, each enabled courier, object storage, and each enabled payout provider.

#### Slice 4.7 — Financial reconciliation alerts and invariants

**First bounded foundation implemented.** Migration `040_financial_reconciliation_operations.sql` and `src/finance/reconciliation.ts` persist immutable exact-target settlement periods, prove provider and internal opening-plus-movement-equals-closing invariants, deduplicate one assigned critical case and alert per environment/provider/currency, and require acknowledgement plus a later balanced period before resolution. Unresolved critical divergence blocks payout queueing and delivery immediately, including commands queued before the divergence was observed. The protected operations page exposes period differences, case ownership, append-only evidence, acknowledgement, and recovery. The 381-test corpus passes as 371 applicable isolated-SQLite tests and all 381 real-Postgres tests. Continuous event-completeness, stuck-transfer, stale-reserve, negative-balance-ageing, payable, escalation, and drill scanners remain open.

- **Scope:** continuously reconcile PSP captures/refunds/chargebacks, internal balanced-ledger totals, provider/platform balances, courier payables, merchant/creator payables, payout attempts, reserves, and negative balances; add ageing, divergence, duplicate-transfer, stuck-processing, and insufficient-balance SLOs and alerts.
- **Primary files:** finance ledger/read models, `src/observability.ts`, `src/admin.ts`, `src/web.ts`, reconciliation workers and operational commands.
- **Migration:** financial reconciliation snapshots/cases and alert state in `040_financial_reconciliation_operations.sql`.
- **Acceptance:** every completed settlement period proves its opening balance plus movements equals its closing balance; unexplained divergence blocks payout release and creates an owned operations case; alerts include safe drill procedures and recovery evidence.
- **Tests:** seeded balanced period, one-minor-unit divergence, missing/duplicate provider event, stuck transfer, stale reserve, negative-balance ageing, alert deduplication/escalation, and drill acknowledgement/resolution.

### Phase 5 — Seller operations and monetization (complexity: XL)

**Gate:** Phase 5 capabilities remain non-marketable until their individual end-to-end acceptance checks pass. They do not weaken the Phase 3B/4 gates for money movement or production approval.

- **Execution order:** 5.1 and 5.2 are independent after the Phase 3 tool/permission boundaries; 5.3 provides the trusted metrics used by 5.4 campaign measurement; 5.5 depends on the Phase 3B ledger and settlement policy.
- **Dependencies:** Phase 3 deterministic tools/goals, Phase 3B finance primitives for monetization, Phase 4 consent/privacy/provider/telemetry gates, approved Meta templates, and explicit product pricing/entitlement policy.

#### Slice 5.1 — Photo/voice catalogue drafting

- **Scope:** accept seller product photos, voice notes, and text; durably and privately retrieve media; transcribe/extract structured title, description, category, variants, price, stock, and delivery weight proposals; moderate the draft; let the seller edit and explicitly confirm before publication.
- **Primary files:** `src/whatsapp.ts`, `src/catalog.ts`, `src/uploads.ts`, planner/media adapters, catalogue studio and protected media routes.
- **Migration:** `041_catalogue_media_drafts.sql` with source-media references, extraction versions, proposed fields, moderation, seller edits, consent, and draft/publish state.
- **Acceptance:** Neo never invents required commercial facts; missing price/stock blocks publication; media remains private; extraction/model failure leaves a resumable draft; no generated field publishes without seller confirmation and normal catalogue validation.
- **Tests:** image/audio/text inputs, unsupported/oversized/malicious media, transcription/extraction failure, conflicting seller correction, moderation rejection, duplicate media event, confirmation replay, and live-model canary kept outside the deterministic gate.

#### Slice 5.2 — Merchant teams and scoped permissions

- **Scope:** owner-created staff invitations, verified acceptance, merchant-bound roles/permission grants, step-up for sensitive actions, suspension/removal, session revocation, owner transfer/recovery policy, and member activity/audit views.
- **Primary files:** seller auth/commerce services, new team/permission module, seller settings, admin recovery controls.
- **Migration:** `042_merchant_teams.sql` with memberships, invitations, grants, status, accepted/revoked timestamps, and audit references.
- **Acceptance:** a staff member sees and changes only the owning merchant and granted capabilities; payout-account, payout-release, team/owner, and other sensitive actions default to owner/step-up access; removal revokes active sessions; the last owner cannot be removed accidentally.
- **Tests:** invitation expiry/replay, cross-merchant access, permission matrix, downgrade/removal, concurrent acceptance, session revocation, last-owner protection, and audited recovery.

#### Slice 5.3 — Seller analytics, reports, and low-stock alerts

- **Scope:** versioned commerce events and merchant-scoped reporting for sales, products, conversion, customers, refunds, disputes, payouts, creator campaigns, delivery performance, and stock; add deterministic low-stock thresholds/alerts and concise WhatsApp summaries backed by the same read model.
- **Primary files:** analytics event/read-model modules, `src/catalog.ts`, `src/orders.ts`, `src/web.ts`, `src/whatsapp.ts`, scheduled workers.
- **Migration:** analytics facts/aggregates, report versions, alert thresholds/deliveries in `043_seller_analytics_campaigns.sql`.
- **Acceptance:** reports reconcile to source orders/payments/ledger entries, respect merchant/currency/time-zone boundaries, exclude or reverse refunded/charged-back value correctly, and never expose another merchant's data; low-stock alerts deduplicate and clear after restock.
- **Tests:** tenant isolation, time boundaries, refunds/chargebacks, attribution, empty data, large ranges, report reconciliation, alert threshold/deduplication/recovery, and WhatsApp/web parity.

#### Slice 5.4 — Broadcasts, templates, consent, and campaign measurement

- **Scope:** approved Meta template lifecycle, transactional-versus-marketing classification, consent source/version, audience selection, suppression/opt-out, quiet hours, rate/budget limits, scheduling, cancellation, durable sends, delivery outcomes, campaign attribution, and admin template/message management.
- **Primary files:** customer/campaign modules, Meta adapter, durable queue, seller/admin web surfaces, WhatsApp consent and unsubscribe handlers.
- **Migration:** campaign audiences, consent ledger, template versions/status, scheduled sends, suppression state, and outcome events in `043_seller_analytics_campaigns.sql`.
- **Acceptance:** marketing sends require current auditable consent and an approved template; opt-out suppresses future marketing immediately without blocking required transaction messages; retries remain idempotent; audience previews and sends are merchant scoped; campaign reports distinguish queued, sent, delivered, failed, replied, and converted.
- **Tests:** consent grant/withdrawal, template rejection/version change, audience isolation, quiet hours, rate/budget cap, cancellation, duplicate worker claim, provider failure/reconciliation, opt-out race, and attribution.

#### Slice 5.5 — Subscriptions, transaction fees, and invoices

- **Scope:** define premium plans/entitlements, transaction-success fee rules, fee caps/waivers, transparent buyer/seller fee presentation, hosted subscription billing, trials, renewals, failed-payment retries/grace, cancellation, credits, invoices/receipts, merchant statements, and audited admin adjustments.
- **Primary files:** new billing/entitlement modules and provider adapter, checkout/order fee policy, finance ledger, seller/admin web surfaces, notification handlers.
- **Migration:** `044_billing_entitlements.sql` with plans, prices, subscriptions, entitlements, billing attempts, invoices, credits, fee-policy versions, and statement references.
- **Acceptance:** every charged fee is policy-derived, versioned, disclosed before confirmation, posted to the financial ledger, and visible on an invoice/statement; failed subscription payment follows a defined grace/downgrade policy without corrupting commerce data; credits and corrections use auditable ledger adjustments.
- **Tests:** plan changes, trial/renewal/cancellation, failed retry/grace expiry, entitlement enforcement, transaction-fee cap/waiver, refund/chargeback fee treatment, invoice totals, credits, webhook duplicates, and tenant isolation.

### Phase 6 — Marketplace expansion backlog (complexity: XL)

**Gate:** Phase 6 starts only after the core transaction, financial, production, and seller-operations phases are stable. Each capability is a separate bounded slice and remains absent from public claims until its own end-to-end gate passes.

- **Primary files:** new buyer wishlist/gift, negotiation, supplier, and geospatial domain services; `src/whatsapp.ts`; buyer/seller/admin web surfaces; provider adapters where location/travel-time data is required.
- **Planned migrations:** `045_wishlists_gifts.sql`, `046_negotiation.sql`, `047_supplier_discovery.sql`, and `048_geospatial_discovery.sql`.
- **Dependencies:** stable Phase 3 tool/goal execution, Phase 4 privacy/telemetry gates, Phase 5 merchant teams and seller reporting, approved location/retention policy, and operations ownership for supplier moderation and negotiation abuse.

#### Slice 6.1 — Wishlists

- **Scope:** buyer-owned saved products/variants, availability/price snapshots, remove/clear controls, WhatsApp and protected-web access, and consented availability/price notifications.
- **Acceptance/tests:** enforce buyer ownership and tenant-safe product visibility; handle hidden/deleted/out-of-stock variants truthfully; deduplicate saves and notifications; test authentication, price/stock change, deletion, opt-out, and WhatsApp/web parity.

#### Slice 6.2 — Gifts

- **Scope:** gift recipient details, optional message, purchaser-versus-recipient privacy, delivery-address/phone consent, payment ownership, recipient notifications, returns/refunds, and fraud/abuse controls.
- **Acceptance/tests:** disclose who sees which data; require explicit purchaser confirmation; never expose private contact details unnecessarily; bind support/refund rights correctly; test wrong recipient, refused gift, address change, cancellation, refund, and notification failure.

#### Slice 6.3 — Negotiation

- **Scope:** merchant-configured negotiable products and floors, buyer offers, expiries, counter-offers, one active negotiation, rate/abuse limits, final price locking, inventory/quote revalidation, and digest-bound acceptance before order creation.
- **Acceptance/tests:** the model cannot invent or authorize prices; only merchant policy or an authorized merchant can accept/counter; expired/stale offers fail closed; test concurrent offers, replay, stock/price changes, abuse limits, and order snapshot provenance.

#### Slice 6.4 — Supplier discovery

- **Scope:** verified supplier profiles/catalogues, merchant requests, category/location/capacity matching, introductions with mutual consent, lead state, reporting, moderation, and dispute/report paths.
- **Acceptance/tests:** distinguish supplier claims from verified facts; do not expose contacts without permission; enforce merchant/supplier ownership and moderation; test consent, matching provenance, stale capacity, blocked suppliers, duplicate leads, and reports.

#### Slice 6.5 — Geospatial discovery

- **Scope:** consented coarse/fine location capture, geocoded seller/service areas, distance/travel-time provider abstraction, delivery-serviceability filtering, privacy-preserving storage/retention, and truthful nearby ranking with fallback when location evidence is absent.
- **Acceptance/tests:** never infer or expose precise location without consent; label distance/ETA with provider/time provenance; prevent location from overriding stock, trust, or serviceability rules; test consent withdrawal, stale geocode, boundary cases, provider outage, ranking determinism, and privacy deletion.

## Final production-readiness decision

Phases 0, 1, and 2 provide the current safety and persistence boundary. Phase 3 provides the bounded plan/cart/goal/handoff foundation plus unpaid cancellation and refund intake. Phase 3B now provides the complete guarded settlement, payout, refund, chargeback, reserve, and recovery implementation, but both money-movement kill switches remain off. Phase 4 supplies the live-provider, continuous financial, privacy, quality, and operational evidence needed for general production approval. Phase 5 completes the specified seller-operations and monetization commitments. Phase 6 is a later expansion backlog and does not block the initial complete commerce loop.

The first Phase 4.7 provider-versus-ledger period, owned-case, recovery-evidence, and payout-blocking foundation is implemented. The recommended next engineering slice is **Phase 4.7 continuous event, ageing, payable, and SLO reconciliation**: detect missing/duplicate provider events, stuck transfers, stale reserves, aged negative balances, and courier/merchant/creator payable divergence, then add escalation and safe drill automation. Phase 4.6 certification continues as a parallel operations lane: the immutable evidence model, fail-closed production wrappers, safe health/status views, operator recorder, and non-default Meta, Paystack/Flutterwave, Kwik/Sendbox quote, and MinIO canaries are implemented. They produce redacted exact-target evidence, require explicit deployed environment/credential labels and bounded-action confirmation, skip actions after credential failure, refuse courier booking and missing-bucket creation, prove storage cleanup, and leave unproven callback/retry/ambiguity/outage/rotation checks failed for operator review. The recorder will not relabel missing, stale, or cross-target evidence. These foundations do not certify a deployment by themselves, and no live provider was contacted by their implementation. Operations must conduct, review, and record each enabled deployed capability's exact-environment drill without secrets before that capability is enabled; booking evidence requires a separately reviewed cleanup/cancellation process. Keep payout disabled until a live adapter exists.
