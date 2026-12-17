# ENG-PLAN-0138: Workspace audit, data classification and retention

**Tracking issue:** #138
**Implements:** `docs/specs/DESIGN-SPEC-0138-workspace-audit.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds migration 120 immutable workspace audit events, `src/neo-core/workspace-audit.ts`, `src/neo-core/data-classification.ts`, integration appends from #134/#135/#137, focused tests and docs. Risks: trigger/chain correctness, metadata PII leakage, cross-tenant reads, audit failure rollback and integration with existing transaction paths.

## 2. Shape of change
### 2.1 What changes
Workspace actions append digest-chained immutable events in addition to legacy audit logs; sanitizer redacts metadata; classification registry ratchet covers new tables; owner can read own audit trail.

### 2.2 Structures
- `db/migrations/120_neo_workspace_audit.sql` with table/indexes/unique sequence/trigger/function (`UPDATE/DELETE/TRUNCATE`).
- `src/neo-core/workspace-audit.ts` (including `insertNeoCoreAuditLog`), `src/neo-core/data-classification.ts`.
- `test/neo-core-workspace-audit.test.ts` (4 tests); updates to #134/#135/#137 services for legacy+immutable event append.
- docs specs/ADR/current state/manifest/index/AGENTS.

### 2.3 Flow
Action inside existing transaction -> recordNeoWorkspaceAuditEvent(tx) -> advisory lock per workspace -> load latest sequence/digest -> redact/bound metadata -> compute digest including sequence -> insert -> commit. Read ordering uses sequence number, not caller timestamps. Read: tenant context permission `workspace.view_audit` -> workspace-scoped query -> sanitized projection.

### 2.4 Model/assistant
No planner changes.

### 2.5 Plan coverage checks
- Architecture reuse: #134–#137 services, #136 context, `audit_logs`, Postgres trigger pattern from migration 032.
- Storage consumers: new table only; existing services add event append; no existing table altered.
- Version compatibility: additive migration/module; existing audit_logs untouched.
- Parallel parity: none.
- External effects: none.
- Approval preconditions: server-resolved context; immutable DB trigger; sanitizer.

### 2.6 Tests
Focused PostgreSQL 17 tests: append/read, sequence-order chain verification with out-of-order timestamps, tamper/gap detection, trigger UPDATE/DELETE/TRUNCATE rejection, metadata redaction (tokens/phones/emails/address/city/region) and bounds rejection, cross-workspace denial, immutable audit insertion rollback, classification ratchet coverage, existing #134–#137 integration. Full suite.

### 2.7 Security
Tenant-scoped reads, immutable UPDATE/DELETE/TRUNCATE triggers, sequence-ordered digest binding independent of caller timestamps, redaction of tokens/phones/secrets/address/location, bounded payloads; tests cover IDOR/tamper/PII/rollback.

## 3. Environments/flags
No flags/providers; local/test PostgreSQL.

## 4. Risky areas
- Schema/migrations: migration 120 + trigger.
- Identity/auth: audit read permission integration only.
- Consequential/audit: append in same transaction; failure rollback.
- Money/providers/docs: none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/audit module/classification registry/tests | #135–#137 | focused tests + typecheck |
| 2 | Integrate #134/#135/#137 appends + docs + full gate | Step 1 | full checks + independent review pass |

**Phase A: workspace audit/classification** (PR `0138A`)
- Read: spec, #134–#137 services, migration 032, `privacy.ts`, `audit.ts`.
- Change: migration 120, audit/classification modules, service integrations, tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: append integration conflicts with existing transaction/audit semantics or privacy policy.

## 6. Migration/compatibility
Forward-only additive migration; no backfill. Existing audit logs unchanged; new events start forward.

## 7. Documentation
Spec/plan, ADR, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert application commit; additive table/trigger remain inert; no external effects.
