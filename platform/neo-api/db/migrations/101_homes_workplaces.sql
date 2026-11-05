CREATE TABLE homes_workplaces (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE CASCADE,
  label TEXT,
  latitude NUMERIC(9, 6),
  longitude NUMERIC(9, 6),
  location_source TEXT CHECK (location_source IN ('place_search', 'manual', 'device')),
  version INTEGER NOT NULL CHECK (version > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id),
  CHECK (label IS NULL OR length(label) BETWEEN 1 AND 120),
  CHECK ((latitude IS NULL AND longitude IS NULL) OR
    (latitude IS NOT NULL AND longitude IS NOT NULL AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)),
  CHECK ((label IS NULL AND latitude IS NULL AND longitude IS NULL AND location_source IS NULL) OR
    (label IS NOT NULL AND location_source IS NOT NULL))
);

-- Keep retry receipts without retaining a deleted workplace or its coordinates.
CREATE TABLE homes_workplace_changes (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE CASCADE,
  source_event_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id, source_event_id)
);
