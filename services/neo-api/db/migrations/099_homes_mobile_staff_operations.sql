-- Homes mobile staff operations: abuse report resolution audit and tenant launch controls

ALTER TABLE homes_listing_reports ADD COLUMN outcome_reason TEXT;
ALTER TABLE homes_listing_reports ADD COLUMN reviewed_by_user_id TEXT REFERENCES users(id);
ALTER TABLE homes_listing_reports ADD COLUMN reviewed_at TEXT;
ALTER TABLE homes_listing_reports ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE TABLE homes_staff_launch_controls (
  tenant_id TEXT PRIMARY KEY,
  homes_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  supply_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  demand_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  matching_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  urgency_access_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  inspection_hiring_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  closed_beta_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  open_beta_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_user_id TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL,
  CHECK (tenant_id <> ''),
  CHECK (
    homes_enabled = TRUE
    OR (
      supply_enabled = FALSE
      AND demand_enabled = FALSE
      AND matching_enabled = FALSE
      AND urgency_access_enabled = FALSE
      AND inspection_hiring_enabled = FALSE
      AND open_beta_enabled = FALSE
    )
  ),
  CHECK (matching_enabled = FALSE OR (supply_enabled = TRUE AND demand_enabled = TRUE)),
  CHECK (open_beta_enabled = FALSE OR closed_beta_enabled = TRUE)
);

CREATE TABLE homes_approved_testers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  added_by_user_id TEXT NOT NULL REFERENCES users(id),
  revoked_by_user_id TEXT REFERENCES users(id),
  revoke_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE(tenant_id, phone_number),
  CHECK (tenant_id <> '' AND phone_number <> '')
);

CREATE INDEX idx_homes_approved_testers_tenant_status
  ON homes_approved_testers(tenant_id, status, updated_at DESC, id);

CREATE TABLE homes_staff_action_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  actor_role TEXT NOT NULL,
  action_type TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  outcome TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, subject_type, subject_id, action_type, source_event_id),
  CHECK (tenant_id <> '' AND actor_user_id <> '' AND reason <> '' AND outcome <> '' AND source_event_id <> '' AND trace_id <> '')
);

CREATE INDEX idx_homes_staff_action_events_tenant_created
  ON homes_staff_action_events(tenant_id, created_at DESC, id);

-- neo:dialect=postgres
CREATE FUNCTION reject_homes_staff_action_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes staff action events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_staff_action_events_no_update
BEFORE UPDATE OR DELETE ON homes_staff_action_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_staff_action_event_mutation();
-- neo:dialect=end
