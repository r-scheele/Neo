CREATE TABLE neo_worker_checkpoints (
  instance_id UUID PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('all', 'worker')),
  checked_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_neo_worker_checkpoints_checked ON neo_worker_checkpoints(checked_at);

CREATE TABLE neo_provider_attempt_minutes (
  minute TIMESTAMPTZ NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('test', 'local', 'staging', 'production')),
  capability TEXT NOT NULL CHECK (capability IN ('messaging', 'payment', 'logistics', 'payout')),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'uncertain', 'retryable')),
  attempts INTEGER NOT NULL CHECK (attempts > 0),
  elapsed_ms BIGINT NOT NULL CHECK (elapsed_ms >= 0),
  PRIMARY KEY (environment, minute, capability, outcome)
);

CREATE INDEX idx_neo_provider_attempt_minutes_retention ON neo_provider_attempt_minutes(minute);
CREATE INDEX idx_inbox_operation_trace ON inbox_events(tenant_id, trace_id, created_at) WHERE privacy_erased_at IS NULL;
CREATE INDEX idx_outbox_operation_trace ON outbox_commands(tenant_id, trace_id, created_at) WHERE privacy_erased_at IS NULL;
CREATE INDEX idx_inbox_queue_oldest ON inbox_events(created_at) WHERE status NOT IN ('completed', 'dead_letter');
CREATE INDEX idx_outbox_queue_oldest ON outbox_commands(created_at) WHERE status NOT IN ('completed', 'dead_letter', 'cancelled');
CREATE INDEX idx_queue_lifecycle_erasure ON platform_lifecycle_events(source_type, source_id)
  WHERE source_type IN ('inbox_event', 'outbox_command');

-- neo:dialect=postgres
CREATE FUNCTION remove_erased_queue_telemetry() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.privacy_erased_at IS NOT NULL OR NEW.trace_id = '[erased]' THEN
    DELETE FROM platform_lifecycle_events
     WHERE source_type = CASE TG_TABLE_NAME WHEN 'inbox_events' THEN 'inbox_event' ELSE 'outbox_command' END
       AND tenant_id = NEW.tenant_id AND source_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION erased_lifecycle_queue_source(kind TEXT, source TEXT, tenant TEXT) RETURNS BOOLEAN AS $$
  SELECT CASE kind
    WHEN 'inbox_event' THEN EXISTS (
      SELECT 1 FROM inbox_events WHERE id = source AND tenant_id = tenant
        AND (privacy_erased_at IS NOT NULL OR trace_id = '[erased]')
    )
    WHEN 'outbox_command' THEN EXISTS (
      SELECT 1 FROM outbox_commands WHERE id = source AND tenant_id = tenant
        AND (privacy_erased_at IS NOT NULL OR trace_id = '[erased]')
    ) ELSE FALSE END;
$$ LANGUAGE SQL STABLE;

CREATE OR REPLACE FUNCTION reject_platform_lifecycle_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1
     AND erased_lifecycle_queue_source(OLD.source_type, OLD.source_id, OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Platform lifecycle events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION skip_erased_queue_telemetry() RETURNS TRIGGER AS $$
BEGIN
  IF erased_lifecycle_queue_source(NEW.source_type, NEW.source_id, NEW.tenant_id) THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- A previous binary may still settle a claimed row during rollout or rollback.
CREATE TRIGGER skip_erased_queue_telemetry BEFORE INSERT ON platform_lifecycle_events
  FOR EACH ROW WHEN (NEW.source_type IN ('inbox_event', 'outbox_command'))
  EXECUTE FUNCTION skip_erased_queue_telemetry();

CREATE TRIGGER remove_erased_inbox_telemetry
  AFTER UPDATE OF privacy_erased_at, trace_id ON inbox_events FOR EACH ROW EXECUTE FUNCTION remove_erased_queue_telemetry();
CREATE TRIGGER remove_erased_outbox_telemetry
  AFTER UPDATE OF privacy_erased_at, trace_id ON outbox_commands FOR EACH ROW EXECUTE FUNCTION remove_erased_queue_telemetry();
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION erased_lifecycle_queue_source(text, text, text) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION skip_erased_queue_telemetry() SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION remove_erased_queue_telemetry() SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION reject_platform_lifecycle_event_mutation() SET search_path = %I, pg_temp', current_schema());
END;
$$;

-- Existing erased records can predate the trace-removal rule. Do not change
-- live commands, and retain their separate execution or deduplication keys.
UPDATE inbox_events inbox SET trace_id = '[erased]'
 WHERE (privacy_erased_at IS NOT NULL OR conversation_key LIKE 'deleted:%')
   AND (trace_id <> '[erased]' OR EXISTS (
     SELECT 1 FROM platform_lifecycle_events WHERE source_type = 'inbox_event' AND source_id = inbox.id AND tenant_id = inbox.tenant_id
   ));
UPDATE outbox_commands outbox SET trace_id = '[erased]'
 WHERE (privacy_erased_at IS NOT NULL OR idempotency_key LIKE 'deleted:%')
   AND (trace_id <> '[erased]' OR EXISTS (
     SELECT 1 FROM platform_lifecycle_events WHERE source_type = 'outbox_command' AND source_id = outbox.id AND tenant_id = outbox.tenant_id
   ));
-- neo:dialect=end
