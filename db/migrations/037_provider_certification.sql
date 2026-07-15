CREATE TABLE provider_certification_runs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('whatsapp', 'meta_catalogue', 'payment', 'refund', 'logistics', 'object_storage', 'payout')),
  provider TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  credential_version TEXT NOT NULL,
  callback_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  failure_summary TEXT,
  initiated_by_type TEXT NOT NULL,
  initiated_by_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  CHECK ((status = 'passed' AND expires_at IS NOT NULL AND failure_summary IS NULL)
    OR (status = 'failed' AND expires_at IS NULL AND failure_summary IS NOT NULL))
);

CREATE TABLE provider_certification_checks (
  id TEXT PRIMARY KEY,
  certification_run_id TEXT NOT NULL REFERENCES provider_certification_runs(id),
  check_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  evidence_json TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (certification_run_id, check_name)
);

CREATE TABLE provider_certification_revocations (
  id TEXT PRIMARY KEY,
  certification_run_id TEXT NOT NULL UNIQUE REFERENCES provider_certification_runs(id),
  reason TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_provider_certification_lookup
  ON provider_certification_runs(environment, capability, provider, adapter_version, credential_version, status, expires_at, completed_at, id);
CREATE INDEX idx_provider_certification_checks_run
  ON provider_certification_checks(certification_run_id, check_name, id);

-- neo:dialect=sqlite
CREATE TRIGGER provider_certification_runs_no_update
BEFORE UPDATE ON provider_certification_runs BEGIN
  SELECT RAISE(ABORT, 'Provider certification runs are immutable.');
END;
CREATE TRIGGER provider_certification_runs_no_delete
BEFORE DELETE ON provider_certification_runs BEGIN
  SELECT RAISE(ABORT, 'Provider certification runs are immutable.');
END;
CREATE TRIGGER provider_certification_checks_no_update
BEFORE UPDATE ON provider_certification_checks BEGIN
  SELECT RAISE(ABORT, 'Provider certification checks are immutable.');
END;
CREATE TRIGGER provider_certification_checks_no_delete
BEFORE DELETE ON provider_certification_checks BEGIN
  SELECT RAISE(ABORT, 'Provider certification checks are immutable.');
END;
CREATE TRIGGER provider_certification_revocations_no_update
BEFORE UPDATE ON provider_certification_revocations BEGIN
  SELECT RAISE(ABORT, 'Provider certification revocations are immutable.');
END;
CREATE TRIGGER provider_certification_revocations_no_delete
BEFORE DELETE ON provider_certification_revocations BEGIN
  SELECT RAISE(ABORT, 'Provider certification revocations are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_provider_certification_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Provider certification evidence is immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER provider_certification_runs_immutable
BEFORE UPDATE OR DELETE ON provider_certification_runs
FOR EACH ROW EXECUTE FUNCTION reject_provider_certification_mutation();
CREATE TRIGGER provider_certification_checks_immutable
BEFORE UPDATE OR DELETE ON provider_certification_checks
FOR EACH ROW EXECUTE FUNCTION reject_provider_certification_mutation();
CREATE TRIGGER provider_certification_revocations_immutable
BEFORE UPDATE OR DELETE ON provider_certification_revocations
FOR EACH ROW EXECUTE FUNCTION reject_provider_certification_mutation();
-- neo:dialect=end
