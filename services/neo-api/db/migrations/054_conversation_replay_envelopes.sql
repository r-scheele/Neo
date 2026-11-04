CREATE TABLE conversation_replay_envelopes (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_event_id TEXT NOT NULL UNIQUE REFERENCES message_events(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL,
  application_release TEXT NOT NULL,
  planner_model TEXT NOT NULL,
  dialogue_policy_version TEXT,
  tool_registry_version TEXT NOT NULL,
  response_composer_version TEXT,
  envelope_json TEXT NOT NULL,
  integrity_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_conversation_replay_session_created
  ON conversation_replay_envelopes(chat_session_id, created_at, id);
CREATE INDEX idx_conversation_replay_versions
  ON conversation_replay_envelopes(schema_version, application_release, planner_model, created_at);

-- Replay evidence may be removed by an authorized privacy/retention deletion through
-- its parent conversation, but an existing envelope must never be rewritten in place.
-- neo:dialect=sqlite
CREATE TRIGGER conversation_replay_envelopes_no_update
BEFORE UPDATE ON conversation_replay_envelopes BEGIN
  SELECT RAISE(ABORT, 'Conversation replay envelopes are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_conversation_replay_envelope_update() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Conversation replay envelopes are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER conversation_replay_envelopes_immutable
BEFORE UPDATE ON conversation_replay_envelopes
FOR EACH ROW EXECUTE FUNCTION reject_conversation_replay_envelope_update();
-- neo:dialect=end
