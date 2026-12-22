-- A worker retry reuses the quota decision for the same verified inbox event.
ALTER TABLE inbox_events ADD COLUMN paid_ai_allowed BOOLEAN;
ALTER TABLE inbox_events ADD COLUMN paid_speech_allowed BOOLEAN;

CREATE INDEX idx_inbox_paid_decision_expiry ON inbox_events (completed_at, id)
  WHERE status = 'completed' AND (paid_ai_allowed IS NOT NULL OR paid_speech_allowed IS NOT NULL);
