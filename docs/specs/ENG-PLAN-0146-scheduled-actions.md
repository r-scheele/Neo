# Scheduled actions engineering plan

1. Compile the existing schedule syntax and add bounded event triggers and a
   document guard. Validate the supported combinations before publication and
   keep immutable published versions replayable.
2. Attach schedule occurrences to the PostgreSQL outbox. Create and cancel them
   in the transaction that changes the programme, submission or payment record.
3. Handle schedules in the existing worker. Check the queue owner under the
   programme lock and re-read the pinned rule and current records. Keep queue
   outcomes, database effects and audit evidence together.
4. Verify delayed execution, receipt deduplication, recovery from stale leases,
   terminal expiration, concurrent workers, deadline edits and cancellation on
   PostgreSQL 17. Use a durable fake notification handoff for verification.
5. Run existing programme, approval and queue regressions. Independently review
   the combined candidate before integrating it into the programme branch.
