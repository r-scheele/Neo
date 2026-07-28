# Neo Systemic Product Reliability and Assistant Quality Audit

## 1. Executive conclusion

**Readiness conclusion: `Closed beta`.**

Neo has a strong deterministic commerce core. The model interprets language and proposes bounded plans; authenticated application state, database records, policies, confirmation tokens, transactions, queues, and provider callbacks remain authoritative for identity, catalogue facts, inventory, money, fulfilment, support, and privacy. The current source contains meaningful concurrency, replay, duplicate, stale-confirmation, recovery, and ownership controls.

SPR-01 through SPR-10 now have executable repository slices: registered privacy fulfilment, 62 exact journey drivers, durable lifecycle traces, signed exact-target promotion evidence, strict operational-closure evaluation, convergence scanners, one capability registry, complete tool operational contracts, outcome funnels, and the first channel-adapter strangler extraction.

That is still not enough to call Neo public-production ready. The current worktree has not run the protected staging qualification, the promotion workflow is not connected to a deploy API, the protected production environment and signing inputs are not configured here, and current exact-target provider, case, drill and physical-device evidence is incomplete. The narrow conclusion remains `Closed beta`: repository controls fail closed, but code and local tests cannot substitute for current external operational evidence.

## 2. Scope, evidence limits, and audit state

### Audit identity

- Audit date: 28 July 2026.
- Repository: `/Users/Abdul/Desktop/code/neo-app`.
- Branch and audited HEAD: `main` at `e006fe6cd7449683460c1b280e960d5774ef13d3`.
- Runtime stack found in source: TypeScript/Node.js, PostgreSQL, durable inbox/outbox workers, Meta WhatsApp/Flows, OpenAI Responses API planning, provider adapters, and protected web/admin ceremonies.
- Method: source and tests outrank documents; implementation was split into bounded SPR ownership areas and integrated through the current composition roots.
- Change boundary: implementation, migrations, tests, scripts, workflow and documentation were changed; no external provider or deployment state was mutated.

### Pre-existing worktree state

The worktree was already dirty. Modified files included `.env.example`, `AGENTS.md`, `README.md`, deployment/Flow/handbook documents, `package.json`, `src/dev-server.ts`, `src/openapi.ts`, and `test/web.test.ts`. Untracked files included `docs/WHATSAPP_STAGING_E2E.md`, both staging E2E scripts, `docs/Neo User Journey.docx`, and `tmp/`. Those changes were inspected where relevant and preserved. They are not evidence that the staging gate is committed, deployed, or exercised.

### Evidence hierarchy and limits

Conclusions use, in order: current composition/source; migrations; tests; environment/flags/adapters; queue and recovery behaviour; recorded protected runtime evidence; current product/operations documents; generated graphs.

The audit did not:

- call an AI or external provider;
- run the new staging E2E;
- mutate a provider, production database, WhatsApp Flow, order, payment, refund, shipment, payout, or support case;
- deploy, commit, push, or open a pull request;
- independently inspect production dashboards, secrets, physical devices, or provider consoles.

Consequently, live claims without protected repository evidence are recorded as `Not proved`. Recorded results in handoff documents describe their stated release and date; they do not certify the current dirty worktree.

## 3. Architecture and authority map

### Primary message path

```text
Meta webhook
  → signature and payload validation
  → durable inbox idempotency
  → authenticated user and conversation resolution
  → deterministic native/Flow/support/greeting route OR bounded OpenAI planner
  → trusted context assembly from durable conversation state
  → strict structured-plan parsing, normalization, policy, and tool allowlist
  → deterministic reads/actions with actor, subject, state, and ownership checks
  → transactional domain transition and audit evidence
  → durable ordered outbox
  → provider attempt with timeout/retry classification
  → callback or reconciliation
  → authoritative terminal state
  → grounded user-visible reply
```

Primary evidence: `src/whatsapp.ts` (`ingestWhatsAppWebhook`, `processWhatsAppInboxEvent`, `createOpenAiConversationPlanner`, `openAiConversationPlannerPayload`), `src/commerce-conversation-domain.ts`, `src/commerce-conversation-tools.ts`, `src/conversation-policy.ts`, `src/conversation-state.ts`, `src/outbox.ts`, `src/workers.ts`, and migrations `050`–`064`.

### Alternative paths

| Path | Authority and recovery |
|---|---|
| Interactive messages | Signed/stable action payloads route to deterministic handlers; stale or invalid actions fail without broadening model authority. |
| WhatsApp Flow | Signed/versioned sessions in migration `068`; `INIT` compatibility is narrow; `data_exchange` and `BACK` remain strict; completion stages reviewed state rather than claiming payment/order success. |
| Provider callbacks | Signature, reference, amount/currency/state checks and inbox idempotency precede payment, refund, or delivery transitions. Provider evidence—not model text or uploaded receipts—is authoritative. |
| Background jobs | Durable inbox/outbox records, leases, attempts, retry/dead-letter classification, ordering, recency suppression, and reconciliation control effects. |
| Protected web ceremonies | Authentication/session checks, merchant/subject binding, HMAC review tokens, and final revalidation protect identity, payout, publication, acceptance, and admin actions. |
| Human support | Routine cases run in parallel; typed order subjects pause only that subject; mandatory risk/legal/security/system holds pause the conversation until assigned admin release. |

### Authority boundary

The application—not the model—owns identity, merchant/seller scope, products, inventory, prices, cart and order contents, delivery eligibility, payment/refund/payout state, verification, support authority, and privacy state. The planner can classify a goal, extract tentative constraints, choose from enumerated tools, and propose response structure. It cannot name arbitrary SQL, URLs, actors, tenants, prices, or provider outcomes.

Evidence:

- `src/whatsapp.ts:openAiConversationPlannerPayload` uses a strict JSON schema with enumerated intents, state paths, goal types, and tool names.
- `src/whatsapp.ts:createOpenAiConversationPlanner` parses and normalizes model output; `processWhatsAppInboxEvent` catches planner failure and uses a zero-action recovery plan.
- `src/platform/domain-tools.ts` rejects unknown tools/dependencies/cycles; `src/commerce-conversation-domain.ts` binds actual read/action handlers.
- `src/conversation-policy.ts` and the domain handlers re-check authority and state.
- Consequential paths use pending actions, current digests/checkpoints, HMACs, advisory locks, transactions, unique constraints, and provider evidence.

No material path was found where free-form model text directly writes commercial state. This is a strong architectural property, but it does not remove the operational and verification gaps below.

## 4. Capability reality ledger

The compact columns below preserve the required distinctions. “Evidence” combines happy-path and recovery proof; “missing” identifies the narrowest absent proof.

| Capability and promise | Entry; authority; model role | Deterministic responsibility, confirmation, data/effects | Providers, flags, evidence | Status; missing proof |
|---|---|---|---|---|
| Buyer discovery/refinement | WhatsApp text/category/product referrals; catalogue DB; model extracts tentative goal/constraints | Search, facets, ranking, corrections, category switches, references, and no-stock copy are backend-owned; read-only | OpenAI planner plus catalogue; dialogue policy default-on; benchmark and WhatsApp/PostgreSQL tests | `Closed-beta evidenced`; public journey SLO and per-scenario staging evidence missing |
| Comparison/detail | Interactive/Flow offers; current products/variants/reviews/inventory | Stable IDs, 2–3 comparison, seller/trust copy, image safety, and price/stock revalidation | Meta interactive/Flow; unit and PostgreSQL paths | `Closed-beta evidenced`; device matrix and exact-current target evidence incomplete |
| Cart mutation/reorder | WhatsApp tools/actions; buyer-owned cart | Actor/cart/store scope, current variants, inventory checks, idempotent subject actions; no model totals | `carts`, `cart_items`, inventory ledger; retention reorder flag for reorder | Core cart `Locally verified`; reorder `Deployed but disabled` unless profile enables it |
| Unified checkout review | Cart `Checkout`; signed `buyer_checkout@1` Flow | Address, quote, transfer method and review stage; digest-bound `Pay Now`; edit invalidates superseded authorization | Meta Flow `1566653258396261`; `068`; checkout flag; recorded closed-beta publication/deployment | `Closed-beta evidenced`; automated staging runner unexecuted and device confirmation incomplete |
| Order/payment initiation | `Pay Now`; DB/order/payment authority | Current digest and inventory revalidation; transaction creates awaiting-payment order, reservation, and provider command | Payment adapter/outbox/callback; tests for duplicates and stale actions | `Locally verified`; general real-money and exact-target payment certification `Not proved` |
| Payment confirmation | Signed callback/reconciliation; provider evidence | Reference/amount/currency/order checks; atomic payment then order confirmation; duplicate convergence | Paystack/Flutterwave adapters, inbox/outbox, finance ledger | Test-mode protected evidence only; `Blocked` for general public money without certification |
| Tracking/delivery/review | Order action or owned-item text; order/shipment/courier DB | Buyer ownership, item/reference disambiguation, milestones, read-only tracking, 1–5 review actions | Courier callbacks, native WhatsApp, tests | `Locally verified`; end-to-end exact-target delivery lifecycle `Not proved` |
| Cancellation/return/refund | Order remedies and private return intake | Eligibility/state checks, bound confirmation, private evidence, support/operations outcome, callback authority | Disputes/private uploads/refund adapter; refund flag and certification | Return intake `Locally verified`; general provider refund `Blocked` |
| Seller entry/onboarding | `Sell on Neo`; seller workspace state | Resumable setup; identity/payout stays in protected ceremony | WhatsApp + protected web; identity/provider flags | `Locally verified`; exact identity target and broad device evidence incomplete |
| Product draft/publication | WhatsApp/web draft → review | Draft save is zero-publish; current product/version/checkpoint/HMAC-bound confirmation creates catalogue/inventory | `products`, variants, images, inventory; tests | `Locally verified`; live catalogue propagation/certification separate |
| Seller order fulfilment | Notification/list/detail → exact accept/prep/dispatch | Ownership/status/version checks; two-stage acceptance; courier effects only after confirmation | Orders, shipments, outbox, tests | `Locally verified`; exact-target courier lifecycle and operational recovery incomplete |
| Seller customer follow-up | Approved template preview | Exact recipient/message/reason/opt-out review; current nonce/HMAC; one outbox command only after confirm | Notification provider/outbox; tests | `Locally verified`; exact template/target certification missing |
| Meta catalogue import | `Connect shop`; Meta authorization; merchant connection DB | Server exchange, WABA/business/catalogue checks, locked zero-write preview, digest-bound draft import, remote-first revoke | Migration `073`, Meta Graph; default-off `SELLER_CATALOG_IMPORT_ENABLED` | `Deployed but disabled`; live auth/import, rotation/revocation drill and exact-target certification missing |
| Creator earnings/payout | WhatsApp earnings/payout status then protected handoff | Ledger-derived totals/status; identity/bank ceremony and transfer remain protected and callback/reconciliation-owned | Finance ledger, payout adapter, transfer flag | Read `Locally verified`; real transfer `Blocked` |
| Support | Human request or risk trigger | Durable case/transcript; scope-specific pause; assigned admin releases mandatory hold | Migration `072`, support/admin tests | `Locally verified`; automatic high-risk/repeated-failure escalation and external staff delivery incomplete |
| Privacy request | Verified phone → confirmation → admin fulfilment | One open request; admin-only review; registered local deletion/anonymisation, exact legal holds, provider evidence and postconditions; false completion remains impossible | Migrations `069`/`074`; execution kill switch; privacy/web/retention tests | Local executor `Locally verified`; destructive execution default off and external provider tasks block without reviewed evidence |
| Retention/reorder/alerts/personalisation | Post-purchase and saved intent surfaces | Purpose consent, opt-out, outbox schedule, deterministic personalisation, deletion gate | Migrations `066`/`067`; six default-off flags | Foundations `Implemented`; unsafe profiles remain `Deployed but disabled` |
| Operations/admin | Protected dashboards and ceremonies | Role checks, audit logs, provider certification, lifecycle traces, convergence cases, queue/reconciliation/support/privacy controls | Web/admin, finance reconciliation, provider certification and scanner tests | Registered scanners `Locally verified`; external alert delivery and exact-target drills incomplete |
| Provider certification | Operator plan/record/revoke | Exact environment/capability/adapter/credential/callback match; immutable evidence; expiry/revocation | `src/provider-certification.ts`, `scripts/provider-certification.ts`, `docs/PROVIDER_CERTIFICATION.md` | Framework `Locally verified`; several live targets `Not proved` |
| WhatsApp staging qualification | Protected runner against isolated real Meta staging | Reject production IDs/hosts, inspect Flow, drive public encrypted Flow, wait real reply, assert zero money/effects, sign exact target/provenance envelope | v2 runner/verifier, adversarial tests and read-only promotion authorization workflow | Repository gate `Locally verified`; protected environment, qualification run, artifact and deploy dependency missing |

## 5. Claims-versus-reality ledger

| Claim and source | Supporting evidence | Limiting or contradictory evidence | Narrow accurate wording | Gap type |
|---|---|---|---|---|
| “Complete buyer and seller journeys” — journey/handoff | 62 exact scenario drivers now resolve named state/effect/surface/failure/recovery evidence | Exact-target provider/device evidence remains incomplete | “Documented buyer/seller routes have exact local outcome evidence; selected paths have closed-beta evidence.” | Certification |
| “Privacy fulfilment guard complete” — handoff/audit | `reviewPrivacyRequest` runs versioned registered tasks and blocks false completion | Destructive execution is default off; external provider work requires reviewed evidence or exact hold | “Registered local fulfilment is implemented behind a kill switch; external completion remains evidence-gated.” | Operations/external evidence |
| “Production deployment is healthy” — deployment/handoff | Recorded deployment/health and selected canaries | Health proves process reachability, not every journey or recovery drill | “The recorded release was healthy; public outcome reliability remains unproved.” | Claims/verification |
| “Buyer checkout Flow published and enabled” — Flow plan | Exact Flow IDs and structural publication evidence are recorded | Publication is not device qualification or provider certification | “The Flow is published inside the closed-beta boundary; complete exact-target qualification remains open.” | Certification |
| “Mandatory staging E2E gate” — staging doc | Runner checks strong isolation; signed v2 evidence binds the full trusted target and provenance; authorization workflow defaults to hold | It is unexecuted and not connected to a repository-defined deploy API | “Promotion authorization is implemented; no release is qualified until the protected workflow consumes a real passing artifact.” | External process/evidence |
| “Provider certification gate” — provider docs | Runtime exact-target certification model, expiry, revocation and tests exist | Required reviewed observations remain absent for multiple capabilities | “Certification machinery exists; only each recorded exact target may be claimed certified.” | External evidence |
| “AI quality baseline passes 12/12” — handoff | Deterministic isolated benchmark exists | Twelve cases and broad TAP counts do not prove all named user outcomes | “The current benchmark covers twelve representative turns; it is not exhaustive journey evidence.” | Evaluation |
| “Conversational platform extraction complete” — architecture/handoff | Typed platform contracts, persistence, policy, queue bindings, replay and lifecycle emission are real | Large channel facades remain; privacy is the first route adapter only | “Core contracts and lifecycle instrumentation are implemented; route extraction remains incremental.” | Architecture |
| “Retention foundations implemented” — retention plan | Consent, saved intent, outbox and metrics foundations exist | Six flags default off; deletion, target certification and reconciliation gates block risky lanes | “Foundations are implemented behind guarded profiles; this is not a public capability claim.” | Flag/configuration |
| “Meta catalogue import deployed” — handoff | Migration/runtime/web/WhatsApp code exists | Default-off; live auth/import/revocation/device/certification absent | “Deployed disabled code exists; production authorization is not proved.” | Flag/certification |

`Implemented ≠ enabled ≠ deployed ≠ exercised end to end ≠ provider certified ≠ safe for public production`.

## 6. Audit workstream conclusions

| Workstream | Evidence-led conclusion |
|---|---|
| A. Context/state | Durable goals, references, checkpoints, outcomes and bounded planning context are systematic. Corrections, “any price”, category/product switches, greetings, support interruption, and resume have deterministic handlers/tests. Current tenant is structurally represented but production is one Neo tenant; broad multi-tenant SaaS isolation is `Not proved`. |
| B. Structured decisions | The OpenAI planner uses strict schema/enums and backend normalization/policy. Malformed output falls to safe recovery. There is no separate schema-repair pass, so repair cannot broaden authority. Schema/prompt/model/usage are replayed. |
| C. Tools/policy/budgets | Unknown tools and dependencies fail closed. Every registered tool now has one operational contract for schema, authorization, confirmation, idempotency, timeout, retry, safe error, telemetry and recovery, validated before execution. |
| D. State machines/idempotency | Commerce transitions bind actor, subject, state, current values and evidence, with transactions/advisory locks/unique constraints. Provider callbacks are authoritative. Privacy completes only when every registered local/provider/hold postcondition is proved. |
| E. Retrieval/grounding | Product facts come from current relational search/filter/ranking and are revalidated before effects. Semantic retrieval is not required for this catalogue contract; its absence is not itself a defect. Stable references and negative/correction cases are covered, but per-journey evaluation remains incomplete. |
| F. Model routing/fallback | Timeout/rate-limit/malformed output converges to safe state-preserving recovery; deterministic native paths bypass the planner. Contract/health/budget routing and cached-token cost accounting are implemented as advisory metadata; no second model is enabled until qualified. |
| G. Security/privacy/tenancy | Authorization, ownership, private-upload controls, callback verification, redaction, confirmation binding and registered privacy fulfilment are strong. Prompt injection cannot obtain tools or write authority. Public multi-tenant evidence remains absent. |
| H. Providers/queues/finance | Durable commands, attempts, callbacks, reconciliation, certification, journals and registered convergence scanners are systematic. General money/provider paths remain flag/certification gated. Catalogue convergence is registered and guarded; provider status polling remains an explicit manual-remediation gap. |
| I. Observability/cost | Durable redacted lifecycle events now correlate conversation and queue outcomes. Replay captures cached/uncached tokens and latency; cost can be joined to completion, failure and abandonment. External alert delivery and production baselines remain unproved. |
| J. Evaluation/release | PostgreSQL, replay, benchmark, adversarial, web and provider-gate tests are extensive. Every persona ID has an exact executable driver and promotion evidence is signed/exact-target bound. Staging remains unexecuted and external exact-target evidence incomplete. |

## 7. Complete journey traces

| Journey | Authority, model, writes/effects and confirmation | Failure ownership and recovery | Evidence and readiness |
|---|---|---|---|
| 1. Discovery → delivery/review/support | Model interprets discovery only; catalogue/cart/order/payment/shipment DB and provider callbacks own facts. Checkout completion stages a cart/pending action; `Pay Now` is digest-bound; payment callback confirms order; delivery callback enables review/support. | Planner failure preserves state; stock/price changes renew review; payment/logistics ambiguity stays pending and reconciles; support is available. | `src/whatsapp.ts`, commerce/payment/logistics tests, migration `068`; locally strong, selected checkout closed-beta, full exact-target chain `Not proved`. |
| 2. Interrupted checkout → resume | Durable session/cart/pending action owns state. Greetings and unrelated support do not erase valid work. Edit/retry reopens staged Flow values and invalidates superseded authorization. | Stale digest/state rejects confirmation and re-renders current review; definitive Flow rejection keeps cart and offers resume/help. | WhatsApp and checkout tests; locally verified, device/staging chain incomplete. |
| 3. Seller onboarding → publication | Seller/merchant/workspace DB owns identity and draft. Planner may identify intent; protected identity/payout ceremonies remain web/provider-owned. Publication requires current nonce/HMAC and exact review; draft save writes no public catalogue. | Stale/tampered/free-text confirmation is zero-publish; verification/provider outage remains protected and resumable. | Seller workflow/web tests, migration `070`; locally verified, external identity/catalogue proof incomplete. |
| 4. Seller order → earnings | Paid order and seller ownership are authoritative. List/detail precedes exact acceptance; preparation/dispatch transitions validate state/version; delivery/capture journals drive earnings. | Duplicate/stale actions converge or reject; courier ambiguity remains pending/reconciled; support/admin can intervene. | Seller journey tests, finance ledger tests; exact-target courier and payout lifecycle `Not proved`. |
| 5. Meta catalogue connect/import/disconnect | Owner-bound connection and encrypted credential; Meta authorization establishes business/WABA/catalogue scope. Preview is zero-write; current digest confirmation creates unpublished drafts. Remote access revocation must succeed before local credential clear. | Shared merchant lock cancels superseded previews; auth/preview/import are idempotent; revocation failure preserves local connection for retry. | Migration `073`, seller catalogue source/tests; `Deployed but disabled`, no live drill/certification. |
| 6. Creator earnings/payout | Financial journals own commission and transfer state. WhatsApp shows totals/status; protected verification/execution handles account and payout. | Critical reconciliation cases block payout; provider ambiguity remains reconciling. | Finance/payout tests; read path local, real transfer `Blocked`. |
| 7. Return/refund | Order ownership/status and policy own eligibility. Return intake captures issue/claim/private evidence; refund action is confirmation/provider-evidence bound. | Private files are not echoed; case/support owner handles non-automated outcome; pending provider outcome reconciles. | Migration `071`, dispute/refund/upload tests; intake local, general provider refund certification absent. |
| 8. Privacy request | Verified user/phone and privacy tables own request. Confirmation creates one request. Admin “complete” runs the versioned registry under an independent destructive-execution switch. | Local handlers delete/anonymise and prove postconditions; upload failure resumes; external providers block until reviewed evidence; exact legal holds are append-only and release reopens the affected task; historical completions are remediated. | `src/privacy.ts`, `src/privacy-fulfilment.ts`, migrations `069`/`074`, privacy tests; local executor verified, external evidence still required. |
| 9. Model/WhatsApp/payment/logistics degradation | Planner errors use zero-action recovery; outbox retries transient provider failures; dead-lettered WhatsApp replies do not block later safe conversation replies; payment/logistics stay provider-pending until evidence. | Recency supersedes delayed same-conversation replies; cross-conversation notifications are exempt; definitive Flow rejection queues bound fallback; ambiguous effects reconcile. | Planner/outbox/Flow/payment/logistics tests; local evidence strong, exact-target outage/recovery drills incomplete. |
| 10. Duplicate/delayed/reordered/ambiguous events | Inbox IDs, action digests/nonces, unique constraints, order/payment keys, queue ordering, provider references and domain state control convergence. | Replays return existing result or no-op; stale confirmations reject; delayed replies supersede; callbacks converge; unknown external effects remain reconciling. | Concurrency, outbox, payment, Flow, payout and PostgreSQL tests; public operational SLO/alert evidence absent. |

## 8. Findings ordered by severity and dependency

### SPR-01 — Cross-domain privacy fulfilment

- Severity: High
- Confidence: High
- Status: Implemented locally; destructive execution default off and external provider completion remains evidence-gated
- Affected journeys: Privacy, retention, support, every actor with stored data.
- Requirement: A request may become completed only after policy-aware deletion/anonymisation, legal-hold handling, provider fulfilment and postconditions for every retained category.
- Current behaviour: `neo-privacy-fulfilment-v3` registers identity, conversation, private-upload, commerce, provider and retention handlers. It durably plans idempotent tasks, anonymises or deletes local records, scrubs waitlist/closed-beta identity, durable inbox/outbox payloads and subject-linked audit snapshots, verifies category postconditions, preserves exact scoped legal holds, emits redacted correlated lifecycle evidence, and blocks provider categories until reviewed evidence exists. Duplicate provider review is idempotent. The completion guard cannot be disabled; destructive execution has a separate default-off switch.
- Exact evidence: `src/privacy.ts`; `src/privacy-fulfilment.ts`; migrations `069` and `074`; `test/privacy-fulfilment.test.ts`; retention and web privacy regressions.
- Failure scenario: A real user asks for erasure; Neo can accept and assess the request but cannot complete it, so retention-dependent capabilities cannot safely promote.
- User or business impact: Regulatory/contractual request remains unresolved; risky retention and personalisation lanes stay blocked.
- Root cause: No registered data-lifecycle contract per owning domain and no legal-hold/provider task orchestration.
- Systemic remediation: Build a versioned domain registry for inventory, retain/delete/anonymise/hold/provider action/postcondition; execute it durably and record redacted append-only evidence.
- Required tests and evaluations: Seed every domain; crash/retry; concurrent request; legal hold; provider timeout/duplicate; postcondition failure; historical completion remediation.
- Observability and success metrics: Category completion/blocked age, handler latency, retry count, provider task convergence, zero false terminal states.
- Rollout boundary: Shadow inventory first; enforce on test users; no proactive retention activation until complete.
- Rollback: Disable destructive execution while preserving assessment and non-terminal guard; never revert to false completion.
- Dependencies: Compliance retention/legal-hold decisions; provider deletion/export capabilities; operations ownership.
- Deferred work: Data portability/export and public self-service UX beyond the deletion contract.

### SPR-02 — Executable named journey outcome evidence

- Severity: High
- Confidence: High
- Status: Implemented locally
- Affected journeys: All buyer, seller, creator, support, admin and recovery journeys.
- Requirement: Every promised journey ID must execute a named driver with deterministic assertions for authoritative state, allowed effects, visible surface, failure and recovery.
- Current behaviour: `neo-persona-e2e-v2` has one validated executable contract per B01–B30, S01–S20 and X01–X12. Each driver resolves exact named evidence and returns the required authority, state, effects, surface, provider, failure and recovery assertion families. Duplicate IDs, orphan IDs, incomplete contracts and unapproved skips fail the gate.
- Exact evidence: `scripts/persona-e2e.ts`; `test/persona/`; `test/persona-registry.test.ts`; `docs/NEO_PERSONA_E2E_TEST_MATRIX.md`.
- Failure scenario: One journey silently loses its CTA, state transition or recovery while an unrelated test in the mapped file keeps the persona count green.
- User or business impact: Release claims can outrun actual route and outcome coverage.
- Root cause: Coverage inventory and executable scenario registry are conflated.
- Systemic remediation: Create a versioned scenario registry mapping each ID to exact driver, fixture, expected state/effects/surface/provider/failure assertions.
- Required tests and evaluations: Reject orphan IDs, duplicate IDs, missing assertions, unapproved skips and unexpected writes; require 62/62 named results.
- Observability and success metrics: Per-ID pass/fail, first failing layer, runtime, approved skip count, provider-evidence status.
- Rollout boundary: Advisory report first, then required local/CI gate; no live providers.
- Rollback: Return gate to advisory without deleting scenario evidence.
- Dependencies: Product owners approve terminal outcomes and recovery contracts.
- Deferred work: Expanding beyond current supported journeys.

### SPR-03 — Durable correlated lifecycle telemetry

- Severity: High
- Confidence: High
- Status: Implemented locally
- Affected journeys: All model, tool, commerce, queue, provider, support and privacy paths.
- Requirement: One correlation chain must durably record requested, validated, executed, queued, attempted, reconciled, completed/blocked/failed and user-visible outcome.
- Current behaviour: WhatsApp composition-root, privacy fulfilment and durable inbox/outbox processing emit one redacted, idempotent trace through requested, validated, executed, queued, claimed, attempted, retried/reconciled and completed/blocked/failed/user-visible states. Scenario, conversation, session, privacy-request and execution references are correlation identifiers rather than copied customer content.
- Exact evidence: `src/platform/domain-observability.ts`; `src/whatsapp.ts`; `src/privacy.ts`; `src/privacy-fulfilment.ts`; `src/durable-queue.ts`; migrations `064` and `075`; lifecycle tests.
- Failure scenario: An order journey stalls between tool execution and provider delivery; operators cannot identify the first failed layer, owner, affected actor, or unseen user outcome from one durable trace.
- User or business impact: Slow detection/recovery, unowned failures, weak SLOs and inability to prove user-visible reliability.
- Root cause: Observability contracts were extracted without composition-root emission and operational consumers.
- Systemic remediation: Emit durable lifecycle events at the composition root and queue/provider/reconciliation boundaries using redacted correlation IDs and scenario IDs.
- Required tests and evaluations: Restart/fault continuity, duplicate emission idempotency, redaction, cross-conversation notification, stale reply, and terminal outcome completeness.
- Observability and success metrics: Trace completeness, time-to-detect, time-to-owner, time-to-converge, invisible-failure count, SLO breach alerts.
- Rollout boundary: Shadow emission, validate volume/redaction, then alerts.
- Rollback: Stop consumers/alerts while retaining append-only events.
- Dependencies: SPR-02 scenario IDs; operations owners and SLOs.
- Deferred work: Full vendor-specific distributed tracing.

### SPR-04 — Trusted exact-target staging promotion attestation

- Severity: High
- Confidence: High
- Status: Implemented in repository; protected environment and deploy-chain activation remain external release work
- Affected journeys: WhatsApp checkout qualification, release promotion, rollback.
- Requirement: Promotion must consume provenance-protected evidence bound to the exact immutable candidate, staging endpoint/database, Meta WABA/phone/Flow asset, provider environment/adapters/credential versions and test runner.
- Current behaviour: The v2 evidence envelope is strict-schema, Ed25519 signed and pinned to an independently trusted key. It binds the exact commit/image, endpoint/database, provider environment, Meta WABA/phone/Flow and Flow asset, each provider/adapter/credential/callback target, runner source and GitHub provenance. A protected manual staging workflow checks the exact commit/release/image tuple, refuses production Meta IDs, executes the real runner and issues only the fixed signed artifact. The deployed `/health` response supplies the independently checked image digest. The separate manual-dispatch promotion authorization workflow is read-only, consumes only that fixed artifact name, reconstructs source hashes, and defaults to a deliberate hold. It has no deploy or provider credentials.
- Exact evidence: `src/release-qualification.ts`; staging runner/verifier; `.github/workflows/staging-whatsapp-qualification.yml`; `.github/workflows/production-promotion.yml`; release-qualification and workflow tests; `docs/WHATSAPP_STAGING_E2E.md`.
- Failure scenario: A handcrafted or copied less-than-24-hour JSON file with the same release and true booleans passes verification even though no qualifying run occurred or the Meta/provider target changed.
- User or business impact: An unqualified release can be promoted while the release process reports a passing end-to-end gate.
- Root cause: Evidence generation and evidence trust are in the same untrusted local boundary; the schema omits target-binding verification.
- Systemic remediation: Issue evidence from a trusted CI/attestation boundary; strict-schema validate it; bind candidate commit/image digest, runner version, endpoint, database/staging identity, Flow asset digest, WABA/phone/Flow IDs, provider target/adapter/credential labels, timestamps and run URL; verify signature/provenance in promotion.
- Required tests and evaluations: Handcrafted artifact, unknown fields, changed endpoint/asset/ID/credential, replay, expiry, signature/key rotation, partial run, failed run, and promotion integration.
- Observability and success metrics: Attested run ID, immutable artifact digest, verified target tuple, rejection reason, promotion audit record, zero unsigned promotions.
- Rollout boundary: Keep advisory until trusted issuer and deploy integration exist; continue refusing production targets.
- Rollback: Disable promotion consumption, not isolation checks; require manual reviewed hold.
- Dependencies: CI/deployment ownership, non-secret target labels, artifact signing/attestation decision.
- Deferred work: Broader full-order money-moving staging journey.

### SPR-05 — Exact-target operational closure remains incomplete

- Severity: High
- Confidence: High
- Status: Evidence gate implemented; current exact-target evidence incomplete
- Affected journeys: WhatsApp/Flow, payment, refund, logistics, identity, storage, Meta catalogue, payout.
- Requirement: Each enabled capability must have current exact environment/provider/adapter/credential/callback evidence for duplicate, timeout, ambiguity, reconciliation, outage, recovery, rotation and rollback, plus device evidence where relevant.
- Current behaviour: A strict evaluator requires all eight capability entries, exact target and reviewed applicable drill evidence, current closed-beta approval, both financial and operations case sources, no unresolved critical case, and Android/iOS physical-device evidence where applicable. `/health/providers` exposes only the redacted decision and fails closed when protected evidence is absent. Current production qualification remains false because the external evidence described below was not supplied or exercised.
- Exact evidence: `src/operational-closure.ts`; `src/operational-closure-runtime.ts`; `test/operational-closure*.test.ts`; `docs/OPERATIONAL_CLOSURE.md`; provider certification source.
- Failure scenario: A healthy deployment accepts an initial provider request but fails on duplicate callback, ambiguous timeout, credential rotation or rollback.
- User or business impact: Dead-ended checkout/fulfilment, misleading status, unowned external effects or unsafe money movement.
- Root cause: Operational drills and target evidence lag implemented adapters and deployed code.
- Systemic remediation: Complete one capability/target at a time using reviewed evidence, expiry/revocation, owned cases and protected activation records.
- Required tests and evaluations: Exact applicable twelve/eight-check drills, device matrix, callback routing/signature, duplicate, timeout, ambiguity, recovery, rotation and rollback.
- Observability and success metrics: Certification validity, drill age, unresolved critical cases, convergence time, callback lag, dead-letter age.
- Rollout boundary: One allowlisted target; closed beta; no general real money until target is certified.
- Rollback: Kill switch, revoke certification, preserve callbacks/polling/reconciliation, restore only a still-certified target.
- Dependencies: Provider/compliance/operations/product approval and safe canary fixtures.
- Deferred work: Public availability and multi-region operations.

### SPR-06 — Continuous financial and provider convergence

- Severity: High
- Confidence: Medium
- Status: Implemented for registered effects, including catalogue import; protected schedule activation and provider polling remediation remain external
- Affected journeys: Payment, refund, payout, delivery, catalogue, provider commands.
- Requirement: Missing, duplicate, stuck, aged or divergent effects must be detected continuously, create an owned case and block dependent effects.
- Current behaviour: The read-first idempotent scanner detects aged/dead-letter commands, missing callbacks, duplicate envelopes, partial effects, stale reservations, financial divergence and failed/aged/count-divergent catalogue imports. It maintains one owned case per exact scope, records append-only evidence, reports scan freshness/maximum age, supports shadow/blocking/recovery, and payment, refund, shipment, payout and catalogue-import boundaries recheck only their dependent effect immediately before invocation. A protected scheduled workflow can run four times per hour without provider credentials. Provider status polling remains an explicit manual-remediation gap rather than claimed automation.
- Exact evidence: migration `076`; `src/operations/convergence-scanner.ts`; `scripts/operations-convergence-scan.ts`; `.github/workflows/operations-convergence.yml`; guarded payment/refund/shipment/payout/catalogue call sites; scanner and workflow tests.
- Failure scenario: Provider and ledger diverge between manual reconciliations; no critical case exists yet, so dependent operations lack a current blocking signal.
- User or business impact: Delayed incident detection and potential incorrect availability/settlement decisions after real-money activation.
- Root cause: Reconciliation primitives exist without scheduled detection, ownership SLA and cross-provider scan registry.
- Systemic remediation: Add read-first idempotent scanners producing durable cases/alerts; block only explicitly dependent effects; reconcile to terminal evidence.
- Required tests and evaluations: Aged command, missing callback, duplicate provider event, negative balance, stale reservation, partial success, scanner restart and recovery.
- Observability and success metrics: Scan freshness, oldest unresolved age, time-to-case, time-to-owner, convergence time, false-positive rate.
- Rollout boundary: Shadow scanners before blocking; enable per capability.
- Rollback: Disable new blocking while retaining cases and reconciliation.
- Dependencies: SPR-03 telemetry; finance/operations thresholds.
- Deferred work: Automated remediation where provider contracts do not support it safely.

### SPR-07 — Conservative capability and deployment truth registry

- Severity: Medium
- Confidence: High
- Status: Implemented locally
- Affected journeys: All public claims, flags, health, release and support decisions.
- Requirement: Availability must derive from one conservative registry combining code support, profile/flag state, deployment observation, evidence and exact-target certification.
- Current behaviour: `neo-capability-registry-v1` combines code support, profile-specific flags, immutable deployment observations, exact scenario evidence and provider certifications. Unknown profiles, stale or missing evidence, and contradictions fail closed. `/health` exposes the redacted snapshot, and the public capability table is generated and validated from the same registry.
- Exact evidence: `src/capabilities.ts`; `src/capability-runtime.ts`; `src/dev-server.ts`; capability tests; `src/documentation.ts`; documentation validation script.
- Failure scenario: One document says “complete” while the flag is off or certification has expired.
- User or business impact: Unsafe promotion, incorrect support guidance and misleading claims.
- Root cause: Narrative state is manually synchronized.
- Systemic remediation: Introduce a read-only capability/profile truth registry and generate/validate docs and protected status from it.
- Required tests and evaluations: Contradiction, stale certification, missing flag, unknown profile, conservative fallback, claims snapshot.
- Observability and success metrics: Contradiction count and age; unsupported enabled-capability count.
- Rollout boundary: Docs validation first; no runtime effects.
- Rollback: Revert generated display while retaining conservative runtime gates.
- Dependencies: SPR-02/03 evidence identifiers and release ownership.
- Deferred work: Public status page.

### SPR-08 — Tool operational contracts and AI routing/cost attribution are partial

- Severity: Medium
- Confidence: High
- Status: Implemented as metadata/advisory control; no unqualified second provider enabled
- Affected journeys: All planner-mediated reads/actions and cost/availability management.
- Requirement: Inspectable per-tool schemas, authorization, state, timeout, retry, idempotency, safe error, telemetry and recovery; compatible model degradation; outcome cost attribution.
- Current behaviour: Every registered conversation tool has one inspectable operational contract covering input/result schema, authorization, confirmation, idempotency, timeout, retry, safe error, telemetry and recovery. Plan compilation validates the contract before execution. Compatible routing is health/contract/budget aware but remains advisory until another route is qualified. Replay records cached tokens, and redacted reports join usage/cost to lifecycle outcomes.
- Exact evidence: `src/commerce-conversation-tool-operations.ts`; `src/conversation-plan.ts`; `src/ai-operations.ts`; replay/WhatsApp usage parsing; operational-contract and AI-operations tests.
- Failure scenario: A handler’s retry/error behaviour changes without the registry or release checks detecting incompatibility; model outage always degrades to the generic safe path; cost spikes cannot be tied to outcomes.
- User or business impact: Bounded reliability, maintainability and cost-control weakness.
- Root cause: Semantic registry, operational execution policy and outcome telemetry are separate.
- Systemic remediation: Extend or join existing registries with versioned input/result validators and execution policy metadata; add compatible routing only where measured; attribute model/provider costs through lifecycle outcomes.
- Required tests and evaluations: Contract completeness, invalid args, incompatible fallback, budget exhaustion, cached-token parsing, outcome cost joins.
- Observability and success metrics: Contract coverage, fallback success, tool error rate, cost per discovery/order/abandonment.
- Rollout boundary: Metadata/advisory validation first; no immediate provider change.
- Rollback: Ignore new metadata while retaining existing deterministic policies.
- Dependencies: SPR-03 lifecycle telemetry.
- Deferred work: Multi-provider routing until a second model is actually qualified.

### SPR-09 — End-to-end user usefulness funnels

- Severity: Medium
- Confidence: High
- Status: Implemented observe-only
- Affected journeys: Discovery, checkout, seller work, returns, support and resume.
- Requirement: Deterministic correctness plus journey completion, recovery, abandonment and user-visible failure metrics.
- Current behaviour: Redacted lifecycle observations produce per-scenario completion, blocked/failed/abandoned outcomes, invisible failures, recovery attempts/success, turns-to-outcome, support handoff, no-result recovery and first-failure layer. Deterministic threshold evaluation is available but is not promoted to a release requirement without reviewed production baselines.
- Exact evidence: `src/outcome-funnels.ts`; `test/outcome-funnels.test.ts`; SPR-02 registry and SPR-03 lifecycle evidence.
- Failure scenario: All state assertions pass while buyers abandon after confusing or missing recovery UI.
- User or business impact: Product may be technically safe but practically unsuccessful.
- Root cause: Evaluation emphasizes components and representative turns rather than outcome funnels.
- Systemic remediation: Join SPR-02 scenario contracts and SPR-03 events into redacted outcome funnels with deterministic correctness gates and bounded subjective grading.
- Required tests and evaluations: Golden/recovery conversations, Nigerian English, ambiguity, interruptions, first-failure layer, zero unintended writes.
- Observability and success metrics: Completion, abandonment, recovery success, turns-to-outcome, support handoff, no-result recovery.
- Rollout boundary: Observe before setting thresholds.
- Rollback: Remove thresholds, retain raw redacted evidence.
- Dependencies: SPR-02 and SPR-03.
- Deferred work: Experimentation/personalisation optimization.

### SPR-10 — Outcome-guided channel adapter extraction

- Severity: Medium
- Confidence: Medium
- Status: Three strangler slices and shared outcome contract implemented; broader facade extraction remains incremental
- Affected journeys: WhatsApp, Flow, web fallback, provider callbacks.
- Requirement: Route-specific adapters should share explicit outcome/recovery contracts without one file owning most orchestration.
- Current behaviour: Privacy, support and buyer order-remedy WhatsApp routes now delegate to versioned channel-neutral adapters sharing one validated contract for actions, input, allowed effects, maximum writes, visible outcome and recovery. Current and legacy privacy adapters have parity across review, recorded, status, empty, cancel and invalid outcomes; support adapters have parity for case-opened and continue-with-Neo outcomes; order-remedy adapters have parity across reference/access recovery, ineligibility, exact review, cancellation, refund-request and stale/invalid confirmation outcomes. The order-remedy contract distinguishes zero-write rejection, one pending-action write, one pending-action invalidation and the exact authorized cancellation/refund effect while domain transactions retain authority. Runtime switches can route back without schema or data migration. Other high-change routes remain in the facades and must follow the same one-route-at-a-time pattern.
- Exact evidence: `src/channel-outcome.ts`; `src/privacy-channel-adapter.ts`; `src/support-channel-adapter.ts`; `src/order-remedy-channel-adapter.ts`; route integration in `src/whatsapp.ts`; adapter parity and WhatsApp order-remedy tests.
- Failure scenario: A new recovery rule is added to one branch but omitted from a parallel Flow/web/native route.
- User or business impact: Regression and review risk, slower safe changes.
- Root cause: Incremental extraction stopped at core contracts while route orchestration remained centralized.
- Systemic remediation: After outcome/telemetry contracts exist, extract one high-change journey adapter at a time behind parity tests.
- Required tests and evaluations: Route parity, no unregistered path, unchanged effects, recovery equivalence.
- Observability and success metrics: Changed-file collision, route parity coverage, escaped-path count.
- Rollout boundary: Strangler extraction; no service rewrite.
- Rollback: Route back to existing facade.
- Dependencies: SPR-02/03.
- Deferred work: Microservices or framework replacement.

## 9. Failure matrix

| Failure | Classification / retry bound | User response and preserved state | Owner/observability/coverage |
|---|---|---|---|
| Hallucinated tool name | Contract violation; no retry broadening | Safe clarification/recovery; no write | Policy/platform; tests reject unknown tools |
| Valid tool, invalid arguments | Validation/domain error; normally non-retryable until new input | Grounded error; state preserved | Tool/domain owner; one validated operational contract per registered tool |
| Unauthorized tool | Authorization failure; non-retryable | No effect; safe denial/support | Domain/security; ownership tests |
| Tool from invalid state | State-transition/stale-action failure | Current state/review re-rendered | Domain owner; stale tests |
| Malformed/plain-text model output | Planner parse/schema failure; provider attempts max three for retryable HTTP, not authority repair | Zero-action recovery; active state preserved | AI runtime/replay; parser/fallback tests |
| Repeated equivalent tool calls | Plan normalization/idempotency | Existing/no-op result | Policy/domain; replay/duplicate tests |
| Circular goals | Policy/workflow contract failure | Safe menu or resume valid goal | Conversation owner; platform cycle/workflow tests |
| Stale retrieval/removed product | Revalidation failure | Renewed detail/no-stock; cart/order not created | Catalogue/commerce; stock/price tests |
| Changed price/stock | Stale digest/version | New review required | Commerce; checkout/publication tests |
| Duplicate order/payment init | Stable pending-action/idempotency key + transaction uniqueness | Existing result, one effect | Commerce/payment; concurrency tests |
| Duplicate webhook | Inbox/provider reference idempotency | No duplicate transition/notification | Provider/domain; callback tests |
| Payment pending indefinitely | Ambiguous/pending external state | Never claim paid; tracking/support | Payment/reconciliation; registered age detector and owned case, protected schedule not yet activated |
| Model abort/timeout/rate limit | Transient planner failure, bounded request/retry | Safe state-preserving retry prompt | AI runtime; fallback tests; no backup model |
| WhatsApp rejection/timeout | Definitive vs transient provider error; queue retry bound | Bound fallback or later safe reply; no false delivery | Outbox/Meta; local tests, exact-target drills incomplete |
| Flow launch/version/screen/data error | Contract error; only narrow `INIT` compatibility | Resume checkout/help or strict rejection; staged state preserved | Flow runtime; regression tests/device proof incomplete |
| Queue retry/dead letter | Retryable/terminal classification with bounded attempts | Consequential queues preserve ordering; conversation replies can progress safely | Worker/outbox; scanner tests and protected schedule, operational SLO evidence incomplete |
| Database conflict | Transaction/lock/unique conflict | Retry or reload current authoritative review | Domain/DB; PostgreSQL concurrency tests |
| Partial external success | Ambiguous/reconciling | No duplicate command or false success | Provider/reconciliation; exact-target drills incomplete |
| Delayed reply after conversation moved | Superseded same-conversation response | No stale message sent; current state retained | Outbox recency; tests |
| Silent evaluation regression | Release-evidence failure | No direct user response | Release owner; exact 62-driver persona gate plus benchmark |
| Missing certification evidence | Runtime capability gate | Effect blocked; reads/recovery remain | Operations/provider certification; deterministic tests |
| Forged staging artifact | Signature/provenance/target mismatch; non-retryable until trusted rerun | Promotion authorization fails closed | Release owner; issuer/verifier forgery, replay and target-mutation regressions |
| Privacy handler/provider failure | Non-terminal fulfilment block | Exact blocked categories; request remains open | Privacy/compliance/operations; containment tests |

## 10. Root-cause clusters

| Root cause | Findings generated | Systemic eliminator |
|---|---|---|
| Outcome evidence is weaker than capability claims | SPR-02, SPR-04, SPR-05, SPR-07, SPR-09 | Executable outcome registry plus attested exact-target release evidence |
| Runtime lifecycle ownership is incomplete | SPR-03, SPR-06, SPR-08, SPR-09 | Durable correlated lifecycle events, scanners, owned SLO alerts and cost joins |
| Data/provider lifecycles are only partially closed | SPR-01, SPR-05, SPR-06 | Registered domain fulfilment/reconciliation contracts and exact-target drills |
| Operational contracts are fragmented | SPR-07, SPR-08, SPR-10 | Conservative capability registry and outcome-guided adapter contracts |

The dominant risk is not model authority leakage. The current deterministic authority boundary is strong. The dominant risk is claiming an outcome from component implementation or broad tests without durable per-journey, per-target evidence and continuous operational ownership.

## 11. Maturity scorecard

Scale: 0 absent, 1 ad hoc, 2 partially systematic, 3 systematic and locally verified, 4 operationally evidenced and exact-target certified.

| Area | Score | Evidence and limit |
|---|---:|---|
| Context and goal state | 3 | Durable goals/references/checkpoints/recovery and tests; full production outcome telemetry absent |
| Structured model decisions | 3 | Strict Responses schema, normalization, bounded fallback/replay |
| Tool contracts and policy | 3 | One validated operational schema/policy contract per registered tool; production outcome evidence remains external |
| Commerce state machines | 3 | Transactions, locks, evidence and PostgreSQL tests; not all exact targets qualified |
| Confirmations/idempotency | 3 | Digest/nonce/HMAC/state binding and duplicate tests |
| Retrieval/grounding | 3 | Authoritative catalogue facts and revalidation; exhaustive outcome eval absent |
| Fallback/recovery | 3 | Safe planner/Flow/outbox recovery locally verified; live drill set incomplete |
| Tenancy/security | 3 | Strong actor/merchant/subject ownership; one production tenant and no broad SaaS proof |
| Privacy fulfilment | 3 | Registered local handlers, tasks, holds and postconditions verified; provider completion and activation remain externally evidenced |
| Provider lifecycle convergence | 3 | Durable machinery, scheduled exact-effect scanners and guards including catalogue verified; protected activation, exact-target drills and provider polling remediation remain |
| Observability | 3 | Durable composition/queue lifecycle traces and usefulness funnels verified; external alert service not claimed |
| Cost attribution | 3 | Cached-token-aware usage and outcome cost joins implemented; production baselines absent |
| Evaluations | 3 | Exact 62-driver registry, extensive suite and benchmark; live staging/device evidence absent |
| Deployment/certification | 2 | Healthy deployment/closed-beta evidence and certification framework; public exact-target proof missing |
| Operational readiness | 2 | Local gates, scanners and runbooks exist; staging, protected workflow configuration and exact-target closure remain external gaps |

Do not average away SPR-01, SPR-04, SPR-05 or SPR-06. A numerical average cannot promote privacy, money or provider effects.

## 12. Dependency-ordered implementation slices

| Slice | Objective and findings | Ownership/prerequisites | Acceptance, evidence, rollout/rollback |
|---|---|---|---|
| SPR-01 | Registered cross-domain privacy fulfilment; closes SPR-01 | Privacy + each domain owner; compliance/legal-hold/provider decisions | All seeded categories converge or truthfully block under crash/retry/hold/provider faults; shadow inventory then enforced; destructive executor kill switch preserves guard |
| SPR-02 | Executable journey outcome registry; closes SPR-02 | Test/replay/persona + product outcome owners | 62/62 named drivers with state/effects/surface/failure assertions; advisory then required; revert gate to advisory |
| SPR-03 | Runtime lifecycle and recovery instrumentation; closes SPR-03 and enables SPR-06/08/09 | Platform composition root, queue/provider/reconciliation; scenario IDs | Durable trace continuity and redaction under faults/restarts; shadow emit then alert; disable consumers, retain events |
| SPR-04 | Trusted staging promotion attestation; closes SPR-04 | CI/release/deployment + staging operators | Forgery/replay/target-change tests fail; signed artifact binds exact candidate/target and deploy consumes it; advisory then mandatory; manual hold rollback |
| SPR-05 | Exact-target operational closure; closes SPR-05 | Provider/product/compliance/operations | Reviewed applicable drills/device evidence, valid certification, no critical cases; one allowlisted target; revoke/kill-switch rollback |
| SPR-06 | Continuous financial/provider scanners; closes SPR-06 | Finance, queue, provider and operations; SPR-03 | Seeded aged/divergent/partial effects open owned cases and block only dependent effects; shadow then blocking; disable block, retain cases |
| SPR-07 | Capability/profile truth registry; closes SPR-07 | Env/health/certification/docs/release | Contradictions and unsupported enablement fail; docs-only first; conservative fallback |
| SPR-08 | Operational tool contracts, routing and cost joins; closes SPR-08/09 | Tool registry, AI runtime, telemetry; SPR-03 | Contract completeness, compatible fallback and cost-per-outcome reports; metadata/advisory first |
| SPR-09 | Outcome-guided adapter extraction; closes SPR-10 | WhatsApp/web/Flow owners; SPR-02/03 | One route at a time passes parity/no-extra-write/recovery tests; route-switch rollback |

Every Critical/High finding is included in SPR-01 through SPR-06. No giant rewrite or new business domain is required.

## 13. Verification and certification gaps

### Checks run for this audit

- `npm run docs:check` — passed: 25 public pages, 38 requested topics, 17 public Mermaid diagrams, 758 public internal links, 13 OpenAPI operations across 12 paths, 17 canonical repository files, 19 repository Mermaid diagrams, and 75 repository links.
- `git diff --check` — passed with no whitespace errors.
- `npm run typecheck` — passed with no TypeScript errors.
- `npm test` — passed: 825 PostgreSQL tests, zero failures, zero skips.
- `npm run persona:e2e -- --report-dir tmp/persona-spr-01-10-final-v3` — passed: 62/62 exact scenario drivers.
- `npm run ai:benchmark:baseline` — passed: 12/12 scored turns, zero unintended writes.
- `npm audit --audit-level=high` — passed: zero vulnerabilities.

### Checks deliberately not run

- Live OpenAI smoke tests: audit boundary forbids live AI.
- `npm run e2e:staging:whatsapp`: contacts real Meta and staging infrastructure; explicitly forbidden and currently unconfigured/unexecuted.
- Provider canaries/certification/Flow publication: external mutation or protected operation.
- Deployment, physical-device canary, payment, refund, logistics, identity, storage, payout or catalogue actions.

### Current certification gaps

- The current dirty-worktree release has no protected staging E2E artifact.
- The protected staging issuer, runner/proof verifier and promotion authorization workflow exist in this worktree with focused tests, but are not in the audited HEAD, configured with protected environment reviewers/secrets, connected to an actual immutable deploy dependency, or exercised against staging.
- Physical-device checkout rendering after the latest compatibility changes is incomplete.
- Meta catalogue authorization/import/disconnect and credential rotation/revocation are unproved.
- General payment/refund/logistics/payout exact-target certification and recovery evidence are incomplete.
- A healthy `/health` or `/ready` response is not outcome or provider certification.

## 14. Recommended next slice

**Configure and execute SPR-04’s protected staging issuer, then complete SPR-05’s protected exact-target evidence without changing application authority.**

The currently scoped repository-side SPR-01 through SPR-09 slices and three SPR-10 strangler slices are implemented, but no local code change can manufacture current production drills, device observations, clear owned-case snapshots, a signed staging run, protected GitHub environment reviewers, or a real immutable deploy dependency. Configure those protected boundaries one target at a time, keep promotion consumption on manual hold until reviewed, and let `/health/providers` remain unqualified whenever any item is missing, stale, failed or mismatched. Continue SPR-10 only as bounded route extractions, not as a prerequisite facade rewrite.

## 15. Deferred work

- Public availability, general live money, broad catalogue import and non-allowlisted provider writes.
- New Finance, Healthcare or other non-Commerce platform domains.
- Multi-region/active-active architecture.
- Multi-provider AI routing before a compatible candidate is measured.
- Semantic/vector retrieval without evidence that structured catalogue retrieval is insufficient.
- Microservice or framework rewrites.
- New retention/personalisation features before privacy and target gates close.
- Full-order money-moving staging automation; the immediate requirement is trustworthy evidence for the existing zero-money qualification.

## 16. Exact evidence index and final completeness pass

### Primary documents

- `AGENTS.md`
- `README.md`
- `docs/handbook/README.md`
- `docs/handbook/01-what-neo-is.md` through `06-reliability-safety-operations.md`
- `docs/handbook/08-capability-status-and-roadmap.md`
- `docs/NEO_USER_JOURNEY.md`
- `docs/NEO_SPEC.md`
- `docs/NEO_WHATSAPP_FLOWS_PLAN.md`
- `docs/NEO_OUTCOME_MESSAGING.md`
- `docs/DEPLOY_COOLIFY.md`
- `docs/NEO_RETENTION_PLAN.md`
- `docs/PROVIDER_CERTIFICATION.md`
- `docs/NEO_PERSONA_E2E_TEST_MATRIX.md`
- `docs/WHATSAPP_STAGING_E2E.md` (untracked worktree evidence)

### Architecture, AI and conversation

- `src/whatsapp.ts`: webhook ingestion, runtime routing, planner construction, strict schema, safe planner fallback, Flow/native handlers, outbox response composition.
- `src/commerce-conversation-domain.ts`: composition-root registration and concrete read/action adapters.
- `src/commerce-conversation-tools.ts`: `neo-conversation-tools-v23`.
- `src/platform/domain-tools.ts`: tool registration/compilation validation.
- `src/conversation-state.ts`, `conversation-policy.ts`, `conversation-plan.ts`, `conversation-response.ts`, `conversation-reference.ts`, `conversation-shadow.ts`.
- `src/conversation-replay.ts`, `conversation-replay-runtime.ts`, `conversation-review.ts`, `conversation-quality-operations.ts`.

### Commerce, safety and providers

- Buyer/seller/catalogue/cart/order/payment/refund/logistics/payout/support/private-upload modules under `src/`.
- `src/privacy.ts`, `src/privacy-fulfilment.ts`, and migrations `069`/`074`.
- `src/finance/ledger.ts` and `src/finance/reconciliation.ts`.
- `src/outbox.ts`, `src/workers.ts`, provider adapters and certification source.
- Migrations `050`–`076`, especially `062`–`064` and `068`–`076`.

### Observability, evaluation and release

- `src/platform/domain-observability.ts`, `src/commerce-conversation-observability.ts`, `src/outcome-funnels.ts`, `src/observability.ts`.
- `src/capabilities.ts`, `src/commerce-conversation-tool-operations.ts`, `src/ai-operations.ts`, `src/channel-outcome.ts`, `src/privacy-channel-adapter.ts`, `src/support-channel-adapter.ts`, and `src/order-remedy-channel-adapter.ts`.
- `scripts/persona-e2e.ts`, `test/persona/`, assistant benchmark/replay/quality/provider scripts and corresponding tests.
- `src/release-qualification.ts`, `scripts/staging-whatsapp-e2e.ts`, `scripts/verify-staging-e2e-evidence.ts`, `.github/workflows/staging-whatsapp-qualification.yml`, and `.github/workflows/production-promotion.yml`.
- `src/operational-closure.ts`, `src/operations/convergence-scanner.ts`, the operations scan script, and `.github/workflows/operations-convergence.yml`.
- PostgreSQL integration, WhatsApp, web, finance, provider, support, privacy, Flow, replay, authorization and concurrency tests under `test/`.
- `.github/workflows/ci.yml`, `package.json`, `.env.example`, `src/env.ts`, health/readiness/OpenAPI source.

### Completeness pass

- All ten audit workstreams are covered.
- All ten required journeys are traced through authority, effects, confirmation, recovery, tests and external-evidence limits.
- The failure matrix covers every failure class requested by the audit brief.
- Every material conclusion names source, symbol, migration, test family or protected document evidence.
- Implementation, enablement, deployment, E2E exercise, exact-target certification and public readiness are kept separate.
- Every High finding appears in a dependency-ordered slice.
- The maturity scale is 0–4 and no average hides a blocker.
- Implementation, tests, migrations, local scripts, a read-only authorization workflow and documentation were changed.
- No live AI/provider call, Flow publication/change, deployment, provider mutation or money movement occurred.

Final verdict: **Neo is suitable only for its guarded `Closed beta` boundary on the evidence currently available. It is not `Public-production ready`.**
