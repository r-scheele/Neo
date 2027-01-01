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

/** US cents for everything: replies since the first reminder request, any other send, the reminder and its answer. */
const CAP_CENTS = 5;
/** Still to come when the reminder goes: itself, and Neo's reply when a button on it is tapped. */
const REMINDER_AND_ANSWER = 2;
/** A reminder found due later than this is not sent. */
const LATEST_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RESERVED = "notification.reminder_reserved";
/** Names the stored request that began the test. Written once, when Neo's first reply to it is about to leave. */
const STARTED = "notification.reminder_test_started";

export type OwnerTest = { recipient: string; routeId: string; accountId: string; addressId: string };

/**
 * One attempt ever, whatever became of it. The audit line names nobody, so it outlives the erasure of the person
 * and their attempts. Changing the setting does not bring the attempt back.
 */
export async function ownerTestUnused(tx: AppDatabase) {
  return !await tx.queryOne("SELECT 1 FROM audit_logs WHERE action = $1 LIMIT 1", [RESERVED]);
}

const lockTest = (tx: AppDatabase) => tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [RESERVED]);

const record = (tx: AppDatabase, action: string, entityType: string, entityId: string, after: unknown) => insertAuditLogAsync(tx,
  { actor: { actorType: "system", actorId: "neo-notifications" }, action, entityType, entityId, before: null, after });

/** Takes the one attempt. Held until this transaction ends, so two workers cannot both find it unused. */
export async function takeOwnerTest(tx: AppDatabase, attemptId: string, after: { routeId: string; estimatedMinor: number }) {
  await lockTest(tx);
  if (!await ownerTestUnused(tx)) return false;
  await record(tx, RESERVED, "neo_notification_attempt", attemptId, after);
  return true;
}

/** The recorded price of one message in kobo, if this many fit under the cap. Null without a price or exchange rate. */
export async function ownerTestPrice(tx: AppDatabase, phone: string, at: Date, messages: number) {
  const price = await estimateNotificationCost(tx, { provider: "meta", phone, category: "service", occurredAt: at });
  const usd = await findCostFx(tx, "USD", at);
  return price !== null && usd && messages * price <= CAP_CENTS * Number(usd.ngn_minor_per_minor) ? price : null;
}

type Scope = Pick<OwnerTest, "recipient" | "routeId">;

/**
 * When this person's test began, which never moves. Undefined before it begins. "other" when it was somebody else's,
 * and "lost" when the request that began it was erased, so what it has cost can no longer be known.
 */
async function testStart(tx: AppDatabase, test: Scope): Promise<{ since: string } | "other" | "lost" | undefined> {
  const line = await tx.queryOne<{ id: string }>("SELECT entity_id AS id FROM audit_logs WHERE action = $1 ORDER BY created_at LIMIT 1", [STARTED]);
  if (!line) return;
  const request = await tx.queryOne<{ since: string; mine: boolean }>(
    "SELECT created_at AS since, conversation_key = $2 AS mine FROM inbox_events WHERE id = $1 AND privacy_erased_at IS NULL",
    [line.id, `${test.routeId}:${test.recipient}`]);
  return !request ? "lost" : request.mine ? { since: request.since } : "other";
}

/** Begins the test when this is Neo's reply to a stored message that asked for a reminder. */
async function beginTest(tx: AppDatabase, test: Scope, commandId: string | undefined) {
  const request = commandId && await tx.queryOne<{ id: string }>(
    `SELECT asked.id FROM outbox_commands o JOIN inbox_events asked ON asked.id = split_part(o.idempotency_key, ':', 1)
     JOIN platform_pending_confirmations c ON c.domain = 'reminder-chat' AND c.subject_id = $2
       AND asked.provider_event_id = c.subject_id || ':' || substr(c.idempotency_key, length(c.session_id) + 2)
     WHERE o.id = $1 AND asked.conversation_key = $2 || ':' || $3 LIMIT 1`, [commandId, test.routeId, test.recipient]);
  if (!request) return;
  await lockTest(tx);
  const begun = await testStart(tx, test);
  if (begun) return begun;
  await record(tx, STARTED, "inbox_event", request.id, { routeId: test.routeId });
  return await testStart(tx, test);
}

/**
 * How many messages this test has sent or queued since it began, each priced as if charged. Null when a template was
 * sent, whose price is not this one. A receipt for a message that no stored send explains is counted as part of the test.
 */
async function messagesSince(tx: AppDatabase, test: Scope, since: string, attemptId?: string) {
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
  const start = await testStart(tx, test);
  if (typeof start === "string" || !await ownerTestUnused(tx)) return false;
  const sent = start ? await messagesSince(tx, test, start.since) : 0;
  // The review and the "saved" reply may both still be to come.
  return sent !== null && await ownerTestPrice(tx, test.recipient, due, sent + 2 + REMINDER_AND_ANSWER) !== null;
}

/**
 * The price of sending this reminder now, or null when anything is missing. The reminder must be a one-time one, due
 * now, unchanged since its owner asked for it in one signed message and confirmed those exact words and that time in
 * a later one, both to this number inside 24 hours. They must still allow it, and the whole test must fit the cap.
 * Given the attempt about to leave, its state, waiting messages and pauses are checked too. The evidence and the
 * permission are read last, in one statement, so a slow cost check cannot carry the send past a STOP.
 */
export async function ownerReminderPrice(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], at: Date, attemptId?: string, leaving = false) {
  const [intent] = intents;
  if (intents.length !== 1 || intent?.eventType !== "reminder" || !intent.taskId || intent.routeId !== test.routeId) return null;
  const start = await testStart(tx, test);
  const sent = typeof start === "object" ? await messagesSince(tx, test, start.since, attemptId) : null;
  const price = sent === null ? null : await ownerTestPrice(tx, test.recipient, at, sent + REMINDER_AND_ANSWER);
  if (price === null) return null;
  const now = leaving ? new Date() : at;
  // The time is the provider's own: a message stored without one is not proof of the 24 hours.
  const signed = (event: string) => `${event}.provider = 'meta' AND ${event}.event_type = 'whatsapp_message' AND ${event}.domain = 'commerce'
    AND ${event}.tenant_id = t.origin_tenant_id AND ${event}.conversation_key = r.route_id || ':' || u.phone_number
    AND ${event}.payload_json::jsonb #>> '{channelAddress,businessAccountId}' = $5
    AND ${event}.payload_json::jsonb #>> '{channelAddress,phoneNumberId}' = $6 AND ${event}.privacy_erased_at IS NULL
    AND ${event}.payload_json::jsonb ->> 'occurredAt' = ${event}.occurred_at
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
      intent.deduplicationKey, new Date(now.getTime() - LATEST_MS).toISOString(), intent.data.text, intent.data.version, leaving ? attemptId : null]);
  return proved ? price : null;
}

/** The one reserved attempt, in progress, still proved, and exactly the message built for it. */
async function isOwnerTestReminder(tx: AppDatabase, message: WhatsAppOutboundMessage, test: Scope) {
  const { commandContext: context, channelAddress: address, toPhoneNumber, ...content } = message;
  if (!context || context.idempotencyKey !== context.commandId || address?.routeId !== test.routeId || toPhoneNumber !== test.recipient) return false;
  const items = await tx.query<{ intent: NotificationIntent; minor: number | null }>(
    `SELECT i.intent, a.estimated_minor AS minor FROM neo_notification_attempts a
     JOIN neo_notification_deliveries d ON d.id = a.delivery_id AND d.route_id = $4
     JOIN neo_notification_intents i ON i.delivery_id = d.id AND i.participant_id = d.participant_id
     WHERE a.id = $1 AND a.mode = 'in_session' AND a.environment = 'staging' AND a.account_id = $2 AND a.address_id = $3`,
    [context.commandId, address.businessAccountId, address.phoneNumberId, test.routeId]);
  const [item] = items;
  if (items.length !== 1 || !item || item.minor === null) return false;
  const body = notificationBody([item.intent]);
  const buttons = reminderActions(item.intent).map(({ id, title }) => ({ id, title }));
  if (!isDeepStrictEqual(content, { messageType: "interactive", body, interactive: { type: "button", body, buttons } })) return false;
  const price = await ownerReminderPrice(tx, { ...test, accountId: address.businessAccountId, addressId: address.phoneNumberId },
    [item.intent], new Date(), context.commandId, true);
  return price !== null && price <= item.minor;
}

/**
 * Whether this message keeps the whole test within the cap: replies, answers to the reminder's buttons however often
 * they are tapped, and anything else to this person once the test has begun. A send is on record before it asks, so of
 * any sends leaving together the one recorded last counts all the others, and they cannot pass the cap between them.
 * A message with no record of its own cannot be counted and is refused.
 */
async function withinCap(tx: AppDatabase, message: WhatsAppOutboundMessage, test: Scope) {
  const id = message.commandContext?.commandId;
  const start = await testStart(tx, test) ?? await beginTest(tx, test, id);
  if (!start || start === "other") return true;
  if (start === "lost" || !id || !await tx.queryOne(
    `SELECT 1 FROM outbox_commands WHERE id = $1 AND status = 'processing' AND attempts > 0 AND canonical_payload_json LIKE $2`,
    [id, `%${test.recipient.slice(1)}%`])) return false;
  // A reply to something said just before the test began is not in the count, so it is added.
  const counted = await tx.queryOne("SELECT 1 FROM outbox_commands WHERE id = $1 AND created_at >= $2", [id, start.since]);
  const sent = await messagesSince(tx, test, start.since);
  return sent !== null && await ownerTestPrice(tx, test.recipient, new Date(), sent + (counted ? 0 : 1)) !== null;
}

/**
 * The send guard's question. "reminder": the one reminder, allowed in place of certification. "refused": it must not
 * leave, whatever else would allow it. "other": nothing to do with the cap or inside it, and the usual rules decide.
 */
export async function ownerTestDecision(db: AppDatabase, message: WhatsAppOutboundMessage, test: Scope): Promise<"reminder" | "refused" | "other"> {
  return await db.transaction(async (tx) => {
    const id = message.commandContext?.commandId;
    const reminder = id && await tx.queryOne(
      `SELECT 1 FROM audit_logs WHERE action = $2 AND entity_id = $1 UNION ALL
       SELECT 1 FROM neo_notification_attempts a JOIN neo_notification_intents i ON i.delivery_id = a.delivery_id
       WHERE a.id = $1 AND i.intent ->> 'eventType' = 'reminder' LIMIT 1`, [id, RESERVED]);
    if (reminder) return await isOwnerTestReminder(tx, message, test) ? "reminder" : "refused";
    if (canonicalParticipantPhoneKeyOf(message.toPhoneNumber) !== test.recipient) return "other";
    return await withinCap(tx, message, test) ? "other" : "refused";
  });
}
