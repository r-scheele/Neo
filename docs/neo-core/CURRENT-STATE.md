# Neo Core Current State

## Verified programme base

- **Base commit:** `32286c271e70001e6b0005c838c2aaf90cce5db6` (`main`, Merge pull request #127)
- **Baseline verification worktree:** `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0128-neo-core`
- **Baseline verification branch:** `ab/docs-0128-neo-core-programme` (branched from the base commit)
- **Base verification time:** 2026-12-15 (UTC)
- **Runtime used:** Node `v24.16.0`, npm `11.13.0`, PostgreSQL `17.10` (`postgres:17-alpine`)
- **PostgreSQL test target:** `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_0128`
  via Docker container `neo-postgres-core-test` on port `5549`.

Port `5432` on this workstation is occupied by an unrelated
`charlottetown-taxi-main-postgres-1` container. The existing `neo-postgres-test`
container could not bind the port; it was left intact. The programme uses the
dedicated port `5549` instance and per-worktree database `neo_test_0128`. Never stop
or remove the unrelated container, and never point tests at a development,
staging or production database.

`npm ci` at the worktree root used a temporary npm cache under `/tmp` because the
sandbox denied writes to `~/.npm`. Root `npm ci` reported dependency advisories across
the mobile/development workspace; the repository's production dependency gate
(`npm audit --omit=dev --audit-level=high` in `platform/neo-api`) passed with zero
vulnerabilities.

## Baseline checks on the base commit

Commands are run from `platform/neo-api` with the Node 24 PATH unless noted. Raw
logs are preserved under `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-core-evidence/baseline/`
(and `/tmp/neo-core-evidence/baseline/`).

| Check | Command | Result |
|---|---|---|
| Environment | `APP_ENV=test APP_URL=http://localhost:3000 DATABASE_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_0128 MOCK_WHATSAPP_PROVIDER=true MOCK_PAYMENT_PROVIDER=true MOCK_LOGISTICS_PROVIDER=true MOCK_AI_PROVIDER=true MOCK_IDENTITY_PROVIDER=true MOCK_UPLOAD_PROVIDER=true npm run env:check` | exit 0 — `Environment OK for test` |
| TypeScript | `npm run typecheck` | exit 0 |
| Documentation | `npm run docs:check` | exit 0 — 25 public pages, 38 topics, 17 public Mermaid diagrams, 758 public internal links, 13 OpenAPI operations across 12 paths; 19 canonical repository files, 21 repository Mermaid diagrams, 89 repository links |
| Production dependency audit | `npm audit --omit=dev --audit-level=high` | exit 0 — `found 0 vulnerabilities` |
| Diff integrity | `git diff --check` | exit 0 |
| Full PostgreSQL suite | `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_0128 npm test` | exit 0 — **1250 tests, 1250 pass, 0 fail, 0 skipped, 0 cancelled**; duration 1,105,659 ms (`full-test.log`) |

The first environment-check invocation omitted `DATABASE_URL` and failed with the
expected `DATABASE_URL is required and must point to Postgres` error. That was an
invocation/environment omission, not a repository failure; the CI-equivalent rerun
above passed. No baseline test failure was observed. No live provider, real message,
real payment, production deployment or production database was used.

## Repository inventory at the base commit

- 284 TypeScript source files across `platform/neo-api/src` and `whatsapp/` (107,811 lines)
- 160 TypeScript test files, 1,250 executed tests on PostgreSQL 17
- 94 forward migrations; 212 distinct tables; latest migration
  `116_homes_profile_photos.sql` (next additive migration number is `117`)
- Platform Core: 20 modules under `platform/neo-api/src/shared/platform/` (2,862 lines)
  providing typed domain registration, turn dispatch, tools, policy, goals, workflow,
  confirmation, persistence, queue, replay, response, observability, versioning and
  data-policy contracts.
- Existing strong infrastructure: PostgreSQL-only runtime, durable inbox/outbox,
  worker claims/leases/retries/reconciliation, signed provider callbacks, payment and
  append-only financial ledger, refunds, payouts, privacy/retention, multi-vertical
  WhatsApp routing, private uploads, audit logs and provider certification gates.

## Audit findings carried into the programme

1. **Existing Platform Core is reusable.** Do not rebuild conversation execution,
   payments, queues, replay, audit or telemetry. Extend them.
2. **Workspace tenancy is the first missing foundation.** `tenant_id` exists in newer
   platform/Homes tables, but routes/services commonly use the literal `"neo"`, and
   older Commerce tables are merchant/user scoped. There is no canonical business
   workspace, organisation membership or configurable workspace RBAC.
3. **Application/process definitions are missing.** Current Core is turn/conversation
   centric; long-lived programmes, public submissions, capacity, approvals, schedules
   and records need a durable application engine.
4. **Dynamic forms and interfaces are missing.** Existing WhatsApp Flows are fixed
   hand-authored contracts and web pages are server-rendered code. Generated
   experiences need validated definitions and a controlled component registry.
5. **Money authority must be reused.** Programme payments must bind to verified
   provider callbacks and existing payment/evidence/ledger infrastructure, not a new
   wallet or screenshot-based paid state.
6. **WhatsApp coordinates; web completes complex tasks.** Secure web surfaces are
   required for dynamic forms, repeating rosters, uploads, payment links, dashboards
   and customer portals; public access needs scoped, expiring, revocable capability
   tokens.

## Programme backlog and GitHub state

- Existing open backlog at the base commit: 42 issues (#84–#125) across milestones
  M0–M7, plus open draft PR #126 for issue #90 (engineering workflow).
- New Neo Core milestone **M8 — Neo Core Platform and Neo Registrations** (GitHub
  milestone 9) with 50 new issues (#128–#177), including five epics, dependency-ordered
  foundation/application/capability issues, four acceptance scenarios, Milestone 0
  records and four research-discovered intelligence gaps.
- Complete reconciled list: [ISSUE-INDEX.md](ISSUE-INDEX.md) and
  [issue-manifest.json](issue-manifest.json).
- `main` triggers the protected production auto-deploy workflow (`production-auto-deploy.yml`).
  Programme changes therefore integrate on an isolated programme integration branch
  and are proposed to `main` only through a final reviewable pull request. No
  programme change has been pushed to `main`.

## Milestone 0 integration and Milestone 1 progress

- Milestone 0 records, open-source research, target architecture/ADRs, traceability
  matrix and issue manifest were integrated into `programme/neo-core` through
  PR [#178](https://github.com/r-scheele/Neo/pull/178)
  (implementation commit `9d4ce090f03aa4bfce8937bcacd95c83582e869f`).
- Issue [#134](https://github.com/r-scheele/Neo/issues/134) adds the canonical
  business workspace foundation: additive migration
  `117_neo_core_workspaces.sql`, `platform/neo-api/src/neo-core/workspaces.ts`,
  focused PostgreSQL tests and ADR-NC-012. It uses the canonical `users` participant
  as owner, workspace ID as tenant key, atomic audit evidence, owner-scoped reads and
  idempotent archive. Membership/RBAC (#135), tenant enforcement (#136), public
  tokens (#137) and extended audit/retention (#138) remain deferred.
- Issue [#135](https://github.com/r-scheele/Neo/issues/135) adds workspace
  memberships, seeded system/custom role templates, member scopes and invitations in
  migration `118_neo_workspace_membership.sql` and
  `platform/neo-api/src/neo-core/membership.ts`, with a deny-by-default backend
  authorizer, owner protection, separation of duties and atomic audited membership
  changes. Workspace creation now seeds an explicit active owner membership and role
  templates. Tenant enforcement (#136), public tokens (#137), extended audit/retention
  (#138) and application-scoped surfaces (#152) remain deferred.
- Issue [#136](https://github.com/r-scheele/Neo/issues/136) adds the server-resolved
  Neo Core tenant context and reusable boundary guards in
  `platform/neo-api/src/neo-core/tenant-isolation.ts`: recursive payload spoof/cycle/
  depth rejection, tenant-scoped storage keys, outbox/notification/payment metadata
  guards backed by the existing durable queue, and a permission-checked own-tenant
  workspace export snapshot with no token hashes. No schema change; legacy Commerce/
  Homes authority remains untouched. Public tokens (#137), extended audit/retention
  (#138) and application workflows (#139+) remain deferred.
- Issue [#137](https://github.com/r-scheele/Neo/issues/137) adds secure workspace-bound
  public access tokens in migration `119_neo_public_access_tokens.sql` and
  `platform/neo-api/src/neo-core/public-access.ts`: hash-only token storage, bounded
  scopes/capabilities, expiry, optional max uses/redeem, idempotent revocation, generic
  fail-closed resolution, optional shared-bucket rate limiting and redacted issuance/
  revocation audit evidence. Future registration/status/document pages (#147/#148)
  consume this service.
- Issue [#138](https://github.com/r-scheele/Neo/issues/138) adds immutable workspace
  audit events in migration `120_neo_workspace_audit.sql` and
  `platform/neo-api/src/neo-core/workspace-audit.ts` (advisory-serialized monotonic
  sequence-ordered digest chain, Postgres UPDATE/DELETE/TRUNCATE immutability triggers,
  bounded redacted metadata excluding tokens/phones/emails/address/location, permission-
  checked own-tenant reads and chain verification), legacy+immutable audit appends from
  workspace/membership/public-token actions, and `src/neo-core/data-classification.ts`
  with a migration coverage ratchet for every new `neo_*` table.
- Issue [#139](https://github.com/r-scheele/Neo/issues/139) adds the versioned
  application-definition contract and deterministic compiler/validator in
  `platform/neo-api/src/neo-core/application-definition.ts` with built-in football
  competition and training academy fixtures in `application-examples.ts`. It covers
  records/fields, forms with repeatable sections and declarative conditions, roles,
  workflow stages/transitions, capacity, payments/instalments, capabilities,
  pages/components and scheduled actions; rejects unknown/unsafe/template keys,
  cycles, dead references, unbounded values and unsupported capabilities with
  actionable paths; canonicalises keyed collections and hashes contract v1 with
  SHA-256. No migration. Version lifecycle/compatibility (#140) and runtime (#141)
  remain deferred.
- Issue [#140](https://github.com/r-scheele/Neo/issues/140) adds application-definition
  lifecycle persistence in migration `121_neo_application_versions.sql` and
  `platform/neo-api/src/neo-core/application-lifecycle.ts`: workspace-scoped draft
  create/update with #139 canonical compilation; preview with digest/compatibility;
  preview-confirmed publish with stale-digest rejection, same-digest idempotency,
  sequential version numbering and exact incompatible-path acknowledgement; immutable
  published versions with Postgres UPDATE/DELETE trigger; replay with digest integrity
  verification; retirement; and explicit compatibility analysis for additive/optional/
  rename/incompatible changes. Mutations use #136 tenant context, #138 immutable audit and
  existing legacy audit rows; submissions/capacity runtime (#141) and UI surfaces (#150)
  remain deferred.
- Issue [#139](https://github.com/r-scheele/Neo/issues/139) adds the versioned
  application-definition contract and deterministic compiler/validator with
  code-unit canonical ordering/digest, accessor/non-JSON hardening and built-in
  football/academy fixtures; commit `d755cd969713b3b54deddc20272acc5313efe3bc`,
  PR [#184](https://github.com/r-scheele/Neo/pull/184) pending integration.
- Issue [#141](https://github.com/r-scheele/Neo/issues/141) adds programme runtime
  persistence in migration `122_neo_programme_runtime.sql` and
  `platform/neo-api/src/neo-core/programme-runtime.ts`: programme instances bound to
  immutable definition versions with effective capacity; application/participant
  submissions; explicit idempotent lifecycle transitions authorized through #136/#135
  and audited via #138; concurrency-safe capacity reservation under instance row lock
  plus participant min/max and registration-window (opened_at/closes_at) enforcement via
  the injected clock; capacity-change proposals/approvals; deduplicated payment evidence
  events with refund_required flagging; and data-derived capacity/amount summaries
  (football 32 teams/576 players/₦3.2m; academy 200 students/₦30m).
  Dynamic forms (#144), public pages/portals (#147), documents (#148), payment
  initiation/refunds (#149) and HTTP/generated admin interfaces (#145/#147) remain deferred.
- Issue [#140](https://github.com/r-scheele/Neo/issues/140) adds application-definition
  lifecycle persistence in migration `121_neo_application_versions.sql` and
  `platform/neo-api/src/neo-core/application-lifecycle.ts`: draft/preview/publish/retire/
  replay lifecycle, stale-preview rejection, idempotent publish, sequential immutable
  versions with UPDATE/DELETE trigger, fail-closed compatibility analysis/rename
  mappings/explicit acknowledgement, wrapped concurrent conflicts and classification
  registry entries; commit `e47d1ba6bf450bfac937a6eb3608e3b6d83cb730`, PR
  [#185](https://github.com/r-scheele/Neo/pull/185) pending integration.
- Issue [#142](https://github.com/r-scheele/Neo/issues/142) adds definition-driven generic
  records in migration `123_neo_generic_records.sql` and
  `platform/neo-api/src/neo-core/generic-records.ts`: bounded JSON record validation against
  replayed immutable definition versions, explicit many-to-many relationships validated by
  reference fields, append-only record history with a Postgres UPDATE/DELETE trigger and an
  `ON DELETE RESTRICT` record FK, duplicate detection persisted per record (a key normalized per
  field type — trim + NFC, case-insensitive email/identifier/text, canonical E.164 digits for phone
  with a leading `+` stripped, empty == absent — plus a SHA-256 hash, partial unique index,
  re-checked on update; restore/bulk restore pre-check a reactivated key and throw `duplicate`),
  required reference fields satisfied by initial links on create with unlink-last rejection and
  up-front CSV import rejection, empty/whitespace-only text-like values canonicalized as absent,
  email/phone length bounds, archive/restore/bounded
  bulk actions (max 100, single programme instance), allowlisted filter/sort/group/pagination
  queries, previewed idempotent CSV import and tenant-scoped CSV export with bijective type-aware
  formula neutralization and a `truncated` flag. Reads require `programme.read`
  and mutations/import/export require `programme.manage` via #136 tenant context (export can
  exfiltrate a dataset and writes a counts/type-only audit event); mutations use one global lock
  order (instance row, then record rows sorted by id), are audited via #138 and map
  `23505`/`40P01`/`40001` to domain errors. Dynamic
  forms (#144), generated interfaces (#145), public pages (#147), documents (#148), payments
  (#149) and Excel/XLSX export (#160) remain deferred.
- Current issue worktree: `/Users/Abdul/Desktop/code/neo-app/.worktrees/neo-wt-0142-generic-records`
  on branch `ab/feat-0142-generic-records`; isolated test database
  `neo_test_0142_r2` on port `5549`.

## Known boundaries and external gates

- No production deployment or production database changes.
- No real payments, refunds, payouts, WhatsApp messages or provider mutations.
- No live third-party integration or paid infrastructure is provisioned.
- Live provider certification, physical-device qualification, paid-service accounts
  and customer-based commercial validation remain external gates tracked by their
  existing/new issues. Local mock/sandbox evidence is not production readiness.
