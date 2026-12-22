CREATE TABLE neo_worker_checkpoints (
  instance_id UUID PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('all', 'worker')),
  checked_at TIMESTAMPTZ NOT NULL,
  dropped BIGINT NOT NULL DEFAULT 0 CHECK (dropped >= 0),
  stopped_at TIMESTAMPTZ
);

CREATE INDEX idx_neo_worker_checkpoints_checked ON neo_worker_checkpoints(checked_at);

CREATE TABLE neo_provider_attempt_minutes (
  minute TIMESTAMPTZ NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('test', 'local', 'staging', 'production')),
  capability TEXT NOT NULL CHECK (capability IN ('messaging', 'payment', 'logistics', 'payout')),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'accepted_pending', 'not_sent', 'retryable_failure', 'final_failure', 'unknown')),
  attempts INTEGER NOT NULL CHECK (attempts > 0),
  elapsed_ms BIGINT NOT NULL CHECK (elapsed_ms >= 0),
  PRIMARY KEY (environment, minute, capability, outcome)
);

CREATE INDEX idx_neo_provider_attempt_minutes_retention ON neo_provider_attempt_minutes(minute);
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_inbox_operation_trace ON inbox_events(tenant_id, trace_id, created_at) WHERE privacy_erased_at IS NULL;
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_operation_trace ON outbox_commands(tenant_id, trace_id, created_at) WHERE privacy_erased_at IS NULL;
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_inbox_queue_oldest ON inbox_events(created_at) WHERE status NOT IN ('completed', 'dead_letter');
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_queue_oldest ON outbox_commands(created_at) WHERE status NOT IN ('completed', 'dead_letter', 'cancelled');
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_inbox_queue_dead_at ON inbox_events(updated_at DESC) WHERE status = 'dead_letter';
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_queue_dead_at ON outbox_commands(updated_at DESC) WHERE status = 'dead_letter';
-- neo:online-index CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_queue_lifecycle_erasure ON platform_lifecycle_events(source_type, source_id) WHERE source_type IN ('inbox_event', 'outbox_command');

-- neo:dialect=postgres
CREATE FUNCTION retire_legacy_queue_trace() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.privacy_erased_at IS NOT NULL
     OR (TG_TABLE_NAME = 'inbox_events' AND to_jsonb(NEW)->>'conversation_key' LIKE 'deleted:%')
     OR (TG_TABLE_NAME = 'outbox_commands' AND to_jsonb(NEW)->>'idempotency_key' LIKE 'deleted:%') THEN
    NEW.trace_id := '[erased]';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION remove_erased_queue_telemetry() RETURNS TRIGGER AS $$
DECLARE source_kind TEXT := CASE TG_TABLE_NAME WHEN 'inbox_events' THEN 'inbox_event' ELSE 'outbox_command' END;
BEGIN
  IF NEW.privacy_erased_at IS NOT NULL OR NEW.trace_id = '[erased]' THEN
    DELETE FROM platform_lifecycle_events
     WHERE source_type = source_kind AND tenant_id = NEW.tenant_id AND source_id = NEW.id AND code LIKE 'queue.%';
    UPDATE platform_lifecycle_events
       SET event_key = 'erased:' || id, trace_id = 'erased:' || id,
           source_type = NULL, source_id = NULL, actor_id = NULL, session_id = NULL,
           execution_id = NULL, provider = NULL, metadata_json = '{}'
     WHERE source_type = source_kind AND tenant_id = NEW.tenant_id AND source_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- FOR SHARE orders a legacy insert and an erasure of the same source row.
-- The update trigger sees the committed insert, or the insert sees erasure.
CREATE FUNCTION erased_lifecycle_queue_source(kind TEXT, source TEXT, tenant TEXT) RETURNS BOOLEAN AS $$
DECLARE erased BOOLEAN;
BEGIN
  IF kind = 'inbox_event' THEN
    SELECT privacy_erased_at IS NOT NULL OR trace_id = '[erased]' OR conversation_key LIKE 'deleted:%' INTO erased
      FROM inbox_events WHERE id = source AND tenant_id = tenant FOR SHARE;
  ELSIF kind = 'outbox_command' THEN
    SELECT privacy_erased_at IS NOT NULL OR trace_id = '[erased]' OR idempotency_key LIKE 'deleted:%' INTO erased
      FROM outbox_commands WHERE id = source AND tenant_id = tenant FOR SHARE;
  ELSE
    RETURN FALSE;
  END IF;
  RETURN COALESCE(erased, TRUE);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_platform_lifecycle_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF pg_trigger_depth() > 1 AND OLD.source_type IN ('inbox_event', 'outbox_command')
     AND erased_lifecycle_queue_source(OLD.source_type, OLD.source_id, OLD.tenant_id) THEN
    IF TG_OP = 'DELETE' AND OLD.code LIKE 'queue.%' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' AND NEW.event_key = 'erased:' || OLD.id AND NEW.trace_id = 'erased:' || OLD.id
       AND NEW.source_type IS NULL AND NEW.source_id IS NULL AND NEW.actor_id IS NULL
       AND NEW.session_id IS NULL AND NEW.execution_id IS NULL AND NEW.provider IS NULL AND NEW.metadata_json = '{}'
       AND (to_jsonb(NEW) - ARRAY['event_key','trace_id','source_type','source_id','actor_id','session_id','execution_id','provider','metadata_json'])
           = (to_jsonb(OLD) - ARRAY['event_key','trace_id','source_type','source_id','actor_id','session_id','execution_id','provider','metadata_json'])
       THEN RETURN NEW; END IF;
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

CREATE TRIGGER skip_erased_queue_telemetry BEFORE INSERT ON platform_lifecycle_events
  FOR EACH ROW WHEN (NEW.source_type IN ('inbox_event', 'outbox_command'))
  EXECUTE FUNCTION skip_erased_queue_telemetry();

CREATE TRIGGER retire_legacy_inbox_trace BEFORE UPDATE OF privacy_erased_at, conversation_key ON inbox_events
  FOR EACH ROW EXECUTE FUNCTION retire_legacy_queue_trace();
CREATE TRIGGER retire_legacy_outbox_trace BEFORE UPDATE OF privacy_erased_at, idempotency_key ON outbox_commands
  FOR EACH ROW EXECUTE FUNCTION retire_legacy_queue_trace();
CREATE TRIGGER remove_erased_inbox_telemetry
  AFTER UPDATE OF privacy_erased_at, trace_id, conversation_key ON inbox_events FOR EACH ROW EXECUTE FUNCTION remove_erased_queue_telemetry();
CREATE TRIGGER remove_erased_outbox_telemetry
  AFTER UPDATE OF privacy_erased_at, trace_id, idempotency_key ON outbox_commands FOR EACH ROW EXECUTE FUNCTION remove_erased_queue_telemetry();
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION retire_legacy_queue_trace() SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION erased_lifecycle_queue_source(text, text, text) SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION skip_erased_queue_telemetry() SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION remove_erased_queue_telemetry() SET search_path = %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION reject_platform_lifecycle_event_mutation() SET search_path = %I, pg_temp', current_schema());
END;
$$;

-- neo:after-schema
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
