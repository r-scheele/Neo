ALTER TABLE neo_verification_requests
  ADD COLUMN application_instance_id TEXT,
  ADD COLUMN application_submission_id TEXT,
  ADD COLUMN application_open_key UUID,
  ADD CONSTRAINT neo_verification_application_scope CHECK (
    (application_instance_id IS NULL AND application_submission_id IS NULL AND application_open_key IS NULL)
    OR (application_instance_id IS NOT NULL AND application_submission_id IS NOT NULL
      AND application_open_key IS NOT NULL AND definition_id IS NOT NULL)
  ),
  ADD CONSTRAINT neo_verification_application_submission_fk
    FOREIGN KEY (workspace_id, application_instance_id, application_submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE;

CREATE UNIQUE INDEX idx_neo_verification_application_open
  ON neo_verification_requests (workspace_id, application_instance_id, application_submission_id, application_open_key)
  WHERE application_open_key IS NOT NULL;
