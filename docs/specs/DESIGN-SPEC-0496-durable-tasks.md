# DESIGN-SPEC-0496: Customer-owned durable tasks

**One-line summary:** A verified customer can own work across conversations, with a single revision fence from task state through scheduled wake and effect dispatch.
**Tracking issues:** #496, #497 and #522, slices of #95
**Workflow path:** `design-eng-implement`
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** None until the customer and execution paths ship.

## 1. Problem and scope

Conversation goals persist Commerce turn progress, but a session can close before a timed reminder or vendor reply arrives. The task owns durable state. The worker owns execution. #496 adds the task contract, #497 provides wakes, and #522 runs and recovers effects. #327 owns vendor wait policy, #325 owns counterparty grants, #112 owns operator interventions, #413 derives measured outcomes, #510 owns Activities and cancellation presentation, #690 owns conversational revisions, and #692 owns the history projection.

## 2. Owners, graph and history

- Personal tasks use the canonical participant's `users.id` from #88. The same verified owner can return from another canonical surface. Business tasks use an existing active workspace. The server checks current workspace-wide read/manage permission, and records the actor separately from the owner. Personal work has no workspace, and participant merging is unsupported.
- This is a narrow exception to [ADR-NC-012](../neo-core/ARCHITECTURE-DECISIONS.md#adr-nc-012--workspace-id-is-the-tenant-key-for-new-neo-core-data). Workspace task `tenant_id` is the workspace ID and references that workspace. Personal task workspace tenant is null. The immutable origin tenant and domain come from the verified route, plus the Homes participant link for Homes roots. A child inherits its root's origin. A personal outbox row uses the task origin tenant and carries the separate canonical participant owner in its task binding. Worker authorisation checks both. Business outbox rows use the workspace tenant.
- Migration 175 adds `neo_tasks`, `neo_task_dependencies`, `neo_task_events` and a minimal participant execution revocation marker. A child uses the same row shape as the parent. All links stay inside the owner and graph. A new child can attach to a created, running or waiting parent under the same lock used for parent completion. It can name only already-present siblings as prerequisites. Links are immutable and the insertion order makes them acyclic. Only completed prerequisites enable execution. If one finishes without success, the owning service or owner cancels the blocked child with reason `prerequisite_unsatisfied`. A cancelled child counts as settled for parent completion.
- Each task has a purpose, a versioned definition, optional owned Commerce goal and parent, and optional UTC expiry. A goal link is optional provenance and clears when its conversation is removed. `conversation-goals.ts` remains the turn-level goal record. `platform/domain-workflow.ts` supplies the transition pattern. Its conversation-bound states and history do not express the task graph or its versions.
- `state_version` starts at 1, advances on every accepted state write, and guards the compare-and-set and history. `execution_epoch` starts at 1 and advances only on pause, resume, edit or a terminal stop, including completion and cascades. Background work binds the task plus ancestor epoch chain. Progress can change a parent's state version without rejecting sibling replies. Under lock, a fresh read supplies the write version after validating the epoch and state.
- A scoped create or operation key replays only the same normalized request. Store the original state, version and epoch receipt. Append a history row in the same transaction with the operation, reason code where applicable, actor kind and ID, event ID, definition version, occurrence time and record time. Keep task text and provider evidence out of history. Database guards enforce the operation table, counters, owners, graph and append-only history.
- Lock in this order everywhere: canonical participant lock or workspace row, root task, affected descendants by ID, wake/effect, outbox claim, then confirmation. Dispatch checks ancestors under these locks. For workspace billing, run the owning reservation API in a separate top-level transaction. Its workspace key-share and workspace audit lock stay in their existing order and never span task graph locks. If the later task fence refuses, release or reconcile that reservation through billing before exiting.

## 3. Transition contract

The states in **live** are created, running, the four waits, reconciling and paused. **Terminal** means completed, cancelled, expired, failed or compensated. A terminal state has no outgoing transition. A created task is a draft and cannot dispatch.

| Operation | From | To and guard |
| --- | --- | --- |
| Start | created | running, with live ancestors already running or waiting and completed prerequisites |
| Wait | running | waiting_timer, waiting_signal, waiting_approval or waiting_human with a typed compatible reason |
| Continue | any wait | running, through the trusted adapter for that wait, with the current revision and eligible ancestors |
| Reconcile | running | reconciling, for an effect whose result needs verification |
| Resolve | reconciling | running, after verified settlement |
| Pause | created, running, any wait, reconciling | paused, saving the prior state for re-evaluation |
| Resume | paused | created for a paused draft, reconciling for unresolved effects, otherwise running to re-evaluate waits, permission and approval |
| Edit | created, running, any wait, paused | same state, new revision. An edit preserves pause and invalidates prior work |
| Complete | running | completed, after the configured evidence condition passes |
| Fail / compensate | running or reconciling | failed / compensated. Compensation comes from a separate permitted, verified action |
| Cancel / expire | any live state | cancelled / expired. Direct expiry needs a due deadline |

Cancellation, expiry, failure and compensation stop every live descendant atomically. Terminal descendants and partial results are preserved. Pause or edit fences all descendant work using ancestor execution epochs. Pause blocks new execution below it. Resume recomputes eligible wakes from the current graph. An execution-eligible ancestor is running or in one of the four wait states and before its deadline. A deadline denies new discretionary work at or after its instant, subject to the recorded-signal arbitration below. The trusted adapter supplies evidence from its verified domain or provider receipt. Definition v1 supports one verified fact for a leaf, or all immediate children settled with at least the configured number of verified successful child outcomes. Both rules require the server to inspect persisted facts. Arbitrary model assertions and task status alone cannot prove completion.

## 4. Wake contract (#497)

Migration 177 stores rule, due time, deadline, expected source and occurrence records. Use the existing durable queue and polling process, borrowing deterministic occurrence keys, cancellation and atomic outbox handoff from `scheduled-actions.ts`. Its programme/submission rows require workspace and programme keys, so customer wakes have their own typed records in the same worker, with no fake programme or separate scheduler service.

Immediate, one-off, daily, weekly, explicit dated, deadline, bounded cadence and event rules share the task and ancestor epoch fence. Occurrence identity uses the stable logical rule ID and scheduled UTC instant. Epoch is separate, so revising a rule cannot hand off an already accepted occurrence. Keep the wall clock in an IANA zone (default Africa/Lagos), store UTC instants, move nonexistent wall times forward by the DST gap and choose the earlier instant in an overlap. Recompute from the original anchor. A missed window explicitly skips or coalesces to one eligible occurrence. While the prior occurrence remains active, the rule likewise chooses skip or coalesce, with at most one outstanding catch-up. A recurring rule declares `ends_at` (exclusive) and `max_occurrences` when bounded. A continuous watch requires both and a minimum cadence. Reaching a schedule limit closes the schedule normally, supplying a completion fact when the goal condition is met. Expiry is a deadline stop.

Verify a signal's actual source and purpose against its opaque wait registration. Store it once with the trusted ingress receipt time in any live task state, including before the wait and while paused. Recording is evidence-only. Consumption requires matching owner, scope, wait identity, current epoch chain and eligible ancestors. A resume can adopt a buffered signal for the same wait after revalidation. An edit changing the source or purpose cannot adopt one for its previous registration. Under the root lock check accepted signals before settling a deadline: a matching receipt strictly before it can win, equality belongs to the deadline. Ignore signals received after the deadline and retain terminal state. Atomically record the occurrence and outbox handoff, then check the fence again at claim.

## 5. Execution and effect contract (#522)

Use the existing durable queue after #499 lands fenced claims, dispatch-started markers, reclaim to reconciling and replay refusal. Wakes and effects use one queue aggregate per occurrence or effect so a long wait cannot block siblings. Workers must renew live task claims. Settlement and replay compare the claim token, and recovery classifies failures by typed result. Free-text provider errors never decide retry.

Persist checkpoints, pinned `procedure-registry.ts` versions, the intended action and digest, claim token, stable effect key, reservations and receipt references. Reuse the browser step-claim pattern with the task and ancestor epoch fence. Effect identity is task, logical step and occurrence, independent of epoch or retry. Each effect has its own durable state: prepared, dispatched, outcome unknown, verified, or failed before dispatch. Settlement works even if the task was paused, edited or stopped. No dispatch for the same logical step and occurrence while an earlier effect is dispatched or unknown. Pause can stop new work during reconciliation. Resume with unresolved work returns to reconciling, even if the ambiguity was learned while paused.

Use the owning entitlement, standing-authorisation and billing services. Store references and recheck their current scope, effect digest, expiry and status at retry, operator resume and dispatch. Workspace model work uses `model-budget.ts` and the existing reservation and usage reconciliation. Reserve in the billing API, then take the dispatch fence and release an unused reservation if it refuses. Until a funding issue is assigned, personal tasks may run deterministic, free steps only. A missing funding, entitlement or permission source fails closed. Task approvals use `domain-confirmation.ts`, with a stable task session binding, server tenant, actor and subject. Bind the exact action digest and epochs and enforce expiry. The legacy `pending-actions.ts` chat-bound records cascade on chat removal and are unsuitable for durable task approval.

Immediately before dispatch validate the active owner and absence of a revocation marker. For a workspace also recheck current permission and workspace status. Record dispatch-started under the task, epoch, claim and policy fences before handing the request to the provider. A stop that wins before this boundary prevents dispatch. Once dispatch can have occurred, a lost response or lease leaves an unknown effect. Use provider receipt or status under the original idempotency key, or escalate to #112. Unknown effects never issue a second write. An expired claim cannot settle or advance the task. Retry only typed, proved pre-dispatch or explicitly safe failures, with bounded jitter, retry-after, tenant/provider limits and auditable dead letter. Drain in flight on SIGTERM and recover expired leases on restart.

## 6. Erasure and release

Whole-participant erasure takes #88's canonical lock before any cleanup, including when the owner has no Homes link. Revoke task execution and cancel live personal trees before checking holds. Delete owned definitions, history, dependency links and evidence references unless the existing conversation-records legal hold covers the task inventory exactly. Held rows remain restricted to the privacy process. After release, fulfilment retry deletes them. Expired holds still need the existing fulfilment retry. That follow-up belongs to privacy operations. Keep a minimal revocation marker to fence work through interrupted fulfilment.

Homes-only deletion uses the server-set Homes domain, tenant and participant link to remove those trees, including their children, even when they were later accessed from Commerce. It revokes that Homes origin through the existing Homes erasure marker. It leaves Commerce-origin trees alone. An exact task-inventory hold retains stopped records for fulfilment retry. Homes safety-report holds cover report evidence. Workspace records survive individual erasure. Retain workspace purpose codes, approved domain references and opaque audit actor IDs. Erased workspace actors cannot dispatch. B/C scrub pending personal wakes, confirmations and outbox payloads, taking only required restricted receipt evidence for already dispatched effects into reconciliation retention.

The A migration is additive and introduces no channel or worker activation. Later phases enable adapters only after sandbox verification. To roll back execution, disable new wake handoffs and dispatch first, drain claims, reconcile in-flight effects, and retain the additive schema.

## 7. Acceptance

1. **A1** PostgreSQL proves duplicate create produces one task, and different owners and workspaces cannot access or attach to it.
2. **A2** PostgreSQL proves replay, competing revisions, pause/resume/edit, deadline rules, atomic history, independent progress epochs, dynamic child attachment and terminal cascades.
3. **A3** Two independent children advance with separate versions. Wrong or missing evidence blocks completion, and partial results survive sibling cancellation.
4. **A4** Real privacy fulfilment revokes access, deletes personal data, retains only scoped held rows and deletes them after release. A two-connection race covers a customer with no Homes link, and a Homes-only request reaches only its origin trees.
5. **B1** Lagos and DST examples reproduce due times. Two claimants and restart produce one occurrence. Edited, paused, stopped, late and mismatched-source work is refused. Existing programme schedules continue to pass.
6. **C1** A real PostgreSQL worker restart with SIGTERM and SIGKILL resumes Scenario F without another dispatch. Active leases, stale claims, revocation, expired approval, budget exhaustion, fairness and dead-letter recovery are exercised.
