# Shared opportunity discovery

First slice of [#523](https://github.com/r-scheele/Neo/issues/523) and [#524](https://github.com/r-scheele/Neo/issues/524): jobs only. One permitted read of a public source serves every customer. Each customer's preferences, matches and applications stay private. It uses no Firecrawl, model or other paid provider.

The queue is not registered in the default workers and no source is registered, so nothing runs in production. [#688](https://github.com/r-scheele/Neo/issues/688) must approve a source's rights before anyone grants it.

## How it works

| Part | Source | Behaviour |
| --- | --- | --- |
| Contracts | `opportunity-contracts.ts` | Maps Greenhouse, Lever, Ashby, and RSS, Atom or JSON Feed records to one set of facts. A field the source does not state stays absent. |
| Discovery | `opportunity-discovery.ts` | Source registry, permissions, shared refreshes, listings and canonical records. |
| Matching | `opportunity-matching.ts` | Returns `eligible`, `uncertain` or `ineligible` with reasons for one participant, ranked by PostgreSQL full-text search. |
| Storage | `188_neo_opportunities.sql` | Six public tables and two private ones. Account erasure deletes the private rows. |

- **Permission.** Discovery and submission are separate and denied by default. A grant needs its terms evidence and a review date, and ends on that date. Only the latest decision counts. Neo checks it before every request and again before saving, so a decision made during a read discards the result.
- **Refusals.** A `401`, `403` or `451` records a denial. No other route is tried, and only a new operator grant reopens the source. A `429` and other failures back off.
- **Shared reads.** Any number of requests for a source share one queued command until it settles. The minimum interval and daily request quota apply to the source, not to each customer.
- **Changes.** Conditional requests and content hashes skip unchanged records. A listing closes when the source marks it unlisted, or after two complete reads in a row without it. A partial or failed read closes nothing. Feeds usually hold only recent entries, so absence from a feed counts only if the source is registered as `exhaustive`.
- **Duplicates.** Listings merge on the issuer's requisition ID or a validated canonical URL. Anything less certain stays separate and is flagged as a possible duplicate. An issuer's own source outranks a repost. Disagreements between issuer sources are recorded, and matching treats those fields as uncertain.
- **Matching.** Missing or conflicting facts produce `uncertain`. Expired, stale and unpermitted records are never shown as eligible. One match reads at most 2,000 open records and sets `truncated` when there were more.
- **Counters.** Each run stores requests, bytes, and parsed, rejected, changed and withdrawn records. Each match returns its verdict counts. [#517](https://github.com/r-scheele/Neo/issues/517) owns cost events.

## Operator actions

There is no HTTP or admin screen yet. `createOpportunityDiscovery` takes a current super-admin session, and every decision is audited.

1. `registerSource` stores the official board name or feed address, the hosts its links may use, and the limits. It grants nothing.
2. `decidePermission` grants or denies one scope. Use it to deny a source at once, or to grant it again after a refusal is resolved with the publisher.
3. `scheduleDue` queues permitted sources that are due and drops records whose permission has lapsed. No scheduler calls it yet.

If the database fails repeatedly, the refresh command ends as a dead letter and the source waits. Replay the command from the durable queue. Repeating a settled refresh does nothing.

## Checks

```bash
cd platform/neo-api
node --test --test-concurrency=1 --import tsx test/neo-opportunity-discovery.test.ts
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx scripts/benchmark-discovery.ts
```

The benchmark runs 1, 40 and 1,000 synthetic customers against local fixtures and fails if source requests grow with customers. `benchmarks/opportunities/fixtures.ts` holds the fixtures and the labelled matches.

## Limits

- Fixtures follow the vendors' public documentation. No live board has been read.
- [Greenhouse](https://developers.greenhouse.io/job-board.html) does not document pay, workplace or employment type on its list endpoint, so these stay unknown. A board over 2 MB fails without closing anything.
- [Lever](https://github.com/lever/postings-api) does not document its salary interval values. Unrecognised ones stay unknown. One run reads at most 500 postings.
- [Ashby](https://developers.ashbyhq.com/docs/public-job-posting-api) documents no job ID, so the job URL identifies a listing.
- None of the three documents `ETag` support. Neo sends validators only after a source returns them.
- Missing here: the other #524 categories, structured skills, operator merge and split, scam moderation, and any submission. The submission permission is recorded, but nothing uses it.
