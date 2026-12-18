ALTER TABLE neo_programme_payment_receipts
  ADD COLUMN signed_confirmed_at TEXT,
  ADD COLUMN payment_time_issue TEXT CHECK (payment_time_issue IN ('missing', 'invalid', 'future')),
  ADD CHECK (payment_time_issue IS NULL OR disposition = 'refund_review');
