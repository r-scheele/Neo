import type { AppDatabase } from "../shared/db";

export function neoTaskPrivacyReference(participantId: string): string {
  return `neo-tasks:${participantId}`;
}

export async function hasPersonalNeoTasks(db: AppDatabase, participantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT id FROM neo_tasks WHERE participant_id = $1 LIMIT 1", [participantId]));
}

// The privacy caller takes the same canonical lock as task access before revoking execution.
export async function stopPersonalNeoTasks(db: AppDatabase, participantId: string, requestId: string, now: string): Promise<void> {
  await db.execute("INSERT INTO neo_task_erased_participants (participant_id) VALUES ($1) ON CONFLICT DO NOTHING", [participantId]);
  await db.execute(
    `UPDATE neo_tasks SET state = 'cancelled', state_version = state_version + 1, operation = 'erase',
       actor_id = NULL, event_key = $2, request_fingerprint = NULL,
       changed_at = GREATEST(changed_at, $3::timestamptz), wait_reason = NULL, paused_from = NULL
     WHERE participant_id = $1 AND parent_id IS NULL AND NOT neo_task_terminal(state)`,
    [participantId, `erasure:${requestId}`, now],
  );
}

export async function erasePersonalNeoTasks(db: AppDatabase, participantId: string): Promise<void> {
  await db.execute("DELETE FROM neo_tasks WHERE participant_id = $1 AND parent_id IS NULL", [participantId]);
}
