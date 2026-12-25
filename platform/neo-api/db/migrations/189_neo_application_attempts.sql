CREATE TABLE neo_application_attempts (
  run_id TEXT PRIMARY KEY REFERENCES neo_browser_runs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  packet_binding TEXT NOT NULL,
  dispatch_ref TEXT NOT NULL UNIQUE,
  issuer_receipt TEXT,
  dispatched_at_ms BIGINT NOT NULL,
  next_receipt_check_ms BIGINT NOT NULL,
  receipt_checks INTEGER NOT NULL DEFAULT 0 CHECK (receipt_checks BETWEEN 0 AND 32),
  rejection TEXT CHECK (rejection IN ('issuer_rejected', 'connection_refused')),
  CHECK (rejection IS NULL OR issuer_receipt IS NULL)
);

CREATE UNIQUE INDEX neo_application_attempts_effect_fence
  ON neo_application_attempts (workspace_id, actor_user_id, task_id, origin)
  WHERE rejection IS NULL;
