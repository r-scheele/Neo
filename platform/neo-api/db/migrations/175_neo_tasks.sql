-- neo:dialect=postgres
ALTER TABLE platform_pending_confirmations ADD COLUMN claimed_at TIMESTAMPTZ;
-- Existing rows already satisfy the narrower status constraint.
ALTER TABLE platform_pending_confirmations DROP CONSTRAINT platform_pending_confirmations_status_check;
ALTER TABLE platform_pending_confirmations ADD CONSTRAINT platform_pending_confirmations_status_check
  CHECK (status IN ('awaiting_confirmation', 'executing', 'completed', 'cancelled', 'rejected', 'expired', 'invalidated')) NOT VALID;

CREATE TABLE neo_task_erased_participants (
  participant_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  privacy_request_id TEXT NOT NULL
);

CREATE TABLE neo_tasks (
  id TEXT PRIMARY KEY,
  participant_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  tenant_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  owner_key TEXT GENERATED ALWAYS AS
    (CASE WHEN tenant_id IS NULL THEN 'participant:' || participant_id ELSE 'workspace:' || tenant_id END) STORED,
  initiated_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  origin_tenant_id TEXT NOT NULL,
  origin_domain TEXT NOT NULL CHECK (origin_domain IN ('commerce', 'homes', 'workspace')),
  origin_homes_participant_id TEXT REFERENCES homes_participants(id) ON DELETE RESTRICT,
  ordinal BIGINT GENERATED ALWAYS AS IDENTITY,
  parent_id TEXT,
  goal_id TEXT REFERENCES conversation_goals(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL CHECK (length(purpose) BETWEEN 1 AND 240),
  definition_version INTEGER NOT NULL DEFAULT 1 CHECK (definition_version = 1),
  min_successful_children INTEGER CHECK (min_successful_children BETWEEN 1 AND 100),
  state TEXT NOT NULL CHECK (state IN ('created', 'running', 'waiting_timer', 'waiting_signal',
    'waiting_approval', 'waiting_human', 'reconciling', 'paused', 'completed', 'cancelled', 'expired', 'failed', 'compensated')),
  state_version INTEGER NOT NULL CHECK (state_version > 0),
  execution_epoch INTEGER NOT NULL DEFAULT 1 CHECK (execution_epoch BETWEEN 1 AND state_version),
  paused_from TEXT CHECK (paused_from IN ('created', 'running', 'waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human', 'reconciling')),
  wait_reason TEXT,
  evidence_ref TEXT CHECK (evidence_ref ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  evidence_kind TEXT,
  approval_id TEXT,
  deadline_at TIMESTAMPTZ,
  changed_at TIMESTAMPTZ NOT NULL,
  event_occurred_at TIMESTAMPTZ NOT NULL CHECK (event_occurred_at <= changed_at),
  operation TEXT NOT NULL,
  reason_code TEXT CHECK (reason_code IN ('prerequisite_unsatisfied', 'deadline_elapsed', 'ancestor_stopped', 'erasure')),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('participant', 'workspace_member', 'system')),
  actor_id TEXT,
  CHECK ((actor_kind = 'system') = (actor_id IS NULL)),
  event_key TEXT NOT NULL,
  request_fingerprint TEXT CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  CHECK ((operation IN ('cascade_cancel', 'cascade_expire', 'erase', 'prerequisite_erased', 'prerequisite_stopped')) = (request_fingerprint IS NULL)),
  CHECK ((participant_id IS NULL) <> (tenant_id IS NULL)),
  CHECK ((origin_domain = 'workspace') = (tenant_id IS NOT NULL)),
  CHECK (tenant_id IS NULL OR origin_tenant_id = tenant_id),
  CHECK ((origin_domain = 'homes') = (origin_homes_participant_id IS NOT NULL)),
  CHECK (tenant_id IS NULL OR purpose ~ '^[a-z][a-z0-9_.-]{0,79}$'),
  CHECK (goal_id IS NULL OR participant_id IS NOT NULL),
  CHECK ((state = 'waiting_approval') = (approval_id IS NOT NULL)),
  CHECK ((state = 'paused') = (paused_from IS NOT NULL)),
  CHECK (CASE state
    WHEN 'waiting_timer' THEN COALESCE(wait_reason IN ('scheduled', 'deadline'), FALSE)
    WHEN 'waiting_signal' THEN COALESCE(wait_reason IN ('profile', 'user', 'vendor', 'external'), FALSE)
    WHEN 'waiting_approval' THEN COALESCE(wait_reason IN ('payment', 'authorisation'), FALSE)
    WHEN 'waiting_human' THEN COALESCE(wait_reason IN ('operator'), FALSE)
    ELSE wait_reason IS NULL END),
  CHECK ((evidence_ref IS NULL) = (evidence_kind IS NULL)),
  UNIQUE (owner_key, id),
  UNIQUE (owner_key, parent_id, id),
  FOREIGN KEY (owner_key, parent_id) REFERENCES neo_tasks(owner_key, id) ON DELETE CASCADE
);

CREATE FUNCTION neo_task_protect_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.participant_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM neo_task_erased_participants WHERE participant_id = OLD.participant_id
  )) OR (OLD.origin_domain = 'homes' AND EXISTS (
    SELECT 1 FROM homes_participants WHERE id = OLD.origin_homes_participant_id AND erased_at IS NOT NULL
  )) OR (pg_trigger_depth() > 1 AND OLD.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM neo_tasks WHERE id = OLD.parent_id
  )) OR (OLD.tenant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM neo_workspaces WHERE id = OLD.tenant_id
  )) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Tasks can only be deleted by owner erasure' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER neo_task_protect_delete BEFORE DELETE ON neo_tasks
FOR EACH ROW EXECUTE FUNCTION neo_task_protect_delete();

CREATE INDEX idx_neo_tasks_participant ON neo_tasks(participant_id) WHERE participant_id IS NOT NULL;
CREATE INDEX idx_neo_tasks_tenant ON neo_tasks(tenant_id) WHERE tenant_id IS NOT NULL;
CREATE INDEX idx_neo_tasks_homes_origin ON neo_tasks(origin_homes_participant_id) WHERE origin_homes_participant_id IS NOT NULL;
CREATE INDEX idx_neo_tasks_parent ON neo_tasks(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_neo_tasks_goal ON neo_tasks(goal_id) WHERE goal_id IS NOT NULL;

CREATE TABLE neo_task_dependencies (
  owner_key TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  prerequisite_id TEXT NOT NULL,
  PRIMARY KEY (task_id, prerequisite_id),
  FOREIGN KEY (owner_key, parent_id, task_id) REFERENCES neo_tasks(owner_key, parent_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_key, parent_id, prerequisite_id) REFERENCES neo_tasks(owner_key, parent_id, id) ON DELETE CASCADE,
  CHECK (task_id <> prerequisite_id)
);

CREATE INDEX idx_neo_task_dependencies_prerequisite ON neo_task_dependencies(prerequisite_id);

CREATE FUNCTION neo_task_ancestor_epochs(parent_ref TEXT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestors AS (
    SELECT id, parent_id, execution_epoch, 1 AS distance FROM neo_tasks WHERE id = parent_ref
    UNION ALL SELECT parent.id, parent.parent_id, parent.execution_epoch, child.distance + 1
    FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'epoch', execution_epoch) ORDER BY distance), '[]'::jsonb)
  FROM ancestors
$$;

-- Only trusted wake and effect adapters write verified facts; the task binding carries the tenant.
CREATE TABLE neo_task_evidence (
  task_id TEXT NOT NULL REFERENCES neo_tasks(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('signal', 'timer', 'human', 'wait_timeout', 'completion', 'effect_unknown', 'effect_resolved', 'failure', 'compensation')),
  execution_epoch INTEGER NOT NULL CHECK (execution_epoch > 0),
  ancestor_epochs JSONB NOT NULL CHECK (jsonb_typeof(ancestor_epochs) = 'array'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  provider_occurred_at TIMESTAMPTZ,
  occurred_at TIMESTAMPTZ NOT NULL,
  wait_version INTEGER CHECK (wait_version > 0),
  effect_id TEXT,
  unknown_fact_id TEXT,
  consumed_version INTEGER CHECK (consumed_version > 0),
  CHECK ((kind IN ('signal', 'timer', 'human', 'wait_timeout')) = (wait_version IS NOT NULL)),
  CHECK ((kind IN ('effect_unknown', 'effect_resolved')) = (effect_id IS NOT NULL)),
  CHECK ((kind = 'effect_resolved') = (unknown_fact_id IS NOT NULL)),
  PRIMARY KEY (task_id, id),
  FOREIGN KEY (task_id, unknown_fact_id) REFERENCES neo_task_evidence(task_id, id)
);

CREATE INDEX idx_neo_task_effect_fact ON neo_task_evidence(task_id, effect_id) WHERE kind = 'effect_unknown';
CREATE INDEX idx_neo_task_effect_resolution ON neo_task_evidence(task_id, unknown_fact_id) WHERE consumed_version IS NOT NULL;

CREATE FUNCTION neo_task_fact_is_open(target TEXT, unknown_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM neo_task_evidence resolution
    WHERE resolution.task_id = target AND resolution.unknown_fact_id = unknown_id
      AND resolution.kind = 'effect_resolved' AND resolution.consumed_version IS NOT NULL
  )
$$;

CREATE FUNCTION neo_task_guard_fact() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  checked_at TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.consumed_version IS NULL THEN
    IF NEW.kind IN ('effect_unknown', 'completion') THEN
      -- Serialize completion and unknown receipts against graph settlement.
      PERFORM root.id FROM neo_tasks root JOIN (
        WITH RECURSIVE ancestors AS (
          SELECT id, parent_id FROM neo_tasks WHERE id = NEW.task_id
          UNION ALL SELECT parent.id, parent.parent_id FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
        )
        SELECT id FROM ancestors WHERE parent_id IS NULL
      ) ancestry ON root.id = ancestry.id FOR UPDATE OF root;
    END IF;
    IF NEW.kind = 'effect_unknown' THEN
      IF EXISTS (
        SELECT 1 FROM neo_task_evidence fact
        WHERE fact.task_id = NEW.task_id AND fact.effect_id = NEW.effect_id AND fact.kind = 'effect_unknown'
          AND fact.id <> NEW.id AND neo_task_fact_is_open(fact.task_id, fact.id)
      ) AND NOT EXISTS (SELECT 1 FROM neo_task_evidence WHERE task_id = NEW.task_id AND id = NEW.id) THEN
        RAISE EXCEPTION 'This effect already has an open unknown fact' USING ERRCODE = '23514';
      END IF;
    END IF;
    checked_at := clock_timestamp();
    IF NEW.received_at > checked_at + INTERVAL '5 seconds' THEN
      RAISE EXCEPTION 'Task receipt time is ahead of the database clock' USING ERRCODE = '23514';
    END IF;
    NEW.received_at := LEAST(NEW.received_at, checked_at);
    NEW.occurred_at := NEW.received_at;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 AND OLD.consumed_version IS NULL
     AND NEW.consumed_version IS NOT NULL
     AND to_jsonb(OLD) - 'consumed_version' = to_jsonb(NEW) - 'consumed_version' THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = OLD.task_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Task facts are append-only' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER neo_task_guard_fact BEFORE INSERT OR UPDATE OR DELETE ON neo_task_evidence
FOR EACH ROW EXECUTE FUNCTION neo_task_guard_fact();

CREATE TABLE neo_task_events (
  task_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK (state_version > 0),
  execution_epoch INTEGER NOT NULL CHECK (execution_epoch BETWEEN 1 AND state_version),
  definition_version INTEGER NOT NULL,
  operation TEXT NOT NULL,
  reason_code TEXT,
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT,
  event_key TEXT NOT NULL,
  request_fingerprint TEXT CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  occurred_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL CHECK (occurred_at <= recorded_at),
  deadline_at TIMESTAMPTZ,
  min_successful_children INTEGER,
  evidence_kind TEXT,
  evidence_ref TEXT,
  PRIMARY KEY (task_id, state_version),
  UNIQUE (task_id, event_key),
  FOREIGN KEY (owner_key, task_id) REFERENCES neo_tasks(owner_key, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_neo_task_events_create ON neo_task_events(owner_key, event_key) WHERE operation = 'create';

CREATE FUNCTION neo_task_terminal(state TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT state IN ('completed', 'cancelled', 'expired', 'failed', 'compensated')
$$;

CREATE FUNCTION neo_task_next_state(current_state TEXT, operation TEXT, requested_wait TEXT, paused_from TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN neo_task_terminal(current_state) THEN NULL
    WHEN operation = 'start' AND current_state = 'created' THEN 'running'
    WHEN operation = 'wait' AND (current_state = 'running' OR (current_state = 'waiting_approval' AND requested_wait = current_state))
      AND requested_wait IN ('waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human') THEN requested_wait
    WHEN operation = 'continue' AND current_state IN ('waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human') THEN 'running'
    WHEN operation IN ('approval_declined', 'approval_timeout') AND current_state = 'waiting_approval' THEN 'running'
    WHEN operation = 'wait_timeout' AND current_state IN ('waiting_timer', 'waiting_signal', 'waiting_human') THEN 'running'
    WHEN operation = 'reconcile' AND current_state IN ('running', 'reconciling') THEN 'reconciling'
    WHEN operation = 'resolve' AND current_state = 'reconciling' THEN 'running'
    WHEN operation = 'pause' AND current_state <> 'paused' THEN 'paused'
    WHEN operation = 'resume' AND current_state = 'paused' THEN CASE WHEN paused_from IN ('created', 'reconciling') THEN paused_from ELSE 'running' END
    WHEN operation = 'edit' AND current_state <> 'reconciling' THEN current_state
    WHEN operation = 'complete' AND current_state = 'running' THEN 'completed'
    WHEN operation = 'fail' AND current_state IN ('running', 'reconciling') THEN 'failed'
    WHEN operation = 'compensate' AND current_state IN ('running', 'reconciling') THEN 'compensated'
    WHEN operation IN ('cancel', 'cascade_cancel', 'erase', 'prerequisite_erased', 'prerequisite_stopped') THEN 'cancelled'
    WHEN operation IN ('expire', 'cascade_expire') THEN 'expired'
  END
$$;

CREATE FUNCTION neo_task_has_unknown_effect(target TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM neo_task_evidence unresolved
    WHERE unresolved.task_id = target AND unresolved.kind = 'effect_unknown'
      AND neo_task_fact_is_open(unresolved.task_id, unresolved.id)
  )
$$;

CREATE FUNCTION neo_task_subtree(target TEXT) RETURNS SETOF neo_tasks LANGUAGE sql STABLE AS $$
  WITH RECURSIVE subtree AS (
    SELECT * FROM neo_tasks WHERE id = target
    UNION ALL SELECT child.* FROM neo_tasks child JOIN subtree parent ON child.parent_id = parent.id
  )
  SELECT * FROM subtree
$$;

CREATE FUNCTION neo_task_erased_scope(target TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestry AS (
    SELECT id, parent_id, participant_id, origin_homes_participant_id FROM neo_tasks WHERE id = target
    UNION ALL
    SELECT parent.id, parent.parent_id, parent.participant_id, parent.origin_homes_participant_id
    FROM neo_tasks parent JOIN ancestry child ON parent.id = child.parent_id
  )
  SELECT EXISTS (
    SELECT 1 FROM ancestry
    LEFT JOIN neo_task_erased_participants marker ON marker.participant_id = ancestry.participant_id
    LEFT JOIN homes_participants origin ON origin.id = ancestry.origin_homes_participant_id
    WHERE marker.participant_id IS NOT NULL OR origin.erased_at IS NOT NULL
  )
$$;

CREATE FUNCTION neo_task_subtree_has_unknown_effect(target TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM neo_task_subtree(target) task
    WHERE neo_task_has_unknown_effect(task.id) AND NOT neo_task_erased_scope(task.id)
  )
$$;

CREATE FUNCTION neo_task_children_completed_at(target TEXT, minimum_successes INTEGER)
RETURNS TIMESTAMPTZ LANGUAGE sql STABLE AS $$
  SELECT max(event_occurred_at) FROM neo_tasks WHERE parent_id = target AND NOT neo_task_erased_scope(id)
  HAVING bool_and(neo_task_terminal(state)) AND count(*) FILTER (WHERE state = 'completed') >= minimum_successes
$$;

CREATE FUNCTION neo_task_predecessors_available(target neo_tasks, eligibility_at TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestors AS (
    SELECT parent.* FROM neo_tasks parent WHERE parent.id = target.parent_id
    UNION ALL SELECT parent.* FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
  )
  SELECT NOT EXISTS (
    SELECT 1 FROM ancestors WHERE state NOT IN ('running', 'waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human')
      OR deadline_at <= eligibility_at
  ) AND NOT EXISTS (
    SELECT 1 FROM neo_task_dependencies dependency JOIN neo_tasks prerequisite ON prerequisite.id = dependency.prerequisite_id
    WHERE dependency.task_id = target.id
      AND (prerequisite.state <> 'completed' OR neo_task_erased_scope(prerequisite.id))
  )
$$;

CREATE FUNCTION neo_task_can_complete(target neo_tasks, verified_at TIMESTAMPTZ) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT verified_at IS NOT NULL AND target.state = 'running'
    AND (target.deadline_at IS NULL OR verified_at < target.deadline_at)
    AND neo_task_predecessors_available(target, verified_at)
    AND NOT neo_task_subtree_has_unknown_effect(target.id) AND NOT neo_task_erased_scope(target.id)
    AND EXISTS (
      SELECT 1 FROM users actor WHERE actor.id = target.initiated_by_user_id AND actor.identity_state = 'active'
      AND NOT EXISTS (SELECT 1 FROM neo_task_erased_participants WHERE participant_id = actor.id)
          AND ((target.tenant_id IS NULL AND canonical_participant_phone_key(actor.phone_number) = actor.phone_number) OR EXISTS (
            SELECT 1 FROM neo_workspaces workspace JOIN neo_workspace_members member ON member.workspace_id = workspace.id
            JOIN neo_workspace_roles role ON role.id = member.role_id AND role.workspace_id = workspace.id
            WHERE workspace.id = target.tenant_id AND workspace.status = 'active'
              AND member.user_id = actor.id AND member.status = 'active'
              AND (workspace.owner_user_id = actor.id OR (role.key <> 'owner'
                AND role.permissions_json::jsonb ? 'programme.manage' AND EXISTS (
                  SELECT 1 FROM neo_workspace_member_scopes scope
                  WHERE scope.member_id = member.id AND scope.scope_type = 'workspace' AND scope.scope_ref = workspace.id
                )))
          ))
    )
$$;

CREATE FUNCTION neo_task_has_pending_completion(target TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM neo_task_subtree(target) task
    WHERE task.state = 'running' AND (
      (task.min_successful_children IS NOT NULL AND task.id <> target
        AND neo_task_can_complete(task, neo_task_children_completed_at(task.id, task.min_successful_children)))
      OR (task.min_successful_children IS NULL AND EXISTS (
        SELECT 1 FROM neo_task_evidence fact WHERE fact.task_id = task.id AND fact.kind = 'completion'
          AND fact.execution_epoch = task.execution_epoch AND fact.consumed_version IS NULL
          AND fact.ancestor_epochs = neo_task_ancestor_epochs(task.parent_id)
          AND neo_task_can_complete(task, fact.received_at)
      ))
    )
  )
$$;

CREATE FUNCTION neo_task_recover_earlier_deadlines(target TEXT, cutoff TIMESTAMPTZ, processed_at TIMESTAMPTZ)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  step RECORD;
  step_key TEXT;
BEGIN
  -- A graph settlement already holds the root lock. Use occurrence time, then sibling creation order.
  LOOP
    WITH live AS MATERIALIZED (
      SELECT * FROM neo_task_subtree(target) task
      WHERE task.id <> target AND NOT neo_task_terminal(task.state) AND NOT neo_task_erased_scope(task.id)
    )
    SELECT * INTO step FROM (
      SELECT id, ordinal, state_version, deadline_at AS occurred_at, 'expire' AS operation
      FROM live WHERE deadline_at < cutoff
      UNION ALL
      SELECT task.id, task.ordinal, task.state_version, proof.occurred_at, 'complete'
      FROM live task
      CROSS JOIN LATERAL (SELECT neo_task_children_completed_at(task.id, task.min_successful_children) AS occurred_at) proof
      WHERE task.state = 'running' AND task.min_successful_children IS NOT NULL AND proof.occurred_at < cutoff
        AND neo_task_can_complete(task, proof.occurred_at)
    ) due ORDER BY occurred_at, ordinal LIMIT 1;
    EXIT WHEN NOT FOUND;

    step_key := 'deadline-recovery:' || step.id || ':' || step.state_version;
    UPDATE neo_tasks SET state = CASE WHEN step.operation = 'expire' THEN 'expired' ELSE 'completed' END,
      operation = step.operation, state_version = state_version + 1,
      paused_from = NULL, wait_reason = NULL, approval_id = NULL, evidence_kind = NULL, evidence_ref = NULL,
      actor_kind = 'system', actor_id = NULL, changed_at = GREATEST(changed_at, processed_at),
      event_occurred_at = step.occurred_at, reason_code = CASE WHEN step.operation = 'expire' THEN 'deadline_elapsed' END,
      event_key = step_key, request_fingerprint = encode(sha256(convert_to(step_key, 'UTF8')), 'hex')
    WHERE id = step.id;
  END LOOP;
END
$$;

CREATE FUNCTION neo_task_consume_fact(previous neo_tasks, proposed neo_tasks, required_kind TEXT)
RETURNS TIMESTAMPTZ LANGUAGE plpgsql AS $$
DECLARE
  verified_at TIMESTAMPTZ;
BEGIN
  IF proposed.evidence_kind IS DISTINCT FROM required_kind THEN
    RAISE EXCEPTION 'Task operation needs verified evidence' USING ERRCODE = '23514';
  END IF;
  IF required_kind IS NULL THEN RETURN proposed.event_occurred_at; END IF;
  IF required_kind IN ('approval', 'approval_declined', 'approval_timeout') THEN
    SELECT CASE
      WHEN proposed.operation = 'wait' THEN approval.created_at::timestamptz
      WHEN proposed.operation = 'approval_declined' THEN approval.updated_at::timestamptz
      WHEN proposed.operation = 'approval_timeout' THEN approval.expires_at::timestamptz
      ELSE COALESCE(approval.claimed_at, approval.completed_at::timestamptz)
    END
      INTO verified_at
    FROM platform_pending_confirmations approval
    WHERE approval.id = proposed.evidence_ref AND approval.tenant_id = previous.origin_tenant_id
      AND approval.domain = 'neo-task' AND approval.subject_type = 'neo_task' AND approval.subject_id = previous.id
      AND approval.actor_id = previous.initiated_by_user_id AND approval.session_id = 'neo-task:' || previous.id
      AND approval.canonical_payload_json::jsonb->'taskEpoch' = to_jsonb(previous.execution_epoch)
      AND COALESCE(approval.canonical_payload_json::jsonb->'taskAncestorEpochs', '[]'::jsonb)
        = neo_task_ancestor_epochs(previous.parent_id)
      AND CASE WHEN proposed.operation = 'wait' THEN
        approval.status = 'awaiting_confirmation' AND approval.expires_at::timestamptz > proposed.changed_at
      WHEN proposed.operation = 'approval_declined' THEN
        approval.id = previous.approval_id AND approval.status IN ('cancelled', 'rejected')
      WHEN proposed.operation = 'approval_timeout' THEN
        approval.id = previous.approval_id AND approval.status IN ('awaiting_confirmation', 'expired')
        AND approval.claimed_at IS NULL
        AND approval.expires_at::timestamptz <= LEAST(proposed.changed_at, clock_timestamp())
      ELSE
        approval.id = previous.approval_id AND approval.status = 'completed'
        AND (approval.claimed_at IS NOT NULL OR approval.completed_at::timestamptz < approval.expires_at::timestamptz)
        AND approval.confirmation_event_id IS NOT NULL AND approval.confirmation_digest IS NOT NULL
      END
    FOR UPDATE;
    IF verified_at IS NOT NULL AND required_kind = 'approval_timeout' THEN
      UPDATE platform_pending_confirmations SET status = 'expired', updated_at = to_char(proposed.changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      WHERE id = proposed.evidence_ref AND status = 'awaiting_confirmation';
    END IF;
  ELSE
    UPDATE neo_task_evidence fact SET consumed_version = proposed.state_version
    WHERE fact.task_id = previous.id AND fact.id = proposed.evidence_ref AND fact.kind = required_kind
      AND fact.execution_epoch = previous.execution_epoch AND fact.consumed_version IS NULL
      AND (required_kind IN ('effect_unknown', 'effect_resolved')
        OR fact.ancestor_epochs = neo_task_ancestor_epochs(previous.parent_id))
      AND (proposed.operation NOT IN ('continue', 'wait_timeout') OR fact.wait_version = previous.state_version)
      AND (required_kind <> 'effect_unknown' OR neo_task_fact_is_open(fact.task_id, fact.id))
      AND (required_kind <> 'effect_resolved' OR EXISTS (
        SELECT 1 FROM neo_task_evidence unknown
        WHERE unknown.task_id = fact.task_id AND unknown.id = fact.unknown_fact_id AND unknown.effect_id = fact.effect_id
          AND unknown.kind = 'effect_unknown' AND neo_task_fact_is_open(unknown.task_id, unknown.id)
      ))
    RETURNING fact.occurred_at INTO verified_at;
  END IF;
  IF verified_at IS NULL THEN RAISE EXCEPTION 'Task operation needs verified evidence' USING ERRCODE = '23514'; END IF;
  RETURN verified_at;
END
$$;

CREATE FUNCTION neo_task_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  task_parent neo_tasks;
  ancestor_count INTEGER;
  blocked_ancestor BOOLEAN;
  expected_prior TEXT;
  expected_state TEXT;
  eligibility_at TIMESTAMPTZ;
  children_completed_at TIMESTAMPTZ;
  required_kind TEXT;
  deadline_completion BOOLEAN := FALSE;
  scoped_owner TEXT := CASE WHEN NEW.tenant_id IS NULL
    THEN 'participant:' || NEW.participant_id ELSE 'workspace:' || NEW.tenant_id END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state_version <> 1 OR NEW.execution_epoch <> 1 OR NEW.state <> 'created' OR NEW.operation <> 'create' OR NEW.actor_id IS NULL THEN
      RAISE EXCEPTION 'Tasks start at created revision 1' USING ERRCODE = '23514';
    END IF;
    IF NEW.deadline_at <= NEW.changed_at THEN
      RAISE EXCEPTION 'Task deadline must be in the future' USING ERRCODE = '23514';
    END IF;
    IF NEW.participant_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM neo_task_erased_participants WHERE participant_id = NEW.participant_id
    ) THEN
      RAISE EXCEPTION 'Task owner has been erased' USING ERRCODE = '23514';
    END IF;
    IF NEW.goal_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM conversation_goals WHERE id = NEW.goal_id AND actor_user_id = NEW.participant_id
    ) THEN
      RAISE EXCEPTION 'Goal does not belong to the task owner' USING ERRCODE = '23514';
    END IF;
    IF NEW.parent_id IS NOT NULL THEN
      SELECT * INTO task_parent FROM neo_tasks WHERE id = NEW.parent_id AND owner_key = scoped_owner FOR UPDATE;
      IF NOT FOUND OR neo_task_erased_scope(task_parent.id) OR task_parent.ordinal >= NEW.ordinal OR task_parent.state NOT IN (
            'created', 'running', 'waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human'
          )
          OR task_parent.min_successful_children IS NULL
          OR (task_parent.deadline_at IS NOT NULL AND task_parent.deadline_at <= NEW.changed_at) THEN
        RAISE EXCEPTION 'Parent is unavailable for attachment' USING ERRCODE = '23514';
      END IF;
      WITH RECURSIVE ancestors AS (
        SELECT task_parent.*
        UNION ALL SELECT parent.* FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
      )
      SELECT count(*), bool_or(state NOT IN ('created', 'running', 'waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human')
        OR deadline_at <= NEW.changed_at)
      INTO ancestor_count, blocked_ancestor FROM ancestors;
      IF ancestor_count >= 20 THEN
        RAISE EXCEPTION 'Task nesting may contain at most 20 levels' USING ERRCODE = '23514', CONSTRAINT = 'neo_task_depth_limit';
      END IF;
      IF blocked_ancestor THEN
        RAISE EXCEPTION 'An ancestor is unavailable for attachment' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.participant_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM canonical_participant_tenants WHERE tenant_id = NEW.origin_tenant_id
    ) THEN
      RAISE EXCEPTION 'The task origin is not a canonical route' USING ERRCODE = '23514';
    END IF;
    IF NEW.origin_domain = 'homes' AND NOT EXISTS (
      SELECT 1 FROM homes_participants WHERE id = NEW.origin_homes_participant_id AND tenant_id = NEW.origin_tenant_id
        AND user_id = NEW.participant_id AND erased_at IS NULL
    ) THEN
      RAISE EXCEPTION 'The Homes origin is unavailable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- A conversation can be deleted without changing the lifetime or revision of the task.
  IF OLD.goal_id IS NOT NULL AND NEW.goal_id IS NULL AND pg_trigger_depth() > 1
     AND (to_jsonb(NEW) - 'goal_id' - 'owner_key') = (to_jsonb(OLD) - 'goal_id' - 'owner_key') THEN
    RETURN NEW;
  END IF;
  IF ROW(NEW.id, NEW.participant_id, NEW.tenant_id, NEW.ordinal, NEW.parent_id, NEW.goal_id,
       NEW.origin_tenant_id, NEW.origin_domain, NEW.origin_homes_participant_id, NEW.initiated_by_user_id)
       IS DISTINCT FROM ROW(OLD.id, OLD.participant_id, OLD.tenant_id, OLD.ordinal, OLD.parent_id, OLD.goal_id,
       OLD.origin_tenant_id, OLD.origin_domain, OLD.origin_homes_participant_id, OLD.initiated_by_user_id)
     OR NEW.execution_epoch <> OLD.execution_epoch OR NEW.state_version <> OLD.state_version + 1 OR NEW.changed_at < OLD.changed_at THEN
    RAISE EXCEPTION 'Task identity or revision changed incorrectly' USING ERRCODE = '23514';
  END IF;
  expected_state := neo_task_next_state(OLD.state, NEW.operation, NEW.state, OLD.paused_from);
  expected_prior := CASE WHEN NEW.operation = 'pause' THEN OLD.state WHEN NEW.state = 'paused' THEN OLD.paused_from END;
  IF expected_state IS NULL OR expected_state IS DISTINCT FROM NEW.state OR expected_prior IS DISTINCT FROM NEW.paused_from
     OR (NEW.operation = 'edit' AND NEW.wait_reason IS DISTINCT FROM OLD.wait_reason)
     OR (NEW.operation = 'expire' AND (OLD.deadline_at IS NULL OR OLD.deadline_at > NEW.changed_at))
     OR (NEW.operation = 'edit' AND NEW.deadline_at IS DISTINCT FROM OLD.deadline_at AND NEW.deadline_at <= NEW.changed_at)
     OR (NEW.operation NOT IN ('cascade_cancel', 'cascade_expire', 'erase', 'prerequisite_erased', 'prerequisite_stopped') AND
       ((NEW.operation IN ('start', 'wait', 'continue', 'approval_declined', 'approval_timeout', 'wait_timeout', 'reconcile', 'resolve', 'complete', 'fail', 'compensate', 'expire')) <> (NEW.actor_kind = 'system')))
     OR (NEW.operation IN ('cascade_cancel', 'cascade_expire') AND pg_trigger_depth() < 2)
     OR (NEW.operation = 'erase' AND NOT (
       EXISTS (SELECT 1 FROM neo_task_erased_participants WHERE participant_id = NEW.participant_id)
       OR (NEW.origin_domain = 'homes' AND EXISTS (
         SELECT 1 FROM homes_participants WHERE id = NEW.origin_homes_participant_id AND erased_at IS NOT NULL
       ))
     ))
     OR (NEW.operation = 'prerequisite_erased' AND (
       NEW.actor_kind <> 'system' OR NEW.reason_code IS DISTINCT FROM 'prerequisite_unsatisfied' OR NOT EXISTS (
         SELECT 1 FROM neo_task_dependencies WHERE task_id = OLD.id AND neo_task_erased_scope(prerequisite_id)
       )
     ))
     OR (NEW.operation = 'prerequisite_stopped' AND (pg_trigger_depth() < 2 OR NEW.actor_kind <> 'system'
       OR NEW.reason_code IS DISTINCT FROM 'prerequisite_unsatisfied'))
     OR (NEW.reason_code = 'prerequisite_unsatisfied' AND NEW.operation NOT IN ('prerequisite_erased', 'prerequisite_stopped') AND (
       NEW.operation <> 'cancel' OR NOT EXISTS (
         SELECT 1 FROM neo_task_dependencies dependency JOIN neo_tasks prerequisite ON prerequisite.id = dependency.prerequisite_id
         WHERE dependency.task_id = NEW.id AND neo_task_terminal(prerequisite.state) AND prerequisite.state <> 'completed'
       )
     ))
     OR (NEW.operation <> 'edit' AND ROW(NEW.purpose, NEW.definition_version, NEW.min_successful_children, NEW.deadline_at)
       IS DISTINCT FROM ROW(OLD.purpose, OLD.definition_version, OLD.min_successful_children, OLD.deadline_at)) THEN
    RAISE EXCEPTION 'Task operation is not allowed' USING ERRCODE = '23514';
  END IF;
  required_kind := CASE NEW.operation
    WHEN 'wait' THEN CASE WHEN NEW.state = 'waiting_approval' THEN 'approval' END
    WHEN 'continue' THEN CASE OLD.state
      WHEN 'waiting_timer' THEN 'timer' WHEN 'waiting_signal' THEN 'signal'
      WHEN 'waiting_human' THEN 'human' WHEN 'waiting_approval' THEN 'approval' END
    WHEN 'approval_declined' THEN 'approval_declined'
    WHEN 'approval_timeout' THEN 'approval_timeout'
    WHEN 'wait_timeout' THEN 'wait_timeout'
    WHEN 'reconcile' THEN 'effect_unknown'
    WHEN 'resolve' THEN 'effect_resolved'
    WHEN 'fail' THEN 'failure'
    WHEN 'compensate' THEN 'compensation'
    WHEN 'complete' THEN CASE WHEN OLD.min_successful_children IS NULL THEN 'completion' END
  END;
  NEW.event_occurred_at := neo_task_consume_fact(OLD, NEW, required_kind);
  IF NEW.operation IN ('start', 'wait', 'continue', 'complete', 'fail', 'compensate', 'resume', 'edit')
    AND required_kind IS NULL THEN NEW.event_occurred_at := NEW.changed_at; END IF;
  IF NEW.operation = 'expire' THEN
    IF neo_task_has_pending_completion(OLD.id) THEN
      RAISE EXCEPTION 'Settle timely task completion before retrying expiry' USING ERRCODE = '23514';
    END IF;
    -- Inner steps share this ordered traversal. They still pass through the ordinary transition guards.
    IF pg_trigger_depth() = 1 THEN
      PERFORM neo_task_recover_earlier_deadlines(OLD.id, OLD.deadline_at, NEW.changed_at);
    END IF;
  END IF;
  IF NEW.operation IN ('expire', 'complete') AND OLD.min_successful_children IS NOT NULL THEN
    children_completed_at := neo_task_children_completed_at(OLD.id, OLD.min_successful_children);
    IF NEW.operation = 'complete' AND children_completed_at IS NULL THEN
      RAISE EXCEPTION 'Task completion condition is not met' USING ERRCODE = '23514';
    END IF;
    deadline_completion := NEW.operation = 'expire' AND neo_task_can_complete(OLD, children_completed_at);
    IF deadline_completion THEN
      NEW.state := 'completed';
      NEW.operation := 'complete';
      NEW.reason_code := NULL;
    END IF;
    IF NEW.operation = 'complete' THEN NEW.event_occurred_at := children_completed_at; END IF;
  END IF;
  IF NEW.operation = 'expire' THEN NEW.event_occurred_at := OLD.deadline_at; END IF;
  NEW.changed_at := GREATEST(NEW.changed_at, NEW.event_occurred_at);

  IF NEW.state = 'running' AND neo_task_has_unknown_effect(OLD.id) THEN
    IF NEW.operation IN ('resolve', 'resume') THEN NEW.state := 'reconciling';
    ELSE RAISE EXCEPTION 'Task has an unresolved effect' USING ERRCODE = '23514'; END IF;
  END IF;
  IF NEW.operation IN ('complete', 'compensate') AND neo_task_subtree_has_unknown_effect(OLD.id) THEN
    RAISE EXCEPTION 'Task has an unresolved effect' USING ERRCODE = '23514';
  END IF;

  eligibility_at := CASE WHEN NEW.operation IN ('continue', 'approval_declined', 'approval_timeout', 'wait_timeout', 'complete', 'fail', 'compensate')
    THEN NEW.event_occurred_at ELSE NEW.changed_at END;
  IF NEW.operation NOT IN ('cancel', 'expire', 'cascade_cancel', 'cascade_expire', 'erase', 'prerequisite_erased', 'prerequisite_stopped', 'reconcile', 'resolve')
    AND OLD.deadline_at <= eligibility_at THEN
    RAISE EXCEPTION 'Task deadline has passed' USING ERRCODE = '23514';
  END IF;
  NEW.approval_id := CASE WHEN NEW.operation = 'wait' AND required_kind = 'approval' THEN NEW.evidence_ref
    WHEN NEW.operation = 'edit' THEN OLD.approval_id END;
  IF (NEW.operation IN ('start', 'wait', 'continue', 'approval_declined', 'approval_timeout', 'wait_timeout', 'complete', 'fail', 'compensate')
    OR (NEW.operation = 'resume' AND NEW.state = 'running'))
    AND NOT neo_task_predecessors_available(OLD, eligibility_at) THEN
    RAISE EXCEPTION 'Task predecessors are unavailable' USING ERRCODE = '23514';
  END IF;
  IF NEW.operation = 'edit' AND OLD.min_successful_children IS NOT NULL AND NEW.min_successful_children IS NULL
    AND EXISTS (SELECT 1 FROM neo_tasks WHERE parent_id = NEW.id) THEN
    RAISE EXCEPTION 'A parent cannot become a leaf' USING ERRCODE = '23514';
  END IF;
  IF NEW.operation IN ('pause', 'resume', 'edit') OR neo_task_terminal(NEW.state) THEN
    NEW.execution_epoch := OLD.execution_epoch + 1;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER neo_task_guard BEFORE INSERT OR UPDATE ON neo_tasks FOR EACH ROW EXECUTE FUNCTION neo_task_guard();

CREATE FUNCTION neo_task_record_change() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state_version = NEW.state_version THEN RETURN NULL; END IF;
  INSERT INTO neo_task_events (task_id, owner_key, state_version, execution_epoch, definition_version, operation, reason_code,
    from_state, to_state, actor_kind, actor_id, event_key, request_fingerprint, occurred_at, recorded_at, deadline_at, min_successful_children, evidence_kind, evidence_ref)
  VALUES (NEW.id, NEW.owner_key, NEW.state_version, NEW.execution_epoch, NEW.definition_version, NEW.operation,
    CASE WHEN NEW.operation = 'wait' THEN NEW.wait_reason ELSE NEW.reason_code END,
    OLD.state, NEW.state, NEW.actor_kind, NEW.actor_id, NEW.event_key, NEW.request_fingerprint, NEW.event_occurred_at, NEW.changed_at, NEW.deadline_at, NEW.min_successful_children, NEW.evidence_kind, NEW.evidence_ref);
  IF NEW.state IN ('cancelled', 'expired', 'failed', 'compensated') THEN
    UPDATE neo_tasks SET state = CASE WHEN NEW.state = 'expired' THEN 'expired' ELSE 'cancelled' END,
      operation = CASE WHEN NEW.state = 'expired' THEN 'cascade_expire' ELSE 'cascade_cancel' END,
      state_version = state_version + 1, paused_from = NULL, wait_reason = NULL, approval_id = NULL, evidence_kind = NULL, evidence_ref = NULL,
      actor_kind = NEW.actor_kind, actor_id = NEW.actor_id, changed_at = GREATEST(changed_at, NEW.changed_at),
      event_occurred_at = CASE WHEN NEW.state = 'expired' THEN COALESCE(LEAST(deadline_at, NEW.event_occurred_at), NEW.event_occurred_at) ELSE NEW.event_occurred_at END, reason_code = 'ancestor_stopped', event_key = 'cascade:' || NEW.id || ':' || NEW.state_version, request_fingerprint = NULL
    WHERE parent_id = NEW.id AND owner_key = NEW.owner_key AND NOT neo_task_terminal(state);
  END IF;
  IF NEW.state IN ('cancelled', 'expired', 'failed', 'compensated')
    AND NEW.operation NOT IN ('cascade_cancel', 'cascade_expire', 'prerequisite_stopped') THEN
    -- Siblings are updated in one statement. Each can still stop its own children.
    WITH RECURSIVE blocked AS (
      SELECT task_id FROM neo_task_dependencies WHERE prerequisite_id = NEW.id
      UNION SELECT dependency.task_id FROM neo_task_dependencies dependency
        JOIN blocked ON blocked.task_id = dependency.prerequisite_id
    )
    UPDATE neo_tasks task SET state = 'cancelled', operation = 'prerequisite_stopped',
      state_version = task.state_version + 1, paused_from = NULL, wait_reason = NULL, approval_id = NULL,
      evidence_kind = NULL, evidence_ref = NULL, actor_kind = 'system', actor_id = NULL,
      changed_at = GREATEST(task.changed_at, NEW.changed_at), event_occurred_at = NEW.event_occurred_at,
      reason_code = 'prerequisite_unsatisfied', event_key = 'prerequisite:' || NEW.id || ':' || NEW.state_version,
      request_fingerprint = NULL
    WHERE task.id IN (SELECT task_id FROM blocked) AND NOT neo_task_terminal(task.state);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER neo_task_record_change AFTER INSERT OR UPDATE ON neo_tasks
FOR EACH ROW EXECUTE FUNCTION neo_task_record_change();

CREATE FUNCTION neo_task_protect_history() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND pg_trigger_depth() > 1)
     OR (TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = OLD.task_id)) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'Task history is append-only' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER neo_task_protect_history BEFORE INSERT OR UPDATE OR DELETE ON neo_task_events
FOR EACH ROW EXECUTE FUNCTION neo_task_protect_history();

CREATE FUNCTION neo_task_guard_dependency() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT 1 FROM neo_tasks child JOIN neo_tasks earlier ON earlier.id = NEW.prerequisite_id
    JOIN neo_tasks parent ON parent.id = NEW.parent_id
    WHERE child.id = NEW.task_id AND child.ordinal > earlier.ordinal
      AND (earlier.state = 'completed' OR NOT neo_task_terminal(earlier.state))
      AND NOT neo_task_erased_scope(earlier.id)
      AND child.state = 'created' AND child.state_version = 1
      AND parent.state IN ('created', 'running', 'waiting_timer', 'waiting_signal', 'waiting_approval', 'waiting_human')
    FOR SHARE OF earlier
  ) THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND (
    NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = OLD.task_id)
    OR (NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = OLD.prerequisite_id)
      AND EXISTS (SELECT 1 FROM neo_tasks WHERE id = OLD.task_id AND (
        neo_task_terminal(state) OR (tenant_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM neo_workspaces WHERE id = tenant_id))
      )))
  ) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Task dependency must point to an earlier sibling and cannot change' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER neo_task_guard_dependency BEFORE INSERT OR UPDATE OR DELETE ON neo_task_dependencies
FOR EACH ROW EXECUTE FUNCTION neo_task_guard_dependency();
-- neo:dialect=end
