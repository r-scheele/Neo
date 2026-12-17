CREATE TABLE neo_billing_plan_versions (
  id TEXT PRIMARY KEY,
  plan_key TEXT NOT NULL CHECK (plan_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  version INTEGER NOT NULL CHECK (version > 0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 120),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  limits JSONB NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  amount_minor_units BIGINT CHECK (amount_minor_units BETWEEN 0 AND 1000000000000),
  currency TEXT CHECK (currency ~ '^[A-Z]{3}$'),
  CHECK ((amount_minor_units IS NULL) = (currency IS NULL)),
  UNIQUE (plan_key, version)
);

CREATE TABLE neo_workspace_subscriptions (
  workspace_id TEXT PRIMARY KEY REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  plan_version_id TEXT NOT NULL REFERENCES neo_billing_plan_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('trial', 'active', 'overdue', 'cancelled')),
  period_starts_at TIMESTAMPTZ NOT NULL,
  period_ends_at TIMESTAMPTZ NOT NULL,
  trial_ends_at TIMESTAMPTZ,
  grace_ends_at TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (period_ends_at > period_starts_at),
  CHECK ((status = 'trial') = (trial_ends_at IS NOT NULL)),
  CHECK ((status = 'overdue') = (grace_ends_at IS NOT NULL))
);

CREATE TABLE neo_billing_subscription_events (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN ('start_trial', 'activate', 'change_plan', 'cancel', 'resume', 'overdue', 'renew')),
  command_digest TEXT NOT NULL CHECK (length(command_digest) = 64),
  plan_version_id TEXT NOT NULL REFERENCES neo_billing_plan_versions(id) ON DELETE RESTRICT,
  state JSONB NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  recorded_sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, operation_key)
);

CREATE TABLE neo_billing_usage_events (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  source TEXT NOT NULL CHECK (source ~ '^[a-z][a-z0-9_-]{0,63}$'),
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 128),
  metric TEXT NOT NULL CHECK (metric IN ('messages', 'storage_bytes', 'ai_units', 'team_seats', 'automation_runs')),
  delta BIGINT NOT NULL CHECK (delta <> 0),
  used_after BIGINT NOT NULL CHECK (used_after >= 0),
  allowance BIGINT NOT NULL CHECK (allowance >= 0),
  plan_version_id TEXT REFERENCES neo_billing_plan_versions(id) ON DELETE RESTRICT,
  period_starts_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, source, operation_id),
  CHECK (delta > 0 OR metric IN ('storage_bytes', 'team_seats'))
);

CREATE INDEX idx_neo_billing_usage_totals
  ON neo_billing_usage_events (workspace_id, metric, period_starts_at);

CREATE TABLE neo_billing_invoices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  plan_version_id TEXT NOT NULL REFERENCES neo_billing_plan_versions(id) ON DELETE RESTRICT,
  period_starts_at TIMESTAMPTZ NOT NULL,
  period_ends_at TIMESTAMPTZ NOT NULL,
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units BETWEEN 1 AND 1000000000000),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (period_ends_at > period_starts_at),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, period_starts_at)
);

CREATE TABLE neo_billing_invoice_receipts (
  workspace_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$'),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units BETWEEN 1 AND 1000000000000),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  disposition TEXT NOT NULL CHECK (disposition IN ('matched', 'mismatch', 'duplicate_payment')),
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (provider, event_id),
  FOREIGN KEY (workspace_id, invoice_id)
    REFERENCES neo_billing_invoices(workspace_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX uq_neo_billing_invoice_matched
  ON neo_billing_invoice_receipts (workspace_id, invoice_id) WHERE disposition = 'matched';

CREATE FUNCTION reject_neo_billing_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Billing evidence cannot be rewritten' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER neo_billing_subscription_events_immutable
  BEFORE UPDATE OR DELETE ON neo_billing_subscription_events
  FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_usage_events_immutable
  BEFORE UPDATE OR DELETE ON neo_billing_usage_events
  FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_invoices_immutable
  BEFORE UPDATE OR DELETE ON neo_billing_invoices
  FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_invoice_receipts_immutable
  BEFORE UPDATE OR DELETE ON neo_billing_invoice_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_subscription_events_no_truncate
  BEFORE TRUNCATE ON neo_billing_subscription_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_usage_events_no_truncate
  BEFORE TRUNCATE ON neo_billing_usage_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_invoices_no_truncate
  BEFORE TRUNCATE ON neo_billing_invoices
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE TRIGGER neo_billing_receipts_no_truncate
  BEFORE TRUNCATE ON neo_billing_invoice_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_billing_event_mutation();

CREATE FUNCTION reject_neo_billing_plan_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.plan_key, NEW.version, NEW.display_name, NEW.limits, NEW.amount_minor_units, NEW.currency)
    IS DISTINCT FROM (OLD.id, OLD.plan_key, OLD.version, OLD.display_name, OLD.limits, OLD.amount_minor_units, OLD.currency) THEN
    RAISE EXCEPTION 'Create a new billing plan version to change its configuration' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_billing_plan_versions_immutable_terms
  BEFORE UPDATE ON neo_billing_plan_versions
  FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_plan_rewrite();
