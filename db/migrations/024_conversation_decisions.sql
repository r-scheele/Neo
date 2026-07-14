CREATE TABLE conversation_decisions (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_event_id TEXT NOT NULL UNIQUE REFERENCES message_events(id) ON DELETE CASCADE,
  planner TEXT NOT NULL,
  provider_response_id TEXT,
  primary_intent TEXT NOT NULL,
  confidence REAL NOT NULL,
  intents_json TEXT NOT NULL,
  entities_json TEXT NOT NULL,
  proposed_state_changes_json TEXT NOT NULL,
  required_tools_json TEXT NOT NULL,
  missing_information_json TEXT NOT NULL,
  requires_confirmation INTEGER NOT NULL DEFAULT 0,
  confirmation_provided INTEGER NOT NULL DEFAULT 0,
  response_plan TEXT NOT NULL,
  previous_state_json TEXT NOT NULL,
  next_state_json TEXT NOT NULL,
  tool_results_json TEXT NOT NULL,
  failure_flags_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_conversation_decisions_session_created
  ON conversation_decisions(chat_session_id, created_at);
CREATE INDEX idx_conversation_decisions_provider_response
  ON conversation_decisions(provider_response_id);

CREATE TABLE conversation_failures (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  UNIQUE(decision_id, category)
);

CREATE INDEX idx_conversation_failures_status_created
  ON conversation_failures(status, created_at);

CREATE TABLE conversation_quality_reviews (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  reviewer_provider TEXT NOT NULL,
  reviewer_model TEXT NOT NULL,
  understood_user INTEGER NOT NULL,
  preserved_state INTEGER NOT NULL,
  used_correct_tools INTEGER NOT NULL,
  unsupported_claims INTEGER NOT NULL,
  advanced_transaction INTEGER NOT NULL,
  requested_unnecessary_information INTEGER NOT NULL,
  confirmation_handled INTEGER NOT NULL,
  first_failure_point TEXT,
  failure_labels_json TEXT NOT NULL,
  suggested_test_case_json TEXT,
  proposed_prompt_change TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_conversation_quality_reviews_decision
  ON conversation_quality_reviews(decision_id, created_at);

CREATE TABLE conversation_processing_failures (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  planner TEXT NOT NULL,
  category TEXT NOT NULL,
  error_message TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  state_snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE(provider, provider_event_id)
);

CREATE INDEX idx_conversation_processing_failures_created
  ON conversation_processing_failures(created_at);
