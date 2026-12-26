import { homesStaffOwnsConversation } from "../../homes/homes-renter-journey";
import { getNeoTask, getNeoTaskHistory, NeoTaskError, transitionNeoTask, type NeoTaskActor } from "../../neo-core/tasks";
import type { AppDatabase } from "../db";
import { canonicalEntryFromVerifiedRoute } from "../identity";
import type { ChannelRoute } from "../platform/channel-routing";
import type { WhatsAppInboundWebhookEvent } from "../whatsapp-contracts";
import type { NotificationPurpose } from "./contract";
import { applyNotificationCommand, notificationCommandReply, notificationParticipant, verifiedNotificationIngress } from "./preferences";

/** Template quick-reply payloads built by the WhatsApp adapter: "neo-notification:<attemptId>:<index>". */
const TAP_PAYLOAD = /^neo-notification:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9])$/;

/** Only these choice keys may unpause a task. "review" and "provide_input" lead to the app. */
const RESUME_KEYS: ReadonlySet<string> = new Set(["resume", "continue"]);
const OPEN_KEYS: ReadonlySet<string> = new Set(["review", "provide_input"]);

const RECOVERY = {
  unmatched: "We couldn't match that button to an update sent to you. Open Neo to see your tasks.",
  superseded: "There's a newer update for this task, so that button no longer applies. Open Neo to see it.",
  expired: "That update has expired. Open Neo to see where things stand.",
  completed: "That task has already finished, so there's nothing to resume.",
  cancelled: "That task was cancelled, so there's nothing to resume.",
  changed: "That task has changed since this message was sent. Open Neo to see where it stands.",
  open_app: "Open Neo to see this update. Nothing has been approved or changed.",
} as const;

export type NotificationTapRecovery = keyof typeof RECOVERY;
export type NotificationTapResolution = { reply: string } & (
  | { status: "resumed" | "opened"; taskId: string }
  | { status: "handled" | "stopped" }
  | { status: "recovered"; reason: NotificationTapRecovery }
);

export type NotificationTap = {
  participantId: string;
  purpose: NotificationPurpose;
  choiceKey: string;
  /** The exact wire payload. */
  payload: string;
};

/**
 * Plug-in point for a reply specific to one notification kind, keyed by purpose. It runs only for a
 * verified, unexpired, unsuperseded tap. Return undefined to keep the default task behaviour.
 * After PR #832 merges, attach the job report reply with:
 *
 *   notificationTapHandlers.job_updates = async (db, tap) => {
 *     const found = await findJobReportForChoice(db, tap.participantId, tap.payload);
 *     return found ? jobReportText(found.report) : undefined;
 *   };
 */
export type NotificationTapHandler = (db: AppDatabase, tap: NotificationTap) => Promise<string | undefined>;
export const notificationTapHandlers: Partial<Record<NotificationPurpose, NotificationTapHandler>> = {};

export function isNotificationTap(event: Pick<WhatsAppInboundWebhookEvent, "messageType" | "body">) {
  return event.messageType === "interactive" && TAP_PAYLOAD.test(event.body ?? "");
}

function recover(reason: NotificationTapRecovery): NotificationTapResolution {
  return { status: "recovered", reason, reply: RECOVERY[reason] };
}

function choiceKeyAt(offer: unknown, index: number): string | undefined {
  const choices = (offer as { choices?: Array<{ index?: unknown; choiceKey?: unknown }> } | null)?.choices;
  const key = Array.isArray(choices) ? choices.find((choice) => choice.index === index)?.choiceKey : undefined;
  return typeof key === "string" ? key : undefined;
}

/** Staff hold the whole conversation: a claimed Homes support request, or a Commerce conversation-wide case. */
export async function isStaffOwnedConversation(
  db: AppDatabase, input: { domain: "commerce" | "homes"; tenantId: string; conversationKey: string; phone: string },
) {
  if (input.domain === "commerce") {
    return Boolean(await db.queryOne(
      `SELECT support.id FROM support_cases support JOIN chat_sessions session ON session.id = support.chat_session_id
       WHERE session.conversation_identity = $1 AND support.status IN ('open', 'assigned') AND support.automation_scope = 'conversation'`,
      [`whatsapp:${input.conversationKey}`],
    ));
  }
  const renter = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [input.tenantId, input.phone],
  );
  return Boolean(renter) && await homesStaffOwnsConversation(db, { tenantId: input.tenantId, participantId: renter!.id });
}

/**
 * Resolves a tap on a notification quick reply. Returns undefined when the message is not one.
 * Writes are limited to resuming a paused task and honouring a "stop" button; every recovery
 * reply writes nothing. A tap is never approval of a consequential action. With stopOnly, only an
 * opt-out is acted on, for conversations where automation may not otherwise act or answer.
 */
export async function resolveNotificationTap(
  db: AppDatabase,
  route: ChannelRoute,
  event: WhatsAppInboundWebhookEvent,
  now: string,
  { stopOnly = false } = {},
): Promise<NotificationTapResolution | undefined> {
  if (!isNotificationTap(event)) return;
  const payload = event.body!;
  const [, attemptId, index] = TAP_PAYLOAD.exec(payload)!;
  // A button worded as a stop command was already applied when the message was received.
  const command = verifiedNotificationIngress(route, event)?.command;
  if (command) return { status: "stopped", reply: notificationCommandReply(command) };

  // A rejected attempt never reached the recipient. An unknown one may have, and the tap shows it did.
  const delivery = await db.queryOne<{ id: string; participantId: string; offer: unknown; sentAt: Date }>(
    `SELECT delivery.id, delivery.participant_id AS "participantId", delivery.offer, attempt.started_at AS "sentAt"
     FROM neo_notification_attempts attempt
     JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
     WHERE attempt.id = $1 AND delivery.route_id = $2 AND attempt.provider = $3 AND attempt.account_id = $4
       AND attempt.address_id = $5 AND attempt.environment = $6 AND attempt.state <> 'rejected'`,
    [attemptId, route.routeId, route.provider, route.accountId, route.addressId, route.environment],
  );
  // Another participant's payload reads exactly like a forged one.
  if (!delivery || (await notificationParticipant(db, delivery.participantId))?.phone !== event.fromPhoneNumber) {
    return recover("unmatched");
  }
  const choiceKey = choiceKeyAt(delivery.offer, Number(index));
  if (!choiceKey) return recover("unmatched");
  // Opting out stays valid however old the message is.
  if (choiceKey === "stop") {
    return { status: "stopped", reply: await applyNotificationCommand(db, delivery.participantId, { kind: "stop_all" }, now) };
  }

  if (stopOnly) return;

  const intents = await db.query<{
    taskId: string | null; purpose: NotificationPurpose; expiresAt: Date; aboutPause: boolean | null; superseded: boolean; publishedAt: Date;
  }>(
    `SELECT item.task_id AS "taskId", item.purpose, item.expires_at AS "expiresAt",
       (item.intent->>'aboutPause')::boolean AS "aboutPause", item.created_at AS "publishedAt",
       EXISTS (SELECT 1 FROM neo_notification_intents newer
         WHERE newer.participant_id = item.participant_id AND newer.purpose = item.purpose AND newer.route_id = item.route_id
           AND newer.task_id IS NOT DISTINCT FROM item.task_id AND newer.workspace_id IS NOT DISTINCT FROM item.workspace_id
           AND newer.supersede_key = item.supersede_key AND newer.ordinal > item.ordinal) AS superseded
     FROM neo_notification_intents item
     WHERE item.delivery_id = $1 AND item.participant_id = $2 AND item.suppressed_reason IS NULL`,
    [delivery.id, delivery.participantId],
  );
  if (!intents.length) return recover("unmatched");
  const current = intents.filter((intent) => !intent.superseded);
  if (!current.length) return recover("superseded");
  const live = current.filter((intent) => intent.expiresAt.getTime() > Date.parse(now));
  if (!live.length) return recover("expired");

  const [{ purpose, taskId, aboutPause, publishedAt }] = live;
  const custom = await notificationTapHandlers[purpose]?.(db, { participantId: delivery.participantId, purpose, choiceKey, payload });
  if (custom) return { status: "handled", reply: custom };

  // Digests are built per task, so one delivery never covers two. Anything this resolver does not own is decided in the app.
  if (!taskId || (!RESUME_KEYS.has(choiceKey) && !OPEN_KEYS.has(choiceKey))) return recover("open_app");

  const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber);
  if (!context) return recover("unmatched");
  return await resumeTask(db, { kind: "participant", context }, taskId, {
    attemptId, knownAt: new Date(Math.min(publishedAt.getTime(), delivery.sentAt.getTime())), aboutPause: aboutPause === true, mayResume: RESUME_KEYS.has(choiceKey),
  }, now);
}

async function resumeTask(
  db: AppDatabase, actor: NeoTaskActor, taskId: string,
  sent: { attemptId: string; knownAt: Date; aboutPause: boolean; mayResume: boolean }, now: string,
): Promise<NotificationTapResolution> {
  try {
    const task = await getNeoTask(db, actor, taskId);
    if (task.state === "completed" || task.state === "failed" || task.state === "compensated") return recover("completed");
    if (task.state === "cancelled") return recover("cancelled");
    if (task.state === "expired" || (task.deadlineAt && task.deadlineAt <= now)) return recover("expired");
    if (task.state !== "paused") {
      return { status: "opened", taskId, reply: "Your task is open. Continue in Neo. Nothing has been approved or changed." };
    }
    if (!sent.mayResume) {
      return { status: "opened", taskId, reply: "Your task is paused. Open Neo to review it. Nothing has been changed." };
    }
    // Only the pause this message was about may be lifted: a newer one was decided after reading it.
    const pause = (await getNeoTaskHistory(db, actor, taskId)).find((event) => event.operation === "pause");
    if (!sent.aboutPause || !pause || Date.parse(pause.occurredAt) > sent.knownAt.getTime()) return recover("changed");
    await transitionNeoTask(db, actor, {
      taskId, requestId: `notification-tap:${sent.attemptId}`, expectedVersion: task.version, expectedEpoch: task.epoch,
      action: { operation: "resume" },
    }, now);
    return { status: "resumed", taskId, reply: "Your task is active again. Open Neo to follow it." };
  } catch (error) {
    if (!(error instanceof NeoTaskError)) throw error;
    if (error.code === "conflict" || error.code === "stale" || error.code === "invalid") return recover("changed");
    return recover("unmatched");
  }
}
