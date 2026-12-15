# DESIGN-SPEC-0135: Organisation membership, invitations and scoped RBAC

**One-line summary:** Adds workspace membership, single-use invitations, default configurable role templates, branch/application scopes and a deny-by-default backend authorizer so workspace owners can delegate operations without sharing credentials or widening tenant access.
**Tracking issue:** #135
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
Neo's global `USER_ROLES` union and Commerce/Homes ownership checks do not represent delegated membership inside a business workspace. Issue #134 created `neo_workspaces` with a single canonical owner and workspace ID tenant key. Owners need invitations, configurable role templates, branch/application scopes and one backend permission evaluator; suspended/revoked memberships must stop taking effect on the next authenticated request and background job. Existing Commerce/Homes and admin roles must remain unchanged.

## 2. Scope and non-goals
### In scope
- Additive migration `118_neo_workspace_membership.sql`: workspace roles, members, member scopes, invitations and backfill of existing owners; default role templates.
- Services for role templates, invitations, membership lifecycle (invite/existing-user accept/revoke/suspend/reactivate), role/scope changes, and a deny-by-default permission evaluator/authorizer with audit.
- Separation-of-duties support for sensitive permissions such as refund approval; owner protection against lower-role escalation; cross-workspace denial.
- Workspace-ID tenant scoping for all membership tables; tests on PostgreSQL 17.

### Not in this spec
- Deferred: tenant isolation across all application queries/jobs/uploads/exports (#136), public access tokens (#137), extended audit/retention (#138), application-engine record schemas (#139+), HTTP/conversational admin UI (later #150/#151), real auth sessions/OTP changes (existing canonical identity #88 remains).
- Separate surfaces: Commerce merchant roles, Homes staff roles and global admin roles remain unchanged.
- Gates: none local; production deployment and real provisioning are out of scope.

### Preserved behaviors
- Existing Commerce/Homes identity/auth/role tests and all baseline suites remain unchanged.
- #134 workspace ownership/audit behaviour remains valid; existing workspace owners gain an explicit owner membership through idempotent backfill.

## 3. Design
### 3.1 Overview and flow
A workspace owner (or permitted administrator) invites a canonical participant by phone into a role for distinct branch/application scopes. Invitation creation stores only a hashed single-use token with expiry and returns the raw token once to the inviter/test caller. The invited authenticated canonical user accepts inside a transaction; membership becomes active and the token is consumed exactly once. Every protected service calls the authorizer, which loads current membership/role/scopes and denies by default; removed/suspended/revoked access fails on the next call/job. Owner authority cannot be granted/removed by a non-owner; owner role remains explicit.

```mermaid
flowchart LR
    Owner["Workspace owner/admin"] --> Invite["Create/revoke invitation"]
    Invite --> InvTable[("invitations")]
    Invitee["Authenticated canonical user"] --> Accept["Accept invitation"]
    Accept --> Member[("members + scopes")]
    Service["Protected operation/job"] --> Auth["Deny-by-default authorizer"]
    Auth --> Member
    Auth --> Roles[("roles + permissions")]
```

### 3.2 Components, interfaces, repository
`platform/neo-api/src/neo-core/membership.ts` owns role templates, permission catalog, invitation/member services, authorizer and errors. `workspaces.ts` creates an owner membership for newly created workspaces (idempotent with backfill) without changing #134 public semantics. Existing `users` is the canonical participant source; phone comparison is server-side.

Permission catalog is fixed code (versioned `neo-workspace-permissions-v1`): workspace read/manage members/manage roles/view audit; programme read/manage; submission read/review/approve; payment read/manage/refund-approve; document read/review; customer read/message. Role templates: owner (all), administrator (operational except owner/role transfer/sensitive finance?), finance (payment read/manage/refund-approve), branch_manager (workspace-scoped branch operations), reviewer (submission/document read/review/approve within scopes), coordinator (participant/customer operations), customer/participant (own records only). Role templates are editable/creatable only by owner/administrator within allowed permission ceilings; changes cannot exceed actor's own permissions or grant owner role. Custom role keys normalized/validated.

### 3.3 Data model and migration
- `neo_workspace_roles`: `id`, `workspace_id` FK, `key`, `name`, `permissions_json`, `is_system`, `created_by_user_id`, timestamps; `UNIQUE(workspace_id,key)`, system custom protection.
- `neo_workspace_members`: `id`, `workspace_id` FK, `user_id` FK users, `role_id` FK roles, `status` (`active|suspended|revoked`), `invited_by_user_id`, `joined_at`, `updated_at`; `UNIQUE(workspace_id,user_id)`.
- `neo_workspace_member_scopes`: `member_id` FK, `scope_type` (`workspace|branch|application`), `scope_ref`, unique; workspace owner/admin might have workspace scope; others explicit.
- `neo_workspace_invitations`: `id`, `workspace_id`, `invited_phone_number`, `invited_by_user_id`, `role_id`, `token_hash` unique, `status` (`pending|accepted|revoked|expired`), `expires_at`, `accepted_by_user_id`, `accepted_at`, `revoked_at`, `created_at`; no raw token stored.
- Backfill inserts default role rows per existing workspace and one owner membership/scopes for each `neo_workspaces.owner_user_id`, idempotently via `ON CONFLICT DO NOTHING`.
- Audit actions for role created/updated, invitation created/accepted/revoked, member added/suspended/reactivated/revoked, role/scope changed; redacted snapshots.

### 3.4 Security, privacy, trust boundaries
- Actor/owner resolution from canonical `users`; invitation acceptance requires authenticated user phone match; no client-supplied workspace/role/owner authority trusted.
- Invitation tokens are high-entropy, stored only as SHA-256 hash, single-use, expiry-enforced, revocable; no tokens in logs/audit.
- Authorizer reads current DB membership/role/scopes; suspended/revoked/missing membership deny; revoked membership is terminal (reactivation is rejected and re-entry requires a fresh invitation); owner protection and no self-escalation; every grant path (invitation, role creation/update, role change) enforces the actor's permission ceiling; refund approval requires an explicit non-self initiator for separation of duties.
- `now` inputs are explicit clock-injection seams for tests/deterministic callers; production HTTP/channel callers must pass server time or omit it and never trust client-supplied timestamps.
- Membership/invitation data tenant-scoped; phone numbers are covered by privacy classification/deletion hooks (#105/#138 future, schema inventory notes).

### 3.5 Environments, flags, providers
No provider calls/flags. Local/test use PostgreSQL 17; no production provisioning.

## 4. Acceptance scenarios
1. Owner creates a workspace and has owner membership/scope; admin/reviewer/finance/coordinator/customer role templates/backfill exist; existing #134 tests remain green (`test/neo-core-membership.test.ts`).
2. Invite by phone creates hashed single-use expiring token; wrong actor/phone, expired/reused/revoked token fail closed without membership; accept succeeds once and audits (`test/neo-core-membership.test.ts`).
3. Permission matrix: owner/admin/reviewer/finance/coordinator/customer allow/deny across workspace/branch/application scopes; lower role cannot escalate to owner or grant permissions it lacks; cross-workspace access/membership fails (`test/neo-core-membership.test.ts`).
4. Suspending/revoking or changing a member role invalidates the next authorizer check and background-job authorization; owner removal/protection enforced (`test/neo-core-membership.test.ts`).
5. Audit failure rolls back role/invitation/member mutations atomically; audit snapshots contain no raw invitation token (`test/neo-core-membership.test.ts`).
6. Existing Commerce/Homes suites remain unchanged (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| Migration 118 follows #134 migration 117 | `ls db/migrations` and #134 branch | Holds; #117 is latest programme migration |
| Existing users have unique canonical phone numbers | `001_identity_core.sql` unique phone constraint | Holds |
| `audit_logs` entity pattern supports membership entities | `src/shared/audit.ts` free-text entity type | Holds |

## 6. Architecture and contract references
- `docs/neo-core/TARGET-ARCHITECTURE.md`, `ARCHITECTURE-DECISIONS.md` ADR-NC-002/012.
- `docs/specs/DESIGN-SPEC-0134-business-workspace.md`.
- `platform/neo-api/AGENTS.md` auth/ownership rules.

## 7. Alternatives considered
| Option | Rejected because |
|---|---|
| Reuse global `USER_ROLES` for workspace roles | Cannot scope per workspace/branch/application and would weaken separation of duties. |
| Store raw invitation tokens/links | Leaks bearer authority in database/logs/audit. |
| Couple permissions to channel code/UI | Backend enforcement and background jobs need one authority. |

## 8. Trade-offs
- Fixed permission catalog and system templates keep authorization testable; customer-defined permissions are bounded to the catalog.
- Branch/application scope references are validated IDs/strings until application/branch entities exist; future engine links them.
- No HTTP endpoints in #135; channel/web callers must use the service authorizer.

## 9. Rollout and rollback
Additive migration/service/tests on programme integration branch; no flag because no public route. Rollback by reverting application commit; table remains inert.

## 10. Success metrics
Regression absence plus #136 can enforce tenant context using membership/permission checks.

## 11. Future work
- Tenant isolation across new workflows — `[deferred → #136: enforce tenant isolation]`
- Public tokens — `[deferred → #137: secure public access tokens]`
- Workspace audit/retention — `[deferred → #138: workspace audit retention privacy]`
- Application-scoped permissions surfaces — `[deferred → #152: application-scoped permissions/audit]`

## 12. Open questions
None for this slice.
