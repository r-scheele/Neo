import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { UploadStorageTimeoutError } from "./uploads";
import { insertAuditLogAsync, type AuditActor } from "./audit";
import type { AppDatabase } from "./db";
import { newExecutionTraceId, parentExecutionTraceId, queuedExecutionTraceId, storedExecutionTraceId, withExecutionTrace } from "./request-correlation";

export type InboxEventType = "whatsapp_message" | "whatsapp_status" | "payment_callback" | "payment_adjustment_callback" | "logistics_callback" | "payout_callback";
export type InboxStatus = "pending" | "processing" | "retry" | "completed" | "dead_letter";
export const NEO_NOTIFICATION = "neo_notification" as const;
export const NEO_APPLICATION_MESSAGE = "neo_application_message" as const;
export const NEO_SCHEDULED_COMMAND = "neo_scheduled_action" as const;
export const NEO_TASK_WAKE_COMMAND = "neo_task_wake" as const;
export const NEO_BROWSER_STEP = "neo_browser_step" as const;
export const NEO_PROCEDURE_STEP = "neo_procedure_step" as const;
export const NEO_PROVIDER_CAPABILITY = "neo_provider_capability" as const;
export const DURABLE_DISPATCH_COMMAND_TYPES: readonly string[] = [NEO_PROVIDER_CAPABILITY];
export type OutboxCommandType = typeof NEO_NOTIFICATION | typeof NEO_APPLICATION_MESSAGE | typeof NEO_SCHEDULED_COMMAND | typeof NEO_TASK_WAKE_COMMAND | typeof NEO_BROWSER_STEP | typeof NEO_PROCEDURE_STEP
  | typeof NEO_PROVIDER_CAPABILITY | "whatsapp_send" | "domain_notification" | "payment_initialize" | "payment_refund" | "logistics_quote" | "logistics_book" | "payout_transfer";
export type OutboxStatus = "pending" | "processing" | "retry" | "reconciling" | "completed" | "dead_letter" | "cancelled";
export type DeliveryMode = "direct" | "outbox";

type InboxRow = {
  id: string; tenant_id: string; domain: string; event_contract_version: string; provider: string; event_type: string; provider_event_id: string; conversation_key: string;
  occurred_at: string; provider_sequence: string | null; receipt_order: number; payload_json: string; payload_hash: string;
  status: InboxStatus; attempts: number; max_attempts: number; next_attempt_at: string; trace_id: string; lease_owner: string | null;
  lease_expires_at: string | null; error_type: string | null; error_message: string | null; result_json: string | null;
  completed_at: string | null; outcome: string | null; write_eligible: number; created_at: string; updated_at: string;
};

type OutboxRow = {
  id: string; tenant_id: string; domain: string; command_contract_version: string; command_type: string; aggregate_type: string; aggregate_id: string; action_id: string | null;
  canonical_payload_json: string; idempotency_key: string; ordering_sequence: number; priority?: number; provider: string; status: OutboxStatus;
  attempts: number; max_attempts: number; next_attempt_at: string; lease_owner: string | null; lease_expires_at: string | null;
  provider_reference: string | null; response_json: string | null; reconciliation_status: "none" | "pending" | "succeeded" | "failed";
  error_type: string | null; error_message: string | null; trace_id: string; completed_at: string | null; created_at: string; updated_at: string;
  lease_exhausted?: boolean;
  privacy_erased_at?: string | null;
};

export type InboxEvent<T = unknown, TEventType extends string = InboxEventType> = {
  id: string; tenantId: string; domain: string; eventContractVersion: string; provider: string; eventType: TEventType; providerEventId: string; conversationKey: string;
  occurredAt: string; providerSequence?: string; receiptOrder: number; traceId: string; payload: T; payloadHash: string; status: InboxStatus;
  attempts: number; maxAttempts: number; nextAttemptAt: string; leaseOwner?: string; leaseExpiresAt?: string;
  errorType?: string; errorMessage?: string; result?: unknown; outcome?: string; writeEligible: boolean;
  completedAt?: string; createdAt: string; updatedAt: string;
};

export type OutboxCommand<T = unknown, TCommandType extends string = OutboxCommandType> = {
  id: string; tenantId: string; domain: string; commandContractVersion: string; commandType: TCommandType; aggregateType: string; aggregateId: string; actionId?: string; payload: T;
  idempotencyKey: string; orderingSequence: number; priority: number; provider: string; status: OutboxStatus; attempts: number; maxAttempts: number;
  nextAttemptAt: string; leaseOwner?: string; leaseExpiresAt?: string; providerReference?: string; response?: unknown;
  reconciliationStatus: "none" | "pending" | "succeeded" | "failed"; errorType?: string; errorMessage?: string;
  traceId: string; completedAt?: string; createdAt: string; updatedAt: string;
  expiredFinalClaim?: true;
  privacyErasedAt?: string;
  /** Who the command writes to. Read only when several lanes share a process. */
  recipientPhone?: string;
};

export class TransientProviderError extends Error {
  constructor(message: string) { super(message); this.name = "TransientProviderError"; }
}

export class TemporaryRegistrationRejection extends TransientProviderError {}
/** The match alert certainly did not reach WhatsApp, so another try is safe. */
export class HomesMatchAlertNotSentError extends TransientProviderError {}
/**
 * Kept in the queue entry of a match alert from just before its first send. "started": WhatsApp may have the latest attempt, so nothing
 * may send the alert again. "released": it does not have it. The digests are those of the callback values, oldest first.
 * "receipts" holds the last word about each attempt, by its place in that list. "receipt" is that of an attempt WhatsApp took, which rules
 * out another send, or else of the latest one.
 */
export type HomesMatchAlertSend = {
  homesMatchAlertSend: "started" | "released"; receiptDigests: string[]; refusal?: unknown;
  receipts?: Record<number, HomesMatchAlertReceipt>; receipt?: HomesMatchAlertReceipt;
};
export type HomesMatchAlertReceipt = { status: "sent" | "delivered" | "read" | "failed"; providerReference: string };

export class DurableOutboxPreDispatchError extends Error {
  constructor(readonly code: string, readonly retryable = false) {
    super("Durable dispatch did not start.");
    this.name = "DurableOutboxPreDispatchError";
  }
}

export class ProviderResponseError extends Error {
  constructor(message: string, readonly response: unknown, readonly status?: number) {
    super(message);
    this.name = "ProviderResponseError";
  }
}

export class AmbiguousProviderError extends Error {
  constructor(message: string, readonly providerReference?: string, readonly response?: unknown) {
    super(message);
    this.name = "AmbiguousProviderError";
  }
}

/**
 * A handler that knows its work is not due yet asks the queue to wait instead of
 * treating the early claim as a failed attempt. Retries are not consumed and the
 * command returns to `pending` at `until`.
 */
export class DeferredCommandError extends Error {
  constructor(readonly until: string, message = "Command is not due yet.", readonly response?: unknown) {
    super(message);
    this.name = "DeferredCommandError";
    if (!Number.isFinite(Date.parse(until))) throw new Error("Deferred commands need an ISO instant.");
  }
}

export async function receiveInboxEvent<T, TEventType extends string = InboxEventType>(db: AppDatabase, input: {
  tenantId?: string; domain?: string; eventContractVersion?: string; provider: string; eventType: TEventType; providerEventId: string; conversationKey: string; occurredAt?: string;
  providerSequence?: string; payload: T; payloadHashSource?: string; traceId?: string; now?: string; maxAttempts?: number;
  /** Stores a receipt that needs no work as already completed, so no worker claims it. */
  completed?: { outcome: string; result: unknown };
  /** A row another table keeps for this event, written from `inserted` by the same statement. */
  alongside?: { params: unknown[]; insert: (firstParameter: number) => string };
}): Promise<{ event: InboxEvent<T, TEventType>; duplicate: boolean }> {
  const now = input.now ?? new Date().toISOString();
  const payloadJson = canonicalJson(input.payload);
  const params = [
    input.provider, input.eventType, input.providerEventId, randomUUID(), input.tenantId ?? "neo", input.domain ?? "commerce",
    input.eventContractVersion ?? "neo-commerce-provider-events-v1", input.conversationKey, input.occurredAt ?? now, input.providerSequence ?? null,
    payloadJson, sha256(input.payloadHashSource ?? payloadJson), input.completed ? "completed" : "pending", input.maxAttempts ?? 8, now, newExecutionTraceId(),
    input.completed ? now : null, input.completed?.outcome ?? null, input.completed ? canonicalJson(input.completed.result) : null,
  ];
  // Every receipt takes its number from one row, which stays locked until the commit so that numbers become
  // visible in order. One statement keeps that wait to a single trip and stores all of the receipt or none.
  const store = async () => (await db.query<InboxRow & { stored_before: boolean }>(
    `WITH existing AS (
       SELECT * FROM inbox_events WHERE provider = $1 AND event_type = $2 AND provider_event_id = $3
     ), receipt AS (
       UPDATE queue_sequences SET next_value = next_value + 1
       WHERE name = 'inbox_receipt' AND NOT EXISTS (SELECT 1 FROM existing) RETURNING next_value - 1 AS next
     ), inserted AS (
       INSERT INTO inbox_events (
         provider, event_type, provider_event_id, id, tenant_id, domain, event_contract_version, conversation_key, occurred_at, provider_sequence,
         receipt_order, payload_json, payload_hash, status, attempts, max_attempts, next_attempt_at, trace_id, created_at, updated_at,
         completed_at, outcome, result_json
       ) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, receipt.next, $11, $12, $13, 0, $14, $15, $16, $15, $15, $17, $18, $19 FROM receipt
       RETURNING *
     )${input.alongside ? `, alongside AS (${input.alongside.insert(params.length + 1)})` : ""}
     SELECT *, FALSE AS stored_before FROM inserted UNION ALL SELECT *, TRUE FROM existing`,
    [...params, ...input.alongside?.params ?? []],
  ))[0];
  // A copy that arrived at the same moment can win the unique insert; the second pass reads the stored winner.
  const row = await store().catch((error: unknown) => {
    if (!isUniqueViolation(error)) throw error;
    return store();
  });
  if (!row) throw new Error("Inbox receipt sequence is unavailable.");
  return { event: mapInbox(row) as InboxEvent<T, TEventType>, duplicate: row.stored_before };
}

type OutboxCommandInput<T, TCommandType extends string = OutboxCommandType> = {
  tenantId?: string; domain?: string; commandContractVersion?: string; commandType: TCommandType; aggregateType: string; aggregateId: string; actionId?: string; payload: T;
  idempotencyKey: string; orderingSequence: number; priority?: number; provider: string; traceId?: string; now?: string; maxAttempts?: number; notBefore?: string;
};

export async function enqueueOutboxCommand<T, TCommandType extends string = OutboxCommandType>(db: AppDatabase, input: OutboxCommandInput<T, TCommandType>): Promise<{ command: OutboxCommand<T, TCommandType>; duplicate: boolean }> {
  return await db.transaction(async (transaction) => {
    const existing = await transaction.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE idempotency_key = $1", [input.idempotencyKey]);
    if (existing) return { command: mapOutbox(existing) as OutboxCommand<T, TCommandType>, duplicate: true };
    const now = input.now ?? new Date().toISOString();
    const id = randomUUID();
    await transaction.execute(
      `INSERT INTO outbox_aggregate_sequences (aggregate_type, aggregate_id, next_value)
       VALUES ($1, $2, $3) ON CONFLICT (aggregate_type, aggregate_id) DO NOTHING`,
      [input.aggregateType, input.aggregateId, input.orderingSequence],
    );
    const sequenceRow = await transaction.queryOne<{ next: number }>(
      `UPDATE outbox_aggregate_sequences
       SET next_value = CASE WHEN next_value < $1 THEN $2 ELSE next_value + 1 END
       WHERE aggregate_type = $3 AND aggregate_id = $4 RETURNING next_value - 1 AS next`,
      [input.orderingSequence + 1, input.orderingSequence + 1, input.aggregateType, input.aggregateId],
    );
    if (!sequenceRow) throw new Error("Outbox aggregate sequence is unavailable.");
    const notBefore = input.notBefore ?? now;
    if (!Number.isFinite(Date.parse(notBefore))) throw new Error("Outbox not-before value must be an ISO instant.");
    // A concurrent enqueue of the same key may commit between the check above and this insert. DO NOTHING keeps the
    // transaction usable (callers may be inside an outer transaction), and the loser returns the stored command.
    const inserted = await transaction.execute(
      `INSERT INTO outbox_commands (
        id, tenant_id, domain, command_contract_version, command_type, aggregate_type, aggregate_id, action_id, canonical_payload_json, idempotency_key,
        ordering_sequence, priority, provider, status, attempts, max_attempts, next_attempt_at, reconciliation_status,
        trace_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', 0, $14, $15, 'none', $16, $17, $18)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [id, input.tenantId ?? "neo", input.domain ?? "commerce", input.commandContractVersion ?? "neo-commerce-provider-commands-v1",
        input.commandType, input.aggregateType, input.aggregateId, input.actionId ?? null, canonicalJson(input.payload),
        required(input.idempotencyKey, "Outbox idempotency key"), sequenceRow.next, input.priority ?? 100, input.provider, input.maxAttempts ?? 8,
        notBefore, await queuedExecutionTraceId(transaction, input.tenantId ?? "neo"), now, now],
    );
    if (Number(inserted.changes) !== 1) {
      const stored = await transaction.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE idempotency_key = $1", [input.idempotencyKey]);
      if (!stored) throw new Error("Outbox command could not be stored.");
      return { command: mapOutbox(stored) as OutboxCommand<T, TCommandType>, duplicate: true };
    }
    const command = await getOutboxCommand<T, TCommandType>(transaction, id);
    return { command, duplicate: false };
  });
}

/** Queues commands together and returns them in the input order, with the same result as queueing them one after another. */
export async function enqueueOutboxCommands<T, TCommandType extends string = OutboxCommandType>(db: AppDatabase, commands: OutboxCommandInput<T, TCommandType>[]): Promise<{ command: OutboxCommand<T, TCommandType>; duplicate: boolean }[]> {
  const inputs = commands.map((input) => ({ ...input, idempotencyKey: required(input.idempotencyKey, "Outbox idempotency key") }));
  return await db.transaction(async (transaction) => {
    const readStored = async () => new Map((await transaction.query<OutboxRow>("SELECT * FROM outbox_commands WHERE idempotency_key = ANY($1::text[])",
      [inputs.map((input) => input.idempotencyKey)])).map((row) => [row.idempotency_key, row]));
    let stored = await readStored();
    const seen = new Set(stored.keys());
    const fresh = inputs.filter(({ idempotencyKey }) => !seen.has(idempotencyKey) && Boolean(seen.add(idempotencyKey)));
    const ids = new Map(fresh.map((input) => [input, randomUUID()]));
    if (fresh.length) {
      const aggregateOf = (input: { aggregateType: string; aggregateId: string }) => `${input.aggregateType}\n${input.aggregateId}`;
      const firsts = [...new Map([...fresh].reverse().map((input) => [aggregateOf(input), input])).values()];
      // The fixed order keeps two batches that share aggregates from deadlocking.
      const sequences = new Map((await transaction.query<{ aggregate_type: string; aggregate_id: string; next: number }>(
        `INSERT INTO outbox_aggregate_sequences AS held (aggregate_type, aggregate_id, next_value)
         SELECT type, id, sequence + 1 FROM unnest($1::text[], $2::text[], $3::int[]) AS wanted(type, id, sequence) ORDER BY type, id
         ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE SET next_value = GREATEST(held.next_value + 1, EXCLUDED.next_value)
         RETURNING aggregate_type, aggregate_id, next_value - 1 AS next`,
        [firsts.map((input) => input.aggregateType), firsts.map((input) => input.aggregateId), firsts.map((input) => input.orderingSequence)],
      )).map((row) => [`${row.aggregate_type}\n${row.aggregate_id}`, row.next]));
      const numbers = new Map<(typeof fresh)[number], number>();
      const last = new Map<string, number>();
      for (const input of fresh) {
        const aggregate = aggregateOf(input);
        const previous = last.get(aggregate);
        const number = previous === undefined ? sequences.get(aggregate) : Math.max(previous + 1, input.orderingSequence);
        if (number === undefined) throw new Error("Outbox aggregate sequence is unavailable.");
        numbers.set(input, number); last.set(aggregate, number);
      }
      // The first number of each aggregate is taken and its row is locked, so the numbers after it can be taken in one more step.
      const repeated = firsts.filter((input) => last.get(aggregateOf(input)) !== sequences.get(aggregateOf(input)));
      if (repeated.length) await transaction.execute(
        `UPDATE outbox_aggregate_sequences held SET next_value = taken.last + 1 FROM unnest($1::text[], $2::text[], $3::int[]) AS taken(type, id, last)
         WHERE held.aggregate_type = taken.type AND held.aggregate_id = taken.id`,
        [repeated.map((input) => input.aggregateType), repeated.map((input) => input.aggregateId), repeated.map((input) => last.get(aggregateOf(input))!)]);
      const traces = new Map<string, string | undefined>();
      for (const tenantId of new Set(fresh.map((input) => input.tenantId ?? "neo"))) traces.set(tenantId, await parentExecutionTraceId(transaction, tenantId));
      const rows = fresh.map((input) => {
        const now = input.now ?? new Date().toISOString();
        const notBefore = input.notBefore ?? now;
        const tenantId = input.tenantId ?? "neo";
        if (!Number.isFinite(Date.parse(notBefore))) throw new Error("Outbox not-before value must be an ISO instant.");
        return [ids.get(input), tenantId, input.domain ?? "commerce", input.commandContractVersion ?? "neo-commerce-provider-commands-v1",
          input.commandType, input.aggregateType, input.aggregateId, input.actionId ?? null, canonicalJson(input.payload),
          input.idempotencyKey, numbers.get(input), input.priority ?? 100, input.provider, input.maxAttempts ?? 8,
          notBefore, traces.get(tenantId) ?? newExecutionTraceId(), now, now];
      });
      // A concurrent enqueue of the same key may commit between the check above and this insert. DO NOTHING keeps the
      // transaction usable (callers may be inside an outer transaction), and the loser returns the stored command.
      await transaction.execute(
        `INSERT INTO outbox_commands (
          id, tenant_id, domain, command_contract_version, command_type, aggregate_type, aggregate_id, action_id, canonical_payload_json, idempotency_key,
          ordering_sequence, priority, provider, max_attempts, next_attempt_at, trace_id, created_at, updated_at,
          status, attempts, reconciliation_status
        ) SELECT queued.*, 'pending', 0, 'none' FROM unnest(
          $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
          $11::int[], $12::int[], $13::text[], $14::int[], $15::text[], $16::text[], $17::text[], $18::text[]) AS queued
        ON CONFLICT (idempotency_key) DO NOTHING`,
        rows[0]!.map((_, column) => rows.map((row) => row[column])),
      );
      stored = await readStored();
    }
    return inputs.map((input) => {
      const row = stored.get(input.idempotencyKey);
      if (!row) throw new Error("Outbox command could not be stored.");
      return { command: mapOutbox(row) as OutboxCommand<T, TCommandType>, duplicate: row.id !== ids.get(input) };
    });
  });
}

export async function claimNextInboxEvent(db: AppDatabase, workerId: string, options: { now?: string; leaseMs?: number; busyConversations?: string[] } = {}): Promise<InboxEvent | undefined> {
  const now = options.now ?? new Date().toISOString();
  const leaseExpiresAt = new Date(Date.parse(now) + (options.leaseMs ?? 30_000)).toISOString();
  return await db.transaction(async (transaction) => {
    if (transaction.dialect === "postgres") {
      const claimed = await transaction.queryOne<InboxRow>(
        `WITH candidate AS (
           SELECT event.id FROM inbox_events event
           WHERE ((event.status IN ('pending', 'retry') AND event.next_attempt_at <= $1)
             OR (event.status = 'processing' AND event.lease_expires_at <= $2))
           AND event.privacy_erased_at IS NULL
           AND event.conversation_key <> ALL($7::text[])
           AND NOT EXISTS (
             SELECT 1 FROM inbox_events active
             WHERE active.conversation_key = event.conversation_key AND active.id <> event.id
               AND active.status = 'processing' AND active.lease_expires_at > $3
           )
           AND NOT EXISTS (
             SELECT 1 FROM inbox_events earlier
             WHERE earlier.conversation_key = event.conversation_key AND earlier.id <> event.id
               AND earlier.status NOT IN ('completed', 'dead_letter')
               AND ((event.provider_sequence IS NOT NULL AND earlier.provider_sequence IS NOT NULL AND earlier.provider_sequence < event.provider_sequence)
                 OR ((event.provider_sequence IS NULL OR earlier.provider_sequence IS NULL OR earlier.provider_sequence = event.provider_sequence)
                   AND (earlier.occurred_at < event.occurred_at OR (earlier.occurred_at = event.occurred_at AND earlier.receipt_order < event.receipt_order))))
           )
           ORDER BY event.occurred_at, event.receipt_order
           FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE inbox_events event SET status = 'processing', attempts = event.attempts + 1,
           lease_owner = $4, lease_expires_at = $5, error_type = NULL, error_message = NULL, updated_at = $6
         FROM candidate WHERE event.id = candidate.id RETURNING event.*`,
        [now, now, now, workerId, leaseExpiresAt, now, options.busyConversations ?? []],
      );
      if (!claimed) return undefined;
      const event = mapInbox(claimed);
      return event;
    }
    const row = await transaction.queryOne<InboxRow>(
      `SELECT * FROM inbox_events
       WHERE ((status IN ('pending', 'retry') AND next_attempt_at <= $1) OR (status = 'processing' AND lease_expires_at <= $2))
       AND NOT EXISTS (SELECT 1 FROM inbox_events active WHERE active.conversation_key = inbox_events.conversation_key
         AND active.id <> inbox_events.id AND active.status = 'processing' AND active.lease_expires_at > $3)
       ORDER BY occurred_at ASC, receipt_order ASC LIMIT 1`,
      [now, now, now],
    );
    if (!row) return undefined;
    const result = await transaction.execute(
      `UPDATE inbox_events SET status = 'processing', attempts = attempts + 1, lease_owner = $1, lease_expires_at = $2,
       error_type = NULL, error_message = NULL, updated_at = $3
       WHERE id = $4 AND ((status IN ('pending', 'retry') AND next_attempt_at <= $5) OR (status = 'processing' AND lease_expires_at <= $6))`,
      [workerId, leaseExpiresAt, now, row.id, now, now],
    );
    if (Number(result.changes) !== 1) return undefined;
    const event = await getInboxEvent(transaction, row.id);
    return event;
  });
}

/**
 * Who a command writes to, or null when it sends nobody a message. Some payloads name the person by ID only. A payload is
 * never parsed as JSON in SQL: customer text can hold characters that jsonb rejects. That text cannot imitate a key,
 * because its quotes are escaped.
 */
const RECIPIENT_PHONE = `CASE
  WHEN command.command_type = 'neo_notification' THEN (SELECT person.phone_number FROM neo_notification_deliveries delivery
    JOIN users person ON person.id = delivery.participant_id WHERE delivery.outbox_id = command.id)
  WHEN command.command_type = 'neo_application_message' THEN (SELECT person.phone_number FROM neo_application_messages message
    JOIN users person ON person.id = message.recipient_user_id WHERE message.outbox_id = command.id)
  WHEN command.command_type IN ('whatsapp_send', 'domain_notification') THEN COALESCE(
    substring(command.canonical_payload_json from '"toPhoneNumber":"([^"]+)"'),
    (SELECT canonical_phone FROM homes_participants WHERE id = substring(command.canonical_payload_json from '"recipientParticipantId":"([^"]+)"')),
    (SELECT substring(payload_json from '"fromPhoneNumber":"([^"]+)"') FROM inbox_events
      WHERE id = substring(command.canonical_payload_json from '"sourceId":"([^"]+)"')))
  END`;
/** The same as one key for every spelling of the number. The table alias is `command`. OFFSET 0 keeps the lookup in one piece. Without it the query holds the whole lookup twice. */
export const RECIPIENT = `(SELECT COALESCE(canonical_participant_phone_key(phone), phone) FROM (SELECT ${RECIPIENT_PHONE} AS phone OFFSET 0) recipient)`;
const AGGREGATE = "command.aggregate_type || ':' || command.aggregate_id";

/**
 * A stand-in for a rejected WhatsApp reply: a Flow's fallback or a plain text copy. When its outcome is unknown it may
 * have arrived, so only proof of success settles it. It is never sent again, and so it holds nothing back.
 */
const REPLACEMENT_KEY = ":(flow_failure_fallback|text_fallback)$";
/** The commands that follow this rule: these replies and every Homes notice. Each saves a mark before its send, see `startSingleSend`. */
export const isSentOnce = (command: { commandType: string; idempotencyKey: string }) =>
  (command.commandType === "whatsapp_send" && new RegExp(REPLACEMENT_KEY).test(command.idempotencyKey))
    || command.commandType === "domain_notification";
const sentOnce = (command: string) => `((${command}.command_type = 'whatsapp_send' AND ${command}.idempotency_key ~ '${REPLACEMENT_KEY}')
  OR ${command}.command_type = 'domain_notification')`;
const UNKNOWN_SINGLE_SEND = "This WhatsApp message may have arrived. It cannot be replayed or marked unsent without verified provider evidence.";

/** A command still carrying the mark was being sent by a worker that never settled it. */
export const singleSendStarted = (command: OutboxCommand): boolean =>
  isSentOnce(command) && Boolean(command.response) && typeof command.response === "object" && "dispatchState" in (command.response as object);

// The mark is kept, so the worker that made it can still settle this with the provider's answer.
const unprovedSend = (command: OutboxCommand) =>
  new AmbiguousProviderError("An earlier send of this message has no proved outcome.", undefined, command.response);

export function refuseSecondSend(command: OutboxCommand): void {
  if (singleSendStarted(command)) throw unprovedSend(command);
}

/** Saved before the send, so a crash after the provider takes the message cannot lead to a second one. */
export async function startSingleSend(db: AppDatabase, command: OutboxCommand): Promise<void> {
  const marked = await db.execute(
    "UPDATE outbox_commands SET response_json = $1 WHERE id = $2 AND status = 'processing' AND lease_owner = $3",
    [JSON.stringify({ dispatchState: "started", claim: command.leaseOwner }), command.id, command.leaseOwner],
  );
  // Each claim has its own owner, so a worker that has been replaced sends nothing and settles nothing.
  if (Number(marked.changes) !== 1) throw new TransientProviderError("This message was claimed again before it was sent.");
}

/** What any process is sending at the moment, by aggregate and person. */
const SENDING = `SELECT command.id, ${AGGREGATE} AS aggregate, ${RECIPIENT} AS person FROM outbox_commands command
  WHERE command.status = 'processing' AND command.lease_expires_at > $1`;

/**
 * Retention alerts queue per buyer, in lanes: each saved search, and all checkout reminders together. A lane with
 * an unknown outcome may wait for ever, so it holds back only itself, including whatever is queued behind it.
 */
const retentionLane = (delivery: string) =>
  `CASE WHEN ${delivery}.trigger_type = 'quote_expiry' THEN 'checkout' ELSE ${delivery}.saved_intent_id END`;
const HELD_BY_ANOTHER_LANE_UNKNOWN = `(earlier.aggregate_type = 'retention_notification' AND EXISTS (
  SELECT 1 FROM buyer_notification_deliveries later
    JOIN buyer_notification_deliveries held ON held.outbox_command_id = earlier.id
    JOIN outbox_commands unknown ON unknown.aggregate_type = earlier.aggregate_type AND unknown.aggregate_id = earlier.aggregate_id
    JOIN buyer_notification_deliveries lost ON lost.outbox_command_id = unknown.id
  WHERE later.outbox_command_id = command.id
    AND ${retentionLane("later")} IS DISTINCT FROM ${retentionLane("held")}
    AND ${retentionLane("lost")} IS NOT DISTINCT FROM ${retentionLane("held")}
    AND unknown.status = 'reconciling' AND unknown.ordering_sequence <= earlier.ordering_sequence))`;

/** The notices a restricted worker may send. Item matches unless `items` is false; reminders only when asked. */
export type ItemAlertScope = { routeId: string; items?: boolean; reminders?: boolean; properties?: boolean; prices?: boolean };

/** Replies go ahead of standard work (100) and behind paid-pass alerts (10) and notifications that need an action (20). */
export const REPLY_PRIORITY = 50;
// Every fifth claim gives replies no head start, so constant replies cannot hold standard work back for good.
const REPLY_TURNS = 5;
let outboxClaims = 0;

/**
 * Claims the next due command. Commands of one aggregate run in order, and an unresolved one holds back the later ones. A courier quote does not
 * wait for payment requests: its handler needs a paid order, and an old request that was skipped or lost its answer says nothing about that.
 */
export async function claimNextOutboxCommand(db: AppDatabase, workerId: string, options: {
  now?: string; leaseMs?: number; includeScheduledActions?: boolean; browserWorkspaceId?: string; includeNotifications?: boolean | ItemAlertScope; includeTaskWakes?: boolean;
  /** Aggregates and people the other lanes of this process hold. When given, the claim also keeps clear of other processes. */
  busy?: string[];
} = {}): Promise<OutboxCommand | undefined> {
  const now = options.now ?? new Date().toISOString();
  const fencedLeaseOwner = `${workerId}:${randomUUID()}`;
  const priority = ++outboxClaims % REPLY_TURNS ? "command.priority" : `CASE command.priority WHEN ${REPLY_PRIORITY} THEN 100 ELSE command.priority END`;
  const leaseExpiresAt = new Date(Date.parse(now) + (options.leaseMs ?? 30_000)).toISOString();
  return await db.transaction(async (transaction) => {
    if (transaction.dialect === "postgres") {
      // $1 to $7 belong to the search, the rest to the update.
      // A restricted worker must not claim or settle somebody else's notification.
      const scope = typeof options.includeNotifications === "object" ? options.includeNotifications : undefined;
      const notificationFilter = scope ? `EXISTS (
        SELECT 1 FROM neo_notification_deliveries d JOIN users u ON u.id = d.participant_id
        JOIN neo_notification_intents i ON i.delivery_id = d.id
        WHERE d.outbox_id = command.id AND d.route_id = $5::jsonb->>'routeId'
        GROUP BY d.id HAVING bool_and(i.route_id = d.route_id AND i.participant_id = d.participant_id
          AND (($5::jsonb->>'items' IS DISTINCT FROM 'false' AND i.purpose = 'item_match_alerts'
              AND (i.intent->>'eventType') IS NOT DISTINCT FROM 'item_match')
            OR ($5::jsonb->>'reminders' = 'true' AND i.purpose = 'task_updates'
              AND (i.intent->>'eventType') IS NOT DISTINCT FROM 'reminder')
            OR ($5::jsonb->>'properties' = 'true' AND i.purpose = 'apartment_match_alerts'
              AND (i.intent->>'eventType') IS NOT DISTINCT FROM 'property_match')
            OR ($5::jsonb->>'prices' = 'true' AND i.purpose = 'price_drop_alerts'
              AND (i.intent->>'eventType') IS NOT DISTINCT FROM 'price_drop')))
      )` : "$5";
      const search = [now, options.includeScheduledActions === true, options.browserWorkspaceId ?? null, DURABLE_DISPATCH_COMMAND_TYPES, scope ? JSON.stringify(scope) : options.includeNotifications === true, options.includeTaskWakes === true];
      const lapsedOrDue = `((command.status IN ('pending', 'retry') AND command.next_attempt_at <= $1)
             OR (command.status = 'processing' AND command.lease_expires_at <= $1))`;
      const due = `${lapsedOrDue}
           AND command.privacy_erased_at IS NULL
           AND ($2 OR command.command_type <> 'neo_scheduled_action')
           AND (command.command_type <> 'neo_notification' OR ${notificationFilter})
           AND ($6 OR command.command_type <> 'neo_task_wake')
           AND (command.command_type <> 'neo_browser_step' OR command.tenant_id = $3)
           AND ${AGGREGATE} <> ALL($7::text[])`;
      const unblocked = `NOT EXISTS (
             SELECT 1 FROM outbox_commands earlier
             WHERE earlier.aggregate_type = command.aggregate_type AND earlier.aggregate_id = command.aggregate_id
               AND ((NOT (earlier.command_type = ANY($4::text[]) OR command.command_type = ANY($4::text[])))
                 OR (earlier.tenant_id = command.tenant_id AND earlier.domain = command.domain))
               AND earlier.ordering_sequence < command.ordering_sequence
               AND earlier.status NOT IN ('completed', 'cancelled')
               AND NOT (earlier.status = 'pending' AND earlier.next_attempt_at > $1)
               AND NOT (earlier.status = 'dead_letter' AND (
                 earlier.reconciliation_status = 'failed' OR (
                   earlier.command_type = ANY($4::text[])
                   AND COALESCE(earlier.error_type IN ('ProviderOutcomeClosedUnknown', 'ErasedAttemptClosedUnknown'), FALSE)
                 )))
               AND NOT (command.command_type = 'whatsapp_send' AND earlier.status = 'dead_letter')
               AND NOT (command.command_type = 'logistics_quote' AND earlier.command_type = 'payment_initialize')
               AND NOT (earlier.status = 'reconciling' AND ${sentOnce("earlier")} AND earlier.response_json::jsonb ->> 'homesMatchAlertSend' IS NULL)
               -- Alerts of one search about different homes do not depend on each other, so one with an unknown outcome waits alone.
               -- So does a refused one about which WhatsApp sent a receipt. Its queue entry stays as it is, for staff and for the operations scan.
               AND NOT CASE WHEN earlier.status IN ('reconciling', 'dead_letter') AND earlier.tenant_id = command.tenant_id
                   AND command.aggregate_type = 'homes_subscription' AND (earlier.domain, earlier.command_type) = ('homes', 'domain_notification')
                   AND (command.domain, command.command_type) = ('homes', 'domain_notification')
                 THEN (earlier.status = 'reconciling' OR earlier.response_json::jsonb #>> '{receipt,status}' IS NOT NULL)
                   AND EXISTS (SELECT 1 FROM homes_matches unknown JOIN homes_matches next ON next.tenant_id = unknown.tenant_id AND next.listing_id <> unknown.listing_id
                   WHERE unknown.tenant_id = command.tenant_id AND unknown.id = earlier.canonical_payload_json::jsonb ->> 'matchId'
                     AND next.id = command.canonical_payload_json::jsonb ->> 'matchId')
                 ELSE FALSE END
               AND NOT ${HELD_BY_ANOTHER_LANE_UNKNOWN}
           )`;
      const inOrder = `ORDER BY ${priority}, command.created_at, command.ordering_sequence`;
      const claim = async (only: string, busy: string[], ...picked: unknown[]) => await transaction.queryOne<OutboxRow>(
        `WITH candidate AS (
           SELECT command.id,
             ((command.command_type IN ('neo_scheduled_action', 'neo_task_wake') OR command.command_type = ANY($4::text[]))
               AND command.attempts >= command.max_attempts) AS lease_exhausted
           FROM outbox_commands command WHERE ${due} AND ${unblocked} ${only}
           ${inOrder}
           FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE outbox_commands command SET status = 'processing',
           attempts = command.attempts + CASE WHEN candidate.lease_exhausted THEN 0 ELSE 1 END,
           lease_owner = CASE WHEN command.command_type IN ('neo_scheduled_action', 'neo_task_wake', 'neo_application_message', 'neo_browser_step', 'neo_procedure_step', 'neo_notification')
             OR command.command_type = ANY($4::text[])
             OR ${sentOnce("command")}
             OR ((command.domain = 'neo-registration' OR command.aggregate_type = 'retention_notification') AND command.command_type = 'whatsapp_send') THEN $10 ELSE $8 END,
           lease_expires_at = $9, error_type = NULL, error_message = NULL, updated_at = $1
         FROM candidate WHERE command.id = candidate.id AND ${lapsedOrDue}
         RETURNING command.*, candidate.lease_exhausted`,
        [...search, busy, workerId, leaseExpiresAt, fencedLeaseOwner, ...picked],
      );
      let claimed: OutboxRow | undefined;
      let person: string | null = null;
      if (!options.busy) claimed = await claim("", []);
      else for (const busy = [...options.busy]; !claimed;) {
        // The queue is read from its front to the first command for a person nobody is writing to. Earlier commands and the
        // person are looked up only for the commands read on the way (OFFSET 0 keeps it so), which keeps long queues cheap.
        // Claims never wait for each other: when another process is claiming for the same person right now, that person is
        // passed over.
        const next = await transaction.queryOne<{ id: string; aggregate: string; person: string | null; mine: boolean }>(
          `WITH sending AS MATERIALIZED (${SENDING})
           SELECT picked.*, pg_try_advisory_xact_lock(hashtext('outbox-claim:' || aggregate))
             AND (person IS NULL OR pg_try_advisory_xact_lock(hashtext('outbox-claim:' || person))) AS mine
           FROM (SELECT * FROM (
             SELECT line.*, (SELECT ${RECIPIENT} FROM outbox_commands command WHERE command.id = line.id) AS person FROM (
               SELECT command.id, ${AGGREGATE} AS aggregate FROM (
                 SELECT id, tenant_id, domain, command_type, aggregate_type, aggregate_id, canonical_payload_json, priority, created_at, ordering_sequence
                 FROM outbox_commands command WHERE ${due} ${inOrder} OFFSET 0
               ) command WHERE ${unblocked} ${inOrder} OFFSET 0
             ) line OFFSET 0
           ) named WHERE aggregate <> ALL(ARRAY(SELECT aggregate FROM sending))
             AND (person IS NULL OR person <> ALL($7::text[] || ARRAY(SELECT sending.person FROM sending WHERE sending.person IS NOT NULL))) LIMIT 1) picked`,
          [...search, busy]);
        if (!next) return undefined;
        // Under both locks a new statement sees what other processes committed since the search.
        if (next.mine) claimed = await claim(`AND command.id = $11 AND NOT EXISTS (
          SELECT 1 FROM (${SENDING}) sending WHERE sending.id <> $11 AND (sending.aggregate = $12 OR sending.person = $13))`, busy, next.id, next.aggregate, next.person);
        person = next.person;
        busy.push(next.aggregate, ...(next.person ? [next.person] : []));
      }
      if (!claimed) return undefined;
      const command = { ...mapOutbox(claimed), ...(person ? { recipientPhone: person } : {}) };
      if (durableOutboxDispatchStarted(command)) return failOutboxCommand(transaction, command, undefined, now);
      if (usesDurableOutboxDispatch(command) && command.expiredFinalClaim) {
        return failOutboxCommand(transaction, command, new DurableOutboxPreDispatchError("stale"), now);
      }
      return command;
    }
    const row = await transaction.queryOne<OutboxRow>(
      `SELECT command.* FROM outbox_commands command
       WHERE ((command.status IN ('pending', 'retry') AND command.next_attempt_at <= $1)
          OR (command.status = 'processing' AND command.lease_expires_at <= $2))
       AND ($3 OR command.command_type <> 'neo_scheduled_action')
       AND command.command_type NOT IN ('neo_task_wake', 'neo_browser_step', 'neo_notification')
       AND NOT EXISTS (
         SELECT 1 FROM outbox_commands earlier
         WHERE earlier.aggregate_type = command.aggregate_type AND earlier.aggregate_id = command.aggregate_id
           AND earlier.ordering_sequence < command.ordering_sequence
           AND earlier.status NOT IN ('completed', 'cancelled')
           AND NOT (earlier.status = 'pending' AND earlier.next_attempt_at > $1)
           AND NOT (earlier.status = 'dead_letter' AND earlier.reconciliation_status = 'failed')
           AND NOT (command.command_type = 'whatsapp_send' AND earlier.status = 'dead_letter')
           AND NOT (command.command_type = 'logistics_quote' AND earlier.command_type = 'payment_initialize')
           AND NOT (earlier.status = 'reconciling' AND ${sentOnce("earlier")})
           AND NOT ${HELD_BY_ANOTHER_LANE_UNKNOWN}
       )
       ORDER BY command.priority ASC, command.created_at ASC, command.ordering_sequence ASC LIMIT 1`,
      [now, now, options.includeScheduledActions === true],
    );
    if (!row) return undefined;
    const scheduled = row.command_type === NEO_SCHEDULED_COMMAND;
    const durable = usesDurableOutboxDispatch({ commandType: row.command_type });
    const expiredFinalClaim = (scheduled || durable) && row.attempts >= row.max_attempts;
    const result = await transaction.execute(
      `UPDATE outbox_commands SET status = 'processing', attempts = attempts + $7, lease_owner = $1, lease_expires_at = $2,
       error_type = NULL, error_message = NULL, updated_at = $3
       WHERE id = $4 AND ((status IN ('pending', 'retry') AND next_attempt_at <= $5) OR (status = 'processing' AND lease_expires_at <= $6))`,
      [scheduled || usesFencedOutboxClaim({ domain: row.domain, commandType: row.command_type, idempotencyKey: row.idempotency_key }) ? fencedLeaseOwner : workerId,
        leaseExpiresAt, now, row.id, now, now, expiredFinalClaim ? 0 : 1],
    );
    if (Number(result.changes) !== 1) return undefined;
    const command = await getOutboxCommand(transaction, row.id);
    if (durableOutboxDispatchStarted(command)) return failOutboxCommand(transaction, command, undefined, now);
    if (durable && expiredFinalClaim) {
      return failOutboxCommand(transaction, command, new DurableOutboxPreDispatchError("stale"), now);
    }
    return expiredFinalClaim ? { ...command, expiredFinalClaim: true } : command;
  });
}

export async function completeInboxEvent(db: AppDatabase, id: string, result?: unknown, now: string = new Date().toISOString(), outcome = "processed"): Promise<InboxEvent> {
  return await db.transaction(async (transaction) => {
    const changed = await transaction.execute(
      `UPDATE inbox_events SET status = 'completed', result_json = $1, outcome = $2, completed_at = $3, lease_owner = NULL,
       lease_expires_at = NULL, updated_at = $4 WHERE id = $5 AND status = 'processing'`,
      [result === undefined ? null : canonicalJson(result), outcome, now, now, id],
    );
    if (Number(changed.changes) !== 1) {
      const erased = await erasedInboxSettlement(transaction, id);
      if (erased) return erased;
      throw new Error("Inbox event is not claimed for completion.");
    }
    const event = await getInboxEvent(transaction, id);
    return event;
  });
}

type OutboxHandlerResult = { providerReference?: string; response?: unknown; evidence?: DurableOutboxEvidence };

export async function completeOutboxCommand(db: AppDatabase, id: string, input: OutboxHandlerResult & { now?: string } = {}): Promise<OutboxCommand> {
  const now = input.now ?? new Date().toISOString();
  const durableTypes = DURABLE_DISPATCH_COMMAND_TYPES.map((type) => `'${type}'`).join(", ");
  return await db.transaction(async (transaction) => {
    const evidence = input.evidence;
    let verifiedReceipt = false;
    if (evidence && verifiedDurableOutboxEvidence.has(evidence)) {
      const row = await transaction.queryOne<OutboxRow>(
        `SELECT * FROM outbox_commands WHERE id = $1 AND command_type IN (${durableTypes})${transaction.dialect === "postgres" ? " FOR UPDATE" : ""}`,
        [id],
      );
      const command = row && mapOutbox(row);
      if (!command || !hasLiveDispatchClaim(command, evidence.attempt, now)
          || !matchesDurableEvidence(command, evidence, "succeeded", input.providerReference, now)) {
        throw new Error("Durable dispatch completion requires verified receipt evidence for the current claim.");
      }
      verifiedReceipt = true;
    }
    const changed = await transaction.execute(
      // A send still settling when its participant was erased keeps the erased row empty: the raw
      // provider response and reference can carry the recipient's number. A row erasure cancelled
      // while its send was in flight records that the send happened, and nothing else.
      `UPDATE outbox_commands SET status = 'completed',
       provider_reference = CASE WHEN privacy_erased_at IS NULL THEN COALESCE($1, provider_reference) ELSE NULL END,
       response_json = CASE WHEN privacy_erased_at IS NULL THEN
         ${transaction.dialect === "postgres" ? `CASE WHEN command_type IN (${durableTypes})
           THEN (response_json::jsonb || jsonb_build_object('result', $2::text::jsonb))::text ELSE $2::text END` : "$2"}
         ELSE NULL END,
       reconciliation_status = CASE WHEN reconciliation_status = 'pending' THEN 'succeeded' ELSE reconciliation_status END,
       completed_at = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = $4
       WHERE id = $5 AND (command_type NOT IN (${durableTypes})
         OR ($6 AND status = 'processing' AND privacy_erased_at IS NULL AND provider_reference = $1))
         AND (status IN ('processing', 'reconciling')
         OR (status = 'cancelled' AND privacy_erased_at IS NOT NULL AND error_type = 'privacy_erased_in_flight'))`,
      [input.providerReference ?? null, input.response === undefined ? null : canonicalJson(input.response), now, now, id, verifiedReceipt],
    );
    if (Number(changed.changes) !== 1) throw new Error("Outbox command is not claimable for completion.");
    const command = await getOutboxCommand(transaction, id);
    return command;
  });
}

export async function failInboxEvent(db: AppDatabase, event: InboxEvent, error: unknown, now: string = new Date().toISOString()): Promise<InboxEvent> {
  // A handler whose connection dropped before it saved anything can run again. After a save it may repeat an answer, so it stays visible.
  const nothingSaved = (error as { nothingSaved?: boolean } | null)?.nothingSaved === true;
  const terminal = event.attempts >= event.maxAttempts || !(nothingSaved || isTransientProviderFailure(error));
  const status: InboxStatus = terminal ? "dead_letter" : "retry";
  const next = terminal ? now : retryAt(event.attempts, now, event.id);
  return await db.transaction(async (transaction) => {
    const changed = await transaction.execute(
      `UPDATE inbox_events SET status = $1, next_attempt_at = $2, lease_owner = NULL, lease_expires_at = NULL,
       error_type = $3, error_message = $4, updated_at = $5 WHERE id = $6 AND status = 'processing'`,
      [status, next, errorName(error), errorMessage(error), now, event.id],
    );
    if (Number(changed.changes) !== 1) {
      const erased = await erasedInboxSettlement(transaction, event.id);
      if (erased) return erased;
      throw new Error("Inbox event is not claimed for failure.");
    }
    const failed = await getInboxEvent(transaction, event.id);
    return failed;
  });
}

export async function failOutboxCommand(db: AppDatabase, command: OutboxCommand, error: unknown, now: string = new Date().toISOString()): Promise<OutboxCommand> {
  const durable = usesDurableOutboxDispatch(command);
  const marked = durableOutboxDispatchStarted(command);
  if (durable && (marked || !(error instanceof DurableOutboxPreDispatchError))) {
    const reference = (!marked || dispatchMarker(command)?.attempt === command.leaseOwner)
      && error instanceof AmbiguousProviderError && isDispatchReference(error.providerReference)
      ? error.providerReference : undefined;
    error = new AmbiguousProviderError("Provider outcome requires verification.", command.providerReference ?? reference, command.response);
  }
  if (error instanceof AmbiguousProviderError) {
    return await db.transaction(async (transaction) => {
      const changed = await transaction.execute(
        `UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', provider_reference = COALESCE($1, provider_reference),
         response_json = CASE WHEN $7 THEN response_json ELSE $2 END, lease_owner = NULL, lease_expires_at = NULL, error_type = $3, error_message = $4, updated_at = $5
         WHERE id = $6 AND status = 'processing'`,
        // A match alert keeps its marker, with any receipt that came in the meantime.
        [error.providerReference ?? null, error.response === undefined ? null : canonicalJson(error.response), error.name, error.message, now, command.id, isHomesMatchAlert(command)],
      );
      if (Number(changed.changes) !== 1) {
        const erased = await erasedOutboxSettlement(transaction, command.id);
        if (erased) return erased;
        throw new Error("Outbox command is not claimed for reconciliation.");
      }
      const failed = await getOutboxCommand(transaction, command.id);
      if (command.commandType === NEO_APPLICATION_MESSAGE) {
        const receipt = await transaction.queryOne<{ provider_reference: string; status: "delivered" | "failed" }>(
          `SELECT provider_reference, status FROM neo_application_messages
           WHERE workspace_id = $1 AND outbox_id = $2 AND id = $3
             AND provider_reference IS NOT NULL AND status IN ('delivered', 'failed')`,
          [command.tenantId, command.id, command.actionId],
        );
        if (receipt) return await resolveOutboxReconciliation(transaction, command.id, {
          outcome: receipt.status === "delivered" ? "succeeded" : "failed", providerReference: receipt.provider_reference,
          actor: { actorType: "system", actorId: "neo-application-messaging" }, note: "Verified programme message receipt", now,
        });
      }
      return failed;
    });
  }
  const preDispatch = error instanceof DurableOutboxPreDispatchError ? error : undefined;
  const retryable = durable ? preDispatch?.retryable === true : isTransientProviderFailure(error);
  const terminal = command.attempts >= command.maxAttempts || !retryable;
  const status: OutboxStatus = terminal ? "dead_letter" : "retry";
  const providerResponse = durable
    ? terminal && preDispatch && /^[a-z_]{1,40}$/.test(preDispatch.code) ? canonicalJson({ status: "failed", code: preDispatch.code }) : null
    : error instanceof ProviderResponseError && !homesMatchAlertSend(command) ? canonicalJson(error.response) : null;
  const failureName = durable ? "DurableOutboxPreDispatchError" : errorName(error);
  const failureMessage = durable ? "Durable dispatch did not start." : errorMessage(error);
  // WhatsApp can have taken a match alert that it answered with its rate limit. The receipt gets a minute to arrive before the next try.
  const extraWait = isHomesMatchAlert(command) && error instanceof ProviderResponseError && error.status === 429 ? 60_000 : 0;
  return await db.transaction(async (transaction) => {
    if (command.commandType === NEO_APPLICATION_MESSAGE) {
      const delivery = await transaction.queryOne<{ provider_reference: string }>(
        `SELECT provider_reference FROM neo_application_messages WHERE workspace_id = $1 AND outbox_id = $2 AND id = $3
         AND provider_reference IS NOT NULL AND status = 'delivered'`, [command.tenantId, command.id, command.actionId],
      );
      if (delivery) return await completeOutboxCommand(transaction, command.id, {
        providerReference: delivery.provider_reference, response: { outcome: "delivered" }, now,
      });
    }
    const changed = await transaction.execute(
      `UPDATE outbox_commands SET status = $1, next_attempt_at = $2, lease_owner = NULL, lease_expires_at = NULL,
       error_type = $3, error_message = $4, response_json = COALESCE($5, response_json), updated_at = $6,
       reconciliation_status = CASE WHEN $8 THEN 'failed' ELSE reconciliation_status END
       WHERE id = $7 AND status = 'processing'`,
      [status, terminal ? now : retryAt(command.attempts, now, command.id, extraWait), failureName, failureMessage, providerResponse, now, command.id, durable && terminal],
    );
    if (Number(changed.changes) !== 1) {
      const erased = await erasedOutboxSettlement(transaction, command.id);
      if (erased) return erased;
      throw new Error("Outbox command is not claimed for failure.");
    }
    const failed = await getOutboxCommand(transaction, command.id);
    return failed;
  });
}

export async function deferOutboxCommand(db: AppDatabase, command: OutboxCommand, until: string, now: string = new Date().toISOString(), response?: unknown): Promise<OutboxCommand> {
  if (usesDurableOutboxDispatch(command)) throw new Error("Durable dispatch commands cannot use generic deferral.");
  if (!Number.isFinite(Date.parse(until))) throw new Error("Deferred outbox commands need an ISO instant.");
  return await db.transaction(async (transaction) => {
    const changed = await transaction.execute(
      `UPDATE outbox_commands SET status = 'pending', next_attempt_at = $1,
       attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
       lease_owner = NULL, lease_expires_at = NULL, error_type = NULL, error_message = NULL, updated_at = $2,
       response_json = COALESCE($4, response_json)
       WHERE id = $3 AND status = 'processing' AND (command_type <> 'logistics_book' OR lease_expires_at = $5)`,
      [until, now, command.id, response === undefined ? null : canonicalJson(response), command.leaseExpiresAt ?? null],
    );
    if (Number(changed.changes) !== 1) {
      const erased = await erasedOutboxSettlement(transaction, command.id);
      if (erased) return erased;
      throw new Error("Outbox command is not claimed for deferral.");
    }
    const deferred = await getOutboxCommand(transaction, command.id);
    return deferred;
  });
}

/**
 * Privacy erasure cancels and empties a row even while its send is in flight. That row is
 * already settled: a late failure, deferral or ambiguity writes nothing onto it.
 */
// Privacy erasure settles an in-flight inbox event itself: the payload is gone and the row is a
// dead letter. The worker that still held the claim has nothing to record, and it is not an error.
async function erasedInboxSettlement(db: AppDatabase, id: string): Promise<InboxEvent | undefined> {
  const erased = await db.queryOne("SELECT id FROM inbox_events WHERE id = $1 AND status IN ('completed', 'dead_letter') AND privacy_erased_at IS NOT NULL", [id]);
  return erased ? await getInboxEvent(db, id) : undefined;
}

/** True once privacy erasure has emptied this inbox event; its handler must not run. */
export async function inboxEventPrivacyErased(db: AppDatabase, id: string): Promise<boolean> {
  const row = await db.queryOne<{ privacy_erased_at: string | null }>("SELECT privacy_erased_at FROM inbox_events WHERE id = $1", [id]);
  return Boolean(row?.privacy_erased_at);
}

async function erasedOutboxSettlement(db: AppDatabase, id: string): Promise<OutboxCommand | undefined> {
  const erased = await db.queryOne("SELECT id FROM outbox_commands WHERE id = $1 AND status IN ('cancelled', 'completed') AND privacy_erased_at IS NOT NULL", [id]);
  return erased ? await getOutboxCommand(db, id) : undefined;
}

export type ScheduledOutboxHandler = {
  lockScope: (db: AppDatabase, command: OutboxCommand) => Promise<void>;
  execute: (db: AppDatabase, command: OutboxCommand, now: string) => Promise<unknown>;
  recordFailure: (db: AppDatabase, command: OutboxCommand, now: string) => Promise<void>;
};

export type WorkerLane = {
  claim<T>(kind: "inbox" | "outbox", next: (busy: string[]) => Promise<T | undefined>, keys: (work: T) => string | string[]): Promise<T | undefined>;
  close(): void;
};

/**
 * Lanes run worker passes side by side in one process. Each lane holds one piece of work at a time. No lane claims a
 * conversation or aggregate another lane still holds, even after its lease lapses, or writes to a person another lane is
 * writing to, so everybody gets their messages in queue order. Sends keep the same rule between processes.
 * With two or more lanes, neither inbox handlers nor outbox sends can fill them all.
 */
export function createWorkerLanes(count: number): () => WorkerLane {
  const limit = Math.max(1, count - 1);
  const held = { inbox: new Set<string[]>(), outbox: new Set<string[]>() };
  let claims: Promise<unknown> = Promise.resolve();
  return () => {
    let release = () => {};
    return {
      claim(kind, next, keys) {
        release();
        release = () => {};
        // One claim at a time, so the held keys are complete when the query reads them.
        const claimed = claims.then(async () => {
          if (held[kind].size >= limit) return undefined;
          const work = await next([...held[kind]].flat());
          if (work) {
            const names = [keys(work)].flat();
            held[kind].add(names);
            release = () => { held[kind].delete(names); };
          }
          return work;
        });
        claims = claimed.catch(() => undefined);
        return claimed;
      },
      close() { release(); },
    };
  };
}

/** Local task work takes the owner and graph locks before the outbox claim. */
export type TaskWakeOutboxHandler = (
  db: AppDatabase, command: OutboxCommand, run: (work: {
    execute: (now: string) => Promise<unknown>;
    recordFailure: (command: OutboxCommand, now: string) => Promise<void>;
  }) => Promise<void>,
) => Promise<void>;

export async function runDurableWorkerOnce(db: AppDatabase, handlers: {
  inbox: (event: InboxEvent) => Promise<unknown> | unknown;
  outbox: (command: OutboxCommand) => Promise<OutboxHandlerResult | void> | OutboxHandlerResult | void;
  afterOutboxFailure?: (command: OutboxCommand, error: unknown) => Promise<void> | void;
  scheduledOutbox?: ScheduledOutboxHandler;
  taskWakeOutbox?: TaskWakeOutboxHandler;
  browserStep?: { workspaceId: string; execute: (command: OutboxCommand) => Promise<void> };
  notificationsEnabled?: boolean | ItemAlertScope;
}, options: {
  workerId?: string; now?: string; clock?: () => string; afterHandler?: (kind: "inbox" | "outbox", id: string) => void; lane?: WorkerLane;
} = {}): Promise<{ inbox?: InboxEvent; outbox?: OutboxCommand }> {
  const workerId = options.workerId ?? `worker-${process.pid}`;
  const lane = options.lane ?? createWorkerLanes(1)();
  const inbox = await lane.claim("inbox", (busyConversations) => claimNextInboxEvent(db, workerId, { now: options.now, busyConversations }),
    (event) => event.conversationKey);
  if (inbox) {
    try {
      // Erasure may have emptied the event after the claim. Under the conversation lock the
      // handler sees the row as it is now, so an erased message is settled without a reply.
      const result = await db.withAdvisoryLock(`conversation:${inbox.conversationKey}`, async () =>
        await inboxEventPrivacyErased(db, inbox.id) ? { outcome: "privacy_erased" } : await withExecutionTrace("inbox", inbox, () => handlers.inbox(inbox)));
      options.afterHandler?.("inbox", inbox.id);
      const outcome = typeof result === "object" && result && "outcome" in result ? String((result as { outcome: unknown }).outcome) : "processed";
      await completeInboxEvent(db, inbox.id, result, options.now, outcome);
    } catch (error) {
      await failInboxEvent(db, await getInboxEvent(db, inbox.id), error, options.now);
    }
  }
  const outbox = await lane.claim("outbox", (busy) => claimNextOutboxCommand(db, workerId, {
    now: options.now, includeScheduledActions: Boolean(handlers.scheduledOutbox), browserWorkspaceId: handlers.browserStep?.workspaceId,
    includeNotifications: handlers.notificationsEnabled, includeTaskWakes: Boolean(handlers.taskWakeOutbox), busy,
  }), (command) => [`${command.aggregateType}:${command.aggregateId}`, ...(command.recipientPhone ? [command.recipientPhone] : [])]);
  if (outbox?.commandType === NEO_SCHEDULED_COMMAND && handlers.scheduledOutbox) {
    const handler = handlers.scheduledOutbox;
    await runScheduledOutbox(db, outbox, async (tx, command, run) => {
      await handler.lockScope(tx, command);
      await run({ execute: (now) => handler.execute(tx, command, now),
        recordFailure: (failed, now) => handler.recordFailure(tx, failed, now) });
    }, () => options.now ?? new Date().toISOString());
  } else if (outbox?.commandType === NEO_TASK_WAKE_COMMAND && handlers.taskWakeOutbox) {
    await runScheduledOutbox(db, outbox, handlers.taskWakeOutbox, () => options.clock?.() ?? options.now ?? new Date().toISOString());
  } else if (outbox?.status === "processing") {
    const heartbeat = usesDurableOutboxDispatch(outbox) && (!options.now || options.clock) ? setInterval(() => {
      void renewDurableOutboxClaim(db, outbox, options.clock?.()).catch(() => undefined);
    }, 10_000) : undefined;
    try {
      const result = await withExecutionTrace("outbox", outbox, () =>
        outbox.commandType === NEO_BROWSER_STEP && handlers.browserStep
          ? handlers.browserStep.execute(outbox)
          : handlers.outbox(outbox));
      try {
        if (usesDurableOutboxDispatch(outbox) && result?.providerReference) {
          const recorded = await recordDurableOutboxDispatchReference(db, outbox, result.providerReference);
          if (recorded === "conflict" || recorded === "refused") throw new Error("Unable to record the dispatch reference.");
        }
        options.afterHandler?.("outbox", outbox.id);
        const settledAt = options.clock?.() ?? options.now;
        await settleOutboxClaim(db, outbox, settledAt, (transaction) =>
          completeOutboxCommand(transaction, outbox.id, { ...(result ?? {}), now: usesDurableOutboxDispatch(outbox) ? settledAt : options.now }));
      } catch (error) {
        if (usesDurableOutboxDispatch(outbox)) {
          throw new AmbiguousProviderError("Provider outcome requires verification.", result?.providerReference);
        }
        // The refund itself is saved by now. The next run finds it there and ends the command.
        if (outbox.commandType === "payment_refund") throw new DeferredCommandError(new Date(Date.now() + 60_000).toISOString(), errorMessage(error));
        if (isRegistrationDelivery(outbox) && result?.providerReference
          && typeof result.response === "object" && result.response !== null
          && "accepted" in result.response && result.response.accepted === true) {
          throw new AmbiguousProviderError(
            "WhatsApp registration was accepted but local completion failed.", result.providerReference, result.response,
          );
        }
        // The provider has the message, so a completion that failed here must never look like a send that did not happen.
        if (isSentOnce(outbox) && result?.providerReference) {
          throw new AmbiguousProviderError(
            "WhatsApp accepted the message but local completion failed.", result.providerReference, result.response,
          );
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof DeferredCommandError && !usesDurableOutboxDispatch(outbox)) {
        await settleOutboxClaim(db, outbox, options.now, (transaction) => deferOutboxCommand(transaction, outbox, error.until, options.now, error.response));
      } else {
        const failed = await settleOutboxFailure(db, outbox, error, options.clock?.() ?? options.now);
        if (failed) await handlers.afterOutboxFailure?.(failed,
          usesDurableOutboxDispatch(failed) ? new Error(failed.errorMessage ?? "Durable dispatch failed.") : error);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
  return { inbox: inbox ? await getInboxEvent(db, inbox.id) : undefined, outbox: outbox ? await getOutboxCommand(db, outbox.id) : undefined };
}

export async function lockMessageClaim(db: AppDatabase, command: OutboxCommand<unknown, string>) {
  if (!command.leaseOwner || !command.leaseExpiresAt) return;
  const locked = await db.queryOne<{ lease_expires_at: string }>(
    `SELECT lease_expires_at FROM outbox_commands WHERE id = $1 AND tenant_id = $2 AND command_type = $3 AND status = 'processing'
       AND lease_owner = $4 AND ($7 OR lease_expires_at = $5) AND domain = $6 FOR UPDATE`,
    [command.id, command.tenantId, command.commandType, command.leaseOwner, command.leaseExpiresAt, command.domain, usesDurableOutboxDispatch(command)],
  );
  return locked?.lease_expires_at;
}

function isRegistrationDelivery(command: { domain: string; commandType: string }): boolean {
  return command.domain === "neo-registration" && command.commandType === "whatsapp_send";
}

export function isHomesMatchAlert(command: { domain: string; commandType: string; aggregateType: string }): boolean {
  return command.domain === "homes" && command.commandType === "domain_notification" && command.aggregateType === "homes_subscription";
}

export function homesMatchAlertSend(command: Pick<OutboxCommand, "domain" | "commandType" | "aggregateType" | "response">): HomesMatchAlertSend | undefined {
  const send = isHomesMatchAlert(command) ? command.response as Partial<HomesMatchAlertSend> | null | undefined : undefined;
  return typeof send === "object" && send?.homesMatchAlertSend ? send as HomesMatchAlertSend : undefined;
}

/** The latest attempt is known not to have reached the person. Needs the locked row. */
async function releaseHomesMatchAlertSend(tx: AppDatabase, command: OutboxCommand, refusal?: unknown): Promise<OutboxCommand> {
  const send = homesMatchAlertSend(command);
  if (send?.homesMatchAlertSend !== "started") return command;
  await tx.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ ...send, homesMatchAlertSend: "released", refusal }), command.id]);
  return await getOutboxCommand(tx, command.id);
}

/** Audit rows outlive an erasure, so they hold neither the number nor WhatsApp's message id, which contains it. */
function homesMatchAlertSnapshot(command: OutboxCommand) {
  const { status, reconciliationStatus, attempts, errorType, providerReference } = command;
  return { status, reconciliationStatus, attempts, errorType, providerReferenceHash: providerReference && sha256(providerReference) };
}

function usesFencedOutboxClaim(command: { domain: string; commandType: string; aggregateType?: string; idempotencyKey: string }): boolean {
  return isSentOnce(command) || command.commandType === NEO_NOTIFICATION || (command.commandType === "whatsapp_send" && command.aggregateType === "retention_notification")
    || command.commandType === NEO_APPLICATION_MESSAGE || command.commandType === NEO_BROWSER_STEP
    || command.commandType === NEO_PROCEDURE_STEP || command.commandType === "payment_refund" || usesDurableOutboxDispatch(command) || isRegistrationDelivery(command);
}

export function usesDurableOutboxDispatch(command: { commandType: string }): boolean {
  return DURABLE_DISPATCH_COMMAND_TYPES.includes(command.commandType);
}

function durableOutboxDispatchStarted(command: OutboxCommand<unknown, string>): boolean {
  return usesDurableOutboxDispatch(command) && typeof command.response === "object"
    && command.response !== null && "dispatchState" in command.response && command.response.dispatchState === "started";
}

type DispatchMarker = { attempt: string; deadline: string };
const MAX_DURABLE_DISPATCH_MS = 300_000;
const preparingDispatch = new AsyncLocalStorage<boolean>();

export function assertOutsideDurableDispatchPreparation(): void {
  if (preparingDispatch.getStore()) throw new Error("Provider transport is unavailable during dispatch preparation.");
}

function dispatchMarker(command: OutboxCommand<unknown, string>): DispatchMarker | undefined {
  const marker = command.response as Partial<DispatchMarker> | undefined;
  if (!durableOutboxDispatchStarted(command) || typeof marker?.attempt !== "string"
      || typeof marker.deadline !== "string") return undefined;
  return { attempt: marker.attempt, deadline: marker.deadline };
}

/** True means the marker committed. Compare the current clock with the deadline again before sending. */
export type DurableDispatchMarkerCommitted = boolean;

/** Callbacks may perform local checks only. Save the original reference before settling a provider outcome. */
export async function markDurableOutboxDispatchStarted(
  db: AppDatabase, command: OutboxCommand<unknown, string>, now: string, deadline: string,
  checks?: {
    clock?: () => string;
    lockScope?: (tx: AppDatabase, signal?: AbortSignal) => Promise<void>;
    prepare: (tx: AppDatabase, current: OutboxCommand, signal?: AbortSignal) => Promise<void>;
  },
): Promise<DurableDispatchMarkerCommitted> {
  if (!usesDurableOutboxDispatch(command) || !isCanonicalQueueInstant(now) || !isCanonicalQueueInstant(deadline)
      || deadline <= now || Date.parse(deadline) - Date.parse(now) > MAX_DURABLE_DISPATCH_MS) return false;
  const budget = Date.parse(deadline) - Date.parse(now);
  const began = performance.now();
  const remaining = () => Math.floor(Math.min(budget - (performance.now() - began),
    checks?.clock ? Date.parse(deadline) - Date.parse(checks.clock()) : budget));
  const expired = new Error("Dispatch preparation exceeded its deadline.");
  try {
    return await db.transaction(async (tx) => {
      const left = remaining();
      if (!(left > 0)) return false;
      if (tx.dialect === "postgres") {
        await tx.execute("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)", [String(left)]);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const controller = new AbortController();
      try {
        const check = async () => {
          await checks?.lockScope?.(tx, controller.signal);
          if (controller.signal.aborted) throw expired;
          const expiry = await lockMessageClaim(tx, command);
          if (!expiry || expiry <= (checks?.clock?.() ?? now)) return false;
          if (checks) await checks.prepare(tx, await getOutboxCommand(tx, command.id), controller.signal);
          if (controller.signal.aborted || !(remaining() > 0)) throw expired;
          return true;
        };
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(expired); controller.abort(); }, Math.max(0, remaining()));
        });
        if (!await Promise.race([preparingDispatch.run(true, check), timeout]) || !(remaining() > 0)) return false;
        const marked = await tx.execute(
          `UPDATE outbox_commands SET response_json = $1, updated_at = $2, lease_expires_at = LEAST(lease_expires_at, $4)
           WHERE id = $3 AND response_json IS NULL AND privacy_erased_at IS NULL`,
          [canonicalJson({ dispatchState: "started", startedAt: now, deadline, attempt: command.leaseOwner }), now, command.id, deadline],
        );
        if (controller.signal.aborted || !(remaining() > 0)) throw expired;
        return Number(marked.changes) === 1;
      } finally {
        clearTimeout(timer);
      }
    }, { requireTopLevel: true });
  } catch (error) {
    if (error === expired || !(remaining() > 0) && isRetryablePostgresError(error)) return false;
    throw error;
  }
}

function isCanonicalQueueInstant(value: string): boolean {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

type DispatchReferenceResult = "recorded" | "duplicate" | "conflict" | "refused";

function isDispatchReference(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value;
}

export async function recordDurableOutboxDispatchReference(
  db: AppDatabase, command: OutboxCommand<unknown, string>, reference: string,
): Promise<DispatchReferenceResult> {
  if (!usesDurableOutboxDispatch(command) || !command.leaseOwner || !isDispatchReference(reference)) return "refused";
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx): Promise<DispatchReferenceResult> => {
        const row = await tx.queryOne<OutboxRow>(
          "SELECT * FROM outbox_commands WHERE id = $1 AND tenant_id = $2 AND domain = $3 AND command_type = $4 AND provider = $5 FOR UPDATE",
          [command.id, command.tenantId, command.domain, command.commandType, command.provider],
        );
        if (!row || row.privacy_erased_at) return "refused";
        const current = mapOutbox(row);
        if (dispatchMarker(current)?.attempt !== command.leaseOwner) return "refused";
        if (current.providerReference === reference) return "duplicate";
        const open = current.status === "processing" || current.status === "reconciling";
        if (open && !current.providerReference) {
          await tx.execute("UPDATE outbox_commands SET provider_reference = $1 WHERE id = $2", [reference, command.id]);
          return "recorded";
        }
        const prior = current.response as DispatchMarker & { conflictingReferences?: string[] };
        const references = prior.conflictingReferences ?? [];
        if (references.includes(reference)) return "conflict";
        await tx.execute(
          `UPDATE outbox_commands SET provider_reference = COALESCE(provider_reference, $1), response_json = $2,
             status = 'reconciling', reconciliation_status = 'pending', error_type = 'LateProviderReferenceConflict',
             error_message = 'A different provider reference requires reconciliation.', updated_at = $3,
             completed_at = NULL, lease_owner = NULL, lease_expires_at = NULL WHERE id = $4`,
          [reference, canonicalJson({ ...prior, conflictingReferences: [...references, reference] }), new Date().toISOString(), command.id],
        );
        await insertAuditLogAsync(tx, {
          actor: { actorType: "system", actorId: "durable-dispatch" }, entityType: "outbox_command", entityId: command.id,
          action: "outbox.late_reference_conflict", before: { status: current.status, resolution: current.errorType },
          after: { status: "reconciling", reconciliationStatus: "pending", referenceRecorded: true },
        });
        return "conflict";
      }, { requireTopLevel: true });
    } catch (error) {
      if (attempt >= 2 || !isRetryableDurablePreDispatchDatabaseError(error)) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

export async function renewDurableOutboxClaim(db: AppDatabase, command: OutboxCommand<unknown, string>, now = new Date().toISOString()) {
  if (!usesDurableOutboxDispatch(command)) return false;
  const expiresAt = new Date(Date.parse(now) + 30_000).toISOString();
  const updated = await db.execute(
    `UPDATE outbox_commands SET lease_expires_at = LEAST($1, response_json::jsonb ->> 'deadline')
     WHERE id = $2 AND tenant_id = $3 AND domain = $4 AND command_type = $5
       AND lease_owner = $6 AND status = 'processing' AND lease_expires_at > $7 AND privacy_erased_at IS NULL
       AND response_json::jsonb ->> 'attempt' = $6
       AND lease_expires_at < LEAST($1, response_json::jsonb ->> 'deadline')`,
    [expiresAt, command.id, command.tenantId, command.domain, command.commandType, command.leaseOwner, now],
  );
  return Number(updated.changes) === 1;
}

async function settleOutboxFailure(db: AppDatabase, command: OutboxCommand, error: unknown, time?: string) {
  const alert = isHomesMatchAlert(command);
  const notSent = alert && (error instanceof HomesMatchAlertNotSentError || error instanceof ProviderResponseError);
  const rejected = notSent || (isRegistrationDelivery(command) && error instanceof TemporaryRegistrationRejection);
  // Retry only settlement under the original lease. A rejected send has no receipt to reconcile.
  for (let attempt = 0, backoff = 25; ; attempt++, backoff = Math.min(500, backoff * 2)) {
    try {
      return await settleOutboxClaim(db, command, time, async tx => {
        if (rejected && !alert) {
          // The claim is locked. Release the marker and schedule the retry in one transaction.
          await tx.execute("UPDATE outbox_commands SET response_json = NULL WHERE id = $1", [command.id]);
        }
        let current = await getOutboxCommand(tx, command.id);
        const send = homesMatchAlertSend(current);
        if (send?.homesMatchAlertSend === "started") {
          // WhatsApp's own receipt outweighs its answer. After a rate limit "sent" can still turn into "failed", and then the planned try goes out.
          const mayFail = error instanceof ProviderResponseError && error.status === 429 && send.receipt?.status === "sent" && current.attempts < current.maxAttempts;
          if (notSent && (!send.receipt || mayFail)) current = await releaseHomesMatchAlertSend(tx, current, error instanceof ProviderResponseError ? error.response : undefined);
          // Used up tries do not tell what became of the alert, so it is not an ordinary dead letter.
          else if (send.receipt || !(error instanceof TransientProviderError) || current.attempts >= current.maxAttempts) {
            return await failOutboxCommand(tx, current, error instanceof AmbiguousProviderError ? error
              : new AmbiguousProviderError("Homes match alert outcome requires verification."), time);
          }
        }
        const unknown = singleSendStarted(current) && !(error instanceof AmbiguousProviderError);
        return await failOutboxCommand(tx, current, unknown ? unprovedSend(current) : error, time);
      }, { error });
    } catch (failure) {
      if (usesDurableOutboxDispatch(command)) {
        if (attempt >= 2 || !isRetryableDurablePreDispatchDatabaseError(failure)) throw failure;
        await delay(backoff);
        continue;
      }
      if (!rejected || !isRetryablePostgresError(failure)) throw failure;
      const remaining = Date.parse(command.leaseExpiresAt ?? "") - Date.now();
      if (!(remaining > 0)) throw failure;
      await delay(Math.min(backoff, remaining));
    }
  }
}

/**
 * Settles a message that is sent once for the claim that ran it. A claim that has since been taken over changes
 * nothing, unless its own mark is still there: it is then the only one that sent, so its answer is the evidence.
 */
async function settleSingleSendClaim<T>(
  db: AppDatabase, command: OutboxCommand, settle: (db: AppDatabase) => Promise<T>, failure: { error: unknown } | undefined,
): Promise<T | undefined> {
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE id = $1 FOR UPDATE", [command.id]);
    if (!row) return;
    if (row.privacy_erased_at) return await settle(transaction);
    if (row.status !== "processing" && row.status !== "reconciling") return;
    const owned = row.status === "processing" && row.lease_owner === command.leaseOwner;
    const sent = (mapOutbox(row).response as { claim?: string } | undefined)?.claim === command.leaseOwner;
    // No answer from the provider settles nothing once another claim has the command.
    if (!owned && (!sent || (failure && isAmbiguousProviderFailure(failure.error)))) return;
    if (!owned) {
      await transaction.execute(
        `UPDATE outbox_commands SET status = 'processing', reconciliation_status = 'none', lease_owner = $1, lease_expires_at = $2 WHERE id = $3`,
        [command.leaseOwner, command.leaseExpiresAt, command.id],
      );
    }
    // A definite failure proves nothing was taken, so the mark goes with it and the usual retry still sends.
    if (sent && failure && !isAmbiguousProviderFailure(failure.error)) {
      await transaction.execute("UPDATE outbox_commands SET response_json = NULL WHERE id = $1", [command.id]);
    }
    return await settle(transaction);
  });
}

async function settleOutboxClaim<T>(
  db: AppDatabase, command: OutboxCommand, time: string | undefined, settle: (db: AppDatabase) => Promise<T>,
  failure?: { error: unknown },
): Promise<T | undefined> {
  if (isSentOnce(command)) return await settleSingleSendClaim(db, command, settle, failure);
  if (!usesFencedOutboxClaim(command)) return await settle(db);
  const heldClaim = isHomesMatchAlert(command);
  return await db.transaction(async (transaction) => {
    const leaseExpiresAt = await lockMessageClaim(transaction, command);
    if (leaseExpiresAt && (heldClaim || leaseExpiresAt > (time ?? new Date().toISOString()))) return await settle(transaction);
    // A deletion closed it while it was being sent. Its result is still recorded.
    if (await transaction.queryOne("SELECT id FROM outbox_commands WHERE id = $1 AND status = 'cancelled' AND error_type = 'privacy_erased_in_flight'", [command.id])) return await settle(transaction);
  });
}

async function runScheduledOutbox(
  db: AppDatabase, command: OutboxCommand, withScope: TaskWakeOutboxHandler, clock: () => string,
): Promise<void> {
  try {
    await db.transaction((transaction) => withScope(transaction, command, async (work) => {
      const now = clock();
      if (!await renewScheduledClaim(transaction, command, now)) return;
      if (command.expiredFinalClaim) {
        const failed = await failOutboxCommand(transaction, command, new Error("Scheduled work exhausted its lease attempts."), now);
        await work.recordFailure(failed, now);
        return;
      }
      const response = await withExecutionTrace("outbox", command, () => work.execute(now));
      const finishedAt = clock();
      if (!await renewScheduledClaim(transaction, command, finishedAt)) throw new Error("Scheduled work lease expired.");
      await completeOutboxCommand(transaction, command.id, { response, now: finishedAt });
    }));
  } catch (error) {
    await db.transaction((transaction) => withScope(transaction, command, async (work) => {
      const now = clock();
      if (!await renewScheduledClaim(transaction, command, now)) return;
      if (error instanceof DeferredCommandError) {
        await deferOutboxCommand(transaction, command, error.until, now, error.response);
        return;
      }
      // A task wake has no external send and its settlement is transactional, so a dropped connection is safe to retry.
      const retryable = isTransientProviderFailure(error) || isRetryablePostgresError(error)
        || command.commandType === NEO_TASK_WAKE_COMMAND && isDatabaseConnectionLoss(error);
      const failure = retryable ? new TransientProviderError("Scheduled work needs a retry.") : new Error("Scheduled work failed.");
      const failed = await failOutboxCommand(transaction, command, failure, now);
      await work.recordFailure(failed, now);
    }));
  }
}

async function renewScheduledClaim(db: AppDatabase, command: OutboxCommand, now: string): Promise<boolean> {
  if (!command.leaseOwner) return false;
  const renewed = await db.execute(
    `UPDATE outbox_commands SET lease_expires_at = $1
     WHERE id = $2 AND tenant_id = $3 AND command_type = $4
       AND status = 'processing' AND lease_owner = $5 AND lease_expires_at > $6`,
    [new Date(Date.parse(now) + 30_000).toISOString(), command.id, command.tenantId, command.commandType, command.leaseOwner, now],
  );
  return Number(renewed.changes) === 1;
}

export async function replayInboxEvent(db: AppDatabase, id: string, actor: AuditActor, now: string = new Date().toISOString()): Promise<InboxEvent> {
  return await db.transaction(async (transaction) => {
    const before = await getInboxEvent(transaction, id);
    if (!["dead_letter"].includes(before.status)) throw new Error("Only dead-letter inbox events can be replayed.");
    const changed = await transaction.execute(
      "UPDATE inbox_events SET status = 'pending', attempts = 0, next_attempt_at = $1, error_type = NULL, error_message = NULL, updated_at = $2 WHERE id = $3 AND status = 'dead_letter' AND privacy_erased_at IS NULL",
      [now, now, id],
    );
    if (Number(changed.changes) !== 1) throw new Error("Inbox event is no longer available for replay.");
    const after = await getInboxEvent(transaction, id);
    await insertAuditLogAsync(transaction, { actor, action: "inbox.replayed", entityType: "inbox_event", entityId: id, before, after });
    return after;
  });
}

export async function replayOutboxCommand(db: AppDatabase, id: string, actor: AuditActor, now: string = new Date().toISOString()): Promise<OutboxCommand> {
  return await db.transaction(async (transaction) => {
    // Locked, so the checks below see what a replay or a send that ran meanwhile made of it.
    if (transaction.dialect === "postgres") await transaction.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE", [id]);
    const before = await getOutboxCommand(transaction, id);
    if (before.commandType === "payout_transfer") throw new Error("Payout transfers require a fresh provider not-found check before replay.");
    if (before.commandType === "payment_refund") throw new Error("Payment refunds require signed provider evidence before replay.");
    if (before.commandType === NEO_NOTIFICATION) throw new Error("Proactive notifications cannot be replayed through the generic outbox.");
    if (before.commandType === NEO_APPLICATION_MESSAGE) throw new Error("Programme messages require verified provider evidence before reconciliation.");
    if (before.commandType === NEO_SCHEDULED_COMMAND) throw new Error("Scheduled actions cannot be replayed through the generic outbox.");
    if (before.commandType === NEO_TASK_WAKE_COMMAND) throw new Error("Task wakes cannot be replayed through the generic outbox.");
    if (usesDurableOutboxDispatch(before)) throw new Error("Durable dispatch commands cannot be replayed through the generic outbox.");
    if (isRegistrationDelivery(before) && (before.status === "reconciling" || before.response)) {
      throw new Error("WhatsApp registration delivery requires verified provider evidence and cannot be replayed.");
    }
    if (before.status === "reconciling" && isSentOnce(before) && !isHomesMatchAlert(before)) throw new Error(UNKNOWN_SINGLE_SEND);
    if (!["dead_letter", "reconciling"].includes(before.status)) throw new Error("Only dead-letter or reconciling outbox commands can be replayed.");
    const alert = isHomesMatchAlert(before);
    const send = homesMatchAlertSend(before);
    if (alert && (before.status === "reconciling" || send?.homesMatchAlertSend === "started" || (send?.receipt && send.receipt.status !== "failed"))) {
      throw new Error("WhatsApp may have this match alert. Resolve its outcome before it is sent again.");
    }
    const changed = await transaction.execute(
      `UPDATE outbox_commands SET status = 'pending', attempts = 0, next_attempt_at = $1, reconciliation_status = 'none',
       provider_reference = CASE WHEN $4 THEN NULL ELSE provider_reference END,
       error_type = NULL, error_message = NULL, updated_at = $2 WHERE id = $3 AND status IN ('dead_letter', 'reconciling') AND privacy_erased_at IS NULL`,
      // The old reference names a message that did not arrive. It must not settle the next attempt.
      [now, now, id, alert],
    );
    if (Number(changed.changes) !== 1) throw new Error("Outbox command is no longer available for replay.");
    const after = await getOutboxCommand(transaction, id);
    await insertAuditLogAsync(transaction, { actor, action: "outbox.replayed", entityType: "outbox_command", entityId: id,
      before: alert ? homesMatchAlertSnapshot(before) : before, after: alert ? homesMatchAlertSnapshot(after) : after });
    return after;
  });
}

type DurableResolutionOutcome = "succeeded" | "failed" | "not_received";
type VerifiedDurableOutboxObservation = {
  observedAt: string;
  connectionGeneration: number;
  providerReference?: string;
  finalityAt?: string;
};
export type DurableOutboxEvidence = Readonly<VerifiedDurableOutboxObservation & {
  verified: true;
  commandId: string;
  contractVersion: string;
  tenantId: string;
  targetId: string;
  attempt: string;
  outcome: DurableResolutionOutcome;
  source: "provider_receipt" | "provider_final_non_receipt";
}>;
const verifiedDurableOutboxEvidence = new WeakSet<DurableOutboxEvidence>();

function hasLiveDispatchClaim(command: OutboxCommand, attempt: string, now: string): boolean {
  const marker = dispatchMarker(command);
  return !command.privacyErasedAt && command.status === "processing" && command.leaseOwner === attempt
    && !!command.leaseExpiresAt && command.leaseExpiresAt > now && marker?.attempt === attempt && marker.deadline > now;
}

/** Compose with a registered provider's read-only evidence lookup, never request data. */
export function createDurableOutboxEvidenceVerifier(
  lookup: (command: OutboxCommand, marker: Readonly<DispatchMarker>, outcome: DurableResolutionOutcome, reference?: string) =>
    Promise<VerifiedDurableOutboxObservation | undefined>,
) {
  return async (
    db: AppDatabase, id: string, outcome: DurableResolutionOutcome, clock: string | (() => string),
    reference?: string, dispatchAttempt?: string,
  ) => {
    const command = await getOutboxCommand(db, id);
    const marker = dispatchMarker(command);
    if (command.privacyErasedAt) return { status: "erased", outcome: "unknown" } as const;
    const now = () => typeof clock === "function" ? clock() : clock;
    const eligible = (row: OutboxCommand, time: string) => dispatchAttempt === undefined
      ? row.status === "reconciling"
      : outcome === "succeeded" && !!reference && row.providerReference === reference && hasLiveDispatchClaim(row, dispatchAttempt, time);
    if (!marker || !eligible(command, now())) {
      throw new Error("Durable dispatch is not available for evidence lookup.");
    }
    let lookupResult: { observed: VerifiedDurableOutboxObservation | undefined } | { error: unknown };
    try {
      lookupResult = { observed: await lookup(command, Object.freeze(marker), outcome, reference) };
    } catch (error) {
      lookupResult = { error };
    }
    const current = await getOutboxCommand(db, id);
    if (current.privacyErasedAt) return { status: "erased", outcome: "unknown" } as const;
    if ("error" in lookupResult) throw lookupResult.error;
    const { observed } = lookupResult;
    const time = now();
    if (!observed || !isCanonicalQueueInstant(time) || !isCanonicalQueueInstant(observed.observedAt) || observed.observedAt > time
        || !eligible(current, time) || current.domain !== command.domain || current.commandType !== command.commandType
        || current.actionId !== command.actionId || current.idempotencyKey !== command.idempotencyKey
        || dispatchMarker(current)?.deadline !== marker.deadline) {
      throw new Error("Provider lookup did not verify the original attempt.");
    }
    const evidence: DurableOutboxEvidence = Object.freeze({
      ...observed, verified: true, commandId: command.id, contractVersion: command.commandContractVersion,
      tenantId: command.tenantId, targetId: command.provider, attempt: marker.attempt, outcome,
      source: outcome === "not_received" ? "provider_final_non_receipt" : "provider_receipt",
    });
    if (!matchesDurableEvidence(current, evidence, outcome, reference, time)) {
      throw new Error("Provider lookup did not verify the original attempt.");
    }
    verifiedDurableOutboxEvidence.add(evidence);
    return evidence;
  };
}

function matchesDurableEvidence(
  command: OutboxCommand, evidence: DurableOutboxEvidence, outcome: DurableResolutionOutcome, reference: string | undefined, now: string,
): boolean {
  const marker = dispatchMarker(command);
  const binding = command.payload as { connectionGeneration?: number } | undefined;
  const generation = binding?.connectionGeneration;
  if (!marker || command.privacyErasedAt || evidence.commandId !== command.id || evidence.tenantId !== command.tenantId
      || evidence.attempt !== marker.attempt || evidence.targetId !== command.provider
      || evidence.contractVersion !== command.commandContractVersion || generation === undefined || !Number.isSafeInteger(generation)
      || generation < 1 || evidence.connectionGeneration !== generation
      || evidence.outcome !== outcome || evidence.observedAt > now || evidence.providerReference !== reference) return false;
  if (outcome === "not_received") {
    return command.providerReference === undefined && reference === undefined && !!evidence.finalityAt
      && isCanonicalQueueInstant(evidence.finalityAt) && evidence.finalityAt >= marker.deadline
      && evidence.observedAt >= evidence.finalityAt && now >= marker.deadline;
  }
  return !!reference && (!command.providerReference || command.providerReference === reference);
}

export type DurableProviderOutcome = DurableResolutionOutcome | "unknown" | "closed_as_unknown";

/** An unsent command has no provider outcome. */
export function durableProviderOutcome(command: OutboxCommand<unknown, string>): DurableProviderOutcome | undefined {
  if (!usesDurableOutboxDispatch(command)) return undefined;
  if (command.errorType === "ProviderOutcomeClosedUnknown" || command.errorType === "ErasedAttemptClosedUnknown") return "closed_as_unknown";
  if (command.status === "completed") return "succeeded";
  if (command.errorType === "ProviderAttemptNotReceived") return "not_received";
  if (command.errorType === "ReconciliationFailed") return "failed";
  if (command.status === "reconciling" || durableOutboxDispatchStarted(command)) return "unknown";
}

export async function previewDurableOutboxClose(db: AppDatabase, id: string, erased: boolean) {
  const command = await getOutboxCommand(db, id);
  return {
    providerOutcome: durableProviderOutcome(command),
    providerReference: command.privacyErasedAt ? undefined : command.providerReference,
    available: (usesDurableOutboxDispatch(command) || command.commandType === NEO_NOTIFICATION)
      && command.status === "reconciling" && Boolean(command.privacyErasedAt) === erased,
    revision: sha256(canonicalJson({ erased, command })),
  };
}

export async function closeErasedDurableOutboxReconciliation(
  db: AppDatabase, id: string, actor: AuditActor, note: string, now = new Date().toISOString(), revision?: string,
) {
  return closeDurableOutboxUnknown(db, id, actor, note, true, now, revision);
}

export async function closeDurableOutboxReconciliationUnknown(
  db: AppDatabase, id: string, actor: AuditActor, note: string, now = new Date().toISOString(), revision?: string,
) {
  return closeDurableOutboxUnknown(db, id, actor, note, false, now, revision);
}

export async function requireOperationsAdmin(tx: AppDatabase, actor: AuditActor) {
  const operator = actor.actorType !== "admin" ? undefined : await tx.queryOne<{ roles_json: string }>(
    "SELECT roles_json FROM users WHERE id = $1 AND identity_state = 'active' FOR SHARE", [actor.actorId],
  );
  const roles: unknown = operator ? JSON.parse(operator.roles_json) : [];
  if (!Array.isArray(roles) || !roles.some((role) => role === "ops_admin" || role === "super_admin")) {
    throw new Error("Only an operations administrator can close a dispatch case.");
  }
}

async function closeDurableOutboxUnknown(
  db: AppDatabase, id: string, actor: AuditActor, note: string, erased: boolean, now: string, revision?: string,
) {
  const reason = required(note, "Operator note");
  if (reason.length > 1000) throw new Error("Operator note must be at most 1000 characters.");
  return db.transaction(async (tx) => {
    await requireOperationsAdmin(tx, actor);
    const row = await tx.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE id = $1 FOR UPDATE", [id]);
    if (!row || !usesDurableOutboxDispatch({ commandType: row.command_type })
        || Boolean(row.privacy_erased_at) !== erased || row.status !== "reconciling") {
      throw new Error("Dispatch case is unavailable.");
    }
    if (!revision) throw new Error("A preview revision is required.");
    if (revision !== sha256(canonicalJson({ erased, command: mapOutbox(row) }))) {
      throw new Error("Dispatch case changed. Preview it again before applying.");
    }
    await tx.execute(
      `UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'none',
         error_type = $1, error_message = NULL, updated_at = $2 WHERE id = $3`,
      [erased ? "ErasedAttemptClosedUnknown" : "ProviderOutcomeClosedUnknown", now, id],
    );
    await insertAuditLogAsync(tx, {
      actor, action: erased ? "outbox.erased_case_closed" : "outbox.unknown_outcome_closed",
      entityType: "outbox_command", entityId: id,
      before: { status: "reconciling" }, after: { providerOutcome: "unknown", resolution: "closed_by_operator", note: reason },
    });
    return { id, providerOutcome: "unknown", resolution: "closed_by_operator" } as const;
  });
}

export async function resolveOutboxReconciliation(
  db: AppDatabase,
  id: string,
  input: {
    outcome: "succeeded" | "failed" | "not_received";
    providerReference?: string;
    evidence?: DurableOutboxEvidence | { verified: true; contractVersion: string; providerReference: string };
    actor: AuditActor;
    note: string;
    now?: string;
  },
): Promise<OutboxCommand> {
  const before = await getOutboxCommand(db, id);
  const durable = usesDurableOutboxDispatch(before);
  if (before.commandType === "payout_transfer") throw new Error("Payout transfers require the evidence-backed payout reconciliation flow.");
  if (before.commandType === "payment_refund") throw new Error("Payment refunds require the evidence-backed adjustment flow.");
  const lateMessageDelivery = input.outcome === "succeeded" && before.status === "dead_letter"
    && (before.commandType === NEO_APPLICATION_MESSAGE || before.commandType === NEO_NOTIFICATION || isHomesMatchAlert(before));
  // Staff looked at the courier: a booking that ended without an answer is not there, so another one may go out.
  const endedBooking = input.outcome === "failed" && before.status === "dead_letter" && before.commandType === "logistics_book" && before.reconciliationStatus !== "failed";
  if (before.status !== "reconciling" && !lateMessageDelivery && !endedBooking) throw new Error("Only reconciling outbox commands can be resolved.");
  // A note alone never proves a send failed. Only the signed receipt of the latest attempt can do that.
  if (input.outcome !== "succeeded" && isSentOnce(before)) {
    const send = homesMatchAlertSend(before);
    const latest = send?.receipts?.[send.receiptDigests.length - 1];
    if (input.outcome !== "failed" || latest?.status !== "failed" || !input.evidence?.verified
      || input.evidence.contractVersion !== before.commandContractVersion || latest.providerReference !== input.providerReference
      || input.evidence.providerReference !== latest.providerReference) throw new Error(UNKNOWN_SINGLE_SEND);
  }
  // A saved search alert is settled only by its provider receipt, never by a supplied reference or note.
  if (before.aggregateType === "retention_notification" && !input.evidence?.verified && !await db.queryOne(
    "SELECT 1 FROM buyer_notification_deliveries WHERE outbox_command_id = $1 AND trigger_type = 'quote_expiry'", [id])) {
    throw new Error("Saved search alerts are reconciled only from a verified provider receipt.");
  }
  const note = required(input.note, "Reconciliation note");
  const now = input.now ?? new Date().toISOString();
  let providerReference: string | undefined;
  if (input.outcome === "not_received" && !durable) throw new Error("This outbox command does not support absent-attempt evidence.");
  const durableEvidence = durable ? input.evidence as DurableOutboxEvidence | undefined : undefined;
  if (durable) {
    const reference = input.providerReference ?? before.providerReference;
    if (!durableEvidence || !verifiedDurableOutboxEvidence.has(durableEvidence)
        || !matchesDurableEvidence(before, durableEvidence, input.outcome, reference, now)) {
      throw new Error("Durable dispatch reconciliation requires evidence for the original attempt.");
    }
    providerReference = reference;
  }
  if (input.outcome === "succeeded") {
    providerReference = input.providerReference ?? before.providerReference;
    const registeredEvidence = Boolean(before.commandType !== NEO_APPLICATION_MESSAGE && input.evidence?.verified
      && input.evidence.providerReference === providerReference
      && input.evidence.contractVersion === before.commandContractVersion);
    if (!providerReference || (!registeredEvidence && !await hasLocalProviderEvidence(db, before, providerReference))) {
      throw new Error("Cannot mark reconciliation succeeded without matching local payment, shipment, or message evidence.");
    }
  }
  if (before.commandType === NEO_NOTIFICATION) {
    if (!input.providerReference || !input.evidence?.verified || input.evidence.contractVersion !== before.commandContractVersion
      || input.evidence.providerReference !== input.providerReference || !await db.queryOne(
        `SELECT 1 FROM neo_notification_attempts attempt JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
         WHERE delivery.outbox_id = $1 AND attempt.provider_reference = $2 AND attempt.state = ANY($3::text[])`,
        [id, input.providerReference, input.outcome === "failed" ? ["failed"] : ["accepted", "delivered", "read"]],
      )) throw new Error("Notification reconciliation requires a verified delivery receipt.");
  }
  if (before.commandType === NEO_APPLICATION_MESSAGE && input.outcome === "failed") {
    const reportedReference = input.providerReference ?? before.providerReference;
    if (!reportedReference || !await db.queryOne(
      `SELECT 1 FROM neo_application_messages message
       JOIN neo_application_message_delivery_events delivery ON delivery.workspace_id = message.workspace_id AND delivery.message_id = message.id
       WHERE message.workspace_id = $1 AND message.outbox_id = $2 AND message.id = $3 AND message.status = 'failed'
         AND message.provider_reference = $4 AND delivery.provider_reference = $4 AND delivery.route_key = $5 AND delivery.status IN ('failed', 'bounced')`,
      [before.tenantId, before.id, before.actionId, reportedReference, before.provider],
    )) throw new Error("Programme message failure requires a verified delivery receipt.");
  }
  return await db.transaction(async (transaction) => {
    if (durableEvidence) {
      const row = await transaction.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE id = $1 FOR UPDATE", [id]);
      if (!row || row.status !== "reconciling"
          || !matchesDurableEvidence(mapOutbox(row), durableEvidence, input.outcome, providerReference, now)) {
        throw new Error("Durable dispatch reconciliation evidence no longer matches the original attempt.");
      }
    }
    const changed = input.outcome === "succeeded"
      ? await transaction.execute(
        `UPDATE outbox_commands SET status = 'completed', reconciliation_status = 'succeeded',
         provider_reference = CASE WHEN privacy_erased_at IS NULL THEN $1 ELSE NULL END,
         error_type = NULL, error_message = $2, completed_at = $3, updated_at = $4 WHERE id = $5
           AND (status = 'reconciling' OR ($6 AND status = 'dead_letter'))
           AND (NOT $7 OR (privacy_erased_at IS NULL AND (provider_reference IS NULL OR provider_reference = $1)))`,
        [providerReference, note, now, now, id, lateMessageDelivery, durable],
      )
      : await transaction.execute(
        `UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'failed', error_type = $6,
         error_message = $1, updated_at = $2, provider_reference = CASE
           WHEN privacy_erased_at IS NULL THEN COALESCE($4, provider_reference) ELSE provider_reference END
         WHERE id = $3 AND (status = 'reconciling' OR ($7 AND status = 'dead_letter' AND reconciliation_status <> 'failed'))
           AND (NOT $5 OR (privacy_erased_at IS NULL AND (provider_reference IS NULL OR provider_reference = $4)))`,
        [note, now, id, providerReference ?? null, durable, input.outcome === "not_received" ? "ProviderAttemptNotReceived" : "ReconciliationFailed", endedBooking],
      );
    if (Number(changed.changes) !== 1) throw new Error("Outbox command is no longer available for reconciliation.");
    let after = await getOutboxCommand(transaction, id);
    if (input.outcome === "failed") after = await releaseHomesMatchAlertSend(transaction, after);
    const snapshot = (command: OutboxCommand) => command.commandType === NEO_NOTIFICATION || command.commandType === NEO_APPLICATION_MESSAGE || usesDurableOutboxDispatch(command)
      ? { status: command.status, reconciliationStatus: command.reconciliationStatus }
      : isHomesMatchAlert(command) ? homesMatchAlertSnapshot(command) : command;
    await insertAuditLogAsync(transaction, {
      actor: input.actor, action: `outbox.reconciliation_${input.outcome}`, entityType: "outbox_command", entityId: id,
      before: snapshot(before), after: durableEvidence ? {
        status: after.status, reconciliationStatus: after.reconciliationStatus,
        evidence: {
          commandId: durableEvidence.commandId, outcome: durableEvidence.outcome, observedAt: durableEvidence.observedAt,
          source: durableEvidence.source, connectionGeneration: durableEvidence.connectionGeneration,
          contractVersion: durableEvidence.contractVersion, finalityAt: durableEvidence.finalityAt,
        },
      } : snapshot(after),
    });
    return after;
  });
}

export async function queueSnapshot(db: AppDatabase): Promise<{ inbox: Record<string, number>; outbox: Record<string, number>; oldestInboxAt?: string; oldestOutboxAt?: string }> {
  const counts = await db.query<{ kind: "inbox" | "outbox"; status: string; count: number }>(
    `SELECT 'inbox' AS kind, status, COUNT(*) AS count FROM inbox_events GROUP BY status
     UNION ALL SELECT 'outbox', status, COUNT(*) FROM outbox_commands GROUP BY status`,
  );
  const oldest = await db.queryOne<{ inbox: string | null; outbox: string | null }>(
    `SELECT (SELECT MIN(created_at) FROM inbox_events WHERE status NOT IN ('completed','dead_letter')) AS inbox,
       (SELECT MIN(created_at) FROM outbox_commands WHERE status NOT IN ('completed','dead_letter','cancelled')
           AND (NOT (command_type = ANY($1::text[])) OR privacy_erased_at IS NULL)) AS outbox`,
    [DURABLE_DISPATCH_COMMAND_TYPES],
  );
  const countFor = (kind: "inbox" | "outbox") => Object.fromEntries(
    counts.filter((row) => row.kind === kind).map((row) => [row.status, row.count]),
  );
  return { inbox: countFor("inbox"), outbox: countFor("outbox"), oldestInboxAt: oldest?.inbox ?? undefined, oldestOutboxAt: oldest?.outbox ?? undefined };
}

export async function getInboxEvent<T = unknown, TEventType extends string = InboxEventType>(db: AppDatabase, id: string): Promise<InboxEvent<T, TEventType>> {
  const row = await db.queryOne<InboxRow>("SELECT * FROM inbox_events WHERE id = $1", [id]);
  if (!row) throw new Error(`Inbox event not found: ${id}`);
  return mapInbox(row) as InboxEvent<T, TEventType>;
}

export async function getOutboxCommand<T = unknown, TCommandType extends string = OutboxCommandType>(db: AppDatabase, id: string): Promise<OutboxCommand<T, TCommandType>> {
  const row = await db.queryOne<OutboxRow>("SELECT * FROM outbox_commands WHERE id = $1", [id]);
  if (!row) throw new Error(`Outbox command not found: ${id}`);
  return mapOutbox(row) as OutboxCommand<T, TCommandType>;
}

function mapInbox(row: InboxRow): InboxEvent {
  return { id: row.id, tenantId: row.tenant_id, domain: row.domain, eventContractVersion: row.event_contract_version,
    provider: row.provider, eventType: row.event_type as InboxEventType, providerEventId: row.provider_event_id,
    conversationKey: row.conversation_key, occurredAt: row.occurred_at, providerSequence: row.provider_sequence ?? undefined,
    receiptOrder: row.receipt_order, traceId: storedExecutionTraceId(row.trace_id, row.id), payload: JSON.parse(row.payload_json), payloadHash: row.payload_hash, status: row.status,
    attempts: row.attempts, maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at, leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined, errorType: row.error_type ?? undefined, errorMessage: row.error_message ?? undefined,
    result: row.result_json ? JSON.parse(row.result_json) : undefined, completedAt: row.completed_at ?? undefined,
    outcome: row.outcome ?? undefined, writeEligible: Boolean(row.write_eligible),
    createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapOutbox(row: OutboxRow): OutboxCommand {
  return { id: row.id, tenantId: row.tenant_id, domain: row.domain, commandContractVersion: row.command_contract_version,
    commandType: row.command_type as OutboxCommandType, aggregateType: row.aggregate_type, aggregateId: row.aggregate_id,
    actionId: row.action_id ?? undefined, payload: JSON.parse(row.canonical_payload_json), idempotencyKey: row.idempotency_key,
    orderingSequence: row.ordering_sequence, priority: row.priority ?? 100, provider: row.provider, status: row.status, attempts: row.attempts,
    maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at, leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined, providerReference: row.provider_reference ?? undefined,
    response: row.response_json ? JSON.parse(row.response_json) : undefined, reconciliationStatus: row.reconciliation_status,
    ...(row.privacy_erased_at && DURABLE_DISPATCH_COMMAND_TYPES.includes(row.command_type) ? { privacyErasedAt: row.privacy_erased_at } : {}),
    errorType: row.error_type ?? undefined, errorMessage: row.error_message ?? undefined, traceId: storedExecutionTraceId(row.trace_id, row.id),
    completedAt: row.completed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.lease_exhausted ? { expiredFinalClaim: true } : {}) };
}

function canonicalJson(value: unknown): string { return JSON.stringify(canonicalValue(value)); }
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
export function isRetryablePostgresError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "40001" || code === "40P01" || code === "55P03";
}

export function isRetryableDurablePreDispatchDatabaseError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return isRetryablePostgresError(error) || code === "08006" || code === "57P01" || code === "53300" || code === "57014";
}

function isDatabaseConnectionLoss(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  // The driver reports an already dropped socket by message alone.
  return /^(?:08\w{3}|57P0[123]|53300|EPIPE|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/.test(code ?? "")
    || /connection terminated|not queryable/i.test(errorMessage(error));
}

export function isTransientProviderFailure(error: unknown): boolean {
  if (error instanceof UploadStorageTimeoutError) error = error.cause;
  if (error instanceof TransientProviderError) return true;
  if (error instanceof Error && /^(?:AbortError|TimeoutError)$/i.test(error.name)) return true;
  const message = errorMessage(error);
  // "Conversation state conflict;": another lane changed the chat first, and the handler rolled back.
  return /abort|timeout|timed out|temporar|rate limit|\b(?:429|502|503|504)\b|ECONNRESET|ENOTFOUND|network|^Conversation state conflict;/i.test(message);
}
export function isAmbiguousProviderFailure(error: unknown): boolean {
  if (error instanceof UploadStorageTimeoutError) error = error.cause;
  if (error instanceof AmbiguousProviderError) return true;
  if (error instanceof ProviderResponseError || error instanceof TransientProviderError) return false;
  return error instanceof Error && /^(?:AbortError|TimeoutError)$/i.test(error.name)
    || /abort|connection|econn|fetch failed|network|socket|timed?\s*out|timeout/i.test(errorMessage(error));
}

function retryAt(attempt: number, now: string, seed: string, extraWait = 0): string {
  const base = Math.min(60_000, 500 * (2 ** Math.max(0, attempt - 1)));
  const jitter = Number.parseInt(sha256(seed).slice(0, 4), 16) % Math.max(1, Math.floor(base / 4));
  return new Date(Date.parse(now) + base + jitter + extraWait).toISOString();
}
function errorName(error: unknown): string { return error instanceof Error ? error.name : "Error"; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function required(value: string | undefined, label: string): string { const text = value?.trim(); if (!text) throw new Error(`${label} is required.`); return text; }
function isUniqueViolation(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "23505" || /unique constraint|unique violation/i.test(typed?.message ?? "");
}

async function hasLocalProviderEvidence(db: AppDatabase, command: OutboxCommand, providerReference: string): Promise<boolean> {
  if (command.commandType === NEO_APPLICATION_MESSAGE) {
    return Boolean(await db.queryOne(
      `SELECT 1 FROM neo_application_messages message WHERE workspace_id = $1 AND outbox_id = $2 AND id = $3
       AND provider_reference = $4 AND status IN ('accepted', 'delivered')
       AND (NOT $5 OR (message.status = 'delivered' AND EXISTS (
         SELECT 1 FROM neo_application_message_delivery_events receipt
         WHERE receipt.workspace_id = message.workspace_id AND receipt.message_id = message.id
           AND receipt.provider_reference = $4 AND receipt.route_key = $6 AND receipt.status = 'delivered'
       )))`,
      [command.tenantId, command.id, command.actionId, providerReference, command.status === "dead_letter", command.provider],
    ));
  }
  if (command.commandType === "payment_initialize") {
    const paymentId = (command.payload as { paymentId?: string }).paymentId;
    return Boolean(paymentId && await db.queryOne("SELECT id FROM payments WHERE id = $1 AND provider_reference = $2", [paymentId, providerReference]));
  }
  if (command.commandType === "logistics_book") {
    const orderId = (command.payload as { orderId?: string }).orderId;
    return Boolean(orderId && await db.queryOne("SELECT id FROM shipments WHERE order_id = $1 AND provider_reference = $2", [orderId, providerReference]));
  }
  if (command.commandType === "logistics_quote") {
    const orderId = (command.payload as { orderId?: string }).orderId;
    return Boolean(orderId && await db.queryOne("SELECT id FROM shipment_quotes WHERE order_id = $1 AND provider_reference = $2", [orderId, providerReference]));
  }
  if (command.commandType === "whatsapp_send") {
    return Boolean(await db.queryOne("SELECT id FROM message_events WHERE provider_message_id = $1 AND raw_payload LIKE $2", [providerReference, `%\"commandId\":\"${command.id}\"%`]));
  }
  return false;
}
