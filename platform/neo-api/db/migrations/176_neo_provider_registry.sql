CREATE TABLE neo_provider_definitions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  provider_key TEXT NOT NULL UNIQUE
);

CREATE TABLE neo_provider_targets (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  provider_id TEXT NOT NULL REFERENCES neo_provider_definitions(id) ON DELETE RESTRICT,
  target_key TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('local', 'test', 'staging', 'production')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  draft_manifest JSONB,
  draft_digest TEXT CHECK (draft_digest ~ '^[0-9a-f]{64}$'),
  draft_source TEXT CHECK (draft_source IN ('direct', 'import', 'ai')),
  CHECK ((generation = 0 AND draft_manifest IS NULL AND draft_digest IS NULL AND draft_source IS NULL)
    OR (generation > 0 AND jsonb_typeof(draft_manifest) = 'object' AND draft_manifest IS NOT NULL
      AND draft_digest IS NOT NULL AND draft_source IS NOT NULL)),
  UNIQUE (provider_id, environment, target_key)
);

CREATE TABLE neo_provider_revisions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  target_id TEXT NOT NULL REFERENCES neo_provider_targets(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  source TEXT NOT NULL CHECK (source IN ('direct', 'import', 'ai')),
  schema_version TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object' AND (manifest->>'schemaVersion' = schema_version) IS TRUE),
  reason TEXT NOT NULL CHECK (reason IN ('configuration', 'correction', 'migration', 'compatibility', 'credential_rotation')),
  changed_fields JSONB NOT NULL CHECK (jsonb_typeof(changed_fields) = 'array'),
  previous_revision_id TEXT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (target_id, revision),
  UNIQUE (target_id, id),
  FOREIGN KEY (target_id, previous_revision_id) REFERENCES neo_provider_revisions(target_id, id) ON DELETE RESTRICT
);

CREATE FUNCTION neo_provider_revision_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Provider identities and published revisions are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER neo_provider_revision_no_change
  BEFORE UPDATE OR DELETE ON neo_provider_revisions
  FOR EACH ROW EXECUTE FUNCTION neo_provider_revision_immutable();

CREATE TRIGGER neo_provider_revision_no_truncate
  BEFORE TRUNCATE ON neo_provider_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION neo_provider_revision_immutable();

CREATE TRIGGER neo_provider_definition_key_no_change
  BEFORE UPDATE OF id, provider_key ON neo_provider_definitions
  FOR EACH ROW EXECUTE FUNCTION neo_provider_revision_immutable();

CREATE TRIGGER neo_provider_target_identity_no_change
  BEFORE UPDATE OF id, provider_id, target_key, environment ON neo_provider_targets
  FOR EACH ROW EXECUTE FUNCTION neo_provider_revision_immutable();

ALTER TABLE neo_external_connections
  ADD COLUMN registry_target_id TEXT REFERENCES neo_provider_targets(id) ON DELETE RESTRICT;

CREATE INDEX neo_external_connections_registry_target
  ON neo_external_connections (registry_target_id) WHERE registry_target_id IS NOT NULL;

INSERT INTO neo_provider_definitions (provider_key)
SELECT DISTINCT provider FROM neo_external_connections;
