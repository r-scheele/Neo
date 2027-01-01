// The one staging reminder the owner approved: who it may go to, what must prove they asked for it, and the only four
// messages its test may send. It certifies no provider. The worker asks before it reserves and again before it sends.
// The send guard asks last, for every message to this person.

import { isDeepStrictEqual } from "node:util";
import { insertAuditLogAsync } from "../audit";
import { findCostFx, findCostRate } from "../costs/pricing";
import type { AppDatabase } from "../db";
import { canonicalParticipantPhoneKeyOf } from "../identity";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage } from "../whatsapp-contracts";
import type { NotificationIntent } from "./contract";
import { estimateNotificationCost } from "./cost";
import { notificationBody, reminderActions } from "./disclosure";

/** US cents for the whole test. */
const CAP_CENTS = 5;
/** Neo's question, "Reminder saved", the reminder, and one last reply. Each leaves at most once, ever. */
const MESSAGES = 4;
type Step = "question" | "saved" | "reminder" | "last";
/**
 * Room kept for tax on top of Meta's list price, for each message. Meta's pricing page does not say whether tax is added
 * or at what rate, so this is a reserve and not a tax rate: more than the highest standard VAT anywhere (27%, Hungary).
 */
const TAX_RESERVE = 0.3;
/** The test ends by itself this long after its question, and sooner with its last reply. */
const TEST_MS = 10 * 60_000;
/** The reminder asked for must be due this soon. */
const DUE_MS = 5 * 60_000;
/** A reminder found due later than this is not sent. */
const LATEST_MS = 3 * 60_000;
/** The reminder leaves only with this much of the test still to run, so a slow send cannot pass the end. */
const SPARE_MS = 30_000;
const RESERVED = "notification.reminder_reserved";
/** One line for each message allowed to leave, with what it cost then. Lines are only added and name nobody. */
const SPENT = "notification.reminder_test_sent";
/** The line that ends the test early, or that records its end. It is kept under the id of the test's question. */
const OVER = "notification.reminder_test_over";
/** What the lines are kept under, which is how they are found. */
export const REMINDER_TEST = "neo_reminder_test";
export type OwnerTest = { recipient: string; routeId: string; accountId: string; addressId: string };

type Sent = { id: string; step: Step; reference: string | null };
type Test = {
  /** The reminder question, and the reminder it saved. Random ids. */
  question: string; task?: string;
  /** The message that asked for the reminder. Once its person is erased `phone` is gone and `erasedAt` says when. */
  request: string; askedAt: number; phone?: string; erasedAt?: string;
  sent: Sent[]; end: number; closed: boolean;
};

/** The test on record. It is read from its own lines and not from the setting, so a changed setting changes nothing. */
async function readTest(tx: AppDatabase): Promise<Test | undefined> {
  const lines = await tx.query<{ action: string; at: string; id: string; kept: { step?: Step; request?: string; question?: string; task?: string }; reference: string | null }>(
    `SELECT l.action, l.created_at AS at, l.entity_id AS id, l.after_snapshot::jsonb AS kept, coalesce(o.provider_reference, a.provider_reference) AS reference
     FROM audit_logs l LEFT JOIN outbox_commands o ON o.id = l.entity_id LEFT JOIN neo_notification_attempts a ON a.id = l.entity_id
     WHERE l.entity_type = $1 ORDER BY l.created_at, l.id`, [REMINDER_TEST]);
  const first = lines.find(({ kept }) => kept.step === "question");
  if (!first?.kept.question || !first.kept.request) return;
  const { question, request } = first.kept;
  const row = await tx.queryOne<{ created_at: string; occurred_at: string; erased: string | null; conversation: string | null }>(
    `SELECT created_at, occurred_at, privacy_erased_at AS erased, CASE WHEN payload_json <> '{}' THEN conversation_key END AS conversation
     FROM inbox_events WHERE id = $1`, [request]);
  if (!row) return;
  const over = lines.find(({ action }) => action === OVER);
  const saved = await tx.queryOne<{ id: string }>("SELECT task_id AS id FROM neo_task_events WHERE event_key = 'request:reminder:' || $1 AND operation = 'create'", [question]);
  const split = row.conversation?.lastIndexOf(":") ?? -1;
  return {
    question, request, askedAt: earliest(row),
    task: saved?.id ?? lines.find(({ kept }) => kept.task)?.kept.task,
    ...(row.conversation ? { phone: row.conversation.slice(split + 1) } : { erasedAt: row.erased ?? row.created_at }),
    sent: lines.flatMap(({ id, kept, reference }) => kept.step ? [{ id, step: kept.step, reference }] : []),
    end: Math.min(Date.parse(first.at) + TEST_MS, over ? Date.parse(over.at) : Infinity), closed: !!over,
  };
}
const isOver = (test: Test, at = Date.now()) => test.closed || at >= test.end;
/**
 * Whose test it is. Only once they are erased does the setting say, and only if the person it names can be them: erasing
 * somebody empties what they wrote, so a number with older messages still on record belongs to somebody else.
 */
async function ownerOf(tx: AppDatabase, test: Test, named: string | null) {
  if (test.phone || !named) return test.phone;
  return await tx.queryOne(
    `SELECT 1 FROM inbox_events WHERE event_type = 'whatsapp_message' AND conversation_key LIKE '%:' || $1 AND privacy_erased_at IS NULL
       AND payload_json <> '{}' AND created_at::timestamptz < $2::timestamptz LIMIT 1`, [named, test.erasedAt]) ? undefined : named;
}
const has = (test: Test, step: Step) => test.sent.some((line) => line.step === step);

/** Whether the one attempt is still there: a test is running, and it was not taken. */
export async function ownerTestUnused(tx: AppDatabase, at = new Date()) {
  const test = await readTest(tx);
  return !!test && !isOver(test, at.getTime()) && await attemptUntaken(tx);
}

/**
 * One attempt ever, whatever became of it. The audit line names nobody, so it outlives the erasure of the person
 * and their attempts. Changing the setting does not bring the attempt back.
 */
async function attemptUntaken(tx: AppDatabase) {
  return !await tx.queryOne("SELECT 1 FROM audit_logs WHERE action = $1 LIMIT 1", [RESERVED]);
}

/** Whether a test may still begin: none ever did, and the attempt was not taken. */
export async function ownerTestUnstarted(tx: AppDatabase) {
  return !await tx.queryOne("SELECT 1 FROM audit_logs WHERE entity_type = $1 LIMIT 1", [REMINDER_TEST]) && await attemptUntaken(tx);
}

/** Held until the transaction ends, so the attempt is taken, and each message is paid for, one at a time. */
const lockTest = (tx: AppDatabase) => tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [RESERVED]);

/** What a reminder button acts on: its question or its reminder. Both ids are random. */
const subjectOf = (button?: string) => /^rt:(?:due:[a-z]+:)?([^:]+):\d+$/.exec((button ?? "").trim())?.[1];
/** The ids of the buttons or rows on a message. */
function buttonsOf({ interactive: shown }: WhatsAppOutboundMessage) {
  return shown?.type === "button" ? shown.buttons.map(({ id }) => id)
    : shown?.type === "list" ? shown.sections.flatMap(({ rows }) => rows.map(({ id }) => id)) : [];
}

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
 * The recorded price of one service message as if charged: in kobo, and in US cents with the tax reserve added. Null
 * without a verified price and exchange rate, or when this many more would take the test past its cap.
 */
export async function ownerTestPrice(tx: AppDatabase, phone: string, at: Date, messages: number) {
  const minor = await estimateNotificationCost(tx, { provider: "meta", phone, category: "service", occurredAt: at });
  const usd = await findCostFx(tx, "USD", at);
  const rate = await findCostRate(tx, { provider: "meta", product: "whatsapp", operation: "send", market: "NG", category: "service", unit: "message" }, at);
  if (minor === null || usd?.confidence !== "verified" || rate?.confidence !== "verified") return null;
  const cents = minor / Number(usd.ngn_minor_per_minor) * (1 + TAX_RESERVE);
  const spent = await tx.queryOne<{ cents: string }>(
    "SELECT coalesce(sum((after_snapshot::jsonb ->> 'cents')::numeric), 0) AS cents FROM audit_logs WHERE entity_type = $1 AND action = $2", [REMINDER_TEST, SPENT]);
  return Number(spent!.cents) + messages * cents <= CAP_CENTS ? { minor, cents } : null;
}

/** Whether a reminder due then could still be sent, for the words of Neo's question and its "saved" reply. It proves nothing. */
export async function ownerTestOpen(tx: AppDatabase, test: OwnerTest, due: Date) {
  const running = await readTest(tx);
  const last = running ? running.end - SPARE_MS : Date.now() + DUE_MS;
  return due.getTime() <= last && !(running && isOver(running)) && await attemptUntaken(tx)
    && await ownerTestPrice(tx, test.recipient, due, MESSAGES - (running?.sent.length ?? 0)) !== null;
}

/**
 * The price of sending this reminder now in kobo, or null when anything is missing. Everything the test may still send
 * must fit. The reminder must be the one-time one this test began with, due now and unchanged since its owner asked for it
 * in one signed message and tapped "Confirm reminder" on Neo's question in a later one, both to this number inside 24 hours.
 */
export async function ownerReminderPrice(tx: AppDatabase, owner: OwnerTest, intents: readonly NotificationIntent[], at: Date) {
  const test = await readTest(tx);
  if (!test || isOver(test, at.getTime()) || test.phone !== owner.recipient) return null;
  const price = await ownerTestPrice(tx, owner.recipient, at, MESSAGES - test.sent.length);
  return price && await proved(tx, owner, test, intents, at) ? price.minor : null;
}

/**
 * When the proof runs out, or undefined without one: too late for the reminder, or 24 hours after either message. Given
 * the attempt about to leave, its state, waiting messages and pauses are read in the same statement.
 */
async function proved(tx: AppDatabase, test: OwnerTest, { question, request }: Test, intents: readonly NotificationIntent[], now: Date, leaving?: string) {
  const [intent] = intents;
  if (intents.length !== 1 || intent?.eventType !== "reminder" || !intent.taskId || intent.routeId !== test.routeId) return;
  // The time is the provider's own: a message stored without one is not proof of the 24 hours.
  const signed = (event: string) => `${event}.provider = 'meta' AND ${event}.event_type = 'whatsapp_message' AND ${event}.domain = 'commerce'
    AND ${event}.tenant_id = t.origin_tenant_id AND ${event}.conversation_key = r.route_id || ':' || u.phone_number
    AND ${event}.payload_json::jsonb #>> '{channelAddress,businessAccountId}' = $5
    AND ${event}.payload_json::jsonb #>> '{channelAddress,phoneNumberId}' = $6 AND ${event}.privacy_erased_at IS NULL
    AND ${event}.payload_json::jsonb ->> 'occurredAt' = ${event}.occurred_at
    AND ${event}.occurred_at::timestamptz > $7::timestamptz - interval '24 hours' AND ${event}.occurred_at::timestamptz <= $7::timestamptz`;
  const proof = await tx.queryOne<{ until: Date }>(
    `SELECT least(o.due_at + $15 * interval '1 millisecond', asked.occurred_at::timestamptz + interval '24 hours',
       confirmed.occurred_at::timestamptz + interval '24 hours') AS until
     FROM neo_reminders r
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
       -- Words can be typed before the question arrives. Its button cannot be tapped before that.
       AND confirmed.payload_json::jsonb ->> 'messageType' = 'interactive' AND confirmed.payload_json::jsonb ->> 'body' = 'rt:' || c.id || ':0'
     JOIN neo_notification_permissions p ON p.participant_id = u.id AND p.scope = 'purpose' AND p.scope_key = 'task_updates' AND p.granted
     WHERE c.id = $13 AND asked.id = $14 AND r.task_id = $1 AND r.participant_id = $2 AND r.route_id = $4 AND r.snoozed_from IS NULL AND r.done_at IS NULL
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
      intent.deduplicationKey, new Date(now.getTime() - LATEST_MS).toISOString(), intent.data.text, intent.data.version, leaving ?? null,
      question, request, LATEST_MS]);
  return proof && new Date(proof.until).getTime();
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
  const test = await readTest(tx);
  if (!test || isOver(test) || test.phone !== recipient || has(test, "reminder")) return false;
  const price = await ownerTestPrice(tx, recipient, new Date(), MESSAGES - test.sent.length);
  if (!price || price.minor > item.minor) return false;
  await record(tx, SPENT, REMINDER_TEST, context.commandId, { step: "reminder" satisfies Step, cents: price.cents, task: test.task });
  // Last, so nothing slow stands between reading the person's permission, then the clock, and the send.
  const until = await proved(tx, { recipient, routeId: address.routeId, accountId: address.businessAccountId, addressId: address.phoneNumberId },
    test, [item.intent], new Date(), context.commandId);
  return until !== undefined && Date.now() < Math.min(until, test.end - SPARE_MS);
}

/**
 * The incoming message a queued one answers. A registration reply keeps it in its payload, a Homes photo follows the
 * message that confirmed the interest, and every other reply keeps it in its key. With sign-in replies, which are not
 * queued, these are all the answers staging sends without a certification (provider-certification.ts).
 */
const ANSWERS = `CASE WHEN o.domain = 'neo-registration' THEN o.canonical_payload_json::jsonb ->> 'sourceId'
  WHEN o.idempotency_key LIKE 'homes-match-media:%' THEN (
    SELECT c.confirmation_event_id FROM homes_interests h JOIN platform_pending_confirmations c ON c.tenant_id = h.tenant_id
      AND c.domain = 'homes' AND c.action_type = 'express_interest' AND c.subject_id = h.id AND c.status = 'completed'
    WHERE h.tenant_id = o.tenant_id AND h.match_id = o.canonical_payload_json::jsonb ->> 'matchId'
      AND h.seeker_participant_id = o.canonical_payload_json::jsonb ->> 'seekerParticipantId' ORDER BY c.created_at LIMIT 1)
  ELSE split_part(o.idempotency_key, ':', 1) END`;

type Said = Pick<Partial<WhatsAppInboundWebhookEvent>, "eventId" | "body" | "messageType" | "quotedMessageId" | "occurredAt">;
/** An incoming message. `at` is when WhatsApp received it, which can be long before it was stored here. */
type Asked = { id?: string; at: number; said: Said; route?: string; erased?: boolean };
type Answer = { queued?: number; /** Its person was erased after it was queued. */ erased?: boolean; registration?: boolean; asked?: Asked };
const earliest = (row: { created_at: string; occurred_at: string }) => Math.min(Date.parse(row.created_at), Date.parse(row.occurred_at));

/** The message being answered. A sign-in reply is not queued, so its sender says what it answers. */
async function answered(tx: AppDatabase, message: WhatsAppOutboundMessage): Promise<Answer> {
  const context = message.commandContext;
  const route = message.channelAddress?.routeId;
  const command = context && await tx.queryOne<{ answers: string | null; created_at: string; erased: boolean; registration: boolean }>(
    `SELECT ${ANSWERS} AS answers, o.created_at, o.domain = 'neo-registration' AS registration, o.canonical_payload_json = '{}' AS erased FROM outbox_commands o WHERE o.id = $1`, [context.commandId]);
  if (!command) {
    const said = context?.inReplyTo;
    return said ? { asked: { at: said.occurredAt ? Date.parse(said.occurredAt) : Date.now(), said, route } } : {};
  }
  const { erased, registration } = command;
  const queued = Date.parse(command.created_at);
  const row = await tx.queryOne<{ id: string; created_at: string; occurred_at: string; erased: boolean; payload: string; event: string }>(
    `SELECT id, created_at, occurred_at, payload_json = '{}' AS erased, payload_json AS payload, provider_event_id AS event
     FROM inbox_events WHERE id = $1`, [command.answers]);
  if (!row) return { queued, erased, registration };
  // Read here and not in SQL: the database refuses some text that people can send.
  const said = JSON.parse(row.payload) as Said;
  return { queued, erased, registration, asked: { id: row.id, at: earliest(row), said, route: routeOf(row.event, said) ?? route, erased: row.erased } };
}
const routeOf = (event: string, { eventId }: Said) => eventId && event.endsWith(":" + eventId) ? event.slice(0, -eventId.length - 1) : undefined;

/**
 * Whether an incoming message taps a button of the test, or quotes a message of it, on any number. Each is an exact id.
 * A quote that fits nothing on record counts too while the id of a test message is unknown, when `known` says whose
 * test it is. Without that, nobody can be told apart by it.
 *
 * WhatsApp also names the message a tapped button sits on. The test's own messages carry only reminder buttons, so any
 * other button belongs to its last reply, such as the one that confirms a deletion request. That tap is a new request.
 */
async function pointsAtTest(tx: AppDatabase, test: Test, { said, route }: Asked, known: boolean) {
  const subject = subjectOf(said.body);
  if (subject && (subject === test.question || subject === test.task)) return true;
  const quoted = said.quotedMessageId;
  if (!quoted || said.messageType === "interactive" && !subject) return false;
  if (test.sent.some(({ reference }) => reference === quoted)) return true;
  const heard = await tx.queryOne<{ created_at: string; occurred_at: string; erased: boolean }>(
    "SELECT created_at, occurred_at, payload_json = '{}' AS erased FROM inbox_events WHERE provider_event_id = $1 AND event_type = 'whatsapp_message'", [`${route}:${quoted}`]);
  if (heard) return (known || heard.erased) && during(test, earliest(heard));
  return known && test.sent.some(({ reference }) => !reference) && !await tx.queryOne(
    `SELECT 1 FROM outbox_commands WHERE provider_reference = $1 UNION ALL
     SELECT 1 FROM neo_notification_attempts WHERE provider_reference = $1 LIMIT 1`, [quoted]);
}
const during = (test: Test, at: number) => at >= test.askedAt && at <= test.end;

/** What is left of the test after it ended: an answer to a message sent during it, or to one that points at it. */
const leftOver = async (tx: AppDatabase, test: Test, asked: Asked, known: boolean) =>
  (known || asked.erased) && during(test, asked.at) || await pointsAtTest(tx, test, asked, known);

/**
 * The question that starts the test: Neo's own question, never a copy, about a new one-time reminder due within minutes,
 * in answer to the message that asked for it. Anything else the person sends or is sent before it is no part of the test.
 */
async function startsTest(tx: AppDatabase, message: WhatsAppOutboundMessage, { asked }: Answer, phone: string, now: Date) {
  const address = message.channelAddress;
  const question = subjectOf(buttonsOf(message)[0]);
  if (!asked?.id || !question || !address || message.messageType !== "interactive"
    || !isDeepStrictEqual(buttonsOf(message), [0, 1, 2].map((option) => `rt:${question}:${option}`))) return;
  return await tx.queryOne<{ question: string }>(
    `SELECT c.id AS question FROM platform_pending_confirmations c JOIN users u ON u.id = c.actor_id AND u.phone_number = $3 AND u.identity_state = 'active'
     JOIN inbox_events i ON i.id = $2 AND i.provider = 'meta' AND i.event_type = 'whatsapp_message' AND i.domain = 'commerce' AND i.privacy_erased_at IS NULL
       AND i.conversation_key = c.subject_id || ':' || $3 AND i.provider_event_id = c.subject_id || ':' || substr(c.idempotency_key, length(c.session_id) + 2)
       AND i.payload_json::jsonb #>> '{channelAddress,businessAccountId}' = $5 AND i.payload_json::jsonb #>> '{channelAddress,phoneNumberId}' = $6
     JOIN outbox_commands o ON o.id = $7 AND o.idempotency_key = i.id || ':whatsapp_response:0'
     WHERE c.id = $1 AND c.domain = 'reminder-chat' AND c.status = 'awaiting_confirmation' AND c.subject_id = $4
       AND c.canonical_payload_json::jsonb -> 'target' IS NULL AND c.canonical_payload_json::jsonb #>> '{when,kind}' = 'once'
       AND (c.canonical_payload_json::jsonb #>> '{when,at}')::timestamptz BETWEEN $8::timestamptz AND $9::timestamptz
       AND NOT EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id = u.id AND opted_out)`,
    [question, asked.id, phone, address.routeId, address.businessAccountId, address.phoneNumberId, message.commandContext!.commandId,
      now.toISOString(), new Date(now.getTime() + DUE_MS).toISOString()]);
}

/**
 * A message to the person in the test, or to the one it may start with. Until the question leaves and once the test is
 * over the usual rules decide, except for what is left of it, which is refused. In between, a tap on the question gets one
 * plain reply. So does the next thing the person does, whatever it is, and that ends the test: nobody is kept waiting for
 * it. No reply carries reminder buttons, so nothing new can grow out of the test. A reply from a registration number never
 * leaves during it: that number keeps nothing about what a message quotes, so a quote of it could not be known later.
 */
async function decide(tx: AppDatabase, test: Test | undefined, message: WhatsAppOutboundMessage, phone: string): Promise<"refused" | "other"> {
  const id = message.commandContext?.commandId;
  const answer = await answered(tx, message);
  const { asked } = answer;
  // Room is kept for what each step still needs: all four to begin, the last reply after "saved", and then nothing.
  const pay = async (step: Exclude<Step, "reminder">, kept?: object) => {
    const price = await ownerTestPrice(tx, phone, new Date(), { question: MESSAGES, saved: 2, last: 1 }[step]);
    if (price) await record(tx, SPENT, REMINDER_TEST, id!, { step, cents: price.cents, ...kept });
    return !!price;
  };
  if (!test) {
    const started = id && await ownerTestUnstarted(tx) ? await startsTest(tx, message, answer, phone, new Date()) : undefined;
    // Without a price the reminder is not promised and no test begins.
    if (started) await pay("question", { request: asked!.id, question: started.question });
    return "other";
  }
  if (!id || answer.erased) return "refused";
  // A notice answers nothing, so it is no part of the test. It still needs its own certification.
  if (!asked) return answer.queued === undefined ? "refused" : "other";
  if (isOver(test)) return await leftOver(tx, test, asked, true) || !asked.said.occurredAt ? "refused" : "other";
  if (asked.at < test.askedAt) return "other";
  if (asked.id === test.request || test.sent.some((line) => line.id === id)) return "refused";
  const plain = message.messageType !== "template" && !message.template && !buttonsOf(message).some((button) => button.startsWith("rt:"));
  const tapped = subjectOf(asked.said.body) === test.question;
  if (tapped && plain && !has(test, "saved")) return await pay("saved") ? "other" : "refused";
  // "Confirm reminder" again changes nothing. "Cancel" after it is a wish to stop, so it ends the test like anything else.
  if (tapped && has(test, "saved") && asked.said.body!.trim().endsWith(":0")) return "refused";
  const paid = plain && !answer.registration && await pay("last");
  await close(tx, test);
  return paid ? "other" : "refused";
}

const close = async (tx: AppDatabase, test: Test) => {
  if (!test.closed) await record(tx, OVER, REMINDER_TEST, test.question, {});
};

/**
 * A message that reached a staging number, before anything acts on it. "drop" when it is left over from a test that ended:
 * sent during it, or a tap or quote of it. Nothing acts on it and nothing is answered. STOP was already applied when it
 * arrived. Questions about reminders still open from the test are closed first, so later words cannot settle on one.
 * `cancel` is the test's reminder, when this message means it will never be sent.
 */
export async function ownerTestIntake(db: AppDatabase, event: { id: string; eventType: string; providerEventId: string; occurredAt: string; createdAt: string; payload: unknown },
  named: string | null): Promise<{ drop?: boolean; cancel?: string }> {
  if (event.eventType !== "whatsapp_message") return {};
  const seen = await readTest(db);
  if (!seen) return {};
  const said = event.payload as Said & { fromPhoneNumber?: string };
  const owner = await ownerOf(db, seen, named);
  const theirs = !!owner && !!said.fromPhoneNumber && canonicalParticipantPhoneKeyOf(said.fromPhoneNumber) === owner;
  if (seen.phone && !theirs) return {};
  // "Confirm reminder" and the request itself are how a reminder gets sent. Anything else before it went ends the test.
  const going = event.id === seen.request || subjectOf(said.body) === seen.question && said.body!.trim().endsWith(":0");
  const cancel = seen.phone && seen.task && !has(seen, "reminder") && (isOver(seen) || !going) ? seen.task : undefined;
  if (!isOver(seen)) return { cancel };
  return await db.transaction(async (tx) => {
    await lockTest(tx);
    const test = (await readTest(tx))!;
    await close(tx, test);
    if (test.phone) await tx.execute(
      `UPDATE platform_pending_confirmations c SET status = 'cancelled', updated_at = $2 FROM users u, inbox_events i
       WHERE c.domain = 'reminder-chat' AND c.status = 'awaiting_confirmation' AND u.id = c.actor_id AND u.phone_number = $1
         AND i.provider_event_id = c.subject_id || ':' || substr(c.idempotency_key, length(c.session_id) + 2)
         AND i.occurred_at::timestamptz >= $3::timestamptz AND i.occurred_at::timestamptz <= $4::timestamptz`,
      [test.phone, new Date().toISOString(), new Date(test.askedAt).toISOString(), new Date(test.end).toISOString()]);
    return { cancel, drop: await leftOver(tx, test, { at: earliest({ created_at: event.createdAt, occurred_at: event.occurredAt }), said,
      route: routeOf(event.providerEventId, said) }, theirs) };
  });
}

/**
 * The send guard's question, asked once for each try at sending. "reminder": the one reminder, allowed in place of
 * certification. "refused": it must not leave, whatever else would allow it. "other": the usual rules decide. `named` is
 * the number the setting names, or null when it is empty. Every staging number asks. The test's person is the one who
 * asked for its reminder. When nobody can say who that was, only an exact id does, for that one message. `ahead` is set when
 * the message would be sent later than this: the reminder is refused then, because permission can change in between. `apart`
 * runs the payment outside any transaction the sender holds, because it must be on record before the message leaves.
 */
export async function ownerTestDecision(db: AppDatabase, message: WhatsAppOutboundMessage, named: string | null,
  { apart = (work) => work(), ahead = false }: { apart?: <T>(work: () => Promise<T>) => Promise<T>; ahead?: boolean } = {}): Promise<"reminder" | "refused" | "other"> {
  const phone = canonicalParticipantPhoneKeyOf(message.toPhoneNumber);
  const id = message.commandContext?.commandId;
  const reminder = id && await db.queryOne(
    `SELECT 1 FROM audit_logs WHERE action = $2 AND entity_id = $1 UNION ALL
     SELECT 1 FROM neo_notification_attempts a JOIN neo_notification_intents i ON i.delivery_id = a.delivery_id
     WHERE a.id = $1 AND i.intent ->> 'eventType' = 'reminder' LIMIT 1`, [id, RESERVED]);
  if (reminder && ahead) return "refused";
  if (!reminder) {
    const test = await readTest(db);
    const owner = test ? await ownerOf(db, test, named) : named;
    if (test && !test.phone && phone !== owner) {
      const { queued, erased, asked } = await answered(db, message);
      return erased && queued !== undefined && during(test, queued) || asked && await leftOver(db, test, asked, false) ? "refused" : "other";
    }
    if (!phone || phone !== owner) return "other";
  }
  return await apart(() => db.transaction(async (tx) => {
    await lockTest(tx);
    if (reminder) return named && await payForReminder(tx, message, named) ? "reminder" : "refused";
    return await decide(tx, await readTest(tx), message, phone!);
  }, { requireTopLevel: true }));
}
