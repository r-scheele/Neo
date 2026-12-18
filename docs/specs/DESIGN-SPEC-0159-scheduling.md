# #159 Booking availability and reservations

The booking service gives a workspace operator a named schedule and a tenant-local customer reference. The same definition can describe consultations, lessons, salon appointments or inspections. An authenticated caller obtains workspace identity through tenant authorization. Operator mutations require `programme.manage`. Availability requires `programme.read`. Public bookers, booking-management screens and a customer directory are outside this service.

## Availability and capacity

A schedule defines weekly same-day opening windows, an IANA timezone, full local blackout dates, appointment duration, buffers, and capacity per occupied interval. Slot starts follow the opening time plus the before buffer and repeat in blocks of full duration plus both buffers. Both buffers must fit in opening hours. Local times lost to daylight saving changes are skipped. Repeated complete blocks are distinct UTC times. A block that crosses a clock change is skipped. A blackout applies to both occurrences on that local date.

A reservation takes one capacity unit. A transaction locks the tenant's schedule before checking occupancy and writing the reservation and audit. Reservations that overlap in their buffered intervals share capacity. Only confirmed bookings and unexpired holds occupy capacity. Schedule definitions are immutable in this first service contract.

## Booking lifecycle

Free bookings confirm on reservation. Paid bookings hold capacity until the configured hold ends or the buffered slot starts, whichever comes first. To accept payment, set the schedule's `payment.programmeRule` to the programme instance ID and the key of a published one-off rule with `purpose: "booking"`. The rule is a separate fee in the programme payment plan. A paid schedule without a rule binding can still hold or expire reservations and must be replaced with a bound schedule to accept new payments.

A seller with `programme.manage` and `payment.manage` can apply a programme receipt by posting JSON with `intentId` to `/seller/bookings/{workspaceId}/{scheduleId}/{bookingId}/payment`. The customer key is the programme submission ID. The server checks the workspace, submission, programme instance and booking rule, and requires an allocated, verified receipt for the schedule amount and currency. A tuition receipt cannot satisfy the booking fee. The booking transaction binds the receipt to one reservation. The programme payment callback verifies the provider signature before recording the receipt. A late payment cannot revive an expired booking, and a refund-adjusted receipt cannot confirm a booking.

A matched partial or full refund after confirmation adds a `payment_refunded` notice to the staff inbox and records a booking audit event in the same transaction. The booking stays confirmed and keeps its capacity until staff decide whether to cancel. Automatic cancellation or slot release needs a separate policy for partial refunds and bookings where the service has already taken place.

Request keys are scoped by workspace and schedule, bind the authenticated actor and exact operation, and replay the original result. A move takes the new slot and releases the original in one transaction. A failed move preserves the original. A held booking keeps its original payment deadline or shortens it when moving earlier. Cancellation and expiry release capacity. Booking transitions are recorded in workspace audit.

Customers may wait for a full slot. A release offers the next waiting entry in join order if the slot can still be booked. The notice does not hold capacity. The normal reservation path rechecks capacity and marks that customer's waitlist entry as booked. Leaving is explicit. The worker checks a notice is current and the slot still has room before handoff. If a handoff fails permanently, the customer keeps their place and the worker offers the slot to the next waiting customer. A fresh join request can restart offers in join order if the slot is still available and no offer is outstanding.

## Durable delivery boundary

The scheduled worker uses tenant-bound, revision-specific commands for expiry, notifications, reminders and waitlist handoff. It records in-app notices in the same transaction as command completion, using the existing command's idempotency key. Old commands cannot send a reminder for an earlier revision. Sellers with `programme.read` can read the 100 latest notices for the schedule at `GET /seller/bookings/{workspaceId}/{scheduleId}/notices`. The inbox is for workspace staff. The event kinds can also drive future customer-channel or calendar integrations.

Migration 134 defines the booking tables. Migration 162 adds the classified in-app notice store, which follows the schedule's deletion policy. Migration 169 extends that store to allow refund notices. Booking API and service calls use server-derived actor and workspace context.
