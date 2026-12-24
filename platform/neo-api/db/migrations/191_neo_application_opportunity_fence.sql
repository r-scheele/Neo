-- One live application per participant and catalogue opportunity, whatever task or workspace asked for it (#532).
-- Attempts made before this migration keep a NULL opportunity and only their task fence.
ALTER TABLE neo_application_attempts
  ADD COLUMN opportunity_id TEXT REFERENCES neo_opportunities(id) ON DELETE RESTRICT,
  -- Listing and requisition keys at dispatch. They still identify the opening after its records are merged or moved.
  ADD COLUMN opportunity_keys TEXT[] NOT NULL DEFAULT '{}';

CREATE UNIQUE INDEX neo_application_attempts_opportunity_fence
  ON neo_application_attempts (actor_user_id, opportunity_id)
  WHERE rejection IS NULL;
