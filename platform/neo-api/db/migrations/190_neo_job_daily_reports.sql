-- neo:dialect=postgres
-- One immutable count snapshot per task and local day (#545). 187-189 are used by other open branches.
CREATE TABLE neo_job_daily_reports (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- No foreign key: the 175 task tables must stay truncatable as a set. The trigger below still
  -- removes a task's reports on every path that deletes the task.
  task_id TEXT NOT NULL,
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
CREATE FUNCTION neo_job_daily_reports_forget_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM neo_job_daily_reports WHERE task_id = OLD.id;
  RETURN OLD;
END $$;
CREATE TRIGGER neo_job_daily_reports_forget_task AFTER DELETE ON neo_tasks
  FOR EACH ROW EXECUTE FUNCTION neo_job_daily_reports_forget_task();
CREATE FUNCTION neo_job_daily_reports_require_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = NEW.task_id AND participant_id = NEW.participant_id) THEN
    RAISE EXCEPTION 'A job report must belong to the owner of its task.' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER neo_job_daily_reports_require_owner BEFORE INSERT ON neo_job_daily_reports
  FOR EACH ROW EXECUTE FUNCTION neo_job_daily_reports_require_owner();
-- neo:dialect=end
