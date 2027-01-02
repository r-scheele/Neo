# Neo Core Architecture Decisions

These records capture significant decisions for the Neo Core programme. They extend
the existing architecture in [the engineering handbook](../handbook/02-system-architecture.md)
and [the multi-vertical platform audit](../audits/neo-multi-vertical-platform-audit.md).

## ADR-NC-001 — Retain one modular monolith

- **Status:** Accepted
- **Context:** Neo already runs one Node.js/TypeScript backend and one PostgreSQL source
  of truth. Platform Core, Commerce and Homes boundaries are enforced in source and
  tests. New business workflows need shared transactions, migrations and operational
  simplicity.
- **Decision:** Extend the existing modular monolith. Add a business-workspace and
  application-engine domain inside the repository with explicit contracts and
  tenant-scoped services. Do not create microservices, a separate repository or
  separate runtimes now.
- **Consequences:** Transactions and migrations remain coherent. Import and dependency
  boundaries must be enforced by code review and tests. Revisit service separation
  only after measured ownership or scaling pressure appears.

## ADR-NC-002 — Workspace tenancy is a first-class foundation

- **Status:** Accepted
- **Context:** `tenant_id` exists in newer platform/Homes tables, but many paths use
  the literal `"neo"` and older Commerce tables are merchant/user scoped. A
  registration product needs multiple businesses, owners, members and staff scopes.
- **Decision:** Introduce canonical business workspace/organisation identity linked to
  canonical participants, with owner, membership, roles and scopes. Every new
  application query, background job, upload, notification, payment record, export and
  generated interface requires server-bound tenant context.
- **Consequences:** Adding a `tenant_id` column is not sufficient. Cross-tenant denial
  tests are mandatory. Legacy Commerce/Homes tables are not rewritten speculatively;
  compatibility paths and exceptions are documented and verified.

## ADR-NC-003 — Declarative, versioned application definitions

- **Status:** Accepted
- **Context:** Football, academy, document collection and travel need different forms,
  rules and pages on shared infrastructure. A bespoke schema or code branch for each
  vertical would not be reusable.
- **Decision:** Applications are described by a strict versioned JSON definition
  covering records, forms, fields, conditions, repeatable sections, capacity, payments,
  approvals, roles, schedules and pages. A deterministic compiler validates it. Draft
  definitions publish as immutable versions; historical submissions retain their
  version and compatible migrations are explicit.
- **Consequences:** The definition schema is a versioned contract with golden tests.
  Domain-specific rules remain configuration or isolated extensions, not generic-engine
  conditionals. Unknown or unsafe constructs fail closed.

## ADR-NC-004 — AI proposes configuration; deterministic software executes

- **Status:** Accepted
- **Context:** Natural-language application creation is valuable, but unrestricted
  model output is unsafe, expensive and hard to test. Existing Neo safety separates
  language understanding from deterministic execution.
- **Decision:** The model extracts intent and proposes a validated definition or diff.
  A deterministic compiler validates it, policy/permission checks run, the owner sees
  a preview and explicitly confirms publication. Runtime execution is deterministic.
- **Consequences:** The model never emits executable JavaScript, SQL, templates or
  arbitrary UI. Planner failures preserve a safe state. Evaluation covers valid,
  ambiguous, missing-information, invalid and injection-like requests with zero writes
  before confirmation.

## ADR-NC-005 — Reuse existing money authority

- **Status:** Accepted
- **Context:** Neo already has signed payment callbacks, payment evidence, append-only
  financial journals, refunds, payouts, reconciliation and receipts. Commerce depends
  on those invariants.
- **Decision:** Programme payment management binds to existing verified payment and
  evidence infrastructure. It adds payment requirements, links, instalments,
  allocations, balances and receipts without creating a parallel wallet, ledger or
  provider integration. Live funds movement still requires exact provider
  certification and eligible merchant accounts.
- **Consequences:** Customer claims, screenshots and AI text never establish payment.
  Delayed, duplicate or mismatched callbacks converge deterministically. Existing
  Commerce payment tests remain authoritative.

## ADR-NC-006 — Secure web surfaces for complex interaction and public access

- **Status:** Accepted
- **Context:** WhatsApp is the primary conversational entry point, but arbitrary
  dynamic forms, 18-player rosters, document uploads, dashboards and public payment
  pages are not suitable for fixed hand-authored WhatsApp Flows. Shareable links need
  unauthenticated or limited-capability access.
- **Decision:** WhatsApp coordinates the relationship and simple choices; secure web
  pages handle complex forms, uploads, payments, dashboards and portals. Public pages
  use scoped, expiring, revocable capability tokens or secure sessions with rate limits,
  anti-enumeration and server-side ownership checks.
- **Consequences:** Public token and document security are foundational issues. No raw
  record IDs, secrets or cross-tenant projections appear in links or pages.

## ADR-NC-007 — Controlled component registry for generated interfaces

- **Status:** Accepted
- **Context:** Chat is poor for inspecting many records, comparing packages, reviewing
  documents or managing approvals. Generated interfaces must remain safe, accessible
  and consistent.
- **Decision:** Pages are composed from a controlled registry of vetted components
  (tables, forms, charts, uploaders, calendars, financial summaries, approval cards,
  profiles, timelines, Kanban, filters, payment components, navigation, registration
  pages and reports) driven by validated definitions and permission-checked loaders.
- **Consequences:** Unknown components or unsafe props fail closed. Models select from
  the registry; they never emit arbitrary HTML or scripts. Server-side rendering and
  tests enforce escaping, CSRF/session boundaries and tenant scoping.

## ADR-NC-008 — Programme integration branch protects production deployment

- **Status:** Accepted
- **Context:** Pushing to `main` triggers the repository's protected production
  auto-deploy workflow. The programme directive permits development integration but
  forbids production deployment and production database changes.
- **Decision:** Programme implementation pulls into an isolated programme integration
  branch. Individual issue branches target that branch. `main` remains unchanged until
  a final reviewable integration pull request; no programme work bypasses required
  checks, reviews or environment protections.
- **Consequences:** Dependent issues can progress without deploying. The final
  integration handoff clearly identifies remaining review, external and production
  gates.

## ADR-NC-009 — Three distinct capacity and payment facts

- **Status:** Accepted
- **Context:** Registration programmes can receive more applications than capacity and
  may require payment before or after approval. Treating every started application as
  a taken place, or accepting payment for an unavailable place, causes oversubscription
  or avoidable refunds.
- **Decision:** Model applications, reserved places, verified payments and accepted
  places as separate facts owned by the programme lifecycle. Define transitions in the
  validated programme rules and enforce them with PostgreSQL concurrency controls.
  Capacity changes and delayed payment notifications converge without double-counting.
- **Consequences:** Acceptance criteria for football and academy derive counts and
  maximum fees from authoritative records. Capacity races and delayed-callback tests
  are mandatory.

## ADR-NC-010 — Preserve existing Platform Core and provider boundaries

- **Status:** Accepted
- **Context:** Neo Platform Core already owns actor/session binding, authorization
  order, confirmations, idempotency, dependency execution, goals, replay, grounded
  responses, telemetry and durable queue delivery. Provider safety is fail-closed.
- **Decision:** Extend Platform Core with domain-neutral application contracts where
  needed. Reuse existing queues, payments, storage, uploads, identity and audit.
  External open-source patterns are adopted only when they demonstrably improve Neo
  and are licence-compatible; no unnecessary framework dependency or replacement of
  working infrastructure.
- **Consequences:** Persistent-agent research decisions are recorded in
  [OPEN-SOURCE-RESEARCH.md](OPEN-SOURCE-RESEARCH.md). New capabilities require tests at
  the strongest real boundary and must preserve Commerce/Homes suites.

## ADR-NC-011 — Affordability through deterministic execution

- **Status:** Accepted
- **Context:** The target market is price-sensitive. Making every interaction depend on
  expensive inference would undermine affordability and reliability.
- **Decision:** Use AI where interpretation, generation or explanation helps. Use
  conventional deterministic services, database queries, verified provider callbacks
  and durable jobs for predictable work. Track model usage and task cost where the
  existing infrastructure exposes it; enforce bounded budgets for automated work.
- **Consequences:** Fast paths such as balance arithmetic, permission checks,
  submission persistence, reminders and receipt rendering never require a model call.
  Model routing and cost observability issues remain part of the programme.

## ADR-NC-012 — Workspace ID is the tenant key for new Neo Core data

- **Status:** Accepted
- **Context:** New Neo Core application tables need one stable tenant key. Legacy
  Commerce tables use merchant/user ownership and legacy Homes tables use the
  `"neo-homes"`/literal tenant convention. Rewriting those tables would risk the
  preserved Commerce/Homes behaviour.
- **Decision:** The canonical `neo_workspaces` record owns the tenant identity. The
  workspace's server-generated `id` is its tenant key (`tenantId`) and every new Neo
  Core application table references it as `tenant_id` with server-bound workspace
  context. Existing Commerce/Homes tables are not rewritten or backfilled in this
  slice; they keep their existing authority boundaries until an explicit future
  migration proves compatibility. Workspace creation/archival is owner-only and
  audited atomically; membership/RBAC is added in #135 and cross-workflow enforcement
  in #136.
- **Consequences:** New code must never accept a client-supplied tenant/owner ID or
  fall back to the literal `"neo"`. Legacy exceptions are explicit and tested for
  non-regression. A future migration must map any legacy records only with verified
  ownership and an idempotent backfill; no speculative rewrite is authorised.

## ADR-NC-013 — Workspace membership and scoped permissions use one backend authorizer

- **Status:** Accepted
- **Context:** Issue #134 gives each workspace a canonical owner and tenant key.
  Delegated operations need invitations, configurable roles, branch/application scopes
  and immediate revocation without widening global Commerce/Homes/admin roles.
- **Decision:** Membership is stored per workspace with a fixed versioned permission
  catalog and seeded system role templates; custom roles may use only catalog
  permissions and can never grant more than the actor holds. A member can have
  workspace, branch or application scopes. Invitations are high-entropy single-use
  tokens with expiry, revocable status and only a SHA-256 hash stored. One
  deny-by-default backend authorizer loads current membership/role/scopes and protects
  the workspace owner from role/status changes or escalation. Sensitive refund approval
  enforces separation of duties against the initiating actor. Permission and membership
  mutations are audited atomically with tokens/phones excluded from audit snapshots.
- **Consequences:** Channel, HTTP and worker callers must use the authorizer instead of
  inspecting UI state. Branch/application scope references are validated strings until
  the application engine owns concrete branch/application records. Membership changes
  take effect on the next authorization without cache invalidation.


## ADR-NC-014 — One server-resolved tenant context and boundary guards for new Neo Core work

- **Status:** Accepted
- **Context:** Canonical workspaces (#134), membership/scopes (#135) and public tokens
  (#137) plus future application workflows need one consistent tenant boundary for
  requests, jobs, uploads, notifications, payment metadata and exports. A tenant
  column or service convention alone cannot stop spoofed payload/queue/storage values.
- **Decision:** New Neo Core operations resolve an immutable tenant context from an
  authenticated actor, workspace, required permission/scope and active workspace
  status. Reusable guards validate recursive payloads, storage keys, outbox commands,
  notification targets and payment metadata against that context and stamp server-owned
  tenant/workspace values; workspace export requires the audit permission and returns
  only own-tenant rows. Legacy Commerce/Homes paths retain their existing authorities.
- **Consequences:** New services/jobs must accept the resolved context rather than raw
  client tenant IDs. Archived workspaces reject new tenant operations. Guard modules
  can be reused by #137/#139+ without schema changes; legacy tables remain outside this
  boundary until an explicit migration proves compatibility.


## ADR-NC-015 — Public access tokens are hashed, scoped capabilities with fail-closed verification

- **Status:** Accepted
- **Context:** Registration links, applicant portals and status pages need limited
  unauthenticated access without exposing raw record IDs or cross-workspace data (#137).
- **Decision:** Workspace-authorized actors issue high-entropy 256-bit tokens bound to a
  workspace, scope type/reference and bounded capability subset. Only SHA-256 hashes are
  stored; raw tokens are returned once. Resolution verifies active status, expiry,
  optional use limit, workspace/scope/capability match and optional rate limit, and
  fails closed with one generic message for invalid, expired, revoked, tampered,
  mismatched or exhausted tokens. Audit snapshots exclude raw tokens and hashes.
- **Consequences:** Future public pages (#147) must resolve through this service and
  enforce returned scope/capabilities. Issuance currently uses the workspace-admin
  permission until application-specific permission names arrive. Raw tokens are never
  logged, stored or reused as database identifiers.


## ADR-NC-016 — Immutable workspace audit events and explicit data classification

- **Status:** Accepted
- **Context:** New Neo Core workspace/membership/public-token actions need a
  tenant-scoped immutable audit trail with correlation and tamper evidence, plus
  explicit privacy classification and retention/deletion boundaries for new tables
  (#138). Legacy audit_logs are mutable and unclassified.
- **Decision:** Each consequential Neo Core action appends a digest-chained event to
  `neo_workspace_audit_events` inside the same transaction as its state change; Postgres
  triggers reject UPDATE/DELETE. Metadata is bounded and redacts sensitive keys
  (tokens/secrets/phones/emails); reads require `workspace.view_audit` through the #136
  tenant context and are workspace-scoped; chain verification detects tampering. A
  versioned code registry classifies every new `neo_*` table with category, sensitive
  fields, retention, deletion method and legal-hold support, enforced by a migration
  coverage ratchet test.
- A form submission saves its audit events with one insert at the end of its transaction
  (`withNeoWorkspaceAuditBatch`), and new roster rows with one insert too. The first event
  still locks the workspace chain, and every event takes its number and digest when it is
  recorded, so the chain is the one separate inserts would write. This keeps the time a team
  registration holds the programme lock independent of the number of new players.
- Workspace change history also requires ownership. It pages through 50 events at a
  time and shows only approved permission, application publication and retirement,
  and public access grant details. Application scopes and programme-scoped grants
  resolve to application and programme keys within the same workspace.
  Invitation creation, acceptance and revocation, and member addition, access changes,
  suspension, reactivation and revocation show the scope, affected invitee or member,
  and actor using short references. Actor labels use the event-time role when recorded.
  The current label shows an inactive membership's status, or the active role when
  the event did not record a role. Contact details, public grant credentials and
  free-text labels stay out of the view.
- **Consequences:** PII must stay out of audit metadata because historical events are
  immutable; privacy erasure/pseudonymization for new tables is declared in the registry
  and completed with #105. Legacy `audit_logs` remain during transition; future
  application/payment/document producers must use the same helper/service.


## ADR-NC-017 — Application definitions are strict versioned data with a deterministic digest

- **Status:** Accepted
- **Context:** Model-emitted code or loose JSON cannot be safely validated, versioned,
  previewed or replayed (#139). Registration programmes, forms, records, approvals,
  capacity, payments and pages need a declarative contract shared across verticals.
- **Decision:** Application definitions use explicit contract version 1 with strict
  allowed keys, bounded sizes/counts/depths/strings, enum/type checks, declarative
  conditions, reference validation, cycle rejection and no eval/Function/SQL/template
  execution. Inputs canonicalise deterministically (sorted object keys and keyed
  collections) and hash with SHA-256 for preview/version identity. Generic engine code
  contains no vertical-specific rules; football and academy built-in fixtures live as
  data in a separate examples module.
- **Consequences:** New schema capabilities require a contract version bump and #140
  compatibility analysis. Conditions stay bounded/declarative; arbitrary expressions
  remain forbidden. Runtime surfaces (#140+) consume compiled definitions/digests.


## ADR-NC-018 — Published application versions are immutable and draft edits never rewrite history

- **Status:** Accepted
- **Context:** A programme's form/rules may change over months while existing submissions
  and running instances must replay their original behaviour (#140). Mutable published
  definitions or raw JSON comparison would break replay and create false incompatibilities.
- **Decision:** Mutable workspace-scoped drafts store canonical compiled JSON + digest;
  publish requires the exact current preview digest, analyses compatibility against the
  latest published version using canonical (key-order-independent) comparison, supports
  one-to-one rename mappings, and fails closed on incompatible changes unless the exact
  sorted incompatible paths are explicitly acknowledged. Published versions are immutable
  rows (Postgres UPDATE/DELETE trigger) with sequential version numbers and digest
  uniqueness per definition; same-digest republish is idempotent. Retirement stops new
  edits/publishes while historical versions remain replayable and digest-verified.
- **Consequences:** No destructive rewrite of stored answers; incompatibility is explicit
  and auditable. Runtime submissions/instances (#141) bind to a version id and use replay
  on read. New change types require analyzer/contract updates.


## ADR-NC-019 — Programme capacity is reserved under a database lock and derived from records

- **Status:** Accepted
- **Context:** Registration programmes must survive process restart, accept concurrent
  submissions without oversubscription, bind submissions to immutable definition
  versions and keep vertical invariants data-derived (#141).
- **Decision:** Programme instances reference a workspace+definition+immutable version
  and initialise effective capacity from the version's compiled capacity record.
  Submission submission acquires `SELECT ... FOR UPDATE` on the instance row inside a
  transaction, counts occupied application states and validates participant min/max
  before writing; all transitions use an explicit map, server-resolved permissions,
  row locks, idempotent target-state returns and immutable+legacy audit events.
  Capacity-change proposals are separate rows; approval locks the instance, fails
  closed below occupied places, updates effective max and audits. Payment evidence
  events are unique per workspace+provider key and never reoccupy released capacity;
  verified payment on withdrawn/rejected applications flags refund_required.
- **Consequences:** Instance-row locking serializes submissions per programme
  (correctness over parallel writes); vertical limits/amounts come from definition
  data, never engine constants. Provider money movement/refund execution remains #149.


## ADR-NC-020 — Generic records are validated JSON with explicit relationships and append-only history

- **Status:** Accepted
- **Context:** Programmes need reusable record types (teams/players, students/courses/payments,
  travel groups) without per-customer tables or model-supplied SQL, with tenant isolation,
  bounded queries, import/export and history (#142).
- **Decision:** Definition records/fields/reference fields drive strict validation of bounded
  JSON record rows bound to a programme instance; relationships are explicit edge rows validated
  against reference fields; every create/update/archive/restore/relationship/import mutation
  appends immutable revision history (Postgres UPDATE/DELETE trigger with an `ON DELETE RESTRICT`
  record FK). Relation and history foreign keys include the workspace and instance. Reads require `programme.read` and mutations/import/export require `programme.manage`
  (server-resolved tenant context, never `workspace.read`; export can exfiltrate a dataset and is
  audited with counts/type only). Mutations use one global lock order (instance row, then record
  rows sorted by id; bulk actions require a single instance) and map `23505`/`40P01`/`40001` to
  domain errors. Reference fields are excluded from inline record data and are satisfied through
  initial links on create or linkRecordRelationships; a required reference must be satisfied by at
  least one initial link and cannot have its last link unlinked. Duplicate detection is persisted
  per record (a key normalized per field type — trim + Unicode NFC, case-insensitive
  email/identifier/text, canonical E.164 digits for phone with a leading `+` stripped, empty == absent
  — plus a SHA-256 hash, with a partial unique index) and re-checked on update; restore (single and
  bulk) pre-checks a reactivated key under the advisory lock and throws `duplicate` rather than a
  retryable `conflict`. Queries filter/sort/group
  in application code over a bounded snapshot (page 100, window 5000); CSV import requires a validated
  preview (including its normalized `duplicateFields`) and commits atomically and idempotently by
  workspace key/digest; export is tenant-scoped, bounded, excludes archived by default, returns a
  `truncated` flag when the 5,000-row or 8,000,000-byte cap is exceeded, and neutralizes spreadsheet formula prefixes with a
  bijective rule (a text-like or non-E.164 phone value is prefixed with `'` when it starts with `'`
  or, after leading Unicode whitespace, with `=`, `+`, `-`, `@`), preserving `+` for valid E.164 phone
  numbers and `-` for number fields, with import reversing the prefix for round-trip.
- **Consequences:** No arbitrary DDL/SQL/model expressions; large datasets may later need indexed
  projections. Privacy erasure of record/history PII is declared in the classification registry and
  coordinated with #105; historical version replay remains unchanged.

## ADR-NC-021 — Published versions govern programme approval

Issue [#143](https://github.com/r-scheele/Neo/issues/143) binds each run to the immutable
programme version and the submitted answers. The programme and submission locks serialize
votes, changes, withdrawal and escalation. The last decision goes through the existing
submission transition and payment reconciliation in the same transaction as the decision
history and audit. Existing programme versions can keep their original review paths.

Decision previews are short-lived and tied to the authenticated session and the exact
review action. For a sensitive step, a trusted channel must deliver a separate one-time
proof. Role and application scope are rechecked at confirmation. Reviewer cards, queues,
and submitter notifications are backend projections for the generated interfaces in #145.
