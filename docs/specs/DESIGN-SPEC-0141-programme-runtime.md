# DESIGN-SPEC-0141: Programme instances, participants, submissions and concurrency-safe capacity

**One-line summary:** Adds durable workspace-scoped programme instances bound to immutable definition versions, application/participant submissions with idempotent authorized state transitions, concurrency-safe capacity reservation under PostgreSQL locks, capacity-change approvals and deduplicated payment evidence events.
**Tracking issue:** #141
**Workflow path:** `design-eng-implement` (consolidated spec/plan in issue PR on programme integration branch)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state
#139/#140 define and publish immutable versioned definitions, but no durable programme instance exists outside chat sessions. Concurrent submissions must never oversubscribe places, participant limits and payment evidence must interact deterministically, and vertical invariants (football 32 teams / 576 players / max ₦3.2m; academy 200 students / max ₦30m) must come from definition records rather than engine constants.

## 2. Scope and non-goals
### In scope
- Additive migration `122_neo_programme_runtime.sql`: programme instances bound to workspace+definition+immutable version, with lifecycle status, open/close timestamps and effective capacity; submissions (`application`/`participant`) with recorded answers, lifecycle status, parent relationship and payment status; capacity-change proposals/approvals; deduplicated payment evidence events; self-FKs/composite tenant FKs/uniques/checks/indexes.
- `src/neo-core/programme-runtime.ts`: create instance from published version through #136 tenant context; instance status transitions (draft/open/paused/closed/archived) idempotent/authorized/audited; application/participant draft create/update; concurrency-safe submit under instance row lock enforcing effective application capacity and participant min/max per application; lifecycle transitions (draft/submitted/under_review/changes_requested/approved/rejected/withdrawn) with transition map, authorization (`programme.manage`, `submission.review`, `submission.approve`), idempotency and #138 immutable audit; capacity summary derived from stored instance/definition/submissions; propose/approve capacity changes (approved change updates instance effective max; cannot drop below occupied places); deduplicated payment-verified/failed event recording that never double counts capacity and derives a single payment status (`not_recorded|pending|partially_paid|verified|failed|refund_required`) from stored provider evidence plus submission status, so payment-then-withdraw and withdraw-then-payment converge to `refund_required`.
- Tests on PostgreSQL 17 with a real concurrent-submission race (Promise.all on separate operations/row lock): exactly capacity successes and remaining capacity_full; football/academy invariant summaries derived from definition data; duplicate/concurrent transition idempotency; capacity change and delayed payment convergence; cross-workspace denial; audit failure rollback.

### Not in this spec
- Deferred: dynamic/conversational forms (#144), public registration pages/status portals (#147), payments provider initiation/refunds (#149), document collection (#148), HTTP endpoints/generated admin interfaces (#145/#147), definition compiler/lifecycle internals (#139/#140).
- No real money/message/provider actions; no production deployment.

### Preserved behaviors
- #134–#140 schemas/services/tests unchanged; new tables additive; legacy Commerce/Homes untouched. Existing payment/queue infrastructure reused only as reference; no provider calls.

## 3. Design
### 3.1 Overview
An instance references one published definition version and initialises effective application capacity from that version's `capacity` record. Submitting an application acquires `SELECT ... FOR UPDATE` on the instance row, counts occupied applications (`submitted|under_review|changes_requested|approved`), validates participant counts against `participantLimits`, and inserts/transitions atomically, preventing oversubscription. All state changes lock their row, check allowed transitions/permissions, append #138 audit events and are idempotent when already in target state.

```mermaid
flowchart LR
    Version["Published definition version (#140)"] --> Instance["Programme instance + effective capacity"]
    Instance --> App["Application submission"]
    App --> Participants["Participant submissions"]
    App --> Payment["Deduplicated payment events"]
    Capacity["Capacity change proposals/approvals"] --> Instance
    Instance --> Summary["Derived capacity/amount summary"]
```

### 3.2 Components and data
- `neo_programme_instances`: `id`, `workspace_id` FK, `definition_id`, `version_id`, `key`, `name`, `status` (`draft|open|paused|closed|archived`), `effective_max_applications`, `opened_at`, `closes_at`, `closed_at`, `archived_at`, `created_by_user_id`, timestamps; unique `(workspace_id,key)`, composite FK to definition/version; status/timestamp consistency checks.
- `neo_programme_submissions`: `id`, `workspace_id`, `instance_id`, `kind` (`application|participant`), `parent_submission_id`, `record_key`, `participant_index`, `answers_json` bounded/canonical, `status` (`draft|submitted|under_review|changes_requested|approved|rejected|withdrawn`), `payment_status` (`not_recorded|pending|partially_paid|verified|failed|refund_required`), `submitted_at`, `decided_at`, `withdrawn_at`, `created_by_user_id`, timestamps; unique `(workspace_id,instance_id,id)`; composite self-FK for participant parent; a partial unique index on `participant_index` only for active (`status NOT IN ('withdrawn','rejected')`) participant rows, so a withdrawn/rejected participant's index becomes available for reuse; the service allocates the lowest unused active index below `maxPerRecord` (keeping the active-count check) rather than only the highest freed slot; checks for application vs participant parent/shape and status timestamps.
- `neo_programme_capacity_changes`: `id`, `workspace_id`, `instance_id`, `proposed_max_applications`, `status` (`proposed|approved|rejected`), `proposed_by_user_id`, `decided_by_user_id`, `decided_at`, timestamps; one open proposal unique per instance; composite tenant FKs.
- `neo_programme_payment_events`: `id`, `workspace_id`, `instance_id`, `submission_id`, `provider_event_key` unique per workspace, `status` (`verified|failed`), `amount_minor_units`, `currency`, `occurred_at`, `recorded_at`; no provider call; duplicate event key returns existing row without state/count change.
- Instance creation requires definition latest published version and copies `capacity.maxRecords`/participant limits; instance code derives all limits/amounts from the stored immutable version definition (no vertical constants in engine). Records are bound to version for replay.
- Submission transitions map: draft->submitted/withdrawn; submitted->under_review/changes_requested/approved/rejected/withdrawn; under_review->changes_requested/approved/rejected/withdrawn; changes_requested->submitted/withdrawn; approved/rejected terminal; withdrawn terminal. Submitting enforces the registration window with the injected clock: the instance must be `open` and `now` must be at/after `opened_at` and at/before `closes_at` (when set); before-open, after-close and non-open submissions are rejected with `instance_closed`. Submitting also validates required effective capacity (application count < effective max) and for application record participantLimits min/max over active participant rows; participants only under application parents and within instance open/allowed parent status; participant count cannot exceed max.
- Capacity summary requires `programme.read` plus `payment.read` (payment counts are exposed) and derives `{maxApplications, occupiedApplications (submitted/under_review/changes_requested), acceptedApplications, reservedPlaces, availableApplications, acceptedParticipants, maxAmountMinorUnits, acceptedAmountMinorUnits, refundRequiredCount, verifiedPaymentCount}` in one `COUNT(*) FILTER` statement so a concurrent approval cannot be double-counted. `acceptedAmountMinorUnits` = accepted applications × the required total (sum of all payment-rule amounts); engine never hardcodes team/student names or amounts.
- Capacity changes: propose locks instance and records proposed max; approve locks instance, rejects if proposed < occupied/accepted count, updates instance effective max atomically with audit; reject/approve idempotent; one pending proposal.
- Payment events: unique provider event key; verify workspace/instance/submission binding and definition currency; keep every verified event as evidence (never drop) and derive payment status in one place from cumulative verified amount + submission status. Cumulative verified < required total is `partially_paid`; cumulative == required total is `verified`; overpayment (cumulative > total) stays `verified` with the excess retained as evidence only (no automatic refund/credit); a withdrawn/rejected submission with any verified amount is `refund_required`; a failed event with no verified amount is `failed`; otherwise `not_recorded`. Amounts are always concrete integer minor units, so no amount is ever unknown. Delayed/failed/duplicate events converge deterministically and never reoccupy capacity; the duplicate-event branch reconciles through the same derivation.
- Errors: `NeoProgrammeRuntimeError` codes (`invalid_input|not_found|forbidden|conflict|capacity_full|invalid_transition|instance_closed|participant_limit|payment_mismatch|integrity_error`).

### 3.3 Security/privacy
Tenant context + specific permission on every operation (instance reads require `programme.read`, submission reads require `submission.read`, summary reads require `programme.read` + `payment.read`, mutations require `programme.manage`/`submission.review`/`submission.approve`/`payment.manage`); workspace predicates/composite FKs; concurrency locks inside transactions; idempotent transitions/events (idempotent no-op writes no extra audit row); bounded JSON answers/no raw tokens; #138 immutable+legacy audit snapshots without sensitive payloads (audit failure rolls the whole transition back); cross-tenant reads/mutations denied; no provider/money/message side effects; archived instances reject further instance transitions, submission transitions (including withdrawal) and submission draft edits, while payment evidence events are still recorded and reconciled so late provider evidence is never dropped; capacity decisions are rejected on archived/closed instances; participant transitions require an open (draft/submitted/under_review/changes_requested) parent application, except participant withdrawal; out-of-window (before `opened_at` / after `closes_at`) submissions are rejected server-side.

### 3.4 Environments
Local/test PostgreSQL 17; no flags/providers.

## 4. Acceptance scenarios
1. Concurrent submissions against capacity N (real Promise.all race) produce exactly N occupied places and remaining capacity_full; subsequent submissions cannot oversubscribe (`test/neo-core-programme-runtime.test.ts`).
2. Programme persists across connections/restart; create application + participants, transition through review/approval; idempotent duplicate transitions no duplicate audit/state; football definition summary derives 32×18=576 participants and ₦3.2m max from definition data; academy derives 200 students and ₦30m (`test/neo-core-programme-runtime.test.ts`).
3. Capacity change propose/approve/reject converges: proposed does not change capacity; approval below occupied fails; approved increase allows new place; delayed/duplicate payment events never double count and withdrawn+verified payment sets refund_required without reoccupying (`test/neo-core-programme-runtime.test.ts`).
4. Cross-workspace/foreign instance/submission/payment access fails closed; invalid transitions, participant limit excess, closed-instance submission and audit failure rollback are enforced/audited (`test/neo-core-programme-runtime.test.ts`).
5. Existing #134–#140/Commerce/Homes/full suite green (`npm test`).

## 5. Unknowns proved
| Assumption | How checked | Result |
|---|---|---|
| #140 stored definition version can be replayed for runtime capacity | #140 replay service/tests | Holds; version canonical/digest verified on instance creation/read |
| Postgres row lock serializes instance capacity reservations | `SELECT ... FOR UPDATE` on instance row in transaction; real race test planned | Expected; verified by focused race test |

## 6. References
- #139/#140 specs, #135 permission catalog, #136 tenant context, #138 audit helper.
- `docs/neo-core/TARGET-ARCHITECTURE.md`.

## 7. Alternatives
| Option | Rejected because |
|---|---|
| Count-only check without lock | Concurrent submits oversubscribe capacity. |
| Hardcode football/academy limits in engine | Violates generic engine and data-derived invariants. |
| Count duplicate payment events separately | Double counting; non-deterministic delayed webhooks. |

## 8. Trade-offs
- Locking instance row serializes submissions per programme; acceptable at registration throughput and guarantees correctness.
- Payment events are stored as evidence only; real payment initiation/refund remains #149; refund_required is a flag not money movement.
- Participant limit min is enforced at application submit; drafts may be incomplete.

## 9. Rollout/rollback
Additive migration/module/tests/docs; no flag/provider/deploy. Revert commit; additive tables inert.

## 10. Future work
- Payment initiation/refunds — `[deferred → #149]`; forms — `[deferred → #144]`; public registration pages/portals — `[deferred → #147]`; documents — `[deferred → #148]`; UI/admin — `[deferred → #145/#147]`.

## 11. Open questions
None.
