ALTER TABLE homes_listing_media ADD COLUMN room_label TEXT;
ALTER TABLE homes_listing_media ADD COLUMN capture_date TEXT;

CREATE TABLE homes_media_preference (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  mode TEXT NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard','data_light','photos_only','text_only')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id)
);

CREATE TABLE homes_media_dispatches (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  match_id TEXT NOT NULL REFERENCES homes_matches(id),
  category TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared','accepted','failed')),
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id, source_event_id)
);

CREATE TABLE homes_media_chapters (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  media_id TEXT NOT NULL REFERENCES homes_listing_media(id) ON DELETE CASCADE,
  chapter_index INTEGER NOT NULL CHECK (chapter_index >= 0),
  start_seconds INTEGER NOT NULL CHECK (start_seconds >= 0),
  duration_seconds NUMERIC(8,2) NOT NULL CHECK (duration_seconds > 0 AND duration_seconds <= 61),
  total_duration_seconds NUMERIC(8,2) NOT NULL CHECK (total_duration_seconds > 0),
  storage_key TEXT NOT NULL UNIQUE,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 16000000),
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, media_id, chapter_index)
);

CREATE TABLE homes_media_images (
  tenant_id TEXT NOT NULL,
  media_id TEXT NOT NULL REFERENCES homes_listing_media(id) ON DELETE CASCADE,
  storage_key TEXT NOT NULL UNIQUE,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5000000),
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, media_id)
);

CREATE TABLE homes_media_cleanup (
  storage_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  media_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
