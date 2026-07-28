CREATE TABLE operations_convergence_scans (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  scanner_version TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shadow', 'blocking')),
  owner_admin_id TEXT NOT NULL REFERENCES users(id),
  thresholds_json TEXT NOT NULL,
  finding_count INTEGER NOT NULL CHECK (finding_count >= 0),
  opened_count INTEGER NOT NULL CHECK (opened_count >= 0),
  observed_count INTEGER NOT NULL CHECK (observed_count >= 0),
  resolved_count INTEGER NOT NULL CHECK (resolved_count >= 0),
  active_block_count INTEGER NOT NULL CHECK (active_block_count >= 0),
  executed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE operations_convergence_cases (
  id TEXT PRIMARY KEY,
  detector TEXT NOT NULL CHECK (detector IN (
    'aged_command',
    'missing_callback',
    'partial_effect',
    'stale_reservation',
    'financial_divergence',
    'catalogue_convergence'
  )),
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider TEXT,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  owner_admin_id TEXT NOT NULL REFERENCES users(id),
  dependent_effect TEXT CHECK (dependent_effect IS NULL OR dependent_effect IN (
    'payment_initialization',
    'payment_refund',
    'logistics_booking',
    'payout_transfer',
    'order_fulfilment',
    'inventory_reservation',
    'catalogue_import'
  )),
  scope_type TEXT,
  scope_id TEXT,
  occurrence_count INTEGER NOT NULL CHECK (occurrence_count > 0),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  acknowledged_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (detector, source_type, source_id),
  CHECK ((dependent_effect IS NULL AND scope_type IS NULL AND scope_id IS NULL)
    OR (dependent_effect IS NOT NULL AND scope_type IS NOT NULL AND scope_id IS NOT NULL))
);

CREATE TABLE operations_convergence_case_events (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES operations_convergence_cases(id),
  scan_id TEXT NOT NULL REFERENCES operations_convergence_scans(id),
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL CHECK (event_type IN ('opened', 'observed', 'reopened', 'resolved', 'block_activated', 'block_released')),
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE operations_effect_blocks (
  case_id TEXT PRIMARY KEY REFERENCES operations_convergence_cases(id),
  effect_type TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'released')),
  activated_at TEXT NOT NULL,
  released_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_operations_convergence_scans_executed
  ON operations_convergence_scans(executed_at, id);
CREATE INDEX idx_operations_convergence_case_queue
  ON operations_convergence_cases(status, severity, owner_admin_id, last_seen_at, id);
CREATE INDEX idx_operations_convergence_case_source
  ON operations_convergence_cases(source_type, source_id, detector);
CREATE INDEX idx_operations_convergence_case_events
  ON operations_convergence_case_events(case_id, created_at, id);
CREATE INDEX idx_operations_effect_blocks_lookup
  ON operations_effect_blocks(status, effect_type, scope_type, scope_id, case_id);

-- neo:dialect=sqlite
CREATE TRIGGER operations_convergence_scans_no_update
BEFORE UPDATE ON operations_convergence_scans BEGIN
  SELECT RAISE(ABORT, 'Operations convergence scans are immutable.');
END;
CREATE TRIGGER operations_convergence_scans_no_delete
BEFORE DELETE ON operations_convergence_scans BEGIN
  SELECT RAISE(ABORT, 'Operations convergence scans are immutable.');
END;
CREATE TRIGGER operations_convergence_case_events_no_update
BEFORE UPDATE ON operations_convergence_case_events BEGIN
  SELECT RAISE(ABORT, 'Operations convergence case events are immutable.');
END;
CREATE TRIGGER operations_convergence_case_events_no_delete
BEFORE DELETE ON operations_convergence_case_events BEGIN
  SELECT RAISE(ABORT, 'Operations convergence case events are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_operations_convergence_evidence_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Operations convergence evidence is immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER operations_convergence_scans_immutable
BEFORE UPDATE OR DELETE ON operations_convergence_scans
FOR EACH ROW EXECUTE FUNCTION reject_operations_convergence_evidence_mutation();
CREATE TRIGGER operations_convergence_case_events_immutable
BEFORE UPDATE OR DELETE ON operations_convergence_case_events
FOR EACH ROW EXECUTE FUNCTION reject_operations_convergence_evidence_mutation();
-- neo:dialect=end
