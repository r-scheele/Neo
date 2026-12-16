ALTER TABLE neo_programme_submissions
  DROP CONSTRAINT neo_programme_submission_creator,
  ADD CONSTRAINT neo_programme_submission_creator CHECK (
    (created_by_actor_type = 'user' AND created_by_user_id IS NOT NULL)
    OR (created_by_actor_type = 'public_token' AND created_by_user_id IS NULL)
  );

CREATE TABLE neo_public_registration_starts (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  programme_grant_id TEXT NOT NULL,
  operation_digest TEXT NOT NULL CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
  form_grant_id TEXT NOT NULL,
  status_grant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, programme_grant_id, operation_digest),
  UNIQUE (workspace_id, instance_id, submission_id),
  CHECK (programme_grant_id <> form_grant_id AND programme_grant_id <> status_grant_id AND form_grant_id <> status_grant_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_form_drafts(workspace_id, instance_id, submission_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, programme_grant_id) REFERENCES neo_public_access_tokens(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, form_grant_id) REFERENCES neo_public_access_tokens(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, status_grant_id) REFERENCES neo_public_access_tokens(workspace_id, id) ON DELETE CASCADE
);
