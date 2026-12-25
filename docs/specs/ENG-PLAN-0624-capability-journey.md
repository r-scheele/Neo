# ENG-PLAN-0624: Capability-driven presentation journey, Flow selection, and scoped web handoff

**Tracking issue:** #624
**Implements:** `docs/specs/DESIGN-SPEC-0624-whatsapp-presentation-engine.md` (follow-on slice)
**Surfaces affected:** `platform/neo-api` (shared presentation engine, tests, and docs only)
**Public-claims impact:** `none`

---

## 1. Summary

This slice extends the merged presentation engine with three provider-independent pieces — a
generic metadata-driven journey driver, Flow selection with an honest text fallback, and a scoped
web handoff contract — plus a second provider fixture proving reuse. The top engineering risk is
preserving the engine's fail-closed resolution and approval boundaries while adding fallbacks that
never duplicate an operation.

## 2. Shape of the change

### 2.1 What changes

- A generic `journey.ts` driver sequences a capability operation's required inputs into a
  deterministic `collect -> review` path derived only from `CapabilityPresentationMetadata`.
- `selector.ts`/`renderer.ts` gain a `flowEligibility` declaration: a Flow is emitted only when the
  caller declares it published/supported for the current route+environment+purpose, and otherwise
  falls back to text with the same offer id.
  A trusted link, or else the caller's `flowFailureText`, is the way to continue; with neither the
  result is `failed`.
- A new `web-handoff.ts` contract issues an opaque random handoff id (claims stay in a
  caller-supplied store, lifetime at most one hour) whose single submission plans a `prepare`
  (non-consequential) step.

### 2.2 Structures

No migration. Three pure modules and their tests, plus two test-only fixtures:

- `platform/neo-api/src/shared/presentation/journey.ts` — `beginJourney`, `interactionForJourney`, `advanceJourney`, `journeyReviewVersion`, `Journey`.
- `platform/neo-api/src/shared/presentation/flow-selection.ts` — `FlowRouteContext`, `DeclaredFlow`, `isDeclaredFlow`, `declareFlow`.
- `platform/neo-api/src/shared/presentation/web-handoff.ts` — `issueScopedWebHandoff`, `verifyScopedWebHandoff`, `planScopedWebHandoffSubmit`, `digestScopedWebHandoff`.
- `platform/neo-api/test/presentation-appointment-fixture.ts` — book, cancel and reschedule journeys plus a test-only executor over `domain-confirmation.ts`.
- `platform/neo-api/test/presentation-registration-fixture.ts` — second provider fixture (reuse proof).
- `platform/neo-api/test/presentation-sandbox-approval.ts` — test-only approval helper both fixtures use.

### 2.3 Flow

The journey driver is pure: `beginJourney` → (collect field) → `interactionForJourney` →
`renderPresentation` → `resolveOfferReply` → `advanceJourney` → … → review. The review body lists
every collected value under its field label. Flow selection is not yet connected to the journey:
`interactionForJourney` never sets a `publishedFlowReference`. Typed values must pass
the field's `validate`, and finished values must pass every receiving contract's `input()`. The
review offer's version is `journeyReviewVersion(version, values)`, so changed values reject the old
offer. Booking is one journey; cancel and reschedule are separate journeys that start from an
existing booking id and version. The test executor creates a domain confirmation for the reviewed
values, stores the shown text as `displayedSummary`, and claims it once, so replayed, hand-built,
stale and foreign requests write nothing. The registration fixture runs through the same helper.

### 2.4 Model and assistant interaction

Untouched. No new model call is introduced.

### 2.5 Key details and plan coverage checks

- **Architecture reuse:** Extends the existing `capability-presentation`, `selector`, and `renderer`
  modules; the test executor uses `domain-confirmation.ts`. `neo-core/public-access.ts` cannot hold
  a handoff without a migration: its rows require a Neo workspace and a staff user, restrict
  `scope_type`, and have no column for actor, goal, subject version, purpose or route.
- **Storage consumers:** None — no migration. `ScopedWebHandoffStore` is caller-supplied, keyed by
  the id's digest, and its `consume` must be atomic.
- **Version compatibility:** The merged engine's exported signatures are unchanged; the added
  inputs are optional. Without `flowEligibility` the previous Flow behaviour applies.
- **External effect lifecycle:** A rejected Flow send uses the existing `deliveryFailureFallback`.
  A Flow that is not eligible at render time falls back under the same `offerId`.
- **Approval preconditions:** A handoff submission plans `effect: "prepare"` only; consequential
  execution remains on the existing capability/approval boundary.

### 2.6 Tests

- `presentation-journey.test.ts` — driver sequencing, provider-independent reuse, confirmation-backed booking/cancel/reschedule, value-bound offers, invalid-value rejection, zero-WhatsApp-code assertion for both fixtures.
- `presentation-flow-selection.test.ts` — declared-vs-undeclared Flow, environment/purpose mismatch, no-token and over-long-body fallback, a way to continue on every fallback, same-offer fallback, legacy behaviour preservation.
- `presentation-web-handoff.test.ts` — opaque id, server-side claims, viewer and ownership checks, bounded lifetime, altered ids, single concurrent submit, no load after consume.

Commands: `cd platform/neo-api && npm run typecheck`, `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx --test --test-concurrency=1 --test-reporter=spec test/presentation-*.test.ts`, `npm run test:whatsapp-lab`, `npm run docs:check`.

### 2.7 Security and privacy guardrails

- The URL holds only a random id, so nothing about the participant is readable from it.
- The URL alone is not enough: the page must resolve the viewer server-side, and that identity must
  match the handoff's actor at load and submit.
- Page binding and current ownership are checked at load and again at submit; expired, unknown,
  stale and already-consumed handoffs are rejected at both.
- Consequential actions remain unreachable from a form submission (`effect: "prepare"`).

## 3. Environments, flags, and release gates

None. Pure modules with no flags, no provider calls, no environment branching.

## 4. Risky areas

- **Schema and migrations:** none.
- **Identity, auth, sessions, consent, secrets:** `web-handoff.ts` (the id is a bearer credential; only its digest is stored).
- **Consequential actions, policy, and audit:** `journey.ts` and fixtures exercise the approval boundary but execute nothing consequential outside tests.
- **Money, ledger, payments, refunds, and payouts:** none.
- **Provider callbacks, inbox, and outbox:** none.
- **Public docs, OpenAPI, and capability truth:** none.
- **Dependencies:** none.

## 5. Phases

Single phase.

- **Read:** the merged design spec, `selector.ts`, `renderer.ts`, `capability-presentation.ts`, `whatsapp-flow-token.ts`, `neo-core/public-access.ts`.
- **Change:** add `journey.ts`, `flow-selection.ts`, `web-handoff.ts`; extend `selector.ts`/`renderer.ts`/`index.ts`; add fixtures and tests.
- **Done when:** typecheck, presentation tests, WhatsApp Lab tests, and docs:check all pass.

## 6. Migration and compatibility

No migration required. The new modules are additive and the existing exported signatures are
backward compatible; the optional `flowEligibility` input preserves the prior Flow behaviour when
omitted.

## 7. Documentation

This plan. No handbook, OpenAPI, or capability-registry change is required for a pure, unwired module.

## 8. Rollback

`git revert`; no external effects, no migration, no runtime wiring.

---

## Practical limitations

- **Not wired into a runtime.** These are pure, deterministic modules with tests only. The design
  spec's `[deferred → #624]` wiring into Commerce/Homes/Neo Core conversation runtimes and outbox is
  intentionally out of scope for this slice.
- **Handoff storage is caller-supplied.** A real deployment must supply a persistent
  `ScopedWebHandoffStore` with an atomic `consume`, a signed-in viewer identity and an `isCurrent`
  ownership check. No migration
  is authored. A handoff consumed before a failed prepare step must be reissued.
- **A real web handoff page would need new routes and persistence.** Beyond the contract and tests,
  hosting a page, rendering the form, and re-validating ownership against a session at load/submit
  are caller work; the contract defines the boundary and the remainder is documented, not built.
- **Flow publication is external.** The engine never publishes or generates a Flow or Flow token; it
  only checks the caller's declaration and renders an already-minted token. Declared flow ids and
  routes are illustrative, not Meta-published assets.
- **WhatsApp Lab and DB-backed checks require the local Postgres at `127.0.0.1:5549`.** That includes
  `presentation-journey.test.ts`, whose executor uses domain confirmations; the other presentation
  tests run without a database.
