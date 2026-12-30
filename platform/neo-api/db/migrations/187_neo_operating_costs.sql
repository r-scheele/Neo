-- neo:dialect=postgres
CREATE FUNCTION neo_cost_immutable() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Operating cost evidence is append-only' USING ERRCODE = '23514';
END;
$$;

-- Each tier starts at an inclusive quantity and gives the price per native unit.
CREATE FUNCTION neo_cost_valid_tiers(tiers JSONB) RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  tier JSONB;
  previous NUMERIC;
  start_at NUMERIC;
BEGIN
  IF jsonb_typeof(tiers) <> 'array' OR jsonb_array_length(tiers) NOT BETWEEN 1 AND 100 THEN
    RETURN FALSE;
  END IF;
  FOR tier IN SELECT value FROM jsonb_array_elements(tiers) LOOP
    IF COALESCE(tier->>'from', '') !~ '^[0-9]{1,18}(\.[0-9]{1,18})?$'
      OR COALESCE(tier->>'minorPerUnit', '') !~ '^[0-9]{1,18}(\.[0-9]{1,18})?$' THEN
      RETURN FALSE;
    END IF;
    start_at := (tier->>'from')::NUMERIC;
    IF (previous IS NULL AND start_at <> 0) OR start_at <= previous THEN
      RETURN FALSE;
    END IF;
    previous := start_at;
  END LOOP;
  RETURN TRUE;
END;
$$;

CREATE TABLE neo_cost_rates (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  product TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL,
  market TEXT NOT NULL,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  effective_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ CHECK (expires_at > effective_at),
  tiers JSONB CHECK (neo_cost_valid_tiers(tiers)),
  source_record JSONB,
  volume_group TEXT,
  monthly_free_units NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (monthly_free_units >= 0 AND monthly_free_units <> 'NaN'),
  markup_bps INTEGER NOT NULL DEFAULT 0 CHECK (markup_bps BETWEEN 0 AND 100000),
  source_url TEXT NOT NULL CHECK (source_url ~ '^https://[^[:space:]]+$'),
  verified_on DATE NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated', 'unverified')),
  CHECK (confidence <> 'unverified' OR tiers IS NULL),
  import_sequence BIGINT GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX idx_neo_cost_rate_lookup ON neo_cost_rates
  (provider,product,model,operation,market,category,unit,effective_at DESC,import_sequence DESC);

CREATE TABLE neo_cost_fx_rates (
  id TEXT PRIMARY KEY,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$' AND currency <> 'NGN'),
  effective_on DATE NOT NULL,
  expires_on DATE CHECK (expires_on > effective_on),
  ngn_minor_per_minor NUMERIC(36,18) NOT NULL CHECK (ngn_minor_per_minor > 0 AND ngn_minor_per_minor <> 'NaN'),
  source_url TEXT NOT NULL CHECK (source_url ~ '^https://[^[:space:]]+$'),
  verified_on DATE NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated')),
  UNIQUE (currency, effective_on)
);

CREATE TRIGGER neo_cost_rates_immutable BEFORE UPDATE OR DELETE ON neo_cost_rates
  FOR EACH ROW EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_fx_rates_immutable BEFORE UPDATE OR DELETE ON neo_cost_fx_rates
  FOR EACH ROW EXECUTE FUNCTION neo_cost_immutable();

CREATE TABLE neo_cost_events (
  id UUID PRIMARY KEY,
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  scope_key TEXT GENERATED ALWAYS AS (coalesce('workspace:' || workspace_id, 'participant:' || participant_id, 'overhead')) STORED,
  task_id TEXT,
  activity_id TEXT,
  conversation_id TEXT,
  correlation_id TEXT,
  source_operation_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  retry BOOLEAN NOT NULL DEFAULT false,
  capability TEXT NOT NULL,
  budget_category TEXT NOT NULL,
  provider TEXT NOT NULL,
  product TEXT NOT NULL,
  model TEXT NOT NULL,
  operation TEXT NOT NULL,
  market TEXT NOT NULL,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  quantity NUMERIC(36,18) CHECK (quantity >= 0 AND quantity <> 'NaN'),
  free_quantity NUMERIC(36,18) CHECK (free_quantity BETWEEN 0 AND quantity AND free_quantity <> 'NaN'),
  -- Position in neo_cost_volumes: bucket, month, order, units ahead and units counted. Order 0 means not yet counted.
  volume_position JSONB,
  currency TEXT CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor NUMERIC(48,18) CHECK (amount_minor IS NULL OR (amount_minor >= 0 AND amount_minor <> 'NaN' AND currency IS NOT NULL)),
  avoided_ngn_minor NUMERIC(48,18) CHECK (avoided_ngn_minor >= 0 AND avoided_ngn_minor <> 'NaN'),
  rate_id TEXT REFERENCES neo_cost_rates(id),
  fx_rate_id TEXT REFERENCES neo_cost_fx_rates(id),
  fx_ratio NUMERIC(36,18),
  fx_on DATE,
  ngn_minor NUMERIC(48,18) GENERATED ALWAYS AS (CASE WHEN amount_minor = 0 THEN 0 ELSE round(amount_minor * fx_ratio, 18) END) STORED,
  occurred_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  environment TEXT NOT NULL CHECK (environment IN ('local', 'test', 'staging', 'production')),
  disposition TEXT NOT NULL CHECK (disposition IN ('direct', 'overhead')),
  state TEXT NOT NULL CHECK (state IN ('actual', 'estimated', 'pending', 'missing', 'adjusted')),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'unknown', 'cancelled')),
  receipt_ref TEXT,
  reconciliation_ref TEXT,
  corrects_id UUID REFERENCES neo_cost_events(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT neo_cost_revision_shape CHECK ((corrects_id IS NULL AND revision = 0 AND state <> 'adjusted')
    OR (corrects_id IS NOT NULL AND revision > 0 AND state IN ('adjusted', 'actual', 'estimated', 'missing') AND reconciliation_ref IS NOT NULL)),
  CONSTRAINT neo_cost_amount_state CHECK ((state IN ('pending', 'missing')) = (amount_minor IS NULL)),
  CONSTRAINT neo_cost_owner_required CHECK (disposition = 'overhead' OR workspace_id IS NOT NULL OR participant_id IS NOT NULL),
  CONSTRAINT neo_cost_native_ngn CHECK (currency IS DISTINCT FROM 'NGN' OR fx_ratio IS NOT DISTINCT FROM 1),
  UNIQUE (corrects_id, revision)
);

CREATE UNIQUE INDEX idx_neo_cost_attempt ON neo_cost_events
  (environment, scope_key, source_operation_id, attempt_id, category) WHERE corrects_id IS NULL;
CREATE UNIQUE INDEX idx_neo_cost_receipt ON neo_cost_events
  (environment, provider, category, receipt_ref) WHERE receipt_ref IS NOT NULL;
CREATE UNIQUE INDEX idx_neo_cost_reconciliation ON neo_cost_events
  (environment, provider, category, reconciliation_ref) WHERE reconciliation_ref IS NOT NULL;
CREATE INDEX idx_neo_cost_range ON neo_cost_events (environment, scope_key, occurred_at);
CREATE INDEX idx_neo_cost_root ON neo_cost_events ((coalesce(corrects_id, id)));
CREATE INDEX idx_neo_cost_participant ON neo_cost_events (participant_id) WHERE participant_id IS NOT NULL;

CREATE FUNCTION neo_cost_protect_scoped_evidence() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND (
    (OLD.workspace_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM neo_workspaces WHERE id = OLD.workspace_id))
    OR (OLD.participant_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM users WHERE id = OLD.participant_id AND identity_state <> 'erased'))
  ) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Operating cost evidence is append-only' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER neo_cost_events_immutable BEFORE UPDATE OR DELETE ON neo_cost_events
  FOR EACH ROW EXECUTE FUNCTION neo_cost_protect_scoped_evidence();

CREATE FUNCTION neo_cost_erase_participant() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM neo_cost_events WHERE participant_id = OLD.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER neo_cost_erase_participant_update AFTER UPDATE OF identity_state ON users
  FOR EACH ROW WHEN (OLD.identity_state IS DISTINCT FROM NEW.identity_state AND NEW.identity_state = 'erased')
  EXECUTE FUNCTION neo_cost_erase_participant();

-- Provider-account counters contain no tenant, participant, receipt, or message identifiers.
CREATE TABLE neo_cost_volumes (
  environment TEXT NOT NULL,
  bucket_key TEXT NOT NULL,
  month DATE NOT NULL,
  quantity NUMERIC(36,18) NOT NULL CHECK (quantity >= 0 AND quantity <> 'NaN'),
  -- Order of the last line counted, and units given back by lines that others had already followed.
  line_sequence BIGINT NOT NULL DEFAULT 0,
  returned_quantity NUMERIC(36,18) NOT NULL DEFAULT 0,
  PRIMARY KEY (environment, bucket_key, month)
);

CREATE VIEW neo_current_cost_events AS
SELECT event.*, coalesce(corrects_id, id) AS root_id FROM neo_cost_events event
WHERE NOT EXISTS (
  SELECT 1 FROM neo_cost_events later WHERE later.corrects_id=coalesce(event.corrects_id,event.id) AND later.revision > event.revision
);

CREATE FUNCTION neo_cost_weighted_share(amount NUMERIC, weight BIGINT, total_weight BIGINT)
RETURNS NUMERIC(48,18) LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT div(amount * 1000000000000000000 * weight, total_weight) * 0.000000000000000001;
$$;

CREATE TABLE neo_cost_allocation_versions (
  id UUID PRIMARY KEY,
  event_id UUID NOT NULL REFERENCES neo_cost_events(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  basis TEXT NOT NULL CHECK (basis IN ('equal', 'weighted')),
  unallocated_weight BIGINT NOT NULL CHECK (unallocated_weight >= 0),
  total_weight BIGINT NOT NULL CHECK (total_weight > unallocated_weight),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (event_id, version)
);

CREATE TABLE neo_cost_allocation_shares (
  id UUID PRIMARY KEY,
  version_id UUID NOT NULL REFERENCES neo_cost_allocation_versions(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT,
  weight BIGINT NOT NULL CHECK (weight > 0),
  amount_minor NUMERIC(48,18) NOT NULL CHECK (amount_minor >= 0 AND amount_minor <> 'NaN'),
  ngn_minor NUMERIC(48,18) CHECK (ngn_minor >= 0 AND ngn_minor <> 'NaN'),
  CHECK (workspace_id IS NOT NULL OR participant_id IS NOT NULL),
  UNIQUE NULLS NOT DISTINCT (version_id, workspace_id, participant_id, task_id)
);

CREATE INDEX idx_neo_cost_share_workspace ON neo_cost_allocation_shares (workspace_id, version_id);
CREATE INDEX idx_neo_cost_share_participant ON neo_cost_allocation_shares (participant_id) WHERE participant_id IS NOT NULL;

CREATE FUNCTION neo_cost_protect_allocation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND (
    (TG_TABLE_NAME = 'neo_cost_allocation_versions' AND pg_trigger_depth() > 1) OR
    (TG_TABLE_NAME = 'neo_cost_allocation_shares' AND NOT EXISTS (
      SELECT 1 FROM neo_cost_allocation_versions WHERE id = (to_jsonb(OLD)->>'version_id')::uuid))
  ) THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME = 'neo_cost_allocation_shares' AND TG_OP = 'DELETE' AND (
    (OLD.workspace_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM neo_workspaces WHERE id = OLD.workspace_id))
    OR (OLD.participant_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM users WHERE id = OLD.participant_id AND identity_state <> 'erased'))
  ) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Operating cost allocation is append-only' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER neo_cost_allocation_versions_immutable BEFORE UPDATE OR DELETE ON neo_cost_allocation_versions
  FOR EACH ROW EXECUTE FUNCTION neo_cost_protect_allocation();
CREATE TRIGGER neo_cost_allocation_shares_immutable BEFORE UPDATE OR DELETE ON neo_cost_allocation_shares
  FOR EACH ROW EXECUTE FUNCTION neo_cost_protect_allocation();

CREATE OR REPLACE FUNCTION neo_cost_erase_participant() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM neo_cost_allocation_shares WHERE participant_id = OLD.id;
  DELETE FROM neo_cost_events WHERE participant_id = OLD.id;
  RETURN NEW;
END;
$$;

CREATE TABLE neo_cost_budget_limits (
  id UUID PRIMARY KEY,
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  scope_key TEXT GENERATED ALWAYS AS (coalesce('workspace:' || workspace_id, 'participant:' || participant_id)) STORED NOT NULL,
  task_id TEXT,
  environment TEXT NOT NULL CHECK (environment IN ('local', 'test', 'staging', 'production')),
  capability TEXT,
  budget_category TEXT,
  provider TEXT,
  period TEXT NOT NULL CHECK (period IN ('day', 'month')),
  effective_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ CHECK (expires_at > effective_at),
  soft_ngn_minor NUMERIC(48,18) CHECK (soft_ngn_minor >= 0 AND soft_ngn_minor <> 'NaN'),
  hard_ngn_minor NUMERIC(48,18) CHECK (hard_ngn_minor >= 0 AND hard_ngn_minor <> 'NaN'),
  CHECK (soft_ngn_minor <= hard_ngn_minor),
  UNIQUE NULLS NOT DISTINCT (environment,scope_key,participant_id,task_id,capability,budget_category,provider,period,effective_at)
);

CREATE TABLE neo_cost_reservations (
  id UUID PRIMARY KEY,
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  scope_key TEXT GENERATED ALWAYS AS (coalesce('workspace:' || workspace_id, 'participant:' || participant_id)) STORED NOT NULL,
  task_id TEXT,
  environment TEXT NOT NULL CHECK (environment IN ('local', 'test', 'staging', 'production')),
  capability TEXT NOT NULL,
  budget_category TEXT NOT NULL,
  provider TEXT NOT NULL,
  source_operation_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  category TEXT NOT NULL,
  correlation_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  reserved_ngn_minor NUMERIC(48,18) CHECK (reserved_ngn_minor >= 0 AND reserved_ngn_minor <> 'NaN'),
  policy_ids UUID[] NOT NULL,
  soft_limit_ids UUID[] NOT NULL,
  settled_event_id UUID REFERENCES neo_cost_events(id) ON DELETE CASCADE,
  settled_at TIMESTAMPTZ,
  -- NULL for a release decision on work that never held capacity.
  reserved_at TIMESTAMPTZ DEFAULT clock_timestamp(),
  release_reason TEXT CHECK (release_reason ~ '^[a-z][a-z0-9_]{0,79}$'),
  released_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  released_at TIMESTAMPTZ,
  CHECK ((release_reason IS NULL) = (released_at IS NULL)),
  CHECK ((settled_event_id IS NULL AND release_reason IS NULL) = (settled_at IS NULL)),
  UNIQUE (environment,scope_key,source_operation_id,attempt_id,category)
);
CREATE INDEX idx_neo_cost_held_scope ON neo_cost_reservations (environment,scope_key) WHERE settled_at IS NULL;
CREATE INDEX idx_neo_cost_held_participant ON neo_cost_reservations (participant_id) WHERE participant_id IS NOT NULL;
CREATE INDEX idx_neo_cost_limit_participant ON neo_cost_budget_limits (participant_id) WHERE participant_id IS NOT NULL;

CREATE TRIGGER neo_cost_budget_limits_immutable BEFORE UPDATE OR DELETE ON neo_cost_budget_limits
  FOR EACH ROW EXECUTE FUNCTION neo_cost_protect_scoped_evidence();

CREATE TABLE neo_cost_metering_gaps (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  source_operation_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  correlation_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  provider TEXT,
  task_id TEXT,
  budget_category TEXT,
  resolved_at TIMESTAMPTZ,
  resolution_reason TEXT CHECK (resolution_reason ~ '^[a-z][a-z0-9_]{0,79}$'),
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((resolved_at IS NULL) = (resolution_reason IS NULL)),
  PRIMARY KEY (workspace_id,source,source_operation_id)
);

CREATE OR REPLACE FUNCTION neo_cost_erase_participant() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE neo_cost_metering_gaps SET resolved_by_user_id=NULL WHERE resolved_by_user_id=OLD.id;
  DELETE FROM neo_cost_metering_gaps WHERE participant_id = OLD.id;
  UPDATE neo_cost_reservations SET released_by_user_id=NULL WHERE released_by_user_id=OLD.id;
  DELETE FROM neo_cost_reservations WHERE participant_id = OLD.id;
  DELETE FROM neo_cost_budget_limits WHERE participant_id = OLD.id;
  DELETE FROM neo_cost_allocation_shares WHERE participant_id = OLD.id;
  DELETE FROM neo_cost_events WHERE participant_id = OLD.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER neo_cost_rates_no_truncate BEFORE TRUNCATE ON neo_cost_rates
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_fx_rates_no_truncate BEFORE TRUNCATE ON neo_cost_fx_rates
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_events_no_truncate BEFORE TRUNCATE ON neo_cost_events
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_allocation_versions_no_truncate BEFORE TRUNCATE ON neo_cost_allocation_versions
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_allocation_shares_no_truncate BEFORE TRUNCATE ON neo_cost_allocation_shares
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_limits_no_truncate BEFORE TRUNCATE ON neo_cost_budget_limits
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_reservations_no_truncate BEFORE TRUNCATE ON neo_cost_reservations
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_volumes_no_truncate BEFORE TRUNCATE ON neo_cost_volumes
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
CREATE TRIGGER neo_cost_gaps_no_truncate BEFORE TRUNCATE ON neo_cost_metering_gaps
  FOR EACH STATEMENT EXECUTE FUNCTION neo_cost_immutable();
-- neo:dialect=end
