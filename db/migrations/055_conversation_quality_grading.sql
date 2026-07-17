CREATE TABLE conversation_grading_jobs (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  rubric_version TEXT NOT NULL,
  selection_reasons_json TEXT NOT NULL,
  risk_tier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  provider_calls INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE INDEX idx_conversation_grading_jobs_status_created
  ON conversation_grading_jobs(status, created_at);

ALTER TABLE conversation_quality_reviews ADD COLUMN rubric_version TEXT;
ALTER TABLE conversation_quality_reviews ADD COLUMN first_failure_layer TEXT;

CREATE TABLE conversation_regression_intake (
  id TEXT PRIMARY KEY,
  quality_review_id TEXT NOT NULL UNIQUE REFERENCES conversation_quality_reviews(id) ON DELETE CASCADE,
  decision_id TEXT NOT NULL REFERENCES conversation_decisions(id) ON DELETE CASCADE,
  rubric_version TEXT NOT NULL,
  first_failure_layer TEXT NOT NULL,
  failure_labels_json TEXT NOT NULL,
  suggested_test_case_json TEXT NOT NULL,
  fixture_schema_version TEXT NOT NULL,
  fixture_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'fixture_ready',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_conversation_regression_intake_layer_created
  ON conversation_regression_intake(first_failure_layer, created_at);

CREATE TABLE conversation_quality_alerts (
  id TEXT PRIMARY KEY,
  alert_key TEXT NOT NULL UNIQUE,
  signal TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  threshold_value INTEGER NOT NULL,
  observed_value INTEGER NOT NULL,
  window_started_at TEXT NOT NULL,
  window_ended_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  first_triggered_at TEXT NOT NULL,
  last_triggered_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_conversation_quality_alerts_status_severity
  ON conversation_quality_alerts(status, severity, last_triggered_at);
