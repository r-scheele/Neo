# 5. Commerce workflows

Conversation helps a person move through a workflow. Domain services decide whether the workflow may change state.

This chapter explains the main commerce lifecycles and why their boundaries exist.

## Catalogue and inventory

### Problem

A product page is useful only when its seller, publication state, variant, price, and stock are current.

### Neo’s solution

`src/catalog.ts` owns products, variants, public search, seller catalogue reads, publication, and inventory changes.

Discovery returns only published, active, currently available variants. Search facts are backend results, not model knowledge.

Inventory uses an append-only ledger. Reservations, releases, dispatches, returns, and manual adjustments record deltas rather than rewriting history.

### Why append-only inventory

If a quantity is simply overwritten, Neo cannot explain why stock changed or compensate safely after cancellation. A ledger preserves cause and actor.

### Changes that arrive together

A seller edit, a checkout, a cancellation and a payment can reach the same stock or order at the same moment. Each one locks the row before it reads the value it will change, and always in this order: payment, order, product, then its variants. Orders with several items lock their stock in one fixed order. A writer that skips the lock can undo another writer's change; one that locks in another order makes deadlocks likely. The fixed order makes them rare, not impossible: Postgres then rolls one writer back completely and nothing is half saved.

### Publication boundary

A seller draft is private work. Publication is a separate action.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Review: Required fields and image ready
    Review --> Draft: Edit or keep
    Review --> PublishConfirmation: Publish
    PublishConfirmation --> Published: Confirm current product, price, and stock
    PublishConfirmation --> Draft: Cancel or stale checkpoint
    Published --> Hidden: Hide
    Hidden --> Published: Re-publish after review
```

Adding an image, saving a form, or typing “publish” outside the current confirmation cannot publish.

### Existing-shop import

Seller entry can offer `Connect shop` or `Start fresh`. The connection path deliberately crosses from WhatsApp into the protected seller workspace because authorization, catalog selection, conflict review, and hundreds of product rows are persistent multi-record work.

```mermaid
flowchart LR
    Entry["Connect shop"] --> OwnerLink["Owner-bound seller link"]
    OwnerLink --> Meta["Meta Embedded Signup"]
    Meta --> Select["Select authorized catalog"]
    Select --> Preview["Zero-write item preview"]
    Preview --> Confirm["Confirm exact preview"]
    Confirm --> Drafts["Create unpublished Neo drafts"]
    Drafts --> Publish["Separate per-product publication review"]
    Meta --> DisconnectReview["Review disconnect"]
    DisconnectReview --> Revoke["Revoke Meta access and purge token"]
```

The server exchanges the Meta authorization code and stores the resulting token encrypted. The browser and WhatsApp transcript never receive that token. Preview classifies ready items, missing-detail reviews, conflicts, and unsupported items without creating products or changing stock. A digest-bound confirmation creates drafts and initial inventory evidence once; it does not publish, enable two-way synchronization, or treat Meta as the post-import authority. Disconnect is independently session-, owner-, merchant-, connection-, state-, and version-bound. Its confirmation revokes the remote authorization before purging the local token and cancelling open previews; if Meta does not confirm revocation, the current connection remains intact for a safe retry.

A forwarded seller text/photo is only draft input. A structured referred product identifies a catalog and retailer item but is not a complete listing; it enters the protected connection path unless Neo already has authorized source data.

### Continuous merchant-system connections

A continuous merchant-system connection is different from the one-time Meta import above. Fisco, and a future Bumpa adapter, keep authority over their products, variants, inventory, orders, customers, and payment state. Neo stores only bounded projections, external-ID mappings, cursors, freshness, pending confirmations, idempotency mappings, and redacted evidence.

The existing registered seller catalogue, attention, and order reads can receive provider-grounded facts without adding provider-specific conversation tools. Discovery reads synchronized current projections through the normal catalogue search. A projected provider variant is rejected by Neo's native order authority; provider price, stock, customer, connection, and variant must instead be re-read through the exact provider action before confirmation. See [Merchant-system connectors](../MERCHANT_SYSTEM_CONNECTORS.md).

## Discovery and offer selection

A normal successful search sends one current Meta product list with the best three to five matches. An explicit request for more options, comparison, or filters may open the signed buyer checkout Flow.

Before checkout, offers may span sellers. Selecting one offer locks the later cart to one store. This avoids pretending that unrelated sellers share one fulfilment and payment contract.

Unsafe or unavailable product images fall back to the Neo placeholder. Image availability never changes price, stock, or selection authority.

### Hybrid supply fallback

Native sellers remain the default. When the current native catalogue has no result, an explicitly enabled and reviewed external adapter may return a high-confidence, time-bounded listing. The buyer sees the provider name, price, freshness, and any available delivery estimate as provider information—not Neo inventory.

```mermaid
flowchart LR
    Query["Buyer request"] --> Native["Current Neo catalogue"]
    Native -->|"In stock"| NeoCheckout["Normal Neo checkout"]
    Native -->|"No current match"| External["Reviewed external adapter"]
    External --> Ledger["Demand and provider-search ledger"]
    Ledger --> Handoff["Transparent provider checkout link"]
```

An external selection never creates a Neo cart, order, payment, reservation, shipment, or delivery promise. The handoff URL is generated from a fresh persisted offer, accepts only its approved HTTPS provider host, records the click, and expires with the offer. The default configuration has no live external adapter. The current external-supplier adapter is a non-networked fixture only; see [Hybrid supply routing](../NEO_HYBRID_SUPPLY_ROUTING.md) for the controls and approval gate.

## Cart and checkout

### Problem

Cart review, address entry, delivery quote, order creation, and payment are distinct steps. Combining them makes a data-entry response accidentally authorize an order.

### Neo’s solution

Neo maintains a buyer-owned, versioned, one-store cart. One `Checkout` CTA opens a single native Flow for address, a fresh delivery quote, payment method, and review. Known delivery details and preferences are prefilled from the buyer's latest confirmed checkout. Returning to WhatsApp renders the full summary with `Pay Now`, `Edit Checkout`, and `Cancel`.

```mermaid
flowchart LR
    Search --> Offer["Select offer"]
    Offer --> Cart["One-store cart"]
    Cart --> Checkout["One Checkout Flow"]
    Checkout --> Address["Address"]
    Address --> Quote["Fresh delivery quote"]
    Quote --> Method["Payment method"]
    Method --> Review["Review in WhatsApp"]
    Review --> Confirm["Pay Now"]
    Confirm --> Pending["Payment-pending order"]
```

Completing a Flow stages reviewed data. It does not confirm payment or the order.

### Final revalidation

Before creating the pending checkout, Neo re-reads:

- buyer and cart ownership;
- store and merchant status;
- product publication;
- variant price and stock;
- cart version and quantities;
- address integrity;
- delivery provider, fee, service, expiry, and quote binding;
- payment method support.

A changed fact invalidates the old review and produces a fresh one.

## Order state

The order lifecycle is explicit because payment, seller fulfilment, delivery, cancellation, and refunds have different legal transitions.

```mermaid
stateDiagram-v2
    [*] --> PaymentPending
    PaymentPending --> Paid: Verified provider payment
    PaymentPending --> Cancelled: Eligible buyer cancellation or expiry
    Paid --> Accepted: Seller confirmation
    Accepted --> Preparing
    Preparing --> ReadyForDispatch
    ReadyForDispatch --> Dispatched: Confirmed handoff
    Dispatched --> InTransit: Courier evidence
    InTransit --> Delivered: Courier evidence
    Delivered --> Completed: Completion policy
    Paid --> RefundRequested: Eligible request
    Delivered --> Disputed: Return or dispute
    RefundRequested --> Refunded: Verified provider and ledger evidence
```

Exact statuses in code remain the authority. The diagram emphasizes the main safe path rather than every recovery edge.

## Payment

### Problem

A screenshot, user statement, or provider “success” string is not enough to prove payment.

### Neo’s solution

`src/payments.ts` owns payment initiation, receipt evidence, signed callback processing, manual reconciliation, and refund provider contracts.

Provider confirmation must match:

- provider reference;
- allowed status;
- integer minor-unit amount;
- currency;
- order ID;
- order reference.

Uploaded payment evidence is private review material. It never confirms payment by itself.

The buyer receives `Payment confirmed` only after the provider evidence passes. The order is then confirmed and an order-bound tracking action is shown.

### Idempotency

Payment initialization uses a stable key tied to the order and attempt. Duplicate callbacks converge on one event and one legal state.

An order has one open checkout. Two requests at the same moment get the same one, and only a failed or expired one can be replaced.

A buyer can still pay an old link at the provider. If the order is unpaid, that money pays it. If another payment already paid the order, the new one is an extra payment: it is recorded as confirmed and booked as owed to the buyer, never to the seller, and the order does not change. Operations sees a critical alert under Refunds and chargebacks and decides on the refund, and the buyer is told once that the extra money is held and being checked. Nothing is refunded automatically. A refund or chargeback of an extra payment does not touch the order or the seller's payout.

Four cases need a person or have to wait:

- **The order was marked paid by hand.** If the provider then confirms another payment, that one may be the buyer's only real payment. Operations is asked to check the first payment before any refund, and the buyer is not told. If the provider confirms the first payment later, the check closes, the other payment becomes an ordinary extra payment, and the buyer is told.
- **One link was charged twice.** The provider usually names only the link in a refund or chargeback, not the charge. So one that Neo did not send, and that does not name the order's own transaction, is recorded and given to operations under Refunds and chargebacks. It does not change the order, but no payout of this payment can be asked for or sent until they choose:
  - *Count it against the order*: it was about the order's own charge. It then takes effect in the normal way.
  - *The bank took it: count what is left*, or *The buyer got it: count what is left*: the same button, when a chargeback loss or a refund is more than what is left. Neo counts exactly what is left. When nothing is left any more, nothing is counted and the event gets the alert `payment_adjustment_conflict`, which can only be closed.
  - *The provider took nothing more*: the chargeback was won or never existed, the refund never reached the buyer, or Neo already counted it. Neo counts nothing and ends that chargeback, once no alert about an amount of it is open. This says nothing about the charge, so Neo asks again when the provider reports more about the same case.
  - *Leave the order as it is*: it was about the second charge. There is no other reason to choose this: Neo then counts nothing against the order for that case, and can pay out money that is gone. If the chargeback had opened before Neo knew of the second charge, the order and the payout return to what they were.

  The page shows the amounts next to each button. If the amount left changed after the page was opened, Neo refuses the answer and names the new amount. One chargeback or refund can come under two case numbers, and Neo cannot know that. When it already counted the same amount on the payment, the alert or the page names that case and its date, so that staff can check it.

  Each refund or chargeback has one open question. If its result arrives before the answer, a new question replaces it, and an answer from a page that still shows the old one is refused. Later news follows the last answer, but operations is asked again when the provider then names the other charge. A chargeback that is won needs no choice, unless operations have not answered yet about an earlier loss in the same case. When a chargeback ended and opened again before the answer, *Count it against the order* counts everything from its first loss. If the first loss fits and a later one is more than what is left, the later one gets its own alert with the choice below. *Close this alert* only ends the notice about the second charge itself; later refunds and chargebacks are still asked about.
- **A refund or chargeback arrives before its payment.** It is recorded and changes nothing. When the payment is confirmed, it is applied. The buyer is told only about the part that Neo still holds, and hears nothing extra when all of it already went back.
- **The payment was refunded by an earlier version before it was confirmed.** Nothing is held, and operations is asked to have the records checked.

A refund that Neo sent is counted once, whether Neo learns the result from the provider's answer, from a poll or from the provider's event. The provider sends one event for each refund, so an event without a reference that Neo knows belongs to a refund that still waits for its event. Another refund of the same payment counts with its own event. A refund that fails first and then succeeds keeps the split that operations chose, if that still fits.

Just before Neo sends a refund, it checks again what is left of the payment:

- **A chargeback on the payment is open, or a question about it, or an amount that Neo could not count.** The refund waits, and Refunds and chargebacks shows why. Neo looks again every 15 minutes. The same alerts hold the seller's payout, also when nothing of the payment was lost yet.
- **Neo cannot send it at this moment,** for example because the provider does not show its balance or answers that there are too many requests. Nothing reached the buyer, so Neo tries again every 15 minutes for two hours.
- **It repeats a refund that failed, and that one succeeded after all.** Neo does not send the repeat, and operations get a critical alert.
- **Less is left than the refund.** Neo does not send it. The same goes for too little balance, refunds that are switched off, a request that the provider refuses, and two hours without a chance to send it. The refund ends as failed, what it held is given back, and operations get a critical alert. Operations can then ask for the same or another amount again.

Neo asks the provider for one refund only once. When the answer is a clear refusal (a 4xx status other than 408, 409 and 429), no refund was made. After every other failure, such as a 5xx status, a time-out, a lost connection or a worker that stopped during the call, the provider may have made the refund. Neo then never sends it again. The refund stays open, keeps its hold, and operations get the critical alert `refund_outcome_unknown`, which closes when the result is known or when operations answer it.

Paystack can be searched: for one day Neo looks every 15 minutes for a refund with its own note, the same amount and the same currency, and takes over the result. A refund that is not in the list may still exist, so Neo does not conclude anything from that. Flutterwave's version 3 documentation promises neither a search by our note nor protection against a second refund, so there Neo waits for the provider's event.

If no result comes, operations look for the refund at the provider and answer under Refunds and chargebacks, with a note:

- **The refund is at the provider.** They enter the provider's reference. Neo asks the provider about it, and takes it only if the amount, the currency and the payment fit, the refund there has the note that Neo sent with this one, and Neo does not have the reference for another one. Neo sends a note with every refund, so a refund without one was made by somebody else. From then on Neo treats the refund like any other whose reference it knows. When the provider does not answer, nothing changes. This answer is not there for Flutterwave yet: Flutterwave says to match a refund to its payment by the payment's `flw_ref`, which Neo does not compare yet, so Neo could count the refund of another payment. The page says so. If the refund is at Flutterwave, it stays open and on hold until Neo gets its result.
- **The provider has no such refund.** The refund ends as failed, its hold is given back, the order and the payout go through the normal checks, and operations can queue a new refund. If the answer is wrong, the buyer can get the money twice. So Neo accepts it only one day after the last sign of the refund: the call, the moment it was opened again, or the last time the provider reported it as pending. It also searches Paystack once more, and refuses when it finds the refund or when the search fails. If Neo already has a reference for the refund, this answer is there only when the refund was opened again or when a poll said that the provider does not know the reference. Neo then asks the provider about that reference once more, and refuses if the provider knows it, unless the note there is that of another refund. If the money of this refund was already counted for another refund of the payment, Neo accepts the answer although the refund is at Paystack. One search takes at most ten seconds and reads at most 2000 refunds from around the day of the call. If it keeps failing, operations look for the refund's note at Paystack themselves: if the refund is there, they give its reference. If it is not there, the money stays on hold and a developer must look at it. Neo cannot search Flutterwave, so there only the person's check counts.

Both answers also work when the worker stopped during the call and its command is dead, and at the alert `refund_stuck`. While the worker may still be asking the provider, for about a minute, the page does not show them. While Neo asks the provider, it holds no lock on the payment, so events and the worker go on. After that it takes the locks of the payment and the payout and reads everything again. If the refund changed meanwhile, Neo refuses the answer and changes nothing.

If the provider then reports such a refund after all, Neo counts it once and operations get the critical alert `refund_made_after_all`. If Neo cannot count it by itself, because the payment was charged twice or the amount is another one, operations choose as for any other refund, and what they count is then counted for this refund. A repeat that still waits is not sent. If the repeat was already sent, the alert says that the buyer can get the money twice.

Once a repeat may have been sent, an event tells which refund it is about only with a reference that Neo already has. Any other event never moves the refund that operations ended:

- While a repeat of the same amount waits for its result, a pending event or a failure changes nothing, and the repeat keeps its hold. If Neo has no reference for that repeat, a success is counted for it, and an alert asks operations to check both.
- Otherwise a pending event or a success is a question to operations, in the alert `payment_adjustment_conflict`, and the payout waits for the answer. For a success, operations add up all refunds of the payment that the provider shows as paid, and compare that with what Neo has counted, which the page shows. "The buyer got more: count this refund" counts the refund that operations had ended. "The buyer got no more, close this alert" counts nothing. For a pending event the buttons are "Staff were wrong: the refund is there", which opens that refund again, and "It is the other refund, close this alert". Neo asks once about pending events, however many come. A failure changes nothing. If the repeat is still open, the page says to poll it first, because its result shows which of the two succeeded.

Paystack can have two references for one refund. Neo keeps both when a poll or a search shows them, so that this question is rare. When operations type one of them, Neo checks both, and refuses if the money was already counted for another refund under either. If a poll shows that a reference belongs to another refund of Neo, because the note there is that of the other one, Neo counts nothing and drops the reference. The refund then has its own form again.

If the provider first reports such a refund as pending, it is open again until its result arrives. The seller's payout waits, no new refund is queued or sent, a repeat that still waits ends, and what is left of the refund's money is held. If the repeat was already sent, operations are asked first, as described above. If they then say that the first one is there while the repeat is still open, the first one opens again when the repeat has ended. A refund that was opened again by mistake can be ended again with "The provider has no such refund", one day after the last sign of it. When the first one then fails, everything is free again. When it succeeds, it is counted once. If the payment was charged twice and the event does not say that it is this refund, operations choose first, and "Count it against the order" opens the refund again.

Just before a repeat is sent, Neo searches Paystack once more for the refund that operations ended. If it is there and did not fail, Neo takes over its result and does not send the repeat. If Paystack has more than one refund with that note, or one with another amount or currency, Neo does not send the repeat and operations get the alert `refund_not_sent`: a person must look first. The buyer may already have that money, so the alert `payment_adjustment_conflict` also keeps the seller's payout and new refunds of this payment waiting until operations close it. They close it only if no refund of the payment is pending at the provider and Neo has counted every paid one. The alert stays, whatever becomes of the repeat, and there is one for each earlier refund that is unclear. While Neo searches, another alert of this type keeps the payout waiting. It is saved before the search and closes by itself when Neo knows the answer. Each search has its own alert, so an answer to an old page does not close a newer one. After two minutes without a response from the first worker, another worker can take over and search again. The first worker can no longer send the repeat, but its answer can still arrive late. A repeat refund or seller payout may already have gone through by the time that answer reveals a mismatch. Neo opens an alert and blocks any payout still waiting to be sent. It cannot reverse a completed transfer. Operations cannot close the search alert during the initial two minutes. If the repeat ends without an answer, that alert stays open until operations close it. If the search itself fails, Neo tries again every 15 minutes. One hour after the first failed search it sends the repeat without the search, because operations looked before. Other errors, such as a balance that cannot be read, do not count for that hour.

If a chargeback takes money while a refund is already at the provider, Neo records all that the buyer got. The part that was too much is not taken from the seller. It is shown as owed by the buyer, and operations get the critical alert `refund_exceeded_payment`.

An error of Neo's own database does not end a refund. Before the call, Neo sends the refund later. From the call on, it only looks for the refund. If the error cannot be saved, the next run of the worker decides from what is stored. When that goes on for two hours, operations get the critical alert `refund_stuck`. It says if the refund may have been sent. If it was not sent, Neo goes on trying by itself. If it may have been sent, a developer must look at it. If that refund may have been sent and has no reference, operations can also settle it with the two answers above.

Once an hour, and when the worker starts, Neo takes up at most five old refunds that an earlier version left without a result and without an alert. One that was certainly never sent ends as failed, with an alert, and operations can repeat it. Any other may have been sent, so Neo looks for it like for a new one and never sends it. If a database error stops this, operations get the alert `refund_stuck`, and Neo tries again the next hour, after the other old refunds. A refund that ended, also as failed, is no finding for the scan of operations, so the scan does not hold back a repeat. The scan only reports by default (`shadow`). Its schedule runs only when `OPERATIONS_SCAN_MODE` is set to `shadow` or `blocking`.

A refund command has its own version. During a release, a worker from before these checks refuses it and sends nothing. The refund then ends as failed with an alert, and operations repeat it once the old worker has stopped. This worker also runs refunds that the old version queued. Refund and chargeback events have no such version, so stop the old workers before the new ones start.

A search holds no lock on the payment and takes at most ten seconds, so events and operations go on meanwhile. If the refund changed during the search, that change stays.

A chargeback that is lost for a part of the amount takes only that part. When nothing else is open on the payment, the order goes back to the status it had before the chargeback, and the seller's payout becomes the recorded share that is left. If a refund by Neo was still running then, this happens when that refund fails. A chargeback that ends after all of the payment already went back gives back its reserve and changes nothing else. If it was lost, operations also get the alert `payment_adjustment_conflict`. The reserve of a loss that Neo could not count ends when the rest of the payment goes back another way. The usual checks before a payout still apply. The order stays disputed while another chargeback, a refund, a return case or a question to operations is open, or when the order was changed after the chargeback opened. When all of the payment is lost, the order becomes refunded and nothing is paid out. A payment that Neo refunded in part is different: its payout stays held.

After such a partial loss the buyer can still ask for a refund of the rest, and operations can refund it in any order status, but never more than what is left. The payout is held from the moment the refund is queued, and it stays held after the refund.

When the rest of a payment goes back while the seller prepares the order, the order becomes refunded. When a courier is already booked, the order keeps its status so that tracking goes on, but the seller cannot complete it. In both cases operations get the alert `order_lost_its_payment`. When a chargeback opens while the seller prepares the order or the courier has it, the order keeps its status, and the payout waits until the chargeback ends. While any chargeback on the payment is open, or a refund or chargeback message about it is not processed, the seller cannot go on with the order, on the web or in WhatsApp. Neo looks again in the same transaction that changes the status of the order, so a chargeback that opens at that moment comes either before the step and stops it, or after it. The seller can take the same step again when the hold is over. A message that failed for good counts too, until staff replay it.

If an order stayed disputed after such a loss, operations can release its payout under Payout execution, Stopped payouts, with a note.

When the first "opened" event of a chargeback arrives after its result, Neo records it, tells operations and holds nothing. When a chargeback that opened and ended opens again, Neo holds the seller's payout until the provider reports the new result, and tells operations. A loss after that counts as a second loss. The same loss reported again without a new opening counts once, and operations are told.

A result that Neo cannot count, such as a loss of more than is left or a win after a counted loss, raises the alert `payment_adjustment_conflict`, which names the order, the payment and the amount. The seller's payout and the refunds of that payment wait while it is open. Each such result has its own alert.

When the provider reports that a refund failed or needs attention after Neo counted it, Neo still counts it, and operations get the critical alert `refund_failed_after_count`, because the buyer may not get the money. Neo does not tell the two reports apart. There is one open alert for each counted refund, and it names the amount that Neo counted, which is less than the refund when operations counted only what was left. The alert holds no money. Operations cannot close it on the page, so a developer closes it after the records are right. Neo raises it only when the report has the reference under which Neo counted the refund, or the one from the provider's answer to Neo's own refund. A refund can have both a reference and a number, and Neo also knows the other one after a success, or an answer to Neo's own request, search or poll, in which the provider gave both. A report without a reference can be about any refund of the payment, so it raises no such alert.

Operations answer the alert under Refunds and chargebacks, with a note, after they checked the amount with the provider. When a chargeback loss, or a refund that Neo did not send or that operations ended as not made, is more than what is left, they choose. "The bank took it" or "The buyer got it" counts exactly what is left at that moment, and the seller gets nothing of it. "The provider took nothing more" counts nothing and ends that chargeback, once no other alert about it is open. While a refund by Neo is at the provider without a result, nobody can say if a reported refund is that one or another. So the page has no button for an alert about a refund, and Neo refuses each answer to it, until operations poll Neo's own refund, or settle it if it has no reference. After that they can count or close the alert. A refund with a reference has no form to settle it. So when it still has no result one day after Neo asked for it, operations can answer the alert all the same. The page then says that Neo's own refund is still open, and that Neo counts both if operations count this amount and that refund succeeds later. If the provider names Neo's own refund by its reference, but with another amount, in an event or in a poll, that is its result: operations can only count it, and that settles the refund. A refund that came in while Neo's own one was still queued, or that has another amount than the ended refund it names, can be counted in the same way, also when it fits. Every other result that Neo could not count, such as a loss in another currency, a win after a counted loss, another amount for a refund by Neo that is already counted under the same reference, or a loss when nothing is left, can only be closed, which counts no money.

No answer sends a payout. The normal checks then decide again: another open alert, an open chargeback, a running refund or a balance below zero still holds the payout. If the loss had left the order disputed only because of this alert, the order goes back to its earlier status. If a transfer had already failed because of the alert, operations must also allow a new attempt under Payout execution, Stopped payouts. An opened chargeback whose loss came in another currency stays open in Neo, so its payout stays held after the alert is closed. A later result that Neo cannot count raises a new alert and holds the payout again.

The payment that paid an order is always stored as its newest one: its creation time is moved after the others when it is confirmed, and the audit log keeps the real time. Payouts, refunds and order lists rely on this.

A buyer whose data was erased gets no payment or refund message, and a late provider event does not store the payer's name or the provider's payload again. Operations still sees the alert.

## Delivery

`src/shipments.ts` owns current quotes, booking commands, shipment state, and tracking events.

Neo never derives delivery speed from catalogue copy or stock. A delivery claim requires a current provider quote with service, fee, window, and expiry.

Courier booking happens after the relevant confirmation and through the provider command boundary. Unknown outcomes reconcile rather than blindly booking again.

Right before Neo asks the courier, it looks at the payment again, under the lock that a chargeback opens under. While the payment is on hold, or while a refund or chargeback message about it is not processed, a booking in the queue waits and looks again after 10 minutes. A message that failed for good counts too, until staff replay it. This costs it no attempt. When the chargeback has ended and the order goes on, the courier is booked once, for the price that the seller confirmed, also when that price is no longer valid by then. Neo does not ask for a new price or tell the seller. When the order lost all of its money, the booking ends without a courier. A booking waits in the same way while an open operations case blocks it.

Neo stores that it asks the courier before it does so, and it stores when an attempt certainly did not ask. Without such a note, which older releases do not leave, the courier may have the booking. Only a clear refusal (a 4xx status other than 408, 409 and 429) proves that there is no booking, and after a 429 Neo tries again. After every other failure, such as a 5xx status, a time-out or a worker that stopped during the call, the courier may have the booking. It then waits for reconciliation, and Neo does not ask again by itself, also not when the seller takes a new price for the same order. When another booking of the order has saved its shipment by then, a booking ends with that shipment and Neo does not ask the courier. A booking that an older release ended blocks a new price in the same way, unless its error proves that the courier has nothing. Staff look at the courier, and then end that booking or send it again. A chargeback that opens after the courier was asked does not cancel the booking.

A queued payout transfer and a queued refund also wait while such a message is not processed. A chargeback then cancels the transfer, and the refund waits for the end of the chargeback.

Tracking does not depend on the payment. It goes on during a hold, and after the money went back the order keeps its status while the shipment moves on.

Address-change and rescheduling requests in post-purchase support are human-reviewed support subjects. They do not directly mutate a live courier booking.

## Seller fulfilment

Seller order work is intentionally two-stage for consequential transitions.

1. The list is read-only.
2. Order detail shows the current valid action.
3. Neo displays the exact order and effect.
4. The seller confirms the current action.
5. The service rechecks merchant ownership and order state.
6. The transition and audit evidence are written once.

Examples include accepting a paid order, dispatching, and completing fulfilment.

## Reviews, returns, and disputes

A review requires a verified buyer, an owned delivered or completed order, and the one-review rule.

A return or dispute binds one owned order, current eligibility, issue, claim, and private evidence. WhatsApp can collect a bounded issue, description, and file. The protected web surface remains the authorized viewer and operations workspace.

Sensitive media is never echoed into chat. The database stores protected metadata and ownership; the bytes remain in private storage.

## Human support

`src/support.ts` owns support cases, events, assignment, SLA metadata, transcript checkpoint, and resume state.

When a case opens:

- the case records an explicit `none`, `subject`, or `conversation` automation scope;
- an ordinary user-requested case is reviewed in parallel and does not pause commerce;
- an order-bound address, rescheduling, delay, or return request pauses only that typed subject;
- only a mandatory risk, security, legal, system, or equivalent hold pauses the whole conversation;
- explicit support updates append to the case while unrelated messages continue through their normal workflow;
- an operator owns assignment and resolution;
- only an authorized operator can release a whole-conversation hold;
- mandatory-hold acknowledgements are plain text and expose no commerce controls;
- parallel and subject-scoped acknowledgements expose only controls that remain usable;
- the relevant workflow checkpoint is preserved.

Support is a workflow boundary, not a message tag.

## Privacy

Privacy intake is confirmation-bound and idempotent. `src/privacy.ts` records requests and append-only category assessments.

The default-on fulfilment guard prevents an incomplete request from becoming `completed`. It can remain `fulfilment_blocked` with safe category reasons.

This containment is not full deletion. Cross-domain anonymisation, legal holds, provider fulfilment, and executable postconditions remain open work.

## Settlement and financial ledger

### Problem

The buyer’s total is not automatically the seller’s payout. Money may belong to the merchant, creator, courier, Neo, or provider, and later refunds can reverse the original allocation.

### Neo’s solution

`src/finance/settlement-policy.ts` owns immutable policy `platform-collected-ngn-v1`. `src/finance/ledger.ts` records balanced journal transactions.

```mermaid
flowchart LR
    Capture["Provider-confirmed capture"] --> Allocation["Versioned allocation"]
    Allocation --> Merchant["Merchant payable"]
    Allocation --> Creator["Creator payable"]
    Allocation --> Courier["Courier payable"]
    Allocation --> Neo["Neo revenue and PSP cost"]
    Merchant --> Hold["Held until completion and risk checks"]
    Creator --> Hold
    Hold --> Available["Released balance"]
    Available --> Transfer["Certified payout attempt"]
```

Every journal balances. Corrections use reversals or compensating entries rather than mutation.

### Refunds and chargebacks

Refunds, reversals, and chargebacks trace back to the original allocation. Neo can place holds, create reserves, freeze payouts, record negative balances, and offset future settlements without rewriting old journals.

Opening a refund or chargeback, or a question about one, holds the payout and cancels a transfer that has not started, in one transaction. The seller sees the payout as held, with the reason, on the web and in WhatsApp. A transfer that may have reached the provider keeps its state until the provider's result is known. If it was paid after all, the amount no longer covered becomes a negative balance for the seller.

Winning a chargeback returns the order to its earlier status only when no other chargeback, refund, or return holds it. The payout then goes through the normal checks again. Neo sends nothing until the owner asks for it again.

### Payouts

A payout requires:

- consented, provider-backed recipient verification;
- operations review and any cooling period;
- funded and released owner balance;
- no blocking reconciliation case;
- exact policy and provider bounds;
- enabled kill switch and certified target;
- terminal provider evidence before the ledger records completion.

Neo commits a marker immediately before it calls the provider. If delivery stops after that point, Neo checks the original transfer through a signed callback, provider lookup, or audited operations resolution. A restart, expired worker lease, or provider lookup that finds no transfer cannot send it again, even with the same transfer key. A new attempt is allowed only when every earlier attempt provably stopped before the provider call.

A confirmed payout remains visible in the owner’s Paid history if a refund or chargeback reverses the underlying payment. The reversal and any money to recover appear separately.

When a check or the kill switch stops a transfer before the marker, an operations admin can allow a new attempt on the payout operations page, with a note. That sends nothing: the payout is checked again and its owner must confirm it again. The operations scan reports any payout that is processing without an active attempt.

An implemented adapter does not mean payouts are enabled or certified.

## Retention and post-purchase

Retention capabilities remain Commerce features behind independent flags.

- Purchase history and item-name tracking are core buyer reads.
- Reorder revalidates the old order and creates only a new cart.
- Seller attention is an authoritative projection, not a second work database.
- Saved intents do not authorize purchases.
- Alerts require purpose-specific consent, quiet hours, frequency limits, approved templates, exact-target certification, opt-out, and reconciliation.
- Personalisation cannot override the current explicit request or infer sensitive traits.

Next: [Reliability, safety, and operations](06-reliability-safety-operations.md).
