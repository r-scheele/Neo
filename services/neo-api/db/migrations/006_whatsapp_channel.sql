CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  phone_number TEXT NOT NULL,
  role_context TEXT NOT NULL,
  current_intent TEXT,
  state TEXT NOT NULL,
  metadata_json TEXT,
  started_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);

CREATE INDEX idx_chat_sessions_channel_phone ON chat_sessions(channel, phone_number);
CREATE INDEX idx_chat_sessions_user_id ON chat_sessions(user_id);

CREATE TABLE message_events (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  direction TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  message_type TEXT NOT NULL,
  body TEXT,
  media_url TEXT,
  parsed_intent TEXT,
  ai_response_id TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (provider, provider_message_id)
);

CREATE INDEX idx_message_events_chat_session_id ON message_events(chat_session_id);
CREATE INDEX idx_message_events_created_at ON message_events(created_at);

CREATE TABLE whatsapp_webhook_events (
  id TEXT PRIMARY KEY,
  message_event_id TEXT NOT NULL REFERENCES message_events(id),
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

CREATE INDEX idx_whatsapp_webhook_events_message_event_id ON whatsapp_webhook_events(message_event_id);
