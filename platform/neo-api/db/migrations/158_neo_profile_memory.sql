CREATE TABLE neo_profile_memory (
  tenant_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('profile', 'preference', 'stable_fact')),
  purpose TEXT NOT NULL CHECK (purpose = 'programme_insights'),
  consent_source_event UUID NOT NULL,
  consented_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > consented_at),
  value TEXT,
  source_event UUID,
  recorded_at TIMESTAMPTZ,
  provenance TEXT CHECK (provenance = 'participant_confirmed'),
  confidence TEXT CHECK (confidence = 'confirmed'),
  PRIMARY KEY (tenant_id, participant_id, category, purpose),
  CHECK ((value IS NULL AND source_event IS NULL AND recorded_at IS NULL AND provenance IS NULL AND confidence IS NULL)
      OR (value IS NOT NULL AND source_event IS NOT NULL AND recorded_at IS NOT NULL AND provenance IS NOT NULL AND confidence IS NOT NULL)),
  CHECK (value IS NULL OR
    (category = 'profile' AND value IN ('operations', 'finance')) OR
    (category = 'preference' AND value IN ('brief', 'standard')) OR
    (category = 'stable_fact' AND value IN ('weekly', 'monthly')))
);

CREATE INDEX neo_profile_memory_expiry ON neo_profile_memory (expires_at);
CREATE INDEX neo_profile_memory_participant ON neo_profile_memory (participant_id);

CREATE TABLE neo_profile_memory_events (
  sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('profile', 'preference', 'stable_fact')),
  purpose TEXT NOT NULL CHECK (purpose = 'programme_insights'),
  source_event UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('grant', 'save', 'delete', 'withdraw')),
  supersedes_source_event UUID,
  occurred_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > occurred_at),
  UNIQUE (tenant_id, participant_id, source_event)
);

CREATE INDEX neo_profile_memory_events_scope
  ON neo_profile_memory_events (tenant_id, participant_id, category, purpose, sequence DESC);
CREATE INDEX neo_profile_memory_events_expiry ON neo_profile_memory_events (expires_at);
CREATE INDEX neo_profile_memory_events_participant ON neo_profile_memory_events (participant_id);
