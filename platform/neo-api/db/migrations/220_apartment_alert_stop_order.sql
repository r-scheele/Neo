-- Homes alerts now obey "stop promotions", which until now turned the permission off without saving when. Count such a
-- stop as received with the newest message: alerts agreed to before this need a new agreement. Only permissions that are
-- already off change, and only this order. Safe to run again, which is needed after an older version has run: see "Homes
-- alerts and older versions" in docs/RUNBOOK.md.
UPDATE neo_notification_permissions SET stopped_receipt_order =
  GREATEST(stopped_receipt_order, (SELECT max(receipt_order) FROM inbox_events))
WHERE scope = 'purpose' AND scope_key = 'apartment_match_alerts' AND NOT granted;
