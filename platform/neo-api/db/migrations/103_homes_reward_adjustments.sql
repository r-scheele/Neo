-- A signed receipt can arrive before its capture. Financial application is tracked separately.
CREATE TABLE homes_reward_adjustments (
  provider_reference TEXT NOT NULL REFERENCES homes_reward_payment_attempts(provider_reference),
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('refund','chargeback')),
  provider_case_reference TEXT NOT NULL,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units>0 AND amount_minor_units<=9007199254740991),
  currency TEXT NOT NULL CHECK (currency='NGN'),
  source_event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  journal_id TEXT REFERENCES financial_journal_transactions(id),
  review_required BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (provider_reference,adjustment_type,provider_case_reference)
);
