ALTER TABLE neo_document_revisions
  ADD COLUMN scan_state TEXT CHECK (scan_state IN ('pending', 'accepted', 'rejected', 'infected', 'unsupported', 'failed', 'timed_out', 'unavailable')),
  ADD COLUMN scan_attempts INTEGER NOT NULL DEFAULT 0 CHECK (scan_attempts BETWEEN 0 AND 3),
  ADD COLUMN scan_digest TEXT,
  ADD COLUMN legacy_scan_retry_at TEXT,
  ADD COLUMN legacy_scan_reason TEXT CHECK (legacy_scan_reason IN ('infected', 'unsupported', 'missing', 'changed')),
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

CREATE INDEX idx_neo_document_legacy_scan
  ON neo_document_revisions (workspace_id, legacy_scan_retry_at NULLS FIRST, id)
  WHERE scan_state IS NULL AND (legacy_scan_reason IS NULL OR legacy_scan_reason IN ('missing', 'changed'))
    AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested');
