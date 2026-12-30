# DESIGN-SPEC-0959: Match personal listings to saved requests

**One-line summary:** When a published, web-supplied listing fits a saved request, in either order of arrival, record why and queue at most one permitted alert per buyer and listing, dropped if it no longer holds.
**Tracking issue:** #959 (part of #953)
**Workflow path:** `design-eng-implement` (migration, concurrency, outbound notification)
**Surfaces affected:** `platform/neo-api`
**Public-claims impact:** `none`

## 1. Problem and current state

[#955](DESIGN-SPEC-0955-private-demand-requests.md) keeps what a participant wants and
[#956](DESIGN-SPEC-0956-personal-items.md) keeps what a participant sells. Nothing joins them.

| Existing capability | Reuse | Not reused |
| --- | --- | --- |
| Homes matching (`homes-matching.ts`) | Versioned pair, recheck before send, area normalisation | Its tables and rental rules. Its dispatch sends inside a database transaction, which this design forbids. |
| Shared opportunities (#525, migration 188) | A missing fact is never a pass | Its tables, sources and job criteria |
| Notifications (#515) | Opt-in, STOP, quiet hours, caps, digests, templates, attempt marker, unknown-outcome handling | It has no product purpose, event type or domain recheck |
| Operating costs (#517) | The delivery cost line written by `notifications/cost.ts` | Matching adds no paid call |

## 2. Scope and non-goals

### In scope

- Evaluation when a published listing or an active request changes.
- Deterministic filters, indexed candidates, recorded reasons, buyer decline.
- One alert decision per buyer and listing, and a final check at dispatch.
- Migration 197, classification, erasure and tests.

### What may enter matching, and what an alert may say

Only a #956 item that is published from an independent web submission enters matching. That private,
owner-only web review is [#975](https://github.com/r-scheele/Neo/issues/975). The matcher reads
`web_facts` and nothing else. A chat draft, chat text or chat attachment creates no job, candidate, pair or
alert.

An alert to one customer uses only those web facts and a public link. Nothing from another customer's chat
may appear in it. A saved-search match is a marketing message. The coordinator checked this against the
[WhatsApp Business policy](https://business.whatsapp.com/policy) section on protecting data and Meta's
[template categorisation](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization).

The public page and link belong to [#968](https://github.com/r-scheele/Neo/issues/968). Without a live link
for the item version, a match is recorded and no alert is created.

### Not in this spec

- *Owned by #975:* the web submission that publishes an item.
- *Deferred to #968:* the shareable page, card and link.
- *Separate surface:* WhatsApp wording, showing a match, expressing interest, introductions, delivery quotes.
- *Deferred:* product aliases, fuzzy or semantic matching, distance by coordinates, seller demand signals.
- *Gated:* template approval and any live send.

### Gates

- None for the design. No provider, credential or production action.

## 3. Design

### 3.1 Overview and flow

```mermaid
flowchart LR
  L[Web-supplied item published, resumed or repriced] -->|same transaction| Q[(outbox: match job)]
  R[Request confirmed, edited or resumed] -->|same transaction| Q
  Q --> M[Matcher: keyset page of candidates]
  M -->|one short transaction per pair| P[(neo_item_matches)]
  P --> I[Notification intent]
  I --> D[Dispatch: lock, recheck, commit attempt]
  D -->|no locks held| W[WhatsApp adapter]
```

Each side enqueues its job in the transaction that commits its change, and a job runs only after that commit.
Whichever of two concurrent changes commits second has a job that sees both, so no pair is lost and no sweep
is needed. Pause, withdrawal, sale, cancel and expiry enqueue nothing: the dispatch check is authoritative.

### 3.2 Components and interfaces

`src/commerce/item-matching.ts` owns a pure evaluator, the job handlers, the pair record, decline and the
dispatch check.

| Function | Owner | Contract |
| --- | --- | --- |
| `lockCurrentDemand(tx, requestId, version, now)` | #955, exists | Returns nothing if the request is no longer current. |
| `lockCurrentPersonalItem(tx, reference, expectedVersion, excludeParticipantId)` | #956 | Locks the owner's user row `FOR UPDATE NOWAIT`, then the item `FOR SHARE NOWAIT`, and returns the web facts, or nothing. A held lock raises PostgreSQL `55P03`, which aborts the transaction. |
| Candidate pages | #959 adds | Demand candidates ordered by request ID, item candidates ordered by reference, each with the owner's ID for server use only. |
| Change hooks | #959 adds | Enqueue calls inside #955 confirm, edit and resume, and #956 publish, resume and price confirmation. |

#959 adds the candidate methods and hooks in its implementation, after #955 and #956 merge. Neither is a
condition of approving this design.

**Jobs.** Outbox domain `neo-item-matching`, commands `match_item {reference, version, after}` and
`match_demand {requestId, version, after}`. The idempotency key is the whole payload. A job reads one page of
200, evaluates each pair in its own transaction, then enqueues the next page from the last ID. Rows created
behind the cursor have their own jobs. A job whose subject is no longer current ends without work.

**Notification additions (#515).** Purpose `item_match_alerts` (category `marketing`, with its own opt-in),
event type `item_match` with data `{ count, reference }`, its STOP phrase and reply, and a runtime check
`stillRelevant(tx, intents, now)`. Dispatch calls it for `item_match` intents before writing the attempt
marker. Without a registered check those intents are suppressed. New reasons: `match_unavailable`,
`no_public_link`, `template_unapproved` and `match_busy`. The link is built from the reference on a fixed Neo address.

**Approved template always.** As a conservative programme policy, `item_match` needs an approved marketing
template, verified within the age limit, even inside the 24-hour window. This is Neo's own rule, stricter
than #515, and not a claim that Meta requires it for every message in an open window.

### 3.3 Matching rules

A pair passes only if every stated requirement is shown true by a web fact.

| Requirement | Passes when | Unknown |
| --- | --- | --- |
| Owner | Listing owner is not the requester | Never passes |
| Product | Match key of `product` equals that of the item's `name` or `model` | n/a |
| Variant | Request has none, or keys are equal | Item lacks a requested variant: no |
| Storage | Request has none, or numbers are equal | Item lacks it: no |
| Size | Request has none, or keys are equal | Item lacks it: no |
| Condition | `any`, or equal | n/a |
| Location | `anywhere`; or `this_area` with the same normalised area | `within_radius` never passes, even in the same area, because no distance is verified. `this_area` with another area: no |
| Price | `withinPriceCeiling`; `null` means no limit | Accepting offers never rescues a price over the ceiling |
| Availability | `lockCurrentPersonalItem` returns it, quantity at least 1 | No |

The match key is lower-cased NFKC text with runs of other characters collapsed to one space. "iPhone 13" does
not match "iPhone 13 Pro", and "iPhone13" also misses: a missed match is the accepted cost until aliases are
measured. A variant the request did not mention does not block, and is shown with the match.

Reasons are stored as codes such as `price_within_ceiling` and `area_same`, with both versions and the rule
version. No budget, requirement text or identity of the other side is stored in them or logged. A seller gets
no match, count or buyer list.

### 3.4 Data model and migrations

Migration 197, additive, after 195 (#955) and 196 (#956).

```text
neo_item_matches
  id TEXT PK
  participant_id TEXT -> users ON DELETE CASCADE          (the buyer)
  request_id TEXT     -> neo_demand_requests ON DELETE CASCADE
  reference  TEXT     -> neo_personal_items  ON DELETE CASCADE
  request_version, item_version INTEGER
  rule_version INTEGER, reasons JSONB
  declined_at TIMESTAMPTZ NULL
  created_at, updated_at TIMESTAMPTZ
  UNIQUE (request_id, reference); index (participant_id, reference); index (reference)

neo_match_key(text) IMMUTABLE
index neo_demand_requests (neo_match_key(requirements->>'product'), id) WHERE state = 'active'
index neo_personal_items  (neo_match_key(web_facts->>'name'), reference)  WHERE state = 'published'
index neo_personal_items  (neo_match_key(web_facts->>'model'), reference) WHERE state = 'published'
```

Candidate queries use the product key and the evaluator applies the rest. Erasing either side removes the
pairs by cascade. Notification erasure removes the buyer's intents. After a seller is erased, a buyer's
intent holds only the reference, a price-free key and a count, and is suppressed. Classify every column.

### 3.5 Alert decision: one per buyer and listing

Several of one buyer's requests can fit the same item. In the pair's transaction, holding the buyer's lock:

1. Upsert the pair. If any pair for this buyer and reference is declined, stop. Declining a match declines
   the item for that buyer, across requests and versions.
2. If the request has `notify = none`, or there is no live public link, stop.
3. Read the buyer's earlier intents for this reference. An intent is **waiting** if it is not suppressed, has
   no provider attempt other than `rejected`, and its delivery is not finished.
   - Stop if a waiting intent is for the current item version.
   - Stop if any intent has a provider attempt other than `rejected` at a price no higher than the current one.
   - Otherwise mark every waiting intent for an older item version suppressed as `superseded`, in this same
     transaction.
4. Publish one intent with deduplication key `item-match:{reference}:{itemVersion}:{n}`, where `n` counts the
   earlier intents, supersede key the reference, expiry the item's, `sensitivity` `public`, and only fixed
   copy, a count and the link.

A price change, pause and resume therefore replace a queued alert instead of being blocked by it. #515 keeps
one intent per participant and deduplication key and rejects a changed payload under the same key; the
version and `n` give each replacement its own key, and step 3 stops a replay before it publishes. #515's
supersede key only compares intents on the same route, so step 3 marks old ones itself, through a new #515
function called under the buyer lock. A job for an old version cannot supersede a newer one, because the
locking read returns nothing for it. If the old intent already holds that period's digest delivery, the
replacement goes in the next digest.

The buyer lock serialises steps 3 and 4, so two requests or two workers publish one intent for a version.
A price drop after a delivered alert gives one more. A queued intent that is later
suppressed does not count as sent. The price of an earlier attempt comes from the
`neo_personal_item_versions` row named in its key. The route is the buyer's most recent verified WhatsApp
window route; with none, nothing is published.

**Volume** is left to #515's digest and daily cap; there is no cheapest-first selection. A listing job uses
`immediate` or `daily_digest` as `notify` says. A request job, which may find many existing items, always
uses `daily_digest`, so they arrive as one message with a count and the first eligible item's link.

### 3.6 Concurrency and the final check

**One lock order, for the matcher and for dispatch:**

1. The buyer's canonical-participant advisory lock. The repository rule is to take it before any row lock.
2. The buyer's user row, through `lockCurrentDemand`.
3. For each item, in reference order, `lockCurrentPersonalItem`: its owner, then the item, both `NOWAIT`.
4. Pair and notification rows.

A transaction holding the buyer never waits for a second user or for an item, so two people buying from each
other cannot deadlock. On `55P03` the whole transaction rolls back: no pair change, intent or attempt
survives, and nothing is sent. The job or delivery is retried with backoff and jitter, at most five times.
An exhausted job goes to the dead letter for replay. An exhausted delivery is suppressed as `match_busy`.
Existing retry classification must treat `55P03` this way; dispatch must not count it as a provider attempt.

**Dispatch.** Inside the existing preparation transaction, `stillRelevant` locks as above and requires: the
item current at the intent's item version with a live link, the buyer has not declined it, and at least one
of the buyer's active requests with alerts on still passes the full rules. #515 then applies opt-in, STOP,
template, quiet hours and caps, writes the attempt marker and commits. The provider call follows with no
database lock. A retry after an explicit rejection runs the whole check again. A possibly accepted send goes
to reconciliation and is never resent.

**What the check can and cannot promise.** A sale, edit, cancel, decline or opt-out committed before the
attempt marker commits always suppresses the alert. One committed after it cannot recall a message already
being handed to the provider, and no check can without holding a lock across the network. So the alert
carries no price, and its link reads the current page, which says when the item has gone. Blocking a sale
while a send is in flight would tie selling to the provider's response time; it is rejected here.

### 3.7 Environments and flags

Same behaviour everywhere, with mock providers locally. No new flag: nothing alerts without a public link,
the buyer's #515 marketing opt-in and an approved current template. Dispatch stays suppressed until all three
exist.

## 4. Acceptance scenarios

Owner: `test/neo-item-matching.test.ts`, private PostgreSQL 17, mocks only, with a stub public link.

1. Request first: a used iPhone 13 128GB at Tanke below ₦370,000, then a ₦350,000 web-supplied published item, gives one pair and one intent.
2. Item first: the same facts in reverse order give the same result.
3. A request and a publication committing concurrently, repeated many times, always give exactly one pair.
4. Own item, wrong or unknown storage or size, another area for `this_area`, `within_radius` in the same or another area, `below` at the exact ceiling, and "13 Pro" give nothing.
5. Redelivered jobs, a worker restarted between pages and two workers on one pair give one intent.
6. 450 candidates page as 200, 200, 50 with no repeat or omission, in both directions.
7. Sold, repriced, withdrawn, expired, declined, cancelled, edited, STOP or opt-in withdrawn before dispatch: the mock adapter is never called.
8. A sale raced against dispatch either commits first and suppresses, or commits after the attempt marker. A held owner or item lock gives `55P03`, a full rollback and a bounded retry that succeeds once released, and `match_busy` when it is not. Two people who buy from each other never deadlock.
9. Three overlapping requests from one buyer give one alert for an item. Declining it once silences all three; cancelling the request that published it still alerts while another passes.
10. A price drop after a delivered alert gives one more; a rise or pause and resume gives none. An unknown outcome is not resent.
11. Erasing either participant removes the pairs and leaves the other side's records.
12. A draft, chat facts or a chat attachment, alone or beside web facts, never enter a job, candidate, pair or intent, and never appear in an alert.
13. No link, no opt-in, or a missing, unapproved or stale template, inside or outside the window: the adapter is never called.
14. A new request fitting many items sends one digest, within the daily cap.
15. With the v1 alert queued and unsent, a price drop to v2 leaves only v2 eligible: v1 is `superseded`, the adapter is called once, for v2. The same holds for pause then resume, for a new route, and for a daily digest; redelivering either job adds no intent.
16. With many unrelated rows, `EXPLAIN` uses the product-key indexes.

## 5. Unknowns proved

| Assumption | How checked | Result |
| --- | --- | --- |
| Dispatch commits the attempt before transport, under the participant advisory lock | Read `dispatch.ts` | Holds |
| Dispatch has no domain recheck, and intents no product purpose or event | Read `dispatch.ts` and `contract.ts` | Holds |
| Public item facts come only from a web submission | Read the unmerged #956 service on 2026-12-30 | Holds: `web_facts`, null while draft |
| Items carry size and model, and the locking read exists | Same | Holds; recheck after merge |
| A web submission surface and a public link exist | #975 and #968 | Not yet: both are open |
| Migration 197 is free | Base and the #955 and #956 worktrees | 195 and 196 are taken; recheck before integration |

## 6. Architecture and contract references

[Notification delivery](DESIGN-SPEC-0515-notification-delivery.md),
[operating costs](DESIGN-SPEC-0517-operating-costs.md), [separation rules](../SEPARATION.md).

## 7. Alternatives considered

| Option | Rejected because |
| --- | --- |
| Periodic sweep of all pairs | Cost grows with requests times items, and alerts are late. |
| Model or embedding comparison | Hard requirements must be deterministic, and no measured need exists. |
| One alert per pair | Overlapping requests would repeat the same item to one person. |
| Cheapest item chosen across pages | Needs state across jobs; the digest and cap already bound volume. |
| Send while holding the item lock | A slow provider would block sales and hold connections. |

## 8. Trade-offs

- Exact product keys miss spellings; false matches are judged worse.
- Until #975 ships nothing qualifies, and until #968 ships no alert is sent.
- A busy seller causes retries, and a lock held past them needs a replay. The tests record both.
- A digest links to one item of several.

## 9. Rollout and rollback

- **Order:** approve this design, then #955 and #956 merge, then the #959 engineering plan and implementation,
  which adds the hooks and candidate methods. Matching waits for #975, and alerts for #968 and template
  approval.
- **Rollback:** remove the enqueue calls and stop the matching worker domain, keep `stillRelevant` registered
  or suppress queued alerts, and reconcile in-flight attempts. Keep the table, indexes, classification and
  erasure. Never drop customer data.
