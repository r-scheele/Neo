import { randomUUID } from "node:crypto";
import { releaseUnsentCostReservation } from "../costs/budgets";
import type { AppDatabase } from "../db";
import { enqueueOutboxCommand, NEO_NOTIFICATION, type ItemAlertScope } from "../durable-queue";
import { instant, isInteger, validateNotificationIntent, type NotificationIntent } from "./contract";
import { guardNotificationContent } from "./disclosure";
import { getNotificationPreferences, notificationParticipant, withNotificationParticipant } from "./preferences";
import { digestPeriod } from "./time";

export const NOTIFICATION_DOMAIN = "neo-notifications";
export const NOTIFICATION_COMMAND_VERSION = "neo-notifications-provider-commands-v1";

export type StoredNotificationIntent = {
  id: string; intent: ReturnType<typeof validateNotificationIntent>; suppressed_reason: string | null; seen_at?: Date | null;
};
export type NotificationState = "queued" | "deferred" | "suppressed" | "held" | "accepted" | "delivered" | "read" | "failed" | "unknown";
export type NotificationDeliveryRow = {
  id: string; participant_id: string; route_id: string; outbox_id: string;
  state: NotificationState; reason_code: string | null;
};

export async function notificationWorkspaceAllowed(db: AppDatabase, participantId: string, workspaceId: string, environment?: string) {
  return Boolean(await db.queryOne(
    `SELECT workspace.id FROM neo_workspaces workspace
     JOIN neo_workspace_members member ON member.workspace_id = workspace.id AND member.user_id = $1 AND member.status = 'active'
     JOIN neo_workspace_member_scopes scope ON scope.member_id = member.id
       AND scope.scope_type = 'workspace' AND scope.scope_ref = workspace.id
     WHERE workspace.id = $2 AND workspace.status = 'active' AND ($3::text IS NULL OR workspace.environment = $3)`,
    [participantId, workspaceId, environment ?? null],
  ));
}

export function getNotificationTask(db: AppDatabase, participantId: string, taskId: string) {
  return db.queryOne<{ state: string; deadline: Date | null; originTenant: string }>(
    `SELECT state, deadline_at AS deadline, origin_tenant_id AS "originTenant" FROM neo_tasks
     WHERE participant_id = $1 AND id = $2 AND NOT neo_task_erased_scope(id) FOR SHARE`,
    [participantId, taskId],
  );
}

export async function publishNotificationIntent(db: AppDatabase, input: NotificationIntent, at = new Date().toISOString()) {
  const intent = validateNotificationIntent(input);
  const now = instant(at);
  if (!now) throw new Error("Invalid notification publication time.");
  return await withNotificationParticipant(db, intent.participantId, async (tx) => {
    if ((intent.taskId && !await getNotificationTask(tx, intent.participantId, intent.taskId))
      || (intent.workspaceId && !await notificationWorkspaceAllowed(tx, intent.participantId, intent.workspaceId))) {
      throw new Error("Notification scope not found.");
    }
    const id = randomUUID();
    const payload = JSON.stringify(intent);
    const inserted = await tx.queryOne<{ id: string }>(
      `INSERT INTO neo_notification_intents (id, participant_id, workspace_id, task_id, route_id, purpose,
         deduplication_key, supersede_key, delivery_mode, expires_at, created_at, intent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (participant_id, deduplication_key) DO NOTHING RETURNING id`,
      [id, intent.participantId, intent.workspaceId ?? null, intent.taskId ?? null, intent.routeId, intent.purpose,
        intent.deduplicationKey, intent.supersedeKey ?? null, intent.delivery.mode, intent.expiresAt, now, payload],
    );
    if (!inserted) {
      const existing = await tx.queryOne<{ id: string; same: boolean }>(
        `SELECT id, intent = $3::jsonb AS same FROM neo_notification_intents
         WHERE participant_id = $1 AND deduplication_key = $2`, [intent.participantId, intent.deduplicationKey, payload],
      );
      if (!existing?.same) throw new Error("Notification deduplication key conflicts with the saved intent.");
      return { id: existing.id, duplicate: true };
    }
    const preferences = await getNotificationPreferences(tx, intent.participantId);
    if (preferences.optedOut) {
      await tx.execute("UPDATE neo_notification_intents SET suppressed_reason = 'opted_out' WHERE id = $1", [id]);
    } else if (intent.delivery.mode === "immediate" || intent.delivery.mode === "scheduled") {
      await queueNotificationDelivery(tx, [{ id, intent, suppressed_reason: null }], now, intent.delivery.mode === "scheduled" ? intent.delivery.at : now);
    } else {
      const period = digestPeriod(now, preferences.timezone ?? intent.timezone, preferences.digestMinute,
        intent.delivery.mode === "weekly_digest" ? preferences.weeklyDay : undefined);
      await tx.execute("UPDATE neo_notification_intents SET digest_due_at = $2 WHERE id = $1", [id, period.due === now ? now : period.end]);
    }
    return { id, duplicate: false };
  });
}

async function queueNotificationDelivery(
  tx: AppDatabase, items: readonly StoredNotificationIntent[], now: string, notBefore: string,
  period?: { scope: string; date: string; end: string },
) {
  const allowed: StoredNotificationIntent[] = [];
  for (const item of items) {
    const { intent } = item;
    const disclosure = await guardNotificationContent(tx, {
      eventId: item.id, tenantId: intent.workspaceId ?? "neo", participantId: intent.participantId,
      parameters: intent.eventType === "item_match" ? [String(intent.data.count)]
        // A reminder's words are checked against the body when the message is built.
        : intent.eventType === "reminder" || intent.eventType === "property_match" ? [] : Object.values(intent.data).map(String),
    });
    if (disclosure.allowed) allowed.push(item);
    else await tx.execute("UPDATE neo_notification_intents SET suppressed_reason = 'disclosure_blocked' WHERE id = $1", [item.id]);
  }
  if (!allowed.length) return false;
  const [{ intent }] = allowed;
  const id = randomUUID();
  const delivery = await tx.queryOne<{ id: string }>(
    `INSERT INTO neo_notification_deliveries
       (id, participant_id, route_id, period_scope, period_key, period_ends_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (participant_id, period_scope, period_key) DO NOTHING RETURNING id`,
    [id, intent.participantId, intent.routeId, period?.scope ?? null, period?.date ?? null, period?.end ?? null, now],
  );
  if (!delivery) return false;
  const claimed = await tx.execute(
    `UPDATE neo_notification_intents SET delivery_id = $1 WHERE id = ANY($2::text[])
       AND participant_id = $3 AND delivery_id IS NULL AND suppressed_reason IS NULL`,
    [id, allowed.map((item) => item.id), intent.participantId],
  );
  if (claimed.changes !== allowed.length) throw new Error("Notification bundle changed during scheduling.");
  const { command } = await enqueueOutboxCommand(tx, {
    domain: NOTIFICATION_DOMAIN, commandContractVersion: NOTIFICATION_COMMAND_VERSION, commandType: NEO_NOTIFICATION,
    tenantId: intent.workspaceId ?? "neo", aggregateType: NOTIFICATION_DOMAIN, aggregateId: id, payload: { deliveryId: id },
    idempotencyKey: `notification:${id}`, provider: "whatsapp", orderingSequence: 1,
    priority: allowed.some((item) => item.intent.priority === "action_required") ? 20 : 100,
    now, notBefore, maxAttempts: 4,
  });
  await tx.execute("UPDATE neo_notification_deliveries SET outbox_id = $2 WHERE id = $1", [id, command.id]);
  return true;
}

type DigestScope = {
  participant_id: string; task_id: string | null; purpose: string; language: string; delivery_mode: "daily_digest" | "weekly_digest";
};

export async function sweepNotificationDigests(db: AppDatabase, now: string, limit = 20, alerts?: ItemAlertScope) {
  if (!instant(now) || !isInteger(limit, 1, 100)) throw new Error("Invalid notification sweep.");
  const filter = (param: number) => alerts ? `AND purpose = 'item_match_alerts' AND intent->>'eventType' = 'item_match'
    AND route_id = $${param}` : "";
  const audience = alerts ? [alerts.routeId] : [];
  await db.execute(
    `UPDATE neo_notification_intents SET suppressed_reason = 'expired'
     WHERE delivery_id IS NULL AND suppressed_reason IS NULL AND expires_at <= $1 ${filter(2)}`, [now, ...audience],
  );
  const scopes = await db.query<DigestScope>(
    `SELECT participant_id, task_id, purpose, delivery_mode, language
     FROM (
       SELECT participant_id, task_id, purpose, delivery_mode, intent->>'language' AS language, digest_due_at
       FROM neo_notification_intents
       WHERE delivery_id IS NULL AND suppressed_reason IS NULL AND digest_due_at IS NOT NULL AND digest_due_at <= $1 ${filter(4)}
       ORDER BY digest_due_at, ordinal LIMIT $2
     ) due GROUP BY participant_id, task_id, purpose, delivery_mode, language
     ORDER BY min(digest_due_at), participant_id, task_id, purpose, delivery_mode, language LIMIT $3`, [now, limit * 20, limit, ...audience],
  );
  let created = 0;
  for (const scope of scopes) {
    if (created >= limit) break;
    if (await queueDueDigest(db, scope, now, alerts)) created += 1;
  }
  return created;
}

async function queueDueDigest(db: AppDatabase, scope: DigestScope, now: string, alerts?: ItemAlertScope) {
  const bucket = JSON.stringify([scope.task_id, scope.purpose, scope.delivery_mode, scope.language]);
  return await db.transaction(async (tx) => {
    const participant = await notificationParticipant(tx, scope.participant_id);
    if (alerts && !participant) return false;
    if (!participant) {
      // Suspension can be lifted, so keep the items and look again tomorrow instead of on every sweep.
      await tx.execute(
        `UPDATE neo_notification_intents SET digest_due_at = $3::timestamptz + INTERVAL '1 day'
         WHERE participant_id = $1 AND delivery_id IS NULL AND suppressed_reason IS NULL AND digest_due_at <= $2`,
        [scope.participant_id, now, now],
      );
      return false;
    }
    return await tx.withAdvisoryLock(`canonical-participant:${participant.phone}`, async () => {
      if ((await notificationParticipant(tx, scope.participant_id))?.phone !== participant.phone) return false;
      const bucketFilter = `participant_id = $1 AND task_id IS NOT DISTINCT FROM $2 AND purpose = $3 AND delivery_mode = $4
           AND intent->>'language' = $5 AND delivery_id IS NULL AND suppressed_reason IS NULL
           ${alerts ? "AND route_id = $7 AND intent->>'eventType' = 'item_match'" : ""}`;
      const args = [scope.participant_id, scope.task_id, scope.purpose, scope.delivery_mode, scope.language];
      const route = alerts ? [alerts.routeId] : [];
      const movePendingTo = async (next: string) => await tx.execute(
        `UPDATE neo_notification_intents SET digest_due_at = ${alerts ? "$8" : "$7"}
         WHERE ${bucketFilter} AND digest_due_at <= $6`, [...args, now, ...route, next],
      );
      const items = await tx.query<StoredNotificationIntent & { created_at: Date }>(
        `SELECT id, intent, suppressed_reason, created_at FROM neo_notification_intents
         WHERE ${bucketFilter} AND expires_at > $6 AND digest_due_at <= $6
         ORDER BY digest_due_at, ordinal LIMIT 100 FOR UPDATE`, [...args, now, ...route],
      );
      const first = items[0]?.intent;
      if (!first) return false;
      const prefs = await getNotificationPreferences(tx, first.participantId);
      const period = digestPeriod(now, prefs.timezone ?? first.timezone, prefs.digestMinute,
        scope.delivery_mode === "weekly_digest" ? prefs.weeklyDay : undefined);
      const last = await tx.queryOne<{ end: Date }>(
        `SELECT period_ends_at AS "end" FROM neo_notification_deliveries
         WHERE participant_id = $1 AND period_scope = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [first.participantId, bucket],
      );
      if (last && Date.parse(now) < last.end.getTime()) {
        await movePendingTo(last.end.toISOString());
        return false;
      }
      const ready = items.filter(({ intent, created_at }) => created_at.getTime() <= Date.parse(period.due) && intent.routeId === first.routeId
        && intent.workspaceId === first.workspaceId && intent.language === first.language && intent.cost.currency === first.cost.currency);
      const queued = ready.length > 0 && await queueNotificationDelivery(tx, ready, now, now, { ...period, scope: bucket });
      await movePendingTo(period.end);
      return queued;
    });
  });
}

const historyProjection = `SELECT intent.id, intent.task_id AS "taskId", intent.purpose,
    intent.intent->>'eventType' AS "eventType", intent.intent->'data' AS data,
    intent.created_at AS "createdAt", intent.seen_at AS "seenAt",
    COALESCE(CASE WHEN intent.suppressed_reason = 'delivery_preference' THEN 'held'
      WHEN intent.suppressed_reason IS NOT NULL THEN 'suppressed' END, delivery.state, 'queued') AS state,
    COALESCE(intent.suppressed_reason, delivery.reason_code) AS "reasonCode"
  FROM neo_notification_intents intent LEFT JOIN neo_notification_deliveries delivery ON delivery.id = intent.delivery_id`;

type Activity = {
  id: string; taskId: string | null; purpose: string; eventType: NotificationIntent["eventType"]; data: NotificationIntent["data"]; createdAt: Date; seenAt: Date | null; state: NotificationState; reasonCode: string | null;
};

export async function listNotificationActivity(db: AppDatabase, participantId: string, limit = 50) {
  if (!isInteger(limit, 1, 100)) throw new Error("Invalid activity limit.");
  return await db.query<Activity>(
    `${historyProjection} WHERE intent.participant_id = $1 ORDER BY intent.ordinal DESC LIMIT $2`, [participantId, limit],
  );
}

export function getNotificationActivity(db: AppDatabase, participantId: string, intentId: string) {
  return db.queryOne<Activity>(`${historyProjection} WHERE intent.participant_id = $1 AND intent.id = $2`, [participantId, intentId]);
}

export function getNotificationActivityCounts(db: AppDatabase, participantId: string) {
  return db.queryOne<{ outstanding: number; failed: number }>(
    `SELECT count(*) FILTER (WHERE state IN ('queued', 'deferred', 'held', 'unknown') AND "seenAt" IS NULL)::int AS outstanding,
            count(*) FILTER (WHERE state = 'failed')::int AS failed
     FROM (${historyProjection} WHERE intent.participant_id = $1) activity`, [participantId],
  );
}

export async function getNotificationOffer(db: AppDatabase, participantId: string, offerId: string): Promise<unknown> {
  return (await db.queryOne<{ offer: unknown }>(
    `SELECT offer FROM neo_notification_deliveries
     WHERE participant_id = $1 AND offer IS NOT NULL AND (id = $2 OR offer->>'id' = $2)
       AND state IN ('accepted', 'delivered', 'read', 'unknown') ORDER BY created_at DESC LIMIT 1`, [participantId, offerId],
  ))?.offer;
}

/**
 * Retires an attempt that was saved but never handed to the provider, and returns its hold. False when it was, or may
 * have been, handed over: that send stays unknown. The handover changes this same row and needs it to be `pending`, so
 * only one of the two can happen. An empty `handoff` comes from a version that did not record the handover. It is never
 * taken back, because that worker may still be sending. Such a version can also mark a `pending` attempt unknown. It was
 * never handed over either, but an unknown notice is never retried, so only a caller that ends the notice may pass `ending`.
 */
export async function takeBackUnsent(tx: AppDatabase, deliveryId: string, attemptId: string, now: string, ending = false) {
  const taken = await tx.execute(
    "UPDATE neo_notification_attempts SET state = 'rejected', updated_at = $2 WHERE id = $1 AND (state = 'started' OR $3 AND state = 'unknown') AND handoff = 'pending'",
    [attemptId, now, ending]);
  if (!taken.changes) return false;
  await releaseUnsentCostReservation(tx, deliveryId, attemptId);
  return true;
}

export async function eraseParticipantNotifications(db: AppDatabase, participantId: string, now: string) {
  await db.transaction(async (tx) => {
    await tx.execute(
      `DELETE FROM outbox_aggregate_sequences WHERE aggregate_type = $2 AND aggregate_id IN
        (SELECT id FROM neo_notification_deliveries WHERE participant_id = $1)`, [participantId, NOTIFICATION_DOMAIN],
    );
    await tx.execute(
      `UPDATE outbox_commands command SET action_id = NULL, aggregate_id = command.id, tenant_id = 'neo',
         canonical_payload_json = '{}', response_json = NULL, provider_reference = NULL,
         status = 'cancelled', reconciliation_status = 'none', lease_owner = NULL, lease_expires_at = NULL,
         idempotency_key = 'erased:notification:' || command.id, trace_id = '[erased]',
         privacy_erased_at = $2, updated_at = $2, error_type = NULL, error_message = NULL
       FROM neo_notification_deliveries delivery WHERE delivery.outbox_id = command.id AND delivery.participant_id = $1`,
      [participantId, now],
    );
    // No worker can find these attempts once they are deleted. The money held for a send that may have gone out stays held.
    const unsent = await tx.query<{ id: string; deliveryId: string }>(
      `SELECT attempt.id, attempt.delivery_id AS "deliveryId" FROM neo_notification_attempts attempt
       JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
       WHERE delivery.participant_id = $1 AND attempt.handoff = 'pending'`, [participantId]);
    for (const attempt of unsent) await takeBackUnsent(tx, attempt.deliveryId, attempt.id, now, true);
    await tx.execute("DELETE FROM neo_notification_intents WHERE participant_id = $1", [participantId]);
    await tx.execute("DELETE FROM neo_notification_deliveries WHERE participant_id = $1", [participantId]);
    await tx.execute("DELETE FROM neo_notification_windows WHERE participant_id = $1", [participantId]);
    await tx.execute(
      `DELETE FROM neo_notification_ingress
       WHERE phone IN (SELECT canonical_participant_phone_key(phone_number) FROM users WHERE id = $1)`, [participantId],
    );
    await tx.execute("DELETE FROM neo_notification_permissions WHERE participant_id = $1", [participantId]);
    await tx.execute("DELETE FROM neo_notification_preferences WHERE participant_id = $1", [participantId]);
  });
}

export async function markNotificationActivitySeen(db: AppDatabase, participantId: string, intentId: string, now: string) {
  if (!instant(now)) throw new Error("Invalid notification history timestamp.");
  return Boolean((await db.execute(
    `UPDATE neo_notification_intents SET seen_at = COALESCE(seen_at, $3)
     WHERE participant_id = $1 AND id = $2`, [participantId, intentId, now],
  )).changes);
}

// The buyer lock serializes decisions across all routes, including unqueued digest entries.
export async function supersedeWaitingIntents(tx: AppDatabase, participantId: string, reference: string, olderThanVersion: number) {
  await tx.execute(`UPDATE neo_notification_intents i SET suppressed_reason='superseded'
    WHERE participant_id=$1 AND purpose='item_match_alerts' AND supersede_key=$2 AND suppressed_reason IS NULL
      AND CASE WHEN split_part(deduplication_key, ':', 3) ~ '^[0-9]+$' THEN split_part(deduplication_key, ':', 3)::numeric END < $3
      AND (delivery_id IS NULL OR EXISTS (SELECT 1 FROM neo_notification_deliveries d
        WHERE d.id=i.delivery_id AND state IN ('queued','deferred')))
      AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts a WHERE a.delivery_id=i.delivery_id AND a.state <> 'rejected')`,
  [participantId, reference, olderThanVersion]);
}
