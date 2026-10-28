ALTER TABLE conversation_decisions ADD COLUMN response_composer_version TEXT;
ALTER TABLE conversation_decisions ADD COLUMN response_composition_json TEXT;

CREATE INDEX idx_conversation_decisions_response_composer
  ON conversation_decisions(response_composer_version, created_at);
