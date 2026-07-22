-- Advance the Commerce conversation adapter after registering native return-case creation.

-- neo:dialect=postgres
ALTER TABLE chat_sessions ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v22';
ALTER TABLE conversation_replay_envelopes ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v22';
-- neo:dialect=end
