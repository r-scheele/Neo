# DESIGN-SPEC-0496: Customer-owned durable tasks

**One-line summary:** A verified customer can own work across conversations, with a single revision fence from task state through scheduled wake and effect dispatch.
**Tracking issues:** #496, #497 and #522, slices of #95
**Workflow path:** `design-eng-implement`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** None until the customer and execution paths ship.

## 1. Problem and scope

Conversation goals persist Commerce turn progress, but a session can close before a timed reminder or vendor reply arrives. The task owns durable state. The worker owns execution. #496 adds the task contract, #497 provides wakes, and #522 runs and recovers effects. #327 owns vendor wait policy, #325 owns counterparty grants, #112 owns operator interventions, #413 derives measured outcomes, #510 owns Activities and cancellation presentation, #690 owns conversational revisions, and #692 owns the history projection.

## 2. Owners, graph and history

- Personal tasks use the canonical participant's `users.id` from #88. The same verified owner can return from another canonical surface. Business tasks use an existing active workspace, with current workspace-wide read/manage permission checked through the workspace authoriser. Keep the actor separate from the owner. The server resolves both. Personal work needs no workspace.
- Migration 175 adds `neo_tasks`, `neo_task_dependencies`, `neo_task_events` and a minimal participant execution revocation marker. A child uses the same task ID and row shape as its parent. Parent and sibling dependency references use the same owner key. Links are immutable: a new child may name a live, unstarted parent and already present siblings as prerequisites. No cross-tree dependency or reparenting. This construction produces an acyclic graph. A child may independently move after all its prerequisites have completed. A failed prerequisite blocks execution until the owner stops that branch or the domain intervenes.
- A task has a purpose, typed definition with schema version, optional owned Commerce goal and parent, optional UTC expiry, and state version starting at 1. A goal link is optional provenance and can be cleared when its conversation is removed. `conversation-goals.ts` keeps its role as conversational context. `platform/domain-workflow.ts` supplies the transition pattern. Its goal states and conversation-bound `platform_state_transitions` cannot express task ownership, graph constraints or atomic task revision history.
- A scoped create key and operation key replay only the same normalized request. A key reused for different input fails. A replay returns the original state/version receipt without reapplying work. Compare expected revision on writes, lock graph changes in owner scope and append one history row per new revision in the same transaction. History holds state change, operation, actor, event ID and time. Keep task text and provider evidence out of the history. Database guards enforce the operation table, versions, immutable graph membership and append-only history; erasure may remove the whole owner's tree and its history.

## 3. Transition contract

The states in **live** are created, running, the four waits, reconciling and paused. **Terminal** means completed, cancelled, expired, failed or compensated. A terminal state has no outgoing transition. A created task is a draft and cannot dispatch.

| Operation | From | To and guard |
| --- | --- | --- |
| Start | created | running, with live ancestors already running or waiting and completed prerequisites |
| Wait | running | waiting_timer, waiting_signal, waiting_approval or waiting_human with a typed compatible reason |
| Continue | any wait | running, through the trusted adapter for that wait, with the current revision and eligible ancestors |
| Reconcile | running | reconciling, for an effect whose result needs verification |
| Resolve | reconciling | running, after verified settlement |
| Pause | created, running, any wait | paused, saving the prior state for re-evaluation |
| Resume | paused | created if paused as a draft, otherwise running so wait, permission and approval are evaluated again |
| Edit | created, running, any wait, paused | same state, new revision. An edit preserves pause and invalidates prior work |
| Complete | running | completed, after the configured evidence condition passes |
| Fail / compensate | running or reconciling | failed / compensated. Compensation comes from a separate permitted, verified action |
| Cancel / expire | any live state | cancelled / expired. Direct expiry needs a due deadline |

Cancellation, expiry, failure and compensation stop every live descendant atomically. Terminal descendants and partial results are preserved. Pause or edit fences all descendant work using ancestor revisions. Pause blocks new execution below it. Resume recomputes eligible wakes from the current graph. A deadline denies discretionary work at or after its instant even if the expiry process is late. The trusted adapter supplies evidence from its verified domain or provider receipt. Definition v1 supports one verified fact for a leaf, or all immediate children settled with at least the configured number of verified successful child outcomes. Both rules require the server to inspect persisted facts. Arbitrary model assertions and task status alone cannot prove completion.

## 4. Wake contract (#497)

Migration 177 stores rule, due time, deadline, expected source and occurrence records. Use the existing durable queue and polling process, borrowing deterministic occurrence keys, cancellation and atomic outbox handoff from `scheduled-actions.ts`. Its programme/submission rows require workspace and programme keys, so customer wakes have their own typed records in the same worker, with no fake programme or separate scheduler service.

Immediate, one-off, daily, weekly, explicit dated, deadline, bounded cadence and event rules share a stored revision fence. Every wake carries task ID, owner scope, task and ancestor revisions, purpose and an occurrence key. Use wall time in an IANA zone (default Africa/Lagos), store UTC instants, move nonexistent wall times forward by the DST gap and choose the earlier instant in an overlap. Calculate recurring times from the original rule. A missed window explicitly skips or coalesces into one occurrence. Bounded watches require a stop time and cadence. Pause preserves the rule. Resume recalculates eligibility and never releases obsolete occurrences.

Event correlation uses a server-issued opaque reference tied to source, purpose, task or child revision and deadline. Signed ingress resolves the sender and owner scope. Under the task lock, recheck the entire fence and expected source, deduplicate, and accept signals only before the persisted deadline. The deadline wins at equality even if its timer has yet to run. Record occurrence acceptance and the outbox handoff atomically. The consumer repeats the check.

## 5. Execution and effect contract (#522)

Reuse `durable-queue.ts` claims, heartbeat, defer and reconciliation. Persist checkpoint, pinned `procedure-registry.ts` version when applicable, intended action and digest, claim token, stable effect idempotency key, reservation and receipt references. Use the browser step claim pattern for provider-specific handoff, with the task fence added. Model budget uses `model-budget.ts`. The owning billing, entitlement, approval and standing-authorisation services retain decisions, caps, balances and revocation. Store their references and recheck their current state, scope, effect digest and expiry at dispatch, retry and operator resume. Reuse `pending-actions.ts` and `domain-confirmation.ts` for explicit confirmation. A resume or edit never grants permission.

The dispatch boundary records the checked intent under the task and policy fences before crossing into the provider. A stop that wins before that boundary prevents dispatch. Once dispatch can have occurred, a lost response or lease moves the effect to outcome unknown and task to reconciling if still live. An already stopped task stays terminal while its dispatched effect is reconciled separately. Use the provider receipt or status under the original idempotency key, or escalate to #112. An unknown outcome is ineligible for another write. Settlement from a stale claim may contribute scoped receipt evidence but cannot advance a task. Retry only proved pre-dispatch or otherwise documented safe failures, with retry-after, bounded jitter/backoff, per-tenant/provider limits and an auditable dead letter. Drain in flight on SIGTERM and recover expired leases on restart.

## 6. Erasure and release

Whole-participant erasure uses #88's canonical owner and lock plus the existing privacy fulfilment path. Revoke task execution and cancel live personal tasks before consulting even an active hold. Remove owned definitions, history, dependencies and evidence references unless the existing conversation-records legal hold explicitly covers that task inventory. Held rows remain restricted to the privacy process and are deleted on release and fulfilment retry. A minimal owner revocation marker prevents re-creation during interrupted fulfilment. Homes-only deletion remains scoped to Homes. Workspace-owned records survive individual erasure. Store only workspace task purpose codes and approved domain references there, with opaque audited actor IDs. Do not copy subject text or provider payloads into business tasks. An erased workspace actor cannot start or dispatch an action. In B/C stop or scrub personal wakes, approvals and pending outbox payloads, and keep only required restricted receipt evidence for already dispatched effects under its owning retention policy.

The A migration is additive and introduces no channel or worker activation. Later phases enable adapters only after sandbox verification. To roll back execution, disable new wake handoffs and dispatch first, drain claims, reconcile in-flight effects, and retain the additive schema.

## 7. Acceptance

1. **A1** PostgreSQL proves duplicate create produces one task, and different owners and workspaces cannot access or attach to it.
2. **A2** PostgreSQL proves replay, competing revisions, pause/resume/edit, deadline rules, atomic history and terminal cascades.
3. **A3** Two independent children advance with separate versions. Wrong or missing evidence blocks completion, and partial results survive sibling cancellation.
4. **A4** Real privacy fulfilment revokes access, deletes personal data, retains only scoped held rows and deletes them after release.
5. **B1** Lagos and DST examples reproduce due times. Two claimants and restart produce one occurrence. Edited, paused, stopped, late and mismatched-source work is refused. Existing programme schedules continue to pass.
6. **C1** A real PostgreSQL worker restart with SIGTERM and SIGKILL resumes Scenario F without another dispatch. Active leases, stale claims, revocation, expired approval, budget exhaustion, fairness and dead-letter recovery are exercised.
