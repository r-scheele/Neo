import type { AppDatabase } from "./db";

/**
 * Finds a row of message_events by its provider message id alone. The unique index starts with the provider,
 * so this first steps through the provider names in that index (one short lookup for each name) and then looks
 * the id up under each of them. It finds exactly what `provider_message_id = parameter` finds, for any name.
 */
export function messageHasProviderId(parameter: string, table = "message_events"): string {
  return `${table}.provider_message_id = ${parameter} AND ${table}.provider IN (
    WITH RECURSIVE names(name) AS (
      SELECT MIN(provider) FROM message_events
      UNION ALL
      SELECT (SELECT MIN(later.provider) FROM message_events later WHERE later.provider > names.name)
      FROM names WHERE names.name IS NOT NULL
    ) SELECT name FROM names WHERE name IS NOT NULL)`;
}

export type RecordedDelivery = { provider_message_id: string; raw_payload: string | null };

/**
 * The delivery that is already recorded for this command, if there is one.
 *
 * Only a delivery attempt writes such a record. While the stored command is on its first claim and was never
 * put back in the queue, there was no earlier attempt, so there is nothing to search for. A second claim raises
 * `attempts`, a retry or a deferral moves `next_attempt_at`, and a replay leaves an audit record. In all those
 * cases, and for a command that is not stored as expected, every outbound message is searched.
 *
 * This does not stop a second send inside one claim: the worker must send a command only once for each claim.
 */
export async function findRecordedDelivery(db: AppDatabase, commandId: string): Promise<RecordedDelivery | undefined> {
  const firstAttempt = await db.queryOne(
    `SELECT command.id FROM outbox_commands command
     WHERE command.id = $1 AND command.status = 'processing' AND command.attempts = 1
       AND command.next_attempt_at = command.created_at
       AND NOT EXISTS (SELECT 1 FROM audit_logs audit
         WHERE audit.entity_type = 'outbox_command' AND audit.entity_id = $1 AND audit.action = 'outbox.replayed')`,
    [commandId],
  );
  if (firstAttempt) return undefined;
  return await db.queryOne<RecordedDelivery>(
    "SELECT provider_message_id, raw_payload FROM message_events WHERE direction = 'outbound' AND provider_message_id <> $1 AND raw_payload LIKE $2 LIMIT 1",
    [`outbox:${commandId}`, `%"commandId":"${commandId}"%`],
  );
}
