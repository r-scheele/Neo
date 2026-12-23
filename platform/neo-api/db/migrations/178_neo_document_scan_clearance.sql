ALTER TABLE neo_document_revisions
  ADD COLUMN scan_state TEXT CHECK (scan_state IN ('pending', 'accepted', 'rejected', 'infected', 'unsupported', 'failed', 'timed_out', 'unavailable')),
  ADD COLUMN scan_attempts INTEGER NOT NULL DEFAULT 0 CHECK (scan_attempts BETWEEN 0 AND 3),
  ADD COLUMN scan_digest TEXT,
  ADD COLUMN legacy_scan_retry_at TEXT,
  ADD COLUMN legacy_scan_reason TEXT CHECK (legacy_scan_reason IN ('infected', 'unsupported', 'missing', 'changed')),
  ADD COLUMN legacy_copy_prior_status TEXT CHECK (legacy_copy_prior_status IN ('awaiting_review', 'accepted')),
  ADD COLUMN legacy_copy_satisfied_at TEXT,
  ADD COLUMN legacy_loss_confirmed_at TEXT,
  ADD COLUMN legacy_recovery_attempted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT neo_document_published_scan_state CHECK (
    status NOT IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
    OR scan_state IS NULL OR scan_state = 'accepted'
  ),
  ADD CONSTRAINT neo_document_legacy_scan_metadata CHECK (
    (legacy_scan_reason IS NULL AND legacy_scan_retry_at IS NULL) OR scan_state IS NULL
  ),
  ADD CONSTRAINT neo_document_scan_digest_matches_revision CHECK (
    CASE WHEN scan_state = 'accepted' THEN scan_digest IS NOT NULL AND scan_digest IS NOT DISTINCT FROM content_hash
      ELSE scan_digest IS NULL END
  );

-- An automatic scan refusal can request a replacement without claiming a staff decision.
ALTER TABLE neo_document_review_events
  ALTER COLUMN reviewer_user_id DROP NOT NULL,
  ADD CONSTRAINT neo_document_system_review_only_replacement CHECK (
    reviewer_user_id IS NOT NULL OR decision = 'replacement_requested'
  );

ALTER TABLE neo_public_access_tokens
  ADD COLUMN correction_form_grant_id TEXT REFERENCES neo_public_access_tokens(id) ON DELETE CASCADE,
  ADD COLUMN correction_submitted_at TEXT,
  ADD CONSTRAINT neo_public_correction_scope CHECK (
    (correction_form_grant_id IS NULL AND correction_submitted_at IS NULL)
    OR (correction_form_grant_id IS NOT NULL AND correction_submitted_at IS NOT NULL AND scope_type = 'submission')
  );

CREATE INDEX idx_neo_public_correction_form_grant
  ON neo_public_access_tokens (correction_form_grant_id) WHERE correction_form_grant_id IS NOT NULL;

CREATE INDEX idx_neo_document_legacy_scan
  ON neo_document_revisions (workspace_id, legacy_scan_retry_at NULLS FIRST, id)
  WHERE scan_state IS NULL AND (legacy_scan_reason IS NULL OR legacy_scan_reason IN ('missing', 'changed'))
    AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested');


-- Clear scan fingerprints even when the previous release runs its cleanup query.
CREATE FUNCTION neo_document_clear_scan_on_purge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'purged' THEN
    NEW.scan_state := NULL;
    NEW.scan_attempts := 0;
    NEW.scan_digest := NULL;
    NEW.legacy_scan_retry_at := NULL;
    NEW.legacy_copy_prior_status := NULL;
    NEW.legacy_loss_confirmed_at := NULL;
    NEW.legacy_recovery_attempted := FALSE;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_document_clear_scan_on_purge
  BEFORE UPDATE OF status ON neo_document_revisions
  FOR EACH ROW EXECUTE FUNCTION neo_document_clear_scan_on_purge();
