-- Read only. Refund and chargeback messages that failed for good: Neo changed nothing for them and told nobody.
-- An "opened" on an order that was being prepared or on its way is what the release before #906 does with every first chargeback.
-- With this release the payout, the refunds, the courier booking and the next step of the seller wait until the message is replayed. An older release goes on.
-- payout_now is what is stored. "pending" can be ready to pay: Neo looks again when the seller opens the payout page.
-- One line per message. The last column says what a replay does (npm run queue:ops -- replay-inbox <inbox_event_id> --actor=<id>).
SELECT event.id AS inbox_event_id, event.created_at, event.payload_json::jsonb ->> 'status' AS reported, ((event.payload_json::jsonb ->> 'amount')::bigint / 100.0)::numeric(14,2) AS amount,
       event.payload_json::jsonb ->> 'providerCaseReference' AS case_reference, orders.order_number, orders.status AS order_now, payments.status AS payment_now,
       known.result AS result_since, known.is_on_hold, payout.status AS payout_now, payout.has_left AS payout_may_have_left, (payout.amount / 100.0)::numeric(14,2) AS payout_amount, known.refund AS refund_now,
       (COALESCE(debt.amount, 0) / 100.0)::numeric(14,2) AS seller_owes_in_all, event.error_message,
       CASE
         WHEN payments.id IS NULL THEN 'Neo does not have this payment. Look it up at the provider.'
         WHEN event.payload_json::jsonb ->> 'status' <> 'opened' THEN 'Not an opening. Compare it with the provider first. If the opening of this case is in this list, replay that one before it.'
         WHEN known.is_on_hold THEN 'This case is on hold already. Replay it too: it changes nothing, and without it the payment stays blocked after the case.'
         WHEN known.result IS NOT NULL THEN 'The result is counted already. Replay it: it holds nothing, and without it the payment stays blocked.'
         WHEN payout.status = 'paid' OR payout.has_left THEN 'Check the case at the provider. A replay opens it, but the payout has left or may have left: a loss becomes a debt of the seller.'
         ELSE 'Check at the provider that the case is still open, then replay. The payout is on hold after that.'
       END AS next_step
FROM inbox_events event
LEFT JOIN payments ON payments.provider = event.provider AND payments.provider_reference = event.payload_json::jsonb ->> 'providerReference'
LEFT JOIN orders ON orders.id = payments.order_id
LEFT JOIN LATERAL (SELECT status, amount, EXISTS (SELECT 1 FROM payout_transfer_attempts WHERE payout_id = payouts.id AND (started_at IS NOT NULL OR status IN ('processing', 'reconciling', 'paid')) AND status NOT IN ('failed', 'cancelled')) AS has_left
  FROM payouts WHERE order_id = orders.id AND recipient_type = 'merchant' ORDER BY created_at DESC, id DESC LIMIT 1) payout ON true
LEFT JOIN settlement_negative_balances debt ON debt.owner_type = 'merchant' AND debt.owner_id = orders.merchant_id AND debt.currency = payments.currency
LEFT JOIN LATERAL (
  SELECT (SELECT provider_status FROM payment_adjustment_evidence WHERE payment_id = payments.id AND provider_case_reference = event.payload_json::jsonb ->> 'providerCaseReference'
            AND outcome = 'applied' AND provider_status IN ('won', 'lost') ORDER BY created_at DESC LIMIT 1) AS result,
         (SELECT status FROM payment_adjustment_attempts WHERE payment_id = payments.id ORDER BY created_at DESC, id DESC LIMIT 1) AS refund,
         EXISTS (SELECT 1 FROM settlement_reserve_lots WHERE payment_id = payments.id AND status = 'active' AND (provider_case_reference = event.payload_json::jsonb ->> 'providerCaseReference'
            OR starts_with(provider_case_reference, (event.payload_json::jsonb ->> 'providerCaseReference') || ':payment:' || payments.id || ':'))) AS is_on_hold
) known ON true
WHERE event.event_type = 'payment_adjustment_callback' AND event.status = 'dead_letter' AND event.privacy_erased_at IS NULL
ORDER BY event.created_at;
