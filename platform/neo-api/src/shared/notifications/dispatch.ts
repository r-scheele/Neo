import { randomUUID } from "node:crypto";
import { releaseUnsentCostReservation } from "../costs/budgets";
import { insertAuditLogAsync, type AuditActor } from "../audit";
import type { AppDatabase } from "../db";
import {
  AmbiguousProviderError, completeOutboxCommand, deferOutboxCommand, failOutboxCommand,
  getOutboxCommand, isRetryableDurablePreDispatchDatabaseError, lockMessageClaim, NEO_NOTIFICATION, previewDurableOutboxClose,
  requireOperationsAdmin, resolveOutboxReconciliation, TransientProviderError, type OutboxCommand,
} from "../durable-queue";
import type { ChannelRoute } from "../platform/channel-routing";
import { defineDomainQueueRegistration } from "../platform/domain-queue";
import { itemMatchVersion, notificationCategory, type NotificationIntent } from "./contract";
import { estimateNotificationCost, recordNotificationCost } from "./cost";
import { guardNotificationContent, notificationBody } from "./disclosure";
import { loadJobReportCopy, type JobReportCopy } from "./job-report";
import { decideNotificationDelivery, notificationSuppression, type DeliveryEligibility } from "./policy";
import { getNotificationPermission, getNotificationPreferences, notificationParticipant, notificationRouteBinding, recordProviderMarketingOptOut, syncNotificationInbox } from "./preferences";
import {
  getNotificationTask, NOTIFICATION_COMMAND_VERSION, NOTIFICATION_DOMAIN,
  notificationWorkspaceAllowed, takeBackUnsent, type NotificationDeliveryRow, type StoredNotificationIntent,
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
  /** Loaded from the saved snapshot when this send is a job report. */
  report?: JobReportCopy;
  itemLink?: string;
};

export type NotificationAdapter = {
  // Preparing an offer/payload must be local. Only send() may contact the provider.
  // content is every string send() puts in front of the recipient; the disclosure guard checks it first.
  prepare(input: SendInput): {
    content: { body: string; parameters: readonly string[] };
    /** Everything that takes time before the provider call, such as the send guard's reads. It contacts no provider. */
    ready?(): Promise<void>;
    offer?: unknown;
    /** After ready(), this starts the provider call at once. */
    send(): Promise<{ providerReference: string }>;
  };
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
  /** Holds money for one attempt in the preparing transaction. False means nothing may be sent. */
  reserve?: (tx: AppDatabase, send: NotificationReservation) => Promise<boolean>;
  enabled: boolean;
  environment: string;
  routes: ReadonlyMap<string, ChannelRoute>;
  adapters: ReadonlyMap<string, NotificationAdapter>;
  clock?: () => string;
  maxTemplateAgeMs?: number;
  /** Under the buyer lock. Undefined means stale, null means no current public link. */
  stillRelevant?: (tx: AppDatabase, buyer: string, reference: string, version: number) => Promise<string | null | undefined>;
  /** A send that must not use a paid template: it goes inside the service window or is held. */
  sessionOnly?: (intent: NotificationIntent) => boolean;
  /** Read again at the last moment before the provider call: a time-limited approval may have run out. */
  stillAuthorised?: (intents: readonly NotificationIntent[], at: string, reservation?: NotificationReservation) => boolean;
  /**
   * Asked for a reminder after its attempt is reserved, just before the provider call: does the current rate and
   * approval still cover this send? A reminder is not sent without a yes.
   */
  sendStillFree?: (db: AppDatabase, intents: readonly NotificationIntent[], at: string, reservation?: NotificationReservation) => Promise<boolean>;
  /** False suppresses one notice because what it is about is no longer true for this person. */
  stillCurrent?: (db: AppDatabase, intent: NotificationIntent, at: string) => Promise<boolean>;
  hasEntitlement?: (db: AppDatabase, intent: NotificationIntent, now: string) => Promise<boolean>;
  hasBudget?: (db: AppDatabase, intents: readonly NotificationIntent[], cost: Cost, now: string) => Promise<boolean>;
  onSendOutcome?: (observation: SendObservation) => void | Promise<void>;
  /** The Meta account billing time zone. Without it, delivered service messages stay unpriced. */
  whatsappAccountTimeZone?: string;
};

export type NotificationReservation = {
  deliveryId: string; attemptId: string; intents: readonly NotificationIntent[];
  category: "service" | "utility" | "marketing"; estimatedMinor: number | null; at: string;
  provider: string; routeId: string; routeBinding: string; environment: string;
};

export function notificationQueue(runtime: NotificationRuntime) {
  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: NOTIFICATION_DOMAIN, eventContractVersion: "neo-notifications-provider-events-v1",
    commandContractVersion: NOTIFICATION_COMMAND_VERSION, inbox: {},
    outbox: { [NEO_NOTIFICATION]: (db, command) => dispatchNotification(db, command, runtime) },
  });
}

/** Nothing has reached the provider yet, so a dropped or busy database is retried. */
function retryBeforeSend(error: unknown): never {
  if (isDroppedOrBusy(error)) {
    throw new TransientProviderError("Notification preparation requires a retry.");
  }
  throw error;
}

function isLostConnection(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^(?:08...|57P0[123]|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT)$/.test(code)
    || error instanceof Error && /connection terminated|not queryable|Postgres transaction is not active|connection is not active/i.test(error.message);
}

function isDroppedOrBusy(error: unknown) {
  return isRetryableDurablePreDispatchDatabaseError(error) || isLostConnection(error);
}

/** About 20 seconds of tries: an unsent notice is put back unless the database stays away for most of the lease. */
const PUT_BACK_TRIES = 20;

/** Runs a step that is safe to repeat before anything was sent, again while the connection is dropped or busy. */
async function rideOutDrops<T>(step: () => Promise<T>, most = 3): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await step();
    } catch (error) {
      if (tries === most || !isDroppedOrBusy(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, tries * 100));
    }
  }
}

/** Whether the send is still covered. "unread" means the database could not answer, which is not a refusal. */
async function stillCovered(read: () => Promise<boolean> | undefined) {
  return await rideOutDrops(async () => await read() === true).catch((error: unknown) =>
    isDroppedOrBusy(error) ? "unread" as const : false);
}

function canUseClaim(db: AppDatabase, command: OutboxCommand<unknown, string>, now: string) {
  return lockMessageClaim(db, command).then((expires) => Boolean(expires && expires > now));
}

type Attempt = {
  id: string; state: "started" | "unknown" | "accepted" | "delivered" | "read" | "failed" | "rejected";
  provider_reference: string | null;
};

/** True when something saved after the attempt was reserved means the send may no longer go as prepared. */
const STOPPED = `(EXISTS (SELECT 1 FROM neo_notification_ingress WHERE phone = $2 AND ($7 OR command IS NOT NULL))
  OR EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id = $1
    AND (opted_out OR paused_until > $3 OR $8 AND marketing_opted_out))
  OR NOT EXISTS (SELECT 1 FROM neo_notification_permissions
    WHERE participant_id = $1 AND scope = 'purpose' AND scope_key = $6 AND granted)
  OR EXISTS (SELECT 1 FROM neo_notification_permissions WHERE participant_id = $1 AND paused_until > $3
    AND (scope = 'purpose' AND scope_key = $6 OR scope = 'task' AND scope_key = $4))
  OR $4::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM neo_tasks WHERE id = $4 AND participant_id = $1
    AND state NOT IN ('cancelled', 'expired') AND ($9 OR state <> 'paused'))
  OR NOT EXISTS (SELECT 1 FROM neo_notification_intents WHERE delivery_id = $5 AND suppressed_reason IS NULL))`;

/** How long a notice waits after a send that could not be checked or was never handed over. */
const waitToRetry = (now: string) => new Date(Date.parse(now) + 30_000).toISOString();

async function loadDelivery(db: AppDatabase, commandId: string) {
  return await db.queryOne<NotificationDeliveryRow>(
    "SELECT id, participant_id, route_id, outbox_id, state, reason_code FROM neo_notification_deliveries WHERE outbox_id = $1",
    [commandId],
  );
}

export async function dispatchNotification(db: AppDatabase, command: OutboxCommand<unknown, string>, runtime: NotificationRuntime) {
  if (command.commandType !== NEO_NOTIFICATION || command.domain !== NOTIFICATION_DOMAIN
    || command.commandContractVersion !== NOTIFICATION_COMMAND_VERSION || !runtime.enabled) return;
  const delivery = await loadDelivery(db, command.id).catch(retryBeforeSend);
  if (!delivery) return;
  const clock = runtime.clock ?? (() => new Date().toISOString());
  const participant = await notificationParticipant(db, delivery.participant_id).catch(retryBeforeSend);
  if (!participant) {
    await db.transaction(async (tx) => {
      const now = clock();
      if (await canUseClaim(tx, command, now) && await loadDelivery(tx, command.id)) {
        if (await settlePrevious(tx, command, delivery.id, runtime, now) === "settled") return;
        await finishWithoutSend(tx, command, delivery.id, "suppressed", "destination_unavailable", now);
      }
    }).catch(retryBeforeSend);
    return;
  }

  const participantLock = `canonical-participant:${participant.phone}`;
  const prepared = await db.withAdvisoryLock(participantLock, () => db.transaction(async (tx) => {
    if (!await canUseClaim(tx, command, clock())) return;
    const current = await loadDelivery(tx, command.id);
    if (!current) return;
    const now = clock();
    const previous = await settlePrevious(tx, command, current.id, runtime, now);
    if (previous === "settled") return;
    // With tries left it is decided again from the start: STOP, consent, expiry, limits and budget. Otherwise it fails below.
    if (previous === "recovered" && command.attempts <= command.maxAttempts) {
      await updateDelivery(tx, current.id, "deferred", "check_unavailable", now, true);
      await deferOutboxCommand(tx, command as OutboxCommand, waitToRetry(now), now, { reasonCode: "check_unavailable" });
      return;
    }
    if (command.attempts > command.maxAttempts) {
      await failOutboxCommand(tx, command as OutboxCommand, new Error("Dispatch attempts exhausted."), now);
      await updateDelivery(tx, current.id, "failed", "dispatch_error", now, previous === "recovered");
      return;
    }
    const caughtUp = await syncNotificationInbox(tx, current.participant_id, participant.phone)
      .catch(() => { throw new TransientProviderError("Notification inbox processing requires a retry."); });
    if (!caughtUp) {
      const now = clock();
      await updateDelivery(tx, current.id, "deferred", "inbox_pending", now);
      await deferOutboxCommand(tx, command as OutboxCommand, new Date(Date.parse(now) + 1_000).toISOString(), now);
      return;
    }
    return await prepareAttempt(tx, command, current, participant.phone, runtime, clock);
  }, { requireTopLevel: true })).catch(async error => {
    if (!(error instanceof MatchBusy)) return retryBeforeSend(error);
    if (command.attempts < command.maxAttempts) throw new TransientProviderError("Matching records busy.");
    await db.withAdvisoryLock(participantLock, () => db.transaction(async tx => {
      const now = clock();
      if (!await canUseClaim(tx, command, now)) return;
      const current = await loadDelivery(tx, command.id);
      if (current?.id !== delivery.id || current.participant_id !== delivery.participant_id
        || !["queued", "deferred"].includes(current.state)) return;
      if (await tx.queryOne("SELECT 1 FROM neo_notification_attempts WHERE delivery_id=$1 AND state <> 'rejected'", [current.id])) return;
      await tx.execute(`UPDATE neo_notification_intents SET suppressed_reason='match_busy'
        WHERE delivery_id=$1 AND purpose='item_match_alerts' AND suppressed_reason IS NULL`, [current.id]);
      if (await tx.queryOne("SELECT 1 FROM neo_notification_intents WHERE delivery_id=$1 AND suppressed_reason IS NULL", [current.id])) {
        await deferOutboxCommand(tx, command as OutboxCommand, now, now);
      } else await finishWithoutSend(tx, command, current.id, "suppressed", "match_busy", now);
    }, { requireTopLevel: true }));
  });
  if (!prepared) return;
  // The send guard reads the database too, so it goes before the last check. Nothing has reached the provider yet: a
  // failure here is a send that did not happen, never an unknown one.
  const unready = await rideOutDrops(async () => { await prepared.ready?.(); })
    .then(() => undefined, (error: unknown) => ({ dropped: isDroppedOrBusy(error) }));
  // Read before the lease and time checks below, so a slow read cannot carry the send past them.
  // A dropped connection is retried here, on the same attempt and the same hold.
  const covered = !prepared.fenced || await stillCovered(() => runtime.sendStillFree?.(db, prepared.fenced!, clock(), prepared.reservation));
  // Those reads took time with no lock held. One last statement sees what arrived since the attempt was reserved: a
  // waiting stop, an applied one, a pause, a cancelled task, withdrawn consent, or a marketing opt out from the provider. A send in a
  // person's own words also waits for any message not yet read. It is then decided again. When the send may go, the same
  // statement records the handover, and only while this worker still holds the claim. Without that record nothing is sent.
  // No database read, network call or timer follows this statement before the provider call. What commits after it is too late.
  const late = [delivery.participant_id, participant.phone, clock(), prepared.taskId ?? null, delivery.id, prepared.purpose,
    prepared.fenced !== undefined, prepared.category === "marketing", prepared.aboutPause];
  const stopped = await (covered === true && !unready
    ? db.queryOne(
      `UPDATE neo_notification_attempts SET handoff = 'sending', updated_at = $3
       WHERE id = $10 AND state = 'started' AND handoff = 'pending' AND NOT ${STOPPED}
         AND EXISTS (SELECT 1 FROM outbox_commands WHERE id = $11 AND status = 'processing' AND lease_owner = $12
           AND lease_expires_at = $13 AND lease_expires_at > $14) RETURNING id`,
      [...late, prepared.attemptId, command.id, command.leaseOwner, command.leaseExpiresAt, clock()]).then((handed) => !handed)
    : db.queryOne(`SELECT 1 WHERE ${STOPPED}`, late).then(Boolean)).catch(() => "unread" as const);
  const dispatchAt = clock();
  const leaseExpired = dispatchAt >= (command.leaseExpiresAt ?? "");
  const changed = leaseExpired || stopped === true || !prepared.stillEligible(dispatchAt);
  const unread = covered === "unread" || stopped === "unread" || unready?.dropped;
  // This worker never invoked transport, so a matching fence may abandon its own unused marker. Two are not its to abandon: one
  // whose handover may have been saved without a reply, and one that an older worker marked unknown. Both stay unknown.
  const putBack = async (tx: AppDatabase) => {
    const taken = stopped === "unread" ? await takeBackUnsent(tx, delivery.id, prepared.attemptId, dispatchAt)
      : (await tx.execute("UPDATE neo_notification_attempts SET state = 'rejected', updated_at = $2 WHERE id = $1 AND state = 'started'",
        [prepared.attemptId, dispatchAt])).changes > 0;
    if (!taken) await settleUnknown(tx, command, delivery.id, { id: prepared.attemptId, provider_reference: null }, runtime, dispatchAt);
    else if (stopped !== "unread") await releaseUnsentCostReservation(tx, delivery.id, prepared.attemptId);
    return taken;
  };
  // An unused marker left behind by a dropped connection would read as an unknown send, so these writes are retried too.
  if (changed || unread) {
    await rideOutDrops(() => db.withAdvisoryLock(participantLock, () => db.transaction(async (tx) => {
      if (!await lockMessageClaim(tx, command) || !await putBack(tx)) return;
      const reason = leaseExpired ? "lease_expired_before_send" : changed ? "policy_changed" : "check_unavailable";
      // An unreadable check waits a little; a change is decided again at once.
      const until = changed ? dispatchAt : waitToRetry(dispatchAt);
      await updateDelivery(tx, delivery.id, "deferred", reason, dispatchAt, true);
      await deferOutboxCommand(tx, command as OutboxCommand, until, dispatchAt, { reasonCode: reason });
    })), PUT_BACK_TRIES).catch(retryBeforeSend);
    return;
  }
  if (!covered || unready) {
    await rideOutDrops(() => db.withAdvisoryLock(participantLock, () => db.transaction(async (tx) => {
      if (!await lockMessageClaim(tx, command) || !await putBack(tx)) return;
      // Held rather than retried: the next preparation may read the same stale publisher estimate.
      await finishWithoutSend(tx, command, delivery.id, "held", unready ? "send_refused" : "budget_unavailable", dispatchAt);
    })), PUT_BACK_TRIES).catch(retryBeforeSend);
    return;
  }
  // The durable reservation is the send boundary. The transport runs with no participant
  // lock or database transaction held, so new STOP messages and receipts can be accepted.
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

  const settle = () => db.withAdvisoryLock(participantLock, () => db.transaction(async (tx) => {
    const now = clock();
    if (!await canUseClaim(tx, command, now)) return false;
    const recorded = await tx.queryOne<Attempt>(
      "SELECT id, state, provider_reference FROM neo_notification_attempts WHERE id = $1 FOR UPDATE", [prepared.attemptId],
    );
    if (!recorded) return false;
    if (recorded.state === "accepted" || recorded.state === "delivered" || recorded.state === "read") {
      await completeOutboxCommand(tx, command.id, { providerReference: recorded.provider_reference ?? undefined, now });
      result = { outcome: "accepted", providerReference: recorded.provider_reference ?? undefined };
    } else if (recorded.state === "failed") {
      await failOutboxCommand(tx, command as OutboxCommand, new Error("provider_delivery_failed"), now);
      result = { outcome: "failed", reason: "provider_delivery_failed", providerReference: recorded.provider_reference ?? undefined };
    } else if (result.outcome === "accepted") {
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
      // A clear refusal settles an attempt that an older worker marked unknown meanwhile, but does not earn it another try.
      const error = result.retry && recorded.state === "started" ? new TransientProviderError(result.reason ?? "provider_rejected") : new Error(result.reason);
      const failed = await failOutboxCommand(tx, command as OutboxCommand, error, now);
      await updateDelivery(tx, delivery.id, failed.status === "retry" ? "deferred" : "failed", result.reason ?? null, now, true);
      // After this delivery is settled, so the opt-out suppresses only work still waiting.
      if (result.reason === "provider_opt_out" && prepared.category === "marketing") {
        await recordProviderMarketingOptOut(tx, delivery.participant_id);
      }
    }
    await recordNotificationCost(tx, prepared.attemptId, runtime.whatsappAccountTimeZone);
    return true;
  }));
  // The second try reads the attempt again, so a receipt that arrived in between still decides.
  const settled = await settle().catch(async () => {
    result = { outcome: "unknown" };
    await settle().catch(() => { throw new AmbiguousProviderError("Notification outcome requires a receipt."); });
    return true;
  });
  if (!settled) return;
  const observation = {
    notificationId: delivery.id, attemptId: prepared.attemptId, participantId: delivery.participant_id,
    taskId: prepared.taskId, category: prepared.category, windowOpen: prepared.windowOpen, outcome: result.outcome,
  };
  // The attempt is durable before this integration hook runs. Hook errors must never retry a send.
  await Promise.resolve().then(() => runtime.onSendOutcome?.(observation)).catch(() => undefined);
}

class MatchBusy extends Error {}

// Read without locking notification rows. A busy owner rolls back the whole preparation.
async function checkMatches(tx: AppDatabase, delivery: NotificationDeliveryRow, runtime: NotificationRuntime) {
  const links = new Map<string, string | null | undefined>();
  const matches = await tx.query<StoredNotificationIntent & { deduplication_key: string; supersede_key: string }>(
    `SELECT id, intent, deduplication_key, supersede_key FROM neo_notification_intents WHERE delivery_id=$1 AND participant_id=$2
      AND purpose='item_match_alerts' AND suppressed_reason IS NULL ORDER BY supersede_key, ordinal`,
    [delivery.id, delivery.participant_id]);
  for (const { id, intent, deduplication_key, supersede_key } of matches) {
    const version = itemMatchVersion(intent);
    if (!version || !runtime.stillRelevant || intent.eventType !== "item_match"
      || deduplication_key !== intent.deduplicationKey || supersede_key !== intent.supersedeKey
      || intent.participantId !== delivery.participant_id || intent.routeId !== delivery.route_id) continue;
    try {
      links.set(id, await runtime.stillRelevant(tx, delivery.participant_id, intent.data.reference, version));
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "55P03") throw new MatchBusy();
      throw error;
    }
  }
  return links;
}

async function prepareAttempt(
  tx: AppDatabase, command: OutboxCommand<unknown, string>, delivery: NotificationDeliveryRow, phone: string,
  runtime: NotificationRuntime, clock: () => string,
) {
  const route = runtime.routes.get(delivery.route_id);
  const adapter = runtime.adapters.get(delivery.route_id);
  const routeValid = Boolean(route?.enabled && route.channel === "whatsapp" && route.environment === runtime.environment);
  const identityValid = (await notificationParticipant(tx, delivery.participant_id))?.phone === phone;
  const links = await checkMatches(tx, delivery, runtime);
  const items = await tx.query<StoredNotificationIntent & { superseded: boolean }>(
    `SELECT item.id, item.intent, item.suppressed_reason, item.seen_at,
      EXISTS (SELECT 1 FROM neo_notification_intents newer
        WHERE newer.participant_id = item.participant_id AND newer.purpose = item.purpose AND newer.route_id = item.route_id
          AND newer.task_id IS NOT DISTINCT FROM item.task_id AND newer.workspace_id IS NOT DISTINCT FROM item.workspace_id
          AND newer.supersede_key = item.supersede_key AND newer.ordinal > item.ordinal) AS superseded
     FROM neo_notification_intents item WHERE item.delivery_id = $1 AND item.participant_id = $2 ORDER BY item.ordinal FOR UPDATE`,
    [delivery.id, delivery.participant_id],
  );
  const first = (items.find(item => !item.suppressed_reason && item.intent.eventType !== "item_match")
    ?? items.find(item => !item.suppressed_reason) ?? items[0])?.intent;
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
  const templates = route && !runtime.sessionOnly?.(first) ? await loadNotificationTemplates(tx, route, true) : [];
  const now = clock();
  const taskRelevant = !first.taskId || Boolean(task && !["cancelled", "expired"].includes(task.state)
    && (!task.deadline || task.deadline.getTime() > Date.parse(now))
    && (!route || task.originTenant === route.tenantId));
  const allowed: StoredNotificationIntent["intent"][] = [];
  let itemLink: string | undefined;
  let lastReason = "no_eligible_items";
  for (const item of items) {
    let reason = item.suppressed_reason ?? notificationSuppression({
      intent: item.intent, now, identityValid: identityValid && workspaceAllowed, optedOut: preferences.optedOut,
      marketingOptedOut: preferences.marketingOptedOut,
      consent: grant?.granted === true, taskRelevant, superseded: item.superseded,
      entitled: entitlement.get(item.id) === true,
    });
    if (!reason && item.seen_at) reason = "already_seen";
    if (!reason && !preferences.includeNoChange && item.intent.eventType === "task_progress"
      && item.intent.data.phase === "no_change") reason = "no_change";
    if (!reason && preferences.deliveryPreference === "action_required" && item.intent.priority !== "action_required"
      && item.intent.eventType !== "reminder") {
      // In a mixed digest keep the normal items in history without putting them in the send.
      reason = "delivery_preference";
    }
    if (!reason && runtime.stillCurrent && !await runtime.stillCurrent(tx, item.intent, now)) reason = "match_stale";
    if (!reason && item.intent.eventType === "item_match") {
      const link = links.get(item.id);
      if (!window || route?.domain !== "commerce" || first.eventType !== "item_match") reason = "destination_unavailable";
      else if (!link) reason = link === null ? "no_public_link" : "match_stale";
      else itemLink ??= link;
    }
    if (!reason) allowed.push(item.intent);
    else {
      lastReason = reason;
      await tx.execute("UPDATE neo_notification_intents SET suppressed_reason = $2 WHERE id = $1", [item.id, reason]);
    }
  }
  if (!allowed.length) return await finishWithoutSend(tx, command, delivery.id,
    lastReason === "delivery_preference" ? "held" : "suppressed", lastReason, now);
  // A job report is scheduled, so it is never part of a bundle.
  const report = allowed.length === 1 ? await loadJobReportCopy(tx, allowed[0]!, runtime.environment) : undefined;
  if (report === null) return await finishWithoutSend(tx, command, delivery.id, "held", "report_snapshot_missing", now);
  const cost: Cost = {
    estimatedMinor: allowed.some((intent) => intent.cost.estimatedMinor === null) ? null
      : Math.max(...allowed.map((intent) => intent.cost.estimatedMinor ?? 0)),
    currency: first.cost.currency,
  };
  const preferredZone = preferences.timezone ?? first.timezone;
  const sentToday = async (at: string) => {
    const day = notificationDay(at, preferredZone);
    return (await tx.queryOne<{ count: number }>(
      `SELECT count(*)::int AS count FROM neo_notification_attempts attempt
       JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
       WHERE delivery.participant_id = $1 AND attempt.started_at >= $2 AND attempt.started_at < $3 AND attempt.state <> 'rejected'`,
      [first.participantId, day.start, day.end],
    ))?.count ?? 0;
  };
  const decide = (at: string, count: number, budgetAvailable: boolean) => decideNotificationDelivery({
    intents: allowed, now: at, route, preferences, consent: grant?.granted === true,
    identityValid, taskRelevant: taskRelevant && (!task?.deadline || task.deadline.getTime() > Date.parse(at)),
    entitled: true, superseded: false, duplicate: false,
    purposePausedUntil: grant?.pausedUntil, purposeWeekendsOnly: grant?.weekendsOnly, taskPausedUntil: taskPause?.pausedUntil, taskPaused: task?.state === "paused",
    lastInboundAt: window?.last.toISOString(), sentToday: count, providerEligible: routeValid && Boolean(adapter),
    budgetAvailable, templates, report, sessionOnly: runtime.sessionOnly?.(first), maxTemplateAgeMs: runtime.maxTemplateAgeMs ?? NOTIFICATION_TEMPLATE_MAX_AGE_MS,
  });
  // Without a publisher estimate, price the message this send would be, and only from a rate record.
  let deferral: ReturnType<typeof decide> | undefined;
  if (cost.estimatedMinor === null && cost.currency === "NGN" && route) {
    const at = clock();
    const preview = decide(at, await sentToday(at), true);
    // A send that must wait anyway is deferred now; its price and budget are checked when it is due.
    if ("blocked" in preview && preview.blocked.disposition === "defer") deferral = preview;
    if (!("blocked" in preview)) cost.estimatedMinor = await estimateNotificationCost(tx, {
      provider: route.provider, phone, occurredAt: new Date(at),
      category: preview.eligibility.mode === "in_session" ? "service" : notificationCategory(first.purpose),
    });
  }
  const budgetAvailable = deferral ? true : runtime.hasBudget ? await runtime.hasBudget(tx, allowed, cost, clock()) : cost.estimatedMinor === 0;
  const decisionTime = clock();
  const count = await sentToday(decisionTime);
  const decideAt = (at: string) => decide(at, count, budgetAvailable);
  const decision = deferral ?? decideAt(decisionTime);
  if ("blocked" in decision) {
    const { blocked } = decision;
    if (blocked.disposition === "defer") {
      const lastExpiry = allowed.reduce((max, intent) => intent.expiresAt > max ? intent.expiresAt : max, "");
      if (blocked.until >= lastExpiry) {
        const keep = allowed.some((intent) => intent.priority === "action_required");
        return await finishWithoutSend(tx, command, delivery.id, keep ? "held" : "suppressed", "expires_before_eligible", decisionTime);
      }
      await updateDelivery(tx, delivery.id, "deferred", blocked.reasonCode, decisionTime);
      await deferOutboxCommand(tx, command as OutboxCommand, blocked.until, decisionTime, { reasonCode: blocked.reasonCode });
      return;
    }
    return await finishWithoutSend(tx, command, delivery.id, blocked.disposition === "suppress" ? "suppressed" : "held", blocked.reasonCode, decisionTime);
  }
  if (!route || !adapter || decisionTime >= (command.leaseExpiresAt ?? "")) return;
  const attemptId = randomUUID();
  const eligibility = decision.eligibility;
  const prepared = adapter.prepare({ attemptId, deliveryId: delivery.id, toPhoneNumber: phone, route, intents: allowed, eligibility, report, ...(itemLink && { itemLink }) });
  const disclosure = await guardNotificationContent(tx, {
    eventId: delivery.id, tenantId: route.tenantId, participantId: first.participantId, ...prepared.content,
    ...(first.eventType === "reminder" && allowed.length === 1 && { ownReminder: notificationBody(allowed) }),
  });
  if (!disclosure.allowed) return await finishWithoutSend(tx, command, delivery.id, "suppressed", "disclosure_blocked", decisionTime);
  const offer = prepared.offer === undefined ? null : JSON.stringify(prepared.offer);
  if (offer && Buffer.byteLength(offer) > 8192) throw new Error("Notification offer exceeds the storage limit.");
  // Verified receipts commit independently of the buyer lock. Fence the marker in the same statement.
  const marker = await tx.execute(
    `INSERT INTO neo_notification_attempts (id, delivery_id, claim, provider, account_id, address_id, environment,
       mode, state, handoff, estimated_minor, currency, started_at, updated_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, 'started', 'pending', $9, $10, $11, $11
     WHERE $12::text IS NULL OR NOT EXISTS (SELECT 1 FROM neo_notification_ingress WHERE phone=$12)`,
    [attemptId, delivery.id, command.leaseOwner, route.provider, route.accountId, route.addressId, route.environment,
      eligibility.mode, cost.estimatedMinor, cost.currency, decisionTime,
      itemLink || first.eventType === "reminder" || runtime.sessionOnly?.(first) ? phone : null],
  );
  if (!marker.changes) {
    await updateDelivery(tx, delivery.id, "deferred", "inbox_pending", decisionTime);
    await deferOutboxCommand(tx, command as OutboxCommand, new Date(Date.parse(decisionTime) + 1_000).toISOString(), decisionTime);
    return;
  }
  const reservation: NotificationReservation = {
    deliveryId: delivery.id, attemptId, intents: allowed, estimatedMinor: cost.estimatedMinor, at: decisionTime,
    provider: route.provider, routeId: route.routeId, routeBinding: notificationRouteBinding(route), environment: route.environment,
    category: eligibility.mode === "in_session" ? "service" : notificationCategory(first.purpose),
  };
  if (runtime.reserve && !await runtime.reserve(tx, reservation)) {
    await tx.execute("UPDATE neo_notification_attempts SET state = 'rejected', updated_at = $2 WHERE id = $1", [attemptId, decisionTime]);
    return await finishWithoutSend(tx, command, delivery.id, "held", "budget_unavailable", decisionTime);
  }
  await tx.execute("UPDATE neo_notification_deliveries SET offer = $2 WHERE id = $1", [delivery.id, offer]);
  return {
    ...prepared, reservation, attemptId, taskId: first.taskId, purpose: first.purpose,
    aboutPause: allowed.some((intent) => intent.aboutPause), category: notificationCategory(first.purpose), windowOpen: eligibility.mode === "in_session",
    // What may only go free, or in a person's own words, is checked once more after the attempt is reserved.
    fenced: first.eventType === "reminder" || runtime.sessionOnly?.(first) ? allowed : undefined,
    stillEligible(at: string) {
      if (runtime.stillAuthorised && !runtime.stillAuthorised(allowed, at, reservation)) return false;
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

/** Ends a command whose notice may have gone out. Its hold stays open until a receipt or an operator settles it. */
async function settleUnknown(tx: AppDatabase, command: OutboxCommand<unknown, string>, deliveryId: string,
  attempt: Pick<Attempt, "id" | "provider_reference">, runtime: NotificationRuntime, now: string) {
  await markAttemptUnknown(tx, deliveryId, attempt.id, attempt.provider_reference, now);
  await recordNotificationCost(tx, attempt.id, runtime.whatsappAccountTimeZone);
  await failOutboxCommand(tx, command as OutboxCommand,
    new AmbiguousProviderError("Notification outcome requires a receipt.", attempt.provider_reference ?? undefined), now);
}

/** Deals with the attempt an earlier worker left. "recovered" was never handed over; "settled" ends the command. */
async function settlePrevious(tx: AppDatabase, command: OutboxCommand<unknown, string>, deliveryId: string, runtime: NotificationRuntime, now: string) {
  const previous = await tx.queryOne<Attempt>(
    `SELECT id, state, provider_reference FROM neo_notification_attempts
     WHERE delivery_id = $1 AND state <> 'rejected' ORDER BY started_at DESC, id DESC LIMIT 1 FOR UPDATE`, [deliveryId],
  );
  if (!previous) return;
  if (await takeBackUnsent(tx, deliveryId, previous.id, now)) return "recovered";
  if (previous.state === "started" || previous.state === "unknown") {
    await settleUnknown(tx, command, deliveryId, previous, runtime, now);
  } else {
    await completeOutboxCommand(tx, command.id, { providerReference: previous.provider_reference ?? undefined, now });
    await recordNotificationCost(tx, previous.id, runtime.whatsappAccountTimeZone);
  }
  return "settled";
}

/** Ends a command that waits for its outcome, with what a signed receipt said about its attempt. */
export function resolveFromReceipt(tx: AppDatabase, command: OutboxCommand, outcome: "succeeded" | "failed", providerReference: string, now: string) {
  return resolveOutboxReconciliation(tx, command.id, {
    outcome, providerReference, evidence: { verified: true, contractVersion: command.commandContractVersion, providerReference },
    actor: { actorType: "system", actorId: "neo-notifications" }, note: "Verified WhatsApp notification receipt", now,
  });
}

/** Runs in the transaction that records the failed command, whose row stays locked, so no other worker can claim it in between. */
export async function recordNotificationQueueFailure(db: AppDatabase, command: OutboxCommand, now: string) {
  if (command.commandType !== NEO_NOTIFICATION) return;
  await db.transaction(async (tx) => {
    const current = await getOutboxCommand(tx, command.id);
    if (current.status !== "retry" && current.status !== "dead_letter" && current.status !== "reconciling") return;
    // A receipt does not wait for the command. This lock waits for one that is being saved and then reads what it said.
    const attempt = await tx.queryOne<Attempt>(
      `SELECT id, state, provider_reference FROM neo_notification_attempts
       WHERE delivery_id = (SELECT id FROM neo_notification_deliveries WHERE outbox_id = $1) AND state <> 'rejected'
       ORDER BY started_at DESC, id DESC LIMIT 1 FOR UPDATE`, [command.id],
    );
    const delivery = await loadDelivery(tx, command.id);
    if (!delivery) return;
    const again = current.status === "retry";
    const waitForOutcome = () => tx.execute(
      `UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', lease_owner = NULL,
         lease_expires_at = NULL, error_type = 'AmbiguousProviderError', error_message = 'Notification outcome requires a receipt.'
       WHERE id = $1 AND status IN ('retry', 'dead_letter', 'reconciling')`, [command.id]);
    if (attempt && current.status !== "reconciling" && await takeBackUnsent(tx, delivery.id, attempt.id, now)) {
      await updateDelivery(tx, delivery.id, again ? "deferred" : "failed", again ? "check_unavailable" : "dispatch_error", now, true);
      if (again) await tx.execute("UPDATE outbox_commands SET next_attempt_at = GREATEST(next_attempt_at, $2) WHERE id = $1 AND status = 'retry'",
        [command.id, waitToRetry(now)]);
    } else if (attempt?.state === "started" || attempt?.state === "unknown") {
      // A local error after committing the marker is ambiguous regardless of queue retry classification.
      await markAttemptUnknown(tx, delivery.id, attempt.id, attempt.provider_reference, now);
      await recordNotificationCost(tx, attempt.id);
      await waitForOutcome();
    } else if (attempt?.provider_reference) {
      await waitForOutcome();
      await resolveFromReceipt(tx, current, attempt.state === "failed" ? "failed" : "succeeded", attempt.provider_reference, now);
    } else if (delivery.state === "queued" || delivery.state === "deferred") {
      await updateDelivery(tx, delivery.id, again ? "deferred" : "failed", "dispatch_error", now);
    }
  });
}

/** Deliveries whose outcome is unknown and still wait for a receipt or an operator. */
export function listUnknownNotifications(db: AppDatabase, limit = 100) {
  return db.query<{ deliveryId: string; outboxId: string; updatedAt: Date; providerReference: string | null }>(
    `SELECT delivery.id AS "deliveryId", delivery.outbox_id AS "outboxId", delivery.updated_at AS "updatedAt",
       attempt.provider_reference AS "providerReference"
     FROM neo_notification_deliveries delivery
     JOIN outbox_commands command ON command.id = delivery.outbox_id AND command.status = 'reconciling'
     JOIN neo_notification_attempts attempt ON attempt.delivery_id = delivery.id AND attempt.state = 'unknown'
     WHERE delivery.state = 'unknown' ORDER BY delivery.updated_at, delivery.id LIMIT $1`, [limit],
  );
}

/** Operations can close an unresolved attempt while preserving late signed delivery evidence. Nothing is resent. */
export async function closeUnknownNotification(
  db: AppDatabase, deliveryId: string, actor: AuditActor, note: string, now = new Date().toISOString(), revision?: string,
): Promise<boolean> {
  const reason = note.trim();
  if (!reason || reason.length > 1000) throw new Error("Operator note must be 1 to 1000 characters.");
  return await db.transaction(async (tx) => {
    await requireOperationsAdmin(tx, actor);
    const row = await tx.queryOne<{ outbox_id: string }>(
      `SELECT delivery.outbox_id FROM neo_notification_deliveries delivery
       JOIN outbox_commands command ON command.id = delivery.outbox_id
       WHERE delivery.id = $1 AND delivery.state = 'unknown' AND command.status = 'reconciling'
       FOR UPDATE OF command, delivery`, [deliveryId],
    );
    if (!row) return false;
    if (revision && (await previewDurableOutboxClose(tx, row.outbox_id, false)).revision !== revision) {
      throw new Error("The command changed. Preview it again.");
    }
    await tx.execute(
      `UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'failed',
         error_type = 'NotificationOutcomeClosedUnknown', updated_at = $2 WHERE id = $1`, [row.outbox_id, now],
    );
    await updateDelivery(tx, deliveryId, "failed", "provider_outcome_unresolved", now);
    // An older worker can have marked a send unknown that was never handed over. Only that one gives its hold back here.
    const unsent = await tx.queryOne<{ id: string }>(
      "SELECT id FROM neo_notification_attempts WHERE delivery_id = $1 AND state = 'unknown' AND handoff = 'pending'", [deliveryId]);
    if (unsent) await takeBackUnsent(tx, deliveryId, unsent.id, now, true);
    await insertAuditLogAsync(tx, { actor, action: "notification.closed_unknown", entityType: "outbox_command",
      entityId: row.outbox_id, before: { state: "unknown" },
      after: { state: "failed", reasonCode: "provider_outcome_unresolved", note: reason } });
    return true;
  });
}
