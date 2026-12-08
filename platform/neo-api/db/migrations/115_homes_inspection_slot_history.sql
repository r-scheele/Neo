ALTER TABLE homes_inspection_agent_slots ADD COLUMN offer_managed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE homes_inspection_agent_slots DROP CONSTRAINT homes_inspection_agent_slots_tenant_id_agent_id_starts_at_key;
CREATE UNIQUE INDEX idx_homes_inspection_slot_active_start
  ON homes_inspection_agent_slots(tenant_id,agent_id,starts_at) WHERE status IN ('open','held','booked');
