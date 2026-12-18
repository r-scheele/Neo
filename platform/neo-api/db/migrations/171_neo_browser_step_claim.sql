ALTER TABLE neo_browser_runs
  ADD COLUMN step_claim TEXT,
  ADD COLUMN submit_pending BOOLEAN NOT NULL DEFAULT FALSE;
