-- neo:dialect=postgres
-- #976C: a match alert choice is held for approval like other request changes, so STOP can withdraw it.
ALTER TABLE neo_demand_reviews DROP CONSTRAINT neo_demand_reviews_action_check;
ALTER TABLE neo_demand_reviews ADD CONSTRAINT neo_demand_reviews_action_check
  CHECK (action IN ('confirm', 'replace', 'incomplete', 'pause', 'resume', 'cancel', 'fulfil', 'alerts'));

-- Saved search alerts. send_binding is the sending route, fixed when the alert is queued. send_started_at is set
-- before the provider is called and send_token names that one attempt. Only a signature-checked provider receipt
-- for that token clears them, so no replay or reclaimed lease can resend an alert whose outcome is unknown.
ALTER TABLE buyer_notification_deliveries ADD COLUMN send_binding TEXT;
ALTER TABLE buyer_notification_deliveries ADD COLUMN send_started_at TEXT;
ALTER TABLE buyer_notification_deliveries ADD COLUMN send_token TEXT;
CREATE UNIQUE INDEX buyer_notification_deliveries_send_token ON buyer_notification_deliveries (send_token);
-- Earlier saved search attempts left no proof either way.
UPDATE buyer_notification_deliveries delivery SET send_started_at = delivery.updated_at
  FROM outbox_commands command WHERE command.id = delivery.outbox_command_id AND delivery.trigger_type <> 'quote_expiry'
    AND (command.attempts > 0 OR delivery.status IN ('reconciling', 'failed'));
-- neo:dialect=end
