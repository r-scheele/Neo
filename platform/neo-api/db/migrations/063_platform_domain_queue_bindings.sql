ALTER TABLE inbox_events ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE inbox_events ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE inbox_events ADD COLUMN event_contract_version TEXT NOT NULL DEFAULT 'neo-commerce-provider-events-v1';

ALTER TABLE outbox_commands ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'neo';
ALTER TABLE outbox_commands ADD COLUMN domain TEXT NOT NULL DEFAULT 'commerce';
ALTER TABLE outbox_commands ADD COLUMN command_contract_version TEXT NOT NULL DEFAULT 'neo-commerce-provider-commands-v1';

CREATE INDEX idx_inbox_events_tenant_domain_status
  ON inbox_events(tenant_id, domain, status, next_attempt_at, receipt_order);
CREATE INDEX idx_outbox_commands_tenant_domain_status
  ON outbox_commands(tenant_id, domain, status, next_attempt_at, ordering_sequence);
