-- #496 #497: customer reminders on the existing tasks and wake rules, and a monthly wake rule.
ALTER TABLE neo_task_wake_rules DROP CONSTRAINT neo_task_wake_rules_rule_check;
ALTER TABLE neo_task_wake_rules ADD CONSTRAINT neo_task_wake_rules_rule_check
  CHECK (jsonb_typeof(rule) = 'object' AND rule ?& ARRAY['kind', 'zone'] AND jsonb_typeof(rule->'zone') = 'string'
    AND rule->>'kind' IN ('immediate', 'one_off', 'scheduled', 'daily', 'weekly', 'monthly', 'continuous', 'deadline', 'event'));

CREATE TABLE neo_reminders (
  task_id TEXT PRIMARY KEY REFERENCES neo_tasks(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  -- What was asked for, so a replayed request with other timing is refused.
  request JSONB NOT NULL,
  snoozed_from TEXT REFERENCES neo_tasks(id) ON DELETE CASCADE,
  snoozed_version INTEGER,
  done_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_neo_reminders_participant ON neo_reminders (participant_id, created_at);
