# DESIGN-SPEC-0497: Durable task wakes

[Issue #497](https://github.com/r-scheele/Neo/issues/497) implements phase B of the [merged task design](DESIGN-SPEC-0496-durable-tasks.md#4-wake-contract-497) and [engineering plan](ENG-PLAN-0496-durable-tasks.md#2-phase-b-497--one-off-recurring-deadline-and-event-wakes). The backend records when an owner-bound reminder or child wait is ready. Effect execution belongs to #522. WhatsApp task entry belongs to #775. Signal verification is an internal adapter contract for the owning ingress.

## Rules and clock

Each task, including a child step, has one current rule. A caller supplies the expected task version and rule revision when saving. An unchanged save preserves the current cursor. An edit to the rule advances its revision and starts a new cursor at the edit time. Editing the task or an ancestor requires the rule to be saved again. An occurrence delivered at a nominal instant keeps its identity across schedule edits, so that run is not repeated. One that was fenced or dead-lettered delivered nothing, and a later revision can claim the same instant again. An unchanged save against the current revision asks again for a rule that ended without running and gets a new revision. The same save with an older revision is a replay and returns the existing receipt. Reading a wake takes the same access as reading its task (`programme.read` in a workspace). Saving one takes `programme.manage`.

| Rule | Input and limit |
| --- | --- |
| Immediate | The save operation's time |
| One-off | An instant with a UTC offset |
| Scheduled | A date and wall-clock time in an IANA zone |
| Daily or weekly | A wall-clock anchor, exclusive stopping instant and a maximum of 1–366 nominal slots |
| Continuous | An instant anchor, 15–1,440-minute elapsed cadence, exclusive stop within 366 days and 1–366 slots |
| Deadline | An instant at which to time out a timer wait or record a deadline wake |
| Event | The allowed source and purpose of one child wait, with a deadline |

Store the normalized zone with the rule and the next due as a UTC instant. The default is Africa/Lagos. Monday 09:00 Lagos is 08:00 UTC. Daily and weekly ticks are computed from their original wall-clock date and time. A nonexistent wall time maps to the first valid instant after the gap. New York 02:30 on 14 March 2027 maps to 03:00 local, or 07:00 UTC. An overlap uses the earlier instant once. An elapsed cadence keeps its UTC interval across a clock change.

Coalesce downtime into the latest eligible nominal instant by default. Record the number of distinct earlier eligible ticks that went undelivered since the last delivery, including a refused run and the ticks it stood for. For the skip policy, hand off the latest tick only when it is less than one minute late. Lateness is judged when the run is first accepted, so a refused last run stays due. Ticks dropped by the skip policy are not counted. A rule has at most one outstanding queue command. A backlog coalesces when that command settles. Pause suppresses elapsed timer ticks and fences a claimed timer. Resume starts counting ticks from its recorded time. A pause that ended before the rule was saved does not suppress that rule. A finite schedule is exhausted once its last eligible occurrence settles or its slots are skipped. Reading a rule that ended without a run gives `skipped` as its last outcome, never a success. A task hard deadline prevents an older queued reminder from becoming ready. A claim refused at handling delivers nothing: a refused expiry, or a refused timer with no later slot, stays due until the task can take it. Pause still suppresses elapsed ticks. A wake or an exhausted schedule provides local evidence of readiness or a stop. Task completion still depends on the task's verified completion condition.

## Signals and deadlines

A trusted ingress adapter verifies the incoming event and supplies the server-owned tenant, owner, task, registration ID and revision, registration's task version, typed source and purpose, event ID, and original server receipt time. It uses opaque references and supplies no message content. A receipt must match the current registration. The first accepted event is kept. Its duplicate has no effect. Registration can precede entry into the matching wait. A reply received during a pause can be used when the worker restores that same wait. An explicitly opened wait requires its own registration, even with the same source and deadline.

Recording a signal does not advance the task. The worker checks the current wait, ownership, ancestors and deadlines under the task graph lock. A matching receipt strictly before the wait deadline and any task or ancestor deadline can be processed after that time. Deadline wins at equality. Check again when the worker handles a queued timeout. Only a receipt that the current owner or workspace member remains authorized to consume can block expiry. A fenced reply stays inert. If authority returns while the wait is open, the worker can queue a new timeout at the deadline. Workspace task expiry can still settle after the initiating member loses access. Each child uses its own registration, occurrence and outbox aggregate.

## Build plan and recovery

Migration 177 adds rules, minimized signal receipts and durable occurrences. The existing worker preselects due work and takes the owner lock, graph lock and rule lock in that order. It uses the existing outbox claim and scheduled-command settlement pattern for a local command. Cursor, occurrence and queue insert commit together. Queue settlement and local task changes also commit together. The #499 dispatch marker owns a separate top-level transaction. Local wake processing does not call it. Erasure removes wake records with their owning task and scrubs their queue payloads. Deleting a workspace row does the same for its tasks and cancels their unfinished commands.

Exercise the focused fake-clock and PostgreSQL 17 suites alongside #496, #146 and queue regressions. Verify a claim lost across real process exits, race outcomes, and migration on data written before 177. See [operator recovery](../neo-core/OPERATOR-RUNBOOK.md#recover-local-task-wakes).

A timer that comes due while its task waits for an approval is refused and stays due, then runs once after the approval settles. The exception is a recurring rule with `missed: "skip"`: a run not yet accepted is dropped as `skipped` if the approval settles more than a minute late. A task hard deadline ends the task even when an approval settles at the same time. The approval-wake cases listed in Phase B1 remain pending with #522, which owns the bound confirmation and its queue handling. That gate covers unanswered, late and declined confirmations and a timely claim racing an approval wake. The #496 direct confirmation transitions remain covered by their existing tests.
