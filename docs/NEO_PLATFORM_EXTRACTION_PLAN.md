# Neo Conversational Execution Platform Extraction Plan

> **Completed programme / decision record.** PX-00 through PX-14 are complete. This file preserves the extraction sequence and compatibility gates; it does not describe active work. Read [System architecture](handbook/02-system-architecture.md) for the current Platform Core and Commerce boundary.

**Status:** Core extraction complete; non-Commerce business domains deliberately not implemented
**Historical source:** the completed Conversational Execution Platform architecture audit supplied with the implementation brief, revalidated against the repository before each slice
**Compatibility rule:** preserve the current Commerce runtime, PostgreSQL records, replay envelopes, benchmark results, and provider isolation while ownership moves behind typed contracts
**Current slice:** none — PX-00 through PX-14 are complete
**Next slice:** none; current work returns to the systemic reliability audit

## Purpose

Neo is currently a sophisticated Commerce assistant with several reusable execution mechanisms. This programme turns those mechanisms into a reusable conversational execution platform without weakening the safety guarantees already earned by the Commerce implementation. It is an incremental dependency inversion, not a rewrite or a mechanical file move.

The platform owns execution lifecycle guarantees: actor/session binding, authorization order, confirmation claims, idempotency, dependency execution, fact capture, transition recording, replay isolation, version dispatch, response grounding, and correlated telemetry. Domain modules own business vocabulary, intents, goals, resolvers, workflows, eligibility rules, tools, facts, response mappings, provider interpretation, and evaluation fixtures.

## Verification model

The implementation brief asks for both an isolated suite and a Docker PostgreSQL suite. The current repository deliberately removed the SQLite isolated-test adapter and exposes one complete PostgreSQL suite through `npm test`; reintroducing SQLite would violate the completed Safety Phase 2 contract. Each slice therefore runs all focused tests and the complete Docker PostgreSQL suite, plus the deterministic assistant benchmark, typecheck, documentation validation, and `git diff --check`. Live providers and deployment are excluded.

The Commerce freeze covers buyer, seller, governance, support, planning, tool selection, authorization, confirmation, idempotency, replay, grounded responses, provider isolation, conversation persistence, benchmark behavior, zero unintended writes, and PostgreSQL semantics. Existing end-to-end coverage remains authoritative; a slice adds characterization tests wherever its boundary is not already observable.

## Dependency-ordered slices

| Slice | Boundary | Depends on | Acceptance contract | Status |
|---|---|---|---|---|
| PX-00 | Gap ledger and Commerce behavior freeze | None | Every audited gap is classified; current tests and benchmark define compatibility | Complete |
| PX-01 | Typed domain tool registration and generic compiler | PX-00 | An arbitrary typed domain registers a versioned tool graph; Core compiles dependencies without Commerce imports; Commerce uses the adapter with unchanged plans | Complete |
| PX-02A | Registered action lifecycle | PX-01 | Core orders authorization, confirmation, idempotency, execution, typed fact capture, and errors; the existing Commerce action facade delegates to registered policy adapters without behavior drift | Complete |
| PX-02B.1 | Generic read lifecycle and public Commerce handlers | PX-02A | Core executes dependency-safe registered read handlers; public catalogue, group-deal, product, inventory, reputation, and delivery facts/blockers retain parity | Complete |
| PX-02B.2 | Buyer-owned read handlers | PX-02B.1 | Saved cart, pending checkout, and order status move through typed Commerce handlers with exact ownership/fact/context parity | Complete |
| PX-02B.3 | Seller-owned read handlers | PX-02B.2 | Seller catalogue/draft/workspace/payout/customer/order reads move through typed Commerce handlers; the legacy read switch is removed | Complete |
| PX-03 | Domain registration and runtime dispatch | PX-02B.3 | A domain module registers versioned planner, goal, context, workflow, policy, tool, response, replay, persistence, telemetry, and evaluation capabilities; runtime selection is explicit and fail-closed | Complete |
| PX-04 | Domain-neutral planner and session state | PX-03 | Core planner/session contracts contain no mandatory Commerce intents, tools, paths, or state; the Commerce adapter preserves current structured planning and state behavior | Complete |
| PX-05 | Generic goals, context, memory, and workflow lifecycle | PX-04 | Domain-typed goals/resolvers/workflows use one Core lifecycle; overlapping authoritative/shadow goal models are reconciled; pause/resume/terminal behavior is domain-neutral | Complete |
| PX-06 | Registered policy, authorization, confirmation, and idempotency | PX-05 | Core owns fail-closed execution order and bindings; Commerce supplies ownership/eligibility/copy rules; no Commerce policy case is mandatory in Core | Complete |
| PX-07 | Grounded response composition | PX-06 | Core composes typed goals, facts, blockers, policies, and transitions; Commerce response purposes/renderers are registered and replayable | Complete |
| PX-08 | Domain-aware persistence and forward migration | PX-03 | Sessions/executions bind tenant, domain, actor, channel, and contract versions; generic state and business records are separated; old records remain readable during verified forward migration | Complete |
| PX-09 | Domain-neutral replay and version dispatch | PX-05, PX-06, PX-07, PX-08 | Replay uses registered domain codecs, performs no reads/writes/provider calls, validates all frozen bindings, and dispatches historical versions without Commerce knowledge | Complete |
| PX-10 | Platform observability, regression, and evaluation harness | PX-09 | Generic lifecycle telemetry and test assertions are separated from Commerce metrics/fixtures; domain suites register deterministic cases | Complete |
| PX-11 | Provider and durable command/event registration | PX-03, PX-06 | Core queue/provider lifecycle accepts typed domain commands/events while domains own provider meaning; current provider safety remains unchanged | Complete |
| PX-12 | Contract-level substitution proof | PX-02–PX-11 | Neutral typed fixtures exercise registration, goals, context, policy, confirmation, state, response, replay, regression, telemetry, and versioning without adding a business domain | Complete |
| PX-13 | Legacy compatibility removal and boundary enforcement | PX-12 | No supported Core route imports Commerce implementations; obsolete compatibility paths are removed; all gates pass | Complete |
| PX-14 | Core control-plane completion | PX-13 | Composition-root turn dispatch, stable conversation identity, deterministic migrators, generic confirmation storage, registered durable queues/reconciliation, redaction/retention, interruption/resume, transition journals, lifecycle traces, and planner-provider separation work without domain business code | Complete |

Slices stay bounded and independently verifiable. A later slice may be split when direct source inspection shows that its acceptance contract cannot remain coherent and reviewable as one change.

## Validated gap ledger

### GAP-PLAT-001 — WhatsApp owns the execution control plane

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** runtime orchestration and domain dispatch
- **Current owner:** `src/whatsapp.ts`
- **Correct owner:** Core lifecycle with a registered Commerce domain adapter and a thin WhatsApp channel adapter
- **Repository evidence:** `src/whatsapp.ts` imports Commerce services directly, declares Commerce planner schemas and prompts, and routes buyer/seller/governance workflows in one channel module.
- **Architectural consequence:** a second domain must edit the WhatsApp runtime and inherit Commerce routing assumptions.
- **Required boundary:** versioned domain registration and Core runtime dispatch contracts.
- **Dependencies:** GAP-PLAT-003, GAP-PLAT-002.
- **Migration risk:** very high; this is the broadest behavior surface.
- **Compatibility strategy:** route one existing workflow at a time through registered adapters; retain the current public ingestion API until parity is proven.
- **Required tests:** current WhatsApp corpus, domain dispatch contract tests, cross-domain rejection, full benchmark, zero provider calls in deterministic tests.
- **Documentation impact:** architecture runtime topology, product AI responsibility boundary, audit, handoff.
- **Status:** Confirmed; owned by PX-03 onward.
- **Next action:** finish PX-01 and PX-02 before introducing runtime dispatch.

### GAP-PLAT-002 — Core state and planner types are closed Commerce unions

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** planner, state, session, workflow
- **Current owner:** `src/conversation-state.ts` and Commerce schema declarations in `src/whatsapp.ts`
- **Correct owner:** Core versioned envelopes plus domain-registered typed payloads.
- **Repository evidence:** intents, tools, conversation paths, goal types, references, and `CommerceSessionState` are closed unions required by the current runtime.
- **Architectural consequence:** adding Finance or Healthcare requires editing Core types and routing.
- **Required boundary:** generic planner/session envelopes parameterized by registered domain schemas and codecs.
- **Dependencies:** GAP-PLAT-013, GAP-PLAT-003.
- **Migration risk:** high because durable sessions and replay envelopes contain these values.
- **Compatibility strategy:** wrap the existing Commerce state as the first registered payload; preserve schema version 1 readers until forward migration is verified.
- **Required tests:** schema compatibility, historical record readers, domain mismatch failures, Commerce planner characterization.
- **Documentation impact:** persistence, planner, workflow, versioning sections.
- **Status:** Confirmed; owned by PX-04 and PX-08.
- **Next action:** establish the smaller tool-registration precedent in PX-01.

### GAP-PLAT-003 — Tool registry, compiler, and executors are Commerce-static

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** tool orchestration
- **Current owner:** `src/conversation-plan.ts`
- **Correct owner:** Core generic dependency/execution lifecycle plus Commerce tool registration and handlers.
- **Repository evidence:** `CONVERSATION_TOOL_REGISTRY` is keyed by `ConversationToolName`; the compiler closes over that registry; read and action execution import Commerce services and branch on Commerce tool names.
- **Architectural consequence:** arbitrary typed domain graphs cannot register without editing the central Commerce implementation.
- **Required boundary:** versioned typed tool registration, generic compiler, registered handlers, typed facts, explicit error semantics, authorization, confirmation, idempotency, replay, persistence, and telemetry metadata.
- **Dependencies:** none beyond the Commerce freeze.
- **Migration risk:** medium for compiler extraction; high for executor extraction.
- **Compatibility strategy:** first move metadata and compilation behind an adapter, then move handlers incrementally with exact plan/result parity.
- **Required tests:** arbitrary non-Commerce graph, cycle/missing-dependency rejection, complete Commerce registry characterization, existing read/action tests, replay parity.
- **Documentation impact:** tool orchestration and domain registration.
- **Status:** Resolved through PX-02B.3. Core owns generic compilation plus read/action lifecycle order; Commerce owns all 37 tool definitions and every public, buyer, and seller handler/fact/authorization adapter. The compatibility facade has no Commerce read switch or direct read-service import.
- **Next action:** bind these tool capabilities into the complete fail-closed domain runtime registration in PX-03.

### GAP-PLAT-004 — Policy is a mandatory Commerce case table

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** deterministic policy
- **Current owner:** `src/conversation-policy.ts`
- **Correct owner:** Core policy evaluation lifecycle plus registered Commerce policy rules.
- **Repository evidence:** policy inputs and branches enumerate buyer discovery, checkout, order, seller, privacy, and support goals/tools directly.
- **Architectural consequence:** Core cannot evaluate another domain without adding Commerce-style branches and unions.
- **Required boundary:** versioned domain policy provider, generic decision/result envelope, fail-closed Core policy ordering.
- **Dependencies:** GAP-PLAT-002, GAP-PLAT-003, GAP-PLAT-005.
- **Migration risk:** high because policy blocks unsafe actions.
- **Compatibility strategy:** run the Commerce provider through the new evaluator first; compare exact decisions/rejections in characterization and replay tests.
- **Required tests:** exact current policy matrix, cross-domain denial, explainability/version evidence, replay parity.
- **Documentation impact:** policy, authorization, replay.
- **Status:** Confirmed; owned by PX-06.
- **Next action:** complete registered runtime and goal contracts first.

### GAP-PLAT-005 — Replay runtime knows Commerce routes and facts

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** replay and regression
- **Current owner:** `src/conversation-replay-runtime.ts` with Commerce lists also in `src/conversation-replay.ts`
- **Correct owner:** Core replay engine with registered versioned domain codecs/adapters.
- **Repository evidence:** candidate replay has per-route Commerce functions, Commerce fact types, Commerce tool allowlists, and Commerce structural comparison keys.
- **Architectural consequence:** replaying another domain requires editing the engine and risks introducing live dependencies.
- **Required boundary:** domain replay codec, version dispatch, frozen authorization/policy/fact validation, zero-effect Core runner.
- **Dependencies:** GAP-PLAT-002 through GAP-PLAT-010 and GAP-PLAT-013.
- **Migration risk:** very high because replay is a release and governance boundary.
- **Compatibility strategy:** preserve existing envelopes and route Commerce versions to an adapter; prove byte-stable or semantically equivalent replay before removing branches.
- **Required tests:** no DB/provider/write access, historical envelope dispatch, actor/session/subject/version tamper rejection, Commerce parity, arbitrary domain fixture.
- **Documentation impact:** replay, quality operations, versioning.
- **Status:** Confirmed; owned by PX-09.
- **Next action:** do not move replay before registered state/policy/response contracts exist.

### GAP-PLAT-006 — Conversation persistence lacks explicit domain, tenant, and contract-version isolation

- **Audit severity:** P1
- **Classification:** Confirmed
- **Capability:** persistence and multi-domain isolation
- **Current owner:** shared conversation/session/goal/tool/replay tables.
- **Correct owner:** Core execution persistence with explicit tenant/domain/version bindings; domain business stores remain domain-owned.
- **Repository evidence:** `chat_sessions` is channel/phone centred; goal and tool-run records are generic-shaped but do not consistently bind domain and per-capability schema versions.
- **Architectural consequence:** records cannot be dispatched or isolated safely across domains and historical contracts.
- **Required boundary:** domain/tenant/version columns and compatibility readers with forward-only migrations.
- **Dependencies:** GAP-PLAT-013 and domain registration.
- **Migration risk:** very high; production data and replay evidence must remain readable.
- **Compatibility strategy:** nullable/backfilled columns, Commerce defaults only for verified existing records, dual readers during migration, constraint tightening after evidence.
- **Required tests:** old-row reads, backfill, cross-domain access rejection, PostgreSQL constraints/indexes/races, replay durability.
- **Documentation impact:** persistence schema and migration strategy.
- **Status:** Confirmed; owned by PX-08.
- **Next action:** define versioned domain identity before schema changes.

### GAP-PLAT-007 — Authoritative and shadow goal models overlap

- **Audit severity:** P2
- **Classification:** Confirmed but recommendation revised
- **Capability:** goals and conversation memory
- **Current owner:** `src/conversation-goals.ts`, `src/conversation-shadow.ts`, and session state.
- **Correct owner:** one generic authoritative goal lifecycle; shadow records remain evaluation evidence only until safely retired.
- **Repository evidence:** overlapping goal/tool outcome concepts are persisted through different records and lifecycle paths.
- **Architectural consequence:** ownership, resume, and replay semantics can diverge.
- **Required boundary:** versioned goal definition/instance/transition contracts with typed domain data.
- **Dependencies:** GAP-PLAT-002 and domain registration.
- **Migration risk:** high; historical quality evidence must not be silently reinterpreted.
- **Compatibility strategy:** identify authoritative reads, dual-read only for verified historical needs, stop new semantic duplication before retirement.
- **Required tests:** resume/terminal transitions, interruption hierarchy, replay reconstruction, old shadow evidence export.
- **Documentation impact:** goals, memory, quality operations.
- **Status:** Confirmed; owned by PX-05. Recommendation revised to preserve shadow evidence during migration rather than merge records mechanically.
- **Next action:** inventory authoritative readers during PX-05.

### GAP-PLAT-008 — Reference resolution is Commerce-only

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** bounded context resolution
- **Current owner:** `src/conversation-reference.ts`
- **Correct owner:** Core resolver lifecycle with registered domain resolvers.
- **Repository evidence:** product, cart, order, seller, and Commerce goal referents are encoded directly.
- **Architectural consequence:** a new entity type requires Core routing changes.
- **Required boundary:** typed/versioned resolver registration, authorization scope, stale/missing/resolved result contract, replay codec.
- **Dependencies:** GAP-PLAT-002 and GAP-PLAT-007.
- **Migration risk:** high because incorrect reference resolution can disclose or mutate another subject.
- **Compatibility strategy:** adapt current resolvers unchanged and preserve freshness/ownership checks.
- **Required tests:** stale/missing/cross-user/cross-domain failures, Commerce ordinal/demonstrative parity, offline replay.
- **Documentation impact:** context and authorization.
- **Status:** Confirmed; owned by PX-05.
- **Next action:** define goal and context registration together.

### GAP-PLAT-009 — Confirmation lifecycle is typed to Commerce payloads

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** consequential-action confirmation
- **Current owner:** `src/pending-actions.ts` plus WhatsApp Commerce handlers.
- **Correct owner:** Core confirmation lifecycle with domain payload codecs and domain copy.
- **Repository evidence:** pending-action payload unions and validation paths encode orders, carts, refunds, reviews, group deals, and seller actions.
- **Architectural consequence:** another domain must copy or extend Commerce action types to gain the same safety guarantees.
- **Required boundary:** typed action specification and codec bound to actor, session, subject, decision, prerequisites, expiry, claim, completion, cancellation, replacement, and replay rejection.
- **Dependencies:** GAP-PLAT-003, GAP-PLAT-004, GAP-PLAT-013.
- **Migration risk:** very high; weak compatibility could authorize the wrong effect.
- **Compatibility strategy:** retain durable IDs/digests and current payload readers; dispatch payload validation by stored domain/version.
- **Required tests:** tamper, expiry, replacement, claim race, duplicate/replay rejection, exact Commerce actions, non-Commerce proof.
- **Documentation impact:** consequential-action boundary and persistence.
- **Status:** Confirmed; owned by PX-06 and PX-08.
- **Next action:** expose confirmation metadata in the tool contract during PX-01.

### GAP-PLAT-010 — Grounded response contract is a Commerce union

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** response composition
- **Current owner:** `src/conversation-response.ts`
- **Correct owner:** Core grounded composition envelope with registered domain outcome mappings/renderers.
- **Repository evidence:** response purposes and payloads enumerate catalogue, cart, checkout, order, group-deal, seller, privacy, and support outcomes.
- **Architectural consequence:** Core cannot render another domain without Commerce response branches.
- **Required boundary:** typed goals/facts/blockers/policies/transitions input, versioned structured output, domain renderer registration, channel delivery adapter.
- **Dependencies:** GAP-PLAT-003, GAP-PLAT-004, GAP-PLAT-007, GAP-PLAT-008.
- **Migration risk:** high because grounding and information disclosure are safety properties.
- **Compatibility strategy:** wrap current composer as Commerce v1 and compare exact purpose/fact IDs/surfaces/copy where copy is contractual.
- **Required tests:** no unsupported facts, authorization redaction, exact Commerce characterization, domain renderer isolation, replay parity.
- **Documentation impact:** response grounding and channel boundary.
- **Status:** Confirmed; owned by PX-07.
- **Next action:** wait for typed fact and policy contracts.

### GAP-PLAT-011 — Quality SQL, fixtures, and telemetry encode Commerce outcomes

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** observability, regression, and model evaluation
- **Current owner:** `src/conversation-quality-operations.ts`, benchmark scripts, and Commerce fixtures.
- **Correct owner:** Core lifecycle telemetry/assertions plus separately registered domain metrics and fixtures.
- **Repository evidence:** operational checks inspect catalogue/group-deal response JSON and the baseline requires Commerce goals/tools.
- **Architectural consequence:** platform health and correctness cannot be measured for another domain without changing central code.
- **Required boundary:** stable platform event attributes and domain evaluation-suite registration.
- **Dependencies:** replay and response contracts.
- **Migration risk:** medium; alerts and release gates must retain meaning.
- **Compatibility strategy:** preserve Commerce dashboard/benchmark as a domain suite while introducing domain-neutral invariants alongside it.
- **Required tests:** arbitrary domain deterministic suite, unintended-write detection, lifecycle correlation, Commerce 12/12 benchmark parity.
- **Documentation impact:** observability, release gates, quality operations.
- **Status:** Confirmed; owned by PX-10.
- **Next action:** define after replay envelope dispatch is domain-neutral.

### GAP-PLAT-012 — Durable queue command and event unions are closed over Commerce providers

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** durable provider execution
- **Current owner:** `src/durable-queue.ts` and `src/provider-runtime.ts`
- **Correct owner:** Core durable receipt/claim/retry/reconciliation lifecycle with domain-registered typed codecs and handlers.
- **Repository evidence:** command/event types enumerate current payment, logistics, payout, refund, catalogue, WhatsApp, and storage operations.
- **Architectural consequence:** a new domain side effect requires editing the central queue schema/runtime.
- **Required boundary:** domain/version/type discriminator, codec registry, stable idempotency key, generic delivery outcome, provider-free replay.
- **Dependencies:** domain registration, authorization/confirmation, persistence versioning.
- **Migration risk:** very high because ambiguous external outcomes must remain recoverable.
- **Compatibility strategy:** register existing command codecs without changing durable keys or workers, then migrate dispatch one family at a time.
- **Required tests:** unknown-domain/type rejection, old command delivery/reconciliation, lease/retry/dead-letter parity, no provider calls in replay.
- **Documentation impact:** provider boundary, queue operations, persistence.
- **Status:** Confirmed; owned by PX-11.
- **Next action:** retain current provider runtime until generic domain dispatch is proven.

### GAP-PLAT-013 — Version labels exist without general compatibility dispatch

- **Audit severity:** P2
- **Classification:** Confirmed
- **Capability:** versioning and historical interpretation
- **Current owner:** scattered string constants and current-only readers.
- **Correct owner:** Core version registry/dispatch with domain-provided codecs and explicit support policy.
- **Repository evidence:** planner, policy, tool, response, replay, and adapter labels are persisted, while state schema interpretation is largely current-version and no general migrator/compatibility dispatcher exists.
- **Architectural consequence:** labels identify drift but do not guarantee old conversations remain executable or replayable.
- **Required boundary:** validated version identifiers, compatibility registry, decode/migrate/unsupported semantics, persisted domain-adapter versions.
- **Dependencies:** shared platform contracts.
- **Migration risk:** high because silent reinterpretation is worse than explicit rejection.
- **Compatibility strategy:** register every existing version before introducing successors; fail closed on unknown versions; add migrators only when a real schema change requires one.
- **Required tests:** known-current dispatch, historical fixture, unknown-version rejection, migration determinism, replay binding.
- **Documentation impact:** every durable execution contract and migration policy.
- **Status:** Confirmed; begins in PX-01 and completes through PX-09.
- **Next action:** require validated version IDs in the first registration contract.

### GAP-PLAT-014 — Provider interfaces are reusable but provider meaning leaks upward

- **Audit severity:** P2
- **Classification:** Confirmed but recommendation revised
- **Capability:** provider abstraction
- **Current owner:** provider interfaces are already separated; Commerce runtimes interpret their results.
- **Correct owner:** existing provider adapters plus domain-owned interpretation behind Core queue lifecycles.
- **Repository evidence:** payment, logistics, storage, identity, and model interfaces are replaceable and explicit, while Commerce policy/runtime still selects business meaning.
- **Architectural consequence:** replacing a provider is viable, but reusing the execution platform for a different domain remains coupled.
- **Required boundary:** no new universal provider abstraction; register typed domain commands and keep provider calls outside replay.
- **Dependencies:** GAP-PLAT-012.
- **Migration risk:** medium if existing certified adapters are disturbed.
- **Compatibility strategy:** preserve interfaces and deployed configuration; move only interpretation/dispatch ownership.
- **Required tests:** current provider contract tests, disabled/test/sandbox/live state, replay isolation.
- **Documentation impact:** provider strategy and domain ownership.
- **Status:** Existing provider replacement boundary already resolved; domain dispatch remains in PX-11. Recommendation revised to avoid a redundant abstraction layer.
- **Next action:** leave providers untouched during early Core extraction.

### GAP-PLAT-015 — No non-Commerce end-to-end proof exists

- **Audit severity:** P1 completion blocker
- **Classification:** Confirmed
- **Capability:** platform reusability proof
- **Current owner:** none; all complete workflows are Commerce.
- **Correct owner:** a future reference domain registered through public platform contracts when product scope calls for it.
- **Repository evidence:** planner intents, tools, goals, references, policies, responses, replay adapters, fixtures, and durable records all exercise Commerce/support/governance semantics.
- **Architectural consequence:** interfaces alone cannot prove that Core is domain-neutral.
- **Required boundary:** a future provider-free reference workflow using the same lifecycle and no Core modifications.
- **Dependencies:** all reusable lifecycle boundaries and persistence/replay/versioning.
- **Migration risk:** low to Commerce if isolated; high risk of false proof if it bypasses required lifecycle steps.
- **Compatibility strategy:** neutral contract fixtures qualify Core today; a future business-domain module must remain independently removable and make no live-provider claim until explicitly scoped.
- **Required tests:** registration, goal/context/session, policy/auth, exact confirmation, duplicate/replay rejection, persistence, grounded response, telemetry, regression, version dispatch, Commerce non-regression.
- **Documentation impact:** platform qualification, architecture, claims boundary, audit, handoff.
- **Status:** Deliberately deferred. The user requested reusable Core only, not Finance or Healthcare implementation. PX-12 uses neutral contract fixtures and makes no multi-domain product claim.
- **Next action:** none until a non-Commerce product domain is explicitly requested.

## Slice PX-01 acceptance contract

PX-01 completed on 18 July 2026 with all of the following verified:

- [x] A Core module defines a typed, versioned domain tool registration without importing Commerce types or implementations.
- [x] Tool names, authorization policy IDs, idempotency policy IDs, confirmation policy IDs, and fact-schema version IDs remain strongly typed by the registering domain.
- [x] Core validates version identifiers and compiles arbitrary dependency graphs deterministically.
- [x] Missing dependencies and cycles fail explicitly before execution.
- [x] Commerce owns its registry metadata through a `commerce` registration adapter.
- [x] `src/conversation-plan.ts` delegates compilation to Core while preserving its existing exports and every compiled Commerce plan.
- [x] Characterization tests cover the complete Commerce registry metadata and a non-Commerce example graph.
- [x] Focused tests, the complete PostgreSQL suite, assistant benchmark, typecheck, docs validation, and diff checks pass.
- [x] Architecture, audit, and handoff state record the boundary and name PX-02. `docs/NEO_SPEC.md` was intentionally unchanged because this internal dependency inversion changes no product contract.

Verification evidence:

- Focused PostgreSQL tests: 33/33 passed across the new platform contracts, existing Commerce compiler behavior, seller actions, and zero-effect replay.
- Complete PostgreSQL 17 suite: 531/531 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- `npm run typecheck`: passed.
- `npm run docs:check`: 25 pages, 38 topics, 17 diagrams, 758 links, and 12 OpenAPI operations passed.
- `git diff --check`: passed.

## Slice PX-02A acceptance contract

PX-02A completed on 18 July 2026 with all of the following verified:

- [x] Core validates that the requested tool is a registered action.
- [x] Core owns the fail-closed order: authorization, confirmation, idempotency, effect execution, then typed fact capture.
- [x] A denial stops every later lifecycle stage and exposes a structured stage/code error.
- [x] Commerce authorization, exact pending-action confirmation, and idempotency rules live in a typed Commerce adapter rather than Core.
- [x] `executeRegisteredConversationAction` delegates through the new lifecycle while preserving its historical API, return shape, facts, and rejection messages.
- [x] An arbitrary neutral reference action proves the lifecycle without Commerce imports or effects.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused tests: 26/26 passed, including the generic action order/denial tests and Commerce buyer/governance action compatibility.
- Complete PostgreSQL 17 suite: 534/534 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-02B.1 acceptance contract

PX-02B.1 completed on 18 July 2026 with all of the following verified:

- [x] Core owns read authorization, dependency blocking, action deferral, registered handler dispatch, and explicit missing-handler failure.
- [x] A neutral reference graph proves ordered reads, authorization denial, dependency propagation, and zero action execution without Commerce imports.
- [x] Commerce owns the public catalogue/deal/product/inventory/reputation/delivery handlers, typed shared context, and fact codecs.
- [x] The legacy public branches are removed from `src/conversation-plan.ts`; the compatibility facade preserves exact plan, result, blocker, context, and replay shapes.
- [x] Direct PostgreSQL characterization covers successful catalogue facts plus missing-input/dependency/delivery blockers.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused tests: 23/23 passed.
- Complete PostgreSQL 17 suite: 538/538 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-02B.2 acceptance contract

PX-02B.2 completed on 18 July 2026 with all of the following verified:

- [x] Commerce owns buyer saved-cart, pending-checkout, and order-status handlers plus their typed facts and authorization context.
- [x] Exact verified-buyer, phone, session, order-reference, cart-version, and pending-action ownership/revalidation behavior remains unchanged.
- [x] Core dispatches these registered handlers without Commerce vocabulary or service imports.
- [x] The legacy buyer branches and buyer-service imports are removed from `src/conversation-plan.ts`; the compatibility facade preserves exact fact, blocker, context, and durable result shapes.
- [x] Direct PostgreSQL characterization covers missing identity/reference blockers, stale-cart rejection, and the no-write pending-checkout `not_started` fact.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused tests: 22/22 passed.
- Complete PostgreSQL 17 suite: 540/540 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-02B.3 acceptance contract

PX-02B.3 completed on 18 July 2026 with all of the following verified:

- [x] Commerce owns all seller catalogue, product-draft, workspace, payout, customer, and order handlers plus their typed facts, authorization, callback boundary, and mutable contexts.
- [x] Every registered seller read fails closed before data access without an exact verified actor and merchant-owner binding.
- [x] Catalogue/store ownership, draft checkpoint validation, protected payout boundaries, customer ownership, and order ownership/reference behavior remain unchanged.
- [x] `src/conversation-plan.ts` contains no seller read branch, seller fact codec, seller service import, or duplicate dependency/action orchestration; every registered read and deferred action now passes through Core.
- [x] Direct PostgreSQL characterization covers all eight authorization failures and successful catalogue/workspace/order-list facts and contexts.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused tests: 22/22 passed.
- Complete PostgreSQL 17 suite: 542/542 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-03 acceptance contract

PX-03 completed on 18 July 2026 with all of the following verified:

- [x] Core owns a typed domain runtime registration, version validation, immutable directory, duplicate-domain rejection, unknown-domain rejection, and explicit read/action dispatch.
- [x] Every domain registers versioned planner, goal, context, workflow, policy, tool, response, replay, persistence, telemetry, and evaluation capability contracts without unbounded payload types.
- [x] Commerce registers its complete 37-tool graph and live read/action operations through one versioned domain adapter.
- [x] `src/conversation-plan.ts` is a historical compatibility facade; read and action execution dispatch through the Commerce registration with unchanged result/replay shapes.
- [x] An independent neutral reference registration compiles and dispatches typed read/action operations without a Core or registry change, and cross-domain requests fail closed.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused Core/reference-contract tests: 14/14 passed.
- Focused Commerce compatibility tests: 20/20 passed on PostgreSQL.
- Complete PostgreSQL 17 suite: 546/546 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-04 acceptance contract

PX-04 completed on 18 July 2026 with all of the following verified:

- [x] Core owns generic typed planner decisions, versioned session envelopes, state creation/reduction/synchronization, and registered-tool validation.
- [x] Core conversation contracts contain no mandatory Commerce intent, entity, tool, path, goal, cart, buyer, seller, checkout, product, or order type.
- [x] Session envelopes fail closed on domain, adapter-version, or state-schema drift and clone state at the boundary.
- [x] Commerce registers its existing planner and context versions through the typed state contract; historical state functions delegate through Core with unchanged state and replay behavior.
- [x] A neutral reference contract proves independent state creation, typed reduction, synchronization, envelope round-trip, and registered-tool validation without Core changes.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused state/policy tests: 28/28 passed.
- Focused registration/plan tests: 22/22 passed.
- Complete PostgreSQL 17 suite: 550/550 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-05 acceptance contract

PX-05 completed on 18 July 2026 with all of the following verified:

- [x] Core owns typed goal definitions, required-tool progress, pause/resume/escalate/terminal transitions, resume policy, bounded reference resolution, and memory redaction contracts.
- [x] Commerce goal-to-tool definitions and buyer-goal grouping moved out of persistence code into the registered Commerce workflow adapter.
- [x] `conversation_goals` is authoritative for execution progress and completed tools; `conversation_shadow_goals` is authoritative for typed checkpoints and bounded reference memory.
- [x] A shadow checkpoint may be revalidated as an action prerequisite but cannot authorize an action without independent actor, subject, merchant/store, confirmation, idempotency, and receipt bindings.
- [x] Existing PostgreSQL goal persistence and all buyer/seller/support resume and terminal behavior remain shape-compatible.
- [x] An independent neutral reference workflow proves arbitrary goals, tools, references, memory, progress, and lifecycle transitions without Core changes.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused platform/workflow/policy tests: 36/36 passed.
- Focused PostgreSQL WhatsApp goal lifecycles: 4/4 passed.
- Complete PostgreSQL 17 suite: 554/554 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slice PX-06 acceptance contract

PX-06 completed on 18 July 2026 with all of the following verified:

- [x] Core owns a typed, versioned policy registry and evaluates domain policy contracts fail-closed without Commerce vocabulary.
- [x] Core validates exact domain, actor, subject, session, action, confirmation-event, and idempotency bindings before consequential execution.
- [x] Commerce action authorization and pending-confirmation checks delegate their shared binding validation through Core while preserving historical error codes and eligibility rules.
- [x] Commerce dialogue policy is registered and evaluated through Core while its product, discovery, clarification, and copy rules remain domain-owned.
- [x] An independent neutral reference policy proves registration, deterministic evaluation, exact binding validation, and mismatch rejection without Core changes.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, and diff checks pass.

Verification evidence:

- Focused policy/action/plan tests: 45/45 passed.
- Complete PostgreSQL 17 suite: 558/558 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Slices PX-07 through PX-14 acceptance contract

PX-07 through PX-14 completed on 18 July 2026 with all of the following verified on the consolidated final tree:

- [x] Core composes versioned grounded responses from typed goals, facts, blockers, policies, and transitions; every Commerce purpose is registered and the historical composers delegate without output drift.
- [x] Forward migrations bind conversation, execution, confirmation, replay, inbox, and outbox records to tenant, domain, and contract versions while preserving verified legacy Commerce rows and migration-source cutover compatibility.
- [x] The immutable generic execution store separates platform state from domain business records and rejects cross-tenant/domain access and rewrites.
- [x] Registered replay codecs dispatch historical versions offline, clone frozen payloads, validate exact bindings, and expose no database or provider capability.
- [x] Correlated Core lifecycle telemetry is separate from domain metric names; deterministic domain evaluation suites are registered independently.
- [x] Typed durable provider commands/events preserve live, sandbox, test, disabled, and replay boundaries while Commerce owns provider meaning.
- [x] Neutral contract fixtures exercise arbitrary typed registrations without introducing Finance, Healthcare, or any other business-domain module or table.
- [x] The production WhatsApp worker maps Commerce callbacks into a channel-neutral turn envelope and dispatches them through the composition root without changing response or provider behavior.
- [x] Core owns deterministic state/replay migration, generic pending confirmations, stable conversation identity, namespaced aliases, domain queue dispatch/reconciliation evidence, redaction/retention, cross-domain interruption/resume, append-only transition journals, persisted lifecycle traces, and planner-provider mechanics.
- [x] Core boundary tests reject Commerce implementation imports/vocabulary, and the retained historical plan facade dispatches only through the Commerce registration.
- [x] Focused tests, complete PostgreSQL suite, benchmark, typecheck, docs validation, migration-source compatibility, and diff checks pass.

Verification evidence:

- Focused Core response/replay compatibility tests: 41/41 passed against PostgreSQL where persistence was required.
- Focused persistence, replay, telemetry, provider, planner, confirmation, queue, transition, and boundary tests: all passed.
- Historical SQLite-to-Postgres cutover-reader regression: passed; SQLite remains migration-source-only.
- Complete PostgreSQL 17 suite: 584/584 passed, zero skipped.
- Deterministic assistant benchmark: 12/12 passed with zero unintended writes.
- Typecheck, documentation validation, and `git diff --check`: passed.

## Decision log

- **2026-07-18:** The requested isolated/SQLite verification lane is classified as stale relative to the completed PostgreSQL-only runtime. The full Docker PostgreSQL suite is the sole complete application suite; SQLite will not be restored.
- **2026-07-18:** Existing provider interfaces are retained. The programme will generalize domain command registration and interpretation rather than create another provider abstraction.
- **2026-07-18:** Non-Commerce business-domain implementation is explicitly deferred. Core is tested with neutral typed fixtures; Finance and Healthcare modules, tables, and workflows are out of scope until separately requested.
- **2026-07-18:** PX-01 completed. The Core compiler carries the new confirmation and result-schema metadata, while the Commerce compatibility facade deliberately projects the historical compiled-plan shape so existing durable traces and replay envelopes do not change before version-dispatch support exists.
- **2026-07-18:** PX-02 was split after direct source inspection. The compact action policy lifecycle is PX-02A; the large stateful Commerce read executor is PX-02B so its tool handlers and shared typed context can be extracted honestly rather than hidden behind a legacy plan-level adapter.
- **2026-07-18:** PX-02A completed. Core owns lifecycle order and structured failure stages; Commerce owns policy decisions. The compatibility facade intentionally omits the new lifecycle trace from durable Commerce results until replay/version dispatch is extracted.
- **2026-07-18:** PX-02B was split into public, buyer-owned, and seller-owned read clusters after inspecting the shared mutable contexts and authorization boundaries. This keeps each parity proof coherent and removes the switch incrementally rather than moving one oversized implementation mechanically.
- **2026-07-18:** PX-02B.1 completed. Public Commerce fact codecs moved with their handlers, while the Core read lifecycle contains no product, catalogue, seller, delivery, or group-deal vocabulary.
- **2026-07-18:** PX-02B.2 completed. Verified-buyer ownership and revalidation moved with the saved-cart, pending-checkout, and order-status handlers; Core still sees only registered steps, policy decisions, facts, blockers, and context patches.
- **2026-07-18:** PX-02B.3 completed. Seller fact and context contracts moved with all eight seller reads; the facade now routes every read cluster through Core and uses Core action deferral for the remaining registered action steps.
- **2026-07-18:** PX-03 completed. Core now selects and dispatches typed domain operations fail-closed; Commerce is the first full registration, while a neutral reference registration proves the contract is not a renamed Commerce interface.
- **2026-07-18:** PX-04 completed. Generic planner/session contracts are parameterized by domain types and versioned envelopes; Commerce state mutation remains Commerce-owned and now executes behind that Core lifecycle.
- **2026-07-18:** PX-05 completed. Execution progress and checkpoint/reference memory are separate explicit responsibilities rather than competing goal authorities; all lifecycle transitions and progress derivation now use Core contracts.
- **2026-07-18:** PX-06 completed. Core now validates versioned actor, subject, session, action, confirmation-event, and idempotency bindings and evaluates registered policy contracts fail-closed; Commerce preserves its historical authorization and dialogue-policy outcomes behind those contracts.
- **2026-07-18:** PX-07 completed. Core owns versioned grounded composition and renderer isolation; Commerce registers every historical purpose and its public composers delegate through Core without copy, surface, or fact-shape drift.
- **2026-07-18:** PX-08 completed. Forward-only migrations add tenant/domain/version bindings to sessions, decisions, goals, tools, confirmations, replay, inbox, and outbox records; a separate immutable platform execution store keeps generic state outside domain business records. Verified legacy rows default only to Neo Commerce.
- **2026-07-18:** PX-09 completed. Core dispatches registered historical replay codecs synchronously with no I/O surface and validates exact frozen tenant/domain/adapter/actor/subject/session bindings; Commerce replay retains its integrity and authorization checks.
- **2026-07-18:** PX-10 completed. Core lifecycle telemetry carries correlated execution stages while domain registrations own metric names and deterministic evaluation cases.
- **2026-07-18:** PX-11 completed. Versioned durable command/event envelopes and live, sandbox, test, disabled, and replay boundaries are generic; Commerce owns the meaning of its six commands and six events.
- **2026-07-18:** PX-12 completed as contract-level substitution tests only. It does not ship another business domain or support a public multi-domain product claim.
- **2026-07-18:** PX-13 completed. Boundary enforcement proves all supported `src/platform/` modules are free of Commerce imports and vocabulary; the historical Commerce plan facade remains only as an application compatibility adapter and dispatches through registrations rather than a tool switch.
- **2026-07-18:** PX-14 completed. The production worker now dispatches Commerce through a registered domain queue and channel-neutral composition root; Core adds stable conversation IDs, explicit subject/payload versions, deterministic migration, generic confirmation, registered reconciliation evidence, planner-provider separation, redaction/retention, interruption/resume, transition journals, and correlated lifecycle traces. No Finance or Healthcare implementation is present.
- **2026-08-03:** The multi-vertical audit retained the modular monolith and reused PX-00 through PX-14. Exact signed WABA/phone routes bind tenant, vertical, event contract, turn contract, queue, and reply number before processing. Commerce remains backward compatible. Homes then completed MV-03 through MV-07 in its own module and tables: free supply, consented demand, matching/connection, optional urgency grants, privacy, metrics, and default-off deployment qualification. No real Homes route, protected evidence, deployment, certification, activation, or product claim exists.
