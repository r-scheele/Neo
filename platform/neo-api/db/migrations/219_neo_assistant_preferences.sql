CREATE TABLE neo_assistant_preferences (
  tenant_id TEXT NOT NULL REFERENCES canonical_participant_tenants(tenant_id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose = 'assistant_replies'),
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  source_event_id TEXT NOT NULL CHECK (length(source_event_id) BETWEEN 1 AND 240),
  consented_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > consented_at),
  PRIMARY KEY (tenant_id, participant_id, purpose, kind),
  CHECK ((kind = 'language' AND value IN ('english', 'pidgin'))
      OR (kind = 'length' AND value IN ('brief', 'standard')))
);
CREATE INDEX neo_assistant_preferences_participant ON neo_assistant_preferences(participant_id);
CREATE INDEX neo_assistant_preferences_expiry ON neo_assistant_preferences(expires_at);
