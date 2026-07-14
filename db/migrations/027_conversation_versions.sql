ALTER TABLE chat_sessions ADD COLUMN conversation_identity TEXT;
ALTER TABLE chat_sessions ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN state_schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE chat_sessions ADD COLUMN automation_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE chat_sessions ADD COLUMN latest_processed_event_id TEXT;
ALTER TABLE chat_sessions ADD COLUMN latest_processed_occurred_at TEXT;
ALTER TABLE chat_sessions ADD COLUMN latest_processed_sequence TEXT;
ALTER TABLE chat_sessions ADD COLUMN latest_processed_receipt_order INTEGER;

UPDATE chat_sessions
SET conversation_identity = channel || ':' || phone_number || ':legacy:' || id;

UPDATE chat_sessions
SET conversation_identity = channel || ':' || phone_number
WHERE id = (
  SELECT current.id FROM chat_sessions current
  WHERE current.channel = chat_sessions.channel AND current.phone_number = chat_sessions.phone_number
  ORDER BY current.last_message_at DESC, current.id DESC LIMIT 1
);

CREATE UNIQUE INDEX idx_chat_sessions_conversation_identity
  ON chat_sessions(conversation_identity);

CREATE INDEX idx_chat_sessions_latest_event
  ON chat_sessions(latest_processed_occurred_at, latest_processed_receipt_order);

ALTER TABLE inbox_events ADD COLUMN outcome TEXT;
ALTER TABLE inbox_events ADD COLUMN write_eligible INTEGER NOT NULL DEFAULT 1;

CREATE TABLE rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  reset_at TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_rate_limit_buckets_reset_at ON rate_limit_buckets(reset_at);

CREATE TABLE queue_sequences (
  name TEXT PRIMARY KEY,
  next_value INTEGER NOT NULL CHECK (next_value >= 1)
);

INSERT INTO queue_sequences (name, next_value)
SELECT 'inbox_receipt', COALESCE(MAX(receipt_order), 0) + 1 FROM inbox_events;

CREATE TABLE outbox_aggregate_sequences (
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  next_value INTEGER NOT NULL CHECK (next_value >= 0),
  PRIMARY KEY (aggregate_type, aggregate_id)
);

INSERT INTO outbox_aggregate_sequences (aggregate_type, aggregate_id, next_value)
SELECT aggregate_type, aggregate_id, MAX(ordering_sequence) + 1
FROM outbox_commands
GROUP BY aggregate_type, aggregate_id;
