# Shared opportunity discovery

First slice of [#523](https://github.com/r-scheele/Neo/issues/523) and [#524](https://github.com/r-scheele/Neo/issues/524): jobs only. One permitted read of a public source serves every customer. Each customer's preferences, matches and applications stay private. It uses no Firecrawl, model or other paid provider.

The queue is not registered in the default workers and no source is registered, so nothing runs in production. [#688](https://github.com/r-scheele/Neo/issues/688) must approve a source's rights before anyone grants it.

## How it works

| Part | Source | Behaviour |
| --- | --- | --- |
| Contracts | `opportunity-contracts.ts` | Maps Greenhouse, Lever, Ashby, and RSS, Atom or JSON Feed records to one set of facts. A field the source does not state stays absent. |
| Discovery | `opportunity-discovery.ts` | Source registry, permissions, shared refreshes, listings and canonical records. |
| Matching | `opportunity-matching.ts` | Returns `eligible`, `uncertain` or `ineligible` with reasons for one participant, ranked by PostgreSQL full-text search. |
| Storage | `188_neo_opportunities.sql` | Six public tables and two private ones. Account erasure deletes the private rows and, from migration 191, the participant's application attempts. |

- **Permission.** Discovery and submission are separate and denied by default. A grant needs its terms evidence and a review date, and ends on that date. Only the latest decision counts. Neo checks it before every request and again before saving, so a decision made during a read discards the result.
- **Submission.** `application-forms.ts` calls `submissionTarget` when an application starts, is previewed and is approved, and again in the transaction that reserves its one dispatch. An opening that is not open, one past its deadline with no fresh listing, or any source with an open listing but no submission grant in force, hands off to a person. A withdrawn listing's source no longer counts. A participant who is erased, or has asked to be, cannot start an application, and an approved one is not sent. A participant applies to an opening once across tasks and workspaces, unless the earlier attempt is known to have failed. Records that are flagged as possible duplicates, share a requisition or a link, or now hold a listing already applied to count as the same opening. Within one source, only a link that names an opening relates two listings, so a shared careers page does not. For related records, all sources must permit submission, and a second application goes to a person. Migration `191_neo_application_opportunity_fence.sql` stores the link and its fence. Only the loopback fixture can submit.
- **Refusals.** A `401`, `403` or `451` records a denial. No other route is tried, and only a new operator grant reopens the source. A `429` and other failures back off.
- **Shared reads.** Any number of requests for a source share one queued command until it settles. The minimum interval and daily request quota apply to the source, not to each customer.
- **Changes.** Conditional requests and content hashes skip unchanged records. A listing closes when the source marks it unlisted, or after two complete reads in a row without it. A partial or failed read closes nothing, and neither does a Greenhouse board that returns fewer jobs than it declares. Feeds usually hold only recent entries, so absence from a feed counts only if the source is registered as `exhaustive`.
- **Bad records.** A link over 2,048 characters once encoded rejects its own record, and the rest of the source is saved. A date outside 1970 to 2199, such as `9999-12-31`, stands for no date: the deadline becomes unclear and the publication date unknown.
- **Duplicates.** Listings merge on the issuer's requisition ID or a validated link that names one opening. Placeholders such as `N/A` are not IDs, and a page that may list many openings, such as `/careers?p=2`, does not identify one. Weaker likenesses stay separate and may be flagged as possible duplicates. An issuer's own source outranks a repost. Disagreements between issuer sources are recorded, and matching treats those fields as uncertain.
- **Matching.** Missing or conflicting facts produce `uncertain`. SQL first removes every opening the customer certainly cannot take, using the same rules as `assessOpportunity`. Expired, stale and unpermitted records are never shown as eligible. One match then reads up to 2,000 of the rest, certain matches first and then by relevance, and sets `truncated` when there were more.
- **Locks.** A save or a permission decision locks its own source and then the records it touches. The catalogue-wide lock is held only while new listings are linked, and a denial never takes it. A denial can still wait for a save already in progress on the same source, or on a record both sources supply.
- **Counters.** Each run stores requests, bytes, and parsed, rejected, changed and withdrawn records. Each match returns its verdict counts. [#517](https://github.com/r-scheele/Neo/issues/517) owns cost events.

## Operator actions

There is no HTTP or admin screen yet. `createOpportunityDiscovery` takes a current super-admin session, and every decision is audited.

1. `registerSource` stores the official board name or feed address, the hosts its links may use, and the limits. It grants nothing.
2. `decidePermission` grants or denies one scope. Use it to deny a source at once, or to grant it again after a refusal is resolved with the publisher.
3. `scheduleDue` queues permitted sources that are due and drops records whose permission has lapsed. No scheduler calls it yet.

If the database fails repeatedly, the refresh command ends as a dead letter. The next request for that source drops it, backs off like any failed read, and then queues a new one. Replaying the old command does nothing.

## Checks

```bash
cd platform/neo-api
node --test --test-concurrency=1 --import tsx test/neo-opportunity-discovery.test.ts
NEO_TEST_POSTGRES_URL=postgresql://neo:neo@127.0.0.1:5549/neo_test node --import tsx scripts/benchmark-discovery.ts
```

The benchmark runs 1, 40 and 1,000 synthetic customers against local fixtures and fails if source requests grow with customers. It also times two 2,500-job boards, a denial during each, and matching against 20,000 openings. `benchmarks/opportunities/fixtures.ts` holds the fixtures and the labelled matches.

## Limits

- Fixtures follow the vendors' public documentation. No live board has been read.
- [Greenhouse](https://developers.greenhouse.io/job-board.html) does not document pay, workplace or employment type on its list endpoint, so these stay unknown. A board over 2 MB fails without closing anything.
- [Lever](https://github.com/lever/postings-api) does not document its salary interval values. Unrecognised ones stay unknown. One run reads at most 500 postings, so a larger board never finishes a complete read. Its removed jobs are not closed. They become uncertain and drop out after 30 days.
- [Ashby](https://developers.ashbyhq.com/docs/public-job-posting-api) documents no job ID, so the job URL identifies a listing.
- Links between records are not revisited. If a requisition ID is added later, one opening can keep two records. A feed entry pointed at another job stays with its first one. Relinking must also carry over a customer's applied and dismissed marks.
- Titles and descriptions are untrusted text. Hidden direction marks are removed, but markup such as `<script>` is kept as text, so anything that displays it must escape it.
- Experience and location text is read conservatively. "Nigeria, Kenya" and "Lagos, London, UK" leave the country unknown, unless the second line comes with a country the source supplies. "Austin, Texas, United States" is read as one place; states and provinces are known for the United States, Canada, the United Kingdom and Nigeria. Only an explicit demand, such as "You must have at least 5 years of experience" or a minimum directly under a "Requirements" heading, can reject a customer. Every other mention, including a preference, becomes a question.
- None of the three documents `ETag` support. Neo sends validators only after a source returns them.
- Missing here: the other #524 categories, structured skills, operator merge and split, scam moderation, and any live submission. Nothing yet checks that a form's address belongs to the opening's source.
