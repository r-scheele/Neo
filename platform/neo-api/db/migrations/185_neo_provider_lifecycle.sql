CREATE TABLE neo_provider_lifecycle_environments (
  environment TEXT PRIMARY KEY CHECK (environment IN ('local', 'test', 'staging', 'production')),
  selection_generation INTEGER NOT NULL DEFAULT 0 CHECK (selection_generation >= 0),
  admission_stopped BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO neo_provider_lifecycle_environments (environment)
VALUES ('local'), ('test'), ('staging'), ('production');

ALTER TABLE neo_provider_targets
  ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'inactive'
    CHECK (lifecycle_state IN ('inactive', 'active', 'suspended', 'revoked', 'retired')),
  ADD COLUMN lifecycle_generation INTEGER NOT NULL DEFAULT 0 CHECK (lifecycle_generation >= 0),
  ADD COLUMN selected_revision_id TEXT,
  ADD COLUMN revocation_fence INTEGER NOT NULL DEFAULT 0 CHECK (revocation_fence >= 0),
  ADD COLUMN allow_continuation BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN health_ready BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN health_observed_at TIMESTAMPTZ,
  ADD COLUMN health_expires_at TIMESTAMPTZ,
  ADD CONSTRAINT neo_provider_selected_revision_fk FOREIGN KEY (id, selected_revision_id)
    REFERENCES neo_provider_revisions(target_id, id) ON DELETE RESTRICT,
  ADD CHECK (CASE lifecycle_state
    WHEN 'active' THEN selected_revision_id IS NOT NULL
    WHEN 'suspended' THEN selected_revision_id IS NOT NULL
    WHEN 'revoked' THEN TRUE
    ELSE selected_revision_id IS NULL END),
  ADD CHECK (NOT allow_continuation OR lifecycle_state = 'suspended'),
  ADD CHECK ((health_observed_at IS NULL AND health_expires_at IS NULL AND NOT health_ready)
    OR (health_observed_at IS NOT NULL AND health_expires_at > health_observed_at AND health_expires_at IS NOT NULL));

CREATE TABLE neo_provider_operation_denies (
  target_id TEXT NOT NULL REFERENCES neo_provider_targets(id) ON DELETE RESTRICT,
  operation_key TEXT NOT NULL,
  PRIMARY KEY (target_id, operation_key)
);

CREATE TABLE neo_provider_operation_certifications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  target_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  revision_digest TEXT NOT NULL CHECK (revision_digest ~ '^[0-9a-f]{64}$'),
  revocation_fence INTEGER NOT NULL CHECK (revocation_fence >= 0),
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  destination TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  credential_binding TEXT,
  callback_binding TEXT,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  checks JSONB NOT NULL CHECK (jsonb_typeof(checks) = 'array'),
  observed_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > observed_at AND expires_at <= observed_at + INTERVAL '2160 hours'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE NULLS NOT DISTINCT (target_id, revision_id, revision_digest, revocation_fence, capability_id, capability_version,
    operation_key, destination, adapter_version, credential_binding, callback_binding, observed_at),
  FOREIGN KEY (target_id, revision_id) REFERENCES neo_provider_revisions(target_id, id) ON DELETE RESTRICT
);

CREATE INDEX neo_provider_operation_certifications_scope ON neo_provider_operation_certifications
  (target_id, revision_id, operation_key, revocation_fence, observed_at DESC, recorded_at DESC, id DESC);

CREATE TABLE neo_provider_operation_certification_revocations (
  certification_id TEXT PRIMARY KEY REFERENCES neo_provider_operation_certifications(id) ON DELETE RESTRICT,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION neo_provider_operation_evidence_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Provider operation evidence is immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER neo_provider_operation_certification_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON neo_provider_operation_certifications
  FOR EACH STATEMENT EXECUTE FUNCTION neo_provider_operation_evidence_immutable();

CREATE TRIGGER neo_provider_operation_revocation_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON neo_provider_operation_certification_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION neo_provider_operation_evidence_immutable();

ALTER TABLE outbox_commands
  ADD COLUMN registry_revision_id TEXT,
  ADD COLUMN registry_operation_key TEXT,
  ADD COLUMN registry_revocation_fence INTEGER,
  ADD CONSTRAINT outbox_registry_pin_complete CHECK (
    num_nonnulls(registry_revision_id, registry_operation_key, registry_revocation_fence) IN (0, 3)
    AND (registry_operation_key IS NULL OR registry_operation_key <> '')
    AND (registry_revocation_fence IS NULL OR registry_revocation_fence >= 0)),
  ADD CONSTRAINT outbox_registry_revision_fk FOREIGN KEY (provider, registry_revision_id)
    REFERENCES neo_provider_revisions(target_id, id) ON DELETE RESTRICT;
