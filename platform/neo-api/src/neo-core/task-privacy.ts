import type { AppDatabase } from "../shared/db";

export function neoTaskPrivacyReference(participantId: string): string {
  return `neo-tasks:${participantId}`;
}

export async function hasPersonalNeoTasks(db: AppDatabase, participantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT id FROM neo_tasks WHERE participant_id = $1 LIMIT 1", [participantId]));
}

async function stopRoots(db: AppDatabase, participantId: string, requestId: string, now: string, homesOrigin?: string) {
  const scope = "participant_id = $1 AND ($2::text IS NULL OR origin_homes_participant_id = $2)";
  const ownership = [participantId, homesOrigin ?? null];
  await db.query(`SELECT id FROM neo_tasks WHERE ${scope} AND parent_id IS NULL ORDER BY id FOR UPDATE`, ownership);
  await db.query(`SELECT id FROM neo_tasks WHERE ${scope} AND parent_id IS NOT NULL ORDER BY id FOR UPDATE`, ownership);
  await db.execute(
    `UPDATE neo_tasks SET state = 'cancelled', state_version = state_version + 1, operation = 'erase',
       actor_kind = 'system', actor_id = NULL, reason_code = 'erasure', event_key = $3, request_fingerprint = NULL,
       changed_at = GREATEST(changed_at, $4::timestamptz), event_occurred_at = $4, wait_reason = NULL, paused_from = NULL
     WHERE ${scope} AND parent_id IS NULL AND NOT neo_task_terminal(state)`,
    [...ownership, `erasure:${requestId}`, now],
  );
}

// The caller holds the canonical lock throughout the privacy transaction.
export async function stopPersonalNeoTasks(
  db: AppDatabase, participantId: string, requestId: string, now: string, canonicalPhone?: string,
): Promise<void> {
  await db.execute("INSERT INTO neo_task_erased_participants (participant_id) VALUES ($1) ON CONFLICT DO NOTHING", [participantId]);
  await stopRoots(db, participantId, requestId, now);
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
  participantId: string; homesParticipantId: string; tenantId: string; requestId: string; now: string;
}): Promise<void> {
  await stopRoots(db, input.participantId, input.requestId, input.now, input.homesParticipantId);
  const held = await db.queryOne(
    `SELECT hold.id FROM privacy_legal_holds hold
     JOIN privacy_requests request ON request.id = hold.privacy_request_id
     WHERE request.user_id = $1 AND request.request_type = 'deletion'
       AND hold.category = 'conversation_records' AND hold.scope_reference = $2 AND hold.status = 'active'
       AND (hold.expires_at IS NULL OR hold.expires_at > $3) LIMIT 1`,
    [input.participantId, neoTaskPrivacyReference(input.participantId), input.now],
  );
  if (held) return;
  await db.execute(
    `DELETE FROM neo_tasks WHERE participant_id = $1 AND origin_homes_participant_id = $2
       AND origin_tenant_id = $3 AND origin_domain = 'homes' AND parent_id IS NULL`,
    [input.participantId, input.homesParticipantId, input.tenantId],
  );
}
