# Engineering plan for queued operation telemetry

Part of #577. Builds on DESIGN-SPEC-0577 and programme base `bfc42a6`.

1. Remove queue lifecycle inserts from the claim, dispatch, retry and settlement
   paths. Read the durable queue and verified result rows through scoped,
   capped projections. Keep the previous value of an existing trace and
   use a fixed fallback for an empty legacy ID. Remove the queue trace
   association during participant erasure and remove legacy queue telemetry
   linked to that erased row. A trace read does not return underlying row IDs.
2. Migration 181 adds process checkpoints, minute totals for provider calls and
   lookup indexes. The separate telemetry connection has one active query and
   a bounded backlog. Short connection, statement and lock limits drop failed
   writes. Attempts are timed around the provider call, outside certification
   and queue settlement. The existing periodic privacy maintenance owns
   pruning. Expired samples and checkpoints are removed at the next successful
   cleanup after seven days. Protection and retention do not depend on new
   heartbeat writes.
3. Reuse queue aggregation behind operations access, with a short per-process
   cache and query deadline. Check trace filters and write cost with at least
   100,000 synthetic rows. Exercise failed INSERT, lock contention, an artificially
   slow sink, restart, duplicate and late results, erasure joins and tenant
   refusal on isolated PostgreSQL. Demonstrate each guard with a failing test.

Apply the additive migration before starting the new binary. To roll back, leave
the tables and indexes in place and switch the application back. No in-flight
queue payload or stored trace needs conversion. Replay, acknowledgement,
provider idempotency and reconciliation stay in their current owners.
