-- Read only. What the release before #906 would get wrong if it started now. No line: it may start. Any line: it may not.
-- That release does not know a hold on an order that goes on, loses first chargebacks, and asks the courier again for a booking that is not clear.
-- A booking or payout that no worker had yet is new work and not in the list. When it must wait, another line of its order says why.
SELECT found.reason, orders.order_number, orders.status AS order_now, found.id, found.created_at, found.next_step
FROM (
  SELECT 'money on hold, and the order goes on' AS reason, lot.order_id, lot.provider_case_reference AS id, MIN(lot.created_at) AS created_at,
         'The older release lets the seller go on and books the courier. Stay on this release until the case has ended.' AS next_step
  FROM settlement_reserve_lots lot JOIN orders ON orders.id = lot.order_id
  WHERE lot.status = 'active' AND orders.status NOT IN ('disputed', 'refund_requested', 'refunded', 'cancelled')
  GROUP BY lot.order_id, lot.provider_case_reference
  UNION ALL
  SELECT 'refund or chargeback message not processed', payments.order_id, event.id, event.created_at,
         CASE WHEN event.status = 'dead_letter' THEN 'Go through chargeback-messages.sql, and let this release process the message.' ELSE 'Let this release process the message.' END
  FROM inbox_events event LEFT JOIN payments ON payments.provider = event.provider AND payments.provider_reference = event.conversation_key
  WHERE event.event_type = 'payment_adjustment_callback' AND event.status IN ('pending', 'retry', 'processing', 'dead_letter')
  UNION ALL
  SELECT 'courier booking not clear', quote.order_id, command.id, command.created_at, 'The older release asks the courier again, or for a new price. Do the next step of this booking in courier-bookings.sql.'
  FROM outbox_commands command LEFT JOIN shipment_quotes quote ON quote.id = command.aggregate_id LEFT JOIN orders ON orders.id = quote.order_id
  WHERE command.command_type = 'logistics_book' AND ((command.status IN ('pending', 'retry', 'processing') AND command.updated_at <> command.created_at)
    OR (command.status IN ('reconciling', 'dead_letter') AND command.reconciliation_status <> 'failed'
      AND command.attempts > 0 AND COALESCE((command.response_json::jsonb ->> 'notAskedIn')::int, 0) <> command.attempts
      AND orders.status NOT IN ('refunded', 'cancelled') AND NOT EXISTS (SELECT 1 FROM shipments WHERE order_id = quote.order_id)))
  UNION ALL
  SELECT CASE command.command_type WHEN 'payment_refund' THEN 'refund not finished' ELSE 'payout not finished' END, payments.order_id, command.id, command.created_at,
         'The older release sends it without the checks of this one. Let this release finish it.'
  FROM outbox_commands command LEFT JOIN payments ON payments.id = command.canonical_payload_json::jsonb ->> 'paymentId'
  WHERE command.status IN ('pending', 'retry', 'processing') AND (command.command_type = 'payment_refund' OR (command.command_type = 'payout_transfer' AND command.updated_at <> command.created_at))
) found LEFT JOIN orders ON orders.id = found.order_id
ORDER BY found.reason, orders.order_number, found.id;
