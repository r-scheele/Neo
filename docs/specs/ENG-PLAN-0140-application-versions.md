# ENG-PLAN-0140: Application definition lifecycle, immutable published versions and compatibility

**Tracking issue:** #140
**Implements:** `docs/specs/DESIGN-SPEC-0140-application-versions.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds additive migration 121, lifecycle/compatibility service and tests for drafts, preview-confirmed publish, immutable versions, replay, retirement and compatibility analysis using #136 tenant context, #138 audit and #139 compiler. Risks: concurrency/idempotency, immutability trigger, canonical-equivalent comparisons, acknowledgement enforcement and cross-tenant denial.

## 2. Shape of change
### 2.1 What changes
Migration 121; `src/neo-core/application-lifecycle.ts`; focused PostgreSQL test; docs spec/plan/ADR/current-state/handoff/manifest/index/AGENTS.

### 2.2 Structures
- Definitions table (mutable draft, status/latest version) + immutable versions table (canonical JSON/digest/version number/publisher).
- Lifecycle service: create/update/get/list draft, preview, publish (lock, stale digest, idempotent same digest, compatibility acknowledgement, version numbering, audit), retire, list/get/replay version.
- Compatibility analyzer with rename mappings and path-kind change list.

### 2.3 Model/assistant
No planner changes.

### 2.4 Plan coverage checks
- Architecture reuse: #139 compile/digest, #136 context, #138 `insertNeoCoreAuditLog`, immutable trigger pattern, workspace-scoped composite FKs.
- Storage consumers: new tables only; no rewrite of existing tables.
- Version compatibility: forward-only additive migration; contract version preserved on versions.
- External effects: none; no provider/payment/deploy.
- Approval preconditions: preview digest + explicit incompatible path acknowledgements; server-resolved permissions.

### 2.5 Tests
Focused PostgreSQL: create/update draft isolation; publish creates version; edit draft preserves old version; idempotent publish; stale digest rejection; compatibility additive/optional/rename/incompatible & invalid mapping; fail-closed acknowledgement; replay old version after new publish; UPDATE/DELETE trigger; cross-workspace denial; audit failure rollback. Full suite.

### 2.6 Security
Tenant-scoped queries/FKs; immutable versions; strict #139 validation; exact acknowledgement; no destructive rewrite; audit redaction/no tokens; error paths avoid leaking foreign workspace data.

## 3. Environments/flags
No flags/providers; local/test PostgreSQL 17.

## 4. Risky areas
- Migrations (121), identity/auth context, consequential publish/retire audit atomicity, money/providers none/documents none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/service/analyzer/tests | #139/#138/#136 | focused tests + typecheck |
| 2 | Docs/ADR/manifest + full gate/review | Step 1 | full checks + independent review pass |

**Phase A: version lifecycle** (PR `0140A`)
- Read: #139 compiler, #138 audit, #136 context, migration 032/120 trigger patterns.
- Change: migration 121, lifecycle service/analyzer, tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: compatibility rules cannot conservatively classify an existing #139 schema change.

## 6. Migration/compatibility
Forward-only additive migration 121; no backfill/rewrite; versions immutable at DB.

## 7. Documentation
Spec/plan, ADR-NC-018, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert commit; additive tables/trigger inert; no external effects.
