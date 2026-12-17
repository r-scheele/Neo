ALTER TABLE neo_application_message_templates
  DROP CONSTRAINT neo_application_message_templ_workspace_id_version_id_capab_key,
  ADD COLUMN variant TEXT NOT NULL DEFAULT '' CHECK (variant = '' OR variant ~ '^[a-z][a-z0-9_-]{0,63}$'),
  ADD UNIQUE (workspace_id, version_id, capability_key, channel, purpose, variant);

ALTER TABLE neo_application_messages
  DROP CONSTRAINT neo_application_messages_source_kind_check,
  ADD CHECK (source_kind IN ('schedule', 'document_reminder', 'campaign'));

ALTER TABLE neo_application_message_delivery_events
  DROP CONSTRAINT neo_application_message_delivery_events_status_check,
  ADD CHECK (status IN ('delivered', 'failed', 'bounced', 'opted_out'));

CREATE INDEX idx_neo_message_bounce_recipient
  ON neo_application_messages (workspace_id, channel, recipient_user_id) WHERE provider_reference IS NOT NULL;

CREATE INDEX idx_neo_campaign_message_history
  ON neo_application_messages (workspace_id, source_id) WHERE source_kind = 'campaign';

CREATE FUNCTION neo_message_recipient_bounced(workspace TEXT, route_channel TEXT, recipient TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM neo_application_messages message
    JOIN neo_application_message_delivery_events event
      ON event.workspace_id = message.workspace_id AND event.message_id = message.id
    WHERE message.workspace_id = workspace AND message.channel = route_channel
      AND message.recipient_user_id = recipient AND message.provider_reference IS NOT NULL AND event.status = 'bounced'
  );
$$;

CREATE TABLE neo_communication_campaigns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_-]{0,63}$'),
  template_ids TEXT[] NOT NULL CHECK (cardinality(template_ids) BETWEEN 1 AND 4),
  submission_statuses TEXT[] NOT NULL CHECK (cardinality(submission_statuses) BETWEEN 1 AND 5),
  excluded_recipient_ids TEXT[] NOT NULL CHECK (cardinality(excluded_recipient_ids) <= 1000),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  approved_by TEXT REFERENCES users(id),
  approved_at TEXT,
  approved_digest TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 86400),
  recipient_limit INTEGER NOT NULL CHECK (recipient_limit BETWEEN 1 AND 1000),
  unit_ceiling INTEGER NOT NULL CHECK (unit_ceiling >= 0),
  budget BIGINT NOT NULL CHECK (budget >= unit_ceiling),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  next_send_at TEXT NOT NULL,
  UNIQUE (workspace_id, instance_id, id),
  FOREIGN KEY (workspace_id, instance_id) REFERENCES neo_programme_instances(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, channel) REFERENCES neo_application_message_channels(workspace_id, channel) ON DELETE RESTRICT,
  CHECK (starts_at < ends_at),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL) AND (approved_at IS NULL) = (approved_digest IS NULL)),
  CHECK (approved_by <> created_by)
);

CREATE INDEX idx_neo_campaign_schedule ON neo_communication_campaigns (starts_at, id) WHERE approved_at IS NOT NULL;

CREATE INDEX idx_neo_campaign_expiry ON neo_communication_campaigns (ends_at, id) WHERE approved_at IS NOT NULL;

CREATE TABLE neo_communication_campaign_targets (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  message_id TEXT UNIQUE,
  skipped_at TEXT,
  PRIMARY KEY (workspace_id, campaign_id, recipient_user_id),
  FOREIGN KEY (workspace_id, instance_id, campaign_id)
    REFERENCES neo_communication_campaigns(workspace_id, instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, submission_id, recipient_user_id)
    REFERENCES neo_application_message_recipients(workspace_id, instance_id, submission_id, recipient_user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, template_id) REFERENCES neo_application_message_templates(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, message_id) REFERENCES neo_application_messages(workspace_id, id) ON DELETE RESTRICT,
  CHECK (message_id IS NULL OR skipped_at IS NULL)
);

CREATE INDEX idx_neo_campaign_pending_target
  ON neo_communication_campaign_targets (workspace_id, campaign_id, recipient_user_id)
  WHERE message_id IS NULL AND skipped_at IS NULL;
