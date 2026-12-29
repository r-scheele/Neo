-- Read only. Courier bookings that are not finished, one line each. The last column says what to do.
-- "may have it" is also a booking that the release before #906 took and did not finish, or ended without proof that the courier was not asked:
-- that release does not store that it asked. No other booking of the order goes out before staff end such a booking.
WITH booking AS (
  SELECT command.*, quote.order_id, quote.fee, quote.expires_at AS price_valid_until, command.response_json::jsonb ->> 'providerReference' AS answer,
         command.status = 'dead_letter' AND command.reconciliation_status = 'failed' AS is_ended_by_staff,
         CASE WHEN command.attempts = 0 OR (command.response_json::jsonb ->> 'notAskedIn')::int = command.attempts THEN 'not asked'
              -- Messages of the older release that come before the call, or that are a 4xx status. They prove it only for a booking that was taken once.
              WHEN command.status = 'dead_letter' AND command.attempts = 1
                AND command.error_message ~ '^(Cannot create shipment for order in [a-z_]+ status\.|Logistics command provider [a-z]+ is not configured\.|Address not found: [0-9a-f-]{36}|Sendbox booking requires a catalogue weight for every ordered variant\.|(Sendbox|Kwik) request failed \(4(?!08|09|29)[0-9][0-9]\)\.)$'
                AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = command.id AND action = 'outbox.replayed') THEN 'not asked'
              ELSE 'may have it' END AS courier
  FROM outbox_commands command LEFT JOIN shipment_quotes quote ON quote.id = command.aggregate_id
  WHERE command.command_type = 'logistics_book' AND command.status NOT IN ('completed', 'cancelled') AND command.privacy_erased_at IS NULL
)
SELECT booking.id AS command_id, booking.status, booking.attempts, orders.order_number, orders.status AS order_now, payments.status AS payment_now, booking.courier, payment.waits_for,
       (booking.fee / 100.0)::numeric(14,2) AS price, booking.price_valid_until, booking.next_attempt_at, booking.idempotency_key, booking.error_message,
       CASE
         WHEN EXISTS (SELECT 1 FROM shipments WHERE order_id = booking.order_id) THEN 'The shipment of this order is saved. Do not book it again.'
         WHEN booking.is_ended_by_staff THEN 'Staff ended this booking. No courier comes.'
         WHEN booking.status = 'dead_letter' AND booking.courier = 'may have it' THEN 'It ended without a stored answer. Look at the courier for the idempotency_key. Not there: run reconcile-failed, or replay-outbox to send it again. There: leave it, a developer must help.'
         WHEN booking.status = 'dead_letter' THEN 'It ended without a courier, see error_message. When that is repaired, replay-outbox sends it again.'
         WHEN booking.status = 'processing' AND booking.lease_expires_at::timestamptz > now() THEN 'A worker had it less than 30 seconds ago. Run this query again.'
         WHEN booking.courier = 'may have it' AND booking.answer IS NOT NULL THEN 'The courier has it as ' || booking.answer || '. Run reconcile-succeeded.'
         WHEN booking.courier = 'may have it' THEN 'Look at the courier for the idempotency_key. Neo does not ask again by itself. Never replay it before you looked.'
         WHEN payment.waits_for = 'failed message' THEN 'It waits. First go through chargeback-messages.sql.'
         WHEN payment.waits_for = 'another booking' THEN 'It waits for another booking of this order that the courier may have. First do the next step of that line.'
         WHEN payment.waits_for IS NOT NULL THEN 'It waits, and goes out by itself when the case ends well. Nothing to do.'
         ELSE 'It goes out by itself at next_attempt_at.'
       END AS next_step
FROM booking
LEFT JOIN orders ON orders.id = booking.order_id
LEFT JOIN LATERAL (SELECT id, status, provider, provider_reference FROM payments WHERE order_id = orders.id ORDER BY created_at DESC, id DESC LIMIT 1) payments ON true
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inbox_events WHERE conversation_key = payments.provider_reference AND provider = payments.provider AND event_type = 'payment_adjustment_callback' AND status = 'dead_letter') THEN 'failed message'
    WHEN EXISTS (SELECT 1 FROM settlement_reserve_lots WHERE payment_id = payments.id AND status = 'active') THEN 'open chargeback'
    WHEN EXISTS (SELECT 1 FROM inbox_events WHERE conversation_key = payments.provider_reference AND provider = payments.provider AND event_type = 'payment_adjustment_callback' AND status IN ('pending', 'retry', 'processing')) THEN 'waiting message'
    WHEN EXISTS (SELECT 1 FROM booking other WHERE other.order_id = booking.order_id AND other.id <> booking.id AND other.courier = 'may have it' AND NOT other.is_ended_by_staff) THEN 'another booking'
  END AS waits_for
) payment
ORDER BY booking.created_at;
