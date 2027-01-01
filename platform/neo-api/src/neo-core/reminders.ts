/**
 * Customer reminders. Each one is an owner-bound task (#496) with a wake rule (#497): there is no second scheduler.
 * A due wake publishes one notification in the same transaction, so a restart or a second worker cannot send twice.
 */
import type { AppDatabase } from "../shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock, type CanonicalParticipantContext } from "../shared/identity";
import { REMINDER_TEST } from "../shared/notifications/owner-test";
import { publishNotificationIntent } from "../shared/notifications/store";
import {
  createNeoTask, NeoTaskError, settleNeoTask, transitionNeoTask, type NeoTaskActor,
} from "./tasks";
import { DEFAULT_NEO_TASK_ZONE, resolveNeoTaskWallTime, type NeoTaskWakeRule } from "./task-wake-rules";
import { saveNeoTaskWake } from "./task-wakes";
import { cancelReminderNotifications } from "../shared/notifications/reminders";

export type ReminderActor = { context: CanonicalParticipantContext; routeId: string; now: string };
export type ReminderWhen =
  | { kind: "once"; at: string }
  | { kind: "daily" | "weekly" | "monthly"; local: string };
export type ReminderState =
  "scheduled" | "paused" | "sending" | "unconfirmed" | "sent" | "delivered" | "missed" | "unable" | "done" | "cancelled";
export type Reminder = {
  id: string; text: string; version: number; repeat: "once" | "daily" | "weekly" | "monthly"; zone: string;
  /** A repeating reminder's saved calendar: the local wall time its rhythm starts from. */
  anchorLocal?: string; nextDueAt?: string; state: ReminderState; reason?: string;
  /** How the latest due reminder went. A repeating reminder stays `scheduled` and reports it here. */
  lastSend?: "sending" | "unconfirmed" | "sent" | "delivered" | "unable";
};

const DAY = 86_400_000;
/** A reminder found due later than this is reported missed instead of being sent. */
export const REMINDER_LATE_LIMIT_MS = DAY;
const MAX_OPEN = 50;
const TERMINAL = "('completed', 'cancelled', 'expired', 'failed', 'compensated')";

const actorOf = (actor: ReminderActor): NeoTaskActor => ({ kind: "participant", context: actor.context });
const invalid = (message: string) => new NeoTaskError("invalid", message);

/** One transaction under the owner's lock, so a task, its wake rule and its reminder row change together. */
function asOwner<T>(db: AppDatabase, actor: ReminderActor, action: (tx: AppDatabase, me: Me) => Promise<T>) {
  if (actor.routeId !== actor.context.routeId) return Promise.reject(new NeoTaskError("forbidden", "Task access denied."));
  return withCanonicalParticipantLock(db, actor.context.phoneNumber, async (tx) => {
    const participant = await resolveCanonicalParticipant(tx, actor.context);
    if (!participant) throw new NeoTaskError("forbidden", "Task access denied.");
    // A reminder is seen and changed only from the route and tenant it was saved on.
    return action(tx, { id: participant.userId, scope: [participant.userId, actor.routeId, actor.context.tenantId] });
  });
}

function wakeRule(when: ReminderWhen, zone: string, now: number): NeoTaskWakeRule {
  if (when.kind === "once") {
    const at = Date.parse(when.at);
    if (!(at > now - 60_000)) throw invalid("Choose a time that has not passed.");
    return { kind: "one_off", at: when.at, zone };
  }
  const days = { daily: 1, weekly: 7, monthly: 31 }[when.kind];
  // ponytail: 366 sends is the wake rule's limit (a year of daily reminders); renew here if that is ever too short.
  const occurrences = when.kind === "monthly" ? 120 : 366;
  const start = Math.max(Date.parse(resolveNeoTaskWallTime(when.local, zone)), now);
  return { kind: when.kind, local: when.local, zone, maxOccurrences: occurrences,
    endsAt: new Date(start + days * (occurrences + 1) * DAY).toISOString(), missed: "coalesce" };
}

type Row = {
  id: string; text: string; task_state: string; state_version: number; done_at: Date | null;
  request: { when: ReminderWhen; zone: string }; revision: number | null; rounds: number; rule_status: string | null; next_due_at: Date | null;
  queued: boolean; send_state: string | null; send_reason: string | null; suppressed: string | null;
};

const SELECT = `SELECT t.id, t.purpose AS text, t.state AS task_state, t.state_version, r.done_at, r.request,
    w.revision, (SELECT count(*)::int FROM neo_task_wake_occurrences o WHERE o.rule_id = w.id) AS rounds,
    w.status AS rule_status, w.next_due_at,
    EXISTS (SELECT 1 FROM neo_task_wake_occurrences o WHERE o.rule_id = w.id AND o.status = 'queued') AS queued,
    send.state AS send_state, send.reason_code AS send_reason, send.suppressed_reason AS suppressed
  FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id
  LEFT JOIN neo_task_wake_rules w ON w.task_id = t.id
  LEFT JOIN LATERAL (SELECT d.state, d.reason_code, i.suppressed_reason FROM neo_notification_intents i
    LEFT JOIN neo_notification_deliveries d ON d.id = i.delivery_id
    WHERE i.participant_id = r.participant_id AND i.task_id = t.id AND i.suppressed_reason IS DISTINCT FROM 'superseded'
    ORDER BY i.created_at DESC, i.id DESC LIMIT 1) send ON TRUE
  WHERE r.participant_id = $1 AND r.route_id = $2 AND t.origin_tenant_id = $3`;

/** A notice carries one line of text, so line breaks and control characters become spaces. */
const oneLine = (text: string) => String(text).replace(/[\s\p{Cc}\p{Cs}]+/gu, " ").trim();

function lastSend(row: Row): Reminder["lastSend"] {
  if (row.suppressed) return "unable";
  switch (row.send_state) {
    case null: return;
    case "queued": case "deferred": return "sending";
    // The provider may or may not have taken it, so neither success nor a retry is claimed.
    case "unknown": return "unconfirmed";
    case "accepted": return "sent";
    case "delivered": case "read": return "delivered";
    default: return "unable";
  }
}

function reminder(row: Row): Reminder {
  const { when, zone } = row.request;
  const sent = lastSend(row);
  const nextDueAt = row.rule_status === "active" && row.next_due_at ? row.next_due_at.toISOString() : undefined;
  const state: ReminderState = row.done_at ? "done"
    : row.task_state === "cancelled" ? "cancelled"
      : row.task_state === "paused" ? "paused"
        : row.rule_status === "failed" || row.task_state === "failed" ? "unable"
          : nextDueAt ? "scheduled"
            : row.queued ? "sending" : sent ?? "missed";
  const reason = row.suppressed ?? row.send_reason;
  return { id: row.id, text: row.text, version: row.state_version + (row.revision ?? 0) + row.rounds, repeat: when.kind, zone, state,
    ...(when.kind !== "once" ? { anchorLocal: when.local } : {}),
    ...(state !== "cancelled" && state !== "done" && nextDueAt && state !== "paused" ? { nextDueAt } : {}),
    ...(sent ? { lastSend: sent } : {}), ...(reason && (sent === "unable" || sent === "sending" || sent === "unconfirmed") ? { reason } : {}) };
}

type Me = { id: string; scope: string[] };

async function read(tx: AppDatabase, me: Me, id: string): Promise<Row> {
  const row = await tx.queryOne<Row>(`${SELECT} AND t.id = $4`, [...me.scope, id]);
  if (!row) throw new NeoTaskError("not_found", "Reminder not found.");
  return row;
}

/** Recheck a delayed menu against the same task and wake versions used when a person replies. */
export async function reminderTargetsCurrent(db: AppDatabase, owner: { userId: string; routeId: string; tenantId: string },
  targets: Target[]): Promise<boolean> {
  if (!targets.length) return true;
  const rows = await db.query<Row>(`${SELECT} AND t.id = ANY($4::text[])`,
    [owner.userId, owner.routeId, owner.tenantId, targets.map(t => t.reminderId)]);
  return targets.every(t => rows.some(row => row.id === t.reminderId && reminder(row).version === t.expectedVersion));
}

type NewReminder = { requestId: string; text: string; when: ReminderWhen; zone?: string };

export function createReminder(db: AppDatabase, actor: ReminderActor, input: NewReminder): Promise<Reminder> {
  return save(db, actor, input);
}

/** `parent` is set only for a snoozed copy, from a row already read as this owner's. */
function save(db: AppDatabase, actor: ReminderActor, input: NewReminder,
  parent?: { id: string; version: number }): Promise<Reminder> {
  const zone = input.zone ?? DEFAULT_NEO_TASK_ZONE;
  const request = JSON.stringify({ when: input.when, zone });
  return asOwner(db, actor, async (tx, me) => {
    const task = await createNeoTask(tx, actorOf(actor), {
      requestId: `reminder:${input.requestId}`, purpose: oneLine(input.text),
      definition: { version: 1, completion: { kind: "verified_fact" } },
    }, actor.now);
    const prior = await tx.queryOne<{ same: boolean }>(
      "SELECT request = $2::jsonb AS same FROM neo_reminders WHERE task_id = $1", [task.id, request]);
    if (prior) {
      if (!prior.same) throw new NeoTaskError("conflict", "That reminder was already saved with another time.");
      return reminder(await read(tx, me, task.id));
    }
    const open = await tx.queryOne<{ count: number }>(
      `SELECT count(*)::int AS count FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id
       LEFT JOIN neo_task_wake_rules w ON w.task_id = t.id
       WHERE r.participant_id = $1 AND t.state NOT IN ${TERMINAL} AND w.status IS DISTINCT FROM 'exhausted'`, [me.id]);
    if (open!.count >= MAX_OPEN) throw invalid("You have too many open reminders. Cancel one first.");
    const rule = wakeRule(input.when, zone, Date.parse(actor.now));
    const running = await settleNeoTask(tx, {
      taskId: task.id, requestId: `reminder-start:${task.id}`, expectedVersion: task.version,
      expectedAncestorEpochs: [], action: { operation: "start" },
    }, actor.now);
    await saveNeoTaskWake(tx, actorOf(actor),
      { taskId: task.id, expectedTaskVersion: running.version, expectedRevision: 0, rule }, actor.now);
    await tx.execute(
      `INSERT INTO neo_reminders (task_id, participant_id, route_id, request, snoozed_from, snoozed_version, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
      [task.id, me.id, actor.routeId, request, parent?.id ?? null, parent?.version ?? null, actor.now]);
    return reminder(await read(tx, me, task.id));
  });
}

type Target = { reminderId: string; expectedVersion: number };
const current = async (tx: AppDatabase, me: Me, target: Target) => {
  const row = await read(tx, me, target.reminderId);
  if (reminder(row).version !== target.expectedVersion) throw new NeoTaskError("stale", "That reminder has changed.");
  return row;
};
const ended = (row: Row) => row.task_state === "cancelled" || row.done_at !== null;

export function rescheduleReminder(db: AppDatabase, actor: ReminderActor, input: Target & { when: ReminderWhen }): Promise<Reminder> {
  return asOwner(db, actor, async (tx, me) => {
    const row = await current(tx, me, input);
    if (ended(row)) throw new NeoTaskError("conflict", "That reminder has stopped.");
    await cancelReminderNotifications(tx, me.id, row.id);
    const zone = row.request.zone;
    await saveNeoTaskWake(tx, actorOf(actor), {
      taskId: row.id, expectedTaskVersion: row.state_version, expectedRevision: row.revision!,
      rule: wakeRule(input.when, zone, Date.parse(actor.now)),
    }, actor.now);
    await tx.execute("UPDATE neo_reminders SET request = $2::jsonb WHERE task_id = $1",
      [row.id, JSON.stringify({ when: input.when, zone })]);
    return reminder(await read(tx, me, row.id));
  });
}

async function transition(tx: AppDatabase, actor: ReminderActor, row: Row, requestId: string, operation: "pause" | "resume" | "cancel") {
  await transitionNeoTask(tx, actorOf(actor), {
    taskId: row.id, requestId: `reminder-${operation}:${requestId}`, expectedVersion: row.state_version,
    action: { operation },
  }, actor.now);
}

async function stopCopies(tx: AppDatabase, actor: ReminderActor, me: Me, parentId: string, requestId: string) {
  const copies = await tx.query<{ id: string }>(
    `SELECT r.task_id AS id FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id
     WHERE r.participant_id = $1 AND r.snoozed_from = $2 AND t.state NOT IN ${TERMINAL}`, [me.id, parentId]);
  for (const copy of copies) await stop(tx, actor, me, await read(tx, me, copy.id), `${requestId}:${copy.id}`);
}

/** Ends a reminder and any snoozed copy of it. */
async function stop(tx: AppDatabase, actor: ReminderActor, me: Me, row: Row, requestId: string) {
  await stopCopies(tx, actor, me, row.id, requestId);
  await cancelReminderNotifications(tx, me.id, row.id);
  if (row.task_state !== "cancelled") await transition(tx, actor, row, requestId, "cancel");
}

type Action = Target & { requestId: string };

/** Repeating a button press finds the work already done and changes nothing. */
export function cancelReminder(db: AppDatabase, actor: ReminderActor, input: Action): Promise<Reminder> {
  return asOwner(db, actor, async (tx, me) => {
    if (!ended(await read(tx, me, input.reminderId))) {
      await stop(tx, actor, me, await current(tx, me, input), input.requestId);
    }
    return reminder(await read(tx, me, input.reminderId));
  });
}

/** Cancels a reminder that nothing will send any more, whatever its version, for the person whose message it is. */
export async function cancelUnsentReminder(db: AppDatabase, id: string, requestId: string, now: string): Promise<void> {
  const saved = await db.queryOne<{ phone: string; routeId: string; tenantId: string }>(
    `SELECT u.phone_number AS phone, r.route_id AS "routeId", t.origin_tenant_id AS "tenantId"
     FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id JOIN users u ON u.id = r.participant_id WHERE r.task_id = $1`, [id]);
  const context = saved && canonicalEntryFromVerifiedRoute({ ...saved, domain: "commerce" }, saved.phone);
  if (!context) return;
  const actor = { context, routeId: saved.routeId, now };
  await asOwner(db, actor, async (tx, me) => {
    const row = await read(tx, me, id);
    if (!ended(row)) await stop(tx, actor, me, row, requestId);
  });
}

/** Done ends a one-time reminder. For a repeating one it only clears this round: the next still comes. */
export function completeReminder(db: AppDatabase, actor: ReminderActor, input: Action): Promise<Reminder> {
  return asOwner(db, actor, async (tx, me) => {
    const seen = await read(tx, me, input.reminderId);
    if (ended(seen)) return reminder(seen);
    const row = await current(tx, me, input);
    if (row.request.when.kind === "once") {
      await stop(tx, actor, me, row, input.requestId);
      await tx.execute("UPDATE neo_reminders SET done_at = $2 WHERE task_id = $1", [row.id, actor.now]);
    } else {
      await stopCopies(tx, actor, me, row.id, input.requestId);
      await cancelReminderNotifications(tx, me.id, row.id);
    }
    return reminder(await read(tx, me, row.id));
  });
}

export function pauseReminder(db: AppDatabase, actor: ReminderActor, input: Action): Promise<Reminder> {
  return asOwner(db, actor, async (tx, me) => {
    const seen = await read(tx, me, input.reminderId);
    if (seen.task_state === "paused") return reminder(seen);
    const row = await current(tx, me, input);
    await stopCopies(tx, actor, me, row.id, input.requestId);
    await cancelReminderNotifications(tx, me.id, row.id);
    await transition(tx, actor, row, input.requestId, "pause");
    return reminder(await read(tx, me, row.id));
  });
}

export function resumeReminder(db: AppDatabase, actor: ReminderActor, input: Action): Promise<Reminder> {
  return asOwner(db, actor, async (tx, me) => {
    const seen = await read(tx, me, input.reminderId);
    if (seen.task_state === "running") return reminder(seen);
    await transition(tx, actor, await current(tx, me, input), input.requestId, "resume");
    return reminder(await read(tx, me, input.reminderId));
  });
}

/**
 * A one-time reminder moves. A repeating one keeps its rhythm and gets a one-time copy.
 * The same press replays to the same result.
 */
export function snoozeReminder(db: AppDatabase, actor: ReminderActor, input: Action & { minutes: number }): Promise<Reminder> {
  if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 7 * 24 * 60) throw invalid("Choose a shorter snooze.");
  const when = { kind: "once" as const, at: new Date(Date.parse(actor.now) + input.minutes * 60_000).toISOString() };
  return asOwner(db, actor, async (tx, me) => {
    const seen = await read(tx, me, input.reminderId);
    if (ended(seen)) throw new NeoTaskError("conflict", "That reminder has stopped.");
    if (seen.task_state === "paused") throw new NeoTaskError("conflict", "Resume this reminder before snoozing it.");
    if (seen.request.when.kind === "once") {
      return rescheduleReminder(tx, actor, { reminderId: seen.id, expectedVersion: input.expectedVersion, when });
    }
    const row = await current(tx, me, input);
    await cancelReminderNotifications(tx, me.id, row.id);
    // One copy per round, even after it has fired. A copy from an earlier round gives way to this one.
    const copy = await tx.queryOne<{ id: string }>(
      "SELECT task_id AS id FROM neo_reminders WHERE participant_id = $1 AND snoozed_from = $2 AND snoozed_version = $3",
      [me.id, row.id, input.expectedVersion]);
    if (copy) return reminder(await read(tx, me, copy.id));
    await stopCopies(tx, actor, me, row.id, input.requestId);
    return save(tx, actor, { requestId: `snooze:${input.requestId}`, text: row.text, when, zone: row.request.zone },
      { id: row.id, version: input.expectedVersion });
  });
}

/** Open reminders first, then those that ran or stopped in the last day. */
export function listReminders(db: AppDatabase, actor: ReminderActor): Promise<Reminder[]> {
  return asOwner(db, actor, async (tx, me) => (await tx.query<Row>(
    `${SELECT} AND (t.state NOT IN ${TERMINAL} AND (w.status = 'active' OR t.state = 'paused')
       OR t.changed_at > $4::timestamptz - interval '1 day' OR r.created_at > $4::timestamptz - interval '1 day'
       OR EXISTS (SELECT 1 FROM neo_notification_intents i WHERE i.task_id = t.id AND i.created_at > $4::timestamptz - interval '1 day'))
       -- The staging reminder test ends with its reminder, sent or cancelled (notifications/owner-test.ts).
       AND NOT EXISTS (SELECT 1 FROM neo_task_events e JOIN audit_logs l ON l.entity_type = '${REMINDER_TEST}'
           AND (l.entity_id = substr(e.event_key, 18) OR t.state = 'cancelled' AND l.after_snapshot::jsonb ->> 'question' = substr(e.event_key, 18))
         WHERE e.task_id = t.id AND e.operation = 'create')
     ORDER BY w.next_due_at NULLS LAST, r.created_at DESC LIMIT 100`, [...me.scope, actor.now])).map(reminder));
}

/** Called by the wake worker, inside its transaction, when a wake is ready to run. */
export async function publishDueReminder(tx: AppDatabase, wake: { id: string; taskId: string; dueAt: Date }, now: string) {
  const row = await tx.queryOne<{ participant_id: string; route_id: string; text: string; version: number; zone: string;
    next_due_at: Date | null }>(
    `SELECT r.participant_id, r.route_id, t.purpose AS text, t.state_version + w.revision
       + (SELECT count(*)::int FROM neo_task_wake_occurrences o WHERE o.rule_id = w.id) AS version,
       r.request->>'zone' AS zone, w.next_due_at
     FROM neo_reminders r JOIN neo_tasks t ON t.id = r.task_id JOIN neo_task_wake_rules w ON w.task_id = t.id
     WHERE r.task_id = $1`, [wake.taskId]);
  const limit = wake.dueAt.getTime() + REMINDER_LATE_LIMIT_MS;
  if (!row || limit <= Date.parse(now)) return;
  const next = row.next_due_at?.getTime() ?? limit;
  await publishNotificationIntent(tx, {
    version: 1, eventType: "reminder", data: { text: oneLine(row.text), version: row.version }, participantId: row.participant_id, taskId: wake.taskId,
    routeId: row.route_id, purpose: "task_updates", priority: "action_required", delivery: { mode: "immediate" },
    timezone: row.zone, deduplicationKey: `reminder:${wake.id}`, supersedeKey: `reminder:${wake.taskId}`,
    expiresAt: new Date(Math.min(limit, next > Date.parse(now) ? next : limit)).toISOString(),
    sensitivity: "private", language: "en", cost: { estimatedMinor: null, currency: "NGN" }, correlationId: wake.id,
  }, now);
}
