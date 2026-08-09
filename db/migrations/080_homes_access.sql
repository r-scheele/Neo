CREATE TABLE homes_access_products (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT NOT NULL,
  version INTEGER NOT NULL,
  duration_hours INTEGER NOT NULL CHECK (duration_hours > 0 AND duration_hours <= 22320),
  benefits_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, code, version),
  CHECK (code <> '' AND version > 0)
);

CREATE TABLE homes_access_payment_evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL,
  provider_reference_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'reversed')),
  amount_minor_units BIGINT,
  currency TEXT,
  observed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, provider, provider_reference_hash),
  CHECK ((amount_minor_units IS NULL AND currency IS NULL) OR (amount_minor_units >= 0 AND currency <> ''))
);

CREATE TABLE homes_access_grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES homes_access_products(id) ON DELETE RESTRICT,
  product_version INTEGER NOT NULL,
  benefits_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('operations', 'promotion', 'payment_evidence')),
  payment_evidence_id TEXT REFERENCES homes_access_payment_evidence(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'active', 'expired', 'revoked')),
  version INTEGER NOT NULL DEFAULT 1,
  review_digest TEXT NOT NULL,
  starts_at TEXT,
  expires_at TEXT,
  activated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, participant_id, product_id, product_version, source, review_digest),
  CHECK (version > 0)
);

CREATE INDEX idx_homes_access_grants_participant ON homes_access_grants(tenant_id, participant_id, status, expires_at, id);

CREATE TABLE homes_access_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES homes_access_grants(id) ON DELETE RESTRICT,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  grant_version INTEGER NOT NULL,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, grant_id, source_event_id, event_type)
);

-- neo:dialect=postgres
CREATE FUNCTION reject_homes_access_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes access events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_access_events_no_update
BEFORE UPDATE OR DELETE ON homes_access_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_access_event_mutation();
-- neo:dialect=end
