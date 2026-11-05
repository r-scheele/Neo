ALTER TABLE conversation_decisions ADD COLUMN semantic_delta_json TEXT;
ALTER TABLE conversation_decisions ADD COLUMN dialogue_policy_version TEXT;
ALTER TABLE conversation_decisions ADD COLUMN dialogue_policy_applied INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversation_decisions ADD COLUMN dialogue_policy_rejections_json TEXT NOT NULL DEFAULT '[]';

CREATE INDEX idx_conversation_decisions_policy_applied
  ON conversation_decisions(dialogue_policy_version, dialogue_policy_applied, created_at);
