ALTER TABLE neo_programme_payment_receipts
  ADD COLUMN signed_confirmed_at TEXT,
  ADD COLUMN payment_time_issue TEXT CHECK (payment_time_issue IN ('missing', 'invalid', 'future')),
  ADD CHECK (payment_time_issue IS NULL OR disposition = 'refund_review');

-- The intent uniquely binds to the provider reference.
CREATE UNIQUE INDEX uq_neo_programme_payment_receipts_unusable_time
  ON neo_programme_payment_receipts (intent_id) WHERE payment_time_issue IS NOT NULL;
