CREATE TABLE buyer_saved_intents (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  intent_type TEXT NOT NULL CHECK (intent_type IN ('product', 'search', 'cart')),
  label TEXT NOT NULL,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  product_variant_id TEXT REFERENCES product_variants(id) ON DELETE SET NULL,
  cart_id TEXT REFERENCES carts(id) ON DELETE SET NULL,
  normalized_query TEXT,
  constraints_json TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
  source_channel TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  removed_at TEXT
);

CREATE INDEX idx_saved_intents_buyer_active
  ON buyer_saved_intents(buyer_id, status, updated_at, id);

CREATE INDEX idx_saved_intents_variant_active
  ON buyer_saved_intents(product_variant_id, status, updated_at, id);

CREATE TABLE buyer_notification_consents (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('restock_alert', 'price_alert', 'checkout_reminder', 'saved_search_match')),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp')),
  status TEXT NOT NULL CHECK (status IN ('granted', 'withdrawn')),
  quiet_hours_start TEXT NOT NULL,
  quiet_hours_end TEXT NOT NULL,
  timezone TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_version TEXT NOT NULL,
  granted_at TEXT,
  withdrawn_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (buyer_id, purpose, channel)
);

CREATE INDEX idx_notification_consents_buyer
  ON buyer_notification_consents(buyer_id, status, purpose);

CREATE TABLE buyer_notification_deliveries (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  saved_intent_id TEXT REFERENCES buyer_saved_intents(id) ON DELETE CASCADE,
  consent_id TEXT NOT NULL REFERENCES buyer_notification_consents(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('restock', 'price', 'quote_expiry', 'seller_added_item')),
  trigger_reference TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp')),
  template_name TEXT NOT NULL,
  template_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'queued', 'delivered', 'failed', 'reconciling', 'cancelled')),
  scheduled_for TEXT NOT NULL,
  outbox_command_id TEXT REFERENCES outbox_commands(id) ON DELETE SET NULL,
  provider_reference TEXT,
  outcome_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_notification_deliveries_buyer_created
  ON buyer_notification_deliveries(buyer_id, created_at, id);

CREATE INDEX idx_notification_deliveries_intent_created
  ON buyer_notification_deliveries(saved_intent_id, created_at, id);

-- neo:dialect=postgres
CREATE OR REPLACE FUNCTION synchronize_retention_notification_outcome()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.aggregate_type <> 'retention_notification' OR NEW.command_type <> 'whatsapp_send' THEN
    RETURN NEW;
  END IF;

  UPDATE buyer_notification_deliveries
  SET status = CASE NEW.status
      WHEN 'completed' THEN 'delivered'
      WHEN 'reconciling' THEN 'reconciling'
      WHEN 'dead_letter' THEN 'failed'
      WHEN 'cancelled' THEN 'cancelled'
      ELSE status
    END,
    provider_reference = COALESCE(NEW.provider_reference, provider_reference),
    outcome_json = json_build_object(
      'outboxStatus', NEW.status,
      'reconciliationStatus', NEW.reconciliation_status,
      'errorType', NEW.error_type,
      'errorMessage', NEW.error_message
    )::text,
    updated_at = NEW.updated_at
  WHERE outbox_command_id = NEW.id
    AND NEW.status IN ('completed', 'reconciling', 'dead_letter', 'cancelled');
  RETURN NEW;
END;
$$;

CREATE TRIGGER retention_notification_outbox_outcome
AFTER UPDATE OF status, reconciliation_status, provider_reference, error_type, error_message
ON outbox_commands
FOR EACH ROW EXECUTE FUNCTION synchronize_retention_notification_outcome();
-- neo:dialect=end
