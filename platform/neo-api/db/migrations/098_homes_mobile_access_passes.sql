-- Neo Homes mobile access passes (MV-06 mobile slice).
--
-- Prices live beside the versioned access products, checkout sessions own the
-- money state, and every signed provider callback is kept in an immutable
-- ledger so duplicates, timeouts and reversals reconcile against one record.

CREATE TABLE homes_access_offer_prices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  product_id TEXT NOT NULL REFERENCES homes_access_products(id) ON DELETE RESTRICT,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units > 0),
  currency TEXT NOT NULL CHECK (currency <> ''),
  title TEXT NOT NULL CHECK (title <> ''),
  summary TEXT NOT NULL CHECK (summary <> ''),
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, product_id)
);

CREATE INDEX idx_homes_access_offer_prices_tenant
  ON homes_access_offer_prices(tenant_id, status, sort_order, id);

CREATE TABLE homes_access_checkouts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  offer_price_id TEXT NOT NULL REFERENCES homes_access_offer_prices(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES homes_access_products(id) ON DELETE RESTRICT,
  product_version INTEGER NOT NULL CHECK (product_version > 0),
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units > 0),
  currency TEXT NOT NULL CHECK (currency <> ''),
  status TEXT NOT NULL CHECK (status IN ('pending', 'awaiting_payment', 'paid', 'active', 'failed', 'expired', 'refunded')),
  provider TEXT,
  provider_reference_hash TEXT,
  provider_checkout_url TEXT,
  payment_evidence_id TEXT REFERENCES homes_access_payment_evidence(id) ON DELETE RESTRICT,
  grant_id TEXT REFERENCES homes_access_grants(id) ON DELETE RESTRICT,
  failure_code TEXT,
  expires_at TEXT NOT NULL,
  paid_at TEXT,
  activated_at TEXT,
  refunded_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Delayed provider confirmations must remain recordable after an unpaid retry.
CREATE UNIQUE INDEX idx_homes_access_checkout_one_open
  ON homes_access_checkouts(tenant_id, participant_id, offer_price_id)
  WHERE status IN ('pending', 'awaiting_payment');
CREATE INDEX idx_homes_access_checkout_participant
  ON homes_access_checkouts(tenant_id, participant_id, created_at, id);

CREATE TABLE homes_access_checkout_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  checkout_id TEXT NOT NULL REFERENCES homes_access_checkouts(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL,
  provider_event_id_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount_minor_units BIGINT,
  currency TEXT,
  occurred_at TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, provider, provider_event_id_hash)
);

CREATE INDEX idx_homes_access_checkout_events_checkout
  ON homes_access_checkout_events(tenant_id, checkout_id, created_at, id);

-- neo:dialect=postgres
CREATE OR REPLACE FUNCTION reject_homes_access_checkout_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes access checkout events are immutable.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS homes_access_checkout_events_no_update ON homes_access_checkout_events;

CREATE TRIGGER homes_access_checkout_events_no_update
BEFORE UPDATE OR DELETE ON homes_access_checkout_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_access_checkout_event_mutation();
-- neo:dialect=end
