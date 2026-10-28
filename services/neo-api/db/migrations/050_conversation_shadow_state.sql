CREATE TABLE conversation_shadow_goals (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'completed', 'abandoned', 'escalated')),
  schema_version TEXT NOT NULL,
  checkpoint TEXT NOT NULL,
  blocker TEXT,
  resume_policy TEXT NOT NULL,
  parent_goal_id TEXT REFERENCES conversation_shadow_goals(id) ON DELETE SET NULL,
  source_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  last_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  expires_at TEXT
);

CREATE UNIQUE INDEX idx_conversation_shadow_goals_one_active
  ON conversation_shadow_goals(chat_session_id, goal_type)
  WHERE status = 'active';

CREATE INDEX idx_conversation_shadow_goals_session_updated
  ON conversation_shadow_goals(chat_session_id, updated_at, id);

CREATE TABLE conversation_goal_constraints (
  id TEXT PRIMARY KEY,
  shadow_goal_id TEXT NOT NULL REFERENCES conversation_shadow_goals(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  constraint_kind TEXT NOT NULL,
  normalized_value_json TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('explicit_user', 'deterministic_parser', 'model_interpretation', 'backend_fact', 'selected_item')),
  confidence REAL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('proposed', 'active', 'relaxed', 'superseded', 'rejected', 'expired')),
  persistence_scope TEXT NOT NULL CHECK (persistence_scope IN ('current_search', 'current_goal', 'checkout')),
  schema_version TEXT NOT NULL,
  source_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  last_observed_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  source_tool_run_id TEXT REFERENCES conversation_tool_runs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE UNIQUE INDEX idx_conversation_goal_constraints_one_active_kind
  ON conversation_goal_constraints(shadow_goal_id, constraint_kind)
  WHERE lifecycle = 'active';

CREATE INDEX idx_conversation_goal_constraints_session_updated
  ON conversation_goal_constraints(chat_session_id, updated_at, id);

CREATE TABLE conversation_outcomes (
  id TEXT PRIMARY KEY,
  shadow_goal_id TEXT REFERENCES conversation_shadow_goals(id) ON DELETE SET NULL,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  decision_id TEXT NOT NULL REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  tool_run_id TEXT REFERENCES conversation_tool_runs(id) ON DELETE SET NULL,
  outcome_type TEXT NOT NULL CHECK (outcome_type IN ('results', 'no_results', 'blocked', 'failed', 'clarification', 'notice')),
  canonical_query TEXT,
  constraints_snapshot_json TEXT NOT NULL,
  result_ids_json TEXT NOT NULL,
  result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
  blocker TEXT,
  failure_class TEXT,
  next_step TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(decision_id, outcome_type)
);

CREATE INDEX idx_conversation_outcomes_session_created
  ON conversation_outcomes(chat_session_id, created_at, id);

CREATE TABLE conversation_references (
  id TEXT PRIMARY KEY,
  shadow_goal_id TEXT REFERENCES conversation_shadow_goals(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  outcome_id TEXT REFERENCES conversation_outcomes(id) ON DELETE CASCADE,
  source_message_event_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  reference_type TEXT NOT NULL CHECK (reference_type IN ('active_goal', 'result_set', 'product', 'previous_response')),
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_index INTEGER,
  label TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'rejected')),
  schema_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  UNIQUE(source_message_event_id, reference_type, target_type, target_id)
);

CREATE INDEX idx_conversation_references_session_updated
  ON conversation_references(chat_session_id, updated_at, id);
