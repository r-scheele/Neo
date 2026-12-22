CREATE TABLE neo_provider_definitions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  provider_key TEXT NOT NULL UNIQUE,
  adapter_kind TEXT CHECK (adapter_kind IN ('native', 'declarative'))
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
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (target_id, revision)
);

CREATE FUNCTION neo_provider_revision_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published provider revisions are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER neo_provider_revision_no_change
  BEFORE UPDATE OR DELETE ON neo_provider_revisions
  FOR EACH ROW EXECUTE FUNCTION neo_provider_revision_immutable();

CREATE TRIGGER neo_provider_revision_no_truncate
  BEFORE TRUNCATE ON neo_provider_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION neo_provider_revision_immutable();

INSERT INTO neo_provider_definitions (provider_key)
SELECT DISTINCT provider FROM neo_external_connections;

INSERT INTO neo_provider_targets (provider_id, target_key, environment)
SELECT DISTINCT definition.id, connection.target_ref, workspace.environment
FROM neo_external_connections connection
JOIN neo_workspaces workspace ON workspace.id = connection.workspace_id
JOIN neo_provider_definitions definition ON definition.provider_key = connection.provider;
