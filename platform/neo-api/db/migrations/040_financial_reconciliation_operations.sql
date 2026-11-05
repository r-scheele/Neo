CREATE TABLE financial_reconciliation_periods (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  provider TEXT NOT NULL,
  currency TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  provider_opening_balance INTEGER NOT NULL CHECK (provider_opening_balance >= 0),
  provider_movement_total INTEGER NOT NULL,
  provider_closing_balance INTEGER NOT NULL CHECK (provider_closing_balance >= 0),
  internal_opening_balance INTEGER NOT NULL,
  internal_movement_total INTEGER NOT NULL,
  internal_closing_balance INTEGER NOT NULL,
  provider_equation_difference INTEGER NOT NULL,
  opening_difference INTEGER NOT NULL,
  movement_difference INTEGER NOT NULL,
  closing_difference INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('balanced', 'divergent')),
  provider_reference TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  initiated_by_type TEXT NOT NULL,
  initiated_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (period_start < period_end),
  UNIQUE (environment, provider, currency, period_start, period_end)
);

CREATE TABLE financial_reconciliation_cases (
  id TEXT PRIMARY KEY,
  case_type TEXT NOT NULL CHECK (case_type = 'provider_ledger_divergence'),
  environment TEXT NOT NULL,
  provider TEXT NOT NULL,
  currency TEXT NOT NULL,
  opened_period_id TEXT NOT NULL REFERENCES financial_reconciliation_periods(id),
  latest_period_id TEXT NOT NULL REFERENCES financial_reconciliation_periods(id),
  recovery_period_id TEXT REFERENCES financial_reconciliation_periods(id),
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  owner_admin_id TEXT NOT NULL REFERENCES users(id),
  occurrence_count INTEGER NOT NULL CHECK (occurrence_count > 0),
  summary TEXT NOT NULL,
  acknowledgement_note TEXT,
  resolution_note TEXT,
  acknowledged_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE financial_reconciliation_case_events (
  id TEXT PRIMARY KEY,
  financial_reconciliation_case_id TEXT NOT NULL REFERENCES financial_reconciliation_cases(id),
  period_id TEXT REFERENCES financial_reconciliation_periods(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('opened', 'divergence_observed', 'acknowledged', 'resolved')),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  note TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_financial_reconciliation_active_case
  ON financial_reconciliation_cases(environment, provider, currency, case_type)
  WHERE status IN ('open', 'acknowledged');
CREATE INDEX idx_financial_reconciliation_period_status
  ON financial_reconciliation_periods(status, period_end, id);
CREATE INDEX idx_financial_reconciliation_case_queue
  ON financial_reconciliation_cases(status, severity, updated_at, id);
CREATE INDEX idx_financial_reconciliation_case_events
  ON financial_reconciliation_case_events(financial_reconciliation_case_id, created_at, id);

-- neo:dialect=sqlite
CREATE TRIGGER financial_reconciliation_periods_no_update
BEFORE UPDATE ON financial_reconciliation_periods BEGIN
  SELECT RAISE(ABORT, 'Financial reconciliation periods are immutable.');
END;
CREATE TRIGGER financial_reconciliation_periods_no_delete
BEFORE DELETE ON financial_reconciliation_periods BEGIN
  SELECT RAISE(ABORT, 'Financial reconciliation periods are immutable.');
END;
CREATE TRIGGER financial_reconciliation_case_events_no_update
BEFORE UPDATE ON financial_reconciliation_case_events BEGIN
  SELECT RAISE(ABORT, 'Financial reconciliation case events are immutable.');
END;
CREATE TRIGGER financial_reconciliation_case_events_no_delete
BEFORE DELETE ON financial_reconciliation_case_events BEGIN
  SELECT RAISE(ABORT, 'Financial reconciliation case events are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_financial_reconciliation_evidence_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Financial reconciliation evidence is immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER financial_reconciliation_periods_immutable
BEFORE UPDATE OR DELETE ON financial_reconciliation_periods
FOR EACH ROW EXECUTE FUNCTION reject_financial_reconciliation_evidence_mutation();
CREATE TRIGGER financial_reconciliation_case_events_immutable
BEFORE UPDATE OR DELETE ON financial_reconciliation_case_events
FOR EACH ROW EXECUTE FUNCTION reject_financial_reconciliation_evidence_mutation();
-- neo:dialect=end
