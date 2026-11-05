-- Homes inspection agents, listing trust, and verification evidence.
-- Every table is tenant scoped and owner scoped. Nothing here stores a
-- sensitive identifier: an agent keeps a staff approval reference, never a
-- document number, and evidence points at the private listing media rows.

CREATE TABLE homes_inspection_agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'retired')),
  city TEXT NOT NULL,
  service_area TEXT NOT NULL,
  services TEXT NOT NULL,
  languages TEXT NOT NULL DEFAULT '[]',
  inspection_fee_minor_units BIGINT NOT NULL CHECK (inspection_fee_minor_units >= 0),
  currency TEXT NOT NULL CHECK (currency = 'NGN'),
  fee_cadence TEXT NOT NULL CHECK (fee_cadence IN ('per_inspection', 'per_visit')),
  cancellation_window_hours INTEGER NOT NULL CHECK (cancellation_window_hours >= 0),
  cancellation_fee_minor_units BIGINT NOT NULL DEFAULT 0 CHECK (cancellation_fee_minor_units >= 0),
  scope_summary TEXT NOT NULL,
  approval_reference TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  approval_expires_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, participant_id),
  CHECK (tenant_id <> '' AND display_name <> '' AND city <> '' AND service_area <> '' AND scope_summary <> '' AND approval_reference <> ''),
  CHECK (version > 0 AND cancellation_window_hours >= 0)
);

CREATE INDEX idx_homes_inspection_agents_active
  ON homes_inspection_agents(tenant_id, status, city, id);

CREATE TABLE homes_inspection_agent_slots (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES homes_inspection_agents(id) ON DELETE CASCADE,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'held', 'booked', 'cancelled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, agent_id, starts_at),
  CHECK (starts_at <> '' AND ends_at > starts_at AND version > 0)
);

CREATE INDEX idx_homes_inspection_agent_slots_open
  ON homes_inspection_agent_slots(tenant_id, agent_id, status, starts_at, id);

CREATE TABLE homes_inspection_requests (
  id TEXT PRIMARY KEY,
  listing_version INTEGER NOT NULL CHECK (listing_version > 0),
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  requester_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  agent_id TEXT REFERENCES homes_inspection_agents(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('pending_assignment', 'awaiting_confirmation', 'confirmed', 'in_progress', 'completed', 'cancelled', 'expired', 'disputed')),
  scope TEXT NOT NULL,
  note TEXT,
  quote_fee_minor_units BIGINT,
  currency TEXT,
  quote_scope TEXT,
  quote_cancellation_window_hours INTEGER,
  quote_cancellation_fee_minor_units BIGINT,
  quote_version INTEGER NOT NULL DEFAULT 1,
  quote_expires_at TEXT,
  chosen_slot_id TEXT REFERENCES homes_inspection_agent_slots(id) ON DELETE RESTRICT,
  source_event_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, requester_participant_id, source_event_id),
  CHECK (tenant_id <> '' AND scope <> '' AND version > 0 AND quote_version > 0 AND source_event_id <> ''),
  CHECK (quote_fee_minor_units IS NULL OR (quote_fee_minor_units >= 0 AND currency = 'NGN'))
);

CREATE INDEX idx_homes_inspection_requests_requester
  ON homes_inspection_requests(tenant_id, requester_participant_id, status, created_at, id);
CREATE INDEX idx_homes_inspection_requests_listing
  ON homes_inspection_requests(tenant_id, listing_id, status, created_at, id);
CREATE INDEX idx_homes_inspection_requests_agent
  ON homes_inspection_requests(tenant_id, agent_id, status, created_at, id);

CREATE TABLE homes_inspection_bookings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES homes_inspection_requests(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES homes_inspection_agents(id) ON DELETE RESTRICT,
  slot_id TEXT NOT NULL REFERENCES homes_inspection_agent_slots(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  requester_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'rescheduled', 'in_progress', 'completed', 'cancelled', 'disputed')),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  fee_minor_units BIGINT NOT NULL CHECK (fee_minor_units >= 0),
  currency TEXT NOT NULL CHECK (currency = 'NGN'),
  cancellation_window_hours INTEGER NOT NULL CHECK (cancellation_window_hours >= 0),
  cancellation_fee_minor_units BIGINT NOT NULL DEFAULT 0 CHECK (cancellation_fee_minor_units >= 0),
  scope TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  listing_version INTEGER NOT NULL CHECK (listing_version > 0),
  cancelled_at TEXT,
  cancellation_reason TEXT,
  cancellation_fee_applied_minor_units BIGINT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, request_id),
  CHECK (scope <> '' AND version > 0 AND ends_at > starts_at)
);

CREATE INDEX idx_homes_inspection_bookings_agent
  ON homes_inspection_bookings(tenant_id, agent_id, status, starts_at, id);
CREATE INDEX idx_homes_inspection_bookings_requester
  ON homes_inspection_bookings(tenant_id, requester_participant_id, status, created_at, id);

CREATE TABLE homes_inspection_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES homes_inspection_requests(id) ON DELETE RESTRICT,
  booking_id TEXT REFERENCES homes_inspection_bookings(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  actor_participant_id TEXT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('requester', 'inspection_agent', 'staff_operations', 'system')),
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  source_event_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, request_id, source_event_id, event_type),
  CHECK (event_type <> '' AND source_event_id <> '' AND trace_id <> '' AND version > 0)
);

CREATE INDEX idx_homes_inspection_events_scope
  ON homes_inspection_events(tenant_id, request_id, created_at, id);

CREATE TABLE homes_inspection_evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES homes_inspection_requests(id) ON DELETE RESTRICT,
  booking_id TEXT REFERENCES homes_inspection_bookings(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'checklist', 'note')),
  listing_media_id TEXT REFERENCES homes_listing_media(id) ON DELETE RESTRICT,
  storage_key TEXT UNIQUE,
  content_type TEXT,
  byte_size INTEGER,
  content_sha256 TEXT,
  CHECK ((storage_key IS NULL AND content_type IS NULL AND byte_size IS NULL AND content_sha256 IS NULL)
    OR (kind = 'photo' AND listing_media_id IS NULL AND storage_key IS NOT NULL
      AND content_type IS NOT NULL AND content_type IN ('image/jpeg', 'image/png')
      AND byte_size IS NOT NULL AND byte_size BETWEEN 1 AND 5000000
      AND content_sha256 IS NOT NULL AND length(content_sha256) = 64)),
  checklist_json TEXT,
  notes TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('requester', 'staff_operations', 'public')),
  created_by_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, request_id, source_event_id, kind),
  CHECK (kind <> '' AND source_event_id <> '')
);

CREATE INDEX idx_homes_inspection_evidence_scope
  ON homes_inspection_evidence(tenant_id, request_id, visibility, created_at, id);

CREATE TABLE homes_inspection_reports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES homes_inspection_requests(id) ON DELETE RESTRICT,
  booking_id TEXT NOT NULL REFERENCES homes_inspection_bookings(id) ON DELETE RESTRICT,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  agent_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('submitted', 'under_review', 'closed')),
  summary TEXT NOT NULL,
  findings TEXT NOT NULL,
  checklist_json TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, booking_id),
  CHECK (summary <> '' AND findings <> '')
);

CREATE TABLE homes_inspection_agent_ratings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  booking_id TEXT NOT NULL REFERENCES homes_inspection_bookings(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES homes_inspection_agents(id) ON DELETE RESTRICT,
  requester_participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
  comment TEXT,
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, booking_id),
  CHECK (source_event_id <> '')
);

CREATE INDEX idx_homes_inspection_agent_ratings_agent
  ON homes_inspection_agent_ratings(tenant_id, agent_id, created_at, id);

CREATE TABLE homes_verification_reviews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  inspection_report_id TEXT REFERENCES homes_inspection_reports(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'verified', 'rejected', 'revoked', 'expired')),
  evidence_version INTEGER NOT NULL CHECK (evidence_version > 0),
  reviewed_by_staff_id TEXT,
  review_note TEXT,
  valid_from TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (evidence_version > 0)
);

CREATE INDEX idx_homes_verification_reviews_listing
  ON homes_verification_reviews(tenant_id, listing_id, status, created_at, id);

CREATE TABLE homes_listing_risk_signals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('duplicate_listing', 'duplicate_media', 'price_outlier', 'report_cluster', 'identity_unverified')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'in_review', 'dismissed', 'confirmed')),
  reviewed_by_staff_id TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, listing_id, kind, evidence_hash),
  CHECK (summary <> '' AND evidence_hash <> '')
);

CREATE INDEX idx_homes_listing_risk_signals_open
  ON homes_listing_risk_signals(tenant_id, status, created_at, id);

CREATE TABLE homes_identity_checks (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  level TEXT NOT NULL CHECK (level IN ('phone_linked', 'document_reviewed')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'verified', 'rejected', 'expired', 'revoked')),
  method TEXT NOT NULL,
  evidence_reference TEXT NOT NULL,
  reviewed_by_staff_id TEXT,
  review_note TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, participant_id, level, method),
  CHECK (method <> '' AND evidence_reference <> '')
);

CREATE INDEX idx_homes_identity_checks_participant
  ON homes_identity_checks(tenant_id, participant_id, status, created_at, id);

CREATE TABLE homes_inspection_mutation_results (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, operation, source_event_id)
);

-- Homes inspection events are append-only.
-- neo:dialect=postgres
CREATE FUNCTION reject_homes_inspection_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Homes inspection events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER homes_inspection_events_no_update
BEFORE UPDATE OR DELETE ON homes_inspection_events
FOR EACH ROW EXECUTE FUNCTION reject_homes_inspection_event_mutation();
CREATE TRIGGER homes_inspection_results_no_update
BEFORE UPDATE OR DELETE ON homes_inspection_mutation_results
FOR EACH ROW EXECUTE FUNCTION reject_homes_inspection_event_mutation();
-- neo:dialect=end

-- Durable object intents outlive an evidence transaction rollback or process exit.
CREATE TABLE homes_inspection_photo_cleanup (
  storage_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_homes_inspection_photo_cleanup_age ON homes_inspection_photo_cleanup(created_at);
