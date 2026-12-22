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
| Worker progress | PostgreSQL process checkpoints | Ready and stale counts and last checkpoint by role |
| Provider calls | PostgreSQL minute totals | Fixed capability, classified outcome and elapsed milliseconds per deployment environment |

The queue projection reports the state on disk. It does not reconstruct a
provider result or claim history from the number of attempts. Only a provider
call contributes provider latency. A skipped, cancelled or suppressed job
contributes queue state only.

There is no new queue lifecycle event stream. Durable work must never wait
for a telemetry write. Checkpoints and aggregate provider observations use a
bounded, independent connection. Failed or excess writes are counted and
dropped. The health probe checks availability. The operations role can inspect
the server's supported tenant directory, and a workspace operator needs
workspace-wide audit permission to see their own trace. Erased work is excluded
and its queue trace association is removed. The new telemetry sink never
stores participant, source row, provider reference or notification keys.

## Build plan

Implement the queue read projection and move checkpoints and provider
measurements outside the worker settlement path. The separate engineering
plan covers migration 181, retention, indexes, upgrade, rollback and evidence.
Keep execution and callback verification rules in their owning services.
#95 owns execution policy and #98 owns model routing and cost.
