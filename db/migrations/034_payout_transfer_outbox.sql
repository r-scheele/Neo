ALTER TABLE payments ADD COLUMN provider_fee INTEGER CHECK (provider_fee IS NULL OR provider_fee >= 0);

CREATE TABLE payout_transfer_attempts (
  id TEXT PRIMARY KEY,
  payout_id TEXT NOT NULL REFERENCES payouts(id),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  recipient_id TEXT NOT NULL REFERENCES payout_recipients(id),
  outbox_command_id TEXT UNIQUE REFERENCES outbox_commands(id),
  provider TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'reconciling', 'paid', 'failed', 'cancelled')),
  provider_reference TEXT,
  failure_reason TEXT,
  notification_status TEXT NOT NULL CHECK (notification_status IN ('pending', 'queued', 'not_requested', 'failed')),
  notification_command_id TEXT UNIQUE REFERENCES outbox_commands(id),
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_payout_transfer_one_active_payout
  ON payout_transfer_attempts(payout_id)
  WHERE status IN ('queued', 'processing', 'reconciling');
CREATE UNIQUE INDEX idx_payout_transfer_one_active_owner_currency
  ON payout_transfer_attempts(owner_type, owner_id, currency)
  WHERE status IN ('queued', 'processing', 'reconciling');
CREATE INDEX idx_payout_transfer_attempt_queue
  ON payout_transfer_attempts(status, updated_at, id);

CREATE TABLE payout_transfer_events (
  id TEXT PRIMARY KEY,
  payout_transfer_attempt_id TEXT NOT NULL REFERENCES payout_transfer_attempts(id),
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'reconciling', 'paid', 'failed', 'cancelled')),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  provider_reference TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_payout_transfer_events_attempt
  ON payout_transfer_events(payout_transfer_attempt_id, created_at, id);
