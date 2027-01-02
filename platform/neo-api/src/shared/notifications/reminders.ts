import type { AppDatabase } from "../db";
import { withNotificationParticipant } from "./preferences";
import type { NotificationState } from "./store";

export { grantReminderPermission } from "./preferences";

/**
 * Drops every notice of this reminder that has not reached the provider. Call when it is changed or cancelled.
 * A reserved attempt is marked too, so the check before transport sees it; one already sending still reports
 * what the provider did.
 */
export async function cancelReminderNotifications(db: AppDatabase, participantId: string, reminderId: string) {
  await withNotificationParticipant(db, participantId, async (tx) => {
    await tx.execute(
      `UPDATE neo_notification_intents intent SET suppressed_reason = 'superseded'
       WHERE participant_id = $1 AND supersede_key = $2 AND intent->>'eventType' = 'reminder' AND suppressed_reason IS NULL
         AND (delivery_id IS NULL OR EXISTS (SELECT 1 FROM neo_notification_deliveries delivery
           WHERE delivery.id = intent.delivery_id AND delivery.state IN ('queued', 'deferred')))
         AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts attempt
           WHERE attempt.delivery_id = intent.delivery_id AND attempt.state NOT IN ('rejected', 'started'))`,
      [participantId, `reminder:${reminderId}`],
    );
  });
}

/** What became of one due occurrence. "accepted" is the provider taking it, not the handset receiving it. */
export async function reminderDeliveryStatus(db: AppDatabase, input: { participantId: string; occurrenceId: string }) {
  const row = await db.queryOne<{ suppressed: string | null; state: NotificationState | null; reason: string | null }>(
    `SELECT intent.suppressed_reason AS suppressed, delivery.state, delivery.reason_code AS reason
     FROM neo_notification_intents intent
     LEFT JOIN neo_notification_deliveries delivery ON delivery.id = intent.delivery_id
     WHERE intent.participant_id = $1 AND intent.deduplication_key = $2`,
    [input.participantId, `reminder:${input.occurrenceId}`],
  );
  if (!row) return undefined;
  const state: NotificationState = row.suppressed && (!row.state || row.state === "queued" || row.state === "deferred")
    ? "suppressed" : row.state ?? "queued";
  const reasonCode = state === "suppressed" ? row.suppressed ?? row.reason : row.reason;
  return { state, ...(reasonCode && { reasonCode }) };
}
