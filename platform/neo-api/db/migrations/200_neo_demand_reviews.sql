-- neo:dialect=postgres
-- #976A: a private proposal waiting for its owner's approval. Content is cleared once it is no longer pending.
CREATE TABLE neo_demand_reviews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_binding TEXT NOT NULL CHECK (length(route_binding) BETWEEN 1 AND 200),
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Absent only for a new want that cannot be saved yet.
  request_id TEXT REFERENCES neo_demand_requests(id) ON DELETE CASCADE,
  expected_version INTEGER CHECK (expected_version > 0),
  action TEXT NOT NULL CHECK (action IN ('confirm', 'replace', 'incomplete', 'pause', 'resume', 'cancel', 'fulfil')),
  proposal JSONB CHECK (jsonb_typeof(proposal) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'superseded', 'discarded')),
  consent_epoch INTEGER,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (action = 'incomplete' OR request_id IS NOT NULL),
  CHECK ((request_id IS NULL) = (expected_version IS NULL)),
  CHECK (status = 'pending' OR proposal IS NULL)
);
CREATE INDEX neo_demand_reviews_owner ON neo_demand_reviews (participant_id);
CREATE INDEX neo_demand_reviews_expiry ON neo_demand_reviews (expires_at);
CREATE UNIQUE INDEX neo_demand_reviews_pending ON neo_demand_reviews (participant_id, COALESCE(request_id, ''))
  WHERE status = 'pending';
CREATE INDEX neo_demand_reviews_request ON neo_demand_reviews (request_id);
-- neo:dialect=end
