CREATE TABLE homes_participants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  canonical_phone TEXT NOT NULL,
  source_channel TEXT NOT NULL CHECK (source_channel = 'whatsapp'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, canonical_phone),
  CHECK (tenant_id <> '' AND canonical_phone <> '')
);

CREATE TABLE homes_listings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  conversation_identity TEXT NOT NULL,
  source_route_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'review', 'published', 'expired', 'withdrawn', 'rejected')),
  apartment_type TEXT,
  rent_minor_units BIGINT,
  currency TEXT,
  rent_period TEXT CHECK (rent_period IS NULL OR rent_period IN ('monthly', 'annual')),
  fees_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  availability_date TEXT,
  latitude NUMERIC(9, 6),
  longitude NUMERIC(9, 6),
  location_source TEXT CHECK (location_source IS NULL OR location_source IN ('whatsapp_shared_location', 'whatsapp_pinned_location')),
  location_provenance_event_id TEXT,
  area_label TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  review_digest TEXT,
  expires_at TEXT,
  published_at TEXT,
  withdrawn_at TEXT,
  rejected_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, source_route_id, source_event_id),
  CHECK (tenant_id <> '' AND conversation_identity <> '' AND source_route_id <> ''),
  CHECK ((latitude IS NULL AND longitude IS NULL AND location_source IS NULL AND location_provenance_event_id IS NULL)
    OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND location_source IS NOT NULL AND location_provenance_event_id IS NOT NULL)),
  CHECK ((rent_minor_units IS NULL AND currency IS NULL AND rent_period IS NULL)
    OR (rent_minor_units > 0 AND currency = 'NGN' AND rent_period IS NOT NULL)),
  CHECK (version > 0)
);

CREATE UNIQUE INDEX idx_homes_listings_one_open_draft
  ON homes_listings(tenant_id, owner_participant_id, conversation_identity)
  WHERE status IN ('draft', 'review');
CREATE INDEX idx_homes_listings_owner_status
  ON homes_listings(tenant_id, owner_participant_id, status, updated_at, id);
CREATE INDEX idx_homes_listings_matchable
  ON homes_listings(tenant_id, status, availability_date, expires_at, id);

CREATE TABLE homes_listing_fees (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE CASCADE,
  owner_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units >= 0),
  currency TEXT NOT NULL CHECK (currency = 'NGN'),
  cadence TEXT NOT NULL CHECK (cadence IN ('one_time', 'monthly', 'annual')),
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, listing_id, label),
  UNIQUE(tenant_id, listing_id, source_event_id),
  CHECK (label <> '')
);

CREATE TABLE homes_listing_media (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE CASCADE,
  owner_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  classification TEXT NOT NULL CHECK (classification IN ('interior', 'walkthrough', 'exterior', 'surroundings')),
  media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'video')),
  status TEXT NOT NULL CHECK (status IN ('private_draft', 'approved', 'rejected', 'removed')),
  provider TEXT NOT NULL,
  provider_media_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  original_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5000000),
  content_sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  removed_at TEXT,
  UNIQUE(tenant_id, provider, provider_media_id),
  UNIQUE(tenant_id, listing_id, source_event_id),
  CHECK (provider <> '' AND provider_media_id <> '' AND content_sha256 <> '')
);

CREATE INDEX idx_homes_listing_media_scope
  ON homes_listing_media(tenant_id, listing_id, owner_participant_id, status, classification, id);

CREATE TABLE homes_listing_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  owner_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  listing_version INTEGER NOT NULL,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, listing_id, source_event_id, event_type),
  CHECK (actor_id <> '' AND event_type <> '' AND source_event_id <> '' AND trace_id <> ''),
  CHECK (listing_version > 0)
);

CREATE INDEX idx_homes_listing_events_scope
  ON homes_listing_events(tenant_id, listing_id, created_at, id);

CREATE TABLE homes_listing_reports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  reporter_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, listing_id, reporter_participant_id, source_event_id),
  CHECK (reason <> '')
);

-- Homes listing audit history is append-only.
-- neo:dialect=postgres
CREATE FUNCTION reject_homes_listing_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes listing events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_listing_events_no_update
BEFORE UPDATE OR DELETE ON homes_listing_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_listing_event_mutation();
-- neo:dialect=end
