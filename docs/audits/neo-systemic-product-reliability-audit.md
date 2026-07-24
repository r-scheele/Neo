# Neo Systemic Product Reliability and Assistant Quality Audit

## 1. Audit identity and worktree state

- **Date:** 21 July 2026
- **Commit:** `b879a86346a35d703120a9996fad1705b41c7418`
- **Branch:** `main`
- **Worktree:** `/Users/Abdul/Desktop/code/neo-app`
- **Baseline state:** clean tracked diff; pre-existing untracked `tmp/` evidence files preserved and excluded from proof
**Audit mode:** read-only investigation plus this document; no runtime, test, configuration, migration, provider, deployment, message, inventory, or money mutation

## 2. Executive verdict

Neo has a strong deterministic commerce core and an unusually broad local PostgreSQL test suite. The current commit passes typecheck, documentation validation, the 12/12 recorded assistant benchmark with zero unintended writes, and all 652 PostgreSQL tests with zero skips. The platform composition root, typed Commerce tools, action-bound confirmations, database transactions, inbox/outbox queues, replay evidence, financial ledger, and provider gates are real and wired.

Neo nevertheless does **not yet satisfy the stronger standard that the whole product genuinely works and keeps working without issue-by-issue repair**. The limiting problem is not a shortage of features or tests. It is the absence of one enforceable, outcome-oriented truth model connecting:

1. user-journey capability and terminal-state invariants;
2. scenario-specific release evidence;
3. production lifecycle telemetry and recovery ownership;
4. deployed feature/provider state; and
5. engineering and public claims.

The original audit found a false privacy terminal state. That **P0 containment is now closed by SPR-00**: migration `069`, `neo-privacy-fulfilment-v1`, and the default-on `PRIVACY_FULFILMENT_V2_ENFORCED` guard keep incomplete attempts in `fulfilment_blocked`, persist append-only redacted category evidence, and make the admin surface truthful. Full cross-domain deletion/anonymisation, legal-hold policy, and provider fulfilment remain open under SPR-01, so privacy fulfilment is still not a promotable capability.

Two **P1** systemic gaps make recurring defects likely to escape despite the green suite. First, the persona runner calls 62 capability IDs “covered” by assigning ranges of IDs to 37 broad test files; it does not bind each ID to executable turns, state/effect assertions, failure cases, and an outcome result. Second, the Platform Core defines and persists correlated lifecycle events, but production code never calls the lifecycle recorder; `/health/providers` combines certification with process-local observations, so operations cannot reliably see or measure journey failure and convergence across restarts.

The safe readiness verdict is therefore:

| Boundary | Verdict |
|---|---|
| Local deterministic core | Strong; E3-E4 for the principal commerce paths |
| Closed beta | Conditionally ready only for the explicitly allowlisted, individually activated paths |
| Public beta | Not ready; exact-target certification, device coverage, operations telemetry, privacy fulfilment, and evidence-state consistency remain blockers |
| General real-money operation | Not ready; refund/payout switches remain off and continuous financial scanners plus exact-target drills are incomplete |
| Public claims | Must stay capability-specific and conservative; “implemented” must not imply enabled, certified, monitored, public, or terminally converged |

The recommended programme is incremental, not a rewrite. Reuse the current Platform Core, Commerce authorities, replay envelopes, pending actions, durable queues, finance journals, provider-certification records, and documentation validator. Add the missing cross-cutting contracts and operating loops around them.

## 3. What “genuinely works” means for Neo

A Neo capability genuinely works only when all of the following are true for the intended audience and deployment profile:

1. The user can enter through the advertised WhatsApp, Flow, or web surface and finish the intended job.
2. One documented domain authority owns truth for price, stock, identity, order, payment, shipment, payout, privacy, and support state.
3. The assistant may interpret and compose, but cannot invent facts or authorize consequential effects.
4. Confirmation is bound to the exact actor, subject, session, payload, version, expiry, and current backend facts.
5. Duplicate, late, stale, ambiguous, interrupted, and provider-failure paths converge without double effects or false success.
6. The user receives truthful progress, failure, and recovery copy on the surface that can complete the next step.
7. Operations can correlate the journey, detect a breached threshold, assign an owner, and prove recovery.
8. A deterministic, scenario-specific release artifact proves the expected state, effects, surfaces, provider budget, and failure cases.
9. Exact-target provider and physical-device evidence is present where local mocks cannot prove the outcome.
10. Runtime flags, certification, documentation, health surfaces, and public copy agree on availability.
11. Privacy and retention transitions have executable postconditions, not administrative labels alone.
12. Production outcome metrics show users are completing the job at an acceptable rate after release.

Passing a unit test, having an adapter, publishing a Flow, or enabling a flag satisfies only part of this definition.

## 4. Audit scope, exclusions, and evidence hierarchy

### Scope

The audit covers buyer discovery through after-sale, seller onboarding through daily operations and payout visibility, creator attribution/payout foundations, administrative operations, the general assistant architecture, WhatsApp/Flow/web surfaces, commerce and financial correctness, privacy, provider convergence, observability, evaluation, release gates, maintainability, and claims integrity.

### Exclusions

- No live Meta, OpenAI, Paystack, Dojah, Sendbox, MinIO, email, courier, or other provider call was made.
- No Flow was created, updated, published, enabled, or sent.
- No deployment, production configuration, credential, certification, refund, payout, order, inventory, notification, or message was changed.
- The production database and provider dashboards were not inspected.
- Pre-existing untracked `tmp/` canary JSON files were not treated as reviewed certification evidence.
- Visual rendering on actual WhatsApp devices was not tested.

### Evidence hierarchy

Evidence is ranked as follows:

| Level | Meaning in this audit |
|---|---|
| E0 | Documentation, roadmap, or comment only |
| E1 | Code or schema exists |
| E2 | Code is wired into the intended runtime route |
| E3 | Deterministic focused tests prove the contract |
| E4 | A local end-to-end path proves the integrated outcome |
| E5 | Reviewed exact-target live evidence proves the provider or user outcome |

Current source and test behavior outrank status prose. Deployment claims are accepted only as documentation evidence unless the exact live record is available and reviewed. Existing dependency-graph output was used only as a navigation hint because it contains stale line relationships; every material conclusion below was rechecked in source.

## 5. Verification performed and limitations

| Check | Outcome | What it proves | What it does not prove |
|---|---|---|---|
| `git status --short` | Only pre-existing `?? tmp/` | No tracked baseline changes before audit | Cleanliness or validity of untracked evidence |
| `git diff --check` | Pass | No baseline whitespace conflict | Runtime correctness |
| `npm run typecheck` | Pass | Current TypeScript contracts compile | Behavioral or deployment correctness |
| `npm run docs:check` | Pass: 25 pages, 38 topics, 17 diagrams, 758 links, 13 operations/12 paths | Structural documentation and OpenAPI consistency | Semantic freshness of status prose |
| `npm run ai:benchmark:baseline` | Pass: 12/12, zero unintended writes | Recorded planner fixtures exercise bounded assistant behavior | Live model drift, broad persona coverage, providers, devices |
| `npm run persona:e2e:list` | Pass: 62 IDs, 8 groups, 37 files | Manifest completeness and file existence | Per-ID executable scenario or asserted outcome |
| `npm test` | Pass: 652/652 PostgreSQL tests, zero skips | Broad deterministic code and integrated-path health | E5 provider/device proof or production SLO attainment |

The current test result is strong evidence that the implementation is not broadly broken. The findings concern unsafe or unproven terminal semantics, evidence granularity, production visibility, operational certification, and duplicated product truth—areas that a green corpus can coexist with.

## 6. Current system architecture diagram

```mermaid
flowchart LR
    Buyer["Buyer"] --> WA["WhatsApp and native catalogue"]
    Seller["Seller"] --> WA
    Buyer --> Flow["Signed WhatsApp Flows"]
    Seller --> Flow
    Buyer --> Web["Buyer web"]
    Seller --> Web["Seller web"]
    Creator["Creator"] --> Web
    Ops["Admin and operations"] --> Web

    WA --> Ingest["Verified callback ingest"]
    Flow --> FlowEndpoint["Encrypted Flow endpoint"]
    Ingest --> Inbox[("Durable inbox")]
    Inbox --> Worker["Provider runtime and composition root"]
    FlowEndpoint --> Commerce["Commerce adapters"]
    Worker --> Core["Platform Core contracts"]
    Core --> Commerce
    Commerce --> Planner["Structured planner and deterministic policy"]
    Commerce --> Tools["Typed reads and actions"]
    Tools --> Pending["Bound pending actions"]
    Tools --> Domain["Orders, catalogue, payments, shipments, support, privacy, finance"]
    Pending --> Domain
    Domain --> PG[("PostgreSQL 17")]
    Domain --> Outbox[("Durable outbox")]
    Outbox --> Providers["Meta, PSP, courier, identity, storage"]
    Providers --> Ingest
    Domain --> Replay[("Replay, quality, audit evidence")]
    Domain --> Docs["Documentation and status surfaces"]
```

The platform/Commerce boundary is real: `src/provider-runtime.ts:461-506` dispatches registered turns and queue work through the composition root and domain queue, while Commerce retains business vocabulary and rules. The model is not the transaction authority.

## 7. Failure and recovery architecture diagram

```mermaid
flowchart TD
    Event["Inbound event or user action"] --> Verify{"Signature, actor, subject, version valid?"}
    Verify -- No --> Reject["Fail closed with safe copy"]
    Verify -- Yes --> Receipt["Persist durable receipt"]
    Receipt --> Lock["Lease, order, and advisory lock"]
    Lock --> Plan["Interpret then compile typed tools"]
    Plan --> Consequential{"Consequential effect?"}
    Consequential -- Yes --> Confirm["Bind summary and one-time confirmation"]
    Consequential -- No --> Execute["Authorized read or zero-effect composition"]
    Confirm --> Revalidate{"Actor, state, price, stock, quote, expiry unchanged?"}
    Revalidate -- No --> Refresh["Invalidate and regenerate current summary"]
    Revalidate -- Yes --> Tx["Transactional domain effect and outbox"]
    Tx --> Provider["Provider delivery"]
    Provider --> Outcome{"Definitive or ambiguous?"}
    Outcome -- Definitive --> Persist["Persist terminal evidence"]
    Outcome -- Ambiguous --> Reconcile["Poll, callback, or owned reconciliation"]
    Reconcile --> Persist
    Persist --> Reply["Grounded user outcome"]
    Reject --> Support["Support or retry path"]
    Refresh --> Reply
    Reconcile --> Ops["Operations case when threshold breached"]
    Ops --> Support

    Missing["Current systemic gap"] -.-> Trace["No production-wide durable lifecycle instrumentation"]
    Missing -.-> OutcomeContract["No per-journey outcome evidence contract"]
    Missing -.-> PrivacyPost["No cross-domain privacy postcondition gate"]
```

The execution/recovery mechanics are substantially implemented. The dotted items are the missing system-wide proof and operating layer.

## 8. Capability reality ledger

Statuses describe the strongest currently proven state, not aspiration.

| Capability and intended outcome | Entry, authority, state, effects, and recovery | Provider/flag gate | Evidence | Strongest status | Missing proof or implementation |
|---|---|---|---|---|---|
| Buyer product discovery and refinement | WhatsApp text/catalogue; planner proposes, catalogue search authorizes facts; session/goals/decisions persist constraints; read-only and no-stock recovery | Live planner is separate; dialogue flag defaults on | E4; focused and integrated WhatsApp tests | `LOCAL_END_TO_END_VERIFIED` | Production completion/abandonment SLO and live-model release threshold |
| Rich buyer Flow discovery and seller lock | `View options` CTA to signed `buyer_checkout@1`; Flow session, result digest, current catalogue/quote; completion only stages pending checkout | Production docs say enabled for closed beta; local default is off; exact Meta endpoint/device matrix incomplete | E4 local; partial E5 documentation claim | `CLOSED_BETA_ONLY` | Reviewed full exact-target callback/fallback/device evidence and consistent status registry |
| Native same-shop cart and order confirmation | WhatsApp catalogue/cart; cart/order services, inventory ledger, bound pending action; transaction and advisory lock; stale state regenerates summary | Automated writes/provider gates; payment provider certification | E4 | `LOCAL_END_TO_END_VERIFIED` | Public exact-target completion and SLO evidence |
| Payment initiation and confirmation | Confirmed order queues provider command; signed callback is authority; payment/order/audit records; stable key and reconciliation | Test/sandbox or closed-beta provider lane; real-money gates | E4 local | `MOCK_OR_SANDBOX_ONLY` for general users | Exact-target payment drills and operations monitoring |
| Delivery quote, booking, tracking | Current quote and explicit confirmation; shipment records/outbox/callback; ambiguity reconciles | Real Sendbox selected for allowlisted beta per handoff; public certification incomplete | E4 local plus E0 live claim | `CLOSED_BETA_ONLY` | Exact target quote/booking/cancellation/outage/recovery evidence |
| Order tracking, cancellation, refund request | Buyer-auth/WhatsApp reference; order/payment state revalidated; cancellation releases stock; refund request holds outcome | Refund execution separately killed and certified | E4 | `LOCAL_END_TO_END_VERIFIED` | General live refund provider convergence |
| Reviews, disputes, returns, uploads | Buyer/order ownership and legal transitions; private object and metadata cleanup; admin resolution | Storage certification for live objects | E4 local | `LOCAL_END_TO_END_VERIFIED` | Exact-target object lifecycle and operational response SLO |
| Retention, post-purchase, reorder | WhatsApp controls; order/cart/current-stock authority; append-only retention evidence; reorder creates cart only | Six independent default-off flags; alerts/personalisation privacy/certification blocked | E3-E4 behind flags | `FLAGGED_OFF` overall; selected low-risk `CLOSED_BETA_ONLY` | Full deletion, consent/template/target, opt-out, reconciliation gates |
| Privacy deletion request | WhatsApp/admin intake and review; `privacy_requests` status/audit; append-only versioned category assessment; incomplete completion stays non-terminal | Default-on `PRIVACY_FULFILMENT_V2_ENFORCED` guard | E4 for SPR-00 containment | `GUARDED_INCOMPLETE` | SPR-01 cross-domain deletion/anonymization/legal-hold plan and executable postconditions |
| Human support handoff | WhatsApp or semantic support intent; one durable case declares none, subject, or conversation automation scope; admin owns assignment/resolution and SLA metadata | No external notification guarantee | E4 local | `LOCAL_END_TO_END_VERIFIED` | Automatic risk routing, external staff notification, measurable response/recovery SLO |
| Seller workspace, catalogue, publication | WhatsApp/web; owner/merchant/store/product authority; publication requires stock; tools, receipts, audits | Automated commerce writes for effects | E4 | `LOCAL_END_TO_END_VERIFIED` | Production activation/outcome funnel and physical UI evidence |
| Seller identity | Signed expiring Flow; provider name/phone match; terminal purge; direct chat rejected/redacted | Production uses disabled NIN provider until Dojah exact target certified | E3-E4 local | `FLAGGED_OFF` / `LIVE_TARGET_UNPROVEN` | Contract/compliance approval and E5 verification evidence |
| Seller order fulfilment and customer follow-up | WhatsApp/web; merchant-scoped reads/actions and workflow receipts; order transitions/audits | Customer follow-up consent/retention policy | E4 | `LOCAL_END_TO_END_VERIFIED` | Production completion/SLA metrics and notification certification |
| Seller payout visibility and recipient setup | Protected seller reads/web handoff; ledger is authority; bank resolution requires explicit name confirmation; operations review | Transfer kill switch and exact provider certification | E4 local | `MOCK_OR_SANDBOX_ONLY` for transfer | Funded E5 payout/reconciliation drill and continuous scanners |
| Creator attribution and commission | Share/referral web, clicks, order attribution, balanced ledger and creator payout row | Transfer execution separately gated | E4 | `LOCAL_END_TO_END_VERIFIED` for attribution; `MOCK_OR_SANDBOX_ONLY` for transfer | Public creator product boundary and E5 payout outcome |
| Admin provider and finance operations | Protected web; certification runs, reconciliation periods/cases, queue/audit evidence | Operator credentials and exact deployment target | E3-E4 local | `PARTIALLY_OPERATIONAL` | Continuous scanners, durable global SLO telemetry, external paging, exact live records |
| General assistant Core | Composition root, typed reads/actions, policy, confirmation, replay and domain registrations | Dialogue on; grounded response generation default off | E3-E4 | `DETERMINISTICALLY_VERIFIED` and runtime-wired | Production lifecycle instrumentation and wider live-model gates |
| Public engineering documentation/OpenAPI | `/docs`, `/openapi.json`; generated source and validator | Deployment origin | E3 | `DETERMINISTICALLY_VERIFIED` structurally | Single generated capability-state source to prevent semantic drift |

## 9. Claims-versus-reality ledger

| Claim | Source/audience | Required proof | Current evidence and contradiction | Safe wording now | Promotion gate |
|---|---|---|---|---|---|
| “The commerce, WhatsApp, payment, delivery, dashboard, admin, review, dispute, privacy-intake, and private-upload foundations are implemented.” | `AGENTS.md:24`, maintainers | E2-E4 for each foundation | Broadly supported; wording correctly says foundations, not public operation | Keep | Per-capability evidence registry |
| Buyer checkout is the sole activated Meta Flow and enabled in closed beta | `AGENTS.md:26-27`, maintainers/operators | Published asset, production flag, exact callback/device/recovery evidence | Handoff and activation doc say enabled; Flow plan header says assets unactivated; traceability/public status says default off | “Buyer checkout is documented as published and allowlist-enabled; local defaults remain off and full exact-target certification is not proven by this repository audit.” | Store and expose reviewed activation/certification record; update all generated status consumers |
| “Meta assets and live provider targets remain unactivated” | `docs/NEO_WHATSAPP_FLOWS_PLAN.md:3`, engineering | Current deployment record | Directly contradicted by same document at line 38 and `AGENTS.md:27` | Replace with per-asset state table | Capability registry drives header/table |
| “Runner … validates that all 62 matrix IDs have executable evidence” | `docs/NEO_PERSONA_E2E_TEST_MATRIX.md:148`, maintainers/release | Each ID maps to exact driver, turns, state/effect/surface/provider assertions and result | Script checks IDs, groups, files, then runs whole files (`scripts/persona-e2e.ts:154-212,215-235`) | “Validates the 62-ID manifest and runs its associated evidence files.” | Scenario-level executable evidence contract |
| Platform Core owns “correlated telemetry” | `AGENTS.md:28`, maintainers | Production emits trace-correlated durable lifecycle events | Contract/schema/recorder exist, but no production caller exists outside definitions | “Core defines durable correlated telemetry contracts; production-wide emission remains unwired.” | Instrument runtime stages and prove trace continuity/SLOs |
| Privacy deletion fulfilment is partial | Public docs and traceability | Honest boundary | SPR-00 prevents a new `completed` state without a complete proof set; full fulfilment remains absent | “Deletion requests can be accepted and reviewed; incomplete fulfilment remains visibly blocked and is not completed erasure.” | SPR-01 registered handlers and postconditions |
| “Complete automated deletion/anonymization” is required before retention alerts/personalisation | Retention/handoff, operators | Deletion executor and tests | Correct gate; flags default off | Keep | SPR-01 exit gate |
| 614, 633, 648, or 652 tests pass | Several dated status documents, maintainers | Commit-bound test run | Current audited commit passes 652; older counts remain in live status prose | “Current audited commit: 652/652 PostgreSQL tests.” | Generate commit-bound verification summary; stop repeating mutable counts manually |
| Dynamic Flow is “Implemented / default off” | `src/documentation.ts:771`, public | Deployment audience and current flag state | Correct for repository defaults, incomplete for allowlisted production activation | “Implemented; repository default off; documented closed-beta activation; public unavailable pending certification.” | Runtime-profile-aware status endpoint/docs build |
| Payout transfer is “Sandbox only” and no live adapter selected | `src/documentation.ts:771`, public | Current adapter/flag/certification state | Source now contains a Paystack adapter and handoff calls it selected; live transfer remains disabled/unproven | “Paystack transfer adapter implemented; live transfers disabled and uncertified.” | Update public source from capability registry |
| Production deployment/provider evidence exists | `AGENTS.md:30`, maintainers | Reviewed exact-target immutable records and health status | Unprovable locally; deliberately not inferred from docs or `tmp/` | “Reported deployed evidence; exact-target public certification remains incomplete.” | Operator review of current certification/health/dashboard records |

## 10. Buyer journey findings

| Journey | Entry and authority | State/effects | Failure/recovery owner | Evidence/verdict |
|---|---|---|---|---|
| Discover/refine/compare | WhatsApp planner interpreted through deterministic policy; catalogue is factual authority; Flow uses current offers | Goals, constraints, decisions, Flow sessions; reads only until cart staging | Conversation policy, no-stock recovery, support | E4 locally; strong grounding, but production task completion is not durably measured |
| Select/cart/return later | Native cart or seller-locked Flow; cart services own contents and version | Active cart and items; Flow-local choice cannot create order | Saved checkout and shop recovery; stale selections refresh | E4; retention/saved-intent variants remain flag-gated |
| Address/quote/review/confirm | Signed Flow/native address, current logistics quote, digest-bound pending action | Address/cart/quote summary; one confirmed transaction creates order/reservations/payment request | Revalidation regenerates changed summary; support on failure | E4 and robust local fault coverage |
| Pay | Provider instructions after confirmation; signed callback owns paid state | Payment/outbox/provider evidence; no terminal success from initiation alone | Callback/status reconciliation and operations | E4 local; E5 general live evidence absent |
| Track/cancel/refund/review/dispute | Authenticated phone/order reference and order/payment/shipment authorities | Guarded state transitions, inventory compensation, cases, uploads, reviews | Admin/support/finance operations | E4 local; provider execution and object lifecycle still need E5 |
| Retention/reorder/alerts | Explicit controls, original/current commerce facts, purpose consent | Cart-only reorder, saved intents, notification outbox | Opt-out, privacy, support | Selected low-risk closed beta only; proactive paths correctly off |
| Delete personal data | WhatsApp request and admin queue | Retention cleanup plus append-only category assessment; missing postconditions produce `fulfilment_blocked` | Admin sees exact redacted blocked categories; SPR-01 owns full execution | SPR-00 containment verified; full fulfilment not yet working |

Buyer-facing quality is strongest where deterministic state and confirmation already exist. The recurring risk is at the edges where the system declares a journey covered, completed, or available without an executable outcome and production evidence contract.

## 11. Seller journey findings

| Journey | Entry and authority | State/effects | Failure/recovery owner | Evidence/verdict |
|---|---|---|---|---|
| Register and create workspace | WhatsApp/web; verified phone, user/merchant/store services | Durable owner-scoped workspace and audit | Idempotent resume/support | E4 locally |
| Verify identity | Signed seller Flow; Dojah result plus WhatsApp phone/name matching | Ephemeral encrypted input and terminal evidence; sensitive input purged | Fail closed/restart Flow | E4 mock; production disabled and compliance/provider unproven |
| Create/publish catalogue | Typed seller tools and catalogue authority | Draft/product/variant/inventory/audit | Durable checkpoint, validation, support | E4 locally |
| Process orders/fulfil | Merchant-scoped actions and order/shipment authorities | Legal order transitions and provider commands | Queue/reconciliation/support | E4 local; E5 logistics path incomplete |
| See customers/follow up | Merchant-scoped read/actions and consent/retention boundaries | Durable action receipts and notifications | Support/opt-out | E4 local; production consent/template evidence incomplete |
| Configure payout and receive proceeds | Bank resolution plus seller confirmation, operations review, ledger availability | Recipient, attempts, outbox, terminal provider evidence | Finance reconciliation/operations | E4 machinery; live money intentionally off |

Seller product value is code-complete across a broad daily-work loop, but public availability must remain narrower than the implementation. Identity, outbound follow-up, courier outcome, and payout are provider/compliance/operations products as much as code paths.

## 12. Creator and operations findings

Creator link attribution, commission allocation, and protected payout visibility have local integrated evidence. Transfer is subject to the same recipient, funded-ledger, provider, and reconciliation gates as merchant payout. Neo should describe this as an implemented attribution/accounting foundation, not a generally available creator earnings product until acquisition, conversion, support, tax/policy, and E5 transfer evidence exist.

Operations has useful foundations: protected dashboards, support ownership and SLA metadata, provider-certification records, immutable audit logs, financial periods/cases, quality grading, deduplicated alerts, and replay evidence. The missing operating system is cross-journey detection and escalation. Current lifecycle events are not emitted from the production path, provider observations are process-local, automatic risk/failure routing is incomplete, and continuous financial scanners remain open. Staff can investigate known cases; Neo cannot yet prove that it will reliably create the right case before users discover the failure.

## 13. Assistant intelligence findings

### Understanding and state

The assistant has a mature separation between model interpretation and accepted backend state. Goal-scoped constraints, provenance, references, interruption/resume, literal product follow-ups, Nigerian price language, and stale-constraint clearing are directly tested. `conversation_goals` is authoritative for execution while shadow goals are non-authorizing evidence. This is a reusable foundation.

### Planning and execution

Typed read/action contracts, dependencies, authorization, idempotency, and pending-action confirmation prevent the model from directly authorizing commerce. The platform composition root is runtime-wired, and candidate replay can operate on frozen facts without database/provider effects. No evidence supports replacing this architecture.

### Response behavior

Purpose-filtered widgets, grounded facts, exact no-stock copy, recovery paths, and concise seller/buyer actions are well covered locally. Grounded response generation remains independently default-off (`.env.example:29-33`, `src/env.ts:234-243`), producing two maintained response profiles. That rollback boundary is sensible, but the deployed profile and parity expectations need an explicit release matrix.

### Evaluation

The 12-turn baseline is precise but narrow. It validates six related discovery/recovery fixtures over 12 turns using recorded model output. The persona runner is broad but evidence-file based. Together they leave a gap between precise small-sample quality and broad but non-scenario-specific functional evidence. The solution is not simply more cases: it is one journey outcome contract that both test drivers and production telemetry implement.

## 14. Channel and interaction findings

Neo's surface policy is sound: bounded buttons/lists for choices, Flow for short structured mobile tasks, web for persistent/complex work, and chat/web recovery when Flow fails. The buyer Flow correctly stages rather than authorizes an order.

The operational evidence is incomplete and internally inconsistent. The physical-device matrix remains unchecked in `docs/NEO_PERSONA_E2E_TEST_MATRIX.md:108-121`, while the handoff records one successful empty-screen `INIT` canary. That one case must not be generalized to all required rendering, cancellation, expiry, unsupported-device, document, location, notification, and threading outcomes. Per-asset status and per-device-version evidence should be machine-readable and connected to the same capability registry used by docs.

## 15. Reliability and provider findings

The inbox/outbox, stable keys, advisory locks, transactional writes, callback handling, ambiguous-outcome reconciliation, dead-letter behavior, and stale-reply suppression are material strengths. Order creation reserves inventory inside a transaction (`src/orders.ts:395-469`), and the pending-action claim/complete transitions are transactional (`src/pending-actions.ts:244-315`).

General provider operation remains intentionally unproven. `docs/PROVIDER_CERTIFICATION.md:37-80` requires exact target, rotation, callback, duplicate, timeout, ambiguity, outage, recovery, and rollback evidence. Lines 188-190 explicitly state that safe reads do not prove those properties. The repository audit had no authority to run these drills, so public WhatsApp, live payment/refund, identity, courier, storage, and payout outcomes must retain capability-specific certification gates.

## 16. Commerce, financial, privacy, and security findings

Commerce authority and transaction correctness are strong locally: current facts are revalidated, inventory uses an append-only ledger, order/cart conversion is atomic, ownership checks are pervasive, and consequence types have distinct confirmations.

Financial correctness is also more than scaffolding. Balanced immutable journals, owner allocations, holds, recipient verification, stable transfer/refund attempts, callbacks, compensating entries, reserves, negative balances, and a provider-versus-ledger period/case foundation are tested. However, the remaining continuous event-completeness, stuck-transfer, stale-reserve, negative-balance-ageing, payable, escalation, and drill scanners are explicitly open (`docs/audits/neo-conversational-commerce-architecture-audit.md:558-564`). Therefore the machinery is E3-E4 while general real-money operational assurance is not.

Security boundaries—signed callbacks, actor ownership, scoped sessions, redaction, private uploads, rate limits, audit logs, and production configuration rejection—are broad and tested. Privacy fulfilment is the exception: the intake/control-plane semantics exceed the implemented data-plane deletion.

## 17. Observability and operations findings

`src/observability.ts:35-90` emits JSON logs and keeps provider health in an in-memory `Map`. `src/platform/domain-observability.ts:13-26,135-149` defines trace-correlated lifecycle events and durable persistence, but the only references to `recordPlatformLifecycleEvent(s)` are their definitions. The Commerce registration classifies only completed/blocked/failed outcomes and its registered evaluation contains one trivial zero-effect case (`src/commerce-conversation-observability.ts:6-28`).

Conversation replay envelopes and quality operations do persist useful model/decision evidence, so this is not a total observability absence. The gap is end-to-end product operations: no durable trace is emitted through ingress, planning, tool, confirmation, transaction, outbox, provider, reconciliation, response, and user outcome; no global SLO connects those stages; and no durable event supports funnel completion/abandonment analysis across restarts.

## 18. Evaluation and release-gate findings

The current release gate is strong at code regression and weak at declaring user-journey coverage. `scripts/persona-e2e.ts:21-143` maps ranges of capability IDs to test files. Lines 215-235 verify that all IDs exist and are uniquely grouped; lines 161-192 verify files and run them. The report records group IDs, matrix count, files, and aggregate TAP totals, not each capability's turns, final state, effects, unexpected-write ceiling, outbound surface, provider calls, and failure matrix—even though the matrix requires those fields at `docs/NEO_PERSONA_E2E_TEST_MATRIX.md:137`.

This permits a release to report “62 capabilities” when one file happens to pass for unrelated test names. It also prevents production outcome data from being compared with the same scenario semantics. The gate should fail closed when an ID lacks a named executable driver and outcome assertion.

## 19. Maintainability and architecture findings

The reusable Platform Core has improved boundaries and should be retained. The principal change-safety risk is that the WhatsApp application facade remains 11,799 lines and `src/web.ts` 5,088 lines. Size is not itself a defect, but `src/whatsapp.ts` still coordinates routing, state hydration, channel choice, Flow transitions, recovery, and many domain paths. That concentrates collision risk and makes it easier for a new route to bypass the shared outcome/evidence instrumentation.

Do not start with cosmetic file splitting. First introduce the outcome, recovery, telemetry, and evidence contracts. Then extract registered journey adapters from the facade only where the new contracts show duplicated/uninstrumented paths. This turns refactoring into enforcement rather than rearrangement.

## 20. Root-cause clusters and causal graph

```mermaid
flowchart TD
    A["No executable cross-domain outcome contract"] --> B["Persona IDs map to files, not scenarios"]
    A --> C["Terminal states lack shared postconditions"]
    A --> D["Production completion and abandonment are not comparable to tests"]
    C --> P["Privacy request can be falsely completed"]

    E["Capability state duplicated across prose, flags, health, and ops records"] --> F["Flow activation contradictions"]
    E --> G["Stale test counts and adapter status"]
    E --> H["Public and maintainer claims drift"]

    I["Core telemetry contract not wired into runtime"] --> J["Critical journey failures are operationally invisible"]
    I --> K["No durable end-to-end SLO"]
    I --> L["Provider and product outcomes cannot close the feedback loop"]

    M["Exact-target and continuous operations work remains external/manual"] --> N["Local correctness is mistaken for operational readiness"]
    M --> O["Public and real-money gates remain blocked"]
```

The top leverage comes from fixing the causes, not adding prompt rules for specific utterances or tests for isolated bugs.

### Detailed systemic findings

### SPR-001 — Privacy review false terminal completion (contained by SPR-00)

- **Severity / confidence / epistemic status:** P0 / high / observed in the audited baseline; containment implemented 21 July 2026.
- **Affected personas and journeys:** all buyers and sellers whose verified phone is bound to a deletion request; privacy request, retention, support, and account data lifecycle.
- **User-visible consequence:** the request can be shown and audited as `completed` even though messages, sessions, webhook/replay evidence, user/address records, uploads, commerce records, and provider-side data have no demonstrated deletion/anonymization postcondition.
- **Operations/business consequence:** false legal/operational closure, inability to prove fulfilment, and possible continued processing after an apparently terminal request.
- **Exact evidence:** `src/privacy.ts:100-142` calls `fulfilRetentionPrivacyDeletion` before writing `status='completed'`. `src/saved-intents.ts:274-285` cancels selected pending notification commands and deletes only notification deliveries, consents, and saved intents. Public docs acknowledge the gap at `src/documentation.ts:458,489-491` and traceability marks privacy fulfilment partial.
- **Reproduction/trace:** create data spanning identity, chat, replay, upload, and saved intent; complete the privacy request through `reviewPrivacyRequest`; query the records. The current tests prove the status transition and retention deletion but do not assert cross-domain erasure/anonymization.
- **Immediate mechanism:** one narrow retention cleanup function is treated as fulfilment for the whole request.
- **Root cause / blast radius:** no registered data-category deletion plan, legal-hold policy, provider fulfilment tasks, or transactional/post-transaction postcondition ledger. Every retained domain can drift independently.
- **Why checks allow it:** tests encode the implemented narrow behavior; documentation warns about incompleteness, but the state machine still permits the terminal label.
- **Reusable architecture:** Platform domain data policy/redaction, privacy request/audit records, advisory locks, durable inbox/outbox, typed domain registrations, pseudonymous retention evidence, upload cleanup, provider reconciliation.
- **Systemic remediation:** introduce a versioned privacy fulfilment plan with registered domain handlers and postconditions. `completed` must be conditional on all required local handlers, legal-hold decisions, and provider tasks reaching proved terminal outcomes; otherwise remain `in_review` or a new non-terminal `fulfilment_pending/blocked` state. Store immutable per-category results without sensitive values.
- **Tempting non-solution:** rename UI copy, add a note, or delete only chat messages. Those retain the false authority problem and omit other domains/providers.
- **Dependencies/decisions:** compliance-approved retention/legal-hold matrix, pseudonymization rules for financial/audit records, provider deletion obligations, operator owner and SLA.
- **Acceptance:** a seeded multi-domain subject cannot transition to `completed` until every required postcondition passes; held records are minimized/pseudonymized and explicitly evidenced; retries are idempotent; failures stay visible and recoverable.
- **Tests/faults:** full data inventory fixture; concurrent completion; handler timeout/crash; partial provider success; legal hold; re-run; new-domain registration missing; restore/replay privacy boundary; no PII in evidence.
- **Metric/SLO:** 100% terminal privacy requests have a versioned complete postcondition set; zero stale required PII rows; blocked tasks assigned within one hour; fulfilment within approved policy SLA.
- **Rollout/rollback:** add schema and shadow-plan report first; prevent new `completed` transitions behind `PRIVACY_FULFILMENT_V2_ENFORCED`; backfill open/recent completed requests for review; rollback disables new enforcement but never deletes evidence or reopens processing automatically.
- **Public-claim impact:** continue to claim intake/review only until compliance signs off and E4 postcondition drills pass; provider erasure claims additionally require E5.
- **Containment evidence:** `db/migrations/069_privacy_fulfilment_guard.sql`, `src/privacy.ts`, the protected admin privacy surface, and focused PostgreSQL/web/retention tests now enforce the non-terminal blocked state and append-only redacted assessment. The remaining bullets describe the baseline root cause and the still-open SPR-01 fulfilment programme.

### SPR-002 — Persona coverage is counted at file level, not proven at journey level

- **Severity / confidence / epistemic status:** P1 / high / observed.
- **Affected personas/journeys:** all 62 buyer, seller, creator-adjacent, provider, and admin capabilities.
- **User-visible consequence:** a broken entry, surface, recovery, or terminal outcome can ship while the release report says the capability is covered.
- **Operations/business consequence:** repeated reactive bug fixing, false release confidence, and no precise link from production failures to regression cases.
- **Evidence:** `scripts/persona-e2e.ts:21-143,154-212,215-235`; `docs/NEO_PERSONA_E2E_TEST_MATRIX.md:123-148`.
- **Trace method:** remove or alter a test relevant to one matrix ID while leaving its broad evidence file and unrelated passing tests; the manifest can still report the ID in its aggregate coverage.
- **Immediate mechanism:** `matrixIds` are metadata ranges; execution occurs at whole-file granularity and TAP is aggregated.
- **Root cause/blast radius:** no versioned outcome scenario contract connecting capability ID, persona, turns, starting state, expected facts/effects, surfaces, provider budget, failure cases, and final state. It affects release decisions and all future features.
- **Why checks allow it:** completeness checks validate names and file existence, not semantic binding.
- **Reusable architecture:** existing matrix IDs, real webhook fixtures, disposable PostgreSQL schemas, typed tools, replay envelopes, write ceilings, provider doubles, TAP tests.
- **Systemic remediation:** create a machine-readable scenario registry. Each ID owns one or more named drivers and required assertions; the runner executes by scenario, emits per-ID evidence, rejects unregistered/skipped cases, and aggregates only after individual pass.
- **Non-solution:** adding more broad test files or manually checking boxes.
- **Dependencies/decisions:** product must define the minimum meaningful outcome for each ID; release owner chooses required flag profiles and provider/device evidence levels.
- **Acceptance:** 62/62 IDs resolve to executable named scenarios; every report includes initial/final state, expected/unexpected writes, surfaces, provider calls, failure variants, duration, commit, and profile; deleting a driver fails the gate.
- **Tests/faults:** manifest schema; orphan/duplicate ID; skipped test; wrong final state; extra write/provider call; stale/duplicate inbound; provider timeout; flag profiles; report integrity.
- **Metric/SLO:** 100% required IDs with current passing scenario evidence; production failure-to-regression intake within one business day; declining escaped journey regressions.
- **Rollout/rollback:** run registry in advisory mode beside current suite, then make it required; old file groups remain a compatibility index until all IDs migrate. Rollback returns to advisory reporting without removing scenarios.
- **Claim impact:** do not say “62 executable capabilities” until this exit gate passes; say “62-ID manifest backed by 37 evidence files.”

### SPR-003 — Durable lifecycle telemetry exists but is not emitted by production journeys

- **Severity / confidence / epistemic status:** P1 / high / observed.
- **Affected personas/journeys:** every user and operator; especially payment, courier, support, privacy, and payout convergence.
- **User consequence:** failures may remain silent, delayed, or repeatedly retried without timely proactive recovery.
- **Operations/business consequence:** no durable cross-stage SLO, incomplete incident detection, restart-lost provider observations, and manual correlation.
- **Evidence:** `src/platform/domain-observability.ts:13-34,135-149` defines/persists events; repository search finds no production caller. `src/observability.ts:35-90` stores provider observations in memory. `src/commerce-conversation-observability.ts:6-28` exposes only coarse outcome classes and a trivial evaluation.
- **Trace method:** process a local E2E journey, then query `platform_lifecycle_events`; production route does not populate a complete stage trace.
- **Immediate mechanism:** extraction delivered the contract and table but no mandatory instrumentation in the composition root/queue/domain boundary.
- **Root cause/blast radius:** telemetry is optional domain registration rather than a runtime invariant, so new routes can omit it.
- **Why checks allow it:** tests exercise helper behavior rather than asserting emitted stage continuity from real ingress to outcome.
- **Reusable architecture:** trace IDs on queue commands, lifecycle schema/recorder, replay envelopes, quality alerts, provider references, support/finance cases.
- **Systemic remediation:** instrument the composition root and queue once, then require domain outcome codes at boundaries. Persist redacted start/completion/block/failure with stable journey/scenario ID; derive SLOs and owned alerts from durable events.
- **Non-solution:** more console logs or a vendor dashboard without durable domain correlation.
- **Dependencies/decisions:** retention/cardinality policy, operations owners, thresholds, alert channel, privacy review.
- **Acceptance:** one inbound trace spans receipt, plan, tools, confirmation, transaction, outbox, provider/reconciliation, response, and terminal outcome; missing stage or breached threshold opens/deduplicates an owned case.
- **Tests/faults:** restart, duplicate/late event, planner timeout, tool failure, provider timeout/ambiguity, dead letter, support handoff, privacy redaction, metric cardinality.
- **Metric/SLO:** webhook receipt p95; time-to-first-useful-result; checkout completion; provider convergence p95/p99; dead-letter age; support acknowledgement; terminal-outcome completeness >=99.9% for consequential journeys.
- **Rollout/rollback:** shadow emit behind `PLATFORM_LIFECYCLE_TELEMETRY_ENABLED`; compare counts to inbox/outbox/decisions; enable alerts separately. Rollback stops emission/alerts, not core execution.
- **Claim impact:** describe correlated telemetry as a defined Core contract until runtime continuity is proven.

### SPR-004 — Public and real-money outcomes remain operationally unclosed

- **Severity / confidence / epistemic status:** P1 / high / documentation-only for live state, observed for missing local evidence.
- **Affected personas/journeys:** public buyers/sellers, identity, payment/refund, courier, storage, payout, operations.
- **User consequence:** public use can be blocked or encounter provider/device behavior not reproduced locally.
- **Business consequence:** financial, fulfilment, and support exposure if gates are promoted without exact-target convergence evidence.
- **Evidence:** `docs/PROVIDER_CERTIFICATION.md:1-14,37-80,188-190`; `docs/NEO_PRODUCTION_BETA_ACTIVATION.md:1-5,112-125`; open scanners at architecture audit lines 558-564; default-off money/retention flags at `.env.example:14-41`.
- **Trace method:** inspect current production certification/health and execute reviewed drills; intentionally not performed here.
- **Immediate mechanism:** deterministic adapters and gates are complete before the operational exercises, device matrix, monitoring, and continuous scanners.
- **Root cause/blast radius:** provider assurance is a manual external lane and its results are not yet fully joined to capability status/release evidence.
- **Why checks allow it:** mocks cannot prove accounts, credentials, callbacks, devices, provider ambiguity, balances, cancellation, or outage recovery.
- **Reusable architecture:** exact-target certification model, health gate, canary runner, outbox, reconciliation, financial cases, beta allowlist.
- **Systemic remediation:** treat each provider capability as an operational product with an owner, current target fingerprint, complete drill set, SLO, incident playbook, expiry, and automatic capability-state demotion on expiry/revocation/breach.
- **Non-solution:** enabling flags because adapters and local tests pass.
- **Dependencies/decisions:** contracts/accounts/funding, operations window, approved canary, compliance, cleanup/cancellation processes, alert owners.
- **Acceptance/tests/metrics:** all applicable drill checks pass for the exact deployed target; device matrix complete; zero unresolved critical divergence/dead letter; bounded p95 convergence and incident response; certification expiry tested.
- **Rollout/rollback:** one allowlisted capability/recipient at a time, exposure caps, immediate flag disable plus certification revoke; callbacks/reconciliation remain on for recovery.
- **Claim impact:** no “public,” “live money,” “verified identity,” or terminal courier/payout claim before E5.

### SPR-005 — Capability truth is duplicated and contradictory

- **Severity / confidence / epistemic status:** P2 / high / contradictory.
- **Affected personas/journeys:** maintainers, operations, public evaluators; all flag/provider-dependent features.
- **User-visible consequence:** two users or operators can receive different expectations about whether a Flow, payout, or provider-backed journey is available, and fallback instructions may not match the deployed profile.
- **Operations/business consequence:** wrong continuation priority, unsafe or unnecessarily blocked enablement, stale public copy, release confusion, and recurring audit churn.
- **Evidence:** Flow plan header says unactivated (`docs/NEO_WHATSAPP_FLOWS_PLAN.md:3`) while the same file says published/enabled (`:38`); architecture audit calls it unpublished/default-off (`:30`); traceability says publication/device/endpoint remain gates (`docs/audits/documentation-traceability.md:25`); handoff says published and allowlist-enabled (`AGENTS.md:26-27`). Test counts and payout adapter wording also drift.
- **Reproduction/trace:** compare the cited sources or ask the current documentation validator to validate them; it passes because the prose contradiction is outside its structural rules.
- **Immediate mechanism:** each document records a snapshot without a shared capability/profile/evidence identifier.
- **Root cause / blast radius:** mutable state is copied into prose across handoff, planning, traceability, public documentation, flags, and activation material. Every capability promotion or rollback can drift in the same way.
- **Why checks allow it:** documentation validation checks inventory, links, diagrams, route coverage, and disclosures, but not semantic equality of capability states across sources.
- **Reusable architecture:** feature flags, certification targets/runs, health endpoint, docs generator/validator, activation checklist.
- **Remediation:** versioned capability-state registry with explicit code state, default profile, deployed profile observation, certification, audience, E-level, claim phrase, and evidence timestamp. Generate docs/status tables and validate forbidden promotions.
- **Non-solution:** manually edit every stale sentence after each release.
- **Dependencies:** decide which production state can be safely ingested at build time versus displayed only in protected runtime status.
- **Acceptance criteria:** every meaningful claim resolves to one registry entry; absent/stale deployed evidence demotes to `unproven`; docs may add context but cannot independently promote state.
- **Required tests/faults:** contradictory prose fixture, missing/stale/revoked certification, repository-default versus closed-beta profile, public versus protected audience, adapter-present/flag-off combinations, and rollback to an earlier profile.
- **Metric/SLO:** zero detected capability-state contradictions at release; 100% promoted claims carry profile, audience, evidence level, and freshness; expired E5 evidence demotes within one health interval.
- **Rollout/rollback:** registry initially mirrors conservative current state; docs generation can fall back to “unproven” but never promote on missing data.
- **Claim impact:** immediate conservative wording changes; automated promotion only from reviewed evidence.

### SPR-006 — Flag profiles create multiple products without one parity gate

- **Severity / confidence / epistemic status:** P2 / medium / inferred from observed flags.
- **Affected personas/journeys:** buyers, sellers, operations, and release owners; discovery/checkout, grounded responses, Flow fallback, retention, and provider writes.
- **User-visible consequence:** one tested profile may not match the closed-beta/public experience; a Flow-on route and its Flow-off fallback can diverge in state, copy, or recovery.
- **Operations/business consequence:** regressions become configuration-specific, harder to reproduce, and easy to misclassify as random provider or model behavior.
- **Evidence:** independent defaults in `.env.example:14-41` and `src/env.ts:234-284`; tests cover several individual gates, but no authoritative deployment-profile matrix ties all journey scenarios to supported combinations.
- **Reproduction/trace:** run the same buyer journey with buyer Flow, grounded response, writes, and retention flags varied; current tests demonstrate individual boundaries but do not emit one parity report for the supported deployment profiles.
- **Immediate mechanism:** independent booleans select route fragments and composition behavior.
- **Root cause / blast radius:** flags are validated individually more often than as named product profiles. Every additional independent flag expands unowned route combinations.
- **Why checks allow it:** focused flag tests assert fail-closed configuration, while persona aggregation does not declare or compare the exact profile fingerprint.
- **Reusable architecture:** environment parser, rollback flags, persona registry proposed in SPR-002, replay fixtures, fallback routes, deployment checks.
- **Remediation:** define a small supported profile set—local mock, deterministic CI, closed beta, public disabled, future public—and run required outcome scenarios for each relevant delta. Reject unregistered combinations in production where feasible.
- **Non-solution:** test the Cartesian product or remove safe kill switches.
- **Dependencies/decisions:** product/release owners select supported profiles and which deltas require parity versus deliberately different behavior.
- **Acceptance criteria:** each deployed profile has a stable fingerprint and passing required scenario set; unregistered production combinations fail validation or report `unproven`; Flow-on/off paths preserve the same domain authority and terminal semantics.
- **Required tests/faults:** profile schema, unknown combination, fallback after definitive/ambiguous Flow failure, grounded composer on/off, retention on/off, provider write gates, and rollback profile selection.
- **Metric/SLO:** 100% deployed instances identify a supported profile; zero release-critical parity failures; configuration-specific incidents carry the profile fingerprint.
- **Rollout/rollback:** observe current environments and assign fingerprints first; warn on unknown profiles before enforcing. Rollback selects a previously verified profile rather than toggling ad hoc booleans.
- **Claim impact:** claims must identify the profile/audience.

### SPR-007 — Product usefulness is specified but not measured end to end

- **Severity / confidence / epistemic status:** P2 / high / observed absence.
- **Affected personas/journeys:** buyers, sellers, creators, product and operations teams; discovery, checkout, onboarding, catalogue publication, fulfilment, retention, and support.
- **User-visible consequence:** Neo can be technically correct yet slow, repetitive, unclear, or abandoned before the user gets value.
- **Operations/business consequence:** prioritization follows anecdotes and escaped bugs rather than measured failure layers, conversion, recovery, and cohort outcomes.
- **Evidence:** `docs/NEO_SPEC.md:874-901` names lifecycle/funnel events and KPIs; source has retention-specific metrics and attribution events, but no general durable buyer/seller journey funnel tied to outcome scenarios. Lifecycle telemetry is unwired.
- **Reproduction/trace:** query for the specified general funnel event names and compare them with retention/affiliate-specific events; no authoritative end-to-end buyer/seller outcome stream or dashboard is wired.
- **Immediate mechanism:** tests and replay score correctness at selected turns, while production state transitions are not reduced into the same journey outcomes.
- **Root cause / blast radius:** evaluation focuses on functional correctness/model behavior, not a shared product outcome model. This affects roadmap, release, support, and claim decisions.
- **Why checks allow it:** local gates end when assertions pass; they do not require a production baseline or compare release cohorts.
- **Reusable architecture:** authoritative state transitions, replay envelopes, proposed lifecycle events, quality signals, retention metrics, certification profiles.
- **Remediation:** derive redacted journey events and funnel metrics from SPR-003 using SPR-002 scenario IDs; define baselines before thresholds.
- **Non-solution:** add analytics SDK events in UI handlers as a second truth source.
- **Dependencies/decisions:** product definitions of success/abandonment, privacy/cardinality approval, minimum cohort size, owners and alert versus insight thresholds.
- **Acceptance criteria:** every core journey derives start/useful-result/terminal/abandonment outcomes from authoritative events; counts reconcile with domain records; a release report compares the same IDs used in deterministic evidence.
- **Required tests/faults:** duplicate events, late completion, interrupted/resumed journey, cross-device/profile continuation, support diversion, privacy redaction, low-volume cohort suppression, and reconciliation to orders/payments.
- **Metric/SLO:** completion, time-to-first-value, turns-to-result, abandonment layer, recovery success, repeated-question rate, unintended-write rate, and support escalation by journey/profile; initial rollout establishes baselines before enforceable targets.
- **Rollout/rollback:** shadow measurement, privacy/cardinality review, then dashboards and finally selected release regression thresholds. Rollback disables decision use, not the underlying authoritative records.
- **Claim impact:** outcome claims require measured production cohorts, not local tests.

### SPR-008 — Channel facades remain high-collision integration points

- **Severity / confidence / epistemic status:** P2 / medium / observed structure plus inferred change risk.
- **Affected personas/journeys:** all WhatsApp and web users and the engineers reviewing their workflows.
- **User-visible consequence:** new paths can omit shared recovery/evidence behavior or produce surface-specific inconsistencies.
- **Operations/business consequence:** reviews are harder, ownership is diffuse, merge/change collisions increase, and escaped regressions cluster in high-churn integration files.
- **Evidence:** `src/whatsapp.ts` is 11,799 lines and `src/web.ts` 5,088 lines; many Flow/profile decisions still converge in the WhatsApp facade even though domain contracts are extracted.
- **Reproduction/trace:** trace one buyer and one seller route through the facade and enumerate state hydration, intent routing, surface selection, recovery, and domain dispatch responsibilities; compare with the registered Platform/Commerce boundary.
- **Immediate mechanism:** the channel facade remains the place where multiple cross-cutting decisions are composed.
- **Root cause / blast radius:** platform/domain extraction preceded journey adapter and outcome instrumentation extraction. The risk applies to every new channel route, not just file size.
- **Why checks allow it:** behavior tests can pass while a newly added branch bypasses shared telemetry/evidence; no registry currently rejects an unregistered production route.
- **Reusable architecture:** composition root, typed domain modules, proposed outcome registry/telemetry, existing Flow modules, replay and parity tests.
- **Remediation:** after SPR-002/003, register journey adapters by outcome contract and incrementally move route-specific orchestration behind them; keep domain authorities unchanged.
- **Non-solution:** arbitrary file splitting, microservices, a second orchestration framework, or duplicate state/tool registries.
- **Dependencies/decisions:** SPR-002/003 contracts, route ownership, and selection of the first high-change journey; no domain-schema rewrite.
- **Acceptance criteria:** every supported route registers one outcome/recovery contract; static/runtime checks reject unregistered routes; extracted and legacy dispatch produce identical domain effects and surfaces for the same profile.
- **Required tests/faults:** route inventory, old/new parity, duplicate/late event, support interruption, Flow fallback, profile rollback, provider ambiguity, and unregistered-route rejection.
- **Metric/SLO:** 100% production routes registered and instrumented; reduced files touched per journey change, merge conflicts, and escaped route regressions over successive releases.
- **Rollout/rollback:** strangler extraction behind parity tests and the same runtime flags; rollback dispatches to the existing facade with no state migration.
- **Claim impact:** none until behavior/evidence improves.

## 21. Maturity scorecard

Scores do not average away critical blockers. SPR-00 removes the false-terminal P0; SPR-01 remains a public-release privacy blocker.

| Dimension | Score / 5 | Confidence | Evidence and rationale |
|---|---:|---|---|
| Product outcome completeness | 3.4 | Medium | Broad local loops exist; privacy, public providers, proactive retention, and product outcome measurement are incomplete |
| Assistant coherence | 4.1 | High locally | Typed goals/references/policy and 12/12 benchmark; limited live/model/profile evidence |
| Grounding and authority | 4.5 | High | Deterministic facts/actions, confirmation, revalidation, replay; model is not authority |
| Channel experience | 3.2 | Medium | Appropriate surface policy and rich Flow implementation; physical-device matrix and status consistency incomplete |
| State and recovery | 4.1 | High locally | Durable inbox/outbox, goals, support, stale/duplicate/ambiguous handling; cross-journey outcome recovery not unified |
| Transaction reliability | 4.3 | High locally | PostgreSQL transactions, locks, inventory, idempotency, provider reconciliation; E5 remains incomplete |
| Financial correctness | 4.0 | High locally | Balanced ledger and guarded execution; continuous scanners and live target evidence open |
| Trust, privacy, security | 3.0 | High | Strong security/ownership/redaction and fail-closed terminal assessment; full deletion/legal-hold/provider fulfilment remains open |
| Operations readiness | 2.5 | High | Useful queues/cases/certification; unwired lifecycle telemetry, incomplete escalation/scanners |
| Evaluation and release safety | 2.9 | High | 652 tests and precise small benchmark; persona coverage is not scenario-bound |
| Maintainability | 3.1 | Medium | Good Core/domain extraction; large channel facades and duplicated status truth |
| Claims integrity | 2.3 | High | Conservative public caveats exist, but Flow/test-count/adapter status contradicts across docs |

- **Overall maturity:** 3.3/5 baseline; SPR-00 containment removes the open false-terminal P0 but does not promote privacy fulfilment.
- **Core-commerce readiness:** strong for deterministic local execution; conditional for deployed use.
- **Closed-beta readiness:** conditional, per capability and allowlist; do not generalize from buyer Flow activation.
- **Public-beta readiness:** not ready.
- **Real-money readiness:** not ready for general use.
- **Highest blockers:** SPR-01 full privacy fulfilment, outcome-specific release evidence, and production lifecycle/operational closure.

## 22. Target architecture

```mermaid
flowchart LR
    Channels["WhatsApp, Flow, web adapters"] --> Journey["Versioned journey and outcome contract"]
    Journey --> Core["Platform Core: goal, policy, tool, confirmation"]
    Core --> Domain["Single Commerce authorities"]
    Domain --> State[("Authoritative PostgreSQL state")]
    Domain --> Queue["Durable provider queue and reconciliation"]
    Queue --> Providers["Certified exact targets"]
    Providers --> Queue

    Journey --> Evidence["Scenario-specific release evidence"]
    Journey --> Telemetry["Durable lifecycle events and SLOs"]
    State --> Telemetry
    Queue --> Telemetry
    Telemetry --> Ops["Owned alerts, support, reconciliation"]
    Evidence --> Promotion["Profile and release gate"]
    Ops --> Promotion
    Cert["Certification and device evidence"] --> Promotion
    Privacy["Data lifecycle plan and postconditions"] --> Promotion
    Promotion --> Registry["Capability-state and claim registry"]
    Registry --> Docs["Public docs, health, handoff status"]
    Registry --> Channels
```

This adds enforcement and evidence around the existing authorities. It does not create a second state system, second tool registry, or model-controlled execution path.

## 23. Dependency-ordered system-improvement programme

| Slice | Problem class and invariant | Reuse / likely scope | Verification and observable exit | Rollout / decisions / deferral |
|---|---|---|---|---|
| SPR-00: Fail-closed privacy terminal state | **Complete:** a request cannot be `completed` without a versioned full postcondition set | Privacy/audit, migration `069`, admin UI, default-on guard | Existing completion attempts without proof stay non-terminal; append-only assessment, audit, and UI are truthful | Guard active; full deletion deferred to SPR-01 |
| SPR-01: Registered data-lifecycle fulfilment | Every retained data category registers delete, anonymize, hold, provider task, and postcondition behavior | L; privacy, domain registrations, uploads, messages/replay, identity, finance, providers | Seeded cross-domain fulfilment, crash/retry/legal-hold/provider faults; 100% terminal proof | Shadow inventory then enforced flag; compliance/operations input |
| SPR-02: Executable journey outcome registry | Every capability ID maps to named driver, state/effects/surface/provider/failure assertions | M; persona matrix/runner, fixtures, replay, typed tools | 62/62 per-ID evidence; orphan/skip/extra-write tests fail | Advisory then required; product/release decisions; no new feature scope |
| SPR-03: Runtime lifecycle and recovery instrumentation | Every registered journey emits durable correlated stages and terminal outcome | M-L; Platform observability, composition root, queues, support/finance cases | Trace continuity under restarts/faults; SLO and owned alert canaries | Shadow emit, then alert; operations/privacy input |
| SPR-04: Capability/profile truth registry | Availability is derived from code, supported profile, deployed observation, certification, and evidence | M; env, health, certification, docs generator/validator | Contradictory claims fail; conservative fallback on missing/stale data | Start docs-only; protected deployed state ingestion later |
| SPR-05: Exact-target operational closure | No capability promotes without current target/device/drill/SLO evidence | Operations/certification/process; M code plus external work | Complete applicable drills, device matrix, expiry/revocation, no unresolved critical cases | One allowlisted target at a time; product/provider/compliance/ops input |
| SPR-06: Continuous financial and provider scanners | Missing/duplicate/stuck/aged/payable divergence automatically creates owned cases and blocks effects | L; finance reconciliation, queue, alerts | Seeded scanners, escalation and recovery drills; bounded detection/convergence | Shadow scanners then payout block; finance/ops policy |
| SPR-07: Outcome-guided channel adapter extraction | All routes use one outcome/recovery contract; facade stops being an escape hatch | L incremental; WhatsApp/web/Flow adapters | Route parity, no unregistered path, lower change collision | Strangler migration; no microservice rewrite |

### Programme prioritization

| Slice | Impact / risk reduction | Dependency | Scope | Reversibility | Input required | Work type |
|---|---|---:|---:|---|---|---|
| SPR-00 | **Complete:** critical privacy truth / immediate P0 containment | First | S-M | High | Full compliance policy deferred to SPR-01 | Code, schema, policy, docs |
| SPR-01 | Critical privacy fulfilment / removes cross-domain breach class | After SPR-00 | L | Medium; deletion itself irreversible | Compliance, provider, operations | Code, schema, process, certification |
| SPR-02 | High release confidence / catches route and journey regressions | Can start after SPR-00 | M | High | Product and release definitions | Code, tests, process, docs |
| SPR-03 | High detection/recovery / makes invisible failures owned | After outcome IDs from SPR-02, can prototype earlier | M-L | High | Operations, privacy, SLO owners | Code, schema, operations |
| SPR-04 | High claims/release truth / prevents unsafe promotion | Uses SPR-02/03 evidence fields | M | High | Product, release, operations | Code, configuration, process, docs |
| SPR-05 | Critical public/provider assurance / controls external risk | SPR-03/04 preferred | M plus external drills | High via flags/revocation | Provider, compliance, operations, product | Certification, configuration, process |
| SPR-06 | Critical real-money convergence / prevents aged hidden divergence | SPR-03 and finance policy | L | Medium | Finance and operations | Code, schema, process |
| SPR-07 | Medium-long-term change safety / closes route escape hatches | SPR-02/03 contracts | L incremental | High per route | Engineering ownership | Code, architecture |

### Programme slice contracts

#### SPR-00 — Fail-closed privacy terminal state

**Status: complete on 21 July 2026.** Migration `069`, the default-on enforcement flag, append-only redacted assessments, guarded transitions, truthful admin copy, and focused tests implement this contract. Previously completed requests still require a compliance-owned remediation/backfill decision; SPR-01 remains open.

- **Problem/invariant/personas:** removes false terminal success for every privacy requester; `completed` requires a versioned complete proof set.
- **Foundations/modules:** reuse `privacy_requests`, audit logs, advisory locks, Platform data policy, and the current retention cleanup; likely own `src/privacy.ts`, admin privacy UI, a small migration, and focused tests.
- **Compatibility/migration:** preserve intake, request IDs, statuses already consumed by callers, and current cleanup. Add assessment evidence without deleting user data. Flag previously completed requests for controlled review rather than silently rewriting history.
- **Tests/fault injection:** current partial subject, empty/minimal subject, concurrent reviewers, transaction failure, replay, redaction, missing category registration, and UI truth.
- **Metric:** zero newly completed requests without complete proof; count and age of blocked/review-required requests.
- **Flag/rollback:** `PRIVACY_FULFILMENT_V2_ENFORCED`; rollback restores the review action but keeps evidence and conservative claims.
- **Docs/claims:** admin help, public privacy wording, traceability, architecture audit, and handoff update together. No completed-erasure claim.
- **Exit/deferred:** exit when false completion is impossible and visible; full deletion/anonymization/provider fulfilment is explicitly SPR-01.

#### SPR-01 — Registered data-lifecycle fulfilment

- **Problem/invariant/personas:** eliminates cross-domain privacy-handler drift for buyers/sellers; every retained category declares delete, anonymize, preserve-under-hold, provider task, and postcondition behavior.
- **Foundations/modules:** reuse Core domain registration/data policy, queues, audits, upload cleanup, NIN purge, pseudonymous retention evidence, and provider reconciliation. Likely touches identity, chat/replay, uploads, commerce, finance, support, retention, and provider adapters through registered handlers rather than one central SQL script.
- **Compatibility/migration:** introduce a versioned plan and immutable execution ledger; backfill category inventory, not sensitive values. Financial/legal records retain only approved minimized/pseudonymized fields.
- **Tests/fault injection:** full subject fixture, legal hold, partial provider success, handler crash/retry, concurrent request, restore/replay, newly registered domain with no policy, idempotency, and postcondition mismatch.
- **Metric:** terminal proof completeness, stale-PII postcondition count, fulfilment latency, retry age, provider task age, and requests breaching policy SLA.
- **Flag/rollback:** shadow planning before effect execution; enable handlers by category. Rollback stops new tasks but never reverses completed deletion or discards evidence.
- **Docs/claims:** data inventory, privacy notice, retention plan, public privacy page, operational runbook, and handoff update atomically.
- **Exit/deferred:** exit after compliance-approved E4 local drills and operations ownership; E5 external-provider deletion proof remains capability-specific.

#### SPR-02 — Executable journey outcome registry

- **Problem/invariant/personas:** eliminates file-level false coverage for every B/S/X capability; every advertised outcome has a named executable driver and explicit state/effect/surface/provider/failure assertions.
- **Foundations/modules:** reuse persona IDs, signed webhook fixtures, disposable PostgreSQL schemas, typed tools, replay envelopes, provider doubles, and TAP tests. Likely owns `scripts/persona-e2e.ts`, a versioned scenario registry, and focused runner tests.
- **Compatibility/migration:** retain current group/file index while IDs migrate; permit a temporary `advisory` state, never count it as passing executable evidence.
- **Tests/fault injection:** orphan/duplicate/skip, wrong final state, unexpected write/provider call, stale/duplicate inbound, timeout/ambiguity, denied ownership, profile mismatch, and report tampering.
- **Metric:** required IDs passing, missing/stale scenario evidence, unexpected-write rate, escaped journey regressions, and time from production defect to approved fixture.
- **Flag/rollback:** advisory CI then required CI; rollback returns to advisory reporting without deleting registry or reports.
- **Docs/claims:** generate matrix execution status and commit-bound counts; correct interim “executable evidence” wording.
- **Exit/deferred:** exit at 62/62 per-ID evidence for supported profiles; physical-device/E5 checks stay separate and linked, not simulated.

#### SPR-03 — Runtime lifecycle and recovery instrumentation

- **Problem/invariant/personas:** removes operational invisibility; every registered journey emits a durable correlated lifecycle and terminal outcome with an ownerable failure layer.
- **Foundations/modules:** reuse trace IDs, `platform_lifecycle_events`, composition root, queues, replay envelopes, quality signals, support and finance cases. Instrument shared boundaries rather than individual replies.
- **Compatibility/migration:** additive event schema/version; redacted low-cardinality codes; no execution authority moves to telemetry. Backfill is not required for historical sessions beyond optional aggregate baselines.
- **Tests/fault injection:** restart, missing stage, duplicate/late event, planner/tool/provider timeout, ambiguous result, dead letter, recovery, support handoff, redaction, alert deduplication, and high-cardinality rejection.
- **Metric:** trace completeness, stage latency p50/p95/p99, terminal outcome age, dead-letter age, failure-to-case latency, acknowledgement, and recovery convergence.
- **Flag/rollback:** shadow event emission, then dashboards, then alerts. Rollback disables emission/alert evaluation without changing commerce execution.
- **Docs/claims:** architecture/operations/SLO runbook, data-retention disclosure, capability status, and handoff update; Core telemetry becomes “operational” only after trace continuity passes.
- **Exit/deferred:** exit when all consequential journeys have >=99.9% terminal trace completeness and owned alert drills pass; vendor-specific tracing export can follow.

#### SPR-04 — Capability and deployment-profile truth registry

- **Problem/invariant/personas:** removes contradictory availability and claims for users, maintainers, release owners, and operators; missing/stale evidence can only demote capability state.
- **Foundations/modules:** reuse env validation, provider targets/certification, health, docs generator/validator, activation records, and SPR-02/03 evidence identifiers.
- **Compatibility/migration:** seed conservative entries from current docs/defaults; separate repository default from protected deployed observation. Never place secrets or tester identities in the registry.
- **Tests/fault injection:** contradictory state, missing/expired/revoked evidence, adapter present/flag off, closed-beta/public audience, stale profile, rollback, and safe public projection.
- **Metric:** contradictions per release, claims with complete provenance, evidence freshness, unknown deployed profiles, and time to demotion after revocation.
- **Flag/rollback:** docs-only validation first, protected runtime ingestion second; fallback state is always `unproven/disabled`, not the last optimistic value.
- **Docs/claims:** generate capability tables in public docs, traceability, handoff, and activation material; retain narrative explanations outside the authoritative fields.
- **Exit/deferred:** exit when current contradictions fail validation and all promoted claims are evidence-bound; public exposure of protected operational detail remains excluded.

#### SPR-05 — Exact-target operational closure

- **Problem/invariant/personas:** eliminates adapter-equals-operational reasoning for buyers, sellers, creators, and operations; each external capability needs current exact-target, device where applicable, recovery, SLO, and owner evidence.
- **Foundations/modules:** reuse certification records/gates, canary runner, health, beta allowlist, durable queues, reconciliation, profile registry, and provider playbooks.
- **Compatibility/migration:** preserve all kill switches and callback/reconciliation recovery during demotion. Record old evidence immutably but expire it for promotion.
- **Tests/fault injection:** credentials/rotation, signatures, duplicate, timeout, ambiguity, outage/recovery/rollback, device render/cancel/expiry/fallback, certification expiry, and target mismatch.
- **Metric:** certified capabilities by exact profile, evidence age, provider convergence p95/p99, unresolved critical cases, dead-letter age, incident response, and rollback time.
- **Flag/rollback:** enable one allowlisted capability/recipient with exposure caps; rollback disables its effect flag and revokes certification while recovery workers continue.
- **Docs/claims:** activation record, provider status, public capability copy, runbook, and handoff must consume SPR-04 state.
- **Exit/deferred:** exit separately per provider capability at E5; public rollout and exposure expansion remain deliberate later decisions.

#### SPR-06 — Continuous financial and provider scanners

- **Problem/invariant/personas:** eliminates silently aged financial/provider divergence affecting buyers, sellers, creators, finance, and operations; missing/duplicate/stuck/aged/payable conditions become owned cases and block unsafe release.
- **Foundations/modules:** reuse immutable ledger, reconciliation periods/cases, provider callbacks/polling, reserves, negative balances, payout/refund attempts, alerts, and lifecycle telemetry.
- **Compatibility/migration:** additive scanner checkpoints and case evidence; first runs operate shadow-only and must not mutate ledger truth. Backfill bounded lookback windows with idempotent scanner keys.
- **Tests/fault injection:** missing/duplicate event, stuck transfer/refund, stale reserve, aged negative balance, courier/merchant/creator payable mismatch, alert dedup/escalation, scanner restart, and balanced recovery.
- **Metric:** detection latency, open-case age, convergence time, unmatched event count, aged reserve/negative balance/payable differences, and payout blocks triggered/released correctly.
- **Flag/rollback:** per-scanner shadow/enforce flags; rollback stops new enforcement while existing cases and callback/recovery paths remain visible.
- **Docs/claims:** finance operations runbook, SLOs, public money boundary, architecture audit, and activation checklist.
- **Exit/deferred:** exit after repeated seeded and controlled drills with owned recovery; broader financial analytics and new monetization are deferred.

#### SPR-07 — Outcome-guided channel adapter extraction

- **Problem/invariant/personas:** removes unregistered orchestration escape hatches and reduces route regression risk across WhatsApp, Flow, and web without changing Commerce authority.
- **Foundations/modules:** reuse composition root, domain modules, outcome registry, lifecycle telemetry, existing Flow modules, flags, replay, and parity fixtures.
- **Compatibility/migration:** strangler one journey at a time; no data migration, new state store, tool registry, or microservice. Old facade remains rollback implementation during parity.
- **Tests/fault injection:** route inventory, old/new state/effect/surface parity, duplicate/late event, interruption/resume, Flow failure/fallback, provider ambiguity, profile rollback, and unregistered route rejection.
- **Metric:** registered/instrumented route percentage, files touched per journey change, merge conflicts, review time, route-specific escaped regressions, and parity failures.
- **Flag/rollback:** per-route dispatch flag with instant fallback to existing facade; remove old branch only after sustained parity and production telemetry.
- **Docs/claims:** architecture/module map and handoff update; no user-facing capability promotion from extraction alone.
- **Exit/deferred:** exit when every production route is registered and high-change routes are extracted; low-change legacy paths may remain behind the contract until justified.

Each slice updates tests, metrics, rollout/rollback, documentation, and claim state together. New marketplace features remain behind these foundations.

## 24. First recommended implementation slice

**SPR-00 — Fail-closed privacy terminal state** was the smallest complete first slice and is now implemented. It removes the P0 false-success condition while establishing the contract that terminal states require evidence.

### Proposed behavior

1. Add a versioned privacy fulfilment assessment/result record for the request.
2. Change completion so it first evaluates the registered required data categories.
3. Until SPR-01 implements all handlers, any non-empty unfulfilled category keeps the request non-terminal (`in_review` or explicit `fulfilment_blocked`) and records redacted reasons.
4. Permit `completed` only when the versioned postcondition set is complete.
5. Make the admin surface state exactly what was and was not fulfilled.
6. Keep current retention-row cleanup idempotent, but stop treating it as whole-account fulfilment.

### Acceptance gate

- A request with ordinary Neo account/conversation/commerce data cannot be marked `completed` under the current partial executor.
- A deliberately minimal subject with every required postcondition satisfied can complete once.
- Concurrent/replayed completion is idempotent.
- Audit evidence contains no PII.
- Public and admin copy never says deletion is complete without the proof record.
- Existing privacy intake remains available; no provider or user data is deleted by the migration itself.

### Scope, metrics, rollout, rollback

- **Scope:** S-M, highly reversible control-plane change; no broad data deletion yet.
- **Metric:** zero terminal requests without a complete versioned postcondition set.
- **Rollout:** deploy schema/read-only assessment, inspect results, then enable the completion guard. Backfill recent terminal requests as `review_required` evidence without silently changing user-visible state until compliance approves the remediation process.
- **Rollback:** disable the new transition guard if the admin workflow is blocked, but preserve assessment/audit records and continue conservative public wording.

This is not the entire privacy programme. It is the first reusable invariant: Neo must never declare a terminal user outcome that its authorities cannot prove.

## 25. Product, provider, compliance, and operations decisions required

| Owner | Decision |
|---|---|
| Product | Define minimum meaningful outcome and acceptable recovery for each B/S/X capability ID; select supported runtime profiles |
| Compliance/privacy | Approve data inventory, retention/legal holds, pseudonymization, provider deletion duties, request SLA, and remediation of previously completed requests |
| Operations | Assign journey/provider/finance/support alert owners, thresholds, paging channel, incident windows, and evidence retention |
| Meta/channel | Name supported device classes/versions and approve the physical-device certification matrix |
| Payment/payout | Approve accounts, funding/exposure caps, refund/payout procedures, reconciliation thresholds, and rollback authority |
| Logistics | Approve exact service area, cleanup/cancellation contract, wallet/exposure, and operator during drills |
| Identity | Approve Dojah/NIMC contract, privacy notice, lawful basis/consent, data-processing terms, and exact match policy |
| Engineering/release | Decide the protected source for deployed profile observations and make scenario/capability evidence a promotion gate |

## 26. Work deliberately deferred

- Public enablement of identity, refunds, payouts, proactive alerts/personalisation, or general courier booking.
- New seller teams, broadcasts, subscriptions, wishlists, gifts, negotiation, supplier discovery, or geospatial discovery.
- Removing web/chat fallback after only local Flow success.
- A microservice rewrite or new orchestration framework.
- Cosmetic splitting of `src/whatsapp.ts` before shared contracts make extraction enforceable.
- A larger system prompt, utterance-specific regex patches, direct model database/provider access, or model authorization.
- Full telemetry-vendor selection before durable event semantics, owners, and SLOs are defined.
- Treating untracked canary files or prose as current exact-target certification.

## 27. Contradictions and stale-documentation register

| ID | Contradiction/staleness | Sources | Risk | Required resolution |
|---|---|---|---|---|
| DOC-01 | Buyer Flow assets “unactivated” versus published/enabled closed beta | Flow plan `:3` vs `:38`; handoff `:26-27`; activation doc `:3` | Wrong operational assumption | Per-asset generated state table |
| DOC-02 | Rich buyer Flow “unpublished/default-off” versus current activation | Architecture audit `:30`; traceability `:25`; handoff `:27` | Continuation and claim drift | Mark dated historical rows or generate from registry |
| DOC-03 | Physical-device checklist entirely unchecked despite one recorded INIT canary | Persona matrix `:108-121`; handoff `:27` | Under/overgeneralized device confidence | Record check-specific evidence, leave others open |
| DOC-04 | 614/633/648/652 test counts across current docs | Handoff and persona matrix | Misleading freshness, noisy maintenance | Commit-bound generated verification summary |
| DOC-05 | Public payout wording says sandbox/no live adapter while Paystack adapter is implemented/selected but disabled | Public documentation source vs handoff/activation | Confuses implementation with operation | “Adapter implemented; transfer disabled/uncertified” |
| DOC-06 | Core said to own correlated telemetry although persistence is unwired in runtime | Handoff vs source search | Overstates operations maturity | Distinguish contract from emitted/monitored capability |
| DOC-07 | Persona runner claims per-capability executable evidence but maps capability ranges to files | Matrix wording vs runner | False release assurance | Scenario registry and corrected interim wording |

## 28. Complete evidence appendix

### Primary documents reviewed

- `AGENTS.md`
- `README.md`
- `docs/NEO_SPEC.md`
- `docs/ARCHITECTURE.md`
- `docs/audits/neo-conversational-commerce-architecture-audit.md`
- `docs/NEO_ASSISTANT_ARCHITECTURE_PLAN.md`
- `docs/NEO_PLATFORM_EXTRACTION_PLAN.md`
- `docs/NEO_WHATSAPP_FLOWS_PLAN.md`
- `docs/NEO_RETENTION_PLAN.md`
- `docs/NEO_OUTCOME_MESSAGING.md`
- `docs/NEO_PRODUCTION_BETA_ACTIVATION.md`
- `docs/DEPLOY_COOLIFY.md`
- `docs/PROVIDER_CERTIFICATION.md`
- `docs/NEO_PERSONA_E2E_TEST_MATRIX.md`
- `docs/audits/documentation-traceability.md`

### High-value source evidence

| Area | Evidence |
|---|---|
| Platform runtime wiring | `src/provider-runtime.ts:461-506`, `src/platform/domain-module.ts`, `src/platform/domain-queue.ts:42-59`, `src/commerce-conversation-domain.ts` |
| Confirmation and transactions | `src/pending-actions.ts:244-315`, `src/orders.ts:395-469,580-687` |
| Flow and profiles | `src/buyer-checkout-flow.ts`, `src/whatsapp-flow-endpoint.ts`, `src/whatsapp.ts:4631-4787,10420-10435`, `src/env.ts:234-324` |
| Assistant contracts/replay | `src/conversation-policy.ts`, `src/conversation-plan.ts`, `src/conversation-response.ts`, `src/conversation-replay-runtime.ts`, `src/commerce-conversation-observability.ts:6-28` |
| Privacy P0 | `src/privacy.ts:100-142`, `src/saved-intents.ts:274-285`, `src/documentation.ts:458,489-491` |
| Telemetry gap | `src/observability.ts:35-90`, `src/platform/domain-observability.ts:13-34,135-149`; no production recorder call found |
| Persona evidence gap | `scripts/persona-e2e.ts:21-143,154-212,215-235`, `docs/NEO_PERSONA_E2E_TEST_MATRIX.md:123-148` |
| Support/operations | `src/support.ts:119-210,285-327`, `src/conversation-quality-operations.ts:49-193` |
| Finance convergence | `src/finance/reconciliation.ts:100-208,250-304`, architecture audit `:558-564` |
| Provider gating | `src/dev-server.ts:60-76,213-221`, `docs/PROVIDER_CERTIFICATION.md:37-80,188-230` |

### Baseline and worktree evidence

- Branch: `main`.
- Commit: `b879a86346a35d703120a9996fad1705b41c7418`.
- Tracked diff was empty before this audit.
- Pre-existing untracked `tmp/` contained Sendbox-related canary JSON files; they were not opened as authoritative proof, modified, staged, or deleted.
- Other worktrees under `neo-app-aq6-worktrees/` were left untouched.

### Verification results

```text
npm run typecheck
PASS

npm run docs:check
PASS — 25 pages, 38 requested topics, 17 Mermaid diagrams,
758 internal links, 13 OpenAPI operations across 12 paths

npm run ai:benchmark:baseline
PASS — 12/12 scored turns, zero unintended writes

npm run persona:e2e:list
PASS — 62 manifest IDs, 8 groups, 37 evidence files

npm test
PASS — 652 tests, 652 passed, 0 failed, 0 skipped
```

### Evidence limitations

- No E5 status was independently established.
- The documented production/closed-beta state may be accurate, but it was not verified against the running deployment, secret configuration, provider dashboards, physical WhatsApp client, or certification database.
- The current dependency graph was stale/noisy for exact paths; source and tests were used for conclusions.
- Absence findings were checked by repository search, but dynamic external logging/monitoring configured outside this repository remains unprovable locally.

## 29. Final production and claims verdict

Neo's deterministic core is credible and should be preserved. The next phase should not be another list of isolated conversation fixes. It should enforce terminal outcome proof, bind every advertised capability to executable release evidence, emit durable lifecycle traces with owned recovery, and generate capability claims from flags plus reviewed operational evidence.

Until SPR-00 and SPR-01 close privacy fulfilment, Neo must not imply completed erasure. Until SPR-02 and SPR-03 close scenario evidence and production telemetry, a green suite must not be treated as proof that every journey works for users. Until SPR-04 through SPR-06 close capability truth, exact-target drills, and continuous convergence, public-beta and general real-money claims remain unsafe.

**Final verdict:** locally robust, systemically promising, suitable for carefully bounded closed-beta use on explicitly proven paths, but not yet genuinely reliable as a public, operationally monitored, real-money commerce system.
