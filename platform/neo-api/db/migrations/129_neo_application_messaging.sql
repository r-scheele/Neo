CREATE TABLE neo_application_message_recipients (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  bound_at TEXT,
  PRIMARY KEY (workspace_id, instance_id, submission_id),
  UNIQUE (workspace_id, instance_id, submission_id, recipient_user_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_application_message_preferences (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'sms', 'in_app')),
  purpose TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_-]{0,63}$'),
  consented BOOLEAN NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, recipient_user_id, channel, purpose)
);

CREATE TABLE neo_application_message_channels (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'sms', 'in_app')),
  route_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  estimated_minor_units INTEGER NOT NULL CHECK (estimated_minor_units >= 0),
  limit_minor_units BIGINT NOT NULL CHECK (limit_minor_units >= 0),
  PRIMARY KEY (workspace_id, channel)
);

CREATE TABLE neo_application_message_templates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  capability_key TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'sms', 'in_app')),
  purpose TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_-]{0,63}$'),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  approved_by_user_id TEXT NOT NULL REFERENCES users(id),
  approved_at TEXT NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, version_id, capability_key, channel, purpose),
  FOREIGN KEY (workspace_id, version_id)
    REFERENCES neo_application_definition_versions(workspace_id, id) ON DELETE RESTRICT
);

CREATE TABLE neo_application_message_handover (
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  held BOOLEAN NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, instance_id, submission_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_application_message_recipients(workspace_id, instance_id, submission_id) ON DELETE CASCADE
);

CREATE FUNCTION reject_neo_message_template_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Approved programme message templates cannot be rewritten' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER neo_message_template_immutable
  BEFORE UPDATE ON neo_application_message_templates
  FOR EACH ROW EXECUTE FUNCTION reject_neo_message_template_update();

CREATE TABLE neo_application_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL,
  template_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  source_kind TEXT CHECK (source_kind IN ('schedule', 'document_reminder')),
  source_id TEXT,
  outbox_id TEXT NOT NULL UNIQUE REFERENCES outbox_commands(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'suppressed', 'dispatching', 'accepted', 'delivered', 'failed', 'reconciling')),
  estimated_minor_units INTEGER NOT NULL CHECK (estimated_minor_units >= 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_reference TEXT,
  dispatch_token TEXT,
  rendered_body TEXT,
  actual_minor_units INTEGER CHECK (actual_minor_units >= 0),
  dispatched_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, occurrence_key),
  CHECK ((source_kind IS NULL) = (source_id IS NULL)),
  FOREIGN KEY (workspace_id, instance_id, submission_id, recipient_user_id)
    REFERENCES neo_application_message_recipients(workspace_id, instance_id, submission_id, recipient_user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, channel) REFERENCES neo_application_message_channels(workspace_id, channel) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, template_id) REFERENCES neo_application_message_templates(workspace_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_neo_application_messages_budget ON neo_application_messages (workspace_id, channel, status);
CREATE UNIQUE INDEX uq_neo_application_messages_provider_reference
  ON neo_application_messages (workspace_id, channel, provider_reference) WHERE provider_reference IS NOT NULL;

CREATE TABLE neo_application_message_delivery_events (
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  route_key TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
  cost_minor_units INTEGER CHECK (cost_minor_units >= 0),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, message_id, provider_event_id),
  UNIQUE (workspace_id, route_key, provider_event_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES neo_application_messages(workspace_id, id) ON DELETE CASCADE
);
