-- #955: what a participant wants to buy, kept before any matching supply exists. Private to its owner.
CREATE TABLE neo_demand_requests (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- What is wanted, without price or notification choices. One open request per want.
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  state TEXT NOT NULL CHECK (state IN ('draft', 'active', 'paused', 'cancelled', 'fulfilled', 'expired')),
  requirements JSONB NOT NULL CHECK (jsonb_typeof(requirements) = 'object'),
  version INTEGER NOT NULL CHECK (version > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX neo_demand_requests_owner ON neo_demand_requests (participant_id);
-- Every event that asked for a request, including one answered with an existing request, so that
-- delivering it again after a cancel or an edit creates nothing.
CREATE TABLE neo_demand_request_sources (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
  request_id TEXT NOT NULL REFERENCES neo_demand_requests(id) ON DELETE CASCADE,
  PRIMARY KEY (participant_id, source_key)
);
CREATE INDEX neo_demand_request_sources_request ON neo_demand_request_sources (request_id);
CREATE UNIQUE INDEX neo_demand_requests_open ON neo_demand_requests (participant_id, fingerprint)
  WHERE state IN ('draft', 'active', 'paused');
CREATE INDEX neo_demand_requests_active ON neo_demand_requests (id) WHERE state = 'active';
