-- A worker retry reuses the quota decision for the same verified inbox event.
SET LOCAL lock_timeout = '2s';
ALTER TABLE inbox_events ADD COLUMN paid_ai_allowed BOOLEAN;
ALTER TABLE inbox_events ADD COLUMN paid_speech_allowed BOOLEAN;

COMMENT ON COLUMN inbox_events.paid_ai_allowed IS 'Internal participant-linked quota metadata. Clear after 24 hours from completion or immediately on participant erasure.';
COMMENT ON COLUMN inbox_events.paid_speech_allowed IS 'Internal participant-linked quota metadata. Clear after 24 hours from completion or immediately on participant erasure.';

CREATE INDEX idx_inbox_paid_decision_expiry ON inbox_events (completed_at, id)
  WHERE status = 'completed' AND (paid_ai_allowed IS NOT NULL OR paid_speech_allowed IS NOT NULL);
