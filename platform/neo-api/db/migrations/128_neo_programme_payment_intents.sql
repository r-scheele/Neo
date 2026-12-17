CREATE TABLE neo_programme_payment_intents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  rule_key TEXT NOT NULL,
  instalment_key TEXT,
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 128),
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL UNIQUE,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units BETWEEN 1 AND 1000000000000),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'initializing', 'pending', 'review', 'confirmed', 'expired', 'cancelled', 'refund_adjusted')),
  checkout_url TEXT,
  checkout_issued_at TEXT,
  provider_state TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (expires_at > created_at),
  UNIQUE (workspace_id, instance_id, submission_id, id),
  UNIQUE (workspace_id, instance_id, submission_id, operation_key),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions (workspace_id, instance_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX uq_neo_programme_payment_intents_current
  ON neo_programme_payment_intents (workspace_id, instance_id, submission_id, rule_key, COALESCE(instalment_key, ''))
  WHERE status IN ('reserved', 'initializing', 'pending', 'review');

ALTER TABLE neo_programme_payment_events ALTER COLUMN amount_minor_units TYPE BIGINT;
ALTER TABLE neo_programme_payment_events DROP CONSTRAINT neo_programme_payment_events_status_check;
ALTER TABLE neo_programme_payment_events ADD CHECK (status IN ('verified', 'failed', 'refunded'));
ALTER TABLE neo_programme_payment_events ADD UNIQUE (workspace_id, instance_id, submission_id, id);
ALTER TABLE neo_programme_submissions ADD COLUMN first_submitted_at TEXT;
-- Earlier versions stored only the latest submitted_at. That date is a safe
-- first-submission anchor only when the scoped audit contains one submission.
UPDATE neo_programme_submissions submission SET first_submitted_at = submission.submitted_at
WHERE submission.submitted_at IS NOT NULL AND 1 = (
  SELECT COUNT(*) FROM neo_workspace_audit_events audit
  WHERE audit.workspace_id = submission.workspace_id AND audit.subject_id = submission.id
    AND audit.subject_type = 'neo_programme_submission' AND audit.action = 'neo.programme_submission.transitioned'
    AND audit.metadata_json::jsonb #>> '{after,status}' = 'submitted'
);

CREATE TABLE neo_programme_payment_receipts (
  intent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_transaction_id TEXT NOT NULL,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  disposition TEXT NOT NULL CHECK (disposition IN ('allocated', 'refund_review', 'reconcile_amount')),
  allocated_event_id TEXT UNIQUE,
  confirmed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (provider, provider_transaction_id),
  UNIQUE (provider, provider_event_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id, intent_id)
    REFERENCES neo_programme_payment_intents(workspace_id, instance_id, submission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, instance_id, submission_id, allocated_event_id)
    REFERENCES neo_programme_payment_events(workspace_id, instance_id, submission_id, id) ON DELETE RESTRICT,
  CHECK ((disposition = 'allocated') = (allocated_event_id IS NOT NULL))
);

CREATE UNIQUE INDEX uq_neo_programme_payment_receipts_allocated
  ON neo_programme_payment_receipts (intent_id) WHERE disposition = 'allocated';

CREATE FUNCTION reject_neo_programme_payment_receipt_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Programme payment receipts cannot be rewritten' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER neo_programme_payment_receipt_immutable
  BEFORE UPDATE OR DELETE ON neo_programme_payment_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_neo_programme_payment_receipt_update();

CREATE TABLE neo_programme_payment_refunds (
  intent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_case_reference TEXT NOT NULL,
  provider_transaction_id TEXT,
  matched_transaction BOOLEAN NOT NULL,
  awaiting_capture BOOLEAN NOT NULL DEFAULT FALSE,
  recorded_sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (provider, provider_case_reference),
  UNIQUE (workspace_id, instance_id, submission_id, provider, provider_case_reference),
  CHECK (NOT matched_transaction OR provider_transaction_id IS NOT NULL),
  CHECK (NOT awaiting_capture OR (NOT matched_transaction AND provider_transaction_id IS NOT NULL)),
  FOREIGN KEY (workspace_id, instance_id, submission_id, intent_id)
    REFERENCES neo_programme_payment_intents(workspace_id, instance_id, submission_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_neo_programme_payment_refunds_intent ON neo_programme_payment_refunds (intent_id);

CREATE TABLE neo_programme_payment_refund_allocations (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_case_reference TEXT NOT NULL,
  allocation_event_id TEXT UNIQUE,
  PRIMARY KEY (provider, provider_case_reference),
  FOREIGN KEY (workspace_id, instance_id, submission_id, provider, provider_case_reference)
    REFERENCES neo_programme_payment_refunds(workspace_id, instance_id, submission_id, provider, provider_case_reference) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, instance_id, submission_id, allocation_event_id)
    REFERENCES neo_programme_payment_events(workspace_id, instance_id, submission_id, id) ON DELETE RESTRICT
);

-- A matched early refund links to a ledger event only when the capture was
-- credited to the application.
CREATE VIEW neo_programme_payment_refund_evidence AS
SELECT refund.*, allocation.allocation_event_id,
  refund.matched_transaction OR allocation.provider_case_reference IS NOT NULL AS resolved
FROM neo_programme_payment_refunds refund
LEFT JOIN neo_programme_payment_refund_allocations allocation
  ON allocation.provider = refund.provider AND allocation.provider_case_reference = refund.provider_case_reference;

CREATE TRIGGER neo_programme_payment_refund_immutable
  BEFORE UPDATE OR DELETE ON neo_programme_payment_refunds
  FOR EACH ROW EXECUTE FUNCTION reject_neo_programme_payment_receipt_update();

CREATE TRIGGER neo_programme_payment_refund_allocation_immutable
  BEFORE UPDATE OR DELETE ON neo_programme_payment_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION reject_neo_programme_payment_receipt_update();

CREATE TRIGGER neo_programme_payment_event_immutable
  BEFORE UPDATE OR DELETE ON neo_programme_payment_events
  FOR EACH ROW EXECUTE FUNCTION reject_neo_programme_payment_receipt_update();
