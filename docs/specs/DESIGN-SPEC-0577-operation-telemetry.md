# Trace queued Neo operations

Part of #577. The server creates an opaque execution trace at receipt or
enqueue. An acknowledgement has its own request ID, and a duplicate keeps
the first trace. A same-tenant child inherits from the claimed durable parent.
An upgrade keeps the stored trace of already-queued work. A row with an empty
trace has a fixed fallback based on its server-generated queue ID.

## Signals

| Signal | Source | Fields |
| --- | --- | --- |
| Execution | Inbox and outbox rows | Trace, queue kind, current state, attempt count, created and updated times |
| Verified result | Existing workspace-scoped message delivery evidence | Result class and time |
| Queue pressure | Existing queue aggregation | Counts by state, oldest age, expired leases and reconciliation age |
| Worker progress | PostgreSQL process checkpoints | Ready, stale and stopped counts, last checkpoint and dropped count by role |
| Provider calls | PostgreSQL minute totals | Fixed capability, classified outcome and elapsed milliseconds per deployment environment |

The trace shows the state on disk and verified delivery events. A completed
queue command records its handoff. A later delivery event records the provider
result when the owning service can match it. Queue attempt counts cannot
reconstruct a delivery result. Provider samples report success, accepted or
pending, not sent, retryable failure, final failure, or unknown. A local refusal
before transport contributes queue state only.

Durable work does not wait for telemetry writes. Commerce `conversation.*`
events are telemetry for the outcome report. The worker collects them with the
claimed inbox trace and sends them to a bounded, independent connection after
settlement. A rejected or locked sink cannot delay a reply. The direct mode
keeps its existing report correlation and uses a separate connection. Its
compatibility write has up to 250 ms to acquire a connection and 500 ms for the
client query, with a 100 ms lock timeout. The durable path awaits no database
write for telemetry.

Overflows, refused or timed-out writes, and buffered samples from a failed
worker pass count as dropped. A worker saves its loss count in its checkpoint
and warns. The provider section reports degraded data while retained loss
counts are present. Checkpoints advance every five seconds, including during
busy work. A worker with no update for 30 seconds is stale. A clean stop records
a stopped checkpoint. If checkpoint freshness cannot be confirmed, provider
health is out of date. The queue, worker and provider reads each report their
own status and as-of time.

The public queue probe checks database reachability. Platform operations
administrators can find up to five of the oldest outstanding and five recent
dead-lettered traces. Workspace operators need workspace-wide audit permission
for their own trace. Erasure retires its queue trace and removes queue
telemetry. Other linked lifecycle outcomes remain as anonymous evidence.
Provider totals carry only the fixed environment, capability and outcome
dimensions, with no customer content or provider references.

## Build plan

Implement the queue read projection and move checkpoints and provider
measurements outside the worker settlement path. The separate engineering
plan covers migration 181, retention, indexes, upgrade, rollback and evidence.
Keep execution and callback verification rules in their owning services.
#95 owns execution policy and #98 owns model routing and cost.
