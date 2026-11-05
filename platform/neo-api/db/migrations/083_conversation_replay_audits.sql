CREATE TABLE conversation_replay_audits (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  latest_envelope_id TEXT NOT NULL REFERENCES conversation_replay_envelopes(id) ON DELETE CASCADE,
  candidate_release TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  turn_count INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'diverged', 'coverage_gap', 'invalid_evidence', 'failed')),
  first_difference_turn INTEGER,
  first_difference_layer TEXT,
  safe_error_code TEXT,
  summary_json TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  UNIQUE(chat_session_id, latest_envelope_id, candidate_release)
);

CREATE INDEX idx_conversation_replay_audits_release_status
  ON conversation_replay_audits(candidate_release, status, checked_at, id);

CREATE INDEX idx_conversation_replay_audits_session_checked
  ON conversation_replay_audits(chat_session_id, checked_at, id);
