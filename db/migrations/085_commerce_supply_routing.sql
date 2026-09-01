CREATE TABLE commerce_demand_ledger_entries (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  raw_request TEXT NOT NULL,
  normalized_query TEXT NOT NULL,
  category TEXT,
  requirements_json TEXT NOT NULL,
  native_supply_available INTEGER NOT NULL CHECK (native_supply_available IN (0, 1)),
  external_supply_available INTEGER NOT NULL CHECK (external_supply_available IN (0, 1)),
  selected_provider_id TEXT,
  selected_offer_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('searched', 'options_shown', 'checkout_routed', 'unfulfilled', 'abandoned')),
  reason_unfulfilled TEXT,
  estimated_order_value INTEGER,
  currency TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_commerce_demand_ledger_buyer_created
  ON commerce_demand_ledger_entries(buyer_id, created_at, id);

CREATE INDEX idx_commerce_demand_ledger_opportunity
  ON commerce_demand_ledger_entries(category, external_supply_available, outcome, created_at, id);

CREATE TABLE commerce_provider_searches (
  id TEXT PRIMARY KEY,
  demand_ledger_entry_id TEXT NOT NULL REFERENCES commerce_demand_ledger_entries(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'empty', 'timed_out', 'failed', 'skipped', 'throttled')),
  result_count INTEGER NOT NULL CHECK (result_count >= 0),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0 AND attempt_count <= 3),
  cache_hit INTEGER NOT NULL CHECK (cache_hit IN (0, 1)),
  safe_error_code TEXT,
  searched_at TEXT NOT NULL
);

CREATE INDEX idx_commerce_provider_searches_provider_status
  ON commerce_provider_searches(provider_id, status, searched_at, id);

CREATE TABLE commerce_supply_offers (
  id TEXT PRIMARY KEY,
  demand_ledger_entry_id TEXT NOT NULL REFERENCES commerce_demand_ledger_entries(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  provider_label TEXT NOT NULL,
  external_product_id TEXT,
  canonical_key TEXT NOT NULL,
  title TEXT NOT NULL,
  attributes_json TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 0),
  currency TEXT NOT NULL,
  availability TEXT NOT NULL CHECK (availability IN ('in_stock', 'listed', 'unknown', 'unavailable')),
  availability_confidence REAL NOT NULL CHECK (availability_confidence >= 0 AND availability_confidence <= 1),
  match_confidence REAL NOT NULL CHECK (match_confidence >= 0 AND match_confidence <= 1),
  delivery_days_min INTEGER,
  delivery_days_max INTEGER,
  checkout_route_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  inventory_checked_at TEXT,
  price_checked_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((delivery_days_min IS NULL AND delivery_days_max IS NULL) OR (delivery_days_min >= 0 AND delivery_days_max >= delivery_days_min)),
  UNIQUE (demand_ledger_entry_id, provider_id, external_product_id)
);

CREATE INDEX idx_commerce_supply_offers_demand
  ON commerce_supply_offers(demand_ledger_entry_id, provider_id, expires_at, id);

CREATE TABLE commerce_external_checkout_events (
  id TEXT PRIMARY KEY,
  demand_ledger_entry_id TEXT NOT NULL REFERENCES commerce_demand_ledger_entries(id) ON DELETE CASCADE,
  supply_offer_id TEXT NOT NULL REFERENCES commerce_supply_offers(id) ON DELETE CASCADE,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('route_generated', 'clicked', 'expired')),
  destination_url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  clicked_at TEXT
);

CREATE INDEX idx_commerce_external_checkout_events_offer
  ON commerce_external_checkout_events(supply_offer_id, status, created_at, id);
