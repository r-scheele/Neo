CREATE TABLE commerce_retention_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL CHECK (event_version > 0),
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  merchant_id TEXT REFERENCES merchants(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  cart_id TEXT REFERENCES carts(id) ON DELETE SET NULL,
  intent_id TEXT,
  properties_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_retention_events_actor_occurred
  ON commerce_retention_events(actor_user_id, occurred_at, id);

CREATE INDEX idx_retention_events_merchant_occurred
  ON commerce_retention_events(merchant_id, occurred_at, id);

CREATE INDEX idx_retention_events_order
  ON commerce_retention_events(order_id, occurred_at, id);

-- neo:dialect=postgres
CREATE OR REPLACE FUNCTION reject_commerce_retention_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND (to_jsonb(NEW) - ARRAY['actor_user_id', 'merchant_id', 'order_id', 'cart_id', 'intent_id'])
      = (to_jsonb(OLD) - ARRAY['actor_user_id', 'merchant_id', 'order_id', 'cart_id', 'intent_id'])
    AND (NEW.actor_user_id IS NULL OR NEW.actor_user_id = OLD.actor_user_id)
    AND (NEW.merchant_id IS NULL OR NEW.merchant_id = OLD.merchant_id)
    AND (NEW.order_id IS NULL OR NEW.order_id = OLD.order_id)
    AND (NEW.cart_id IS NULL OR NEW.cart_id = OLD.cart_id)
    AND (NEW.intent_id IS NULL OR NEW.intent_id = OLD.intent_id)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'commerce_retention_events is append-only';
END;
$$;

CREATE TRIGGER commerce_retention_events_append_only
BEFORE UPDATE OR DELETE ON commerce_retention_events
FOR EACH ROW EXECUTE FUNCTION reject_commerce_retention_event_mutation();
-- neo:dialect=end

CREATE TABLE support_case_subjects (
  id TEXT PRIMARY KEY,
  support_case_id TEXT NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES users(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  request_type TEXT NOT NULL CHECK (request_type IN ('change_address', 'reschedule_delivery', 'report_delay', 'return_help')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE UNIQUE INDEX idx_support_subjects_one_pending_request
  ON support_case_subjects(requester_user_id, order_id, request_type)
  WHERE status = 'pending';

CREATE INDEX idx_support_subjects_case
  ON support_case_subjects(support_case_id, status, created_at, id);

CREATE INDEX idx_support_subjects_order
  ON support_case_subjects(order_id, status, created_at, id);

-- neo:dialect=postgres
ALTER TABLE chat_sessions ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v21';
ALTER TABLE conversation_replay_envelopes ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v21';
-- neo:dialect=end
