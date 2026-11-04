CREATE TABLE merchant_system_connections (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  authorized_by_user_id TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL,
  external_account_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'connected', 'disconnected', 'revoked', 'failed')),
  provider_state TEXT NOT NULL CHECK (provider_state IN ('test', 'sandbox', 'live', 'disabled')),
  capabilities_json TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  credential_version TEXT NOT NULL,
  credential_secret_ref TEXT,
  reads_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  writes_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  sync_cursor TEXT,
  last_successful_sync_at TEXT,
  connected_at TEXT,
  revoked_at TEXT,
  failed_at TEXT,
  recovered_at TEXT,
  last_failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (merchant_id, provider_id),
  UNIQUE (provider_id, external_account_id)
);

CREATE INDEX idx_merchant_system_connections_status
  ON merchant_system_connections(provider_id, provider_state, status, updated_at);

CREATE TABLE merchant_system_product_projections (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  neo_product_id TEXT NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
  external_product_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  availability TEXT NOT NULL CHECK (availability IN ('available', 'unavailable', 'unpublished')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, external_product_id)
);

CREATE INDEX idx_merchant_system_product_projection_freshness
  ON merchant_system_product_projections(connection_id, availability, fresh_until, observed_at);

CREATE TABLE merchant_system_variant_projections (
  id TEXT PRIMARY KEY,
  product_projection_id TEXT NOT NULL REFERENCES merchant_system_product_projections(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  neo_variant_id TEXT NOT NULL UNIQUE REFERENCES product_variants(id) ON DELETE CASCADE,
  external_product_id TEXT NOT NULL,
  external_variant_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  availability TEXT NOT NULL CHECK (availability IN ('available', 'unavailable', 'unpublished')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, external_variant_id)
);

CREATE INDEX idx_merchant_system_variant_projection_freshness
  ON merchant_system_variant_projections(connection_id, availability, fresh_until, observed_at);

CREATE TABLE merchant_system_customer_projections (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  external_customer_id TEXT NOT NULL,
  neo_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  contact_digest TEXT,
  observed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, external_customer_id)
);

CREATE INDEX idx_merchant_system_customer_projection_user
  ON merchant_system_customer_projections(merchant_id, neo_user_id, fresh_until);

CREATE TABLE merchant_system_order_projections (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  external_order_id TEXT NOT NULL,
  external_customer_id TEXT,
  order_status TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  total_minor INTEGER NOT NULL CHECK (total_minor >= 0),
  currency TEXT NOT NULL,
  items_json TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, external_order_id)
);

CREATE INDEX idx_merchant_system_order_projection_status
  ON merchant_system_order_projections(connection_id, payment_status, observed_at, external_order_id);

CREATE TABLE merchant_system_pending_actions (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  action_type TEXT NOT NULL CHECK (action_type IN ('orders.create', 'payment_reminders.send')),
  state TEXT NOT NULL CHECK (state IN (
    'awaiting_confirmation', 'executing', 'reconciling', 'completed', 'cancelled', 'stale', 'unsupported', 'failed'
  )),
  canonical_payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  external_reference TEXT,
  result_json TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT,
  completed_at TEXT
);

CREATE INDEX idx_merchant_system_pending_actions_subject
  ON merchant_system_pending_actions(merchant_id, actor_user_id, action_type, state, created_at);

CREATE TABLE merchant_system_action_deliveries (
  id TEXT PRIMARY KEY,
  pending_action_id TEXT NOT NULL REFERENCES merchant_system_pending_actions(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES merchant_system_connections(id) ON DELETE CASCADE,
  external_subject_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  external_reference TEXT,
  state TEXT NOT NULL CHECK (state IN ('reconciling', 'completed', 'failed')),
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (pending_action_id, external_subject_id)
);

CREATE INDEX idx_merchant_system_action_deliveries_state
  ON merchant_system_action_deliveries(connection_id, state, updated_at);
