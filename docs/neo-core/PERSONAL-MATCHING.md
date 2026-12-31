# Personal item matching (#959, Phase A)

The worker can store private matches. The server gives the queue #975's `isApprovedPublication`, so
only a listing with a current staff approval of that exact version can match. A web submission or
public link alone is insufficient. No application entry can publish a listing yet, so matches exist
only in local tests. Jobs that completed before the approval reader was connected are not replayed. This phase creates no notification, sends no message and exposes
no buyer information to sellers.

## When a pair qualifies

Confirming, editing or resuming an active request queues a search for published listings. Publishing,
repricing or resuming a live listing queues the reverse search. Each transaction saves only the subject
ID, version and page cursor in the job. There is no backfill. Paused, sold, withdrawn, cancelled,
expired or superseded records cannot qualify.

Only independently submitted web facts count. Product must equal the name or model after Unicode NFKC,
lowercasing and collapsing ordinary separators and spaces. A plus sign is a separate significant token,
including full-width ＋. Galaxy S23+ differs from Galaxy S23, and M+ differs from M.
A stated variant, storage or size must be present
and match. Condition must match unless the buyer chose any. The seller must be someone else, with at
least one unit available. Offers do not relax a ceiling. “Below” excludes the limit and “at most”
includes it. Anywhere passes, same area needs equal area names, and radius requests never qualify
without verified distance, even within the same named area.

Customer replies (priority 100) come before matching jobs (200). Pages run in order within one
subject version. A dead letter cannot block a later edit or price change. Replaying an obsolete
version completes without changing the current pair.

Each page handles up to 200 candidates. Each pair locks the buyer first, then tries the owner and item
without waiting. Approval must cover the locked item version. The pair records reason codes and both
versions. A stored pair is history. A buyer read checks both versions, eligibility and approval again.
Declining applies across the buyer's requests and later versions of that listing. Erasing either side
removes its pairs.

## Check and recover

From `platform/neo-api`, use Node 24, mock providers and a private PostgreSQL 17 test database
in `NEO_TEST_POSTGRES_URL`. Run `node --import tsx --test test/neo-item-matching.test.ts`.

For an authorised operator on the intended database, inspect a failed job with
`npm run queue:ops -- show-outbox <id>`. Check the domain is `neo-item-matching` and the command
is `match_item` or `match_demand`. Lock contention retries automatically with backoff. After six
failed attempts, resolve the contention and run `npm run queue:ops -- replay-outbox <id> --actor=<operator-id>`
on the dead letter. Inspect it again for completion. Replaying the page updates the same pairs
and preserves declines. To roll back, stop enqueueing and drain or stop these jobs before removing
the worker registration. Keep migration 197 and the erasure rules.
