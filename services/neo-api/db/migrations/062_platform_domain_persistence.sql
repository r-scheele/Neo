ALTER TABLE chat_sessions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE chat_sessions ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE chat_sessions ADD COLUMN domain_adapter_version TEXT NOT NULL DEFAULT 'neo-conversation-tools-v20';

ALTER TABLE conversation_decisions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE conversation_decisions ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE conversation_decisions ADD COLUMN capability_versions_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE conversation_goals ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE conversation_goals ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE conversation_goals ADD COLUMN goal_contract_version TEXT NOT NULL DEFAULT 'neo-goal-v1';

ALTER TABLE conversation_tool_runs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE conversation_tool_runs ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE conversation_tool_runs ADD COLUMN tool_registry_version TEXT NOT NULL DEFAULT 'neo-conversation-tools-v20';

ALTER TABLE pending_actions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE pending_actions ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE pending_actions ADD COLUMN action_contract_version TEXT NOT NULL DEFAULT 'neo-domain-action-registration-v1';

ALTER TABLE conversation_replay_envelopes ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE conversation_replay_envelopes ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE conversation_replay_envelopes ADD COLUMN domain_adapter_version TEXT NOT NULL DEFAULT 'neo-conversation-tools-v20';

CREATE INDEX idx_chat_sessions_tenant_domain
  ON chat_sessions(tenant_id, domain, last_message_at, id);
CREATE INDEX idx_conversation_decisions_tenant_domain
  ON conversation_decisions(tenant_id, domain, created_at, id);
CREATE INDEX idx_conversation_goals_tenant_domain
  ON conversation_goals(tenant_id, domain, updated_at, id);
CREATE INDEX idx_conversation_tool_runs_tenant_domain
  ON conversation_tool_runs(tenant_id, domain, created_at, id);
CREATE INDEX idx_pending_actions_tenant_domain
  ON pending_actions(tenant_id, domain, created_at, id);
CREATE INDEX idx_conversation_replay_tenant_domain
  ON conversation_replay_envelopes(tenant_id, domain, created_at, id);

CREATE TABLE platform_execution_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  domain_adapter_version TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  execution_type TEXT NOT NULL,
  execution_key TEXT NOT NULL,
  contract_versions_json TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, domain, execution_key),
  CHECK (tenant_id <> '' AND domain <> '' AND domain_adapter_version <> ''),
  CHECK (actor_id <> '' AND subject_id <> '' AND channel <> ''),
  CHECK (execution_type <> '' AND execution_key <> '')
);

CREATE INDEX idx_platform_execution_scope_created
  ON platform_execution_records(tenant_id, domain, actor_id, created_at, id);

-- Platform execution evidence is append-only. Privacy/retention deletion may remove
-- a row, but an existing execution must never be rewritten under a new contract.
-- neo:dialect=sqlite
CREATE TRIGGER platform_execution_records_no_update
BEFORE UPDATE ON platform_execution_records BEGIN
  SELECT RAISE(ABORT, 'Platform execution records are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_platform_execution_record_update() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Platform execution records are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER platform_execution_records_immutable
BEFORE UPDATE ON platform_execution_records
FOR EACH ROW EXECUTE FUNCTION reject_platform_execution_record_update();
-- neo:dialect=end
