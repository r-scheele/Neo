-- Mobile listing lane: the lister role behind a canonical Homes listing.
-- The listing itself stays in the shared homes_listings table so WhatsApp and
-- the mobile app read and write exactly the same record.
CREATE TABLE homes_mobile_listing_profiles (
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE CASCADE,
  owner_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  lister_role TEXT NOT NULL CHECK (lister_role IN ('moving_out', 'agent')),
  agency_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, listing_id),
  CHECK (agency_name IS NULL OR (lister_role = 'agent' AND length(agency_name) > 0))
);

CREATE INDEX idx_homes_mobile_listing_profiles_owner
  ON homes_mobile_listing_profiles(tenant_id, owner_participant_id, updated_at);
