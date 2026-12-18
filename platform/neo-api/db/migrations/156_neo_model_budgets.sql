ALTER TABLE neo_billing_usage_events
  ADD COLUMN model_goal_key TEXT,
  ADD COLUMN model_turn_key TEXT,
  ADD COLUMN model_cost_delta_nanos BIGINT,
  DROP CONSTRAINT neo_billing_usage_events_delta_check,
  DROP CONSTRAINT neo_billing_usage_events_check,
  ADD CONSTRAINT neo_billing_usage_valid_delta CHECK (
    (source <> 'neo_model_settlement' AND (delta > 0 OR (delta < 0 AND metric IN ('storage_bytes', 'team_seats'))))
    OR (source = 'neo_model_settlement' AND metric = 'ai_units')
  ),
  ADD CONSTRAINT neo_billing_usage_model_scope CHECK (
    (source IN ('neo_model_reservation', 'neo_model_settlement')
      AND metric = 'ai_units' AND period_starts_at IS NOT NULL AND plan_version_id IS NOT NULL
      AND model_goal_key IS NOT NULL AND model_goal_key ~ '^[a-f0-9]{64}$'
      AND model_turn_key IS NOT NULL AND model_turn_key ~ '^[a-f0-9]{64}$'
      AND model_cost_delta_nanos IS NOT NULL
      AND (source = 'neo_model_settlement' OR model_cost_delta_nanos >= 0))
    OR (source NOT IN ('neo_model_reservation', 'neo_model_settlement')
      AND model_goal_key IS NULL AND model_turn_key IS NULL AND model_cost_delta_nanos IS NULL)
  );

CREATE INDEX idx_neo_billing_usage_model_goal
  ON neo_billing_usage_events (workspace_id, model_goal_key, model_turn_key)
  WHERE model_goal_key IS NOT NULL;
