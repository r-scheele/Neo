CREATE TABLE pending_actions (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'awaiting_confirmation',
    'confirmed',
    'executing',
    'completed',
    'cancelled',
    'expired',
    'invalidated'
  )),
  canonical_payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  displayed_summary TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmation_event_id TEXT,
  confirmation_digest TEXT,
  confirmed_at TEXT,
  execution_started_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  expired_at TEXT,
  invalidated_at TEXT,
  invalidation_reason TEXT,
  result_entity_ids_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_pending_actions_one_open_type_per_session
  ON pending_actions(chat_session_id, action_type)
  WHERE status IN ('awaiting_confirmation', 'confirmed', 'executing');

CREATE INDEX idx_pending_actions_session_created
  ON pending_actions(chat_session_id, created_at);

CREATE INDEX idx_pending_actions_status_expiry
  ON pending_actions(status, expires_at);
