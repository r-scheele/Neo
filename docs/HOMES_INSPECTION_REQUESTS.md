# Inspection requests and offers

The mobile inspection flow extends the existing approved inspection agents, requests, slots, quotes, bookings, evidence and reports. It uses the canonical WhatsApp participant and server-authorized capabilities. A person can rent, list and apply to inspect using the same account.

## Connected flow

1. From the apartment or inspection entry, a renter chooses supported checks and a preferred WAT time window. The listing is carried forward. Access notes, optional instructions and budget are reviewed before publishing.
2. A provider applies, chooses named cities or neighbourhoods from existing location records, and saves availability and alert preferences. Staff approval is required before finding or offering for work. Approval is separate from bank setup and notification permission.
3. Matching eligible providers see only the approximate area, supported checks, preferred window and budget. Private notes, precise location and renter contacts are not broadcast. Providers submit and review their own fees, inclusions, expenses, visit times, report deadline, cancellation/refund terms and expiry.
4. The renter compares genuine approval status, submitted experience and recorded ratings, when present. Selection explicitly confirms the provider, apartment, service, time and separate charges. A transaction locks the request and provider, rechecks listing/offer versions, approval, expiry and schedule, and creates one existing booking. Other offers become not selected. Offer revisions append history; profile-price changes do not reprice submitted offers.
5. Accepted work remains in My inspections. The assigned provider uses the existing private evidence/report flow after the visit starts. The renter reads the report and can dispute it. Staff retain the existing audited review and exception controls. A completed report does not itself verify the listing or earn a payout.

Revising or withdrawing an unaccepted offer releases only its unused offer-created slot. Historical times, booked/held slots, other current offers and staff-published availability are preserved. Offer-backed rescheduling must remain inside the original preferred window and report deadline; a change outside that agreement requires staff review. A compatible rescheduled booking remains eligible for sandbox payment.

## Availability, areas and notifications

Availability pauses new offers and bookings without cancelling existing work or deleting offers. Alerts are a separate opt-in. Turning them off does not hide matching requests, accepted jobs, reports or payments. Opportunity alerts reuse the existing private mobile inbox/outbox, with one idempotency key per request version and provider. No second WhatsApp send is introduced. Eligibility and preferences are checked again when sending or opening an alert.

Areas are named city/neighbourhood subscriptions, not a radius. They do not require location permission. Denied or unsupported device notifications leave in-app discovery available. Expired/revoked approval, paused availability, closed requests and mismatched areas prevent new opportunities. Owners and declared/verified representatives cannot inspect their own listings as independent providers. Discovery, opening a request and alerts share one rule. It reads the request, listing, approval, settings, access agreement and mover declaration of one tenant only, so a record in another tenant neither opens nor closes a request.

## Two separate fees

| Charge | Recipient | When due and release rule |
| --- | --- | --- |
| Inspector service, plus its disclosed expenses | Selected inspection provider | No live money due or released. Local sandbox confirmation can follow a booking and confirmed sandbox bank setup. Live payment timing, delivery acceptance, cancellation, refunds and payout release require an approved inspection-recipient agreement. |
| Property agent viewing/access fee | Listing owner or authorized property agent under an approved arrangement | No live collection or release. The lister identifies an existing disclosed rental-cost charge; its amount and Total package inclusion are preserved. Separate access, cancellation, refund and release terms must be approved before collection. |

A viewing fee does not hire an independent inspector. Included viewing charges are explicitly marked as already part of Total package and cannot be collected again here. No rent, Total package or mover thank-you amount is changed. Updating rental costs invalidates old viewing arrangements until reviewed again.

The inspection-owned projection identifies eligible viewing charges using the disclosed charge's exact rental-policy ID/version and the database-owned inspection-access flag. Other rental charges cannot be relabelled as viewing fees.

## Bank and payment boundaries

Existing provider agreements and payout policy support their own approved recipient classes. They do not establish inspector or property-agent recipient approval. This flow never reclassifies these people as merchants, creators or outgoing occupants. Live collection and payouts remain disabled.

Bank setup is available only in local/test mode with `MOCK_PAYMENT_PROVIDER=true` and a dedicated `HOMES_INSPECTION_SANDBOX_SECRET` of at least 32 characters. It reuses the identity provider's bank list/resolution interface in mock mode and clearly labels the result as simulated. It does not contact a live bank. A resolved name must be reviewed and explicitly confirmed. Account numbers are encrypted using the existing payout-destination format and shown only as the last four digits to the owner. Replacement retains the confirmed destination until the new one is confirmed; removal clears the encrypted value. Saving a bank account never approves a recipient. Bank PINs, banking passwords, banking OTPs, BVN and NIN are not collected.

Sandbox service payments use integer kobo and one attempt per booking/charge kind. The local simulation signs a test event and passes it through the existing verified payment-provider parser, durable inbox and balanced append-only ledger. It never contacts Paystack or moves money. Duplicate callbacks converge; altered signatures, bindings, amounts and currencies are rejected. Sandbox capture posts a platform liability, never an earned recipient balance. A cancelled/disputed capture stays subject to staff review; an explicitly confirmed staff sandbox refund reverses the capture once. Sandbox balances cannot trigger a live payout. Viewing fees are not simulated as inspector-service payments.

There is no escrow, guaranteed refund or protected-funds claim. Live launch remains blocked until each recipient class, collection purpose, delivery/access acceptance, refund policy, payout release and reconciliation arrangement is approved and implemented through the existing provider boundaries.

## Verification

Backend scenarios are in `platform/neo-api/test/homes-inspection-offers.test.ts`, alongside existing inspection, privacy and staff-review regressions. Controlled app verification must keep renter, two providers, lister and operations identities separate. Seed only prerequisite identities/listings; perform applications, approval, offers, selection, bank confirmation, payment simulation, reports and disputes through visible screens. Screenshots and connected records are required. API/unit results alone do not prove the mobile journey.
