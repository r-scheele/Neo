-- Whether an attempt reached the provider call: 'pending' was saved only, 'sending' may have gone out.
-- Empty means a version that did not record it, so it must always be read as "may have gone out". Never default or backfill it.
ALTER TABLE neo_notification_attempts ADD COLUMN handoff TEXT CHECK (handoff IN ('pending', 'sending'));
