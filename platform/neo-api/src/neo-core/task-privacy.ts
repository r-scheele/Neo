import type { AppDatabase } from "../shared/db";

export function neoTaskPrivacyReference(participantId: string): string {
  return `neo-tasks:${participantId}`;
}

export async function hasPersonalNeoTasks(db: AppDatabase, participantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT id FROM neo_tasks WHERE participant_id = $1 LIMIT 1", [participantId]));
}

// Select the uppermost affected task in each subtree. Cascades cover descendants of any origin.
async function erasureRoots(db: AppDatabase, participantId: string, homesOrigin?: string): Promise<string[]> {
  await db.query("SELECT id FROM neo_tasks WHERE participant_id = $1 AND parent_id IS NULL ORDER BY id FOR UPDATE", [participantId]);
  await db.query("SELECT id FROM neo_tasks WHERE participant_id = $1 AND parent_id IS NOT NULL ORDER BY id FOR UPDATE", [participantId]);
  if (!homesOrigin) return (await db.query<{ id: string }>("SELECT id FROM neo_tasks WHERE participant_id = $1 AND parent_id IS NULL", [participantId])).map(({ id }) => id);
  return (await db.query<{ id: string }>(
    `WITH RECURSIVE affected AS (
       SELECT id, parent_id FROM neo_tasks WHERE participant_id = $1 AND origin_homes_participant_id = $2
     ), descendants AS (
       SELECT task.id FROM neo_tasks task JOIN affected ON task.parent_id = affected.id
       UNION SELECT task.id FROM neo_tasks task JOIN descendants ON task.parent_id = descendants.id
     )
     SELECT id FROM affected WHERE id NOT IN (SELECT id FROM descendants)`, [participantId, homesOrigin],
  )).map(({ id }) => id);
}

async function stopRoots(db: AppDatabase, roots: readonly string[], requestId: string, now: string) {
  if (!roots.length) return;
  await db.execute(
    `UPDATE neo_tasks SET state = 'cancelled', state_version = state_version + 1, operation = 'erase',
       actor_kind = 'system', actor_id = NULL, reason_code = 'erasure', event_key = $2, request_fingerprint = NULL,
       changed_at = GREATEST(changed_at, $3::timestamptz), event_occurred_at = $3,
       wait_reason = NULL, paused_from = NULL, approval_id = NULL, evidence_ref = NULL, evidence_kind = NULL
     WHERE id = ANY($1::text[]) AND NOT neo_task_terminal(state)`,
    [roots, `erasure:${requestId}`, now],
  );
  await db.queryOne("SELECT neo_task_wake_erase_subtrees($1::text[])", [roots]);
}

export async function hasTaskErasureStarted(db: AppDatabase, participantId: string, requestId: string): Promise<boolean> {
  // A previous release could record planning under the same lifecycle key as execution.
  // The completed hold event still proves execution after a release resets the task.
  return Boolean(await db.queryOne(
    `SELECT 1 AS started FROM neo_task_erased_participants WHERE participant_id = $1 AND privacy_request_id = $2
     UNION ALL
     SELECT 1 FROM privacy_fulfilment_tasks task WHERE task.privacy_request_id = $2 AND (task.attempt_count > 0 OR EXISTS (
       SELECT 1 FROM privacy_fulfilment_task_events event WHERE event.privacy_fulfilment_task_id = task.id
         AND event.privacy_request_id = $2 AND event.event_type = 'completed'
         AND event.evidence_json::jsonb @> '{"reasonCode":"legal_hold_applied"}'
     ))
     UNION ALL
     SELECT 1 FROM platform_lifecycle_events
     WHERE tenant_id = 'neo' AND domain = 'commerce' AND source_type = 'privacy_request' AND source_id = $2
       AND code = 'privacy.fulfilment.requested' AND metadata_json::jsonb @> '{"executionEnabled":true}'
     UNION ALL
     SELECT 1 FROM neo_tasks task JOIN homes_participants origin ON origin.id = task.origin_homes_participant_id
     WHERE task.participant_id = $1 AND origin.erased_at IS NOT NULL AND EXISTS (
       SELECT 1 FROM privacy_legal_holds WHERE privacy_request_id = $2
       AND category = 'conversation_records' AND scope_reference = $3
     ) LIMIT 1`, [participantId, requestId, neoTaskPrivacyReference(participantId)],
  ));
}

// The caller holds the canonical lock throughout the privacy transaction.
export async function stopPersonalNeoTasks(
  db: AppDatabase, participantId: string, requestId: string, now: string, canonicalPhone?: string,
): Promise<void> {
  await db.execute(
    "INSERT INTO neo_task_erased_participants (participant_id, privacy_request_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [participantId, requestId],
  );
  await stopRoots(db, await erasureRoots(db, participantId), requestId, now);
  if (!canonicalPhone) return;
  // An already verified message cannot start a new task under a re-enrolled identity.
  await db.execute(
    `UPDATE inbox_events SET privacy_erased_at = $2, write_eligible = 0, lease_owner = NULL, lease_expires_at = NULL,
       status = CASE WHEN status = 'completed' THEN status ELSE 'dead_letter' END, updated_at = $2
     WHERE domain = 'commerce' AND event_type = 'whatsapp_message' AND privacy_erased_at IS NULL
       AND tenant_id IN (SELECT tenant_id FROM canonical_participant_tenants)
       AND canonical_participant_phone_key(regexp_replace(conversation_key, '^.*:', '')) = $1`,
    [canonicalPhone, now],
  );
}

export async function erasePersonalNeoTasks(db: AppDatabase, participantId: string): Promise<void> {
  await db.execute("DELETE FROM neo_tasks WHERE participant_id = $1 AND parent_id IS NULL", [participantId]);
}

export async function eraseHomesOriginNeoTasks(db: AppDatabase, input: {
  participantId: string; homesParticipantId: string; requestId: string; now: string;
}): Promise<void> {
  const roots = await erasureRoots(db, input.participantId, input.homesParticipantId);
  await stopRoots(db, roots, input.requestId, input.now);
  const dependents = await db.query<{ id: string }>(
    `WITH RECURSIVE erased AS (
       SELECT id FROM neo_tasks WHERE id = ANY($1::text[])
       UNION ALL SELECT child.id FROM neo_tasks child JOIN erased parent ON child.parent_id = parent.id
     )
     SELECT DISTINCT dependency.task_id AS id FROM neo_task_dependencies dependency
     JOIN erased prerequisite ON prerequisite.id = dependency.prerequisite_id
     WHERE dependency.task_id NOT IN (SELECT id FROM erased) ORDER BY id`, [roots],
  );
  for (const { id } of dependents) {
    await db.execute(
      `UPDATE neo_tasks SET state = 'cancelled', state_version = state_version + 1, operation = 'prerequisite_erased',
         actor_kind = 'system', actor_id = NULL, reason_code = 'prerequisite_unsatisfied', event_key = $2,
         request_fingerprint = NULL, changed_at = GREATEST(changed_at, $3::timestamptz), event_occurred_at = $3,
         wait_reason = NULL, paused_from = NULL, approval_id = NULL, evidence_ref = NULL, evidence_kind = NULL
       WHERE id = $1 AND NOT neo_task_terminal(state)`, [id, `prerequisite-erasure:${input.requestId}`, input.now],
    );
  }
  const held = await db.queryOne(
    `SELECT hold.id FROM privacy_legal_holds hold
     JOIN privacy_requests request ON request.id = hold.privacy_request_id
     WHERE request.user_id = $1 AND request.request_type = 'deletion' AND request.status <> 'rejected'
       AND hold.category = 'conversation_records' AND hold.scope_reference = $2 AND hold.status = 'active'
       AND (hold.expires_at IS NULL OR hold.expires_at > $3) LIMIT 1`,
    [input.participantId, neoTaskPrivacyReference(input.participantId), input.now],
  );
  if (held) return;
  await db.execute("DELETE FROM neo_tasks WHERE id = ANY($1::text[])", [roots]);
}
