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
/**
 * Room kept for tax on top of Meta's list price, for each message. Meta's pricing page does not say whether tax is added
 * or at what rate, so this is a reserve and not a tax rate: more than the highest standard VAT anywhere (27%, Hungary).
 */
const TAX_RESERVE = 0.3;
/** The test ends by itself this long after its first message. Ordinary replies then follow the usual rules again. */
const TEST_MS = 60 * 60_000;
/** What the reminder needs room for: itself, and Neo's reply when a button on it is tapped. */
const REMINDER_AND_ANSWER = 2;
/** A reminder found due later than this is not sent. */
const LATEST_MS = 10 * 60_000;
const RESERVED = "notification.reminder_reserved";
/** One line for each message allowed to leave, with what it cost then. Lines are only added and name nobody. */
const SPENT = "notification.reminder_test_sent";
/** One line for each message of the test that was refused. It costs nothing, but it starts the clock and marks what it answered. */
const HELD = "notification.reminder_test_held";
/** A request is stored shortly before Neo's first reply to it, which starts the clock. */
const BEFORE_MS = 10 * 60_000;
/** How long a reminder question stays open (task-conversation.ts). */
const QUESTION_MS = 15 * 60_000;
/** The one request that is ordinary once the test is over, even when the test's reminder is on the list. */
const SHOW_REMINDERS = /^(?:(?:show|list|view)(?: me)? )?(?:my )?reminders[.?!]*$/i;
/** Asks about the reminder being set up, which is looked up, so the words alone decide nothing (task-conversation.ts). */
const PENDING = /^(?:show )?pending reminders?$/;
/** Asks for a new reminder, so it is not about one already there. */
const NEW_REMINDER = /^(?:(?:please|abeg) )?(?:can you (?:please )?)?(?:remind me\b|new reminder\b|(?:set|create|add|make)(?: me)?(?: up)? (?:a|an|another|one more)\b)/;

export type OwnerTest = { recipient: string; routeId: string; accountId: string; addressId: string };

/** When the test began, with its first message, sent or refused, so a missing price cannot keep it from ending. */
async function testStart(tx: AppDatabase) {
  const first = await tx.queryOne<{ at: string | null }>("SELECT min(created_at) AS at FROM audit_logs WHERE action IN ($1, $2)", [SPENT, HELD]);
  return first?.at ? Date.parse(first.at) : undefined;
}

async function testEnd(tx: AppDatabase) {
  const start = await testStart(tx);
  return start === undefined ? undefined : new Date(start + TEST_MS);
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

const bare = (text: string) => text.trim().replace(/[.?!]+$/, "").toLowerCase();

/** What a reminder button acts on: its question or its reminder. Both ids are random. */
const subjectOf = (button: string) => /^rt:(?:due:[a-z]+:)?([^:]+):\d+$/.exec(button)?.[1];
/** What the reminder buttons on this message act on. Kept on record, because a question can be deleted. */
function subjects({ interactive: shown }: WhatsAppOutboundMessage) {
  const ids = shown?.type === "button" ? shown.buttons : shown?.type === "list" ? shown.sections.flatMap(({ rows }) => rows) : [];
  return [...new Set(ids.flatMap(({ id }) => subjectOf(id) ?? []))];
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
 * without a price or exchange rate, or when this many more would take the test past its cap.
 */
export async function ownerTestPrice(tx: AppDatabase, phone: string, at: Date, messages: number) {
  const minor = await estimateNotificationCost(tx, { provider: "meta", phone, category: "service", occurredAt: at });
  const usd = await findCostFx(tx, "USD", at);
  if (minor === null || !usd) return null;
  const cents = minor / Number(usd.ngn_minor_per_minor) * (1 + TAX_RESERVE);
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
 * exact words and that time in a later one, both to this number inside 24 hours. The request must be from this test, and
 * the confirmation must follow Neo's paid reply to it, so a reminder set up before the test is never the one sent, not
 * even when an old reply is sent again during it.
 */
export async function ownerReminderPrice(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], at: Date) {
  const end = await testEnd(tx);
  const price = end && at < end ? await ownerTestPrice(tx, test.recipient, at, REMINDER_AND_ANSWER) : null;
  return price && await proved(tx, test, intents, at) ? price.minor : null;
}

/** Given the attempt about to leave, its state, waiting messages and pauses are read in the same statement. */
async function proved(tx: AppDatabase, test: OwnerTest, intents: readonly NotificationIntent[], now: Date, leaving?: string) {
  const [intent] = intents;
  const start = await testStart(tx);
  if (start === undefined || intents.length !== 1 || intent?.eventType !== "reminder" || !intent.taskId || intent.routeId !== test.routeId) return false;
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
     JOIN audit_logs counted ON counted.action = '${SPENT}' AND counted.entity_id = review.id AND counted.created_at <= confirmed.created_at
       AND asked.created_at >= $13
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
      intent.deduplicationKey, new Date(now.getTime() - LATEST_MS).toISOString(), intent.data.text, intent.data.version, leaving ?? null,
      new Date(start - BEFORE_MS).toISOString()]);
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
  await record(tx, SPENT, "neo_notification_attempt", context.commandId, { cents: price.cents, about: subjects(message) });
  // Last, so nothing slow stands between reading the person's permission and the send.
  return await proved(tx, { recipient, routeId: address.routeId, accountId: address.businessAccountId, addressId: address.phoneNumberId },
    [item.intent], new Date(), context.commandId);
}

type Mark = { action: string; at: string; reference: string | null; answers: string | null; about: string[]; event: string | null; conversation: string | null };
/** The incoming message a queued one answers. A registration reply keeps it in its payload, every other in its key. */
const ANSWERS = `CASE WHEN o.domain = 'neo-registration' THEN o.canonical_payload_json::jsonb ->> 'sourceId' ELSE split_part(o.idempotency_key, ':', 1) END`;
/**
 * Every message of the test, sent or refused, with the incoming message it answered and what its buttons act on. Those
 * are random ids on the audit line itself, so they are still there after a question is deleted or the person erased.
 */
const testMarks = (tx: AppDatabase) => tx.query<Mark>(
  `SELECT l.action, l.created_at AS at, coalesce(o.provider_reference, a.provider_reference) AS reference, l.kept ->> 'answers' AS answers,
     coalesce(l.kept -> 'about', '[]'::jsonb) AS about, i.provider_event_id AS event, CASE WHEN i.payload_json <> '{}' THEN i.conversation_key END AS conversation
   FROM (SELECT *, after_snapshot::jsonb AS kept FROM audit_logs WHERE action IN ($1, $2)) l
   LEFT JOIN outbox_commands o ON o.id = l.entity_id LEFT JOIN neo_notification_attempts a ON a.id = l.entity_id
   LEFT JOIN inbox_events i ON i.id = l.kept ->> 'answers'`, [SPENT, HELD]);

type Said = { eventId?: string; body?: string; quotedMessageId?: string; occurredAt?: string };
/** An incoming message. `at` is when WhatsApp received it, which can be long before it was stored here. */
type Asked = { at: number; said: Said; payload: string; route: string; event?: string; conversation?: string; erased?: boolean };
const earliest = (row: { created_at: string; occurred_at: string }) => Math.min(Date.parse(row.created_at), Date.parse(row.occurred_at));

/** The message being answered. A sign-in reply is not queued, so its sender says what it answers. */
async function answered(tx: AppDatabase, message: WhatsAppOutboundMessage) {
  const context = message.commandContext;
  const route = message.channelAddress?.routeId ? message.channelAddress.routeId + ":" : "";
  const command = context && await tx.queryOne<{ answers: string | null; created_at: string }>(
    `SELECT ${ANSWERS} AS answers, o.created_at FROM outbox_commands o WHERE o.id = $1`, [context.commandId]);
  if (!command) {
    const said: Said | undefined = context?.inReplyTo;
    return { asked: said && { at: said.occurredAt ? Date.parse(said.occurredAt) : Date.now(), said, payload: "", route } as Asked };
  }
  const row = await tx.queryOne<{ id: string; created_at: string; occurred_at: string; erased: boolean; payload: string; event: string; conversation: string }>(
    `SELECT id, created_at, occurred_at, payload_json = '{}' AS erased, payload_json AS payload, provider_event_id AS event, conversation_key AS conversation
     FROM inbox_events WHERE id = $1`, [command.answers]);
  if (!row) return { queued: command.created_at };
  // Read here and not in SQL: the database refuses some text that people can send.
  const said = JSON.parse(row.payload) as Said;
  const { payload, event, conversation, erased } = row;
  return { queued: command.created_at, answers: row.id, asked: { at: earliest(row), said, payload, event, conversation, erased,
    route: said.eventId && event.endsWith(said.eventId) ? event.slice(0, -said.eventId.length) : route } as Asked };
}

/**
 * Whether a message points at the test by an id on record: a button of one of its messages, or a quote of one, or of
 * what the person wrote in it. This needs nobody's number, so it holds after the person is erased and the setting
 * emptied. Once nobody can be told from the records, a button or quote that leads nowhere counts for anyone.
 */
async function touchesTest(tx: AppDatabase, asked: Asked, marks: Mark[], end: Date, person: boolean) {
  const subject = subjectOf((asked.said.body ?? "").trim());
  if (subject && marks.some(({ about }) => about.includes(subject))) return true;
  const nobody = !marks.some((mark) => mark.conversation && Date.parse(mark.at) < end.getTime());
  if (subject && nobody && !await tx.queryOne("SELECT 1 FROM platform_pending_confirmations WHERE id = $1 UNION ALL SELECT 1 FROM neo_tasks WHERE id = $1", [subject])) return true;

  const quoted = asked.said.quotedMessageId;
  if (!quoted) return false;
  if (marks.some(({ reference }) => reference === quoted)) return true;
  const heard = await tx.queryOne<{ id: string; created_at: string; occurred_at: string; erased: boolean; conversation: string }>(
    `SELECT id, created_at, occurred_at, payload_json = '{}' AS erased, conversation_key AS conversation FROM inbox_events
     WHERE provider_event_id = $1 AND event_type = 'whatsapp_message'`, [asked.route + quoted]);
  if (heard) {
    const during = earliest(heard) < end.getTime() && earliest(heard) >= end.getTime() - TEST_MS - BEFORE_MS;
    return marks.some(({ answers }) => answers === heard.id) || during && (heard.erased ? nobody || person : person);
  }
  // It may be the message of the test whose id never came back, or was erased.
  return (person || nobody) && marks.some((mark) => mark.action === SPENT && !mark.reference) && !await tx.queryOne(
    `SELECT 1 FROM outbox_commands WHERE provider_reference = $1 UNION ALL
     SELECT 1 FROM neo_notification_attempts WHERE provider_reference = $1 LIMIT 1`, [quoted]);
}

type Option = { title?: string; target?: { reminderId?: string } };
type Question = { id: string; event: string; answered: string | null; draft: string; open: boolean; expires_at: string; created_at: string; updated_at: string };

/**
 * Whether a message leaving to the person after the test ended still belongs to it. It does when it was queued during
 * the test, or answers a message that WhatsApp received during the test or that touches the test: by an id on record, by
 * a button or typed option of one of its questions, by anything else said while such a question is open, or by speaking
 * of "the reminder" while the test's is their newest. A question belongs to the test when it was asked during it,
 * concerns its reminder, or came out of a message that belonged. What cannot be told apart counts. Asking afresh for the
 * list of reminders does not, and neither does a reminder being set up that is not the test's.
 */
async function belongsToTest(tx: AppDatabase, { queued, asked }: Awaited<ReturnType<typeof answered>>, phone: string, marks: Mark[], end: Date) {
  const during = (at: string) => Date.parse(at) < end.getTime();
  if (queued && during(queued)) return true;
  if (!asked) return false;
  // Without WhatsApp's own time a message cannot be shown to be fresh.
  if (asked.at < end.getTime() || asked.erased || !asked.said.occurredAt) return true;
  if (await touchesTest(tx, asked, marks, end, true)) return true;
  const body = (asked.said.body ?? "").trim();
  if (!asked.said.quotedMessageId && SHOW_REMINDERS.test(body)) return false;

  const begun = new Date(end.getTime() - TEST_MS - BEFORE_MS).toISOString();
  const reminders = await tx.query<{ id: string; made: boolean }>(
    `SELECT r.task_id AS id, r.created_at >= $2::text::timestamptz AND r.created_at < $3::text::timestamptz AS made
     FROM neo_reminders r JOIN users u ON u.id = r.participant_id WHERE u.phone_number = $1 ORDER BY r.created_at DESC`, [phone, begun, end.toISOString()]);
  const made = reminders.filter((reminder) => reminder.made).map((reminder) => reminder.id);
  const concerns = (text: string) => made.some((task) => text.includes(task));
  if (concerns(asked.payload)) return true;

  const typed = !body.startsWith("rt:");
  const words = bare(body);
  // This deletes the question it answers, so only the message that asked it is left to go by.
  if (words === "forget this" && marks.some((mark) => Date.parse(mark.at) > asked.at - QUESTION_MS)) return true;

  const questions = (await tx.query<Question>(
    `SELECT p.id, p.subject_id || ':' || substr(p.idempotency_key, length(p.session_id) + 2) AS event,
       p.subject_id || ':' || p.confirmation_event_id AS answered, p.canonical_payload_json AS draft,
       p.status = 'awaiting_confirmation' AS open, p.expires_at, p.created_at, p.updated_at
     FROM platform_pending_confirmations p JOIN users u ON u.id = p.actor_id WHERE p.domain = 'reminder-chat' AND u.phone_number = $1`, [phone]))
    .map((question) => {
      const { options = [], page, text } = JSON.parse(question.draft) as { options?: Option[]; page?: number; text?: string };
      const ours = Date.parse(question.created_at) >= Date.parse(begun) && during(question.created_at)
        || marks.some((mark) => mark.event === question.event);
      const its = (option?: Option) => !!option?.target?.reminderId && made.includes(option.target.reminderId);
      // A list is about the test when the test's reminder is all there is on it. Otherwise only that row is.
      const about = ours || (page === undefined ? concerns(question.draft) : page === 0 && options.every(its));
      // Words that fit no row of a list are no answer to it.
      return { ...question, text: text && bare(text), options, ours, about, chosen: (option?: Option) => page === undefined ? about : !!option && (ours || its(option)) };
    });
  // Words that ask for another reminder and say what it is for begin something new, even while a question of the test is open.
  const led = questions.find((question) => question.event === asked.event);
  if (typed && led?.text && !led.about && NEW_REMINDER.test(words) && words.includes(led.text)
    && !questions.some((question) => question.about && question.text === led.text)) return false;
  if (questions.some((question) => {
    if (question.event === asked.event || question.answered === asked.event) return question.about;
    if (body.startsWith(`rt:${question.id}:`)) return question.ours || question.chosen(question.options[Number(body.split(":")[2])]);
    const live = Date.parse(question.expires_at) > asked.at && (question.open || Date.parse(question.updated_at) >= asked.at);
    return typed && live && question.chosen(question.options.find((option) => option.title?.toLowerCase() === words));
  })) return true;
  // What the words led to decides before the words do. With nothing to look up, "the reminder" is the newest one.
  return typed && !!reminders[0]?.made && /\breminders?\b/.test(words) && !PENDING.test(words) && !NEW_REMINDER.test(words) && !led;
}

/**
 * Pays for any other message of the test: one line for each try, written and committed before the message can leave
 * and never taken back. A template has another price, and during the test a message no command names cannot be traced,
 * so neither leaves. Once the test is over, only what still belongs to it is paid for here. A refusal is recorded too.
 */
async function payForMessage(tx: AppDatabase, message: WhatsAppOutboundMessage, recipient: string, person: boolean) {
  const id = message.commandContext?.commandId;
  const answer = await answered(tx, message);
  const end = await testEnd(tx);
  if (end && person && new Date() >= end && !(id && await belongsToTest(tx, answer, recipient, await testMarks(tx), end))) return true;
  const price = id && message.messageType !== "template" && !message.template
    ? await ownerTestPrice(tx, recipient, new Date(), 1) : null;
  await record(tx, price ? SPENT : HELD, "outbox_command", id ?? "untraced",
    { ...price && { cents: price.cents }, answers: answer.answers, about: subjects(message) });
  return !!price;
}

/**
 * Whether the test holds this message: it is to the person, known by the setting or, once begun, by the records even
 * when the setting is emptied or names somebody else. Or it answers something that points at the test by an id.
 */
async function heldBy(db: AppDatabase, message: WhatsAppOutboundMessage, phone: string, named: string | null) {
  if (phone === named) return "person";
  const marks = await testMarks(db);
  const end = marks.length && await testEnd(db);
  if (!end) return;
  if (marks.some((mark) => mark.conversation?.endsWith(":" + phone) && Date.parse(mark.at) < end.getTime())) return "person";
  const { asked } = await answered(db, message);
  return asked && await touchesTest(db, asked, marks, end, false) ? "touches" : undefined;
}

/**
 * The send guard's question, asked once for each try at sending. "reminder": the one reminder, allowed in place of
 * certification. "refused": it must not leave, whatever else would allow it. "other": not to the person in the test, paid
 * for within the cap, or sent after the test and no part of it, and the usual rules decide. `named` is the number the
 * setting names, or null when it is empty. Every staging number asks, so they share one total. `apart` runs the payment
 * outside any transaction the sender holds, because it must be on record before the message leaves.
 */
export async function ownerTestDecision(db: AppDatabase, message: WhatsAppOutboundMessage, named: string | null,
  apart = <T>(work: () => Promise<T>) => work()): Promise<"reminder" | "refused" | "other"> {
  const phone = canonicalParticipantPhoneKeyOf(message.toPhoneNumber);
  const held = phone ? await heldBy(db, message, phone, named) : undefined;
  const id = message.commandContext?.commandId;
  const reminder = id && await db.queryOne(
    `SELECT 1 FROM audit_logs WHERE action = $2 AND entity_id = $1 UNION ALL
     SELECT 1 FROM neo_notification_attempts a JOIN neo_notification_intents i ON i.delivery_id = a.delivery_id
     WHERE a.id = $1 AND i.intent ->> 'eventType' = 'reminder' LIMIT 1`, [id, RESERVED]);
  if (!held && !reminder) return "other";
  return await apart(() => db.transaction(async (tx) => {
    await lockTest(tx);
    if (reminder) return named && await payForReminder(tx, message, named) ? "reminder" : "refused";
    return await payForMessage(tx, message, phone!, held === "person") ? "other" : "refused";
  }, { requireTopLevel: true }));
}
