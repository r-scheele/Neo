-- Keep one open confirmation per conversation action outside Homes. Homes
-- reviews are already bound to a subject, so independent searches may be
-- reviewed concurrently without cancelling one another.
DROP INDEX idx_platform_confirmation_one_open_action;

CREATE UNIQUE INDEX idx_platform_confirmation_one_open_action
  ON platform_pending_confirmations(tenant_id, domain, session_id, action_type)
  WHERE status IN ('awaiting_confirmation', 'executing') AND domain <> 'homes';

CREATE UNIQUE INDEX idx_platform_confirmation_one_open_homes_subject
  ON platform_pending_confirmations(tenant_id, domain, session_id, action_type, subject_id)
  WHERE status IN ('awaiting_confirmation', 'executing') AND domain = 'homes';
