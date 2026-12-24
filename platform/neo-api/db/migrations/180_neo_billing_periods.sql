ALTER TABLE neo_billing_plan_versions ADD COLUMN lifecycle_terms JSONB;
ALTER TABLE neo_billing_plan_versions ADD CHECK (
  lifecycle_terms IS NULL OR (
    jsonb_typeof(lifecycle_terms) = 'object'
    AND lifecycle_terms ?& ARRAY['kind', 'audience', 'duration', 'timeZone', 'capabilities', 'renewal', 'refundPolicy']
    AND lifecycle_terms->>'kind' IN ('one_off', 'weekly', 'monthly', 'prepaid', 'trial', 'business')
  ) IS TRUE
);

CREATE OR REPLACE FUNCTION reject_neo_billing_plan_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.plan_key, NEW.version, NEW.display_name, NEW.limits, NEW.amount_minor_units, NEW.currency, NEW.lifecycle_terms)
    IS DISTINCT FROM (OLD.id, OLD.plan_key, OLD.version, OLD.display_name, OLD.limits, OLD.amount_minor_units, OLD.currency, OLD.lifecycle_terms) THEN
    RAISE EXCEPTION 'Create a new billing plan version to change its configuration' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE neo_billing_personal_owners (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  erased_at TIMESTAMPTZ,
  CHECK ((user_id IS NULL) = (erased_at IS NOT NULL))
);

CREATE FUNCTION reject_neo_billing_owner_reattachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.user_id IS NULL OR (NEW.user_id IS NOT NULL AND NEW.user_id <> OLD.user_id) OR NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'Billing owner cannot be reassigned' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_billing_personal_owner_binding BEFORE UPDATE ON neo_billing_personal_owners
FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_owner_reattachment();

ALTER TABLE neo_billing_subscription_events
  DROP CONSTRAINT neo_billing_subscription_events_pkey,
  ALTER COLUMN workspace_id DROP NOT NULL,
  ADD COLUMN personal_owner_id TEXT REFERENCES neo_billing_personal_owners(id) ON DELETE RESTRICT,
  ADD CHECK (num_nonnulls(workspace_id, personal_owner_id) = 1),
  ADD UNIQUE (workspace_id, operation_key),
  ADD UNIQUE (personal_owner_id, operation_key);

ALTER TABLE neo_billing_subscription_events DROP CONSTRAINT neo_billing_subscription_events_kind_check;
ALTER TABLE neo_billing_subscription_events ADD CHECK (kind IN (
  'start_trial', 'activate', 'change_plan', 'cancel', 'resume', 'overdue', 'renew',
  'reviewed_change', 'period_activated', 'payment_review', 'payment_review_resolved', 'paid_period_stopped',
  'renewal_reminder', 'renewal_reminder_dispatch', 'renewal_failed', 'period_expired', 'personal_erasure'
));

CREATE TABLE neo_billing_service_periods (
  id TEXT PRIMARY KEY,
  recorded_sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  personal_owner_id TEXT REFERENCES neo_billing_personal_owners(id) ON DELETE RESTRICT,
  plan_version_id TEXT NOT NULL REFERENCES neo_billing_plan_versions(id) ON DELETE RESTRICT,
  predecessor_id TEXT,
  task_ref TEXT CHECK (task_ref ~ '^[A-Za-z0-9_-]{1,100}$'),
  purpose TEXT NOT NULL CHECK (purpose IN ('start', 'trial', 'renewal', 'upgrade')),
  accepted_invoice_id TEXT UNIQUE,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  calendar_anchor TEXT,
  calendar_index INTEGER CHECK (calendar_index >= 0),
  grace_ends_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  provider_scope TEXT,
  charge_id TEXT,
  CHECK (num_nonnulls(workspace_id, personal_owner_id) = 1),
  CHECK ((purpose IN ('renewal', 'upgrade')) = (predecessor_id IS NOT NULL)),
  CHECK ((starts_at IS NULL AND ends_at IS NULL) OR (starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at)),
  CHECK (revoked_at IS NULL OR starts_at IS NULL),
  CHECK ((starts_at IS NULL) = (calendar_anchor IS NULL) AND (starts_at IS NULL) = (calendar_index IS NULL)),
  CHECK (grace_ends_at IS NULL OR (ends_at IS NOT NULL AND grace_ends_at > ends_at)),
  CHECK ((provider_scope IS NULL) = (charge_id IS NULL)),
  CHECK ((accepted_invoice_id IS NULL) = (charge_id IS NULL)),
  CHECK (starts_at IS NULL OR purpose = 'trial' OR accepted_invoice_id IS NOT NULL),
  UNIQUE (workspace_id, id),
  UNIQUE (personal_owner_id, id),
  UNIQUE (provider_scope, charge_id),
  FOREIGN KEY (workspace_id, predecessor_id) REFERENCES neo_billing_service_periods(workspace_id, id),
  FOREIGN KEY (personal_owner_id, predecessor_id) REFERENCES neo_billing_service_periods(personal_owner_id, id)
);

CREATE UNIQUE INDEX uq_neo_billing_workspace_renewal ON neo_billing_service_periods (workspace_id, predecessor_id)
  WHERE purpose = 'renewal' AND revoked_at IS NULL;
CREATE UNIQUE INDEX uq_neo_billing_personal_renewal ON neo_billing_service_periods (personal_owner_id, predecessor_id)
  WHERE purpose = 'renewal' AND revoked_at IS NULL;
CREATE INDEX idx_neo_billing_workspace_period ON neo_billing_service_periods(workspace_id, starts_at DESC);
CREATE INDEX idx_neo_billing_personal_period ON neo_billing_service_periods(personal_owner_id, starts_at DESC);

ALTER TABLE neo_billing_invoices
  DROP CONSTRAINT neo_billing_invoices_workspace_id_period_starts_at_key,
  ALTER COLUMN workspace_id DROP NOT NULL,
  ALTER COLUMN period_starts_at DROP NOT NULL,
  ALTER COLUMN period_ends_at DROP NOT NULL,
  ADD COLUMN personal_owner_id TEXT REFERENCES neo_billing_personal_owners(id) ON DELETE RESTRICT,
  ADD COLUMN service_period_id TEXT,
  ADD COLUMN start_rule TEXT CHECK (start_rule IN ('activation', 'renewal')),
  ADD COLUMN valid_until TIMESTAMPTZ,
  ADD CHECK (num_nonnulls(workspace_id, personal_owner_id) = 1),
  ADD CHECK (
    (service_period_id IS NULL AND workspace_id IS NOT NULL AND start_rule IS NULL AND valid_until IS NULL
       AND period_starts_at IS NOT NULL AND period_ends_at IS NOT NULL)
    OR (service_period_id IS NOT NULL AND start_rule IS NOT NULL AND valid_until IS NOT NULL AND valid_until > created_at
       AND ((start_rule = 'activation' AND period_starts_at IS NULL AND period_ends_at IS NULL)
         OR (start_rule = 'renewal' AND period_starts_at IS NOT NULL AND period_ends_at IS NOT NULL)))
  ),
  ADD UNIQUE (personal_owner_id, id),
  ADD UNIQUE (service_period_id),
  ADD UNIQUE (service_period_id, id),
  ADD FOREIGN KEY (workspace_id, service_period_id) REFERENCES neo_billing_service_periods(workspace_id, id),
  ADD FOREIGN KEY (personal_owner_id, service_period_id) REFERENCES neo_billing_service_periods(personal_owner_id, id);

CREATE UNIQUE INDEX uq_neo_billing_legacy_invoice_start ON neo_billing_invoices (workspace_id, period_starts_at)
  WHERE service_period_id IS NULL;

ALTER TABLE neo_billing_service_periods
  ADD FOREIGN KEY (id, accepted_invoice_id) REFERENCES neo_billing_invoices(service_period_id, id) ON DELETE RESTRICT;

ALTER TABLE neo_billing_invoice_receipts
  ALTER COLUMN workspace_id DROP NOT NULL,
  ADD COLUMN personal_owner_id TEXT REFERENCES neo_billing_personal_owners(id) ON DELETE RESTRICT,
  ADD CHECK (num_nonnulls(workspace_id, personal_owner_id) = 1),
  ADD FOREIGN KEY (personal_owner_id, invoice_id) REFERENCES neo_billing_invoices(personal_owner_id, id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX uq_neo_billing_personal_invoice_matched
  ON neo_billing_invoice_receipts (personal_owner_id, invoice_id) WHERE disposition = 'matched';

ALTER TABLE neo_workspace_subscriptions
  DROP CONSTRAINT neo_workspace_subscriptions_pkey,
  ALTER COLUMN workspace_id DROP NOT NULL,
  ADD COLUMN personal_owner_id TEXT REFERENCES neo_billing_personal_owners(id) ON DELETE RESTRICT,
  ADD COLUMN service_period_id TEXT,
  ADD CHECK (num_nonnulls(workspace_id, personal_owner_id) = 1),
  ADD CHECK (personal_owner_id IS NULL OR service_period_id IS NOT NULL),
  ADD UNIQUE (workspace_id),
  ADD UNIQUE (personal_owner_id),
  ADD FOREIGN KEY (workspace_id, service_period_id) REFERENCES neo_billing_service_periods(workspace_id, id),
  ADD FOREIGN KEY (personal_owner_id, service_period_id) REFERENCES neo_billing_service_periods(personal_owner_id, id);

CREATE FUNCTION protect_neo_billing_subscription_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.service_period_id IS NULL THEN
    IF (TG_OP = 'UPDATE' AND OLD.service_period_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM neo_billing_plan_versions WHERE id = NEW.plan_version_id AND lifecycle_terms IS NOT NULL) THEN
      RAISE EXCEPTION 'Lifecycle subscription requires a service period' USING ERRCODE = '23514';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM neo_billing_service_periods p JOIN neo_billing_plan_versions v ON v.id = p.plan_version_id
    WHERE p.id = NEW.service_period_id AND p.plan_version_id = NEW.plan_version_id AND v.lifecycle_terms IS NOT NULL
      AND (p.starts_at, p.ends_at) = (NEW.period_starts_at, NEW.period_ends_at)
      AND p.revoked_at IS NULL
      AND NEW.status = CASE WHEN p.purpose = 'trial' THEN 'trial' ELSE 'active' END
      AND NEW.trial_ends_at IS NOT DISTINCT FROM CASE WHEN p.purpose = 'trial' THEN p.ends_at END
      AND NEW.grace_ends_at IS NULL AND NOT NEW.cancel_at_period_end
  ) OR (TG_OP = 'UPDATE' AND NEW.service_period_id IS NOT DISTINCT FROM OLD.service_period_id AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'Lifecycle subscription is written from its service period' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_billing_subscription_projection BEFORE INSERT OR UPDATE ON neo_workspace_subscriptions
FOR EACH ROW EXECUTE FUNCTION protect_neo_billing_subscription_projection();

CREATE INDEX idx_neo_billing_review_period ON neo_billing_subscription_events ((state->>'periodId'))
  WHERE kind = 'payment_review' AND state->>'receivedPayment' = 'true';
CREATE INDEX idx_neo_billing_review_charge ON neo_billing_subscription_events ((state->>'providerScope'), (state->>'chargeId'))
  WHERE kind = 'payment_review' AND state->>'receivedPayment' = 'true';
CREATE UNIQUE INDEX idx_neo_billing_review_resolution ON neo_billing_subscription_events
  ((state->>'reviewOperationId'), workspace_id, personal_owner_id) NULLS NOT DISTINCT
  WHERE kind = 'payment_review_resolved';

CREATE VIEW neo_billing_received_payment_reviews AS
SELECT e.workspace_id, e.personal_owner_id, e.operation_key, e.state->>'periodId' AS period_id,
       e.state->>'invoiceId' AS invoice_id, e.recorded_sequence,
       e.state->>'chargeId' AS charge_id, e.state->>'reason' AS reason,
       e.state->>'providerScope' AS provider_scope, e.state->'amountMinorUnits' AS amount_minor_units,
       e.state->>'currency' AS currency, e.state->>'blocksPayment' = 'true' AS blocks_payment,
       NOT EXISTS (
         SELECT 1 FROM neo_billing_subscription_events r
         WHERE r.kind = 'payment_review_resolved' AND r.state->>'reviewOperationId' = e.operation_key
           AND (r.workspace_id, r.personal_owner_id) IS NOT DISTINCT FROM (e.workspace_id, e.personal_owner_id)
       ) AS open
FROM neo_billing_subscription_events e
WHERE e.kind = 'payment_review' AND e.state->>'receivedPayment' = 'true';

CREATE VIEW neo_open_billing_payment_reviews AS
SELECT * FROM neo_billing_received_payment_reviews WHERE open;

CREATE FUNCTION protect_neo_billing_period_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.workspace_id, NEW.personal_owner_id, NEW.plan_version_id, NEW.predecessor_id, NEW.purpose)
    IS DISTINCT FROM (OLD.id, OLD.workspace_id, OLD.personal_owner_id, OLD.plan_version_id, OLD.predecessor_id, OLD.purpose)
    OR (NEW.task_ref IS DISTINCT FROM OLD.task_ref AND NOT (
      NEW.task_ref IS NULL AND NEW.cancelled_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM neo_billing_personal_owners o JOIN users u ON u.id = o.user_id
        WHERE o.id = OLD.personal_owner_id AND u.personal_billing_erased_at IS NOT NULL
      )
    ))
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    OR (OLD.cancelled_at IS NOT NULL AND (NEW.cancelled_at IS NULL OR NEW.cancelled_at > OLD.cancelled_at))
    OR (OLD.starts_at IS NOT NULL
      AND (NEW.starts_at, NEW.ends_at, NEW.calendar_anchor, NEW.calendar_index, NEW.grace_ends_at, NEW.accepted_invoice_id, NEW.provider_scope, NEW.charge_id)
      IS DISTINCT FROM
          (OLD.starts_at, OLD.ends_at, OLD.calendar_anchor, OLD.calendar_index, OLD.grace_ends_at, OLD.accepted_invoice_id, OLD.provider_scope, OLD.charge_id)) THEN
    RAISE EXCEPTION 'Billing period evidence cannot be rewritten' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER neo_billing_periods_evidence BEFORE UPDATE ON neo_billing_service_periods
FOR EACH ROW EXECUTE FUNCTION protect_neo_billing_period_evidence();

CREATE TRIGGER neo_billing_periods_no_delete BEFORE DELETE ON neo_billing_service_periods
FOR EACH ROW EXECUTE FUNCTION reject_neo_billing_event_mutation();
CREATE TRIGGER neo_billing_periods_no_truncate BEFORE TRUNCATE ON neo_billing_service_periods
FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_billing_event_mutation();

ALTER TABLE users ADD COLUMN personal_billing_erased_at TIMESTAMPTZ;
