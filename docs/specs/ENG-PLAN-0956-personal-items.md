# ENG-PLAN-0956: Personal items without a shop

**Tracking issue** [#956](https://github.com/r-scheele/Neo/issues/956)

**Implements** [DESIGN-SPEC-0956](DESIGN-SPEC-0956-personal-items.md), merged in #966

**Surface** `platform/neo-api`. No new public claims.

## 1. Summary

One Commerce service owns the listing, its private revisions and its public projection. The main risks are acting on an old confirmation, exposing private facts, and sending an alert after the item or owner becomes unavailable.

## 2. Implementation boundaries

### Ownership and storage

Use `resolveCanonicalParticipant` from `src/shared/identity.ts` inside the caller's transaction. For Commerce, use the verified `userId` as `participant_id`. Never accept a supplied owner ID or require a Homes row, shop, seller role or payout account. Reject fabricated contexts, ambiguous identities and inactive owners. Scope private reads and writes by both owner and reference.

Migration `196_personal_items.sql` adds two PostgreSQL 17 tables. The programme migration head at `bd245726` was 193. Recheck the reservation before integration.

- `neo_personal_items` holds the random reference, owner linked to `users.id`, version, state, private facts, expiry and one expiring review. Index owner and published expiry. Require positive versions and consistent state, expiry and review fields.
- `neo_personal_item_versions` stores a snapshot per (reference, version) with database time. Append only on successful changes. Cascade deletion with the listing. Classify every column of both tables in `src/neo-core/data-classification.ts`.

### Drafts and decisions

In `src/commerce/personal-items.ts`, merge only supplied, validated fields into the expected draft version. Return missing essentials from the design. Distinguish false, zero battery health and an explicit empty faults list from missing values. Preserve unknown specifications as unknown.

Lock the owner first, then the listing with `FOR UPDATE`. Bind a random, single-use 15-minute review token to the authenticated owner, reference, version, action and reviewed terms, including any new price. A replacement review or draft edit invalidates the previous token. Recheck eligibility, token, version, database time and legal transition at confirmation. Atomically consume the token, advance the version, append the snapshot and call `insertAuditLogAsync` with identifiers, action, version and state only. Roll back all four on failure. Reject replay without another publication or sale.

Publish a complete draft once. Allow price changes, withdrawal and whole-listing sale from published or paused states. Pause only published items and resume only paused items. Derive expiry from the original publication deadline on every read and write. A resume never extends it. Terminal listings cannot reopen.

### Safe projection and matching

Keep product name, model, variant, size, storage in GB, battery health percentage, condition, known fault labels and coarse area distinct. Use positive integer kobo and quantity, bounded duration and storage, and integer battery health from 0 through 100. Reject unsupported keys, unsafe text, contacts, links, exact addresses and coordinates across every public field. Keep free-form description and private notes out of the projection. Validate image ownership, product purpose, supported type and publication approval at confirmation and again before exposing media references. Reject foreign, deleted, unapproved, receipt or dispute uploads. Return only version-bound media references, never upload IDs, file paths or storage keys.

For [#959](https://github.com/r-scheele/Neo/issues/959), expose `getPublicPersonalItem(db, reference, expectedVersion?, excludeParticipantId?)`. A public lookup may omit the last two arguments. Matching must supply both from trusted records. Return undefined for a missing or changed version, self-match, inactive or erasing owner, non-published state or elapsed deadline. Otherwise return reference, version, ISO expiry, safe structured product fields, priceKobo, quantity, acceptsOffers, fulfilment and mediaReferences. Do not return owner identity or buyer preferences.

#959 owns indexed candidate selection for both arrival orders, request checks against [#955](DESIGN-SPEC-0955-private-demand-requests.md), notification consent and delivery. Use current published rows only, never history. Match exact model, storage and size where required. Unknown distance or variant cannot satisfy a hard constraint. Queue references and versions, never a frozen card. At each attempt, including retries after restart, recheck both versions, recipient eligibility and consent against current records immediately before dispatch. Serialize the final eligibility decision with listing changes. Suppress stale work and evaluate a changed price as a new version. Do not retry an ambiguous provider outcome as a fresh send. This phase sends nothing.

### Erasure and inactivity

In `src/shared/privacy-fulfilment.ts`, execution-enabled `runPrivacyFulfilment` calls `stopPersonalNeoTasks` under the canonical participant lock before category processing. That writes `neo_task_erased_participants` in `src/neo-core/task-privacy.ts`. Check that marker as well as active `users.identity_state` on owner operations and public eligibility. Block new reviews, confirmations, matches and retries even while final erasure is held. A preview must leave listings unchanged.

The identity_profile handler anonymises the user by setting `identity_state='erased'`. Use an owner-scoped trigger on that update to remove current items, including pending reviews, and cascade through revisions. Physical user deletion also cascades. Respect existing holds and upload cleanup. Test the actual fulfilment path, including retry and another owner's surviving records. Suspension hides listings without deleting history. Invalidate outstanding reviews and alert versions on suspension so reactivation cannot revive old work.

## 3. Environments and gates

Use Node 24, a private local PostgreSQL 17 database, `APP_ENV=test` and mock WhatsApp, AI and payment providers. No new flags, credentials, live routes, dispatch, provider certification or deployment. Stop if migration numbering conflicts, privacy holds are bypassed, or the matching contract needs private data. Require independent review and passing programme checks before integration.

## 4. High-risk changes

Only migration 196, its classification entries, the Commerce service and PostgreSQL tests change runtime behaviour. Reuse identity, audit and privacy boundaries. No changes to authentication, merchant orders, money, provider callbacks, queues, WhatsApp, OpenAPI or dependencies.

## 5. Phase A, listing lifecycle and safe reads

One implementation PR after plan approval. Read the merged design, identity resolver, privacy handlers and notification eligibility checks first. Keep storage and erasure enforcement together. Add the service, tests and living documentation in the same PR.

| Design scenario | PostgreSQL evidence required |
| --- | --- |
| 1 | Save partial facts, close and reopen the connection, complete the same draft without a shop. Verify private visibility and missing facts. |
| 2 | Confirm an iPhone 13 with 128 GB and 86% battery health twice. Assert one publication, stable reference, exact structured fields and no private data. Reject unsafe labels and invalid media. |
| 3 | Reject forged and foreign reads, edits and confirmations, self-matches, replaced tokens and expired reviews. Suspend and reactivate the owner. Verify old alerts stay invalid. |
| 4 | Race two connections on sale and on publication. Verify one winner, consistent audit and history, rollback on failure, stale price rejection, pause, resume, withdrawal and expiry. |
| 5 | Exercise preview, blocked erasure, execution and retry through privacy fulfilment. Verify revisions disappear, unrelated owners survive and an existing merchant order remains unchanged. |

From `platform/neo-api`, set `NEO_TEST_POSTGRES_URL` to the isolated database and run:

```sh
npm run env:check
npm run typecheck
node --import tsx --test --test-concurrency=1 test/personal-items.test.ts test/privacy-fulfilment.test.ts test/neo-core-workspace-audit.test.ts test/orders.test.ts
npm run docs:check
npm run docs:updated -- origin/programme/neo-core
npm test
```

## 6. Compatibility, documentation and rollback

No backfill or existing record conversion. Older callers ignore the new tables. Update [Commerce workflows](../handbook/05-commerce-workflows.md) with supported transitions, private fields and eligibility checks. Keep downstream consumers disconnected until their own review. To roll back, stop new listing calls and pending matching work, reconcile any in-flight deliveries, and revert service changes. Retain the additive schema, classification and erasure protections. Never drop listing history during rollback.
