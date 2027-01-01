-- Homes alerts now obey a stop by the order messages were received. STOP and "stop promotions" kept no such order for
-- apartment alerts, so an earlier stop counts as received now: alerts agreed to before this need a new agreement.
INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, granted, stopped_receipt_order)
SELECT choice.participant_id, 'purpose', 'apartment_match_alerts', FALSE, (SELECT max(receipt_order) FROM inbox_events)
FROM neo_notification_preferences choice
WHERE choice.opted_out OR choice.opted_out_at IS NOT NULL
ON CONFLICT (participant_id, scope, scope_key) DO UPDATE SET stopped_receipt_order = EXCLUDED.stopped_receipt_order;

UPDATE neo_notification_permissions SET stopped_receipt_order = (SELECT max(receipt_order) FROM inbox_events)
WHERE scope = 'purpose' AND scope_key = 'apartment_match_alerts' AND NOT granted;
