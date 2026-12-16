# Scheduled programme actions

[#146](https://github.com/r-scheele/Neo/issues/146) gives programme events a
durable schedule. Opening or changing a registration deadline, submitting an
application, reaching capacity, and verifying a payment can queue work from the
programme's published definition.

The runtime supports submission and stage notices, instalment reminders, notices
after verified payment, and registration closure at a deadline or capacity limit.
New versions reject unsupported combinations. A reminder can check whether the
application form has recorded upload references for a configured document
question. A repeating section must contain the reference in each row. The
document capability owns the document's verification state.

Each scheduled occurrence binds the workspace, programme, immutable definition
version, rule, and optional application and instalment to an existing outbox
command. Stable keys deduplicate occurrences. A deadline change records a new
revision and cancels commands for the previous deadline. Closing or archiving a
programme cancels its pending work. Withdrawal or rejection cancels work for the
affected application before any notice about the new stage is queued.

A programme with a deadline-close rule needs a deadline before opening. Its IANA
timezone defaults to UTC. The database stores the UTC instant and the programme
timezone. UTC timestamps are absolute. A numeric offset must match the specified
wall time in the programme timezone. An ambiguous hour needs its chosen offset,
and a missing local hour is rejected. A reminder offset counts elapsed 24-hour
days. Registration stops accepting submissions at the stored instant.

The existing worker claims scheduled commands with a unique lease owner for
each attempt. The transaction locks the programme and application before checking
the lease. It checks current eligibility, records the result and completes the
command together. A stale lease cannot complete work. An expired final attempt
becomes dead-lettered. Programme events, scheduling, and cancellation use the
same database transaction.

The worker accepts a transaction-bound notification handoff. The normal
composition records delivery as unavailable until #158 supplies that handoff.
The worker can still close registrations and record rule outcomes. #158 owns
consent, channel delivery and provider confirmation. This feature does not call
a payment provider or treat a queue result as payment or delivery evidence.
