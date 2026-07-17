CREATE TABLE conversation_action_receipts (
  id TEXT PRIMARY KEY,
  action_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  authority_json TEXT NOT NULL,
  result_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'reconciling')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (action_type, idempotency_key)
);

CREATE INDEX idx_conversation_action_receipts_subject
  ON conversation_action_receipts(subject_type, subject_id, created_at);

CREATE UNIQUE INDEX idx_merchants_one_workspace_per_owner
  ON merchants(owner_user_id);

CREATE UNIQUE INDEX idx_stores_one_workspace_store_per_merchant
  ON stores(merchant_id);
