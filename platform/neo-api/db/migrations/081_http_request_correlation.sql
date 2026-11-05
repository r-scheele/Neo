ALTER TABLE inbox_events ADD COLUMN trace_id TEXT;

-- Existing receipts predate HTTP correlation. Preserve their established
-- lifecycle identity rather than attempting to infer a caller-supplied value.
UPDATE inbox_events
SET trace_id = 'inbox:' || id
WHERE trace_id IS NULL;

-- neo:dialect=postgres
ALTER TABLE inbox_events ALTER COLUMN trace_id SET NOT NULL;
-- neo:dialect=end
