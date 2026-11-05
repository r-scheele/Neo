CREATE TABLE homes_mobile_auth_challenges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  canonical_phone TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('whatsapp_code', 'whatsapp_link')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, route_id, code_hash),
  CHECK (tenant_id <> '' AND route_id <> '' AND canonical_phone <> '' AND code_hash <> '' AND attempts >= 0)
);

CREATE INDEX idx_homes_mobile_auth_challenges_phone
  ON homes_mobile_auth_challenges(tenant_id, canonical_phone, created_at, id);

CREATE TABLE homes_mobile_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  canonical_phone TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('native', 'web')),
  device_label TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(tenant_id, token_hash),
  CHECK (tenant_id <> '' AND route_id <> '' AND participant_id <> '' AND token_hash <> '')
);

CREATE INDEX idx_homes_mobile_sessions_participant
  ON homes_mobile_sessions(tenant_id, participant_id, created_at, id);

CREATE TABLE homes_mobile_session_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES homes_mobile_sessions(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES homes_participants(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, session_id, event_type, source_event_id)
);
