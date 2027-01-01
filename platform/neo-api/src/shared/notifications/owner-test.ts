// The one staging reminder the owner approved: who it may go to, what must prove they asked for it, and what the
// whole test may cost. It is not a reply and it certifies no provider. Both the worker, before it reserves and
// again before it sends, and the send guard, last, ask the same question here.

import { findCostFx } from "../costs/pricing";
import type { AppDatabase } from "../db";
import type { WhatsAppOutboundMessage } from "../whatsapp-contracts";
import type { NotificationIntent } from "./contract";
import { estimateNotificationCost } from "./cost";
import { notificationBody } from "./disclosure";

/** US cents for everything: replies since the first reminder request, any other send, the reminder and its answer. */
const CAP_CENTS = 5;
/** Still to come when the reminder goes: itself, and Neo's reply when a button on it is tapped. */
const REMINDER_AND_ANSWER = 2;
/** A reminder found due later than this is not sent. */
const LATEST_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RESERVED = "notification.reminder_reserved";

export type OwnerTest = { recipient: string; routeId: string; accountId: string; addressId: string };

/**
 * One attempt ever, whatever became of it. The audit line names nobody, so it outlives the erasure of the person
 * and their attempts. Changing the setting does not bring the attempt back.
 */
export async function ownerTestUnused(tx: AppDatabase) {
  return !await tx.queryOne("SELECT 1 FROM audit_logs WHERE action = $1 LIMIT 1", [RESERVED]);
}

/** Takes the one attempt. Held until this transaction ends, so two workers cannot both find it unused. */
export async function takeOwnerTest(tx: AppDatabase, record: (action: string) => Promise<unknown>) {
  await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [RESERVED]);
  if (!await ownerTestUnused(tx)) return false;
  await record(RESERVED);
  return true;
}

/** The recorded price of one message in kobo, if this many fit under the cap. Null without a price or exchange rate. */
export async function ownerTestPrice(tx: AppDatabase, phone: string, at: Date, messages: number) {
  const price = await estimateNotificationCost(tx, { provider: "meta", phone, category: "service", occurredAt: at });
  const usd = await findCostFx(tx, "USD", at);
  return price !== null && usd && messages * price <= CAP_CENTS * Number(usd.ngn_minor_per_minor) ? price : null;
}

/**
 * How many messages this test has sent or queued, each priced as if charged. It starts at the person's first reminder
 * request in the last day, so an earlier try counts too. Null when a template was sent, whose price is not this one.
 * A receipt for a message that no stored send explains (a sign-in code, a provider check) is counted as part of the test.
 */
async function messagesSoFar(tx: AppDatabase, test: OwnerTest, at: Date, attemptId?: string) {
  const first = await tx.queryOne<{ since: string | null }>(
    `SELECT min(asked.created_at) AS since FROM platform_pending_confirmations c
     JOIN users u ON u.id = c.actor_id AND u.phone_number = $1
     JOIN inbox_events asked ON asked.provider_event_id = c.subject_id || ':' || substr(c.idempotency_key, length(c.session_id) + 2)
     WHERE c.domain = 'reminder-chat' AND c.subject_id = $2 AND c.created_at >= $3`,
    [test.recipient, test.routeId, new Date(at.getTime() - DAY_MS).toISOString()]);
  const since = first?.since ?? at.toISOString();
  const mine = `%${test.recipient.slice(1)}%`;
  const row = (await tx.queryOne<{ messages: number; templates: boolean }>(
    `WITH replies AS (SELECT attempts, canonical_payload_json AS payload FROM outbox_commands
        WHERE created_at >= $1 AND canonical_payload_json LIKE $2),
      notices AS (SELECT a.mode FROM neo_notification_attempts a JOIN neo_notification_deliveries d ON d.id = a.delivery_id
        JOIN users u ON u.id = d.participant_id
        WHERE u.phone_number = $3 AND a.started_at >= $1::timestamptz AND a.id IS DISTINCT FROM $4),
      receipts AS (SELECT DISTINCT item ->> 'providerReferenceSha256' AS hash FROM inbox_events e
        CROSS JOIN LATERAL jsonb_array_elements(e.payload_json::jsonb -> 'receipts') item
        WHERE e.conversation_key = $5 AND e.created_at >= $1)
     SELECT (SELECT coalesce(sum(greatest(attempts, 1)), 0) FROM replies)::int + (SELECT count(*) FROM notices)::int
         + (SELECT count(*) FROM receipts
            WHERE NOT EXISTS (SELECT 1 FROM outbox_commands o WHERE o.created_at >= $6 AND o.provider_reference IS NOT NULL
                AND encode(sha256(convert_to(o.provider_reference, 'UTF8')), 'hex') = receipts.hash)
              AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts a WHERE a.started_at >= $6::timestamptz
                AND a.provider_reference IS NOT NULL AND encode(sha256(convert_to(a.provider_reference, 'UTF8')), 'hex') = receipts.hash))::int AS messages,
       EXISTS (SELECT 1 FROM replies WHERE payload::jsonb -> 'message' ->> 'messageType' = 'template')
         OR EXISTS (SELECT 1 FROM notices WHERE mode = 'template') AS templates`,
    [since, mine, test.recipient, attemptId ?? null, `${test.routeId}:pricing`,
      new Date(Date.parse(since) - DAY_MS).toISOString()]))!;
  return row.templates ? null : row.messages;
}

/** Before the person has confirmed: whether a reminder could still be sent within the cap. It proves nothing. */
export async function ownerTestOpen(tx: AppDatabase, test: OwnerTest, due: Date) {
  const sent = await messagesSoFar(tx, test, new Date());
  // The review and the "saved" reply may both still be to come.
  return sent !== null && await ownerTestUnused(tx)
    && await ownerTestPrice(tx, test.recipient, due, sent + 2 + REMINDER_AND_ANSWER) !== null;
}

/**
 * The price of sending this reminder now, or null when anything is missing. The reminder must be a one-time one, due
 * now, unchanged since its owner asked for it in one signed message and confirmed those exact words and that time in
 * a later one, both to this number inside 24 hours. They must still allow it, and the whole test must fit the cap.
 */
export async function ownerReminderPrice(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], at: Date, attemptId?: string) {
  const [intent] = intents;
  if (intents.length !== 1 || intent?.eventType !== "reminder" || !intent.taskId || intent.routeId !== test.routeId) return null;
  const signed = (event: string) => `${event}.provider = 'meta' AND ${event}.event_type = 'whatsapp_message' AND ${event}.domain = 'commerce'
    AND ${event}.tenant_id = t.origin_tenant_id AND ${event}.conversation_key = r.route_id || ':' || u.phone_number
    AND ${event}.payload_json::jsonb #>> '{channelAddress,businessAccountId}' = $5
    AND ${event}.payload_json::jsonb #>> '{channelAddress,phoneNumberId}' = $6 AND ${event}.privacy_erased_at IS NULL
    AND ${event}.occurred_at::timestamptz > $7::timestamptz - interval '24 hours' AND ${event}.occurred_at::timestamptz <= $7::timestamptz`;
  const proved = await tx.queryOne(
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
     JOIN neo_notification_permissions p ON p.participant_id = u.id AND p.scope = 'purpose' AND p.scope_key = 'task_updates' AND p.granted
     WHERE r.task_id = $1 AND r.participant_id = $2 AND r.route_id = $4 AND r.snoozed_from IS NULL AND r.done_at IS NULL
       AND r.request #>> '{when,kind}' = 'once' AND t.purpose = $10
       AND t.state_version + w.revision + (SELECT count(*) FROM neo_task_wake_occurrences WHERE rule_id = w.id) = $11
       AND NOT EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id = u.id AND opted_out)`,
    [intent.taskId, intent.participantId, test.recipient, test.routeId, test.accountId, test.addressId, at.toISOString(),
      intent.deduplicationKey, new Date(at.getTime() - LATEST_MS).toISOString(), intent.data.text, intent.data.version]);
  if (!proved) return null;
  const sent = await messagesSoFar(tx, test, at, attemptId);
  return sent === null ? null : await ownerTestPrice(tx, test.recipient, at, sent + REMINDER_AND_ANSWER);
}

/** The send guard's own check of the message about to leave: the one reserved attempt, in progress, and still proved. */
export async function isOwnerTestReminder(db: AppDatabase, message: WhatsAppOutboundMessage, recipient: string) {
  const context = message.commandContext;
  const address = message.channelAddress;
  if (!context || context.idempotencyKey !== context.commandId || !address?.routeId || message.toPhoneNumber !== recipient
    || message.messageType !== "interactive" || message.template || message.mediaUrl) return false;
  const test = { recipient, routeId: address.routeId, accountId: address.businessAccountId, addressId: address.phoneNumberId };
  return await db.transaction(async (tx) => {
    const items = await tx.query<{ intent: NotificationIntent; minor: number | null }>(
      `SELECT i.intent, a.estimated_minor AS minor FROM neo_notification_attempts a
       JOIN neo_notification_deliveries d ON d.id = a.delivery_id AND d.route_id = $4
       JOIN neo_notification_intents i ON i.delivery_id = d.id AND i.participant_id = d.participant_id AND i.suppressed_reason IS NULL
       JOIN audit_logs taken ON taken.entity_id = a.id AND taken.action = $5
       WHERE a.id = $1 AND a.state = 'started' AND a.mode = 'in_session' AND a.environment = 'staging'
         AND a.account_id = $2 AND a.address_id = $3
         AND NOT EXISTS (SELECT 1 FROM neo_notification_ingress WHERE phone = $6)`,
      [context.commandId, test.accountId, test.addressId, test.routeId, RESERVED, recipient]);
    const [item] = items;
    if (items.length !== 1 || !item || item.minor === null || message.body !== notificationBody([item.intent])
      || message.interactive?.body !== message.body) return false;
    const price = await ownerReminderPrice(tx, test, [item.intent], new Date(), context.commandId);
    return price !== null && price <= item.minor;
  });
}
