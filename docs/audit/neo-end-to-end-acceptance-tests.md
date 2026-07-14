# Neo P0/P1 end-to-end acceptance tests

These scenarios are executable specifications for the P0 and P1 backlog. Provider tests must use sandbox/test accounts unless a scenario explicitly requires a controlled production smoke. Each external event uses a stable provider event ID.

## P0.1 Merchant verification is evidence-backed

**Scenario**  
A seller completes bank ownership, identity and business checks; Neo shows the verified badge only after the policy threshold passes.

**Preconditions**  
Active seller/merchant, authenticated seller session, configured KYC/KYB sandbox, no existing valid checks.

**Steps**

1. Seller consents and submits required identity/business fields.
2. Provider returns pending, then sends a signed pass callback.
3. Ops reviews any policy-required evidence and approves.
4. Buyer searches for verified sellers.
5. Repeat the callback; then suspend or expire one required check.

**Expected result**  
Pending checks never display a badge. Passing all required checks changes KYC/verification atomically, exposes the standard to buyers, and duplicate callback changes nothing. Suspension removes the badge and excludes the seller from verified-only results.

**Failure states**  
Identity mismatch, bank-name mismatch, provider timeout, rejected document, duplicate/out-of-order callback, unauthorised admin, expired consent.

**Required logs/events**  
`verification.started`, `verification.provider_updated`, `verification.reviewed`, `merchant.verification_changed`; alert on callback signature failure.

**Required database changes**  
Immutable provider check row, encrypted/minimized subject reference, merchant status/KYC transition and audit log.

**Required external confirmations**  
Valid signed provider result and, where policy requires, ops approval.

## P0.2 Payment confirmation, reversal and refund remain truthful

**Scenario**  
A buyer pays through Paystack, receives confirmation once, then the payment is reversed and refunded safely.

**Preconditions**  
In-stock product, buyer WhatsApp session, order awaiting payment, Paystack sandbox, seller payout not yet paid.

**Steps**

1. Initiate hosted payment and complete a successful sandbox charge.
2. Deliver the signed success webhook twice.
3. Deliver a signed reversal/refund event.
4. Retry the reversal event and simulate one WhatsApp send failure/retry.

**Expected result**  
Success confirms payment/order once and sends each party one confirmation. Reversal moves payment/order/payout to explicit review/refund state, prevents fulfilment/payout, and sends accurate updates once. No client receipt alone marks paid.

**Failure states**  
Invalid signature, wrong amount/reference, expired payment, failed charge, duplicate webhook, reversal after payout, provider refund timeout, partial refund.

**Required logs/events**  
`payment.confirmed`, `payment.reversed`, `refund.requested/executed/failed`, outbox attempt IDs and reconciliation alert.

**Required database changes**  
One webhook-event row per provider ID, legal payment transition, payout hold, refund/external reference and audit rows.

**Required external confirmations**  
Signed Paystack transaction/refund state; never browser or WhatsApp assertion.

## P0.3 Outbox survives partial failure and concurrency

**Scenario**  
Two app instances receive the same event while one crashes after commit and before send.

**Preconditions**  
Shared Postgres, two workers, Meta/Paystack/Kwik test doubles with call counters.

**Steps**

1. Commit a paid-order or shipment milestone and its outbox record.
2. Kill worker A after lease but before provider acknowledgement.
3. Let the lease expire; worker B retries.
4. Deliver the original webhook to both app instances.

**Expected result**  
State commits once, the work resumes, provider call uses a stable idempotency key, and one logical notification/booking is recorded. Poison work reaches visible dead-letter state after bounded retries.

**Failure states**  
Crash before/after provider response, duplicate workers, lease expiry, provider 429/500, permanently invalid payload.

**Required logs/events**  
Outbox created/leased/attempted/succeeded/dead-lettered with correlation ID, queue depth/oldest-age metrics.

**Required database changes**  
Transactional outbox row, attempt/lease timestamps, provider result, terminal/dead-letter state.

**Required external confirmations**  
Provider acknowledgement or verifiable idempotent lookup.

## P0.4 Multi-instance Postgres production path

**Scenario**  
Two Neo replicas process concurrent checkout, stock reservation and duplicate webhooks against Postgres.

**Preconditions**  
Fresh migrated Postgres, two app instances, shared limiter, one unit of stock.

**Steps**

1. Submit two simultaneous purchases for the last unit.
2. Deliver the same payment and Kwik events to both replicas.
3. Restart one replica during processing.
4. Apply and roll back the release migration in staging.

**Expected result**  
Exactly one order reserves stock; no negative inventory; each event mutates state once; rate limit is shared; restart loses no committed state; readiness reflects database availability.

**Failure states**  
Serialization conflict, lost DB connection, stale lock, migration failure, replica clock skew, pool exhaustion.

**Required logs/events**  
DB transaction retry, advisory lock, limiter decision, readiness and migration version metrics.

**Required database changes**  
One reservation/order, unique webhook rows, consistent migration version across replicas.

**Required external confirmations**  
None beyond provider doubles; staging backup/restore confirmation is required for release.

## P0.5 Delivery estimate is serviceable and quote-backed

**Scenario**  
A buyer supplies a valid address and sees an expiring delivery estimate before committing.

**Preconditions**  
Seller has validated pickup address; buyer address is in Kwik sandbox service area; sellable product.

**Steps**

1. Search and select product.
2. Provide/confirm delivery address.
3. Request quote; show fee, estimate source and expiry.
4. Let quote expire, refresh it, confirm checkout and book.

**Expected result**  
Neo never promises an exact window before successful quote. Expired/changed quote requires buyer reconfirmation. Booked fee/reference matches the confirmed quote and later ETA changes are labelled updates, not guarantees.

**Failure states**  
Invalid address, unsupported zone, provider timeout, no vehicle, price changed, duplicate confirm, seller pickup missing.

**Required logs/events**  
`delivery.quote_requested/succeeded/failed/expired/selected`, provider latency and sanitized error.

**Required database changes**  
Quote, expiry, selected promise/fee and shipment link; no shipment on failed/expired confirm.

**Required external confirmations**  
Kwik serviceability/price response and booking reference.

## P0.6 Seller photo becomes a safe grounded listing

**Scenario**  
A seller sends a handbag image plus “₦45,000, 3 in stock”; Neo creates a reviewable draft without publishing automatically.

**Preconditions**  
Registered seller/store, configured Meta media and private object storage, scanning and vision test adapters.

**Steps**

1. Send supported image with price/stock text.
2. Download using authenticated Meta media endpoint; sniff/scan/store privately.
3. Generate schema-constrained draft with field confidence.
4. Correct material/title and approve.
5. Send the same image/message again.

**Expected result**  
Draft references the authentic stored media, seller-supplied price/stock remain authoritative, uncertain material is queried, edits are preserved, and publish occurs only after approval. Duplicate media warns/reuses rather than silently duplicating.

**Failure states**  
Expired media URL, unsupported type, oversized file, malware, image fetch failure, AI timeout/invalid schema, prompt-injection text, low confidence.

**Required logs/events**  
Media received/scanned/rejected, draft generated/failed, field edited, duplicate detected, product published; never log raw private media URL/token.

**Required database changes**  
Private media metadata/hash, draft provenance/confidence, approved product/variant/inventory ledger and audit rows.

**Required external confirmations**  
Meta media response, scanner pass, object-storage write and valid structured AI response.

## P0.7 Payout and dispute language reflects executed money movement

**Scenario**  
A delivered order becomes payout-eligible, enters dispute hold, is resolved by refund, and never appears paid to the merchant.

**Preconditions**  
Confirmed payment, delivered order, verified payout destination, transfer/refund sandbox adapters.

**Steps**

1. View payout ledger after delivery.
2. Buyer opens dispute with private evidence.
3. Ops approves refund.
4. Execute refund; retry duplicate command/webhook.
5. Separately test an undisputed eligible payout through transfer confirmation.

**Expected result**  
Eligible, processing and paid remain distinct. Dispute holds transfer immediately. Refund or payout is terminal only after provider confirmation; duplicates do not repeat money movement; both parties see truthful status.

**Failure states**  
Invalid destination, account changed during cooling period, transfer failure/reversal, refund failure, payout already sent, unauthorised ops.

**Required logs/events**  
Payout held/released/initiated/paid/failed/reversed and dispute resolution/refund events with approval actor.

**Required database changes**  
Payout/transfer/refund references, hold/reason, resolution record and audit trail.

**Required external confirmations**  
Paystack (or chosen provider) signed transfer/refund confirmation.

## P1.1 Conversation handles constraints, bursts and product switches

**Scenario**  
Buyer sends three rapid messages, refines constraints, switches products and returns later.

**Preconditions**  
Two product categories with variants; one buyer phone/session; planner double capable of delayed responses.

**Steps**

1. Rapidly send “black shoes”, “size 42”, “under ₦50k in Lekki”.
2. Select an option, then say “actually, power bank under ₦30k”.
3. Return after session restart and ask what is selected.
4. Extend thread beyond normal context size.

**Expected result**  
Messages serialize in provider order, constraints merge once, stale shoe selection is cleared, no shoe order is created, bounded summary preserves relevant context and Neo asks when confidence is insufficient.

**Failure states**  
Out-of-order arrival, contradictory constraints, planner timeout/invalid JSON, zero results, stale selection number, very long thread.

**Required logs/events**  
Message sequence, intent version, clarification reason, search constraints, selection cleared; exclude message PII from analytics.

**Required database changes**  
Versioned bounded session state and message events; no order until fresh explicit selection.

**Required external confirmations**  
Meta message IDs; AI output is advisory and schema validated.

## P1.2 Recommendations use real reviews, verification and labels

**Scenario**  
A verified and an unverified seller offer matching items; only real evidence is displayed.

**Preconditions**  
Published products, delivered orders with published/hidden reviews, one suspended merchant, delivery estimates with sources.

**Steps**

1. Search without verified-only constraint.
2. Search with verified-only constraint.
3. Hide a review and suspend the previously verified merchant.
4. Repeat search and inspect labels/counts.

**Expected result**  
Counts include published verified-buyer reviews only; hidden review disappears; suspended seller is excluded; absent SLA/popularity evidence removes “Fastest/Popular” rather than inventing it.

**Failure states**  
No reviews, equal ranking, stale aggregate, merchant loses verification during search, quote expires.

**Required logs/events**  
Recommendation impression with product IDs/evidence flags, selection and zero-result reason.

**Required database changes**  
No required write beyond analytics; optional transactional summary refresh.

**Required external confirmations**  
Delivery label requires current logistics/SLA evidence; verification requires valid checks.

## P1.3 WhatsApp group deal succeeds exactly once

**Scenario**  
Buyers discover and share a three-person deal; concurrent final joins meet the threshold.

**Preconditions**  
Active deal, enough stock, verified seller, three authenticated buyer phones/addresses, outbox worker.

**Steps**

1. Buyer A asks for group deal and taps Join.
2. Buyer A shares attributed link to B and C.
3. B and C join concurrently; repeat C’s webhook.
4. Process threshold outbox and payment instructions.
5. Repeat with a deal that expires below threshold.

**Expected result**  
Each buyer joins once, threshold completes once, one discounted order/payment instruction per participant is created only after success, shares preserve attribution, and expiry sends one no-payment notice.

**Failure states**  
Duplicate join/webhook, stock drops below threshold, invalid address, deadline race, payment-init failure, seller suspended.

**Required logs/events**  
Deal viewed/shared/joined/succeeded/expired, participant notified, payment initiated and attribution converted.

**Required database changes**  
Unique participants, successful/expired deal transition, participant orders/payment rows, attribution/outbox records.

**Required external confirmations**  
Meta send acknowledgement and PSP payment initialization after success only.

## P1.4 Delivery milestones trigger secure review/dispute choices

**Scenario**  
Kwik marks an order delivered and Neo sends one buyer prompt with valid review and report-issue actions.

**Preconditions**  
Paid/accepted/booked order, buyer/seller sessions, signed Kwik webhook, outbox worker.

**Steps**

1. Deliver picked-up, in-transit and delivered events, each twice and once out of order.
2. Let one notification send fail then retry.
3. Buyer submits five-star review through CTA.
4. Another phone attempts the same link; buyer also opens dispute for a second order with evidence.

**Expected result**  
State never regresses, each milestone/prompt sends once, the order buyer can review once, unauthorised phone is rejected, and dispute media remains private.

**Failure states**  
Invalid signature, unknown status, duplicate/out-of-order event, failed delivery, expired magic link, unsupported evidence, Meta outage.

**Required logs/events**  
Shipment transition, ignored status, notification attempt, review submitted, dispute opened, auth failure.

**Required database changes**  
Tracking/outbox/message events, one review or return case/private upload, audit rows.

**Required external confirmations**  
Signed Kwik event, Meta send acknowledgement and private object-store write for evidence.

## P1.5 Cancellation compensates inventory and money

**Scenario**  
Seller becomes unavailable after buyer payment and cancels the order.

**Preconditions**  
One paid order with reserved stock, seller session, refund sandbox adapter.

**Steps**

1. Seller rejects with reason after payment.
2. Neo starts refund and sends pending notice.
3. Provider times out; retry safely and confirm refund.
4. Repeat cancellation request and inspect inventory/payout.

**Expected result**  
Order enters refund workflow rather than plain cancellation, stock releases once, payout is held, refund executes once, and both parties receive accurate state. Buyer may request fresh alternatives without stale selection.

**Failure states**  
Product out of stock before order, seller unavailable before payment, cancellation after dispatch, provider refund failure, partial failure/retry, duplicate action.

**Required logs/events**  
Cancellation requested, stock released, refund attempted/confirmed/failed, notifications and alternative-search handoff.

**Required database changes**  
Legal order/payment transitions, one inventory compensation ledger row, payout hold/refund/outbox/audit rows.

**Required external confirmations**  
PSP refund confirmation for paid cancellation.

## P1.6 Non-destructive live-provider contract smoke

**Scenario**  
An operator validates provider configuration before release without creating a real charge or courier task.

**Preconditions**  
Dedicated sandbox/test credentials, allowlisted WhatsApp recipient, known safe Kwik test route and explicit live-test flag.

**Steps**

1. Validate Meta webhook challenge and send to test recipient.
2. Initialize a non-charged Paystack test checkout and resolve an approved test bank account.
3. Request a Kwik quote but do not confirm booking.
4. Run OpenAI structured intent matrix and MinIO private write/read/delete.
5. Run with one credential missing/expired.

**Expected result**  
Each capability reports configured/available/failed separately; no money is captured and no delivery task is created; missing/expired production config fails readiness/deploy gate with a safe message.

**Failure states**  
401/403, schema drift, timeout, 429, invalid signature secret, DNS/TLS failure, accidental booking attempt.

**Required logs/events**  
Provider/capability, latency, sanitized error and correlation ID; never secrets or full account/phone data.

**Required database changes**  
Test-scoped audit/health result only; cleanup any private smoke object.

**Required external confirmations**  
Provider API acknowledgement for each non-destructive operation.
