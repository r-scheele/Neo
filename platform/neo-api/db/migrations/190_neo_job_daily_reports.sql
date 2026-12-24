-- neo:dialect=postgres
-- One immutable count snapshot per task and local day (#545). 187-189 are used by other open branches.
CREATE TABLE neo_job_daily_reports (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES neo_tasks(id) ON DELETE CASCADE,
  report_date DATE NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('verified', 'discovery_unavailable')),
  provenance TEXT NOT NULL CHECK (provenance IN ('fixture', 'verified')),
  discovered INTEGER NOT NULL DEFAULT 0 CHECK (discovered >= 0),
  prepared INTEGER NOT NULL DEFAULT 0 CHECK (prepared >= 0),
  submitted INTEGER NOT NULL DEFAULT 0 CHECK (submitted >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  needs_input INTEGER NOT NULL DEFAULT 0 CHECK (needs_input >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (task_id, report_date)
);
CREATE INDEX idx_neo_job_daily_reports_participant ON neo_job_daily_reports (participant_id, report_date DESC);
-- neo:dialect=end
