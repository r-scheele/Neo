# DESIGN-SPEC-0967: Arrange delivery of a personal item

**Tracking issue** [#967](https://github.com/r-scheele/Neo/issues/967), part of #953
**Workflow path** design-eng-implement
**Surface** platform/neo-api
**Public claims** None. Local simulation only.

## 1. Customer outcome

After two people agree to discuss an item, either can ask for delivery. The owner supplies the pickup,
the buyer supplies the destination, and both agree who pays. Each sees the exact fee and what they owe
before any commitment. Sharing a listing, expressing interest, agreeing on a price and agreeing to share
contact details are never instructions to dispatch.

## 2. Existing contracts

[Order-based quote storage and booking](../../platform/neo-api/src/shared/shipments.ts) read a real order.
[Orders](../../platform/neo-api/db/migrations/003_orders.sql) require a merchant and store.
[Stored quotes](../../platform/neo-api/db/migrations/022_identity_logistics_live.sql) reference an order.
The separate quotePendingOrderDelivery path can quote before order creation but uses a stored pickup,
merchant product variants and synthetic order identifiers. A personal introduction supplies none of those. Never create a placeholder shop, order or payment.
Leave existing merchant order, tracking, dispute and refund behaviour intact.

Use the shared logistics quote shape, validation, status transitions and operational effect safeguards.
Keep one provider integration per courier. Extend the shared quote boundary with an explicitly typed
personal delivery subject for local fixtures. It must not reach either real provider or a live booking
adapter. Keep personal quote references separate from order foreign keys. Follow #505 for delivery states,
#553 for comparison and #650 for manual handoff. They are open dependencies. Do not claim their behaviour
is deployed. Real booking remains unavailable pending an approved non-merchant contract.

## 3. Journey

1. From an authenticated [exchange](ENG-PLAN-0960-item-interest.md), choose **Arrange delivery**.
   Recheck both participants, tenant, blocks, current listing version, active approval, fulfilment and
   agreed item price and quantity. An Ask to connect exchange may have no price. Require both parties to
   explicitly accept the same amount and quantity for delivery or leave the action unavailable. Never
   assume the listing price. Refuse pickup-only items. Allow one current arrangement per exchange. An invitation
   appears in the other person's private inbox. No sharing of WhatsApp chat data or automated outreach.
2. Each participant enters and reviews their own address and contact on a private web form. Explain the
   proposed use, who would receive the information and how to withdraw it. Do not copy account or introduction
   contacts. Do not reveal the other party's address, exact position, directions or number. Each can
   correct their own details. Ask for actual package weight and dimensions where required.
3. Both choose the same fee payer, buyer or owner, and confirm the package, collection window, use of
   private details for quoting and permitted couriers. Disagreement remains pending. Missing details or
   unsupported coverage produce no price. A manual handoff means the people still need to arrange delivery.
   It is never a zero-fee quote, booking or proof of delivery.
4. Compare eligible mock quotes for the same revision. Show provider, fee, currency, included charges,
   expiry, pickup and delivery window, fee payer and totals. Distinguish estimates from guaranteed times.
   Show each party their own amount. A missing mandatory cost makes the total unknown. No silently selected
   courier, substitute or invented arrival promise. If only one quote is available say so.
5. The payer selects one quote. Both review the exact same terms. Selection creates no booking. For the
   simulation, after both agree the owner must separately confirm **Book test delivery**. Show clearly
   that no actual courier or payment is involved. Never require merchant onboarding for this local flow.
6. Show tracking from the simulated booking only. Retain proof references privately. Redact precise location,
   phone numbers and courier notes from shared status. Distinguish a cancellation request from accepted
   cancellation. A failed attempt can lead to a reviewed retry or return. A return needs fresh instructions,
   a quoted fee and approval. Neither a delivered event nor a return settles payment or automatically marks
   the item sold. Only the owner can use the separate [sale action](ENG-PLAN-0956-personal-items.md).

## 4. Eligibility, retries and stop controls

Bind each decision to the verified actor, tenant, exchange and proposal version, item version, address
revisions, package, fee payer, quote, provider, amount, currency and expiry. Keep opaque references in
receipts. Reject forged, stale, expired, foreign or repeated changes. A repeated committed booking returns
the same acknowledgement and tracking reference, including after restart or expiry of the original quote.
Never book twice or report a committed booking as failed on retry (#800).

Recheck under the participant and item locks from #960. A change of terms or party, withdrawal, suspension,
block, expiry, sale, new listing version or loss of approval before booking invalidates the pending decisions
and all affected quotes. Do not substitute new terms on retry. Pause new work on an unknown outcome.
Store the attempted operation before invoking the mock outside the transaction. Reconcile by the original
operation reference. A timeout does not establish failure. Never start another attempt while unresolved.

Before writing an attempt, serialize by listing across all exchanges, not just the selected conversation.
Under the listing lock account for every booked, delivered and unresolved quantity across revisions.
Reject a booking above the remaining quantity. A lost acknowledgement still counts. Release capacity
only for a proved non-booking or confirmed cancellation before collection. Do not restore capacity
automatically after a return. This is a dispatch limit only. It does not reserve inventory, hold funds
or block an independent sale. A quote or selection consumes no capacity.

After a booking, an ended introduction or sold listing cannot erase a shipment. Stop new disclosure and
retain narrowly authorised tracking, cancellation, proof, return and support for the original parties.
Never promise recall of information already handed to a courier. After a block, expose no counterparty
contact and provide separate support access for each party. Check the original booking and event source,
reject unsigned or mismatched events before writes, deduplicate provider events and ignore backward events.

### Saved requests

Expose a read-only quote check for [#976](ENG-PLAN-0976-saved-requests.md). Require the same buyer,
destination revision, listing and price, exact payer agreement and a current complete quote. Add the
buyer-paid charge exactly once using integer kobo. An owner-paid charge does not increase the buyer's
total. Without verified fees or arrival evidence, a delivered budget or deadline cannot pass.
The existing promisedDeliveryWindow string is display only. A deadline requires structured latest arrival
with a time zone and explicit guarantee evidence for this quote. Never parse a guarantee from a label. This means
that a new listing without an arrangement cannot trigger a delivered-price alert in this phase. Never
request private addresses, create introductions or start paid quote calls from the matcher.

## 5. Plan and evidence

The separate engineering plan must cover the personal subject type, address ownership, classified storage,
expiry, deletion and holds, mock-only wiring, final dispatch check, durable receipts and operator recovery.
Use isolated PostgreSQL, two parties, an unrelated buyer, fake couriers and a simulated clock.

- Test conflicting fee choices, one or two quotes, neither available, manual handoff, missing fees,
  unknown weight, stale address, unsupported destination and expired quote. Verify delivered totals at
  and below the exact ceiling for both payers. No fee or delivery window may be inferred.
- Test an unpriced exchange, two buyers confirming one unit concurrently and one uncertain booking
  followed by another buyer. Check that at most one test booking consumes that unit.
- Test concurrent acceptance, confirmation after sale, withdrawal during review, duplicate booking, restart
  after a lost acknowledgement and late events. Verify one booking at most and no provider or payment calls.
- Test cancellation before and after pickup, tracking after sale, delivery evidence, failure, return and
  a block during transit. Verify privacy in both web views, logs, URLs, receipts and notifications.
- Capture desktop and mobile screenshots of the quote comparison, both confirmations, manual handoff,
  unknown outcome and tracking. Run existing merchant and #800 regression tests unchanged where applicable.

Roll back by stopping new invitations, quote requests and bookings. Preserve history and authorised
reconciliation, tracking, cancellation, support and erasure. No real courier activation is part of this work.
