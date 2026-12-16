# ENG-PLAN-0141: Programme instances, participants, submissions and concurrency-safe capacity

**Tracking issue:** #141
**Implements:** `docs/specs/DESIGN-SPEC-0141-programme-runtime.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds additive migration 122, runtime service and PostgreSQL race/transition tests for programme instances bound to published versions, applications/participants, capacity reservation/change approvals, payment event deduplication and derived summaries. Risks: concurrency correctness, lock ordering/deadlocks, transition/idempotency, payment event ordering, tenant isolation and audit atomicity.

## 2. Shape of change
### 2.1 What changes
Migration 122; `src/neo-core/programme-runtime.ts`; `test/neo-core-programme-runtime.test.ts`; docs spec/plan/ADR/current-state/handoff/manifest/index/AGENTS.

### 2.2 Structures
Instances/version binding/effective capacity; submissions application/participant tree/status/payment status; capacity change proposals/approvals; dedup payment events; shared summary derivation; #136 tenant context + #138 audit helper + #140 version replay/read.

### 2.3 Flow
Create instance -> read published version -> insert instance with effective max from definition. Submit application -> transaction lock instance row FOR UPDATE -> verify instance open and within opened_at/closes_at registration window (injected clock) -> count occupied -> enforce capacity + participant min -> update/insert submission -> audit -> commit. Transitions -> lock submission/instance -> validate map -> update/audit idempotently. Payment event -> unique key insert/check -> derive payment status once from cumulative verified amount + submission status (partial/verified/refund_required) without capacity recount; the withdraw/reject transition and the duplicate-event branch reconcile through the same derivation. Capacity change -> propose; approve locks instance, rejects below occupied, updates max, audits.

### 2.4 Plan coverage checks
- Architecture reuse: #136 context, #138 `insertNeoCoreAuditLog`, #140 version/replay, #135 permissions, Postgres transactions/locks.
- Storage consumers: new tables only; no rewrite existing tables/answers.
- Version compatibility: migration additive; instances bound to immutable version ids.
- External effects: none; provider/payment/message calls excluded.
- Approval preconditions: server-resolved permissions; explicit capacity-change approval; deterministic transition map.

### 2.5 Tests
Focused PostgreSQL 17: real concurrent submit race exactly capacity; persistence across connections; registration-window rejection (before open / after close / non-open); lifecycle/transition map/idempotent duplicate; participant min/max; capacity changes propose/approve/reject; duplicate/delayed payment events; payment/withdraw order + concurrent payment-vs-withdraw race converging to `refund_required`; cumulative amount enforcement (under/exact/over/instalment); summary single-statement consistency under concurrent approvals; participant parent-status enforcement; withdrawn/rejected-participant lowest-unused slot reuse; per-permission read/mutation denial (`submission.read`/`programme.read`/`payment.read`/`submission.review`/`submission.approve`/`programme.manage`/`payment.manage`); archived-instance transition/draft rejection with payment evidence still recorded; audit rollback; football/academy derived invariants; cross-workspace denial. Full suite.

### 2.6 Security
Tenant-scoped queries/FKs; server-resolved permissions; optimistic row locks; idempotency keys; bounded answers; no secrets/provider calls; audit redaction; tests cover IDOR/race/transfer/replay.

## 3. Environments/flags
None; local/test PostgreSQL 17 only.

## 4. Risky areas
- Migrations (122), auth/permissions, consequential transitions/capacity/payment evidence audit atomicity, money/provider none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/runtime/summary/race tests | #139/#140/#138/#136 | focused tests + typecheck |
| 2 | Docs/ADR/manifest + full gate/review | Step 1 | full checks + independent review pass |

**Phase A: programme runtime/capacity** (PR `0141A`)
- Read: #139/#140 services, #135 permissions, #136 context, #138 audit, existing race-test patterns.
- Change: migration 122, runtime service/tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: capacity model cannot derive required invariants from compiled definitions.

## 6. Migration/compatibility
Forward-only additive migration 122; no rewrite of stored answers; version binding preserves historical replay.

## 7. Documentation
Spec/plan, ADR-NC-019, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert commit; additive tables inert; no external effects.
