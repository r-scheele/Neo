CREATE TABLE neo_task_wake_rules (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE REFERENCES neo_tasks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  registration_version INTEGER NOT NULL CHECK (registration_version > 0),
  rule JSONB NOT NULL CHECK (jsonb_typeof(rule) = 'object' AND rule ?& ARRAY['kind', 'zone'] AND jsonb_typeof(rule->'zone') = 'string'
    AND rule->>'kind' IN ('immediate', 'one_off', 'scheduled', 'daily', 'weekly', 'continuous', 'deadline', 'event')),
  effective_at TIMESTAMPTZ NOT NULL,
  next_index INTEGER NOT NULL DEFAULT 0 CHECK (next_index BETWEEN 0 AND 366),
  next_due_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'exhausted', 'stopped', 'superseded', 'failed')),
  wait_version INTEGER CHECK (wait_version > 0),
  restore_wait BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (NOT restore_wait OR wait_version IS NOT NULL)
);

CREATE INDEX idx_neo_task_wake_due ON neo_task_wake_rules(next_due_at, id)
WHERE status = 'active';

CREATE INDEX idx_neo_task_wake_task_deadline ON neo_tasks(deadline_at, id)
WHERE deadline_at IS NOT NULL;

CREATE TABLE neo_task_wake_signals (
  rule_id TEXT NOT NULL REFERENCES neo_task_wake_rules(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  event_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (rule_id, revision)
);

CREATE INDEX idx_neo_task_wake_signal_received ON neo_task_wake_signals(received_at, rule_id, revision);

CREATE TABLE neo_task_wake_occurrences (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES neo_task_wake_rules(id) ON DELETE CASCADE,
  occurrence_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  task_epoch INTEGER NOT NULL CHECK (task_epoch > 0),
  ancestor_epochs JSONB NOT NULL CHECK (jsonb_typeof(ancestor_epochs) = 'array'),
  wait_version INTEGER,
  due_at TIMESTAMPTZ NOT NULL,
  missed_count INTEGER NOT NULL CHECK (missed_count >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('timer', 'event', 'expire')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'ready', 'signal', 'timeout', 'completed', 'expired', 'fenced', 'failed')),
  outbox_id TEXT UNIQUE REFERENCES outbox_commands(id),
  UNIQUE (rule_id, occurrence_key)
);

CREATE UNIQUE INDEX idx_neo_task_wake_outstanding ON neo_task_wake_occurrences(rule_id) WHERE status = 'queued';

CREATE FUNCTION neo_task_wake_scrub_outbox(command_ids TEXT[]) RETURNS VOID LANGUAGE sql AS $$
  UPDATE outbox_commands SET canonical_payload_json = '{}', response_json = NULL,
    privacy_erased_at = clock_timestamp(), status = CASE WHEN status = 'completed' THEN 'completed' ELSE 'cancelled' END,
    lease_owner = NULL, lease_expires_at = NULL
  WHERE id = ANY(command_ids) AND command_type = 'neo_task_wake' AND privacy_erased_at IS NULL
$$;

CREATE FUNCTION neo_task_wake_erase_subtrees(roots TEXT[]) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  wake_ids TEXT[];
  command_ids TEXT[];
BEGIN
  SELECT array_agg(occurrence.id), array_agg(occurrence.outbox_id) INTO wake_ids, command_ids
  FROM unnest(roots) root(id) CROSS JOIN LATERAL neo_task_subtree(root.id) task
  JOIN neo_task_wake_rules rule ON rule.task_id = task.id
  JOIN neo_task_wake_occurrences occurrence ON occurrence.rule_id = rule.id;
  UPDATE neo_task_wake_occurrences SET status = 'fenced' WHERE id = ANY(wake_ids) AND status = 'queued';
  PERFORM neo_task_wake_scrub_outbox(command_ids);
END
$$;

CREATE FUNCTION neo_task_wake_lifecycle() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.operation = 'edit' THEN
    UPDATE neo_task_wake_rules SET status = 'superseded', next_due_at = NULL
    WHERE task_id IN (SELECT id FROM neo_task_subtree(NEW.id)) AND status = 'active';
  ELSIF neo_task_terminal(NEW.state) THEN
    UPDATE neo_task_wake_rules SET status = 'stopped', next_due_at = NULL
    WHERE task_id = NEW.id AND (status = 'active' OR (status = 'exhausted' AND NEW.state = 'expired'));
  ELSIF NEW.operation = 'wait' THEN
    UPDATE neo_task_wake_rules
    SET status = 'superseded', next_due_at = NULL, restore_wait = FALSE
    WHERE task_id = NEW.id AND status = 'active' AND rule->>'kind' = 'event'
      AND (wait_version IS NOT NULL OR NEW.state <> 'waiting_signal' OR rule->>'reason' IS DISTINCT FROM NEW.wait_reason);
    UPDATE neo_task_wake_rules SET wait_version = NEW.state_version
    WHERE task_id = NEW.id AND status = 'active' AND rule->>'kind' = 'event';
  ELSIF NEW.operation = 'resume' AND NEW.state = 'running' AND OLD.paused_from = 'waiting_signal' THEN
    UPDATE neo_task_wake_rules SET restore_wait = TRUE
    WHERE task_id = NEW.id AND status = 'active' AND rule->>'kind' = 'event' AND wait_version IS NOT NULL;
  ELSIF OLD.state = 'waiting_signal' AND NEW.state <> 'paused' AND NEW.state <> OLD.state THEN
    UPDATE neo_task_wake_rules SET status = 'exhausted', next_due_at = NULL
    WHERE task_id = NEW.id AND status = 'active' AND rule->>'kind' = 'event';
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER neo_task_wake_lifecycle AFTER UPDATE ON neo_tasks
FOR EACH ROW EXECUTE FUNCTION neo_task_wake_lifecycle();

CREATE FUNCTION neo_task_wake_owner_authorized(task neo_tasks) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM users actor
    WHERE actor.id = task.initiated_by_user_id AND actor.identity_state = 'active'
      AND NOT EXISTS (SELECT 1 FROM neo_task_erased_participants WHERE participant_id = actor.id)
      AND ((task.tenant_id IS NULL AND canonical_participant_phone_key(actor.phone_number) = actor.phone_number)
        OR EXISTS (
          SELECT 1 FROM neo_workspaces workspace JOIN neo_workspace_members member ON member.workspace_id = workspace.id
          JOIN neo_workspace_roles role ON role.id = member.role_id AND role.workspace_id = workspace.id
          WHERE workspace.id = task.tenant_id AND workspace.status = 'active'
            AND member.user_id = actor.id AND member.status = 'active'
            AND (workspace.owner_user_id = actor.id OR (role.key <> 'owner'
              AND role.permissions_json::jsonb ? 'programme.manage' AND EXISTS (
                SELECT 1 FROM neo_workspace_member_scopes scope
                WHERE scope.member_id = member.id AND scope.scope_type = 'workspace' AND scope.scope_ref = workspace.id
              )))
        ))
  )
$$;

CREATE FUNCTION neo_task_ready_wake_signal(rule neo_task_wake_rules, task neo_tasks, cutoff TIMESTAMPTZ)
RETURNS TIMESTAMPTZ LANGUAGE sql STABLE AS $$
  SELECT signal.received_at
  FROM neo_task_wake_signals signal
  WHERE signal.rule_id = rule.id AND signal.revision = rule.revision
    AND rule.status = 'active' AND rule.rule->>'kind' = 'event'
    AND rule.wait_version IS NOT NULL
    AND ((task.state = 'waiting_signal' AND task.state_version = rule.wait_version)
      OR (task.state = 'running' AND rule.restore_wait))
    AND signal.received_at < LEAST(cutoff, rule.next_due_at, task.deadline_at)
    AND neo_task_wake_owner_authorized(task)
    AND NOT EXISTS (
      SELECT 1 FROM neo_task_wake_occurrences occurrence WHERE occurrence.rule_id = rule.id
        AND occurrence.occurrence_key = 'wait:' || rule.revision AND occurrence.status = 'fenced'
    )
    AND NOT neo_task_erased_scope(task.id) AND neo_task_predecessors_available(task, signal.received_at)
$$;

CREATE FUNCTION neo_task_wake_signal_before_expiry(target TEXT, cutoff TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM neo_task_subtree(target) task
    JOIN neo_task_wake_rules rule ON rule.task_id = task.id
    WHERE neo_task_ready_wake_signal(rule.*, task, cutoff) IS NOT NULL
  )
$$;

CREATE FUNCTION neo_task_wake_guard_expiry() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF neo_task_wake_signal_before_expiry(OLD.id, OLD.deadline_at) THEN
    RAISE EXCEPTION 'Settle timely task wake signal before retrying expiry' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER neo_task_wake_guard_expiry BEFORE UPDATE ON neo_tasks
FOR EACH ROW WHEN (NEW.operation = 'expire') EXECUTE FUNCTION neo_task_wake_guard_expiry();

CREATE FUNCTION neo_task_wake_forget_occurrence() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM neo_task_wake_scrub_outbox(ARRAY[OLD.outbox_id]);
  RETURN OLD;
END
$$;

CREATE TRIGGER neo_task_wake_scrub_outbox BEFORE DELETE ON neo_task_wake_occurrences
FOR EACH ROW EXECUTE FUNCTION neo_task_wake_forget_occurrence();
