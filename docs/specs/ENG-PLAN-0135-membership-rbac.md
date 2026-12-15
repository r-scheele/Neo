# ENG-PLAN-0135: Organisation membership, invitations and scoped RBAC

**Tracking issue:** #135
**Implements:** `docs/specs/DESIGN-SPEC-0135-membership-rbac.md`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Summary
Adds additive migration `118`, `src/neo-core/membership.ts`, owner membership creation/backfill, focused PostgreSQL tests and docs. Main risks are authorization correctness, invitation token handling, owner escalation/removal and atomic audit.

## 2. Shape of change
### 2.1 What changes
Add role templates, members, scopes and hashed single-use invitations scoped to a workspace; authorizer loads current membership and denies by default; workspace creation seeds an owner member.

### 2.2 Structures
- `db/migrations/118_neo_workspace_membership.sql`.
- `src/neo-core/membership.ts`; small update to `src/neo-core/workspaces.ts` to seed owner membership and revoke? no.
- `test/neo-core-membership.test.ts`.
- Docs specs/ADR/current state/manifest/AGENTS updates.

### 2.3 Flow
Invite: permission check -> transaction -> create pending invitation with hashed token -> audit -> return raw token once. Accept: authenticated user -> transaction -> lock invitation -> reject expired/revoked/used -> compare phone -> consume token -> create/update active member/routescopes -> audit. Authorizer: load member+role+scopes by workspace/user -> deny missing/suspended/revoked -> check permission and scope/sod -> return decision. Every service mutation authorizes actor first.

### 2.4 Model/assistant
No planner changes.

### 2.5 Plan coverage checks
- Architecture reuse: `neo_workspaces`, canonical `users`, `audit_logs`, db transaction/lock; new membership module justified.
- Storage consumers: membership service/queries/tests; workspace creation seeds owner member; backfill migration; future #136 authorizer.
- Version compatibility: additive tables/columns, no API route.
- Parallel parity: none.
- External effects: none.
- Approval preconditions: authorizer denies default; owner protections; no client authority.

### 2.6 Tests
`test/neo-core-membership.test.ts` on real PostgreSQL 17: role backfill, invitation token lifecycle, permission matrix/scope denial/cross-workspace, suspension/revocation next-call denial, owner escalation/removal protection, separation of duties, audit failure rollback/no token leakage. Plus full suite.

### 2.7 Security/privacy
Server-resolved actor/workspace; token hash only; no raw tokens in audit/logs; deny-by-default; suspended/revoked membership immediately ineffective; revoked membership is terminal and cannot be reactivated (fresh invitation required); owner protection; invitation/role grants cannot exceed the actor's permissions; refund approval requires a supplied non-self initiator; tests cover IDOR/cross-tenant/expiry/replay/escalation/backfill.

## 3. Environments/flags
No flags/providers; local/test DB only.

## 4. Risky areas
- Migrations: 118 additive with owner backfill.
- Identity/auth: membership/invitation/authorizer; no session/OTP changes.
- Consequential actions/audit: membership/role/invitation changes audited atomically.
- Money/providers/queues/public docs: none.

## 5. Phases
| Step | What | Depends on | Done when |
|---|---|---|---|
| 1 | Migration/service/workspace owner seeding | #134 | focused tests + typecheck |
| 2 | Docs/manifest/evidence + full gate | Step 1 | full checks + independent review pass |

**Phase A: membership and RBAC** (PR `0135A`)
- Read: spec, `workspaces.ts`, `db.ts`, `audit.ts`, `001_identity_core.sql`, #134 tests.
- Change: migration 118, membership service, workspaces owner seeding, tests, docs.
- Done when: focused/full tests, typecheck, docs, programme test and independent review pass.
- Stop and ask if: existing canonical phone/user model conflicts or permission scope cannot remain backward-compatible.

## 6. Migration and compatibility
Forward-only additive migration; **backfill existing workspace owners into owner members/scopes idempotently. Existing `neo_workspaces.owner_user_id` remains authoritative owner protection; no rewrite of existing data beyond additive rows.

## 7. Documentation
Spec/plan, ADR updates if needed, `docs/neo-core/CURRENT-STATE.md`, `CURRENT-STATUS.md`, `HANDOFF.md`, `ISSUE-INDEX.md`, `issue-manifest.json`, `REQUIREMENTS-TRACEABILITY.md` mapping, `platform/neo-api/AGENTS.md`.

## 8. Rollback
Revert app commit/service/docs; additive tables inert. Existing workspace ownership/Commerce/Homes unaffected. No production deploy.
