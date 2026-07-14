# Neo Codex Phase Prompts

Use this file as the Codex entrypoint for Neo implementation. Codex should read the source docs, detect the next incomplete phase or micro-phase from the repository, plan first, implement only that slice, then run the relevant checks.

Paths below are relative to this file's directory.

## Universal prefix for every Codex prompt

You are working on Neo, a WhatsApp-native AI Commerce OS for Nigeria/Africa.

Before doing anything:
1. Read this file, `NEO_CODEX_PHASE_PROMPTS.md`.
2. Read `NEO_SPEC.md` for product and engineering requirements.
3. Read `NEO_PHASED_IMPLEMENTATION_PLAN.md` for the phase order, micro-phases, testing gates, and acceptance criteria.
4. Read `deep-research-report.md` for market, trust, payment, logistics, and localisation context.
5. Inspect the repository structure.
6. Identify the existing stack, test framework, database layer, API style, frontend framework, and conventions.
7. Determine the next incomplete phase or micro-phase from real repo state: code, schema/migrations, tests, routes, UI, and docs. Do not infer completion from a checklist alone.
8. If the next step is ambiguous, choose the earliest incomplete micro-phase in `NEO_PHASED_IMPLEMENTATION_PLAN.md`, state the assumption, and continue.
9. Do not build a mobile app.
10. Do not skip tests.
11. Do not hardcode secrets.
12. Build production-ready provider boundaries. Use local/test provider doubles only for automated tests, local development, or a clearly documented live-provider gap; production must reject those fallbacks.
13. Preserve existing app behaviour unless the phase requires changing it.
14. If the selected phase has buyer, seller, admin, support, trust, or growth UI, run the UI reference workflow before production implementation: update/generate image references in `assets/ui-references/`, update/generate Toolcraft code in `neo-ui-reference/`, verify the Toolcraft reference, then use that generated code as the UI source for the parent app slice.
15. Do not treat Toolcraft wiring as completing the product phase. The production phase is complete only after the relevant route/service/schema/tests are implemented in the parent Neo app.
16. First produce an implementation plan with the selected phase/micro-phase, evidence that it is next, files to change, data model changes, services, endpoints, UI reference work, production UI changes, and tests.
17. After the plan, implement only the selected phase or micro-phase.
18. Run relevant tests and report results.

## Single-entry prompt — Continue next implementation phase

Use this when you want Codex to continue Neo without manually selecting a phase:

```text
Continue Neo from `docs/NEO_CODEX_PHASE_PROMPTS.md`.

Follow the universal prefix in that file.

Your job:
1. Read the full Neo docs bundle:
   - `docs/NEO_CODEX_PHASE_PROMPTS.md`
   - `docs/NEO_SPEC.md`
   - `docs/NEO_PHASED_IMPLEMENTATION_PLAN.md`
   - `docs/deep-research-report.md`
2. Inspect the repository state.
3. Compare the implementation against `docs/NEO_PHASED_IMPLEMENTATION_PLAN.md` in order.
4. Pick the earliest incomplete micro-phase. If all micro-phases in a phase are complete, pick that phase's phase-level test. If everything is complete, run final system validation.
5. State the chosen phase or micro-phase and the repo evidence that made it next.
6. If the slice includes UI, update/generate the relevant `assets/ui-references/` board and `neo-ui-reference/` Toolcraft code before parent-app implementation.
7. Produce an implementation plan for that slice only, including the Toolcraft reference source and the parent-app production changes.
8. Implement only that slice.
9. Run relevant tests and report commands and results.
10. Stop after that slice and name the next recommended micro-phase.
```

## Phase 0 prompt — Repository foundation

Use this prompt:

```text
You are implementing Phase 0 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: prepare the repository foundation so all future Neo work is safe, testable, and consistent.

Do not build product features yet. Do not build mobile app.

First, inspect the codebase and produce an implementation plan covering:
- current stack and architecture
- existing test/lint/typecheck commands
- where docs should live
- env/config approach
- how to add typed env validation
- shared domain conventions
- provider configuration strategy for production adapters and local/test provider doubles
- files you will create or modify
- tests you will add

After the plan, implement:
- architecture notes
- `.env.example`
- typed env validation
- local/test provider fallback flags that production rejects
- shared enums/constants for roles, order statuses, payment statuses, shipment statuses, dispute statuses
- money/currency helpers
- order reference helper
- timestamp/audit helper if appropriate

Testing required:
- run existing tests
- run lint/typecheck if available
- add unit tests for env validation, enum validation, money formatting, and order reference generation
- document any pre-existing failing tests separately

Acceptance criteria:
- repo structure and commands are documented
- env errors are clear
- local/test provider fallbacks can be enabled explicitly
- shared domain constants exist
- tests pass or pre-existing failures are clearly documented
```

## Phase 1 prompt — Commerce core backend

```text
You are implementing Phase 1 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: build the durable commerce backend that becomes Neo's source of truth.

Do not build mobile app. Do not overbuild frontend. Build production-ready provider boundaries; use local/test provider doubles only where a live provider is not yet safely wired.

First produce an implementation plan covering:
- database/schema changes
- migrations
- domain services
- API endpoints
- audit logging
- provider abstractions
- idempotency strategy
- tests
- files to change
- risk areas

Then implement the phase in micro-phases:
1. users, merchants, stores, addresses
2. catalogue, variants, inventory ledger
3. carts, orders, order items, order status service
4. payment model, payment provider interface, local/test payment provider double, payment webhook idempotency
5. shipment model, logistics provider interface, local/test logistics provider double, tracking webhook idempotency

Required tests:
- unit tests for status transitions, inventory math, totals, payment transitions
- integration tests for merchant/store creation
- integration tests for product/variant creation
- integration tests for order creation
- integration tests for test-provider payment webhook idempotency
- integration tests for shipment quote/create/tracking
- phase-level backend E2E test:
  create buyer -> create merchant/store -> create product -> create order -> initiate payment -> confirm payment via test-provider webhook -> create shipment -> receive tracking update -> complete order

Acceptance criteria:
- all core objects exist
- invalid status transitions are blocked
- stock cannot go negative
- payment webhook is idempotent
- shipment webhook is idempotent
- every critical transition is audited
```

## Phase 2 prompt — WhatsApp channel and conversation engine

```text
You are implementing Phase 2 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: make WhatsApp the primary buyer and seller interface.

Do not build mobile app. Use the WhatsApp provider contract with a local/test provider double for automated tests.

First produce an implementation plan covering:
- WhatsApp adapter interface
- webhook endpoints
- message persistence
- session state
- widget-first WhatsApp UX: buttons, lists, CTA URL buttons, and Flows before plain text when choices are bounded
- user identification by phone number
- buyer vs seller routing
- seller onboarding conversation
- product creation conversation
- buyer search/recommendation conversation
- order creation and payment instruction conversation
- tests and fixtures
- files to change

Then implement:
1. WhatsApp provider interface with production adapter shape and local/test provider double
2. inbound webhook persistence
3. outbound message service
4. chat sessions and message events
5. basic intent router
6. seller registration through WhatsApp
7. product creation through WhatsApp, using a deterministic local/test AI draft provider only if live AI is not configured
8. buyer product discovery through WhatsApp
9. WhatsApp order creation and payment instruction
10. payment confirmation notification after provider webhook, with a test provider webhook in automated tests

Required tests:
- contract test for WhatsApp provider
- contract test for outbound interactive button/list payloads
- integration test for inbound webhook
- integration test for outbound messages
- session state tests
- E2E seller registration through the test WhatsApp provider
- E2E seller product publishing through the test WhatsApp provider
- E2E buyer search/order/payment confirmation through the test WhatsApp provider

Acceptance criteria:
- seller can register without app download
- seller can publish product through WhatsApp
- buyer can discover products through WhatsApp
- buyer can create order through WhatsApp
- payment confirmation updates backend and WhatsApp thread
- unpublished/out-of-stock products are never recommended
```

## Phase 3 prompt — Web buyer surfaces

```text
You are implementing Phase 3 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: build lightweight buyer web fallback pages opened from WhatsApp.

Do not build a consumer mobile app. These pages should be mobile-first web pages.

Before parent-app implementation, use the UI reference workflow:
- update or reuse the relevant imagegen boards in `assets/ui-references/`
- update or reuse the generated Toolcraft reference in `neo-ui-reference/`
- for Phase 3.4, start from the dispute intake/status reference already generated there
- port the selected layout, copy, trust states, and component structure into the normal server-rendered Node app

First produce an implementation plan covering:
- routes/pages
- data loading
- API usage
- Toolcraft reference page/state used as UI source
- UI components
- trust signals
- responsive behaviour
- access control
- tests
- files to change

Then implement:
1. public store catalogue page
2. product detail page
3. checkout page
4. pay-by-transfer/payment instruction page if separate
5. order tracking page
6. dispute/return evidence page

UX requirements:
- mobile-first
- warm, practical, Nigerian commerce tone
- clear seller verification
- clear payment status
- clear delivery estimate
- clear return terms
- "Continue in WhatsApp" where useful

Required tests:
- component tests for core pages
- integration tests for page data
- E2E product link -> checkout -> test payment provider -> tracking -> dispute
- permission test so buyers cannot view/modify another buyer's order
- responsive/manual QA notes

Acceptance criteria:
- buyer can open a product link from WhatsApp
- buyer can checkout on web
- buyer can track order
- buyer can raise dispute
- all pages are mobile-friendly and trust-focused
```

## Phase 4 prompt — Seller web dashboard

```text
You are implementing Phase 4 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: build optional seller web dashboard for power tasks. Sellers can still use WhatsApp; the dashboard is not mandatory for MVP use.

Do not build mobile app.

Before parent-app implementation, use the UI reference workflow for dashboard screens:
- create or update the seller-dashboard image reference board in `assets/ui-references/`
- create or update the seller-dashboard Toolcraft reference in `neo-ui-reference/`
- port the selected shell, navigation, dense tables/forms, empty states, and support paths into the production seller web surface

First produce an implementation plan covering:
- seller dashboard routes/layout
- Toolcraft dashboard reference page/state used as UI source
- first-party auth and merchant ownership checks; do not add Clerk
- WhatsApp-phone OTP/magic-link account claim flow for sellers
- onboarding checklist
- catalogue studio
- order inbox
- payout ledger
- CRM/follow-ups
- API endpoints
- tests
- files to change

Then implement:
1. seller dashboard shell
2. onboarding checklist with verification, WhatsApp, catalogue, payout states
3. catalogue studio with product/variant/inventory actions
4. orders inbox and order detail
5. payout ledger
6. CRM/customer list and follow-up draft/send through the configured WhatsApp provider

Required tests:
- auth and permission integration tests
- component tests for major dashboard components
- E2E seller dashboard access
- E2E product create/edit/publish
- E2E seller processes paid order
- E2E seller views payout
- E2E seller sends follow-up through the configured test WhatsApp provider

Acceptance criteria:
- seller sees only their own merchant/store data
- seller can manage catalogue
- seller can process orders
- seller can understand payout status
- seller can follow up with customers
```

## Phase 5 prompt — Admin, trust, and operations

```text
You are implementing Phase 5 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: make Neo operationally safe with admin tools, verification, reconciliation, disputes, and risk flags.

Do not build mobile app.

Before parent-app implementation, use the UI reference workflow for admin/trust screens:
- create or update the operations image reference board in `assets/ui-references/`
- create or update the operations Toolcraft reference in `neo-ui-reference/`
- port the selected verification, reconciliation, dispute, risk, and audit layouts into the production admin surface

First produce an implementation plan covering:
- admin routes
- Toolcraft operations reference page/state used as UI source
- admin RBAC
- merchant verification queue
- payment reconciliation
- dispute centre
- risk flags
- payout holds
- audit logs
- tests
- files to change

Then implement:
1. admin dashboard and RBAC
2. merchant verification queue
3. payment reconciliation admin
4. dispute centre
5. basic risk rules and payout holds

Required tests:
- admin permission tests
- integration tests for merchant verification transitions
- integration tests for manual payment reconciliation
- integration tests for dispute status transitions
- unit tests for risk rules
- E2E operations flow:
  admin verifies merchant -> payment mismatch occurs -> admin resolves payment -> buyer raises dispute -> merchant responds -> admin resolves -> payout is released or held

Acceptance criteria:
- admin can inspect system state safely
- verification decisions are auditable
- payment edge cases can be resolved without DB edits
- disputes are structured
- risk flags can hold payouts
```

## Phase 6 prompt — Creator/affiliate and group-deal lite

```text
You are implementing Phase 6 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: add careful growth loops inspired by Meesho, Pinduoduo, TikTok Shop, and Whatnot: creator affiliates and simple group deals.

Do not build full live commerce. Do not build complex group-buy marketplace mechanics yet. Do not build mobile app.

Before parent-app implementation, use the UI reference workflow for buyer-facing growth surfaces:
- update or reuse the group-deal image reference board in `assets/ui-references/`
- update or reuse the group-deal Toolcraft reference in `neo-ui-reference/`
- port the selected group-deal/share/progress states into the production buyer web surface

First produce an implementation plan covering:
- creator profiles
- Toolcraft group-deal/creator reference page/state used as UI source where UI is part of the slice
- creator verification/payout state
- campaigns
- affiliate links/codes
- attribution events
- commission calculation
- dispute/return impact on commission
- group-deal lite model
- tests
- files to change

Then implement:
1. creator profiles
2. campaigns and affiliate links
3. attribution events
4. creator commission and payout eligibility
5. group-deal lite with threshold, deadline, share link/card, success and expiry states

Required tests:
- unit tests for commission calculation
- unit tests for group threshold/deadline logic
- integration tests for attribution
- integration tests for dispute impact on commission
- E2E creator link -> buyer order -> commission created
- E2E group deal success
- E2E group deal expiry

Acceptance criteria:
- attributed sales can be tracked
- creator commission is auditable
- disputes/returns can hold or cancel commission
- group deals work in simple cases
```

## Phase 7 prompt — Hardening and launch readiness

```text
You are implementing Phase 7 of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Goal: harden the system for real users.

Do not build new product scope unless required to fix launch-blocking issues. Do not build mobile app.

First produce an implementation plan covering:
- observability
- structured logs
- error reporting
- webhook retry/idempotency review
- security review
- RBAC review
- rate limiting
- upload validation
- DB indexes
- slow query review
- final E2E test suite
- manual QA checklist
- files to change

Then implement:
1. observability improvements
2. provider health visibility
3. security fixes
4. rate limiting and webhook hardening
5. DB indexes for hot paths
6. retry strategy for background jobs/webhooks if applicable
7. final QA checklist documentation

Required tests:
- full unit test suite
- full integration test suite
- full E2E test suite
- security-focused permission tests
- webhook retry/idempotency tests
- manual QA checklist

Final system test:
seller WhatsApps Neo -> registers -> creates product -> buyer WhatsApps Neo -> searches -> receives recommendations -> opens product page -> checks out -> pays through the configured PSP contract -> payment webhook confirms -> seller dispatches -> logistics test-provider update runs -> buyer tracks -> buyer raises dispute -> admin resolves -> payout/hold updates -> audit logs confirm the full journey.

Acceptance criteria:
- complete system journey works
- known limitations are documented
- no mobile app dependency exists
- launch-blocking risks are fixed or explicitly documented
```

## Prompt for any micro-phase

Use this when you want Codex to implement only one small slice:

```text
You are implementing only Micro-phase [X.Y] from `NEO_PHASED_IMPLEMENTATION_PLAN.md`.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md` first.

Do not implement future micro-phases. Do not build mobile app.

First produce an implementation plan for this micro-phase only:
- files to inspect
- files to change
- data model/API/service/UI changes
- UI reference workflow work if this micro-phase includes a web/dashboard/admin/support/growth surface
- tests to add
- edge cases
- how to verify manually

Then implement only this micro-phase.

Run the relevant tests for this micro-phase and report:
- what changed
- tests added
- commands run
- results
- remaining risks
- next recommended micro-phase
```

## Prompt for testing after any phase

```text
You are testing Phase [X] of Neo.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Do not add new features unless required to fix test failures.

First produce a test plan:
- unit tests to run
- integration tests to run
- E2E tests to run
- manual QA checklist
- expected pass/fail criteria

Then run the tests, fix failures related to this phase, and report:
- commands run
- failures found
- fixes made
- tests now passing
- remaining known issues
- whether this phase is ready to merge
```

## Prompt for final system validation

```text
You are validating the full Neo MVP system.

Read `NEO_CODEX_PHASE_PROMPTS.md`, `NEO_SPEC.md`, `NEO_PHASED_IMPLEMENTATION_PLAN.md`, and `deep-research-report.md`.

Do not build new features. Only fix bugs that block the documented MVP journey.

Run or create the final E2E system test:

seller WhatsApps Neo -> registers -> creates product -> buyer WhatsApps Neo -> searches -> receives recommendations -> opens product page -> checks out -> pays through the configured PSP contract -> payment webhook confirms -> seller dispatches -> logistics test-provider update runs -> buyer tracks -> buyer raises dispute -> admin resolves -> payout/hold updates -> audit logs confirm the full journey.

Before running the test, produce a validation plan.

After running it, report:
- test commands
- pass/fail result
- bugs found
- fixes made
- remaining limitations
- whether the MVP is ready for a controlled pilot
```
