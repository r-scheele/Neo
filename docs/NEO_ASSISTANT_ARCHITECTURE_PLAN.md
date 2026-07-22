# Neo Assistant Architecture Plan

> **Completed programme / decision record.** AQ0 through AQ6 are complete for their declared supported WhatsApp routes. This file preserves the problem framing, delivery sequence, and exit criteria. It is not the current architecture entry point and has no next slice. Read [The conversation engine](handbook/04-conversation-engine.md) for the current design and the [systemic reliability audit](audits/neo-systemic-product-reliability-audit.md) for open cross-cutting work.

## Purpose

Neo should behave like a capable commerce assistant, not a collection of phrase-specific branches. A capable assistant must understand the user's current goal, remember only the context that still matters, revise assumptions after new evidence, use backend tools for facts and actions, and explain the next useful step naturally.

This plan defines the broad architecture and delivery sequence for reaching that standard. It builds on Neo's existing per-phone durable sessions, typed tool registry, goal records, carts, pending actions, support handoff, and Postgres ordering guarantees. It does not replace those safety boundaries or give the model authority over commerce state.

The motivating failure is representative: after a search for men's shoes under a price ceiling returns no results, “let me see the shoes available then” should retain the product category and relax the failed price ceiling. The important requirement is not support for that sentence. It is a general rule for interpreting follow-ups against the previous goal, constraints, tool outcome, and user correction.

## Product standard

Neo should consistently do all of the following:

- Understand short, natural, Nigerian English and Pidgin turns in context.
- Keep each phone number's working context isolated in its own durable conversation.
- Preserve useful context across turns without blindly retaining every old constraint.
- Resolve references such as “the second one,” “those shoes,” “available ones,” and “same seller.”
- Recognize when the user adds, changes, removes, relaxes, rejects, or corrects a constraint.
- Use the result of the previous tool call when interpreting the next turn.
- Ask one concise question only when the answer materially changes what Neo can safely do.
- Ground stock, price, seller trust, delivery, order, payment, and refund claims in typed backend results.
- Require the existing digest-bound confirmation for consequential actions.
- Recover from no results, interruptions, corrections, tool failures, and model failures without loops.
- Escalate when risk, repeated failure, or an explicit request makes automation inappropriate.

## Current foundation and gap

Neo already has the difficult safety and durability foundations:

- One unique `whatsapp:<canonical phone>` session identity per phone.
- Durable inbound/outbound messages, decisions, goals, tool runs, carts, pending actions, and support cases.
- Ordered conversation processing with Postgres locks and optimistic state versions.
- Structured model output with allowlisted state paths.
- A deterministic tool registry with authorization, dependencies, and idempotency metadata.
- Backend-owned facts and confirmation gates for consequential writes.
- Deterministic tests plus live planner and full-conversation smoke tests.

The main limitation is the shape of working memory. `CommerceSessionState` stores a mostly flat snapshot such as product, size, colour, location, and price bounds. It does not record why a constraint is active, which goal it belongs to, whether it was tentative, which search used it, or whether the last tool result made it unsuccessful. The next turn therefore has too little structured information to distinguish these different meanings:

- “Keep looking under ₦50,000.”
- “Show me the shoes you have, regardless of that failed budget.”
- “Try ₦80,000 instead.”
- “Forget the shoes; show me bags.”

A larger prompt, a longer raw transcript, or a memory package alone will not solve this. Neo needs an explicit dialogue model and deterministic state transition policy around the model.

## Target architecture

```mermaid
flowchart LR
    Message["Current message"] --> Context["Relevant conversation context"]
    State[("Goal and constraint state")] --> Context
    History[("Recent outcomes and references")] --> Context
    Context --> Interpreter["Model turn interpreter"]
    Interpreter --> Delta["Validated semantic turn delta"]
    Delta --> Policy["Deterministic dialogue policy"]
    State --> Policy
    History --> Policy
    Policy --> Plan["Typed tool plan"]
    Plan --> Tools["Backend read and action tools"]
    Tools --> Outcome["Grounded tool outcomes"]
    Outcome --> Composer["Response composer"]
    Policy --> Composer
    Composer --> Reply["Natural WhatsApp reply"]
    Outcome --> State
    Outcome --> History
    Reply --> Trace["Versioned run and evaluation trace"]
```

The model interprets language. The dialogue policy owns state transitions. Tools own commerce truth. The response composer turns the resulting facts and next step into friendly language. No layer should silently perform another layer's responsibility.

## 1. Working memory model

Replace the flat “latest values win” mental model with four distinct memory layers.

### A. Conversation identity

Keep the existing canonical-phone session boundary. All working state, turns, goals, references, and tool outcomes remain scoped to one chat session. Cross-phone memory is prohibited unless a future authenticated account-linking policy explicitly introduces it.

### B. Active goals

Represent what the user is trying to accomplish, not only the last classified intent. A goal should have:

- stable ID and type;
- status: active, suspended, completed, abandoned, or escalated;
- parent/dependency relationships;
- checkpoint and next expected step;
- created/updated event IDs;
- expiry and safe-resume policy;
- blockers and the question that can resolve each blocker.

Examples include discovering men's shoes, checking out a selected cart, tracking an order, registering a shop, or resolving a support case. A new topic can suspend a goal without erasing it, and a later turn can explicitly resume it.

### C. Constraints and preferences

Store each constraint as a scoped record rather than only a scalar field:

- kind: product, category, brand, size, colour, quantity, price minimum/maximum, location, timing, seller, or delivery preference;
- normalized value and original wording;
- goal ID and source message event;
- provenance: explicit user statement, deterministic parser, selected catalogue item, backend fact, or model interpretation;
- confidence for interpreted values;
- lifecycle: proposed, active, relaxed, superseded, rejected, or expired;
- persistence policy: this turn, current search, current goal, checkout, or profile-level with consent;
- last tool attempt and outcome that used it.

This gives the dialogue policy enough evidence to retain “men's shoes” while relaxing a price ceiling that just produced zero results.

### D. Episodic outcomes and references

Store a compact, structured record of what happened:

- the canonical tool query;
- active constraints at execution time;
- result count and important result IDs;
- blocker or failure class;
- selected/rejected options;
- entities introduced in the reply;
- the next step Neo offered.

References such as “the second one” or “show me those” should resolve against this bounded outcome history, not an unbounded raw transcript. The recent redacted messages remain available for language interpretation, but durable structured facts are authoritative.

## 2. Semantic turn contract

The planner should return a delta describing what the user did to the conversation, rather than attempting to rewrite the full state. The contract should include:

- one or more dialogue acts: greet, ask, search, refine, relax, replace, reject, correct, compare, select, confirm, cancel, switch goal, resume goal, or request support;
- referenced goal, result set, product, cart, order, or previous response;
- constraint operations with explicit `add`, `replace`, `remove`, `relax`, or `keep` semantics;
- requested information and proposed tools;
- ambiguity candidates and whether clarification is materially necessary;
- tone/language hints that cannot alter commerce facts;
- confidence and a concise rationale for review.

The deterministic validator must reject unknown operations, paths, references, or impossible transitions. Deterministic parsers remain authoritative for exact values such as Nigerian price shorthand, order references, signed interactive IDs, and action confirmations.

## 3. Outcome-aware dialogue policy

Introduce a dedicated module between interpretation and tool planning. It applies reusable rules over the semantic delta, active goal, constraints, and previous outcome.

Core policies:

1. Explicit user changes always supersede inferred context.
2. A new value for the same constraint replaces the old value unless the user clearly asks for an additional range or option.
3. A correction updates the referent or constraint and records the rejected interpretation.
4. An alternative/availability request after zero results may relax only constraints implicated in the failed attempt; it must preserve the goal's stable identity constraints unless the user changes them.
5. A broad “what else?” after successful results means alternatives within the current goal; after a failed result it means recovery from that failure; with no active goal it means broad discovery.
6. A goal switch suspends the prior goal and starts a new one; it does not merge unrelated constraints.
7. A return to a suspended goal restores only constraints whose persistence policy still applies.
8. Tool results can invalidate assumptions, but cannot invent user preferences.
9. When several interpretations would lead to materially different tools or consequential outcomes, ask one targeted question.
10. Read-only recovery can proceed at moderate confidence when backend search can safely disambiguate; consequential actions remain fail-closed.

These policies should be table-driven and tested against semantic operations and outcomes. Phrase detection may remain only for exact protocol inputs and deterministic commerce grammar, not as the primary dialogue engine.

## 4. Tool planning and grounded response composition

Keep the existing typed registry and extend it until every conversational capability uses the same execution contract.

The planner/compiler should:

- derive required reads from the active goal and validated constraints;
- execute reads in dependency order;
- make authorization, idempotency, and confirmation requirements explicit;
- record structured facts, blockers, latency, and provenance for every tool;
- allow at most one confirmed consequential action per turn;
- update the goal and outcome history only after the tool result is known.

Response composition should use a small structured response plan:

- acknowledgment of the user's latest change;
- grounded result or blocker;
- concise explanation when Neo relaxed, changed, or could not satisfy a constraint;
- one useful next step;
- appropriate WhatsApp surface: text, bounded buttons/list, product list, Flow, or protected web link.

For the motivating example, the policy could produce: retain product category `men's shoes`, relax maximum price because the prior bounded search returned zero results, search again, then say that it widened the price range before presenting actual matches. That behavior arises from state and outcome semantics, not the literal sentence.

## 5. Model context strategy

Do not send the entire database or indefinitely growing transcript to the model. Build a bounded context envelope containing:

- the current redacted user message;
- a small recent-message window;
- active and suspended goal summaries;
- active constraints with provenance and lifecycle;
- the last relevant tool outcomes and visible option references;
- pending action/support boundaries;
- user role and safe channel state;
- the available tool and dialogue-act schema versions.

Longer conversations should use deterministic compaction into versioned summaries. Retrieval should select prior events by active goal, referenced entity, or unresolved blocker. A framework or session package can help transport messages, but Neo's database remains the source of truth and the context-builder remains an application responsibility.

## 6. Evaluation and learning loop

Assistant quality must be measured through full transcripts, not planner intent accuracy alone.

### Deterministic transcript fixtures

Create versioned scenarios containing:

- initial database/catalogue state;
- a sequence of user turns and structured provider payloads;
- expected goal and constraint deltas after every turn;
- expected tool plan, inputs, outputs, and blockers;
- expected user-visible response properties;
- expected side effects—or proof that no side effect occurred.

Every production failure becomes a minimal transcript fixture. Add paraphrases and Nigerian English/Pidgin variants around the same semantic transition so the suite tests behavior, not one sentence.

### Metamorphic tests

Generate families of equivalent cases:

- different greetings or politeness around the same request;
- synonymous relax/change/correction wording;
- reordered constraints;
- irrelevant filler;
- explicit versus implicit references;
- success versus zero-result tool outcomes;
- same wording in a different goal state.

Equivalent meanings should produce equivalent state/tool behavior. Different prior outcomes should produce intentionally different behavior.

### Release metrics

Track at least:

- task completion and safe handoff rate;
- turns to useful result;
- repeated-question and loop rate;
- stale-constraint carryover rate;
- correction recovery rate;
- unnecessary clarification rate;
- grounded-claim and correct-tool rate;
- unintended write/action rate;
- no-result recovery rate;
- per-model latency and cost.

The deterministic suite is the release gate. Live-model planner and full-conversation canaries remain separate cost-controlled checks. Sample production conversations for asynchronous grading, always grading financial, escalated, corrected, and repeated-failure turns.

## 7. Versioning, replay, and observability

Complete the existing Phase 4 replay/quality work for this programme:

- version the model, prompt, semantic schema, dialogue policy, tool schemas, response templates, state schema, and application release;
- persist the redacted context envelope, semantic delta, accepted/rejected state operations, tool trace, response plan, latency, tokens, and cost;
- provide read-only offline replay that never sends messages or executes writes;
- compare candidate and production versions on the same transcripts;
- cluster failures by first failing layer: context, interpretation, policy, tool plan, tool, composition, delivery, or user abandonment;
- make repeated failures and low-confidence consequential turns eligible for automatic support escalation.

This turns screenshots and support reports into reproducible engineering evidence instead of isolated patches.

## Delivery sequence

### AQ0 — Define the dialogue contract and benchmark

**Status (16 July 2026): Complete.** `src/assistant-quality-benchmark.ts` defines versioned dialogue acts, goal operations, constraint operations/lifecycle, references, and clarification policy. Six multi-turn fixtures (12 turns) cover the motivating no-result/price-relaxation case in English, polite English, and Pidgin plus explicit budget replacement, literal product correction, and a goal switch. Every turn declares the expected dialogue/state delta, tool plan, response properties, and zero-write ceiling. `npm run ai:benchmark:baseline` runs recorded `gpt-5.6-luna` planner outputs through the current isolated WhatsApp/database/catalogue path and writes the detailed mode-0600 report without model or provider calls. The initial baseline is 9/12 passing turns, 50% task completion, 40% no-result recovery, 100% stale-constraint carryover on relaxation turns, 25% unnecessary clarification, 75% correct-tool/grounded-claim coverage, and zero unintended writes. The focused tests, typecheck, documentation checks, and full isolated gate pass (399 passed, 10 Postgres-only skipped, 409 total); local Postgres parity was not rerun because `127.0.0.1:5432` was unavailable. Those measured relaxation failures are the AQ2 acceptance target; AQ0 does not change production replies.

- Agree the dialogue acts, constraint lifecycle, goal behavior, and clarification policy.
- Convert the current high-value regressions into multi-turn transcript fixtures.
- Establish baseline metrics for the current production model and runtime.
- Add the motivating no-result/relaxation conversation and wording variants without changing production behavior yet.

**Exit gate:** the team can describe the expected state delta, tool plan, and response properties for every benchmark turn.

### AQ1 — Add outcome-aware state beside the current snapshot

**Status (16 July 2026): Complete.** Migration `050_conversation_shadow_state.sql` adds a versioned buyer-commerce goal, lifecycle-aware constraints, decision-linked outcomes, and bounded references with exact source-message and tool-run provenance. `src/conversation-shadow.ts` dual-writes only after the authoritative decision and tool trace are durable; no router, handler, reply composer, or action reads these tables. Active constraints are copied from the accepted commerce snapshot, while deterministic price parsing and exact-message matches identify provenance without treating model proposals as facts. Search results/no-results, tool blockers, and clarification outcomes record canonical queries, constraint snapshots, stable result IDs, next steps, and schema version. Integrity checks validate goal cardinality and cross-record session/event provenance. The operations-only `/admin/conversation-traces` page requires an exact session ID and displays masked account identifiers plus a redacted bounded transcript. `npm run ai:backfill:shadow` is dry-run by default and can copy only exact historical search outcomes with `--apply`; it deliberately leaves the shadow goal null and does not invent historical intent, constraint provenance, or references. Focused dual-write, lifecycle, deterministic-price-provenance, backfill, integrity, authorization, and redaction tests pass. Production replies and actions are unchanged.

- Add versioned goal constraints, result sets/outcomes, references, and source-event provenance.
- Dual-write from current flows while keeping existing behavior authoritative.
- Build integrity checks and an admin/debug view for one redacted conversation trace.
- Backfill only what can be derived safely; do not invent historical user intent.

**Exit gate:** production-shadow traces explain which goal and constraints were active and why, without changing replies or actions.

### AQ2 — Introduce the semantic turn delta and dialogue policy

**Status (20 July 2026): Complete and expanded by AQ6.** The OpenAI strict schema emits `neo-semantic-turn-delta-v2` for buyer discovery and read-only order tracking. `src/conversation-policy.ts` applies `neo-dialogue-policy-v2`; `ASSISTANT_DIALOGUE_POLICY_ENABLED` now defaults on and remains an independent rollback control. An accepted unrelated product/category switch clears stale product, price, colour, size, location, and delivery constraints, while same-product refinements retain applicable filters and newest-turn values replace old values. Discovery still validates references, exact constraint snapshots, deterministic Nigerian price parsing, and consequential-action boundaries. Tracking adds the constraint-free `buyer_order_tracking` goal and requires the verified `get_order_status` read. Migration `051_semantic_dialogue_policy.sql` records the semantic delta, policy version, applied flag, and rejection codes on every decision. The deterministic 12-turn discovery suite remains the zero-unintended-write gate.

- Update the model schema to produce dialogue acts, references, and constraint operations.
- Add deterministic validation and policy application.
- Initially enable it for read-only buyer discovery behind a feature flag.
- Implement general refinement, replacement, relaxation, correction, alternative, and goal-switch behavior.

**Exit gate:** the transcript suite passes across paraphrases and different prior outcomes; no phrase-specific fix is required for the motivating failure.

### AQ3 — Grounded response composer and recovery

**Status (20 July 2026): Complete and expanded by AQ6.** Migration `052_grounded_response_composer.sql` and `src/conversation-response.ts` provide the independently gated, default-off `neo-grounded-response-v4` contract. Buyer discovery, group deals, checkout, and authenticated order tracking identify their purpose, grounded facts, recovery, next step, copy, and actual WhatsApp surface. Legacy and grounded product no-stock rendering now share one exact-query recovery contract with one `Browse categories` button; bounded natural category-browse variants bypass planning and catalogue search. Pure greetings also bypass planner copy: a backwards-compatible session presentation counter rotates reviewed Africa/Lagos-aware wording deterministically, while active checkout, product draft, seller order, and support-pause workflows retain their state and action-specific controls. Tracking success requires a typed verified-buyer fact whose actor and subject buyer IDs match; reference and authorization failures disclose no order facts. Composition never claims, authorizes, or executes an action, so existing confirmation, actor, state, inventory, quote, idempotency, and registered-executor gates remain authoritative.

- Separate response purpose from tool execution and legacy handler copy.
- Compose concise replies from the accepted state delta and grounded tool outcomes.
- Add general recovery for zero results, unavailable selection, tool timeout, model failure, and stale references.
- Preserve native WhatsApp widgets only when they match the actual next step.

**Exit gate:** every buyer-discovery reply can identify its grounded facts, recovery policy, and next step; unsupported claims and irrelevant widgets are absent.

### AQ4 — References, interruptions, and resumable goals

- Resolve ordinals, demonstratives, selected products, carts, and order references against bounded outcome history.
- Implement goal suspension, resumption, dependency, expiry, and abandonment policies.
- Extend the approach to buyer checkout, tracking, seller workflows, and support handoff without weakening confirmation or authorization.

**Exit gate:** interruption/resume and cross-topic transcript suites pass without state leakage or accidental actions.

**Status (16 July 2026): Complete in five bounded slices.** `src/conversation-reference.ts` parses only deterministic ordinal/demonstrative product grammar, explicit saved-cart/order grammar, exact buyer shopping-goal terminal grammar, and named seller registration/product/payout/order/customer workflow grammar. All references are session bounded and expire after 24 hours. Product references revalidate published variants; carts revalidate buyer ownership, items, mappings, and state before restoring only address capture or an existing digest-bound confirmation; orders still use the phone-owned status read and secure challenge. Tracking and support remain parent-linked child goals, and an open support case suppresses referent and terminal routing until admin resume. Migration `053_seller_workflow_checkpoints.sql` adds structured checkpoint data to seller shadow goals. Product drafts survive the 30-minute session-metadata TTL, but resume revalidates the current merchant/store and only re-renders the exact draft; publication still requires the real `publish` button payload. Pending seller verification resume rechecks owner, merchant, store, and verification status before returning the protected provider link. Seller payout resume rechecks merchant ownership, current eligibility, and ledger state before returning a protected link or summary; it cannot create consent/attempt/recipient rows or queue a transfer. Seller order/customer resume remains UI-only after merchant-owned target revalidation. Narrow terminal commands close only matching workflow memory; buyer completion/abandonment also closes normalized buyer-commerce goals and clears transient discovery state without changing durable domain records. Checkout confirmation remains authoritative. Transcripts cover metadata expiry, support pause, cross-session ownership isolation, domain-language ambiguity, terminal closure, and zero implicit product, verification, order, customer-message, or financial writes. The full WhatsApp suite passed 104/104 at the AQ4 boundary; the then-current isolated gate passed 444 tests as 434 passed and 10 Postgres-only skips; and the AQ benchmark remained 12/12 with zero unintended writes. AQ5 and AQ6 subsequently completed.

### AQ5 — Replay, grading, and production feedback

- Persist complete versioned run traces and ship read-only replay/diff tooling.
- Automate risk-based grading, failure clustering, and regression-case intake.
- Add dashboards and alerts for loops, stale constraints, no-result recovery, corrections, and handoff SLA.
- Use reviewed production failures to expand the deterministic suite before prompt/model/policy changes.

**Exit gate:** a production conversation can be reproduced offline and compared against a candidate release before deployment.

**Status (16 July 2026): Complete in eight bounded slices.** Migration `054_conversation_replay_envelopes.sql` and `src/conversation-replay.ts` capture one update-immutable, privacy-deletable, redacted, integrity-hashed envelope per normal WhatsApp decision. Exact planner context/output, accepted state, compiled tools/results, grounded composition, actual delivery, application/runtime/model/prompt/schema/policy/tool/composer versions, latency, and available token usage remain inspectable. Export is SELECT-only; validation and first-layer diff are offline. Candidate-plan bundles bind exactly one proposal to each decision/message plus immutable release/provider/model/prompt/schema labels, while explicit OpenAI capture preflights scope and an exact provider-call ceiling, sends only redacted context, disables retries, touches no database, and emits only a complete mode-0600 artifact.

`neo-conversation-candidate-adapter-v10` re-executes grounded public catalogue search, deterministic numeric/ordinal selection, selection-required and selected-product context follow-ups, public group-deal result/no-result turns, authenticated buyer order tracking and pre-action recovery, and authenticated seller order/payout/customer/workspace/product reads with zero database reads, writes, or provider calls. Public context facts remain immediate and state-consistent. Buyer tracking reuses only the exact same-turn frozen `get_order_status` execution. Buyer pre-action replay validates session-bound actor/subject authorization and exact frozen saved-cart or pending-checkout facts before reproducing address or confirmation recovery; it never requests a quote or executes checkout. Seller replay validates one frozen `verified_seller` read plus the actor-to-merchant-owner binding. Customer facts are limited to the merchant's order-derived customer list/detail; workspace facts are limited to current owned merchant/store state and protected next-step availability; product facts are limited to current owned catalogue state or one exact fresh draft checkpoint. It never mints or reuses an auth challenge, creates a buyer session, creates a merchant/store/product/variant, changes verification/publication/inventory state, processes media, or queues/sends a follow-up. Stale/mismatched facts, authorization drift, media/native/Flow inputs, action tools, consequential candidate authority, and unsupported authenticated workflows fail closed.

Migration `055_conversation_quality_grading.sql` adds durable grading jobs, rubric/layer evidence, approved regression intake, replay-backed deterministic fixtures, and deduplicated quality alerts. Risk selection always includes corrections, repeated failures, low-confidence consequential turns, financial workflows, and support escalation, while ordinary turns use deterministic sampling. Each job is atomically claimed and bounded by per-run provider calls, estimated cost, and attempts across runs. Human-approved suggestions alone enter intake; each is materialized as `neo-conversation-regression-fixture-v1` with its validated redacted replay through the reviewed decision and the expected regression case. `export-regression-fixtures` emits the stable versioned bundle used before prompt/model/policy changes. Failure clusters report the first failing layer. `src/conversation-quality-operations.ts`, `npm run ai:quality:ops`, and the protected read-only `/admin/conversation-quality` dashboard expose loops, stale constraints, no-result recovery failures, corrections, tool/provider errors, overdue handoffs, escalation eligibility, grading state, reviewed intake, failure clusters, and durable alert state. AQ5's exit gate is therefore met: supported public-read production conversations can be reproduced and compared offline, and production failures have a bounded reviewed path into deterministic regression work. The benchmark passes 12/12 with zero unintended writes; the isolated gate passes 455 tests as 445 passed and 10 PostgreSQL-only skips; all 455 tests pass against Docker PostgreSQL 17; typecheck and documentation validation pass.

### AQ6 — Expand capability coverage

- Move every remaining buyer and seller workflow onto the same goal, semantic-delta, policy, tool, and response contracts.
- Add profile-level preferences only with explicit purpose, consent, retention, and correction controls.
- Evaluate additional models or orchestration frameworks only against the benchmark and operational constraints.

**Exit gate:** no major conversational workflow depends on an unversioned legacy route or ad hoc state mutation.

**Status (17 July 2026): Complete.** All nineteen bounded slices and the final route-by-route coverage audit are complete. `neo-conversation-tools-v20` covers every supported WhatsApp buyer and seller read/action boundary with explicit authorization and idempotency; `neo-conversation-candidate-adapter-v21` replays exact frozen facts without database or provider effects. Governance actions use HMAC-attested result bindings, seller actions use durable independently loaded receipts, and buyer actions use one HMAC-attested action set bound to the decision, message, session, and actor. The final audit also repaired durable goal completion for seller catalogue reads, customer follow-ups, and protected handoffs. The 12-turn benchmark remains the zero-unintended-write contract. All 526 tests pass with zero skips against Docker PostgreSQL 17; typecheck, documentation validation, benchmark, and diff checks pass. AQ6 has no next slice.

#### AQ6 continuation protocol

This checklist is the authoritative AQ6 execution order. A bare `continue` means: read this section and `AGENTS.md`, confirm the first unchecked slice is still incomplete in the live source and tests, implement only that smallest coherent slice, run its complete verification gate, update the status here and in the handoff bundle, record the exact next unchecked slice, and stop. Do not ask which slice to choose, skip ahead to a more interesting workflow, combine adjacent slices, redeploy, or contact a live provider unless the user explicitly expands the request. Repeated bare `continue` requests advance one checked slice at a time. `Continue until AQ6 is complete` applies the same implement-verify-document loop repeatedly without collapsing the slice boundaries.

If live source inspection reveals that a named slice is already complete, prove it with the same contract and tests before checking it off. If it reveals an omitted major buyer or seller workflow, insert a bounded slice before the final coverage audit and explain the addition in the status note. When all implementation slices are checked, the next `continue` runs the final coverage audit. AQ6 may be marked complete only when that audit passes and the exit gate has no exception hidden behind a legacy route.

Every implementation slice must provide the workflow's versioned intent and goal, validated semantic delta and policy, registered typed tools with explicit authorization, grounded response purposes and safe recovery, redacted replay evidence, and focused success/empty/denied/stale/tampered tests. Read-only replay must perform zero database writes, provider calls, challenge creation, or action execution. Consequential workflows must retain explicit confirmation where required, actor and subject authorization, stable idempotency, durable completion evidence, and offline replay that validates frozen authority and results without re-executing the side effect. The slice gate is focused tests, `npm run typecheck`, the complete isolated suite, the complete Docker PostgreSQL 17 suite, `npm run ai:benchmark:baseline`, `npm run docs:check`, and `git diff --check`; provider smoke or deployment remains explicit work. Keep the healthy `neo-postgres-test` container available unless cleanup is requested.

- [x] **AQ6.1 — Public group-deal discovery.** Search-only intent, goal, typed public read, grounded results/no-results, and offline replay.
- [x] **AQ6.2 — Authenticated buyer order tracking.** Verified-buyer status read, grounded result/reference/access states, and authorization-aware offline replay without challenge creation.
- [x] **AQ6.3 — Authenticated seller order reads.** Merchant-scoped work-list, selection, detail, empty, stale-resume, and denied-access states. Exclude acknowledgement, preparation, dispatch, completion, refund, logistics, and every other order mutation.
- [x] **AQ6.4 — Authenticated seller payout reads.** Merchant-scoped ledger totals, eligibility/readiness, empty, stale-resume, and denied-access states. Exclude verification initiation, payout-account mutation, transfer queueing, reconciliation, and any claim that funds moved.
- [x] **AQ6.5 — Authenticated seller customer reads.** Merchant-scoped customer list, selection, detail, empty, stale-resume, and denied-access states. Exclude creation of buyer sessions and outbound follow-up messages.
- [x] **AQ6.6 — Authenticated seller workspace-status reads.** Revalidate merchant/store ownership plus current verification status and protected next-step availability. Exclude merchant/store creation, verification initiation, identity submission, or status mutation.
- [x] **AQ6.7 — Authenticated seller product-draft and catalogue reads.** Revalidate the current store, exact draft/checkpoint, and current listing state for resume, empty, stale, and denied outcomes. Exclude product/variant creation, update, publication, inventory mutation, and media processing.
- [x] **AQ6.8 — Remaining buyer pre-action reads and recovery.** Product detail, inventory, seller trust, delivery-boundary, saved cart, address/quote, and pending-checkout recovery use exact current facts and bounded references. Exclude cart mutation, inventory reservation, order creation, payment initiation, and provider calls.
- [x] **AQ6.9 — Group-deal participation action.** Move join/participation and any threshold conversion proposal onto confirmed, authorized, idempotent tools with exact group-deal and resulting-order evidence; replay must never create a participant or order.
- [x] **AQ6.10 — Buyer cart and confirmed checkout actions.** Cover cart mutation, address/quote acceptance, digest-bound order confirmation, inventory reservation, order creation, and payment initiation without weakening the existing confirmation or provider-success boundaries.
- [x] **AQ6.11 — Buyer post-purchase remedy and review actions.** Cover cancel, refund request, and eligible review creation as separately authorized/idempotent operations with current-order revalidation and truthful denied/ineligible recovery; replay never changes an order, payment, payout, inventory, dispute, or review.
- [x] **AQ6.12 — Privacy-deletion intake action.** Preserve verified subject binding, open-request deduplication, confirmation reference, retention disclosure, and offline replay without creating or advancing a deletion request.
- [x] **AQ6.13 — Human-support escalation action.** Preserve durable case deduplication, automation pause, SLA/ownership evidence, and protected resume authority; replay never opens, appends to, or resumes a case.
- [x] **AQ6.14 — Seller registration action.** Cover merchant/store creation and seller setup checkpoints with typed authority, idempotency, grounded recovery, and replay that never creates or verifies a workspace.
- [x] **AQ6.15 — Seller product creation and publication actions.** Cover draft extraction, confirmed product/variant creation, publication, and inventory effects while keeping media and policy validation authoritative; replay never publishes or changes stock.
- [x] **AQ6.16 — Seller order fulfilment actions.** Cover the existing merchant-owned acknowledgement/preparation/dispatch/completion path one legal transition at a time, including logistics and inventory boundaries; replay never changes an order or contacts a courier.
- [x] **AQ6.17 — Seller customer follow-up action.** Cover merchant/customer ownership, approved template selection, send idempotency, and grounded delivery state; replay never creates a buyer session or queues/sends a message.
- [x] **AQ6.18 — Protected identity and payout action boundaries.** Ground the handoff into verification/account/transfer flows, keep secrets out of chat, and validate current eligibility, explicit confirmation, provider-success, reconciliation, ledger, and authorization evidence. Replay never submits identity data, changes an account, queues a transfer, contacts a provider, or claims money moved.
- [x] **AQ6.19 — Final conversational coverage audit.** Inventory every WhatsApp buyer/seller route and named resumable workflow against the programme completion criteria; add and complete any missing bounded slice, remove unsupported legacy fallbacks, run all gates, update the docs bundle, and only then mark AQ6 complete with no next slice.

The AQ6.19 inventory covers buyer catalogue/group-deal discovery, selection, cart/address/quote/checkout, tracking, cancellation, refund request, review, privacy intake, and support escalation; seller registration, workspace status, product draft/catalogue/publication, order list/detail/fulfilment, payout summary/protected handoff, and customer list/detail/follow-up; plus every named cart, order, support, registration, product, payout, order, and customer resume path. Every route now resolves through a versioned intent/goal, validated semantic policy, registered tool contract, grounded response purpose, durable goal/tool evidence, and zero-effect authorization-aware replay. No unsupported action fallback remains in the WhatsApp router.

## Recommended priority

AQ0 through AQ6 are complete. Future conversational capability must extend the same semantic, goal, tool, response, evidence, and replay contracts rather than introduce a parallel route.

The existing screenshot issue should become the first AQ0 benchmark and the first AQ2 acceptance case. A narrow production mitigation may still be justified if users are blocked, but it should be implemented through the new dialogue operation and outcome-aware policy—not a regular expression for one sentence.

## Non-goals

- Letting the model write directly to the database or provider APIs.
- Treating a longer prompt or raw transcript as durable memory.
- Persisting preferences across goals or phones without clear scope and consent.
- Replacing deterministic Nigerian price parsing, signed payload handling, or confirmation gates with model judgment.
- Building a fully autonomous refund, payout, dispute, or risk decision-maker.
- Rewriting all commerce services before the dialogue contracts prove value.

## Programme completion criteria

Neo can claim the assistant-quality programme is complete for a workflow only when:

1. The workflow uses the versioned semantic turn contract and dialogue policy.
2. Goal, constraints, references, and tool outcomes are durable and phone-scoped.
3. All facts and actions are grounded in registered backend tools.
4. Consequential actions retain authorization, idempotency, and explicit confirmation.
5. Transcript, paraphrase, interruption, correction, failure, and replay tests pass.
6. The production trace can explain why context was kept, changed, relaxed, or discarded.
7. The user receives a concise, natural reply with one appropriate next step.
