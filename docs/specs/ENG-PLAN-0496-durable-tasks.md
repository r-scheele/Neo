# ENG-PLAN-0496: Durable task core, wakes and execution

**Tracking issues:** #496, #497 and #522
**Implements:** [DESIGN-SPEC-0496-durable-tasks.md](DESIGN-SPEC-0496-durable-tasks.md)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** None in phase A.

## 1. Phase A (#496) · owner-bound task core

- Add `175_neo_tasks.sql`. Use one task row shape for roots and children. Composite references enforce owner and sibling scope. An existing sibling can be a prerequisite of a new child under a created, running or waiting parent. Lock the root before attaching or checking completion. Record state version and a separate execution epoch, and persist operation, reason, actor kind, definition version and occurrence/record times in append-only history. PostgreSQL enforces the operation table, counters and terminal invariants.
- Add `src/neo-core/tasks.ts` and task rules under `task-*.ts`. Resolve personal access from the issued canonical context inside #88's lock. Lock the workspace row and resolve current workspace-level `programme.read` or `programme.manage`. Never accept the owner from a task payload. Authorize read, graph creation, mutation and replay before returning any record. Keep optional conversation linkage scoped to the task owner.
- Expose create, get, history and transition domain entry points for the channel, wake and worker adapters. Reject obsolete task and ancestor epochs independently of compare-and-set versions. Ordinary parent progress leaves sibling execution epochs valid. Cancel a blocked child with reason `prerequisite_unsatisfied` when its prerequisite becomes terminal without success. Read authoritative child rows before completing a parent. Keep evidence references private.
- Register each table in `data-classification.ts`. Take the canonical lock at the start of whole-participant erasure in `privacy-fulfilment.ts`, even without a Homes link. Stop execution before its conversation-records hold check. Delete and verify the exact task inventory. In the Homes erasure path, use immutable origin tenant, domain and Homes participant binding to cancel and delete that origin's trees, observing any active exact task hold.
- **A1–A4** use `test/neo-core-tasks.test.ts` on PostgreSQL 17 for owned replay, API and SQL scope refusal, stale updates, stop cascades, independent sibling epochs, dynamic attachment versus completion, completion evidence, exact holds, Homes-only deletion, and a two-connection erasure race for a canonical owner without a Homes link. Run the workspace audit classification and existing privacy tests as regressions.
- The assigned files do not include a WhatsApp route. Exercise access through the verified-route context at the task service boundary here. Real conversation creation and owner/other-owner chat exercise need the authorized chat path in #690/#510 and the relevant capability. Do not claim a working reminder from phase A.

## 2. Phase B (#497) · one-off, recurring, deadline and event wakes

- Reserve migration 177 for typed rules, signal receipts and occurrences. Require #499's fenced claim, dispatch-started, reclaim and replay exclusions on the existing queue first. Identity is rule ID plus scheduled UTC instant, with task/ancestor epochs held separately. Store verified early and paused signals, deduplicate and adopt only eligible receipts for the same wait. Under the root lock compare trusted receipt time to deadline. Deadline wins at equality. Recompute missed/next dues from the anchor, apply the overlap policy and close exhausted schedules normally.
- Register wake commands through the updated queue handoff and use one queue aggregate per occurrence. Personal outbox tenant comes from task origin, with canonical owner in the binding. Workspace outbox tenant equals the workspace row ID. Extend the due-work tick in `src/entry/dev-server.ts`. Preserve the existing programme scheduler. Connect only verified ingress adapters. Scrub pending wake payloads during erasure and ensure claimed commands stop at the task fence.
- **B1** uses a focused PostgreSQL wake suite and the existing `test/neo-core-scheduled-actions.test.ts`. Assert Lagos and DST overlap/gap, two claimants, restart, stale epochs, bounded catch-up, overlap and normal end, deadline equality, duplicate and wrong-source signals, and early and paused replies.

## 3. Phase C (#522) · checkpoints, workers and recovery

- Allocate the migration number at phase start. Depend on #499's queue fences, reclaim and replay exclusions. Persist checkpoints, procedure version and effects keyed by task, logical step and occurrence. Track effect settlement separately from task state. One outbox aggregate per effect, claim renewal, claim-fenced settlement and typed retry decisions. Pause allows an in-flight effect to reconcile. Resume returns to reconciliation while it is unresolved. Connect worker drain, fairness and task handlers in `src/entry/dev-server.ts`. Add redacted queue counts and time overdue through the existing health route in `src/entry/web.ts`. Operator UI changes belong to #112.
- Use the shared lock order in the design. Workspace billing reserves in its own top-level transaction, before the graph fence, and releases the reservation if dispatch is refused. Settle actual model use through billing. Personal tasks run only deterministic, free operations pending a funded owner. Use a durable task session for domain confirmation. At every dispatch, retry and operator resumption check current task/ancestor epochs, active identity, erasure, workspace membership/status, entitlement, digest-bound approval and budget. Unknown effects only reconcile or escalate. SIGTERM stops claiming before drain. SIGKILL recovery uses durable claims and checkpoints.
- **C1** uses real worker processes, separate PostgreSQL connections and synthetic providers. Kill and restart while one quote and one timer are pending. Compare outbox calls and receipts for zero duplicate dispatch. Check long-running lease renewal, claim takeover, stale settlement, budgets, revocation, deadline/approval expiry, two-tenant fairness and bounded failures with dead-letter recovery. Save a redacted operator trace.

## 4. Risks and verification

| Area | Guard |
| --- | --- |
| Migration and graph | Forward-only tables, owner-first lock order, scoped foreign keys, immutable links and terminal state guards. Inspect the upgraded PostgreSQL catalogue. |
| Identity, privacy and holds | #88 verified context and canonical lock, phase A erasure before hold retention, phase B/C deletion of pending work and controlled access to reconciliation evidence. |
| Queue and provider | B/C only. Keep existing commands compatible. Bind every effect to its revision and current authority. Use synthetic providers for all execution tests. |
| Billing, confirmation, procedure | C only. Call owning modules and retain references without copying policy, balances or raw provider data. |
| Dependencies and public behavior | No new dependency or public surface in A. |

Use Node 24. In `platform/neo-api`, run `npm run typecheck`, `npm run docs:check`, and `NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test_496 node --test --test-concurrency=1 --import tsx test/neo-core-tasks.test.ts test/neo-core-workspace-audit.test.ts test/privacy-fulfilment.test.ts`. Use dedicated databases for B/C and finish full-suite and independent review gates in PR CI. The unmerged spec and plan may be reviewed alongside A. Integration proceeds in the order design, plan, A, B, C.

## 5. Migration, release and rollback

The previous API can run against the additive A schema. Enable B/C producers only in a sandbox until race, restart and policy cases pass. On rollback stop new handoffs, drain claims and reconcile unknown effects before rolling back application code. Leave the forward schema and receipt evidence intact.
