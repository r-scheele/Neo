-- Read only. Orders without a saved shipment for which an application with LOGISTICS_DELIVERY_MODE=direct may have asked the courier, one line each.
-- Such an application stores nothing when it asks. So Neo cannot tell these orders from orders that nobody booked: look for each one at the courier.
-- A booking in the queue proves nothing about an earlier direct one. For its order this list goes before "not asked" and "It goes out by itself" in courier-bookings.sql.
-- An order whose shipment was saved is not in the list. A second booking of such an order shows only at the courier.
-- A WhatsApp confirmation of the seller that was cut off can still be in the inbox. While its price is valid, a worker may try it again and book without the seller.
WITH confirmation AS (
  SELECT DISTINCT chat.pending ->> 'orderId' AS order_id, chat.pending ->> 'quoteId' AS quote_id
  FROM inbox_events event
  JOIN chat_sessions session ON session.conversation_identity = 'whatsapp:' || event.conversation_key
  CROSS JOIN LATERAL (SELECT session.metadata_json::jsonb #> '{sellerOrders,dispatchConfirmation}' AS pending) chat
  WHERE event.event_type = 'whatsapp_message' AND event.status IN ('pending', 'retry', 'processing') AND event.privacy_erased_at IS NULL
    AND event.payload_json::jsonb ->> 'body' = 'confirm_dispatch:' || (chat.pending ->> 'token')
)
SELECT orders.order_number, orders.status AS order_now, string_agg(DISTINCT quote.provider, ', ') AS courier, MIN(quote.created_at) AS first_price_at,
       string_agg(command.id || ' ' || command.status, ', ' ORDER BY command.created_at, command.id) AS queued_bookings,
       string_agg(command.idempotency_key, ', ' ORDER BY command.created_at, command.id) AS queued_references,
       CASE
         WHEN orders.status NOT IN ('paid', 'accepted', 'preparing', 'ready_for_dispatch', 'disputed', 'refund_requested')
           THEN 'Neo books no courier for this order any more. If the courier has order_number, cancel it there.'
         ELSE CASE WHEN COUNT(confirmation.quote_id) > 0 THEN 'DANGER: a WhatsApp confirmation in the inbox may book this order without the seller. ' ELSE '' END || CASE
         WHEN bool_or(command.status IN ('pending', 'retry', 'processing'))
           THEN 'DANGER: a worker books this order by itself. Start nothing before you looked for order_number at the courier and closed this line.'
         WHEN bool_or(command.status IN ('reconciling', 'dead_letter') AND command.reconciliation_status <> 'failed')
           THEN 'Look for order_number and queued_references at the courier. Close this line before anything starts and before replay-outbox.'
         ELSE 'The seller can book this order as soon as Neo is open. Look for order_number at the courier and close this line before anything starts.'
       END END AS next_step
FROM orders JOIN shipment_quotes quote ON quote.order_id = orders.id
LEFT JOIN outbox_commands command ON command.command_type = 'logistics_book' AND command.aggregate_id = quote.id
LEFT JOIN confirmation ON confirmation.order_id = orders.id AND confirmation.quote_id = quote.id AND quote.status = 'pending' AND quote.expires_at::timestamptz > now()
WHERE NOT EXISTS (SELECT 1 FROM shipments WHERE shipments.order_id = orders.id)
GROUP BY orders.id, orders.order_number, orders.status
ORDER BY COALESCE(bool_or(command.status IN ('pending', 'retry', 'processing')), false) OR COUNT(confirmation.quote_id) > 0 DESC, orders.order_number;
