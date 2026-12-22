ALTER TABLE neo_document_revisions
  ADD COLUMN scan_state TEXT CHECK (scan_state IN ('pending', 'accepted', 'rejected', 'infected', 'unsupported', 'failed', 'timed_out', 'unavailable')),
  ADD COLUMN scan_attempts INTEGER NOT NULL DEFAULT 0 CHECK (scan_attempts BETWEEN 0 AND 3),
  ADD COLUMN scan_digest TEXT,
  ADD CONSTRAINT neo_document_scan_digest_matches_revision CHECK (
    CASE WHEN scan_state = 'accepted' THEN scan_digest IS NOT NULL AND scan_digest IS NOT DISTINCT FROM content_hash
      ELSE scan_digest IS NULL END
  );
