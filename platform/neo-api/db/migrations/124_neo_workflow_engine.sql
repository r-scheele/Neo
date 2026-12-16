CREATE UNIQUE INDEX uq_neo_programme_instance_version
  ON neo_programme_instances (workspace_id, id, version_id);

CREATE TABLE neo_workflow_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  answers_json TEXT NOT NULL CHECK (length(answers_json) <= 263000),
  step_keys TEXT[] NOT NULL CHECK (cardinality(step_keys) BETWEEN 1 AND 20),
  current_step INTEGER NOT NULL DEFAULT 1 CHECK (current_step BETWEEN 1 AND cardinality(step_keys)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'withdrawn', 'cancelled')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, submission_id, attempt),
  FOREIGN KEY (workspace_id, instance_id, version_id)
    REFERENCES neo_programme_instances(workspace_id, id, version_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE,
  CHECK ((status = 'pending') = (ended_at IS NULL))
);

CREATE UNIQUE INDEX uq_neo_workflow_pending_submission
  ON neo_workflow_runs (workspace_id, submission_id) WHERE status = 'pending';
CREATE INDEX idx_neo_workflow_run_history
  ON neo_workflow_runs (workspace_id, submission_id, attempt DESC);

CREATE TABLE neo_workflow_tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step BETWEEN 1 AND 20),
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 20),
  role_key TEXT NOT NULL,
  assigned_user_id TEXT REFERENCES users(id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'decided', 'cancelled')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  due_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, run_id, id, step),
  UNIQUE (workspace_id, run_id, step, slot),
  FOREIGN KEY (workspace_id, run_id) REFERENCES neo_workflow_runs(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_neo_workflow_due_tasks ON neo_workflow_tasks (due_at, id)
  WHERE state = 'pending' AND due_at IS NOT NULL;
CREATE INDEX idx_neo_workflow_task_queue ON neo_workflow_tasks (workspace_id, role_key, updated_at DESC, id)
  WHERE state = 'pending';

CREATE TABLE neo_workflow_history (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step BETWEEN 1 AND 20),
  event_number INTEGER NOT NULL CHECK (event_number > 0),
  event TEXT NOT NULL CHECK (event IN ('approve', 'reject', 'request_changes', 'delegate', 'escalate')),
  actor_user_id TEXT REFERENCES users(id),
  actor_role_key TEXT,
  target_user_id TEXT REFERENCES users(id),
  target_role_key TEXT,
  reason TEXT CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  confirmation_id TEXT UNIQUE REFERENCES platform_pending_confirmations(id),
  resulting_status TEXT NOT NULL CHECK (resulting_status IN ('pending', 'approved', 'rejected', 'changes_requested')),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, run_id, event_number),
  FOREIGN KEY (workspace_id, run_id, task_id, step)
    REFERENCES neo_workflow_tasks(workspace_id, run_id, id, step) ON DELETE RESTRICT,
  CHECK ((actor_user_id IS NULL) = (event = 'escalate')),
  CHECK ((actor_role_key IS NULL) = (event = 'escalate')),
  CHECK ((event IN ('approve', 'reject', 'request_changes')) = (confirmation_id IS NOT NULL)),
  CHECK (event NOT IN ('reject', 'request_changes') OR reason IS NOT NULL)
);

CREATE UNIQUE INDEX uq_neo_workflow_decision_actor_step
  ON neo_workflow_history (workspace_id, run_id, step, actor_user_id)
  WHERE confirmation_id IS NOT NULL;
CREATE UNIQUE INDEX uq_neo_workflow_decision_task
  ON neo_workflow_history (workspace_id, task_id) WHERE confirmation_id IS NOT NULL;
CREATE INDEX idx_neo_workflow_history_run ON neo_workflow_history (workspace_id, run_id, event_number DESC);

CREATE FUNCTION prevent_neo_workflow_history_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Workflow history is append-only' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_workflow_history_immutable
  BEFORE UPDATE OR DELETE ON neo_workflow_history
  FOR EACH ROW EXECUTE FUNCTION prevent_neo_workflow_history_mutation();

CREATE TABLE neo_workflow_step_up (
  confirmation_id TEXT PRIMARY KEY REFERENCES platform_pending_confirmations(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL CHECK (secret_hash ~ '^[a-f0-9]{64}$')
);
