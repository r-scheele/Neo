# ENG-PLAN-0496: Durable task core, wakes and execution

**Tracking issues:** #496, #497 and #522
**Implements:** [DESIGN-SPEC-0496-durable-tasks.md](DESIGN-SPEC-0496-durable-tasks.md)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** None in phase A.

## 1. Phase A (#496) · owner-bound task core

- Add `175_neo_tasks.sql`. Use one task row shape for roots and children. Composite references enforce owner and sibling scope. Existing siblings can only be prerequisites for a newly created child. Add an append-only event per revision with a unique operation key. PostgreSQL enforces the state table, terminal invariants and revision sequence.
- Add `src/neo-core/tasks.ts` and task rules under `task-*.ts`. Resolve personal access from the issued canonical context inside #88's lock. Resolve workspace access using current workspace-level `programme.read` or `programme.manage`. Never accept the owner from a task payload. Authorize read, graph creation, mutation and replay before returning any record. Keep optional conversation linkage scoped to the task owner.
- Expose create, get, history and transition domain entry points for the channel, wake and worker adapters. An expired or rewritten task rejects pre-existing work. Read authoritative child rows before completing a parent. Keep evidence references private.
- Register each table in `data-classification.ts`. In `privacy-fulfilment.ts`, stop personal execution before its existing conversation-records hold check. Resolve deletion and postcondition as a scoped inventory item. Keep other conversation cleanup under its existing policy.
- **A1–A4** use `test/neo-core-tasks.test.ts` on PostgreSQL 17 for owned replay, API and SQL scope refusal, stale updates, stop cascades, independent child waits, completion evidence and real erasure with and without an exact hold. Run the workspace audit classification and existing privacy tests as regressions.
- The assigned files do not include a WhatsApp route. Exercise access through the verified-route context at the task service boundary here. Real conversation creation and owner/other-owner chat exercise need the authorized chat path in #690/#510 and the relevant capability. Do not claim a working reminder from phase A.

## 2. Phase B (#497) · one-off, recurring, deadline and event wakes

- Reserve migration 177 for typed rules, correlation records and occurrences. Implement a due-batch producer using row locks and existing outbox enqueue. Occurrence uniqueness includes the rule occurrence and task revision. Grant checks and source validation happen before a signal records a wake. Under the task lock the deadline wins over late events. Recompute missed/next due times from anchored schedules.
- Register wake handoff in `src/shared/durable-queue.ts` through its existing message/command dispatch. Extend the due-work tick in `src/entry/dev-server.ts`. Preserve the existing programme scheduler. Connect only verified ingress adapters. Scrub pending wake payloads during erasure and ensure claimed commands stop at the task fence.
- **B1** uses a focused PostgreSQL wake suite and the existing `test/neo-core-scheduled-actions.test.ts`. Assert Lagos and DST overlap/gap, two claimants, restart, stale rules, bounded catch-up, deadline equality, duplicate and wrong-source vendor replies and pause/resume.

## 3. Phase C (#522) · checkpoints, workers and recovery

- Allocate the migration number at phase start. Persist checkpoints, effect intent/result and durable receipt references, with procedure version, claim/revision fence, idempotency and budget reservation. Keep queue semantics in the existing `src/shared/durable-queue.ts`. Connect worker drain, fairness and task handlers in `src/entry/dev-server.ts`. Add redacted queue counts and time overdue through the existing health route in `src/entry/web.ts`. Operator UI changes belong to #112.
- Recheck revision and ancestors, permission, current scope, entitlement, confirmation and offered budget before every effect handoff, including retries and operator resumption. Classify transient, permanent, waiting and ambiguous outcomes. Unknown dispatch results only reconcile or escalate. SIGTERM stops claiming before drain. SIGKILL recovery uses durable claims and checkpoints.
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
