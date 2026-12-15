# ENG-PLAN-0137: Secure public access tokens

**Tracking issue:** #137
**Implements:** `docs/specs/DESIGN-SPEC-0137-public-access-tokens.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds additive migration 119, `src/neo-core/public-access.ts`, focused PostgreSQL tests and docs. Risks: token leakage/enumeration, scope/workspace mismatch, use-limit races, audit leakage and rate-limit bypass; mitigated with hashes, generic errors, transactions/FOR UPDATE, bounded capabilities and tests.

## 2. Shape of change
### 2.1 What changes
Workspace-authorized token issuance/list/revoke plus public resolve/redeem bound to workspace/scope/capabilities, expiry, optional max uses and rate limit.

### 2.2 Structures
- `db/migrations/119_neo_public_access_tokens.sql`
- `src/neo-core/public-access.ts`
- `test/neo-core-public-access.test.ts`
- docs specs/ADR/current state/handoff/manifest/index/AGENTS.

### 2.3 Flow
Issue: tenant context permission -> validate scope/capabilities/expiry -> generate token+hash -> transaction insert/audit -> return raw token once. Resolve: hash token -> optional rate limit -> transaction/read verify active/expiry/uses -> optional redeem increments used_count under lock -> generic error on any mismatch.
### 2.4 Model/assistant
No planner changes.
### 2.5 Plan coverage checks
- Architecture reuse: #136 context/guards, `audit_logs`, `rate_limit_buckets`; new token module justified.
- Storage consumers: token service only; audit logs; rate limit buckets; no existing table changed.
- Version compatibility: additive migration/module, no route/session change.
- Parallel parity: none.
- External effects: none; no provider.
- Approval preconditions: server-resolved workspace/actor; generic failure; hash-only storage.
### 2.6 Tests
Focused PostgreSQL tests: issue/hash/audit, expiry/revoke/tamper/scope/workspace/use-limit with generic errors, idempotent revoke, rate-limit rule; full suite.
### 2.7 Security
No raw tokens in DB/audit/logs; generic errors; bounded capabilities/scopes/expiry; transactional use counting; rate limit uses existing shared buckets; tests cover enumeration/replay/scope widening/cross-workspace.

## 3. Environments/flags
No flags/providers; local/test PostgreSQL.

## 4. Risky areas
- Schema: additive migration 119.
- Identity/auth: public token service; no legacy auth changes.
- Consequential/audit: issuance/revocation audited atomically without hash.
- Money/providers/docs: none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/service/tests | #135/#136 | focused tests + typecheck |
| 2 | Docs/manifest/evidence/full gate | Step 1 | full checks + independent review pass |

**Phase A: public access tokens** (PR `0137A`)
- Read: spec, #134–#136 modules, `rate-limit.ts`, `uploads.ts`.
- Change: migration 119, public-access service, tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: token rate-limit or audit integration conflicts with existing shared semantics.

## 6. Migration/compatibility
Forward-only additive migration; no backfill. Existing rows/tables untouched.

## 7. Documentation
Spec/plan, ADR, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert application commit; additive table inert; no external effects.
