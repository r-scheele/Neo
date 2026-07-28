ALTER TABLE platform_lifecycle_events ADD COLUMN event_key TEXT;
ALTER TABLE platform_lifecycle_events ADD COLUMN schema_version TEXT NOT NULL DEFAULT 'neo-platform-lifecycle-event-v1';
ALTER TABLE platform_lifecycle_events ADD COLUMN source_type TEXT;
ALTER TABLE platform_lifecycle_events ADD COLUMN source_id TEXT;
ALTER TABLE platform_lifecycle_events ADD COLUMN provider TEXT;
ALTER TABLE platform_lifecycle_events ADD COLUMN metadata_schema_version TEXT NOT NULL DEFAULT 'neo-platform-lifecycle-metadata-v1';
ALTER TABLE platform_lifecycle_events ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';

UPDATE platform_lifecycle_events
SET event_key = 'legacy:' || id
WHERE event_key IS NULL;

-- neo:dialect=postgres
ALTER TABLE platform_lifecycle_events ALTER COLUMN event_key SET NOT NULL;
-- neo:dialect=end

CREATE UNIQUE INDEX idx_platform_lifecycle_events_key
  ON platform_lifecycle_events(tenant_id, domain, event_key);

CREATE INDEX idx_platform_lifecycle_events_source
  ON platform_lifecycle_events(tenant_id, domain, source_type, source_id, occurred_at, id);

-- Lifecycle evidence is append-only. A privacy/retention executor may remove its
-- parent data in a later migration, but ordinary runtime code must never rewrite
-- or delete an event in place.
-- neo:dialect=sqlite
CREATE TRIGGER platform_lifecycle_events_no_update
BEFORE UPDATE ON platform_lifecycle_events BEGIN
  SELECT RAISE(ABORT, 'Platform lifecycle events are immutable.');
END;
CREATE TRIGGER platform_lifecycle_events_no_delete
BEFORE DELETE ON platform_lifecycle_events BEGIN
  SELECT RAISE(ABORT, 'Platform lifecycle events are immutable.');
END;
-- neo:dialect=end

-- neo:dialect=postgres
CREATE FUNCTION reject_platform_lifecycle_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Platform lifecycle events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER platform_lifecycle_events_immutable
BEFORE UPDATE OR DELETE ON platform_lifecycle_events
FOR EACH ROW EXECUTE FUNCTION reject_platform_lifecycle_event_mutation();
-- neo:dialect=end
