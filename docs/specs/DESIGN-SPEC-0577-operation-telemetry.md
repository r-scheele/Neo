# Trace queued Neo operations

Part of #577. Use the existing queue trace and append-only Platform Core
lifecycle evidence. Generate an opaque execution ID at receipt or enqueue.
A request acknowledgement has its own ID, and a duplicate keeps its first
execution ID. Child commands inherit the trace only in the same tenant.
After verified provider evidence is matched to a command, read the result
under that command's trace. Never join on a request header, customer or
transaction identifier supplied as a trace.

## Signal dictionary

| Signal | Source | Fields |
| --- | --- | --- |
| Execution timeline | Durable inbox/outbox lifecycle and verified delivery receipts | Trace ID, timestamp, stage, queue kind, attempt, status, outcome, elapsed milliseconds, failure class |
| Queue pressure | Current queue rows | Counts by fixed state, oldest unfinished age, due depth, expired lease count, oldest reconciliation age |
| Worker progress | Last completed worker-loop checkpoints in PostgreSQL | Ready and stale counts, last checkpoint for each process role |
| Provider results | Recent durable outbox settlements | Counts, latest result time and elapsed milliseconds by fixed capability and outcome. Environment comes from the deployment. |

Only these fields cross the trace read boundary. Structured request and
provider logs use fixed classes, methods and routes. Unknown values collapse
into a fixed bucket. No payload, raw error, route ID, URL, actor, participant,
workspace, provider reference or idempotency key is a dimension. Trace IDs
are lookup keys. Use the existing lifecycle history and retention boundary.
Workspace trace reads require workspace-wide audit permission. Platform
queue health and platform traces use the existing operations admin session.
The public queue probe reports availability only.

## Build plan

1. Make queue lifecycle events safe at the writer and reader. Link verified
   programme message receipts using the existing workspace and outbox join.
   Keep result matching and retry rules in the owning services. Other
   callback lanes adopt the same join after verification.
2. Add a small additive migration, 181, for the latest checkpoint per
   worker instance. Queue leases cannot distinguish an idle worker from one
   that stopped. Keep at most seven days of checkpoints and publish only
   bounded role aggregates. No participant data, new dependency, exporter or
   deployment setting. A sink failure cannot change the operation.

Verify on PostgreSQL 17 with synthetic data. Reopen the worker connection
between retry and success. Check deduplication, late verified delivery,
workspace denial, stale workers, erasure, private fixture values, bounded
labels, and a throwing log sink. Remove each relevant guard in turn and
confirm its test fails. #95 owns execution policy and #98 owns model routing
and cost.
