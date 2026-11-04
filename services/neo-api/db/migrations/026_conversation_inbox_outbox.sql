CREATE TABLE inbox_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  provider_sequence TEXT,
  receipt_order INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'retry', 'completed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  error_type TEXT,
  error_message TEXT,
  result_json TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, event_type, provider_event_id),
  UNIQUE (receipt_order)
);

CREATE INDEX idx_inbox_events_claim
  ON inbox_events(status, next_attempt_at, lease_expires_at, occurred_at, receipt_order);

CREATE INDEX idx_inbox_events_conversation
  ON inbox_events(conversation_key, occurred_at, receipt_order);

CREATE TABLE outbox_commands (
  id TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  action_id TEXT,
  canonical_payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  ordering_sequence INTEGER NOT NULL CHECK (ordering_sequence >= 0),
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'retry', 'reconciling', 'completed', 'dead_letter', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  provider_reference TEXT,
  response_json TEXT,
  reconciliation_status TEXT NOT NULL DEFAULT 'none' CHECK (reconciliation_status IN ('none', 'pending', 'succeeded', 'failed')),
  error_type TEXT,
  error_message TEXT,
  trace_id TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (aggregate_type, aggregate_id, command_type, ordering_sequence)
);

CREATE INDEX idx_outbox_commands_claim
  ON outbox_commands(status, next_attempt_at, lease_expires_at, created_at);

CREATE INDEX idx_outbox_commands_aggregate
  ON outbox_commands(aggregate_type, aggregate_id, ordering_sequence);

CREATE INDEX idx_outbox_commands_reconciliation
  ON outbox_commands(reconciliation_status, status, updated_at);
