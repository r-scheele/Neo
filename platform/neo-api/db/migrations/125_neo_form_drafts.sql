ALTER TABLE neo_application_definitions
  ADD COLUMN form_publish_requires_confirmation BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE neo_programme_submissions
  ALTER COLUMN created_by_user_id DROP NOT NULL,
  ADD COLUMN created_by_actor_type TEXT NOT NULL DEFAULT 'user',
  ADD CONSTRAINT neo_programme_submission_creator CHECK (
    (created_by_actor_type = 'user' AND created_by_user_id IS NOT NULL)
    OR (created_by_actor_type = 'public_token' AND created_by_user_id IS NULL AND kind = 'participant')
  );

CREATE TABLE neo_form_drafts (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  form_key TEXT NOT NULL CHECK (form_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  ready_to_submit BOOLEAN NOT NULL DEFAULT FALSE,
  duplicate_key TEXT CHECK (duplicate_key ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, instance_id, submission_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_neo_form_drafts_duplicate_key ON neo_form_drafts (workspace_id, instance_id, form_key, duplicate_key)
  WHERE duplicate_key IS NOT NULL;


ALTER TABLE neo_public_access_tokens
  ADD CONSTRAINT neo_public_access_tokens_workspace_id_unique UNIQUE (workspace_id, id);

CREATE TABLE neo_form_submission_receipts (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  public_access_token_id TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, instance_id, submission_id, revision, public_access_token_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_form_drafts(workspace_id, instance_id, submission_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, public_access_token_id)
    REFERENCES neo_public_access_tokens(workspace_id, id) ON DELETE CASCADE
);
