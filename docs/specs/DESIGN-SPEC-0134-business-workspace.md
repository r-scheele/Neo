# DESIGN-SPEC-0134: Canonical business workspace identity and tenant boundary

**One-line summary:** Adds a canonical business workspace owned by an authenticated canonical participant and treats the workspace ID as the tenant key for new Neo Core application data without rewriting Commerce or Homes.
**Tracking issue:** #134
**Workflow path:** `design-eng-implement` (consolidated spec/plan in this issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
Neo has Commerce merchants and Homes participants but no canonical business workspace or organisation identity. Newer platform tables carry `tenant_id` while services/routes use the literal `"neo"`; older Commerce tables are merchant/user scoped. Neo Registrations needs multiple businesses, one owner operating multiple workspaces, and a tenant key that every new application query, job, upload, notification, payment and export can bind to. Adding workspace IDs directly to each feature table would create inconsistent ownership and isolation gaps.

## 2. Scope and non-goals
### In scope
- Additive migration `117_neo_core_workspaces.sql` with canonical `neo_workspaces` records.
- Server-owned service API for create/list/read/archive with actor-derived ownership, validation, duplicate slug protection, idempotent archive and atomic audit evidence.
- Workspace ID as the canonical tenant key for new Neo Core tables; workspace carries environment, country, optional city/region, timezone, locale, currency, business type and display name/slug.
- ADR and handoff updates documenting tenancy model, legacy exceptions and migration/backfill strategy.

### Not in this spec
- Deferred: membership/invitations/RBAC (#135), tenant isolation enforcement across new workflows (#136), public tokens (#137), workspace audit/retention expansion (#138).
- Separate surfaces: Commerce merchants/stores and Homes participant tables are not rewritten; compatibility remains.
- Gates: none for local implementation; production deployment and production DB remain out of scope.

### Preserved behaviors
- All existing Commerce and Homes tests (1,250 baseline tests) remain unchanged.
- Existing `users` table remains the canonical participant record; workspace owner is linked to it rather than duplicating identity.

## 3. Design
### 3.1 Overview and flow
An authenticated canonical user creates a workspace. The backend derives the owner exclusively from the actor record; client-supplied owner/tenant IDs never establish ownership. Each workspace has a stable `id` generated server-side; that ID is the tenant key that future Neo Core tables reference as `tenant_id`. Reads and archives require both actor and workspace ID and fail closed across owners until membership (#135) adds delegated access.

```mermaid
flowchart LR
    Actor["Authenticated canonical user"] --> Service["Neo workspace service"]
    Service --> Users[("users")]
    Service --> Workspace[("neo_workspaces")]
    Service --> Audit[("audit_logs")]
```

### 3.2 Components, channels, and interfaces
New module `platform/neo-api/src/neo-core/workspaces.ts` exports record/input types, error class, validation helpers and:
- `createNeoWorkspace(db, input)` — actor user must exist; owner derived; slug generated if omitted; audit action `neo.workspace.created`.
- `getNeoWorkspaceForActor(db, { actorUserId, workspaceId })` — returns only owned workspace; unknown/foreign IDs produce the same safe not-found error.
- `listNeoWorkspacesForActor(db, { actorUserId })` — active/archived owned workspaces ordered deterministically.
- `archiveNeoWorkspace(db, { actorUserId, workspaceId, now? })` — owner-only; already archived is an idempotent read; transition writes `archived_at` and audit `neo.workspace.archived`.
No HTTP route or channel rendering is added in #134; future auth/channel layers must resolve the actor server-side before calling this service.

### 3.3 Data model and migrations
`neo_workspaces`:
- `id TEXT PRIMARY KEY` (UUID; canonical tenant key)
- `owner_user_id TEXT NOT NULL REFERENCES users(id)`
- `name TEXT NOT NULL`, `slug TEXT NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('active','archived'))`
- `business_type TEXT`, `address TEXT`, `country_code TEXT NOT NULL`, `city TEXT`, `region TEXT`
- `timezone TEXT NOT NULL`, `locale TEXT NOT NULL`, `currency TEXT NOT NULL`
- `environment TEXT NOT NULL CHECK (environment IN ('local','test','staging','production'))`
- `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `archived_at TEXT`
- `UNIQUE (owner_user_id, slug)`; `CHECK ((status = 'archived') = (archived_at IS NOT NULL))`
- index on `(owner_user_id, status, created_at, id)`.
Audit uses existing `audit_logs` with entity type `neo_workspace`, entity ID workspace ID, actor type/id canonical user, action and redacted before/after snapshots; insert is in the same transaction as the mutation so audit failure rolls back.

### 3.4 Security, privacy, and trust boundaries
- Actor is loaded from `users`; owner is never read from client input. Extra/spoofed owner, tenant, workspace-id or unknown fields are rejected by service input validation.
- Read/archive require owner match and return generic `Workspace not found` for foreign/missing IDs.
- No public exposure, no private uploads, no payment data. Workspace metadata is non-secret; audit snapshots contain only workspace fields.
- No raw identifiers in URLs in this slice; future public tokens remain #137.

### 3.5 Environments, feature flags, and provider boundaries
No provider calls or flags. Workspace `environment` is validated and stored explicitly, allowing later environment isolation work (#86) without changing the schema semantics. Local/test use mock providers only; production deployment is out of scope.

## 4. Acceptance scenarios
1. Given a canonical user, when they create workspaces and list/read/archive one, then records persist on PostgreSQL 17, default locale/timezone/currency are valid, archived state is idempotent, and audit rows record actor/workspace/action/subject (`test/neo-core-workspace.test.ts`).
2. Given user A and user B, when B tries to read/archive A's workspace or supplies A's ID, then the operation fails closed with no record mutation and no audit (`test/neo-core-workspace.test.ts`).
3. Given spoofed owner/tenant/workspace-id input or invalid name/slug/currency/timezone/environment, when creation is requested, then validation rejects the request and no row is written (`test/neo-core-workspace.test.ts`).
4. Given an injected audit failure, when create or archive runs, then the transaction rolls back and no partial workspace transition persists (`test/neo-core-workspace.test.ts`).
5. Existing Commerce/Homes suites continue to pass unchanged (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Next migration number is 117 | `ls platform/neo-api/db/migrations` at base commit | Head is `116_homes_profile_photos.sql`; 117 additive |
| Existing audit table can store workspace audit entries | Read `src/shared/audit.ts` and `001_identity_core.sql` | `insertAuditLogAsync` accepts actor/action/entity/snapshots; entity type is free text |
| PostgreSQL test helper allocates isolated schema | Read `src/shared/db.ts` (`openTestDatabase`) and existing tests | Holds; real PostgreSQL 17 tests pass baseline |

## 6. Architecture and contract references
- `docs/handbook/02-system-architecture.md` — modular monolith, channel/domain authority boundaries, PostgreSQL invariants.
- `docs/neo-core/TARGET-ARCHITECTURE.md` — workspace/application engine target layers.
- `docs/neo-core/ARCHITECTURE-DECISIONS.md` ADR-NC-002/010/012 — workspace tenancy, Platform Core preservation and workspace ID as tenant key.
- `docs/SEPARATION.md` — source ownership boundaries.

## 7. Alternatives considered
| Option | Rejected because |
|---|---|
| Add workspace_id to each new feature table without a canonical workspace table | No owner/environment/lifecycle authority and repeated identity drift. |
| Rewrite Commerce merchants and Homes participant tables to tenants | High blast radius and violates preserved Commerce/Homes behaviour; additive compatibility is safer. |
| Separate organisation and workspace tables now | Adds membership complexity before #135; workspace is the canonical tenant boundary for this slice and can be extended with organisation links later. |

## 8. Trade-offs
- `neo_workspaces` uses a single owner for now; delegated/shared access and roles wait for #135.
- Existing legacy tables remain outside the new tenant key until explicitly migrated by later issues.
- Workspace state is not yet wired to HTTP/channel auth; callers must pass a server-resolved actor.

## 9. Rollout and rollback
- Rollout: additive migration + service/tests on programme integration branch; no flag needed because no route is live.
- Rollback: revert application commit; migration table remains inert/forward-only. No production deployment.

## 10. Success metrics
Regression absence plus #135/#136 can build membership and isolation on one canonical workspace ID.

## 11. Future work
- Membership, invitations and scoped RBAC — trigger: #134 merged -> `[deferred → #135: organization membership and scoped RBAC]`
- Tenant isolation enforcement and cross-tenant tests across queries/jobs/uploads/exports -> `[deferred → #136: enforce tenant isolation]`
- Public tokens and ownership boundaries -> `[deferred → #137: secure public access tokens]`
- Workspace audit/retention expansion -> `[deferred → #138: workspace audit retention privacy]`

## 12. Open questions
None for this slice.
