import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../db";
import {
  AmbiguousProviderError, completeOutboxCommand, deferOutboxCommand, failOutboxCommand,
  getOutboxCommand, lockMessageClaim, NEO_NOTIFICATION, TransientProviderError, type OutboxCommand,
} from "../durable-queue";
import type { ChannelRoute } from "../platform/channel-routing";
import { defineDomainQueueRegistration } from "../platform/domain-queue";
import { notificationCategory, NOTIFICATION_PURPOSES, type NotificationIntent } from "./contract";
import { decideNotificationDelivery, notificationSuppression, type DeliveryEligibility } from "./policy";
import { getNotificationPermission, getNotificationPreferences, notificationParticipant, notificationRouteBinding } from "./preferences";
import {
  getNotificationTask, NOTIFICATION_COMMAND_VERSION, NOTIFICATION_DOMAIN,
  notificationWorkspaceAllowed, type NotificationDeliveryRow, type StoredNotificationIntent,
} from "./store";
import { loadNotificationTemplates } from "./templates";
import { notificationDay } from "./time";

export const NOTIFICATION_TEMPLATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
type SendEligibility = Exclude<DeliveryEligibility, { mode: "blocked" }>;
type SendOutcome = "accepted" | "failed" | "rejected" | "unknown";
type Cost = NotificationIntent["cost"];

type SendInput = {
  attemptId: string; deliveryId: string; toPhoneNumber: string; route: ChannelRoute;
  intents: readonly NotificationIntent[]; eligibility: SendEligibility;
};

export type NotificationAdapter = {
  // Preparing an offer/payload must be local. Only send() may contact the provider.
  prepare(input: SendInput): { offer?: unknown; send(): Promise<{ providerReference: string }> };
};

export class NotificationRejectedError extends Error {
  constructor(readonly reason: "provider_opt_out" | "provider_frequency_cap" | "provider_rejected", readonly retryable = false) {
    super(reason);
  }
}

type SendObservation = {
  notificationId: string; attemptId: string; participantId: string; taskId?: string;
  category: ReturnType<typeof notificationCategory>; windowOpen: boolean; outcome: SendOutcome;
};

export type NotificationRuntime = {
  enabled: boolean;
  environment: string;
  routes: ReadonlyMap<string, ChannelRoute>;
  adapters: ReadonlyMap<string, NotificationAdapter>;
  clock?: () => string;
  maxTemplateAgeMs?: number;
  hasEntitlement?: (db: AppDatabase, intent: NotificationIntent, now: string) => Promise<boolean>;
  hasBudget?: (db: AppDatabase, intents: readonly NotificationIntent[], cost: Cost, now: string) => Promise<boolean>;
  onSendOutcome?: (observation: SendObservation) => void | Promise<void>;
};

export function notificationQueue(runtime: NotificationRuntime) {
  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: NOTIFICATION_DOMAIN, eventContractVersion: "neo-notifications-provider-events-v1",
    commandContractVersion: NOTIFICATION_COMMAND_VERSION, inbox: {},
    outbox: { [NEO_NOTIFICATION]: (db, command) => dispatchNotification(db, command, runtime) },
  });
}

function canUseClaim(db: AppDatabase, command: OutboxCommand<unknown, string>, now: string) {
  return lockMessageClaim(db, command).then((expires) => Boolean(expires && expires > now));
}

type Attempt = {
  id: string; state: "started" | "unknown" | "accepted" | "delivered" | "read" | "failed" | "rejected";
  provider_reference: string | null;
};

async function loadDelivery(db: AppDatabase, commandId: string) {
  return await db.queryOne<NotificationDeliveryRow>(
    "SELECT id, participant_id, route_id, outbox_id, state, reason_code FROM neo_notification_deliveries WHERE outbox_id = $1",
    [commandId],
  );
}

export async function dispatchNotification(db: AppDatabase, command: OutboxCommand<unknown, string>, runtime: NotificationRuntime) {
  if (command.commandType !== NEO_NOTIFICATION || command.domain !== NOTIFICATION_DOMAIN
    || command.commandContractVersion !== NOTIFICATION_COMMAND_VERSION || !runtime.enabled) return;
  const delivery = await loadDelivery(db, command.id);
  if (!delivery) return;
  const clock = runtime.clock ?? (() => new Date().toISOString());
  const participant = await notificationParticipant(db, delivery.participant_id);
  if (!participant) {
    await db.transaction(async (tx) => {
      const now = clock();
      if (await canUseClaim(tx, command, now) && await loadDelivery(tx, command.id)) {
        await finishWithoutSend(tx, command, delivery.id, "suppressed", "destination_unavailable", now);
      }
    });
    return;
  }

  const observation = await db.withAdvisoryLock(`canonical-participant:${participant.phone}`, async () => {
    const prepared = await db.transaction(async (tx) => {
      if (!await canUseClaim(tx, command, clock())) return;
      const current = await loadDelivery(tx, command.id);
      if (!current) return;
      const previous = await tx.queryOne<Attempt>(
        `SELECT id, state, provider_reference FROM neo_notification_attempts
         WHERE delivery_id = $1 AND state <> 'rejected' ORDER BY started_at DESC, id DESC LIMIT 1`, [current.id],
      );
      if (previous) {
        const now = clock();
        if (previous.state === "started" || previous.state === "unknown") {
          await markAttemptUnknown(tx, current.id, previous.id, previous.provider_reference, now);
          await failOutboxCommand(tx, command as OutboxCommand, new AmbiguousProviderError("Notification outcome requires a receipt.", previous.provider_reference ?? undefined), now);
        } else {
          await completeOutboxCommand(tx, command.id, { providerReference: previous.provider_reference ?? undefined, now });
        }
        return;
      }
      if (command.attempts > command.maxAttempts) {
        const now = clock();
        await failOutboxCommand(tx, command as OutboxCommand, new Error("Dispatch attempts exhausted."), now);
        await updateDelivery(tx, current.id, "failed", "dispatch_error", now);
        return;
      }
      return await prepareAttempt(tx, command, current, participant.phone, runtime, clock);
    }, { requireTopLevel: true });
    if (!prepared) return;
    const dispatchAt = clock();
    if (dispatchAt >= (command.leaseExpiresAt ?? "")) return;
    if (!prepared.stillEligible(dispatchAt)) {
      await db.transaction(async (tx) => {
        if (!await canUseClaim(tx, command, dispatchAt)) return;
        await tx.execute("UPDATE neo_notification_attempts SET state = 'rejected', updated_at = $2 WHERE id = $1",
          [prepared.attemptId, dispatchAt]);
        await updateDelivery(tx, delivery.id, "deferred", "policy_changed", dispatchAt, true);
        await deferOutboxCommand(tx, command as OutboxCommand, dispatchAt, dispatchAt, { reasonCode: "policy_changed" });
      });
      return;
    }
    let result: { outcome: SendOutcome; reason?: string; providerReference?: string; retry?: boolean };
    try {
      const { providerReference } = await prepared.send();
      if (!/^[A-Za-z0-9._:=+-]{1,512}$/.test(providerReference)) throw new AmbiguousProviderError("Notification response has no safe provider reference.");
      result = { outcome: "accepted", providerReference };
    } catch (error) {
      if (error instanceof NotificationRejectedError) {
        result = { outcome: error.retryable ? "rejected" : "failed", reason: error.reason, retry: error.retryable };
      } else {
        const reference = error instanceof AmbiguousProviderError ? error.providerReference : undefined;
        result = { outcome: "unknown", providerReference: reference && /^[A-Za-z0-9._:=+-]{1,512}$/.test(reference) ? reference : undefined };
      }
    }

    const settled = await db.transaction(async (tx) => {
      const now = clock();
      if (!await canUseClaim(tx, command, now)) return false;
      if (result.outcome === "accepted") {
        await tx.execute(
          "UPDATE neo_notification_attempts SET state = 'accepted', provider_reference = $2, updated_at = $3 WHERE id = $1",
          [prepared.attemptId, result.providerReference, now],
        );
        await updateDelivery(tx, delivery.id, "accepted", null, now);
        await completeOutboxCommand(tx, command.id, { providerReference: result.providerReference, now });
      } else if (result.outcome === "unknown") {
        await markAttemptUnknown(tx, delivery.id, prepared.attemptId, result.providerReference ?? null, now);
        await failOutboxCommand(tx, command as OutboxCommand, new AmbiguousProviderError("Notification outcome requires a receipt.", result.providerReference), now);
      } else {
        await tx.execute("UPDATE neo_notification_attempts SET state = 'rejected', updated_at = $2 WHERE id = $1", [prepared.attemptId, now]);
        if (result.reason === "provider_opt_out" && prepared.category === "marketing") {
          await tx.execute(
            `UPDATE neo_notification_permissions SET granted = FALSE
             WHERE participant_id = $1 AND scope = 'purpose' AND scope_key = ANY($2::text[])`,
            [delivery.participant_id, NOTIFICATION_PURPOSES.filter((purpose) => notificationCategory(purpose) === "marketing")],
          );
        }
        const error = result.retry ? new TransientProviderError(result.reason ?? "provider_rejected") : new Error(result.reason);
        const failed = await failOutboxCommand(tx, command as OutboxCommand, error, now);
        await updateDelivery(tx, delivery.id, failed.status === "retry" ? "deferred" : "failed", result.reason ?? null, now, true);
      }
      return true;
    }).catch(async () => {
      await db.transaction(async (tx) => {
        const now = clock();
        if (!await canUseClaim(tx, command, now)) return;
        await markAttemptUnknown(tx, delivery.id, prepared.attemptId, null, now);
        await failOutboxCommand(tx, command as OutboxCommand, new AmbiguousProviderError("Notification outcome requires a receipt."), now);
      }).catch(() => { throw new AmbiguousProviderError("Notification outcome requires a receipt."); });
      result = { outcome: "unknown" };
      return true;
    });
    if (!settled) return;
    return {
      notificationId: delivery.id, attemptId: prepared.attemptId, participantId: delivery.participant_id,
      taskId: prepared.taskId, category: prepared.category, windowOpen: prepared.windowOpen, outcome: result.outcome,
    };
  });
  if (observation) {
    // The attempt is durable before this integration hook runs. Hook errors must never retry a send.
    await Promise.resolve().then(() => runtime.onSendOutcome?.(observation)).catch(() => undefined);
  }
}

async function prepareAttempt(
  tx: AppDatabase, command: OutboxCommand<unknown, string>, delivery: NotificationDeliveryRow, phone: string,
  runtime: NotificationRuntime, clock: () => string,
) {
  const route = runtime.routes.get(delivery.route_id);
  const adapter = runtime.adapters.get(delivery.route_id);
  const routeValid = Boolean(route?.enabled && route.channel === "whatsapp" && route.environment === runtime.environment);
  const identityValid = (await notificationParticipant(tx, delivery.participant_id))?.phone === phone;
  const items = await tx.query<StoredNotificationIntent & { superseded: boolean }>(
    `SELECT item.id, item.intent, item.suppressed_reason, item.seen_at,
      EXISTS (SELECT 1 FROM neo_notification_intents newer
        WHERE newer.participant_id = item.participant_id AND newer.purpose = item.purpose AND newer.route_id = item.route_id
          AND newer.task_id IS NOT DISTINCT FROM item.task_id AND newer.workspace_id IS NOT DISTINCT FROM item.workspace_id
          AND newer.supersede_key = item.supersede_key AND newer.ordinal > item.ordinal) AS superseded
     FROM neo_notification_intents item WHERE item.delivery_id = $1 AND item.participant_id = $2 ORDER BY item.ordinal FOR UPDATE`,
    [delivery.id, delivery.participant_id],
  );
  const first = items[0]?.intent;
  if (!first) return await finishWithoutSend(tx, command, delivery.id, "suppressed", "no_eligible_items", clock());
  const preferences = await getNotificationPreferences(tx, first.participantId);
  const grant = await getNotificationPermission(tx, first.participantId, "purpose", first.purpose);
  const task = first.taskId ? await getNotificationTask(tx, first.participantId, first.taskId) : undefined;
  const taskPause = first.taskId ? await getNotificationPermission(tx, first.participantId, "task", first.taskId) : undefined;
  const workspaceAllowed = !first.workspaceId || await notificationWorkspaceAllowed(tx, first.participantId, first.workspaceId, runtime.environment);
  const entitlement = new Map<string, boolean>();
  for (const { id, intent, suppressed_reason, seen_at } of items) {
    if (!suppressed_reason && !seen_at && intent.requiresEntitlement) {
      entitlement.set(id, await runtime.hasEntitlement?.(tx, intent, clock()) === true);
    }
  }
  const window = route && await tx.queryOne<{ last: Date }>(
    `SELECT last_inbound_at AS last FROM neo_notification_windows
     WHERE participant_id = $1 AND route_id = $2 AND route_binding = $3`, [first.participantId, route.routeId, notificationRouteBinding(route)],
  );
  const templates = route ? await loadNotificationTemplates(tx, route, true) : [];
  const now = clock();
  const taskRelevant = !first.taskId || Boolean(task && !["cancelled", "expired"].includes(task.state)
    && (!task.deadline || task.deadline.getTime() > Date.parse(now))
    && (!route || task.originTenant === route.tenantId));
  const allowed: StoredNotificationIntent["intent"][] = [];
  let lastReason = "no_eligible_items";
  for (const item of items) {
    let reason = item.suppressed_reason ?? notificationSuppression({
      intent: item.intent, now, identityValid: identityValid && workspaceAllowed, optedOut: preferences.optedOut,
      consent: grant?.granted === true, taskRelevant, superseded: item.superseded,
      entitled: entitlement.get(item.id) === true,
    });
    if (!reason && item.seen_at) reason = "already_seen";
    if (!reason && !preferences.includeNoChange && item.intent.eventType === "task_progress"
      && item.intent.data.phase === "no_change") reason = "no_change";
    if (!reason && preferences.deliveryPreference === "action_required" && item.intent.priority !== "action_required") {
      // In a mixed digest keep the normal items in history without putting them in the send.
      reason = "delivery_preference";
    }
    if (!reason) allowed.push(item.intent);
    else {
      lastReason = reason;
      await tx.execute("UPDATE neo_notification_intents SET suppressed_reason = $2 WHERE id = $1", [item.id, reason]);
    }
  }
  if (!allowed.length) return await finishWithoutSend(tx, command, delivery.id,
    lastReason === "delivery_preference" ? "held" : "suppressed", lastReason, now);
  const cost: Cost = {
    estimatedMinor: allowed.some((intent) => intent.cost.estimatedMinor === null) ? null
      : Math.max(...allowed.map((intent) => intent.cost.estimatedMinor ?? 0)),
    currency: first.cost.currency,
  };
  const budgetAvailable = runtime.hasBudget ? await runtime.hasBudget(tx, allowed, cost, clock()) : cost.estimatedMinor === 0;
  const decisionTime = clock();
  const day = notificationDay(decisionTime, preferences.timezone ?? first.timezone);
  const rate = await tx.queryOne<{ count: number }>(
    `SELECT count(*)::int AS count FROM neo_notification_attempts attempt
     JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
     WHERE delivery.participant_id = $1 AND attempt.started_at >= $2 AND attempt.started_at < $3 AND attempt.state <> 'rejected'`,
    [first.participantId, day.start, day.end],
  );
  const decideAt = (at: string) => decideNotificationDelivery({
    intents: allowed, now: at, route, preferences, consent: grant?.granted === true,
    identityValid, taskRelevant: taskRelevant && (!task?.deadline || task.deadline.getTime() > Date.parse(at)),
    entitled: true, superseded: false, duplicate: false,
    purposePausedUntil: grant?.pausedUntil, taskPausedUntil: taskPause?.pausedUntil,
    lastInboundAt: window?.last.toISOString(), sentToday: rate?.count ?? 0, providerEligible: routeValid && Boolean(adapter),
    budgetAvailable, templates, maxTemplateAgeMs: runtime.maxTemplateAgeMs ?? NOTIFICATION_TEMPLATE_MAX_AGE_MS,
  });
  const decision = decideAt(decisionTime);
  if ("blocked" in decision) {
    const { blocked } = decision;
    if (blocked.disposition === "defer") {
      const lastExpiry = allowed.reduce((max, intent) => intent.expiresAt > max ? intent.expiresAt : max, "");
      if (blocked.until >= lastExpiry) return await finishWithoutSend(tx, command, delivery.id, "suppressed", "expires_before_eligible", decisionTime);
      await updateDelivery(tx, delivery.id, "deferred", blocked.reasonCode, decisionTime);
      await deferOutboxCommand(tx, command as OutboxCommand, blocked.until, decisionTime, { reasonCode: blocked.reasonCode });
      return;
    }
    return await finishWithoutSend(tx, command, delivery.id, blocked.disposition === "suppress" ? "suppressed" : "held", blocked.reasonCode, decisionTime);
  }
  if (!route || !adapter || decisionTime >= (command.leaseExpiresAt ?? "")) return;
  const attemptId = randomUUID();
  const eligibility = decision.eligibility;
  const prepared = adapter.prepare({ attemptId, deliveryId: delivery.id, toPhoneNumber: phone, route, intents: allowed, eligibility });
  const offer = prepared.offer === undefined ? null : JSON.stringify(prepared.offer);
  if (offer && Buffer.byteLength(offer) > 8192) throw new Error("Notification offer exceeds the storage limit.");
  await tx.execute(
    `INSERT INTO neo_notification_attempts (id, delivery_id, claim, provider, account_id, address_id, environment,
       mode, state, estimated_minor, currency, started_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'started', $9, $10, $11, $11)`,
    [attemptId, delivery.id, command.leaseOwner, route.provider, route.accountId, route.addressId, route.environment,
      eligibility.mode, cost.estimatedMinor, cost.currency, decisionTime],
  );
  await tx.execute("UPDATE neo_notification_deliveries SET offer = $2 WHERE id = $1", [delivery.id, offer]);
  return {
    ...prepared, attemptId, taskId: first.taskId, category: notificationCategory(first.purpose), windowOpen: eligibility.mode === "in_session",
    stillEligible(at: string) {
      if (at === decisionTime) return true;
      return JSON.stringify(decideAt(at).eligibility) === JSON.stringify(eligibility);
    },
  };
}

async function finishWithoutSend(
  tx: AppDatabase, command: OutboxCommand<unknown, string>, id: string, state: "held" | "suppressed", reason: string, now: string,
) {
  await updateDelivery(tx, id, state, reason, now);
  await completeOutboxCommand(tx, command.id, { response: { state, reasonCode: reason }, now });
}

export async function updateDelivery(
  db: AppDatabase, id: string, state: NotificationDeliveryRow["state"], reason: string | null, now: string, clearOffer = false,
) {
  await db.execute(
    `UPDATE neo_notification_deliveries SET state = $2, reason_code = $3, updated_at = $4,
       offer = CASE WHEN $5 THEN NULL ELSE offer END WHERE id = $1`, [id, state, reason, now, clearOffer],
  );
}

async function markAttemptUnknown(db: AppDatabase, deliveryId: string, attemptId: string, reference: string | null, now: string) {
  await db.execute(
    `UPDATE neo_notification_attempts SET state = 'unknown', provider_reference = COALESCE($2, provider_reference),
       updated_at = $3 WHERE id = $1`, [attemptId, reference, now],
  );
  await updateDelivery(db, deliveryId, "unknown", "provider_outcome_unknown", now);
}

export async function recordNotificationQueueFailure(db: AppDatabase, command: OutboxCommand, now: string) {
  if (command.commandType !== NEO_NOTIFICATION) return;
  await db.transaction(async (tx) => {
    const delivery = await loadDelivery(tx, command.id);
    if (!delivery) return;
    const current = await getOutboxCommand(tx, command.id);
    if (current.status === "retry" || current.status === "dead_letter") {
      const active = await tx.queryOne<Attempt>(
        "SELECT id, state, provider_reference FROM neo_notification_attempts WHERE delivery_id = $1 AND state = 'started' LIMIT 1",
        [delivery.id],
      );
      if (active) {
        // A local error after committing the marker is ambiguous regardless of queue retry classification.
        await markAttemptUnknown(tx, delivery.id, active.id, active.provider_reference, now);
        await tx.execute(
          `UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', lease_owner = NULL,
             lease_expires_at = NULL, error_type = 'AmbiguousProviderError', error_message = 'Notification outcome requires a receipt.'
           WHERE id = $1 AND status IN ('retry', 'dead_letter')`, [command.id],
        );
      } else if (delivery.state === "queued" || delivery.state === "deferred") {
        await updateDelivery(tx, delivery.id, current.status === "retry" ? "deferred" : "failed", "dispatch_error", now);
      }
    }
  });
}
