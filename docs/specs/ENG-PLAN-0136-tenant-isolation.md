# ENG-PLAN-0136: Tenant isolation boundaries for Neo Core

**Tracking issue:** #136
**Implements:** `docs/specs/DESIGN-SPEC-0136-tenant-isolation.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds `src/neo-core/tenant-isolation.ts` with server-resolved tenant context, payload/storage/outbox/notification/payment/export guards and focused cross-tenant tests. No schema change; main risks are false accepts from malformed/nested payloads, archived-workspace bypass and accidental legacy regression.

## 2. Shape of change
### 2.1 What changes
New context resolver wraps #135 authorizer and active workspace check. Pure boundary guards validate/stamp tenant values; outbox wrapper delegates to existing queue; export service returns own-tenant snapshot.

### 2.2 Structures
- `platform/neo-api/src/neo-core/tenant-isolation.ts`
- `platform/neo-api/test/neo-core-tenant-isolation.test.ts`
- docs specs/ADR/current state/handoff/manifest/index/AGENTS update.

### 2.3 Flow
Caller supplies authenticated actor/workspace/permission -> resolver loads active workspace + authorizes -> immutable context -> guards validate payload/storage/command/target/metadata or export executes tenant-scoped queries. No new HTTP route.

### 2.4 Model/assistant
No planner changes.

### 2.5 Plan coverage checks
- Architecture reuse: #135 authorizer, #134 workspace table, `durable-queue.ts` enqueue, existing audit logs; new module justified as shared boundary.
- Storage consumers: #134/#135 tables read-only except outbox wrapper writes an outbox row; no schema changes.
- Version compatibility: additive module, no wire/schema change.
- Parallel-path parity: none.
- External effects: none (outbox test row only; no worker/provider).
- Approval preconditions: server-resolved context; spoofing rejected before writes.

### 2.6 Tests
`test/neo-core-tenant-isolation.test.ts` on real PostgreSQL 17: context active/archived/foreign, payload recursive spoof rejection including owner/role fields, functions/oversized values and storage traversal/cross-key rejection, outbox command stamping/mismatch rejection plus same-key cross-tenant namespace independence and same-tenant duplicate idempotency, notification/payment metadata mismatch and non-JSON rejection, two-workspace similar-name isolation, export contents and same-tenant member permission denial. Full suite required.

### 2.7 Security
Context derived server-side; immutable; archived denied; nested payload guard bounded by depth/nodes/bytes and JSON-only; per-tenant outbox idempotency key namespace prevents cross-tenant payload disclosure/collision; export excludes tokens/foreign data and requires audit permission; tests cover spoofing/cross-tenant.

## 3. Environments/flags
No flags/providers; local/test PostgreSQL only.

## 4. Risky areas
- Schema/migrations: none.
- Identity/auth: context resolver/authorizer integration only; no session changes.
- Consequential actions/audit: read-only; outbox wrapper uses existing queue.
- Money/providers/public docs: none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Tenant context + boundary module/tests | #135 | focused tests + typecheck |
| 2 | Docs/manifest/evidence + full gate | Step 1 | full checks + independent review pass |

**Phase A: tenant isolation boundaries** (PR `0136A`)
- Read: spec, #134/#135 services, durable-queue, uploads/rate-limit references.
- Change: tenant-isolation module, focused tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test, review pass.
- Stop and ask if: existing queue API cannot be wrapped without modifying legacy semantics.

## 6. Migration/compatibility
No migration required; additive module.

## 7. Documentation
Spec/plan, ADR if needed, docs/neo-core current/status/handoff/manifest/index, AGENTS.

## 8. Rollback
Revert application commit; no schema/external effects.
