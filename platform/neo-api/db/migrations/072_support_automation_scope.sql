ALTER TABLE support_cases
  ADD COLUMN automation_scope TEXT NOT NULL DEFAULT 'conversation'
  CHECK (automation_scope IN ('none', 'subject', 'conversation'));

UPDATE support_cases AS support_case
SET automation_scope = CASE
  WHEN support_case.source = 'whatsapp'
    AND EXISTS (
      SELECT 1
      FROM support_case_subjects subject
      WHERE subject.support_case_id = support_case.id
        AND subject.status = 'pending'
    )
    THEN 'subject'
  WHEN support_case.source = 'whatsapp'
    AND support_case.severity IN ('low', 'normal')
    THEN 'none'
  ELSE 'conversation'
END;

UPDATE chat_sessions AS session
SET automation_status = 'active'
WHERE session.automation_status = 'paused'
  AND EXISTS (
    SELECT 1
    FROM support_cases support_case
    WHERE support_case.chat_session_id = session.id
      AND support_case.status IN ('open', 'assigned')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM support_cases support_case
    WHERE support_case.chat_session_id = session.id
      AND support_case.status IN ('open', 'assigned')
      AND support_case.automation_scope = 'conversation'
  );

CREATE INDEX idx_support_cases_open_scope
  ON support_cases(chat_session_id, automation_scope, status);

-- neo:dialect=postgres
ALTER TABLE support_case_events
  DROP CONSTRAINT support_case_events_event_type_check;

ALTER TABLE support_case_events
  ADD CONSTRAINT support_case_events_event_type_check
  CHECK (event_type IN ('opened', 'message_received', 'assigned', 'scope_changed', 'resumed'));

ALTER TABLE chat_sessions ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v23';
ALTER TABLE conversation_replay_envelopes ALTER COLUMN domain_adapter_version SET DEFAULT 'neo-conversation-tools-v23';
-- neo:dialect=end
