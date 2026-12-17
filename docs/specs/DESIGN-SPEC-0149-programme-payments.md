# Verified programme payments

[Issue #149](https://github.com/r-scheele/Neo/issues/149) connects published
programme fees to signed payment evidence. The published plan supplies the
currency, amount and instalments. An application must occupy a place before
the service can reserve an instalment payment. The service locks the programme
and submission before reserving an amount, and reuses the same reference for
the same operation.

## Checkout and evidence

The sandbox service uses a test-key Paystack adapter to create a hosted
checkout with the reservation ID and unique reference. Finance can verify the
original reference after an interrupted initialization. Before the service
issues a checkout link, it can retry using the same reference or release an
initialization that Paystack confirms failed. A previously issued link stays
reserved while its outcome is unresolved. Neo stops showing it after expiry
or cancellation. [Paystack transaction API](https://paystack.com/docs/api/transaction/)

The sandbox webhook checks the signature and binds the provider's transaction
ID, reference, intent ID, amount, currency and payment window. A verified
capture credits one instalment in the existing programme payment evidence
table. Provider retries recover the recorded result.

Withdrawals, rejections and archive cancel unconfirmed checkout intents. A
late or extra capture creates a refund review receipt. A different amount or
currency creates a reconciliation receipt. A signed successful refund follows
the originating capture's transaction ID and remaining amount. When a refund
arrives first, the service preserves the receipt and posts the matching credit
and debit together if the later capture is eligible. An unallocated charge can
release its checkout once signed refunds cover all observed captures.
Database constraints preserve the signed receipts and balance evidence.

## Reports and rollout

Staff with financial read permission can export a bounded page of submission
balances, refunds and reconciliation counts. Earlier evidence remains in the
report and affects the overall balance. Unlinked evidence blocks new instalment
checkout and reminder eligibility until its allocation is reviewed. Staff can
locate issued checkouts with unresolved outcomes after cancellation.

The generated finance page shows verified payments, posted refunds and net
received from the same programme payment events.

The per-instalment view uses the pinned version, the first recorded submission
date, verified payments, refunds and configured reminder offsets. Earlier
resubmissions whose first date is unavailable stay out of scheduled reminders
pending date review. The finance
summary derives its maximum from effective capacity and the published fee,
returning an exact decimal string when the result exceeds safe integer range.
Reports expose totals and reconciliation counts.

The checkout caller and webhook are limited to local and test use. Account
verification and non-custodial settlement depend on
[#124](https://github.com/r-scheele/Neo/issues/124). The public registration
payment step belongs to [#147](https://github.com/r-scheele/Neo/issues/147).
