# ENG-PLAN-0139: Versioned application definition schema and deterministic compiler

**Tracking issue:** #139
**Implements:** `docs/specs/DESIGN-SPEC-0139-application-definition.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds pure contract-v1 definition types/validator/compiler and built-in football/academy fixtures plus golden tests and docs. Risks: schema completeness, reference/cycle correctness, deterministic canonicalisation, fail-closed unsafe-expression rejection, and no domain-specific engine logic.

## 2. Shape of change
### 2.1 What changes
New `src/neo-core/application-definition.ts`, `src/neo-core/application-examples.ts`, `test/neo-core-application-definition.test.ts`, docs spec/plan/ADR/current-state/handoff/manifest/index/AGENTS.

### 2.2 Structures
- Strict bounded JSON boundary walk (nodes/depth/string/cycle/forbidden keys/template markers/plain JSON).
- Strict object parsers with allowed key sets, enums, bounds, duplicate-key checks and typed field definitions.
- Cross-reference validation: record refs/cycles, field condition refs/cycles, form/section record-field refs, workflow stage/transition/permission refs, capacity refs, payment instalment sums, capability/page/component binding refs, scheduled trigger/action refs.
- Canonical JSON + SHA-256 digest; exported contract version/limits/error types/examples.

### 2.3 Model/assistant
No planner/assistant changes.

### 2.4 Plan coverage checks
- Architecture reuse: pure node:crypto; existing #135 permission vocabulary in fixture data only; no new runtime dependencies.
- Storage consumers: none/migration none.
- Version compatibility: explicit contractVersion 1; unknown keys rejected.
- External effects: none.
- Approval preconditions: compile is pure and deterministic; no side effects.

### 2.5 Tests
Golden tests: football/academy compile and derived numbers; key-order and keyed-collection canonical digest equality; unknown key; forbidden key/function/template string; invalid field type; dead form/permission/binding refs; record/self/condition cycles; repeat bound; instalment sum; unsupported capability; unknown binding key. Full suite.

### 2.6 Security
No eval/Function/SQL/template execution; strict allowed keys; forbidden keys/markers/functions rejected; bounded node/depth/bytes/string/arrays; cycles rejected; actionable paths; tests cover malicious inputs.

## 3. Environments/flags
None; pure Node tests; no database/provider.

## 4. Risky areas
- Schema/validation semantics; deterministic canonicalisation; cycle/reference correctness; test coverage of rejected paths.
- No migrations/identity/money/providers/docs portals.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Compiler/examples/tests/spec/plan | #134/#135 existing | focused tests + typecheck |
| 2 | Docs/ADR/manifest + full gate/review | Step 1 | full checks + independent review pass |

**Phase A: definition compiler** (PR `0139A`)
- Read: issue #139, docs/neo-core target architecture, existing neo-core modules conventions.
- Change: `application-definition.ts`, `application-examples.ts`, golden tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: schema cannot express a required generic concept without hardcoding domain rules.

## 6. Migration/compatibility
No migration. Contract version 1; strict schema; future changes require version bump/compatibility analysis (#140).

## 7. Documentation
Spec/plan, ADR-NC-017, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert commit; pure stateless module; no external effects.
