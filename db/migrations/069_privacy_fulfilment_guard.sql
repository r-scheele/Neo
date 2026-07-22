-- neo:dialect=postgres
ALTER TABLE privacy_requests DROP CONSTRAINT privacy_requests_status_check;
ALTER TABLE privacy_requests
  ADD CONSTRAINT privacy_requests_status_check
  CHECK (status IN ('pending', 'in_review', 'fulfilment_blocked', 'completed', 'rejected'));
-- neo:dialect=end

DROP INDEX idx_privacy_requests_one_open_deletion_per_phone;
CREATE UNIQUE INDEX idx_privacy_requests_one_open_deletion_per_phone
  ON privacy_requests(phone_number, request_type)
  WHERE request_type = 'deletion' AND status IN ('pending', 'in_review', 'fulfilment_blocked');

CREATE TABLE privacy_fulfilment_assessments (
  id TEXT PRIMARY KEY,
  privacy_request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  plan_version TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('complete', 'blocked', 'review_required')),
  category_results_json TEXT NOT NULL,
  assessed_at TEXT NOT NULL
);

CREATE INDEX idx_privacy_fulfilment_assessments_request
  ON privacy_fulfilment_assessments(privacy_request_id, assessed_at DESC, id DESC);

INSERT INTO privacy_fulfilment_assessments (
  id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at
)
SELECT
  'privacy-review-required-' || id,
  id,
  'neo-privacy-fulfilment-v1',
  'review_required',
  '[{"category":"historical_completion","outcome":"blocked","reasonCode":"historical_completion_unassessed"}]',
  COALESCE(resolved_at, requested_at)
FROM privacy_requests
WHERE status = 'completed';

-- neo:dialect=postgres
CREATE OR REPLACE FUNCTION reject_privacy_fulfilment_assessment_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'privacy_fulfilment_assessments is append-only';
END;
$$;

CREATE TRIGGER privacy_fulfilment_assessments_append_only
BEFORE UPDATE OR DELETE ON privacy_fulfilment_assessments
FOR EACH ROW EXECUTE FUNCTION reject_privacy_fulfilment_assessment_mutation();
-- neo:dialect=end
