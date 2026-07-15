ALTER TABLE payments ADD COLUMN provider_transaction_id TEXT;

CREATE TABLE payment_adjustment_attempts (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  outbox_command_id TEXT UNIQUE REFERENCES outbox_commands(id),
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('refund', 'reversal', 'chargeback')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'reconciling', 'succeeded', 'failed', 'cancelled')),
  provider TEXT NOT NULL,
  provider_reference TEXT,
  provider_case_reference TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  owner_allocation_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_by_type TEXT NOT NULL,
  requested_by_id TEXT NOT NULL,
  failure_reason TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_payment_adjustment_active
  ON payment_adjustment_attempts(payment_id)
  WHERE status IN ('queued', 'processing', 'reconciling');
CREATE UNIQUE INDEX idx_payment_adjustment_provider_reference
  ON payment_adjustment_attempts(provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE TABLE payment_adjustment_evidence (
  id TEXT PRIMARY KEY,
  payment_adjustment_attempt_id TEXT REFERENCES payment_adjustment_attempts(id),
  inbox_event_id TEXT REFERENCES inbox_events(id),
  payment_id TEXT REFERENCES payments(id),
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_case_reference TEXT,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('refund', 'reversal', 'chargeback')),
  provider_status TEXT NOT NULL CHECK (provider_status IN ('pending', 'succeeded', 'failed', 'not_found', 'opened', 'won', 'lost')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  owner_allocation_json TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'observed', 'duplicate', 'conflict', 'unmatched')),
  note TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE settlement_reserve_lots (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  provider_case_reference TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  reserved_from_available INTEGER NOT NULL CHECK (reserved_from_available >= 0 AND reserved_from_available <= amount),
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'released', 'consumed')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  released_at TEXT,
  consumed_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (provider_case_reference, owner_type, owner_id)
);

CREATE TABLE settlement_negative_balances (
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_type, owner_id, currency)
);

CREATE TABLE settlement_recovery_allocations (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  negative_source_payment_id TEXT NOT NULL REFERENCES payments(id),
  recovery_payment_id TEXT NOT NULL REFERENCES payments(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  journal_transaction_id TEXT NOT NULL UNIQUE REFERENCES financial_journal_transactions(id),
  created_at TEXT NOT NULL,
  UNIQUE (owner_type, owner_id, recovery_payment_id)
);

CREATE TABLE financial_operations_alerts (
  id TEXT PRIMARY KEY,
  alert_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  message TEXT NOT NULL,
  details_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (alert_type, entity_type, entity_id, status)
);

CREATE INDEX idx_adjustment_evidence_payment ON payment_adjustment_evidence(payment_id, created_at, id);
CREATE INDEX idx_reserve_lots_payment ON settlement_reserve_lots(payment_id, status, created_at, id);
CREATE INDEX idx_negative_balances_owner ON settlement_negative_balances(owner_type, owner_id, currency);
CREATE INDEX idx_financial_operations_alerts ON financial_operations_alerts(status, severity, created_at, id);

-- neo:dialect=sqlite
CREATE TRIGGER payment_adjustment_evidence_no_update
BEFORE UPDATE ON payment_adjustment_evidence BEGIN
  SELECT RAISE(ABORT, 'Payment adjustment evidence is immutable.');
END;
CREATE TRIGGER payment_adjustment_evidence_no_delete
BEFORE DELETE ON payment_adjustment_evidence BEGIN
  SELECT RAISE(ABORT, 'Payment adjustment evidence is immutable.');
END;
CREATE TRIGGER settlement_recovery_allocations_no_update
BEFORE UPDATE ON settlement_recovery_allocations BEGIN
  SELECT RAISE(ABORT, 'Settlement recovery allocations are immutable.');
END;
CREATE TRIGGER settlement_recovery_allocations_no_delete
BEFORE DELETE ON settlement_recovery_allocations BEGIN
  SELECT RAISE(ABORT, 'Settlement recovery allocations are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_payment_adjustment_evidence_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Payment adjustment evidence is immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_adjustment_evidence_immutable
BEFORE UPDATE OR DELETE ON payment_adjustment_evidence
FOR EACH ROW EXECUTE FUNCTION reject_payment_adjustment_evidence_mutation();
CREATE TRIGGER settlement_recovery_allocations_immutable
BEFORE UPDATE OR DELETE ON settlement_recovery_allocations
FOR EACH ROW EXECUTE FUNCTION reject_payment_adjustment_evidence_mutation();
-- neo:dialect=end
