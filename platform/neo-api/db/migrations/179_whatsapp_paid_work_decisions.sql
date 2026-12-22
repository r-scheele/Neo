-- A worker retry reuses the quota decision for the same verified inbox event.
ALTER TABLE inbox_events ADD COLUMN paid_ai_allowed BOOLEAN;
ALTER TABLE inbox_events ADD COLUMN paid_speech_allowed BOOLEAN;
