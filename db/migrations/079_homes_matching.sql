CREATE TABLE homes_travel_evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  subscription_id TEXT NOT NULL REFERENCES homes_search_subscriptions(id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('provider_route_time')),
  provider TEXT NOT NULL,
  travel_mode TEXT NOT NULL CHECK (travel_mode IN ('driving', 'walking', 'transit')),
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  observed_at TEXT NOT NULL,
  fresh_until TEXT NOT NULL,
  provider_reference_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, listing_id, subscription_id, provider, travel_mode, observed_at),
  CHECK (provider <> '' AND provider_reference_hash <> '')
);

CREATE TABLE homes_matches (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  listing_version INTEGER NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES homes_search_subscriptions(id) ON DELETE CASCADE,
  subscription_version INTEGER NOT NULL,
  seeker_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  lister_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('eligible', 'interested', 'declined', 'introduced', 'stale', 'expired')),
  eligibility_digest TEXT NOT NULL,
  reason_json TEXT NOT NULL,
  annual_total_minor_units BIGINT NOT NULL,
  distance_km NUMERIC(8, 3),
  distance_evidence_type TEXT CHECK (distance_evidence_type IS NULL OR distance_evidence_type = 'great_circle'),
  travel_evidence_id TEXT REFERENCES homes_travel_evidence(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, listing_id, listing_version, subscription_id, subscription_version),
  CHECK (listing_version > 0 AND subscription_version > 0 AND eligibility_digest <> '')
);

CREATE INDEX idx_homes_matches_subscription ON homes_matches(tenant_id, subscription_id, status, created_at, id);
CREATE INDEX idx_homes_matches_listing ON homes_matches(tenant_id, listing_id, status, created_at, id);

CREATE TABLE homes_match_alerts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  match_id TEXT NOT NULL REFERENCES homes_matches(id) ON DELETE RESTRICT,
  recipient_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  route_id TEXT NOT NULL,
  conversation_identity TEXT NOT NULL,
  eligibility_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'reconciling', 'failed', 'suppressed')),
  idempotency_key TEXT NOT NULL UNIQUE,
  outbox_command_id TEXT,
  provider_reference_hash TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE(tenant_id, match_id, recipient_participant_id, eligibility_digest)
);

CREATE TABLE homes_interests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  match_id TEXT NOT NULL REFERENCES homes_matches(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  listing_version INTEGER NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES homes_search_subscriptions(id) ON DELETE RESTRICT,
  subscription_version INTEGER NOT NULL,
  seeker_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('review', 'expressed', 'withdrawn', 'declined', 'expired')),
  review_digest TEXT NOT NULL,
  expressed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, match_id, seeker_participant_id)
);

CREATE TABLE homes_introduction_consents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  match_id TEXT NOT NULL REFERENCES homes_matches(id) ON DELETE RESTRICT,
  interest_id TEXT NOT NULL REFERENCES homes_interests(id) ON DELETE RESTRICT,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  party TEXT NOT NULL CHECK (party IN ('seeker', 'lister')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'consented', 'declined', 'expired')),
  match_digest TEXT NOT NULL,
  consented_at TEXT,
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, match_id, party)
);

CREATE TABLE homes_introductions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  match_id TEXT NOT NULL REFERENCES homes_matches(id) ON DELETE RESTRICT,
  interest_id TEXT NOT NULL REFERENCES homes_interests(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  subscription_id TEXT NOT NULL REFERENCES homes_search_subscriptions(id) ON DELETE RESTRICT,
  seeker_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  lister_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status = 'introduced'),
  introduction_digest TEXT NOT NULL,
  introduced_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, match_id),
  UNIQUE(tenant_id, introduction_digest)
);

CREATE TABLE homes_connection_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('match', 'alert', 'interest', 'consent', 'introduction')),
  subject_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, subject_type, subject_id, source_event_id, event_type)
);

CREATE INDEX idx_homes_connection_events_subject ON homes_connection_events(tenant_id, subject_type, subject_id, created_at, id);

-- neo:dialect=postgres
CREATE FUNCTION reject_homes_connection_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes connection events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_connection_events_no_update
BEFORE UPDATE OR DELETE ON homes_connection_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_connection_event_mutation();
-- neo:dialect=end
