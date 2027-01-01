// The one staging reminder the owner approved: who it may go to, what must prove they asked for it, and what the
// whole test may cost. It is not a reply and it certifies no provider. The worker asks before it reserves and again
// before it sends. The send guard asks last, and holds every other message to this person inside the same cost.

import { isDeepStrictEqual } from "node:util";
import { insertAuditLogAsync } from "../audit";
import { findCostFx } from "../costs/pricing";
import type { AppDatabase } from "../db";
import { canonicalParticipantPhoneKeyOf } from "../identity";
import type { WhatsAppOutboundMessage } from "../whatsapp-contracts";
import type { NotificationIntent } from "./contract";
import { estimateNotificationCost } from "./cost";
import { notificationBody, reminderActions } from "./disclosure";

/** US cents for every message to the person in the test: replies, retries, the reminder and its answers, however late. */
const CAP_CENTS = 5;
/** The test ends by itself this long after its first message. Ordinary replies then follow the usual rules again. */
const TEST_MS = 60 * 60_000;
/** What the reminder needs room for: itself, and Neo's reply when a button on it is tapped. */
const REMINDER_AND_ANSWER = 2;
/** A reminder found due later than this is not sent. */
const LATEST_MS = 10 * 60_000;
const RESERVED = "notification.reminder_reserved";
/** One line for each message allowed to leave, with what it cost then. Lines are only added and name nobody. */
const SPENT = "notification.reminder_test_sent";

export type OwnerTest = { recipient: string; routeId: string; accountId: string; addressId: string };

/** When the test ends. Undefined until its first message. */
async function testEnd(tx: AppDatabase) {
  const first = await tx.queryOne<{ at: string | null }>("SELECT min(created_at) AS at FROM audit_logs WHERE action = $1", [SPENT]);
  return first?.at ? new Date(Date.parse(first.at) + TEST_MS) : undefined;
}

/** Whether the one attempt is still there at this time: not taken, and the test not over. */
export async function ownerTestUnused(tx: AppDatabase, at = new Date()) {
  const end = await testEnd(tx);
  return !(end && at >= end) && await attemptUntaken(tx);
}

/**
 * One attempt ever, whatever became of it. The audit line names nobody, so it outlives the erasure of the person
 * and their attempts. Changing the setting does not bring the attempt back.
 */
async function attemptUntaken(tx: AppDatabase) {
  return !await tx.queryOne("SELECT 1 FROM audit_logs WHERE action = $1 LIMIT 1", [RESERVED]);
}

/** Held until the transaction ends, so the attempt is taken, and each message is paid for, one at a time. */
const lockTest = (tx: AppDatabase) => tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [RESERVED]);

const record = (tx: AppDatabase, action: string, entityType: string, entityId: string, after: unknown) => insertAuditLogAsync(tx,
  { actor: { actorType: "system", actorId: "neo-notifications" }, action, entityType, entityId, before: null, after });

/** Takes the one attempt. */
export async function takeOwnerTest(tx: AppDatabase, attemptId: string, after: { routeId: string; estimatedMinor: number }) {
  await lockTest(tx);
  if (!await ownerTestUnused(tx)) return false;
  await record(tx, RESERVED, "neo_notification_attempt", attemptId, after);
  return true;
}

/**
 * The recorded price of one service message, in kobo and in US cents, as if charged. Null without a price or exchange
 * rate, or when this many more would take the test past its cap.
 */
export async function ownerTestPrice(tx: AppDatabase, phone: string, at: Date, messages: number) {
  const minor = await estimateNotificationCost(tx, { provider: "meta", phone, category: "service", occurredAt: at });
  const usd = await findCostFx(tx, "USD", at);
  if (minor === null || !usd) return null;
  const cents = minor / Number(usd.ngn_minor_per_minor);
  const spent = await tx.queryOne<{ cents: string }>(
    "SELECT coalesce(sum((after_snapshot::jsonb ->> 'cents')::numeric), 0) AS cents FROM audit_logs WHERE action = $1", [SPENT]);
  return Number(spent!.cents) + messages * cents <= CAP_CENTS ? { minor, cents } : null;
}

/** Before the person has confirmed: whether a reminder could still be sent within the cap. It proves nothing. */
export async function ownerTestOpen(tx: AppDatabase, test: OwnerTest, due: Date) {
  // The review and the "saved" reply may both still be to come.
  return await ownerTestUnused(tx, due) && await ownerTestPrice(tx, test.recipient, due, 2 + REMINDER_AND_ANSWER) !== null;
}

/**
 * The price of sending this reminder now in kobo, or null when anything is missing. The cost must fit. The reminder
 * must be a one-time one, due now, unchanged since its owner asked for it in one signed message and confirmed those
 * exact words and that time in a later one, both to this number inside 24 hours. Neo's reply to the request must have
 * been paid for in this test, so a reminder set up before the test is never the one sent.
 */
export async function ownerReminderPrice(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], at: Date) {
  const end = await testEnd(tx);
  const price = end && at < end ? await ownerTestPrice(tx, test.recipient, at, REMINDER_AND_ANSWER) : null;
  return price && await proved(tx, test, intents, at) ? price.minor : null;
}

/** Given the attempt about to leave, its state, waiting messages and pauses are read in the same statement. */
async function proved(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], now: Date, leaving?: string) {
  const [intent] = intents;
  if (intents.length !== 1 || intent?.eventType !== "reminder" || !intent.taskId || intent.routeId !== test.routeId) return false;
  // The time is the provider's own: a message stored without one is not proof of the 24 hours.
  const signed = (event: string) => `${event}.provider = 'meta' AND ${event}.event_type = 'whatsapp_message' AND ${event}.domain = 'commerce'
    AND ${event}.tenant_id = t.origin_tenant_id AND ${event}.conversation_key = r.route_id || ':' || u.phone_number
    AND ${event}.payload_json::jsonb #>> '{channelAddress,businessAccountId}' = $5
    AND ${event}.payload_json::jsonb #>> '{channelAddress,phoneNumberId}' = $6 AND ${event}.privacy_erased_at IS NULL
    AND ${event}.payload_json::jsonb ->> 'occurredAt' = ${event}.occurred_at
    AND ${event}.occurred_at::timestamptz > $7::timestamptz - interval '24 hours' AND ${event}.occurred_at::timestamptz <= $7::timestamptz`;
  return !!await tx.queryOne(
    `SELECT 1 FROM neo_reminders r
     JOIN neo_tasks t ON t.id = r.task_id AND t.participant_id = r.participant_id AND t.state NOT IN ('paused', 'cancelled', 'expired', 'failed')
     JOIN users u ON u.id = r.participant_id AND u.identity_state = 'active' AND u.phone_number = $3
     JOIN neo_task_wake_rules w ON w.task_id = t.id
     JOIN neo_task_wake_occurrences o ON o.rule_id = w.id AND o.revision = w.revision AND 'reminder:' || o.id = $8
       AND o.due_at <= $7::timestamptz AND o.due_at > $9::timestamptz
     JOIN neo_task_events made ON made.task_id = t.id AND made.operation = 'create'
     JOIN platform_pending_confirmations c ON made.event_key = 'request:reminder:' || c.id AND c.domain = 'reminder-chat'
       AND c.tenant_id = t.origin_tenant_id AND c.actor_id = u.id AND c.subject_id = r.route_id AND c.status = 'completed'
       AND c.result_json::jsonb ->> 'action' = 'save' AND c.canonical_payload_json::jsonb -> 'when' = r.request -> 'when'
       AND c.canonical_payload_json::jsonb ->> 'text' = t.purpose
     JOIN inbox_events asked ON asked.provider_event_id = r.route_id || ':' || substr(c.idempotency_key, length(c.session_id) + 2) AND ${signed("asked")}
     JOIN inbox_events confirmed ON confirmed.provider_event_id = r.route_id || ':' || c.confirmation_event_id AND ${signed("confirmed")}
       AND confirmed.receipt_order > asked.receipt_order
     JOIN outbox_commands review ON split_part(review.idempotency_key, ':', 1) = asked.id
     JOIN audit_logs counted ON counted.action = '${SPENT}' AND counted.entity_id = review.id
     JOIN neo_notification_permissions p ON p.participant_id = u.id AND p.scope = 'purpose' AND p.scope_key = 'task_updates' AND p.granted
     WHERE r.task_id = $1 AND r.participant_id = $2 AND r.route_id = $4 AND r.snoozed_from IS NULL AND r.done_at IS NULL
       AND r.request #>> '{when,kind}' = 'once' AND t.purpose = $10
       AND t.state_version + w.revision + (SELECT count(*) FROM neo_task_wake_occurrences WHERE rule_id = w.id) = $11
       AND NOT EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id = u.id AND opted_out)
       AND ($12::text IS NULL OR (
         EXISTS (SELECT 1 FROM neo_notification_attempts a JOIN neo_notification_intents i ON i.delivery_id = a.delivery_id
           JOIN audit_logs taken ON taken.entity_id = a.id AND taken.action = '${RESERVED}'
           WHERE a.id = $12 AND a.state = 'started' AND i.participant_id = u.id AND i.suppressed_reason IS NULL)
         AND NOT EXISTS (SELECT 1 FROM neo_notification_ingress WHERE phone = $3)
         AND NOT EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id = u.id AND paused_until > $7::timestamptz)
         AND NOT EXISTS (SELECT 1 FROM neo_notification_permissions WHERE participant_id = u.id AND paused_until > $7::timestamptz
           AND (scope = 'purpose' AND scope_key = 'task_updates' OR scope = 'task' AND scope_key = t.id))))`,
    [intent.taskId, intent.participantId, test.recipient, test.routeId, test.accountId, test.addressId, now.toISOString(),
      intent.deduplicationKey, new Date(now.getTime() - LATEST_MS).toISOString(), intent.data.text, intent.data.version, leaving ?? null]);
}

/** The one reserved attempt, in progress, still proved, never let out before, and exactly the message built for it. */
async function payForReminder(tx: AppDatabase, message: WhatsAppOutboundMessage, recipient: string) {
  const { commandContext: context, channelAddress: address, toPhoneNumber, ...content } = message;
  if (!context || context.idempotencyKey !== context.commandId || !address?.routeId || toPhoneNumber !== recipient) return false;
  const items = await tx.query<{ intent: NotificationIntent; minor: number | null }>(
    `SELECT i.intent, a.estimated_minor AS minor FROM neo_notification_attempts a
     JOIN neo_notification_deliveries d ON d.id = a.delivery_id AND d.route_id = $4
     JOIN neo_notification_intents i ON i.delivery_id = d.id AND i.participant_id = d.participant_id
     WHERE a.id = $1 AND a.mode = 'in_session' AND a.environment = 'staging' AND a.account_id = $2 AND a.address_id = $3
       AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE action = $5 AND entity_id = a.id)`,
    [context.commandId, address.businessAccountId, address.phoneNumberId, address.routeId, SPENT]);
  const [item] = items;
  if (items.length !== 1 || !item || item.minor === null) return false;
  const body = notificationBody([item.intent]);
  const buttons = reminderActions(item.intent).map(({ id, title }) => ({ id, title }));
  if (!isDeepStrictEqual(content, { messageType: "interactive", body, interactive: { type: "button", body, buttons } })) return false;
  const end = await testEnd(tx);
  const price = end && new Date() < end ? await ownerTestPrice(tx, recipient, new Date(), REMINDER_AND_ANSWER) : null;
  if (!price || price.minor > item.minor) return false;
  await record(tx, SPENT, "neo_notification_attempt", context.commandId, { cents: price.cents });
  // Last, so nothing slow stands between reading the person's permission and the send.
  return await proved(tx, { recipient, routeId: address.routeId, accountId: address.businessAccountId, addressId: address.phoneNumberId },
    [item.intent], new Date(), context.commandId);
}

/**
 * Whether a message leaving after the test ended still belongs to it: it was queued during the test, or it answers a
 * message that came in during the test, that taps or quotes a message from the test, or that is about changing a
 * reminder made in the test. A quote that fits no known message counts while any message of the test has no known id.
 */
async function belongsToTest(tx: AppDatabase, id: string, end: Date) {
  return !!await tx.queryOne(
    `WITH lines AS (SELECT l.entity_id, l.created_at, coalesce(o.provider_reference, a.provider_reference) AS reference FROM audit_logs l
         LEFT JOIN outbox_commands o ON o.id = l.entity_id LEFT JOIN neo_notification_attempts a ON a.id = l.entity_id WHERE l.action = $3),
       asked AS (SELECT i.created_at, i.privacy_erased_at, i.payload_json, i.payload_json::jsonb ->> 'quotedMessageId' AS quoted,
           i.payload_json::jsonb ->> 'eventId' AS event
         FROM outbox_commands c JOIN inbox_events i ON i.id = split_part(c.idempotency_key, ':', 1) WHERE c.id = $1),
       made AS (SELECT task_id AS id FROM neo_reminders
         WHERE created_at < $2::text::timestamptz AND created_at >= (SELECT min(created_at)::timestamptz - interval '10 minutes' FROM lines))
     SELECT 1 FROM outbox_commands WHERE id = $1 AND created_at < $2
     UNION ALL SELECT 1 FROM asked WHERE created_at < $2 OR privacy_erased_at IS NOT NULL
       OR quoted IN (SELECT reference FROM lines)
       OR quoted IS NOT NULL AND EXISTS (SELECT 1 FROM lines WHERE reference IS NULL)
         AND NOT EXISTS (SELECT 1 FROM outbox_commands WHERE provider_reference = quoted)
         AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts WHERE provider_reference = quoted)
       OR EXISTS (SELECT 1 FROM made WHERE position(made.id IN asked.payload_json) > 0)
       OR EXISTS (SELECT 1 FROM made JOIN platform_pending_confirmations p ON p.domain = 'reminder-chat'
           AND p.canonical_payload_json::jsonb -> 'page' IS NULL AND position(made.id IN p.canonical_payload_json) > 0
         WHERE p.confirmation_event_id = asked.event OR p.idempotency_key = p.session_id || ':' || asked.event)
     LIMIT 1`, [id, end.toISOString(), SPENT]);
}

/**
 * Pays for any other message to this person: one line for each try, written and committed before the message can leave
 * and never taken back. A template has another price, and during the test a message no command names cannot be traced,
 * so neither leaves. Once the test is over, only what still belongs to it is paid for here.
 */
async function payForMessage(tx: AppDatabase, message: WhatsAppOutboundMessage, recipient: string) {
  const id = message.commandContext?.commandId;
  const end = await testEnd(tx);
  if (end && new Date() >= end && !(id && await belongsToTest(tx, id, end))) return true;
  const price = id && message.messageType !== "template" && !message.template
    ? await ownerTestPrice(tx, recipient, new Date(), 1) : null;
  if (!id || !price) return false;
  await record(tx, SPENT, "outbox_command", id, { cents: price.cents });
  return true;
}

/**
 * The send guard's question, asked once for each try at sending. "reminder": the one reminder, allowed in place of
 * certification. "refused": it must not leave, whatever else would allow it. "other": not to this person, paid
 * for within the cap, or sent after the test and no part of it, and the usual rules decide.
 */
export async function ownerTestDecision(db: AppDatabase, message: WhatsAppOutboundMessage, recipient: string): Promise<"reminder" | "refused" | "other"> {
  const mine = canonicalParticipantPhoneKeyOf(message.toPhoneNumber) === recipient;
  return await db.transaction(async (tx) => {
    const id = message.commandContext?.commandId;
    const reminder = id && await tx.queryOne(
      `SELECT 1 FROM audit_logs WHERE action = $2 AND entity_id = $1 UNION ALL
       SELECT 1 FROM neo_notification_attempts a JOIN neo_notification_intents i ON i.delivery_id = a.delivery_id
       WHERE a.id = $1 AND i.intent ->> 'eventType' = 'reminder' LIMIT 1`, [id, RESERVED]);
    if (!mine && !reminder) return "other";
    await lockTest(tx);
    if (reminder) return await payForReminder(tx, message, recipient) ? "reminder" : "refused";
    return await payForMessage(tx, message, recipient) ? "other" : "refused";
  // The line must be on record before the message leaves.
  }, { requireTopLevel: mine });
}
