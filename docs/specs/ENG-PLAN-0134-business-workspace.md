# ENG-PLAN-0134: Canonical business workspace identity and tenant boundary

**Tracking issue:** #134
**Implements:** `docs/specs/DESIGN-SPEC-0134-business-workspace.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Implements the workspace identity slice in one additive migration, one domain service module, focused PostgreSQL tests, and documentation updates. Main risk is ownership/spoofing correctness and transactionally audited state changes; the slice never touches Commerce/Homes schemas or live providers.

## 2. Shape of the change
### 2.1 What changes
Add `neo_workspaces` and a server-owned workspace service that derives ownership from the canonical `users` actor, validates bounded metadata, generates a stable workspace ID/tenant key, and records audit evidence atomically for create/archive.

### 2.2 Structures
- Migration `platform/neo-api/db/migrations/117_neo_core_workspaces.sql` adds `neo_workspaces` and indexes/constraints.
- `platform/neo-api/src/neo-core/workspaces.ts` exports types/errors/service functions.
- `platform/neo-api/test/neo-core-workspace.test.ts` owns all acceptance scenarios on real PostgreSQL 17.
- `docs/specs/DESIGN-SPEC-0134-business-workspace.md`, this plan, `docs/neo-core/CURRENT-STATE.md`, `docs/neo-core/ISSUE-INDEX.md`, `docs/neo-core/issue-manifest.json` and `platform/neo-api/AGENTS.md` update when implementation is verified.

### 2.3 Flow
`createNeoWorkspace`: validate input -> transaction -> load actor from `users` -> insert workspace -> insert audit with workspace snapshot -> commit. Archive: transaction -> load workspace for actor -> if already archived return idempotently -> conditional update owner/status -> insert audit -> commit. Reads use actor + workspace predicates; no client tenant/owner fields.
```mermaid
flowchart LR
    Caller["Test/service caller"] --> Validate["Validate input"]
    Validate --> Tx["PostgreSQL transaction"]
    Tx --> Actor["Load actor from users"]
    Actor --> Write["Insert/update neo_workspaces"]
    Write --> Audit["Insert audit_logs"]
    Audit --> Commit["Commit"]
```

### 2.4 Model and assistant interaction
No planner/tool/prompt changes; no model calls.

### 2.5 Key details and plan coverage checks
- Architecture reuse: `db.ts` async contract, `audit.ts` insert helper, canonical `users` table; new `src/neo-core/workspaces.ts` is justified as the future application-domain root.
- Storage consumers: only new service reads/writes `neo_workspaces`; audit reader test reads `audit_logs`; no existing consumer changed.
- Version compatibility: additive table/service, no client/API change; existing migrations untouched.
- Parallel-path parity: none; no existing workspace path.
- External effect lifecycle: no provider/outbox effect.
- Approval preconditions: owner-only enforced before read/archive; audit/mutation atomic; no public route.

### 2.6 Tests
Primary owner: `platform/neo-api/test/neo-core-workspace.test.ts` on real PostgreSQL 17. Covers create/list/read/archive happy path, defaults, idempotent archive, cross-owner read/archive denial, spoofed owner/tenant ignored or rejected, invalid fields/slug duplicate, atomic audit failure rollback, deterministic ordering. Full existing suite must stay 1,250+ green.
Commands: `npm run env:check`, `npm run typecheck`, `npm run docs:check`, focused test, then full `NEO_TEST_POSTGRES_URL=... npm test`, `npm audit --omit=dev --audit-level=high`, `git diff --check`.

### 2.7 Security and privacy guardrails
Actor loaded from `users`; owner derived only from actor; foreign workspace returns generic not found; archive requires owner; audit snapshots contain only non-secret workspace metadata; no raw client IDs trusted. Tests cover spoofing and cross-owner denial.

## 3. Environments, flags, and release gates
No feature flag or provider. Workspace environment is a validated string column (`local|test|staging|production`). No deployment.

## 4. Risky areas
- Schema and migrations: `001`-style additive migration `117_neo_core_workspaces.sql`.
- Identity/auth/sessions: reuses `users`; no session/auth change; owner derivation in `src/neo-core/workspaces.ts`.
- Consequential actions/policy/audit: create/archive audited in transaction.
- Money/provider/inbox/outbox: none.
- Public docs/OpenAPI/capability truth: internal programme docs only; no public capability claim.
- Dependencies: none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Add migration, service, tests | None | focused PostgreSQL test + typecheck pass |
| 2 | Docs/manifest/evidence update | Step 1 | docs:check + programme test + full suite pass |

**Phase A: workspace identity slice** (PR `0134A`)
- Read: spec, `db.ts`, `audit.ts`, `001_identity_core.sql`, identity tests.
- Change: migration, service, tests, docs.
- Done when: focused test and full suite green; independent review clean.
- Stop and ask if: canonical users model cannot support owner FK or existing auth assumptions conflict.

## 6. Migration and compatibility
Forward-only additive migration; no backfill. Existing tables untouched. Workspace ID is the new tenant key; legacy Commerce/Homes remain as-is.

## 7. Documentation
Spec/plan under `docs/specs/`, ADR/tenancy docs under `docs/neo-core/`, manifest/index/current-state updates, concise `platform/neo-api/AGENTS.md` slice note.

## 8. Rollback
Revert application/service/test/docs commit; additive table remains inert. No provider/outbox state to reconcile. No production deployment.
