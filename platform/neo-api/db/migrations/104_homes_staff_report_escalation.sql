ALTER TABLE homes_listing_reports
  ADD COLUMN escalation_reason TEXT,
  ADD COLUMN escalated_by_user_id TEXT,
  ADD COLUMN escalated_at TEXT,
  ADD CONSTRAINT homes_listing_reports_escalation_fields_check CHECK (
    (escalation_reason IS NULL AND escalated_by_user_id IS NULL AND escalated_at IS NULL)
    OR (escalation_reason IS NOT NULL AND btrim(escalation_reason) <> ''
      AND escalated_by_user_id IS NOT NULL AND btrim(escalated_by_user_id) <> ''
      AND escalated_at IS NOT NULL AND btrim(escalated_at) <> '')
  );
