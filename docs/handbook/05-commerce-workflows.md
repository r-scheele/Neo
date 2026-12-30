# 5. Commerce workflows

Conversation helps a person move through a workflow. Domain services decide whether the workflow may change state.

This chapter explains the main commerce lifecycles and why their boundaries exist.

## Private saved requests

In the local WhatsApp Lab a buyer can keep a private request for something nobody is selling yet: it is shown back,
saved only on confirmation (a search that finds nothing offers **Save request**), and can be edited, paused, resumed, marked found or cancelled. Pausing, resuming, marking found and cancelling
are confirmed first. Only a tap on Neo's current button acts. It grants no alert consent. It is not
available on staging or production. See [private product requests](../neo-core/PRIVATE-DEMAND-REQUESTS.md).

## Personal items

In WhatsApp, send “I want to start selling” for private guidance. An uncaptioned photo outside an active task prompts Buy or Sell. For voice notes, type the request instead. Receipts, returns and existing merchant uploads stay in their own workflows. Cancel closes the personal prompt and leaves shopping choices available. The session keeps only the prompt type for this step. Ordinary chat history still applies. No listing, photo transfer or website link is created. Check this in WhatsApp Lab by sending Publish and Cancel, then selecting a result from the earlier search.

The backend service in `platform/neo-api/src/commerce/personal-items.ts` uses the verified participant's user ID. It requires no shop or financial onboarding. No customer channel or alert sender is connected by this change.

1. Use `savePersonalItemDraft` to save supplied facts privately. Pass the previous reference and version to update a draft. `readPersonalItem` returns the owner's draft and missing fields.
2. Publication and price changes require complete, separately collected web facts and a one-use server receipt. The trusted web publisher must bind the submission digest, owner, listing, version and action. Never copy chat data or attachments into that form. The tests mock the publisher. No live publisher is connected.
3. Use `reviewPersonalItem` and show the proposed terms before calling `confirmPersonalItem` with the owner's token. A review lasts 15 minutes. A new review or draft edit invalidates the previous one.
4. Publish once. The owner can change the price, pause, resume, withdraw or mark the whole item sold. Each change creates a new version. Resuming preserves the original deadline. Expired, sold and withdrawn items cannot reopen.

Use `getPublicPersonalItem` for a current card. It excludes the owner ID, description, upload IDs and review data. Only eligible product images included in the confirmed listing receive version-specific references. Those references do not grant file access.

Matching relies on #975's staff approval of the exact published version; the server's matching queue is given `isApprovedPublication`. A web receipt alone does not establish approval. For matching and dispatch, follow #959 in one short transaction on every attempt.

1. Take the buyer's canonical participant advisory lock with `withNotificationParticipant` before any row lock.
2. Call `lockCurrentDemand` to lock the buyer's user row and check the current request.
3. Call `lockCurrentPersonalItem(tx, reference, expectedVersion, excludeParticipantId)` with the buyer's canonical user ID. Lock the listing owner, item and eligible media in that order with `NOWAIT`.
4. Call #975's `isApprovedPublication(tx, reference, version)` in the same transaction. Suppress the match if any check is missing, stale or denied. Recheck consent and eligibility. Lock the pair and notification rows last.

On PostgreSQL error `55P03`, roll back and retry the whole transaction. Suspension invalidates previous reviews and versions. A pending deletion request immediately hides the item, even before erasure starts or if final deletion is blocked.

Check with `node --import tsx --test test/personal-items.test.ts` from `platform/neo-api` using a private local `NEO_TEST_POSTGRES_URL` and mock providers.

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

WhatsApp uses existing shop permissions. A sale request or old signup button grants no merchant role and creates no merchant or store. In the mock WhatsApp Lab, search for black loafers, send “I want to start selling”, then select from the original list. Check that the buyer stays a buyer and the existing owner can still use `View orders`.

An existing owner can use `Connect shop`. The connection path deliberately crosses from WhatsApp into the protected seller workspace because authorization, catalog selection, conflict review, and hundreds of product rows are persistent multi-record work.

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

A continuous merchant-system connection is different from the one-time Meta import above. No live adapter exists and no partner integration is planned. Under this contract a connected system keeps authority over its products, variants, inventory, orders, customers, and payment state. Neo stores only bounded projections, external-ID mappings, cursors, freshness, pending confirmations, idempotency mappings, and redacted evidence.

The existing registered seller catalogue, attention, and order reads can receive provider-grounded facts without adding provider-specific conversation tools. Discovery reads synchronized current projections through the normal catalogue search. A projected provider variant is rejected by Neo's native order authority; provider price, stock, customer, connection, and variant must instead be re-read through the exact provider action before confirmation. See [Merchant-system connectors](../MERCHANT_SYSTEM_CONNECTORS.md).

## Selling one personal item

A person without a shop can sign in on the web, prepare an item and send it for staff review. Staff can approve, reject or withdraw approval. Publishing it, confirming a resume and changing a live price have no web step yet, and no WhatsApp entry offers any of this.

`/sell` is served only when all of these hold, and is otherwise the ordinary not-found page:

- `APP_ENV` is `local` or `test`, `MOCK_WHATSAPP_PROVIDER` is on and `AUTH_SESSION_SECRET` is set;
- the composition supplies an owner-session delivery adapter and channel routes, with exactly one enabled Commerce WhatsApp route for that environment;
- that route's tenant belongs to the canonical participant set.

The ordinary dev server supplies no composition, so `/sell` is absent there, in staging and in production. There is no real code delivery.

The person enters a WhatsApp number, then a 6-digit code. Signing in uses the existing Neo account and creates no account, shop, seller role or Homes participant. `src/commerce/owner-session.ts` owns the rules:

| Case | Result |
| --- | --- |
| Number with no eligible account (unknown, suspended, with an open deletion request or erased) | The same code page and limits as an eligible number. No code is delivered. |
| Second code within 60 seconds, or a sixth within 15 minutes | Refused; try again later. |
| Wrong, old, used or expired code (10 minutes), a sixth attempt, or a deletion request filed after the code was sent | One common "that code did not work" answer. |
| Cross-site, unsigned, repeated, unknown or oversized form fields | Refused before anything changes. |

A session lasts 12 hours, in a cookie limited to `/sell`. It ends on sign-out, on a new sign-in in the same browser, when the account's phone number or state changes and when the account is erased. It is also refused while a deletion request is open. It grants nothing in Homes or the seller pages, and their sessions grant nothing here.

Erasure deletes both the codes and the sessions (migration 198). The identity purge removes expired codes after one day and expired sessions after seven.

### Preparing and reviewing an item

The signed-in `/sell` page lists the person's web items and adds new ones. The item itself is stored by the personal item service; the web submission only records that this draft came from the web. A web draft cannot be changed from chat, a chat draft cannot be changed from the web, and nothing is copied between them.

| Step | Rule |
| --- | --- |
| New item | The form carries a server-issued key. Sending it again returns the same draft; sending it with other details is refused. |
| Faults | One per step, up to 20. |
| Private description | Added up to 400 characters at a time, 2000 in all. A repeat is ignored; a gap, a changed repeat or overflow is refused. |
| Photos | One binary JPEG, PNG or WebP per request, up to 5 MB and 16 million pixels, ten per item. Only where the composition supplies a decoder. |
| Removing a photo | The photo leaves the draft. Its original and processed copy stay stored until account erasure. An item keeps at most 30 photos in all, removed ones included. |
| Review | The owner sends the saved content. Without photos they must choose to continue without them. Every saved edit starts a new revision: it drops a pending request and ends any earlier approval, even if the edit is later undone. |

`/admin/personal-items` lists up to 50 waiting reviews, oldest first, and the approvals in force, newest first, 20 to a page. It shows only what buyers would see and leaves out stale, expired or superseded reviews. A reviewer needs an active super admin session and an unexpired, unrevoked row in `personal_review_grants` for the item's tenant. Nothing grants one automatically. Nobody reviews their own item. The reviewer and the owner must both be active with no erasure under way; this is checked for the queue, each photo and each decision, and again under the decision's locks. Every approval, rejection and withdrawal that a staff member makes writes an audit log entry that keeps the earlier reviewer. Suspending an owner revokes approvals automatically: that changes the state of the review and records no staff decision entry. When two staff members review each other's items at the same moment, one is told to retry.

### Publication needs a current approval

`src/commerce/publication-approval.ts` is checked by the item service itself, so a direct service call cannot skip it. Publish, price change and resume need the newest review request to be an unexpired approval of the current revision, under the current policy, of exactly those facts and photos; the check binds it to the new version. An older approval never stands in for a newer request that is pending, rejected, expired or withdrawn, so a resume after an unapproved price proposal needs a new review of the current price. A live version also disappears when any later review is withdrawn. Public reads, photo references and `lockCurrentPersonalItem` (matching and dispatch) return nothing without that binding. `isApprovedPublication(tx, reference, version)` answers the same question for a caller already holding the item lock; contention raises `55P03` and the whole transaction must retry.

An approval lasts 90 days. A paused item keeps it, and an unchanged confirmed resume binds it again. Withdrawing approval or its expiry hides the item. Suspending the owner pauses published items and withdraws every approval: coming back needs a new review and a confirmed resume.

The plan asked for the check to be injected into the item service. It is a separate module imported directly instead, so there is no cycle and no caller can supply a weaker check.

### Photos and the decoder

`src/commerce/personal-image-processor.ts` uses `sharp` 0.35.6 (pinned; libvips 8.18.8). It blocks every libvips loader except JPEG, PNG and WebP for the whole process, refuses animated, damaged and oversized images, applies orientation and writes a copy without EXIF, XMP or colour profile. The original upload is kept privately and can never be published.

No application entry builds this decoder: only the test composition does. `sharp` is Apache-2.0, and its prebuilt libvips packages are LGPL-3.0-or-later. Licence and redistribution review, with notices retained, is required before any external delivery or production use.

If `sharp` or its native library cannot load, every photo is refused and nothing is stored; the server still starts and text-only items still work.

Before a photo is written, `personal_web_upload_intents` records its storage key in its own committed transaction. The upload removes the record as it commits. A failed second write or a rollback removes the objects at once. If that removal fails, the dev server retries while photos are composed, with a growing delay; if the process stops, the retry starts after 15 minutes. Account erasure removes anything still recorded. A committed upload is never removed by this cleanup.

Not built: cleanup of abandoned drafts after their 30 days, and a limit on drafts per person.

### Before real code delivery

Mock delivery is not evidence that `/sell` is safe to open to real numbers. Each of these is unmet and needs its own review first:

| Gate | What is missing |
| --- | --- |
| Response timing | An eligible number waits for delivery and others do not, so timing can reveal an account. Delivery must be queued outside the request, with comparable timing for both. |
| Throttling | Limits are per number only. Add limits per source and in total, to bound message cost and the rows a flood across many numbers creates. |
| Sibling-domain cookies | Another host under the same parent domain can plant a cookie with these names. Bind or prefix the cookies (`__Host-` requires `Path=/`) or control every sibling host, and test a planted nonce and session. |
| Failure visibility | A failed delivery is silently discarded. Record it without the number or code, alert on it and define retries, while keeping the page answer unchanged. |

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

The web order form has a key that is new on every page. The same form sent twice, by a second tap or a reload, makes one order and shows its payment again, also when it took the last item. If the provider refuses one of two taps, that tap waits for the other one, for 30 seconds at most. When neither gets a payment, a new order is cancelled. An order that had a payment before is kept, and the buyer can try again for the same order. The order is shown only under its own store. If that order is already paid or cancelled, the buyer is told so and gets a new form. A changed form or a newly opened page makes another order.

A payment request that waits in the queue is saved before the provider is asked. If the provider made the payment but its answer was lost, a later signed success still counts: it is matched by the key of that one request, and only once a worker has tried it. Flutterwave gets that key with dashes instead of colons, and its events do not name the order. So its late success must also carry the exact amount and currency. The amount must be written as a plain number of naira, such as `10000`, `10000.50` or `"10000.50"`. Nothing is rounded or converted: a part of a kobo, an exponent, a list or any other form is refused. A refused confirmation leaves the payment pending. Staff can see and replay failed events only if they reached the inbox. Some invalid currencies are rejected before storage, so staff cannot see or replay those events. A web payment that is not queued has no saved request, so a success after a lost answer is refused.

An order can be paid or cancelled while the provider is asked for its link. The buyer then gets no link for it. The provider's reference is kept, so money sent to it can be traced. `test/double-payment.test.ts` covers these rules.

A buyer can still pay an old link at the provider. If the order is unpaid, that money pays it. If another payment already paid the order, the new one is an extra payment: it is recorded as confirmed and booked as owed to the buyer, never to the seller, and the order does not change. Operations sees a critical alert under Refunds and chargebacks and decides on the refund, and the buyer is told once that the extra money is held and being checked. Nothing is refunded automatically. A refund or chargeback of an extra payment does not touch the order or the seller's payout.

Four cases need a person or have to wait:

- **The order was marked paid by hand.** If the provider then confirms another payment, that one may be the buyer's only real payment. Operations is asked to check the first payment before any refund, and the buyer is not told. If the provider confirms the first payment later, the check closes, the other payment becomes an ordinary extra payment, and the buyer is told.
- **One link was charged twice.** The provider usually names only the link in a refund or chargeback, not the charge. So one that Neo did not send, and that does not name the order's own transaction, is recorded and given to operations under Refunds and chargebacks. It does not change the order or the payout until they choose:
  - *Count it against the order*: it was about the order's own charge. It then takes effect in the normal way.
  - *Leave the order as it is*: it was about the second charge, or is already counted. If the chargeback had opened before Neo knew of the second charge, the order and the payout return to what they were.

  Each refund or chargeback has one open question. If its result arrives before the answer, a new question replaces it, and an answer from a page that still shows the old one is refused. Later news follows the last answer, but operations is asked again when the provider then names the other charge. A chargeback that is won needs no choice. *Close this alert* only ends the notice about the second charge itself; later refunds and chargebacks are still asked about.
- **A refund or chargeback arrives before its payment.** It is recorded and changes nothing. When the payment is confirmed, it is applied. The buyer is told only about the part that Neo still holds, and hears nothing extra when all of it already went back.
- **The payment was refunded by an earlier version before it was confirmed.** Nothing is held, and operations is asked to have the records checked.

A refund that Neo sent is counted once, whether Neo learns the result from the provider's answer, from a poll or from the provider's event. The provider sends one event for each refund, so an event without a reference that Neo knows belongs to a refund that still waits for its event. Another refund of the same payment counts with its own event. A refund that fails first and then succeeds keeps the split that operations chose.

An "opened" event that arrives after the result of its chargeback is only recorded.

The payment that paid an order is always stored as its newest one: its creation time is moved after the others when it is confirmed, and the audit log keeps the real time. Payouts, refunds and order lists rely on this.

A buyer whose data was erased gets no payment or refund message, and a late provider event does not store the payer's name or the provider's payload again. Operations still sees the alert.

## Delivery

`src/shipments.ts` owns current quotes, booking commands, shipment state, and tracking events.

Neo never derives delivery speed from catalogue copy or stock. A delivery claim requires a current provider quote with service, fee, window, and expiry.

Courier booking happens after the relevant confirmation and through the provider command boundary. Unknown outcomes reconcile rather than blindly booking again.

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

Opening a refund or chargeback holds the payout and cancels a transfer that has not started, in one transaction. A transfer that may have reached the provider keeps its state until the provider's result is known. If it was paid after all, the amount no longer covered becomes a negative balance for the seller.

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

Before recording the marker, Neo locks the seller’s or creator’s debt balance and repeats the payout checks. Outstanding debt stops the transfer. A new seller hold, operations block or failed books check is saved either before the last check, which stops the transfer, or after the marker. Once Neo records the marker, a later hold cannot stop that transfer. Servers from before this change can still save a seller hold between the last check and the marker, so stop them first. If a lock that these checks need is not free, nothing is sent and Neo tries the same transfer again after about five seconds, for as long as the lock is held. After 15 minutes the payout operations page lists the payout as still waiting, and the operations scan opens a case that stays open until the payout leaves the queue. Neither stops the payout or sends an alert.

When a later sale repays a debt, only the remainder can be released. If overlapping updates leave the recorded debt too low, Neo raises it only when the payment records support the amount and the original sale has no money left. An unexplained shortage blocks payouts for review.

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
