# DESIGN-SPEC-0136: Tenant isolation boundaries for Neo Core queries, jobs, uploads, notifications, payments and exports

**One-line summary:** Adds one server-resolved Neo Core tenant context and reusable boundary guards for payloads, storage keys, outbox commands, notification targets, payment metadata and workspace exports so cross-tenant/spoofed access fails before any write.
**Tracking issue:** #136
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
Issues #134/#135 introduced canonical workspaces and membership/authorization, but future application services, jobs, uploads, notifications, payments and exports need one consistent tenant boundary. A `tenant_id` column alone does not prove isolation; client-supplied tenant/workspace values or unscoped storage/queue keys could cross workspaces. Legacy Commerce/Homes tables remain on their existing authorities and must not regress.

## 2. Scope and non-goals
### In scope
- `src/neo-core/tenant-isolation.ts`: server-resolved active-workspace tenant context combining #135 authorization, active-status check and workspace environment; rejects archived workspaces for new tenant operations.
- Payload/command guards that reject mismatched/spoofed tenant, workspace, owner or role identifiers before any write.
- Tenant-scoped storage-key and prefix assertion helpers for future Neo Core uploads; notification target and payment metadata guards; workspace export snapshot constrained to the current tenant/authorization.
- Cross-tenant access matrix tests across two similar-named workspaces for queries, jobs/outbox, uploads, notifications, payments metadata and exports.

### Not in this spec
- Deferred: public access tokens (#137), extended workspace audit/retention (#138), document collection storage (#148), application records/forms (#139–#149), messaging (#158), payments domain extension (#149).
- Separate surfaces: legacy Commerce/Homes tables and existing private uploads keep current authority; no speculative rewrite.
- Gates: none local; no production deployment/data changes.

### Preserved behaviors
- Existing Commerce/Homes tests and #134/#135 tests unchanged; all new guards are additive.

## 3. Design
### 3.1 Overview
One `resolveNeoCoreTenantContext` function validates an authenticated actor, workspace ID, required permission/scope, active workspace status and environment, returning an immutable context (`workspaceId`/`tenantId`, actor, environment, authorization). All new guards take this context; callers cannot pass a different tenant. Archived workspaces reject new operations with a safe forbidden/not-found error.

```mermaid
flowchart LR
    Actor["Authenticated actor"] --> Context["resolveNeoCoreTenantContext"]
    Auth["#135 authorizer"] --> Context
    Context --> Query["Tenant-scoped service / export"]
    Context --> Job["Outbox command guard"]
    Context --> Upload["Storage key guard"]
    Context --> Notify["Notification target guard"]
    Context --> Pay["Payment metadata guard"]
```

### 3.2 Boundaries
- `assertNeoCoreTenantPayload(value, context)`: accepts only JSON values, recursively rejects payloads containing tenant/workspace identifiers that differ from context and any server-owned owner/role identifier fields; bounded depth/node/byte size (64 KiB); rejects cycles and non-JSON values safely with mapped errors.
- `tenantScopedStorageKey(context, name)` / `assertNeoCoreTenantStorageKey(context, key)`: generates `neo-core/<workspaceId>/<bounded-name>` and rejects traversal/absolute paths/cross-workspace prefix.
- `assertTenantScopedOutboxCommand(command, context)`: verifies command.tenantId equals context.tenantId; `enqueueTenantScopedOutboxCommand` stamps tenantId from context, namespaces the idempotency key by resolved tenant (`neo-core:<tenantId>:<key>`) and delegates to existing durable queue, rejecting any duplicate whose tenant differs as defense-in-depth.
- `tenantScopedNotificationTarget(context, input)` and `tenantScopedPaymentMetadata(context, input)`: reject spoofed tenant IDs and stamp the server context, without creating provider/payment effects.
- `exportNeoCoreWorkspaceSnapshot(db, {actorUserId, workspaceId})`: requires tenant context + permission, exports only the workspace's own roles/members/scopes/invitations/audit events, excludes tokens and foreign IDs.
- Queries for workspace/roles/members/invitations keep explicit workspace predicates; tests prove foreign IDs denied/absent.

### 3.3 Data model
No schema change required: uses existing #134/#135 tables, `audit_logs`, and existing outbox command tenant binding.

### 3.4 Security/privacy
Server-resolved context only; spoofed tenant/payload/command values reject before insert/enqueue; storage keys bound to workspace; export contains only own-tenant data and excludes raw tokens; archived workspace denies new operations; cross-tenant tests cover reads, writes, export, queue, upload key, notification target and payment metadata.

### 3.5 Environments/providers
No flags/providers; tenant context carries workspace environment value; local/test use PostgreSQL 17.

## 4. Acceptance scenarios
1. Active workspace yields tenant context with workspace ID/tenant ID and required permission; archived/missing/foreign workspace rejects (`test/neo-core-tenant-isolation.test.ts`).
2. Spoofed tenant/workspace/owner payloads, outbox commands, storage keys, notification targets and payment metadata reject before write/enqueue; matching context succeeds (`test/neo-core-tenant-isolation.test.ts`).
3. Two similarly named workspaces with own roles/members/invitations: cross-tenant reads/mutations/export fail closed; export snapshot contains only own IDs (`test/neo-core-tenant-isolation.test.ts`).
4. Existing #134/#135, Commerce/Homes and full PostgreSQL suites remain green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Outbox command has tenantId and enqueue accepts it | Read `src/shared/durable-queue.ts` | Holds; tenantId defaults to "neo" for legacy; wrapper stamps workspace ID |
| Existing audit/workspace tables have workspace predicates | Read #134/#135 migrations/services | Holds |
| Migration 119 not needed for this slice | Source inspection | No schema change required |

## 6. Architecture references
- `docs/neo-core/TARGET-ARCHITECTURE.md`, ADR-NC-002/012/013.
- `docs/specs/DESIGN-SPEC-0134-business-workspace.md`, `DESIGN-SPEC-0135-membership-rbac.md`.
- `platform/neo-api/AGENTS.md` ownership/isolation rules.

## 7. Alternatives considered
| Option | Rejected because |
|---|---|
| Rely on services remembering tenant predicates | Easy to omit in future jobs/uploads/exports; central context/guards fail closed. |
| Rewrite legacy tables/RLS now | High blast radius to Commerce/Homes; additive boundaries first. |
| Store raw tenant IDs from payloads | Spoofing risk; context must be server-resolved. |

## 8. Trade-offs
- Guards validate context/payload boundaries; database-level RLS remains future work.
- Archived workspace denies new operations; listing/archival still works via #134 service.
- No schema change keeps migration risk low.

## 9. Rollout/rollback
Additive module/tests/docs on integration branch; no flag/route/provider. Revert application commit; no schema change.

## 10. Success metrics
Cross-tenant access matrix passes; #137/#139+ services can depend on one context.

## 11. Future work
- Public tokens — `[deferred → #137: secure public access tokens]`
- Workspace audit/retention — `[deferred → #138: workspace audit retention privacy]`
- Application records/forms — `[deferred → #139: application definition schema/compiler]`

## 12. Open questions
None for this slice.
