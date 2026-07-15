ALTER TABLE payout_transfer_attempts ADD COLUMN last_provider_status TEXT
  CHECK (last_provider_status IS NULL OR last_provider_status IN ('pending', 'succeeded', 'failed', 'not_found', 'unknown'));
ALTER TABLE payout_transfer_attempts ADD COLUMN last_evidence_at TEXT;

CREATE TABLE payout_reconciliation_evidence (
  id TEXT PRIMARY KEY,
  payout_transfer_attempt_id TEXT REFERENCES payout_transfer_attempts(id),
  inbox_event_id TEXT REFERENCES inbox_events(id),
  provider TEXT NOT NULL,
  provider_event_id TEXT,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('callback', 'poll', 'manual')),
  provider_status TEXT NOT NULL CHECK (provider_status IN ('pending', 'succeeded', 'failed', 'not_found', 'unknown')),
  provider_reference TEXT,
  idempotency_key TEXT,
  amount INTEGER CHECK (amount IS NULL OR amount > 0),
  currency TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'observed', 'duplicate', 'conflict', 'unmatched', 'manual_exception')),
  note TEXT NOT NULL,
  details_json TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE payout_provider_balance_snapshots (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  currency TEXT NOT NULL,
  available INTEGER NOT NULL CHECK (available >= 0),
  pending INTEGER NOT NULL CHECK (pending >= 0),
  provider_reference TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_payout_reconciliation_attempt
  ON payout_reconciliation_evidence(payout_transfer_attempt_id, created_at, id);
CREATE INDEX idx_payout_reconciliation_unmatched
  ON payout_reconciliation_evidence(outcome, created_at, id);
CREATE INDEX idx_payout_provider_balance_latest
  ON payout_provider_balance_snapshots(provider, currency, observed_at, id);

-- neo:dialect=sqlite
CREATE TRIGGER payout_reconciliation_evidence_no_update
BEFORE UPDATE ON payout_reconciliation_evidence BEGIN
  SELECT RAISE(ABORT, 'Payout reconciliation evidence is immutable.');
END;
CREATE TRIGGER payout_reconciliation_evidence_no_delete
BEFORE DELETE ON payout_reconciliation_evidence BEGIN
  SELECT RAISE(ABORT, 'Payout reconciliation evidence is immutable.');
END;
CREATE TRIGGER payout_provider_balance_snapshots_no_update
BEFORE UPDATE ON payout_provider_balance_snapshots BEGIN
  SELECT RAISE(ABORT, 'Payout provider balance snapshots are immutable.');
END;
CREATE TRIGGER payout_provider_balance_snapshots_no_delete
BEFORE DELETE ON payout_provider_balance_snapshots BEGIN
  SELECT RAISE(ABORT, 'Payout provider balance snapshots are immutable.');
END;
CREATE TRIGGER payout_transfer_events_no_update
BEFORE UPDATE ON payout_transfer_events BEGIN
  SELECT RAISE(ABORT, 'Payout transfer events are immutable.');
END;
CREATE TRIGGER payout_transfer_events_no_delete
BEFORE DELETE ON payout_transfer_events BEGIN
  SELECT RAISE(ABORT, 'Payout transfer events are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_payout_reconciliation_evidence_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Payout reconciliation evidence is immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payout_reconciliation_evidence_immutable
BEFORE UPDATE OR DELETE ON payout_reconciliation_evidence
FOR EACH ROW EXECUTE FUNCTION reject_payout_reconciliation_evidence_mutation();
CREATE TRIGGER payout_provider_balance_snapshots_immutable
BEFORE UPDATE OR DELETE ON payout_provider_balance_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_payout_reconciliation_evidence_mutation();
CREATE TRIGGER payout_transfer_events_immutable
BEFORE UPDATE OR DELETE ON payout_transfer_events
FOR EACH ROW EXECUTE FUNCTION reject_payout_reconciliation_evidence_mutation();
-- neo:dialect=end
