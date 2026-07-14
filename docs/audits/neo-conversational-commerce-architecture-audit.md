# Neo Conversational Commerce Architecture Audit

**Audit date:** 14 July 2026  
**Scope:** complete `neo-app` repository, with emphasis on WhatsApp ingestion, AI planning, commerce state, deterministic services, payments, delivery, observability, privacy, resilience, and evaluation.  
**Method:** source and schema inspection, documentation reconciliation, full automated verification, and targeted failure/concurrency probes.  
**Original change policy:** audit and implementation plan only. No production code was changed during the audit.

> Repository maintenance update, 14 July 2026: the project is now tracked in a private GitHub repository, has a baseline CI workflow, README, security guidance, dependency updates, and branch checks. The architectural findings below describe the audited runtime and remain open unless their implementation status is explicitly changed in a later audit.

## Implementation status

Safety Programme Phases 0 and 1 are complete. Phase 2 infrastructure passes a 284-test corpus (281 SQLite compatibility tests plus strict real-Postgres parity including Postgres-only cases), typecheck, migrations, environment validation, and dependency audit. Postgres now owns production persistence, ordered worker claims, conversation locks/versions, merchant payout-account serialization/single-active enforcement, and shared rate limits. Twenty end-to-end async service slices cover seller workspace/auth and direct store lookup, owner-to-merchant lookup, phone-to-user lookup, user/merchant-by-ID lookup and related mutations/audits, foundational user/address/merchant/store creation, exact and direct product/variant lookup, cart/order lookup and related catalogue/inventory/order writes/audits, payment/receipt lookup and persistence, shipment/quote/tracking lookup and persistence, durable inbox/outbox and provider-runtime persistence, merchant order detail/listing, seller catalogue summary/listing, order-by-reference tracking, buyer order-auth and admin-auth challenge/session persistence, admin dashboard/queue/dispute/risk reads, merchant payout-account resolution/reads/confirmation/replacement/KYC/audits, group-deal creation/reads/joins/conversion/expiry/audits, creator profile and affiliate campaign/link/click/order-attribution persistence, pending-action creation/reads/state transitions, and WhatsApp session/message/webhook/decision/failure/review persistence through worker, webhook, operations, authentication, identity/payout, payment, shipment, web, WhatsApp, conversation-review, script, fixture, and test callers. Checkout and affiliate order attribution, buyer, seller, and admin auth claims, payout-account confirmation, group-deal join/conversion/expiry, pending-action replacement and state claims, payment/shipment callbacks, durable queue operations, WhatsApp ingestion, payment notifications, and direct WhatsApp sends use scoped async transactions. Phase 2 remains open because other deterministic services/tests still use a synchronous compatibility surface and local development still permits SQLite.

| Finding | Status | Implementation evidence |
|---|---|---|
| P0-1 address/order confirmation | Resolved in Safety Phase 0 | Migration `025_pending_actions.sql`, `src/pending-actions.ts`, staged address/cart handling, live pre-order quote, digest-bound WhatsApp confirmation, revalidation, replay/expiry/change tests. |
| P0-2 provider atomicity/recovery | Resolved in Safety Phase 1 | Migration `026_conversation_inbox_outbox.sql`, `src/durable-queue.ts`, `src/provider-runtime.ts`, transactional provider commands, stable keys, leases, reconciliation, dead letters, and audited CLI replay. |
| P1-1 durable receipt before planning | Resolved in Safety Phase 1 | Signed callbacks commit normalized/redacted `inbox_events` and return HTTP 200 before worker planning; invalid signatures return 401 and malformed signed events return sanitized 400 responses. |
| P1-2 conversation concurrency/order | Resolved in Safety Phase 2 | Unique conversation identity, provider occurrence/sequence markers, `SKIP LOCKED` claims, advisory locks, optimistic state versions, late read-only outcomes, and duplicate/multi-instance tests. |
| P1-3 production SQLite runtime | Partially resolved in Safety Phase 2 | Postgres runtime, production SQLite rejection, shared rate limits, guarded inventory, payout-account locking/single-active enforcement, parity/load tests, copy tooling, twenty async service slices, async foundational, buyer/seller/admin auth and admin operations, payout identity, group-deal, creator, affiliate, risk, and pending-action persistence, durable queue/provider-runtime and WhatsApp conversation persistence, and scoped checkout/affiliate/auth/payout/group-deal/pending-action/payment/shipment/WhatsApp transactions are implemented; remaining service/test callers still need conversion and SQLite must become isolated-test-only. |
| P1-4 Paystack value validation | Resolved in Safety Phase 0 | Paystack now requires reference, allowed status, integer minor-unit amount, currency, order ID, and order number before confirmation. |
| P1-6 fabricated delivery claims | Resolved in Safety Phase 0 | Recommendation labels are neutral; delivery provider/service/fee/window/expiry appear only from a current quote. |
| All other findings | Open | Retain their phased ownership below. |

## Executive verdict

Neo has the Phase 0/1 safety boundary and most Phase 2 Postgres concurrency infrastructure, but it is **not approved for multi-instance or general production operation**. Complete the async caller/test cutover first; live callback, provider-idempotency, reconciliation, deterministic tools/handoff, privacy fulfilment, and SRE gates also remain.

The strongest parts are the deterministic domain services, action-bound confirmation, durable provider boundary, Postgres concurrency controls, strict OpenAI structured-output schema, allowlisted state changes, inventory-ledger accounting, ownership checks, authenticated web surfaces, audit records, and broad unit/E2E coverage.

**Priority counts:** 2 P0, 8 P1, 7 P2, 3 P3.

**Top five missing or unsafe capabilities:**

1. Per-conversation ordering plus Postgres concurrency controls and optimistic state versions.
2. Real deterministic multi-intent tool execution, especially delivery quotes and seller reputation.
3. Operational human handoff with ownership, SLA, transcript, and resume semantics.
4. Verified privacy deletion/anonymization with retention and legal holds.
5. Durable telemetry, replay, grading, dashboards, and release drills.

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
| Structured conversation state | Partially implemented | Rich buyer snapshot exists in `src/conversation-state.ts:84-104`, but checkout, tenant, state version, checkpoint, and durable resume dependencies are absent. |
| Model-assisted interpretation | Implemented | Strict Responses JSON schema, validation, constrained enums/paths, confidence, entities, intents, and confirmation proposal exist in `src/whatsapp.ts:2717-3344`. |
| Multi-intent handling | Partially implemented | Multiple intents/entities are stored, but runtime executes one primary legacy route and no dependency graph. |
| Deterministic tools and validation | Partially implemented | Domain services are deterministic; planner `requiredTools` are only compared with inferred post-hoc tools. |
| Resumable goals | Incorrectly implemented | `activeGoals` is overwritten every commerce turn and has no dependency, suspension, checkpoint, or resume target (`src/conversation-state.ts:220-223`). |
| Confidence and recovery | Partially implemented | Low confidence asks for clarification, but planner/provider failures before persistence have no customer recovery or replay. |
| Human escalation | Missing | Text detection creates a flag only; no support case, owner, SLA, pause, transcript handoff, or resume protocol exists. |
| Failure detection | Partially implemented | Seven simple heuristics exist; loops, abandonment, latency, delivery failure, provider errors, concurrency, and severity are not operationally detected. |
| Asynchronous grader | Present but unused | Grader and tables exist, but execution is manual and sequential; no queue, sampling policy, retry, cost budget, or always-grade risk policy. |
| Evaluation suite | Partially implemented | 251 tests and a 443-case live planner corpus exist; runtime multi-turn safety, concurrency, replay, and provider-failure matrices are missing. |
| Versioning and replay | Missing | Decisions lack model snapshot, prompt/schema/tool/policy versions, release, latency, token/cost, and immutable replay envelope. |
| Tracing and observability | Partially implemented | JSON logs and in-process counters exist; no distributed traces, persistent metrics, SLOs, alerts, queue depth, cost, or business-funnel telemetry. |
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

- **Status (14 July 2026): Partially resolved in Safety Programme Phase 2.** Production accepts only Postgres and real-Postgres parity/concurrency/copy gates pass. The remaining work is the literal all-async service/test caller port and restriction of SQLite to isolated pure/unit tests.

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

- **Expected:** a compound turn becomes an ordered read/action plan; every required fact is produced by a typed tool before response generation.
- **Actual/evidence:** `routeFromConversationPlan()` selects one legacy intent. `executedConversationTools()` infers tools after the handler. `validateRequiredTools()` merely records missing names. Existing tests explicitly accept missing `get_delivery_options` as `tool_error`.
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

### P1-7 — General human escalation is missing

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
- **Actual/evidence:** migration `024_conversation_decisions.sql` records planner and provider response ID but none of those versions/metrics.
- **Impact:** a historical failure cannot be reproduced or compared safely after prompts/models/tools change.
- **Remediation/test:** add version columns and `conversation_runs`/`tool_invocations`; provide offline replay that never executes writes or external sends.

### P2-4 — Observability is insufficient for production operations

- **Expected:** persistent metrics/traces and alerts for ingest age, queue depth, lock conflicts, provider latency/error, tool failure, abandonment, payment divergence, cost, and handoff SLA.
- **Actual/evidence:** `src/observability.ts` provides JSON logs and in-memory counters only; process restart loses counters and no alert/dashboard integration exists.
- **Impact:** incidents can remain invisible until customer reports arrive.
- **Remediation/test:** OpenTelemetry trace IDs from provider event through tool/outbox, durable metrics, SLOs, redacted logs, dashboards, and synthetic canaries.

### P2-5 — Evaluation is planner-heavy and not a release gate

- **Expected:** deterministic unit, multi-turn transcript, safety, concurrency, replay, failure injection, Postgres integration, live contract, and regression gates in CI.
- **Actual/evidence:** 251 tests pass and the corpus has 443 planner cases, but only three compound planner cases; no `.github` workflow exists. The corpus checks classification/entities more than final tool/state/action safety.
- **Impact:** excellent intent accuracy can mask unsafe runtime behavior.
- **Remediation/test:** add scenario fixtures that assert state diffs, tool calls, messages, and side effects; make offline gates mandatory and run budgeted live canaries separately.

### P2-6 — Buyer cancellation/refund and real cart mutation are absent from conversation tools

- **Expected:** authenticated, state-valid, idempotent cancellation/refund requests and add/update/remove cart tools.
- **Actual/evidence:** core status transitions and dispute review exist, but planner `cancel_order` has no buyer execution route; PSP refund execution is documented as deferred. `carts` has no cart-item persistence and `createCart()` is not used by the live WhatsApp path.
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
| `createCart` | `createCart()` and `carts` table | Buyer ID supplied by caller | Local transaction | Unused by live flow; no cart items | Present but unused |
| `updateCart` | None | None | None | Planner state only | Missing |
| `createOrder` | `createOrderFromVariant()` | Caller ownership/context; stock/price server-side | Inventory transaction, no command key | Rejects invalid state/stock | Partially implemented |
| `getOrderStatus` | `advanceOrderTracking()`/order services | Phone ownership and magic-link session | Read-only; repeated link suppression | Safe not-found/ownership copy | Implemented |
| `initiatePayment` | Paystack/Flutterwave adapters | Order state and server total | Existing local payment check; provider gaps | Provider success may precede DB persistence | Incorrectly implemented |
| `verifyPayment` | Signed webhooks and event dedup | Reference/status; Flutterwave amount/currency | Unique provider event | Paystack omits amount/currency | Partially implemented |
| `cancelOrder` | Core `transitionOrderStatus()` | State transition rules | No buyer command key | No buyer conversation route | Present but unused |
| `requestRefund` | Dispute/admin records only | Admin/session gates | No PSP refund command | Execution missing | Missing |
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

- 251 passing tests cover domain transitions, signed webhooks, duplicate event IDs, ownership, CSRF/rate limits, private uploads, Meta catalogue/Flow behavior, seller workflows, checkout, payment, shipment, reviews, privacy intake, and migration transformations.
- The OpenAI planner schema is strict and its live corpus is unusually broad for intent, Nigerian English/Pidgin interpretation, typos, role switching, and unsafe direct payment/refund requests.
- Service modules are testable with in-memory SQLite and provider doubles.

### Critical missing tests

- Same-conversation concurrency with distinct events; duplicate race; out-of-order and late events.
- Durable receipt during model timeout/quota/malformed output; replay after restart.
- Provider success followed by local crash/rollback for WhatsApp, payment, and shipment.
- Action-bound confirmation: stale/changed summary, replay, wrong action, address-only response, selection-only response.
- Paystack amount/currency mismatch and missing required fields.
- Multi-turn compound flows asserting state, required tools, final grounded response, and no unintended action.
- Human escalation pause/ownership/resume and SLA alert.
- Deletion/anonymization post-conditions and legal hold.
- Real Postgres transactions, isolation, advisory locks, worker leasing, and migration parity.
- Model refusal, context overflow, invalid JSON/schema, high latency, tool timeout, provider 429/5xx, circuit breaker, and safe customer copy.
- Payment/order/shipment reconciliation after duplicate, conflicting, or out-of-order callbacks.
- Load/soak tests for webhook acknowledgment latency and worker backlog.

The live AI corpus should remain a separate cost-controlled canary. The mandatory release gate should be deterministic: versioned recorded planner fixtures, plan-compiler tests, transcript/state/tool assertions, and failure-injection tests. High-risk production conversations should also be sampled to the asynchronous grader, with all financial and escalated turns always reviewed.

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

**Status: In progress on 14 July 2026.** The 284-test corpus passes across SQLite compatibility and strict full-suite real-Postgres parity, including two-web/two-worker database load coverage, lock/lease/late/duplicate tests, guarded inventory reservation, payout-account single-active enforcement, copy verification, typecheck, and production SQLite rejection. Twenty async micro-slices now cover seller workspace/auth and direct-store, owner-to-merchant, phone-to-user, user/merchant-by-ID, foundational user/address/merchant/store and creator creation, direct and published product/variant, cart/order, payment/receipt, shipment/quote/tracking, durable queue/provider runtime, catalogue and merchant-order listings, order-by-reference, buyer order-auth persistence, admin-auth persistence, admin dashboard/queue/dispute/risk reads, merchant payout-account persistence, group-deal persistence, creator/affiliate persistence, pending-action persistence, and WhatsApp conversation persistence plus their web, worker, script, fixture, and test call chains. Payout submission, scoped reads/decryption, decline, confirmation, replacement, KYC promotion, and redacted audits use the async contract; confirmation is serialized per merchant, conditionally claims pending state, and the schema permits one confirmed account. The async-only lifecycle covers the full payout flow, and a two-connection race proves the same pending account can be confirmed only once. Remaining: convert every other service/test caller to async database methods, remove the Postgres legacy statement worker/surface, restrict SQLite to isolated pure/unit tests, and repeat the gate.

- **Tasks:** async database interface; port all runtime queries; conversation partitioning/advisory locks; unique session key; optimistic state versions; occurred-at/sequence handling; shared rate limits.
- **Primary files:** `src/db.ts`, all service modules, `src/dev-server.ts`, migration tooling, Docker/deploy docs.
- **Migration:** Postgres-native constraints/indexes for migrations 001–026 plus `027_conversation_versions.sql` and `028_single_active_payout_account.sql`.
- **Dependencies:** Postgres in local/test/CI; optional Redis only if database rate limits/worker leases prove insufficient.
- **Acceptance:** full suite against Postgres; two app and worker instances safely process duplicates/concurrent/late events; zero SQLite runtime use in production.
- **Tests:** isolation, lock conflict/retry, inventory oversell, worker lease expiry, load/soak and failover.

### Phase 3 — Real plan execution, goals, cart, and handoff (complexity: XL)

- **Tasks:** tool registry with schemas/auth/idempotency; deterministic plan compiler; normalized cart; resumable goal graph; buyer delivery options/reputation; cancellation/refund workflow; operational human handoff.
- **Primary files:** new `src/conversation-plan.ts`, `src/tools/*`, `src/support.ts`; refactor `src/conversation-state.ts`, `src/whatsapp.ts`, `src/orders.ts`, `src/payments.ts`, `src/shipments.ts`, `src/web.ts`.
- **Migrations:** `029_goals_tools_cart.sql`, `030_support_cases.sql`, refund/outbox fields as needed.
- **Dependencies:** courier quote contract, PSP refund APIs, ops ownership/SLA definitions.
- **Acceptance:** compound turns execute all required reads in dependency order, missing tools fail closed, interruptions resume safely, multi-item carts are truthful, and escalated conversations pause automation.
- **Tests:** golden multi-turn traces, authorization matrix, cancellation/refund compensation, handoff/resume, delivery/reputation provenance.

### Phase 4 — Quality, privacy, replay, and production SRE gates (complexity: L)

- **Tasks:** version every run/tool/prompt/schema/policy; asynchronous risk-based grader; failure clustering; deletion/anonymization orchestrator; retention/legal holds; OpenTelemetry, SLOs, alerts, dashboards, cost controls, CI/release gates.
- **Primary files:** `src/conversation-review.ts`, `src/conversation-state.ts`, `src/privacy.ts`, `src/observability.ts`, scripts, new CI workflows.
- **Migrations:** `031_conversation_runtime_observability.sql`, `032_privacy_retention.sql`.
- **Dependencies:** telemetry/alert backend and agreed retention schedule.
- **Acceptance:** any historical turn is safely replayable offline; all high-risk turns are graded; privacy completion proves deletion post-conditions; alert drills detect backlog/provider/payment divergence; required tests block release.
- **Tests:** rubric/version replay, reviewer budget/outage, retention/legal hold, trace continuity, SLO and alert canaries.

## Final production-readiness decision

Phases 0 and 1 provide the current safety boundary. Complete the remaining Phase 2 async caller cutover before multiple replicas or reliability claims. Phase 3 is required before Neo can truthfully claim robust compound conversation handling, resumable shopping goals, buyer delivery answers, cancellation/refund self-service, or human fallback. Phase 4 supplies the evidence and operational controls needed for general production approval.

The recommended next implementation slice remains **Phase 2 only**: port order-review eligibility/context, create/get/order reads, merchant/product summaries, public review lists, and audit writes plus every catalogue, buyer-web, WhatsApp, and test caller while preserving buyer ownership, delivered/completed eligibility, one review per order, published-only public aggregates, comment limits, deterministic ordering, and audit snapshots. Do not begin Phase 3 yet.
