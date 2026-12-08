CREATE UNIQUE INDEX homes_participants_tenant_identity ON homes_participants (tenant_id, id);

CREATE TABLE homes_profile_photos (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  version TEXT NOT NULL UNIQUE,
  storage_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type = 'image/jpeg'),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5000000),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id),
  FOREIGN KEY (tenant_id, participant_id) REFERENCES homes_participants (tenant_id, id) ON DELETE CASCADE
);
