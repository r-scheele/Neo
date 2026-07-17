ALTER TABLE conversation_shadow_goals
  ADD COLUMN checkpoint_data_json TEXT NOT NULL DEFAULT '{}';
