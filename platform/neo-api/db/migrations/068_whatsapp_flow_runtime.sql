CREATE TABLE whatsapp_flow_sessions (
  id TEXT PRIMARY KEY,
  flow_key TEXT NOT NULL,
  flow_version TEXT NOT NULL,
  flow_token_digest TEXT NOT NULL UNIQUE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  current_screen TEXT NOT NULL,
  state_version INTEGER NOT NULL DEFAULT 1,
  state_redacted_json TEXT NOT NULL,
  state_digest TEXT NOT NULL,
  result_digest TEXT,
  status TEXT NOT NULL,
  last_error_code TEXT,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (state_version > 0),
  CHECK (status IN ('open', 'review_ready', 'completed', 'superseded', 'expired', 'failed'))
);

CREATE INDEX idx_whatsapp_flow_sessions_actor
  ON whatsapp_flow_sessions(actor_user_id, flow_key, status, created_at);

CREATE INDEX idx_whatsapp_flow_sessions_chat
  ON whatsapp_flow_sessions(chat_session_id, flow_key, status, created_at);

ALTER TABLE whatsapp_flow_submissions
  ADD COLUMN flow_session_id TEXT REFERENCES whatsapp_flow_sessions(id) ON DELETE SET NULL;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN contract_version TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN screen TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN subject_type TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN subject_id TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN result_digest TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN expires_at TEXT;
ALTER TABLE whatsapp_flow_submissions ADD COLUMN completed_at TEXT;

CREATE INDEX idx_whatsapp_flow_submissions_session
  ON whatsapp_flow_submissions(flow_session_id, created_at);
