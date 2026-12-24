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

-- Workspace deletion and participant erasure of the managed reminder. Outbox and confirmation rows carry no foreign
-- key to either owner, so their identifying fields, pin and recovery references are cleared here. A marked attempt
-- that has not settled keeps only the non-personal fact that its outcome is unknown.
CREATE FUNCTION neo_provider_erase_managed_reminders(erased_workspace TEXT, erased_participant TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  erased_at TEXT := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  approvals TEXT[];
  subjects TEXT[];
BEGIN
  SELECT COALESCE(array_agg(id), '{}'), COALESCE(array_agg(subject_id), '{}') INTO approvals, subjects
  FROM (
    SELECT id, subject_id FROM platform_pending_confirmations
    WHERE domain = 'neo-workspace' AND action_type = 'reminder_create'
      AND (tenant_id = erased_workspace OR actor_id = erased_participant OR subject_id = erased_participant)
    ORDER BY id FOR UPDATE
  ) AS owned;

  UPDATE outbox_commands SET
    privacy_erased_at = erased_at, canonical_payload_json = '{}',
    response_json = CASE
      WHEN status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started')
        THEN '{"dispatchState":"started","outcome":"unknown"}'
      WHEN status = 'completed' THEN '{"dispatchState":"started","outcome":"settled"}'
      ELSE NULL END,
    status = CASE
      WHEN status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started')
        THEN 'reconciling'
      WHEN status IN ('pending', 'retry', 'processing') THEN 'cancelled'
      ELSE status END,
    reconciliation_status = CASE
      WHEN status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started')
        THEN 'pending'
      ELSE reconciliation_status END,
    error_type = CASE
      WHEN status = 'reconciling' OR (status = 'processing' AND response_json::jsonb ->> 'dispatchState' = 'started')
        THEN 'ErasedDispatchNeedsReview'
      ELSE error_type END,
    provider_reference = NULL, provider = '[erased]', action_id = NULL, error_message = NULL,
    registry_revision_id = NULL, registry_operation_key = NULL, registry_revocation_fence = NULL,
    lease_owner = NULL, lease_expires_at = NULL, aggregate_id = 'erased:' || id, trace_id = 'erased:' || id,
    idempotency_key = 'erased:' || id, updated_at = erased_at
  WHERE domain = 'neo-workspace' AND command_type = 'neo_provider_capability'
    AND command_contract_version = 'neo-fixture-reminder-create-v1' AND privacy_erased_at IS NULL
    AND (tenant_id = erased_workspace OR action_id = ANY(approvals));

  DELETE FROM outbox_aggregate_sequences sequence
  WHERE sequence.aggregate_type = 'neo_provider_capability' AND sequence.aggregate_id = ANY(subjects)
    AND NOT EXISTS (SELECT 1 FROM outbox_commands command WHERE command.aggregate_type = sequence.aggregate_type
      AND command.aggregate_id = sequence.aggregate_id AND command.privacy_erased_at IS NULL);

  UPDATE platform_pending_confirmations SET
    canonical_payload_json = '{}', result_json = NULL, displayed_summary = 'Personal data deleted',
    actor_id = 'deleted:' || id, subject_id = 'deleted:' || id, session_id = 'deleted:' || id,
    idempotency_key = 'deleted:' || id, payload_digest = 'deleted:' || id, confirmation_digest = NULL,
    confirmation_event_id = NULL, updated_at = erased_at,
    status = CASE WHEN status IN ('awaiting_confirmation', 'executing') THEN 'invalidated' ELSE status END
  WHERE id = ANY(approvals);
END;
$$;

CREATE FUNCTION neo_provider_erase_on_workspace_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM neo_provider_erase_managed_reminders(OLD.id, NULL);
  RETURN OLD;
END;
$$;

CREATE TRIGGER neo_provider_erase_workspace BEFORE DELETE ON neo_workspaces
  FOR EACH ROW EXECUTE FUNCTION neo_provider_erase_on_workspace_delete();

CREATE FUNCTION neo_provider_erase_on_participant_erasure() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM neo_provider_erase_managed_reminders(NULL, NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_provider_erase_participant AFTER UPDATE OF identity_state ON users
  FOR EACH ROW WHEN (OLD.identity_state IS DISTINCT FROM NEW.identity_state AND NEW.identity_state = 'erased')
  EXECUTE FUNCTION neo_provider_erase_on_participant_erasure();
