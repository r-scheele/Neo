# Engineering plan for queued operation telemetry

Part of #577. Builds on DESIGN-SPEC-0577 and programme base `94dac651`.

1. Read capped trace projections from the queue and verified delivery evidence.
   Retain the stored trace for existing live work and use the queue ID when its
   trace was empty. The shared recorder gives all Commerce outcome stages the
   claimed inbox trace. Its detached connection has a 16-item backlog, a
   100 ms lock deadline, a 250 ms connection and statement deadline and a
   500 ms client query deadline.
2. Migration 181 adds checkpoint and provider totals tables. It builds indexes
   concurrently under an advisory lock. The trigger schema phase commits before
   the existing erasure backfill starts. Each committed phase is recorded so the
   app and PostgreSQL CLI can resume after an interrupted migration. The erasure trigger
   removes queue telemetry, anonymises other linked evidence, and orders old
   lifecycle writers against erasure on the source row. It recognises Commerce
   `deleted:%` conversation and idempotency keys from the previous release.
   The funnel report excludes these per-row anonymous records from journey
   counts, completion, abandonment, recovery and release thresholds. It reports
   anonymous stage totals separately and returns no erased trace or source ID.
   Verify the same behavior after upgrading prior-release erased rows and after
   running live erasure, with an unaffected completed journey as a control.
3. Provider adapters classify their own returns and use the queue's retry and
   ambiguity rules. Queue, worker and provider health use separate bounded reads
   and a five-second cache. Existing maintenance prunes seven-day-old records.
   Verify against PostgreSQL with rejected and blocked writes, duplicate and late
   results, restart, erasure with a preceding-release writer, tenant refusal
   and guard removals.
4. Measure the writer window using 100,000 inbox, 100,000 outbox and
   200,000 prior lifecycle rows. Both versions retired 20,000 old traces.
   The longest sampled pair of queue updates was 10.68 s with the reviewed
   migration and 0.49 s with the split migration. Total migration time
   was 10.79 s and 10.24 s. These are synthetic local timings.

Apply 181 before starting the updated binary. For an application rollback,
leave the schema, migration records and triggers in place. The prior Commerce
release still uses the old erasure update and lifecycle insert shapes, which
181 handles after the rollback. Pause workers if that rollback or the queue
checkpoint cannot be verified. Queue payload and provider idempotency contracts
stay with their existing owners.
