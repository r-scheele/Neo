# ENG-PLAN-0959: Match personal listings to saved requests

**Tracking issue:** [#959](https://github.com/r-scheele/Neo/issues/959)

**Implements:** [DESIGN-SPEC-0959](DESIGN-SPEC-0959-personal-matching.md), merged in #978

**Surfaces affected:** `platform/neo-api`

**Public-claims impact:** `none`

## 1. Summary

Two PRs. Phase A stores matches. Phase B decides alerts and rechecks them at dispatch. The main risks are
alerting on a listing that changed, sending outside the marketing rules, deadlocking two buyers who are also
sellers, and changing notification code that every other alert uses.

## 2. Dependencies

Paths below are relative to `platform/neo-api`. Base checked: `programme/neo-core` at `48b6e07e`, migration
head 193. #955 (migration 195) and #956 (migration 196) were not merged.

| Needed | From | Blocks |
| --- | --- | --- |
| `lockCurrentDemand`, `withinPriceCeiling`, lifecycle functions, table 195 | [#955](ENG-PLAN-0955-private-demand-requests.md) | Phase A |
| `lockCurrentPersonalItem`, `web_facts`, `confirmPersonalItem`, table 196 | [#956](ENG-PLAN-0956-personal-items.md) | Phase A |
| Web submission and a current approval read for one item version | [#975](https://github.com/r-scheele/Neo/issues/975) | Every real pair, link or no link. Code and stubbed tests can proceed. |
| Public link for one item version | [#968](https://github.com/r-scheele/Neo/issues/968) | Real alerts, not the code |
| Approved marketing template | provider approval | Any send |

The #955 and #956 names come from unmerged work. Read the merged code before Phase A and stop if a contract
differs.

**Approval gate.** The matcher takes an injected `isApprovedPublication(tx, reference, version)`, supplied only
by #975. `web_facts` alone is not approval. While it is unset, jobs complete and no pair, intent or send is
possible, even if a link is supplied. Every evaluation, every read that uses a stored pair and every dispatch
check calls it again after locking the item. Its answer is never stored in a pair, job or intent.

## 3. Shape of the change

### 3.1 Structures

`db/migrations/197_neo_item_matches.sql`, additive: `neo_item_matches`, `neo_match_key(text)` and the three
partial indexes in design section 3.4. `neo_match_key` uses `lower(normalize(value, NFKC))` and collapses
`[^[:alnum:]]+` to one space. SQL is the only implementation: the evaluator receives computed keys, so two
normalisers cannot disagree. Recheck that 197 is free before each integration.

**Location.** `anywhere` passes. `this_area` passes only for the same normalised area. `within_radius` is
always ineligible in this phase, even for the same area, because no distance is verified. No coordinates are
read or stored. Scenario 4 covers both areas.

Pairs cascade from the request and the listing, which erasure already deletes (#955's identity step and
#956's trigger). Erasure anonymises the `users` row, so the `participant_id` cascade alone is not enough.
Classify every column in `src/neo-core/data-classification.ts`.

### 3.2 New module

`src/commerce/item-matching.ts`: `evaluateMatch` (pure), `matchItem`, `matchDemand`, `declineMatch`,
`stillRelevant`, `itemMatchingQueue`.

Candidate reads stay with their owners: `listDemandCandidates(db, productKey, after, 200)` in
`src/neo-core/demand-requests.ts` and `listItemCandidates(db, productKey, after, 200)` in
`src/commerce/personal-items.ts`. Both return references and versions, never facts for a queued payload.

### 3.3 Jobs

Domain `neo-item-matching`, commands `match_item {reference, version, after}` and
`match_demand {requestId, version, after}`. Enqueue with `enqueueOutboxCommand` on the caller's transaction,
`idempotencyKey` from the whole payload and `maxAttempts: 6`. Hooks: #955 confirm, edit and resume; #956
publish, resume and price confirmation. Register the queue in `src/entry/dev-server.ts`. The handler returns,
and the worker completes the command.

**Retry classification.** `isRetryablePostgresError` recognises `55P03`, but the worker does not use it for
this kind of command. `runDurableWorkerOnce` in `src/shared/durable-queue.ts` passes a handler error to
`failOutboxCommand`, which retries only what `isTransientProviderFailure` accepts. A raw PostgreSQL lock error
is dead-lettered on its first attempt. The matching handler must therefore catch
`isRetryablePostgresError(error)` around its whole evaluation and throw `TransientProviderError`. Backoff and
per-command jitter then apply. After six attempts the job is dead-lettered and `queue:ops` replay restarts its
page. Evaluations are idempotent, so a replayed page repeats safely.

### 3.4 One evaluation

`withNotificationParticipant(buyer)` opens the transaction and takes the advisory lock. Then
`lockCurrentDemand`, `lockCurrentPersonalItem`, the approval read, evaluate, upsert the pair, and in Phase B decide the alert.
`publishNotificationIntent` takes the same lock again inside it; prove that nesting works in a test before
relying on it.

### 3.5 Changes to notification code (#515)

Each is limited to `item_match`. Existing event types must behave as before.

| File | Change | Why |
| --- | --- | --- |
| `contract.ts` | Purpose `item_match_alerts`; event `item_match` with `data {count, reference}`; validate the reference as a UUID and require `sensitivity: public` | Closed intent shape |
| `disclosure.ts` | Fixed copy for one and several matches; do not pass the validated reference as a free parameter | The guard accepts only digits and fixed words, so a reference would mark the intent `disclosure_blocked` |
| `policy.ts` | For `item_match`, skip the `in_session` result and require an approved template | #515 otherwise sends free-form inside the 24-hour window |
| `templates.ts` | Allow the `item_match` event type, with the link as its button value | Template selection checks event types |
| `preferences.ts` | STOP phrase "stop item alerts" and its reply | Marketing category is derived, so STOP promotions already covers it |
| `store.ts` | `supersedeWaitingIntents(tx, participantId, reference, olderThanVersion)` | The supersede key compares one route only |
| `dispatch.ts` | Runtime `stillRelevant` hook and `match_busy` | Final check |

The hook runs in `prepareAttempt` before the intent rows are locked, reading intent payloads without a lock.
That keeps the design's order: buyer, items, then notification rows. A missing hook suppresses `item_match`.
For a digest it locks items in reference order and suppresses each stale or unapproved item separately.

**Recovering the version.** `data` stays `{count, reference}`. The version comes from the deduplication key,
`item-match:{reference}:{itemVersion}:{n}`. `contract.ts` requires that exact form for `item_match`, with the
same reference as `data` and a positive version, and the supersede key equal to the reference. The hook parses
it with the same function and suppresses anything else. It never substitutes the item's current version.

**Held lock at dispatch.** A delivery is queued with `maxAttempts: 4` (`store.ts`), so there are at most three
retries, not the design's five. `retryBeforeSend` already turns `55P03` into `TransientProviderError`. The
hook tags its own lock errors. When a tagged error arrives and `command.attempts >= command.maxAttempts`, a
second transaction takes the participant lock and then verifies, in order:

1. this worker still holds the claim (`canUseClaim`);
2. the delivery still belongs to the command and is `queued` or `deferred`;
3. it has no provider attempt other than `rejected`.

Only then does it mark the `item_match` intents `match_busy`. If no other intent remains, it finishes the
delivery as suppressed. Otherwise it leaves those intents untouched and defers the command to now;
`deferOutboxCommand` returns the attempt, and the next run skips the suppressed matches. If a check fails, it
changes nothing. Untagged errors and other event types keep their present handling.

Digests are already grouped by purpose (`queueDueDigest`), and immediate deliveries hold one intent, so a
mixed delivery should not occur. Tests must show both that the sweep keeps purposes apart and that a mixed
delivery built by hand loses only its matches.

**Digest count and link.** After the hook and the other suppressions, the count is the number of surviving
matches, never a sum made at publication. The link is that of the first survivor in intent order, read under
the lock with its recovered version and passed to the adapter's `prepare`. A survivor without a link is
suppressed as `no_public_link` before the count is taken. Item changes after the attempt marker remain the
limit stated in the design.

The link comes from an injected `publicItemLink(tx, reference, version)`. Until #968 provides it, the runtime
leaves it unset, and no intent is created. Tests inject a stub. The route is the buyer's latest
`neo_notification_windows` route that is enabled in the runtime.

## 4. Environments, flags and release gates

Node 24, a private local PostgreSQL 17, `APP_ENV=test` and mock providers. No new variable, flag, dependency,
credential or provider activation. Matching runs wherever the queue is registered. Alerts stay off without a
link, the buyer's opt-in and an approved template.

## 5. Risky areas

- **Shared notification paths:** `policy.ts`, `disclosure.ts` and `dispatch.ts` serve task, job, Homes and
  scholarship alerts. Run their existing tests unchanged.
- **Locking:** `FOR UPDATE` on seller rows can delay that seller's other writes. Keep each transaction to one
  pair and record lock wait in tests.
- **Identity, consent, erasure:** classification entries and the cascade path.
- **Money, provider callbacks, public API, documentation claims:** none.

Stop if 197 is taken, if `lockCurrentPersonalItem` no longer raises on a held lock, or if any change would
let a chat-derived field reach a job, pair or intent.

## 6. Phases

### Phase A: stored matches

- **Read:** the design, both merged dependency modules, `durable-queue.ts`, `domain-queue.ts`.
- **Change:** migration, evaluator, candidate reads, jobs and hooks, decline, classification,
  `test/neo-item-matching.test.ts`, `docs/neo-core/PERSONAL-MATCHING.md`.
- **Done when:** design scenarios 1 to 6 (pairs only), 11, 12 and 16 pass with a stub approval, and the two
  checks below pass.
  - With the approval read unset or refusing, a published `web_facts` item with a link gives no pair, and
    revoking approval blocks the next read.
  - Through `runDurableWorkerOnce`, not by calling the handler: another connection holds the seller's row, the job
    becomes `retry` with one attempt and no pair, and after release the next run stores one pair. A lock held
    for six attempts dead-letters it, and replay completes the page.

### Phase B: alerts and the final check

- **Read:** `src/shared/notifications/`, the #515 design.
- **Change:** the table in 3.5, the alert decision, the runtime wiring and the same test and document.
- **Done when:** design scenarios 1 to 3 (intents), 7 to 10 and 13 to 15 pass with the mock adapter.

Added checks for Phase B, all through `runDurableWorkerOnce`:

- A lock held for four attempts ends `match_busy` with no attempt row; released earlier, it sends once.
- The same exhaustion changes nothing after a lost claim or an existing provider attempt.
- A digest whose first item is revoked sends the second item's link and a count one lower.
- A malformed or mismatched deduplication key is refused at publication and suppressed at dispatch.

Also: a real UUID reference survives the disclosure guard; `item_match` inside an open
window uses a template; every other event type still sends in session.

Each phase needs an independent review and green programme checks:

```sh
cd platform/neo-api
npm run env:check
npm run typecheck
NEO_TEST_POSTGRES_URL=<isolated-url> node --import tsx --test --test-concurrency=1 \
  test/neo-item-matching.test.ts test/neo-demand-requests.test.ts test/personal-items.test.ts \
  test/privacy-fulfilment.test.ts test/neo-notification*.test.ts test/notification-taps.test.ts \
  test/presentation-notifications.test.ts
npm run docs:check
npm run docs:updated -- origin/programme/neo-core
NEO_TEST_POSTGRES_URL=<isolated-url> npm test
```

## 7. Migration, compatibility and rollback

No backfill: existing requests and listings match at their next change. The previous release ignores the new
table. An older worker has no `neo-item-matching` runtime, so drain or stop those jobs before rolling back.

To roll back, remove the enqueue hooks and the queue registration, leave `stillRelevant` unset so queued
alerts are suppressed, and reconcile in-flight attempts. Keep migration 197, classification and erasure.
Never drop customer data.

## 8. Documentation

Add `docs/neo-core/PERSONAL-MATCHING.md`: what matches, why an alert is or is not sent, and how to replay a
job. Update the notification delivery documentation with the new purpose and the template rule.
