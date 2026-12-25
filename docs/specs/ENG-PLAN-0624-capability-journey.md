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
- A new `web-handoff.ts` contract mints and verifies an opaque, signed, expiring handoff token whose
  submission plans a `prepare` (non-consequential) step.

### 2.2 Structures

No migration. Three pure modules and their tests, plus two test-only fixtures:

- `platform/neo-api/src/shared/presentation/journey.ts` — `beginJourney`, `interactionForJourney`, `advanceJourney`, `Journey`.
- `platform/neo-api/src/shared/presentation/flow-selection.ts` — `FlowRouteContext`, `DeclaredFlow`, `isDeclaredFlow`, `declareFlow`.
- `platform/neo-api/src/shared/presentation/web-handoff.ts` — `issueScopedWebHandoff`, `verifyScopedWebHandoff`, `planScopedWebHandoffSubmit`, `digestScopedWebHandoff`.
- `platform/neo-api/test/presentation-appointment-fixture.ts` — extended with a test-only sandbox executor.
- `platform/neo-api/test/presentation-registration-fixture.ts` — second provider fixture (reuse proof).

### 2.3 Flow

The journey driver is pure: `beginJourney` → (collect field) → `interactionForJourney` →
`renderPresentation` → `resolveOfferReply` → `advanceJourney` → … → review → exact approval →
sandbox executor. The executor is the capability/approval boundary: it runs only a resolved
consequential action whose id matches a declared capability contract.

### 2.4 Model and assistant interaction

Untouched. No new model call is introduced.

### 2.5 Key details and plan coverage checks

- **Architecture reuse:** Extends the existing `capability-presentation`, `selector`, and `renderer`
  modules. `web-handoff.ts` reuses the HMAC-signed token pattern from
  `whatsapp-flow-token.ts` and the hash-only/fail-closed philosophy of #137
  (`src/neo-core/public-access.ts`); it adds no table.
- **Storage consumers:** None — no migration. Replay/idempotency storage is caller-supplied
  (`planScopedWebHandoffSubmit.isConsumed`); callers that persist a handoff store only
  `digestScopedWebHandoff`, matching #137 hash-only storage.
- **Version compatibility:** All existing exported signatures are unchanged; the new
  `flowEligibility` input is optional and its omission preserves the previous Flow behaviour.
- **External effect lifecycle:** A rejected send uses the existing `deliveryFailureFallback`; an
  expired/unavailable Flow falls back to text with the same `offerId`, so no operation is duplicated.
- **Approval preconditions:** A handoff form submission plans `effect: "prepare"` only; consequential
  execution remains on the existing capability/approval boundary.

### 2.6 Tests

- `presentation-journey.test.ts` — driver sequencing, provider-independent reuse, sandbox booking/cancel/reschedule, invalid-value rejection, zero-WhatsApp-code assertion for both fixtures.
- `presentation-flow-selection.test.ts` — declared-vs-undeclared Flow, environment/purpose mismatch, no-token and over-long-body fallback, same-offer fallback (no duplication), legacy behaviour preservation.
- `presentation-web-handoff.test.ts` — round-trip, unknown-claim rejection, expiry/not-yet-valid, wrong secret, forwarded/foreign binding mismatches, load+submit revalidation, prepare-only submit, replay rejection, digest stability.

Commands: `cd platform/neo-api && npm run typecheck`, `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx --test --test-concurrency=1 --test-reporter=spec test/presentation-*.test.ts`, `npm run test:whatsapp-lab`, `npm run docs:check`.

### 2.7 Security and privacy guardrails

- Handoff tokens are HMAC-signed with a server secret and carry only opaque identifiers; unknown
  claims are rejected, so no phone/name/amount can be smuggled into a URL.
- Ownership is revalidated at load and at submit against the server-resolved actor; forwarded,
  expired, replayed, and foreign tokens fail closed with zero writes.
- Consequential actions remain unreachable from a form submission (`effect: "prepare"`).

## 3. Environments, flags, and release gates

None. Pure modules with no flags, no provider calls, no environment branching.

## 4. Risky areas

- **Schema and migrations:** none.
- **Identity, auth, sessions, consent, secrets:** `web-handoff.ts` (HMAC secret is caller-supplied; no secret is stored by the module).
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
- **Replay/idempotency storage is caller-supplied.** `planScopedWebHandoffSubmit` takes an
  `isConsumed` guard; a real deployment must supply atomic, process-safe storage and a per-route
  `secret`. No migration is authored, and no token is persisted by the module.
- **A real web handoff page would need new routes and persistence.** Beyond the contract and tests,
  hosting a page, rendering the form, and re-validating ownership against a session at load/submit
  are caller work; the contract defines the boundary and the remainder is documented, not built.
- **Flow publication is external.** The engine never publishes or generates a Flow or Flow token; it
  only checks the caller's declaration and renders an already-minted token. Declared flow ids and
  routes are illustrative, not Meta-published assets.
- **WhatsApp Lab and DB-backed checks require the local Postgres at `127.0.0.1:5549`.** Pure
  presentation tests run without a database; Lab and full-suite runs need the isolated instance.
