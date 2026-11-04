CREATE TABLE homes_search_subscriptions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  conversation_identity TEXT NOT NULL,
  source_route_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused', 'expired', 'deleted')),
  apartment_type TEXT,
  area_label TEXT,
  reference_latitude NUMERIC(9, 6),
  reference_longitude NUMERIC(9, 6),
  reference_location_source TEXT CHECK (reference_location_source IS NULL OR reference_location_source IN ('whatsapp_shared_location', 'whatsapp_pinned_location')),
  reference_location_event_id TEXT,
  max_rent_minor_units BIGINT,
  currency TEXT,
  max_rent_period TEXT CHECK (max_rent_period IS NULL OR max_rent_period IN ('monthly', 'annual')),
  fee_treatment TEXT CHECK (fee_treatment IS NULL OR fee_treatment IN ('rent_only', 'rent_plus_disclosed_fees')),
  move_in_start TEXT,
  move_in_end TEXT,
  max_distance_km NUMERIC(7, 2),
  desired_travel_minutes INTEGER,
  travel_mode TEXT CHECK (travel_mode IS NULL OR travel_mode IN ('driving', 'walking', 'transit')),
  mobility_preference_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  notification_preference TEXT CHECK (notification_preference IS NULL OR notification_preference IN ('standard', 'instant')),
  notification_consent BOOLEAN NOT NULL DEFAULT FALSE,
  notification_consent_at TEXT,
  notification_consent_event_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  review_digest TEXT,
  activated_at TEXT,
  paused_at TEXT,
  expires_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, source_route_id, source_event_id),
  CHECK (version > 0),
  CHECK ((reference_latitude IS NULL AND reference_longitude IS NULL AND reference_location_source IS NULL AND reference_location_event_id IS NULL)
    OR (reference_latitude BETWEEN -90 AND 90 AND reference_longitude BETWEEN -180 AND 180 AND reference_location_source IS NOT NULL AND reference_location_event_id IS NOT NULL)),
  CHECK ((max_rent_minor_units IS NULL AND currency IS NULL AND max_rent_period IS NULL) OR (max_rent_minor_units > 0 AND currency = 'NGN' AND max_rent_period IS NOT NULL)),
  CHECK ((desired_travel_minutes IS NULL AND travel_mode IS NULL) OR (desired_travel_minutes > 0 AND travel_mode IS NOT NULL)),
  CHECK ((notification_consent = FALSE AND notification_consent_at IS NULL AND notification_consent_event_id IS NULL)
    OR (notification_consent = TRUE AND notification_consent_at IS NOT NULL AND notification_consent_event_id IS NOT NULL))
);

CREATE UNIQUE INDEX idx_homes_search_one_draft
  ON homes_search_subscriptions(tenant_id, participant_id, conversation_identity)
  WHERE status = 'draft';
CREATE INDEX idx_homes_search_owner_status
  ON homes_search_subscriptions(tenant_id, participant_id, status, updated_at, id);
CREATE INDEX idx_homes_search_matchable
  ON homes_search_subscriptions(tenant_id, status, notification_consent, expires_at, id);

CREATE TABLE homes_search_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES homes_search_subscriptions(id) ON DELETE RESTRICT,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  subscription_version INTEGER NOT NULL,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, subscription_id, source_event_id, event_type),
  CHECK (actor_id <> '' AND event_type <> '' AND source_event_id <> '' AND trace_id <> '' AND subscription_version > 0)
);

CREATE INDEX idx_homes_search_events_scope
  ON homes_search_events(tenant_id, subscription_id, created_at, id);

-- neo:dialect=postgres
CREATE FUNCTION reject_homes_search_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes search events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_search_events_no_update
BEFORE UPDATE OR DELETE ON homes_search_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_search_event_mutation();
-- neo:dialect=end
