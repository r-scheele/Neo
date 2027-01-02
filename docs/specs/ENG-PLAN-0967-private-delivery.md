# ENG-PLAN-0967: Personal delivery simulation

**Tracking issue** [#967](https://github.com/r-scheele/Neo/issues/967)
**Implements** [DESIGN-SPEC-0967](DESIGN-SPEC-0967-private-delivery.md), merged in #986
**Surface** platform/neo-api
**Public claims** None

## 1. Scope and dependencies

Base 1bb57a83. Require merged #956, #975 and [#960](ENG-PLAN-0960-item-interest.md) ownership,
approval and exchange checks before connecting local forms. Verify their contracts again at implementation.
Use only an explicitly injected test courier and local private storage. Without either, leave quote and
booking actions unavailable. No environment provider lookup, new SDK, payment, retailer account or
production endpoint. Leave ordinary orders and their outbox commands untouched.

Paths are relative to platform/neo-api. Reserve 203 and 204 after checking all programme worktrees again.
Use one implementation PR per phase. All records use opaque IDs, tenant, revision and database timestamps.

## 2. Phase A. Agree and compare

Migration 203_personal_delivery_quotes.sql adds these private records.

- personal_delivery_arrangements references the exchange, proposal, buyer, owner, item and versions.
  One active arrangement per exchange. Store agreed item subtotal in NGN kobo, quantity, package dimensions,
  weight, collection window, payer, state and an incrementing terms revision.
- personal_delivery_points holds independently supplied pickup and destination by arrangement, side,
  actor and revision. Store private contact, address and directions separately from the public summary.
  Never reuse an introduction phone or an order address by default. Only its author can read or edit a point.
- personal_delivery_decisions records one actor's review per action and terms revision, with exact terms
  digest, purpose, deadline and receipt reference. Both authorisations are required for quotation.
- personal_delivery_quotes stores validated fee, included charges, currency, courier reference, address
  revisions, validity, display window and optional structured guaranteed latest arrival with source proof.
  Unique by arrangement revision, courier and quote reference. No raw provider payload.

Use src/commerce/personal-delivery.ts and src/entry/personal-delivery.ts under /interest. Extend the
existing #960 session and review flow. Bind each scoped form proof to session, actor, action and version.
Reject extra fields and foreign roles. Use no-store pages. Only display the viewer's point and the shared
price, package, fee and timing. Never place address data in URLs, receipts, logs or notification bodies.

Take the #960 participant and current item locks, then the exchange, arrangement and points in stable order.
Recheck active consent, approval, delivery eligibility, exact subtotal, quantity and fee payer. Do not infer
price from a connection without an amount. A changed term increments the revision and voids old decisions.
Use src/shared/platform/domain-confirmation.ts for both reviews. A repeated event cannot advance a revision.
After commit call mock quotes outside the transaction, then lock and revalidate before saving each result.

In src/shared/shipments.ts share validateLogisticsQuote and its LogisticsQuote type. Add a discriminated
personal simulation input for the mock only. quotePendingOrderDelivery still uses product variants and
requestShipmentQuote requires an order. Neither accepts personal IDs. Keep manual handoff separate.
Compare only complete quotes over the same package, points and revision. Refuse a missing mandatory charge,
invalid currency or integer overflow. Never derive a guarantee from promisedDeliveryWindow.

Provide #976 with a read-only check for the exact approved buyer, request destination revision, current
listing price, quantity, payer, selected quote and agreed terms. Run it in the caller's locked transaction.
Return eligibility and buyer total internally, never addresses. Without a complete quote fail closed.
Add the fee once if buyer-paid. Check an arrival deadline against verified latest arrival in UTC.
No new eligibility when a request exists but the buyer has no agreed arrangement.

## 3. Phase B. Confirm a simulated booking

Migration 204_personal_delivery_attempts.sql adds personal_delivery_attempts keyed by a unique operation
reference, unique by arrangement revision and leg, with quote, quantity, item reference, state, status version and
receipt. Index by item across all revisions. Add personal_delivery_events unique by mock source and
event ID, with tracking status and an optional private evidence reference.

The payer selects an exact quote. Both parties approve its digest. The owner separately confirms a
labelled simulation within 15 minutes or quote expiry, whichever comes first. Authenticate first and
check the exact previous receipt before treating a repeated action as stale (#800). Return only its
authorised status, never a second booking or new grant. A changed payload cannot reuse a receipt.

Serialize capacity using the locked listing owner row from lockCurrentPersonalItem, shared across buyers.
Then lock the listing, approval, exchange, arrangement and attempts. Count pending, started, unresolved,
booked, collected, delivered and returned units across every exchange and revision. Reject excess units.
Release only on proven non-booking or confirmed pre-collection cancellation. A quote consumes nothing.
Store the decision, capacity-consuming attempt and idempotent outbox command atomically. Queue only
opaque references under a dedicated local simulation domain. Never enqueue logistics_book.

The worker calls executeOperationalEffect with logistics_booking and exact arrangement and item scopes.
Only its callback can start the mock. A guard refusal before callback entry proves no invocation by this worker.
In a new transaction check the same lease and operation are still pending, record a terminal no-booking
decision, finish that command and release its capacity atomically. Never release a started or uncertain
attempt in this path. A crash before this write leaves a pending claim recoverable by the next worker.

Inside the callback repeat all checks under the same locks immediately before marking the attempt started.
Exclude its own attempt from the competing quantity. Stale work before start finishes without booking.
After commit, still inside the callback, call the mock outside database locks using the persisted operation key. This guard checks operational
holds only. The durable attempt and mock receipt provide replay protection. A crash after start, timeout
or ambiguous reply keeps capacity counted. Reconcile by the original reference before any further action.
Never retry a possibly accepted booking. A cancellation or sale after start requires reconciliation.

**Built as of this change:** the booking record, approvals, capacity, guard and reconciliation are in
`src/commerce/personal-delivery-booking.ts` with migration 210, not 204. `runDeliveryBooking` is the worker step, but
no outbox command calls it. The local and test pages (`src/entry/personal-delivery.ts`) run it after the owner
confirms, and the 30-second worker pass recovers unresolved attempts with the in-process test courier.

## 4. Phase C. Tracking, cancellation and return

Use the existing shipment transition rules in src/shared/shipments.ts for physical status. Authenticate
the mock event source and bind the provider reference before writing. Deduplicate in the same transaction
as applying a transition. Ignore backward events and quarantine conflicting evidence. Keep cancellation
requested distinct from cancelled. A failed collection is not proof of cancellation. A return is a separate
reviewed leg against the original booking, with new addresses, fee, approvals and one operation key.
Use a return leg key tied to the original booking and its own reviewed revision. Only outbound legs count
against available quantity. A return cannot create another outbound booking or replenish capacity.

After an introduction closes, authorise tracking, reporting, cancellation and return against the original
booking and each party's live identity. Never bypass an active block for contact disclosure. Limit proof
to the authorised viewer with private, expiring access. Preserve support during a dispute or unknown result.
No shipment status changes an order, releases funds or marks an item sold.

**Built as of this change:** signed, deduplicated, forward-only tracking and cancellation before pickup. Return legs,
private proof, quarantine of conflicting events and block-aware support access are not built.

## 5. Privacy, tests and rollback

Register all fields in src/neo-core/data-classification.ts and extend src/shared/privacy-fulfilment.ts
with cleanup and postconditions. Expired unbooked quotes cannot be selected. Remove abandoned point data
after 24 hours in the local pilot. Retain booking evidence only through the documented resolution window
or applicable hold. Refuse live rollout without approved retention. Pending deletion stops new dispatch.
Never delete the only record of a possibly booked operation. Restrict unresolved records to reconciliation,
erase private objects through the storage cleanup path and verify removal before completion.

Use isolated PostgreSQL 17 and real local HTTP forms. Save desktop and mobile screenshots for comparison,
consent, refusal, manual handoff, unknown status and tracking. Run test/shipments.test.ts unchanged.
Add test/personal-delivery.test.ts and test/personal-delivery-web.test.ts for these cases.

| Phase | Required evidence |
| --- | --- |
| A | Separate accounts, address isolation, missing price, one or two quotes, revised destination, no eligible quote, both payer totals, expired evidence, no free-text guarantee, manual fallback |
| B | Double confirm after success or expiry, two buyers for one unit, stale price, lost response and restart, sold before start, cancellation after start, separate item and arrangement holds with zero calls and no stranded capacity, no real effects |
| C | Duplicate, late and wrong-source events, proof isolation, cancellation on both sides of pickup, return, block after dispatch, erasure and failed cleanup retry |

Run npm run env:check, npm run typecheck, focused tests, npm run docs:check, npm run docs:updated
-- origin/programme/neo-core, npm run ai:benchmark:baseline and npm audit --omit=dev. Run the isolated
npm run test:postgres:sharded in the shared full-suite slot. Require independent seven-lens review at 9/10
or above and green CI. Update docs/handbook/05-commerce-workflows.md and docs/RUNBOOK.md with each PR.
Roll back by disabling new simulation commands first. Preserve reconciliation, cancellation, tracking,
return, support, erasure and forward-only records. Do not replay unresolved commands on restart.
