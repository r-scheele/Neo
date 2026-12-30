-- neo:dialect=postgres
CREATE TABLE neo_notification_windows (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  route_id TEXT NOT NULL,
  route_binding TEXT NOT NULL,
  last_inbound_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (participant_id, route_id, route_binding)
);

CREATE TABLE neo_notification_preferences (
  participant_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  marketing_opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  paused_until TIMESTAMPTZ,
  timezone TEXT,
  delivery_preference TEXT NOT NULL DEFAULT 'all' CHECK (delivery_preference IN ('all', 'action_required', 'on_demand')),
  include_no_change BOOLEAN NOT NULL DEFAULT FALSE,
  quiet_from INTEGER NOT NULL DEFAULT 1200 CHECK (quiet_from BETWEEN 0 AND 1439),
  quiet_to INTEGER NOT NULL DEFAULT 480 CHECK (quiet_to BETWEEN 0 AND 1439),
  daily_cap INTEGER NOT NULL DEFAULT 3 CHECK (daily_cap BETWEEN 0 AND 100),
  digest_minute INTEGER NOT NULL DEFAULT 540 CHECK (digest_minute BETWEEN 0 AND 1439),
  weekly_day INTEGER NOT NULL DEFAULT 1 CHECK (weekly_day BETWEEN 0 AND 6)
);

-- Verified inbound facts waiting to be applied under the participant lock. A row is deleted once applied.
-- Message payloads are never parsed in SQL: customer text can hold characters that jsonb rejects.
CREATE TABLE neo_notification_ingress (
  inbox_event_id TEXT PRIMARY KEY REFERENCES inbox_events(id) ON DELETE CASCADE,
  receipt_order BIGINT NOT NULL,
  phone TEXT NOT NULL,
  route_id TEXT NOT NULL,
  route_binding TEXT NOT NULL,
  window_at TIMESTAMPTZ,
  command TEXT CHECK (command IN ('stop_all', 'stop_marketing', 'stop_purpose')),
  purpose TEXT,
  CHECK ((command IS NOT DISTINCT FROM 'stop_purpose') = (purpose IS NOT NULL))
);
CREATE INDEX idx_neo_notification_ingress_pending ON neo_notification_ingress (phone, receipt_order);

CREATE FUNCTION neo_notification_drop_erased_ingress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM neo_notification_ingress WHERE inbox_event_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER neo_notification_erased_ingress AFTER UPDATE OF payload_json, privacy_erased_at ON inbox_events
  FOR EACH ROW WHEN (NEW.payload_json = '{}' OR NEW.privacy_erased_at IS NOT NULL)
  EXECUTE FUNCTION neo_notification_drop_erased_ingress();

CREATE TABLE neo_notification_permissions (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('purpose', 'task')),
  scope_key TEXT NOT NULL,
  granted BOOLEAN NOT NULL DEFAULT FALSE,
  paused_until TIMESTAMPTZ,
  PRIMARY KEY (participant_id, scope, scope_key)
);

CREATE TABLE neo_notification_templates (
  provider TEXT NOT NULL,
  account_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  name TEXT NOT NULL,
  language TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  purpose TEXT NOT NULL,
  event_types JSONB NOT NULL CHECK (jsonb_typeof(event_types) = 'array' AND jsonb_array_length(event_types) > 0),
  category TEXT NOT NULL CHECK (category IN ('utility', 'marketing', 'authentication')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending', 'approved', 'rejected', 'paused', 'disabled', 'unavailable')),
  variables JSONB NOT NULL CHECK (jsonb_typeof(variables) = 'array'),
  quick_replies JSONB NOT NULL CHECK (jsonb_typeof(quick_replies) = 'array'),
  last_verified_at TIMESTAMPTZ,
  PRIMARY KEY (provider, account_id, environment, name, language, version)
);
CREATE INDEX idx_neo_notification_template_policy
  ON neo_notification_templates (provider, account_id, environment, purpose, language, status);

CREATE TABLE neo_notification_deliveries (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  route_id TEXT NOT NULL,
  period_scope TEXT,
  period_key DATE,
  period_ends_at TIMESTAMPTZ,
  outbox_id TEXT UNIQUE REFERENCES outbox_commands(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN
    ('queued', 'deferred', 'suppressed', 'held', 'accepted', 'delivered', 'read', 'failed', 'unknown')),
  reason_code TEXT,
  offer JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK ((period_key IS NULL) = (period_ends_at IS NULL) AND (period_key IS NULL) = (period_scope IS NULL)),
  UNIQUE (participant_id, period_scope, period_key)
);
CREATE INDEX idx_neo_notification_delivery_owner ON neo_notification_deliveries (participant_id, created_at DESC);

CREATE TABLE neo_notification_intents (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT,
  task_id TEXT,
  route_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  deduplication_key TEXT NOT NULL,
  supersede_key TEXT,
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('immediate', 'scheduled', 'daily_digest', 'weekly_digest')),
  expires_at TIMESTAMPTZ NOT NULL,
  digest_due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  ordinal BIGINT GENERATED ALWAYS AS IDENTITY,
  intent JSONB NOT NULL CHECK (jsonb_typeof(intent) = 'object'),
  delivery_id TEXT REFERENCES neo_notification_deliveries(id) ON DELETE SET NULL,
  suppressed_reason TEXT,
  seen_at TIMESTAMPTZ,
  UNIQUE (participant_id, deduplication_key)
);
CREATE INDEX idx_neo_notification_intent_delivery ON neo_notification_intents (delivery_id, ordinal);
CREATE INDEX idx_neo_notification_intent_sweep ON neo_notification_intents (digest_due_at, ordinal)
  WHERE delivery_id IS NULL AND suppressed_reason IS NULL AND digest_due_at IS NOT NULL;
CREATE INDEX idx_neo_notification_intent_expiry ON neo_notification_intents (expires_at)
  WHERE delivery_id IS NULL AND suppressed_reason IS NULL;
CREATE INDEX idx_neo_notification_intent_supersede
  ON neo_notification_intents (participant_id, purpose, supersede_key, ordinal DESC) WHERE supersede_key IS NOT NULL;

CREATE TABLE neo_notification_attempts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES neo_notification_deliveries(id) ON DELETE CASCADE,
  claim TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_id TEXT NOT NULL,
  address_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('in_session', 'template')),
  state TEXT NOT NULL CHECK (state IN ('started', 'accepted', 'delivered', 'read', 'failed', 'unknown', 'rejected')),
  provider_reference TEXT,
  estimated_minor INTEGER CHECK (estimated_minor >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  observed_minor INTEGER CHECK (observed_minor >= 0),
  started_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (delivery_id, claim),
  UNIQUE (provider, account_id, address_id, environment, provider_reference)
);
CREATE INDEX idx_neo_notification_attempt_rate ON neo_notification_attempts (started_at, delivery_id)
  WHERE state <> 'rejected';
-- neo:dialect=end
