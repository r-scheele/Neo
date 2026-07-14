import { createHash, randomUUID } from "node:crypto";

import { insertAuditLog, type AuditActor } from "./audit";
import { runInTransaction, type AppDatabase } from "./db";

export type InboxEventType = "whatsapp_message" | "whatsapp_status" | "payment_callback" | "logistics_callback";
export type InboxStatus = "pending" | "processing" | "retry" | "completed" | "dead_letter";
export type OutboxCommandType = "whatsapp_send" | "payment_initialize" | "logistics_book";
export type OutboxStatus = "pending" | "processing" | "retry" | "reconciling" | "completed" | "dead_letter" | "cancelled";
export type DeliveryMode = "direct" | "outbox";

type InboxRow = {
  id: string; provider: string; event_type: InboxEventType; provider_event_id: string; conversation_key: string;
  occurred_at: string; provider_sequence: string | null; receipt_order: number; payload_json: string; payload_hash: string;
  status: InboxStatus; attempts: number; max_attempts: number; next_attempt_at: string; lease_owner: string | null;
  lease_expires_at: string | null; error_type: string | null; error_message: string | null; result_json: string | null;
  completed_at: string | null; outcome: string | null; write_eligible: number; created_at: string; updated_at: string;
};

type OutboxRow = {
  id: string; command_type: OutboxCommandType; aggregate_type: string; aggregate_id: string; action_id: string | null;
  canonical_payload_json: string; idempotency_key: string; ordering_sequence: number; provider: string; status: OutboxStatus;
  attempts: number; max_attempts: number; next_attempt_at: string; lease_owner: string | null; lease_expires_at: string | null;
  provider_reference: string | null; response_json: string | null; reconciliation_status: "none" | "pending" | "succeeded" | "failed";
  error_type: string | null; error_message: string | null; trace_id: string; completed_at: string | null; created_at: string; updated_at: string;
};

export type InboxEvent<T = unknown> = {
  id: string; provider: string; eventType: InboxEventType; providerEventId: string; conversationKey: string;
  occurredAt: string; providerSequence?: string; receiptOrder: number; payload: T; payloadHash: string; status: InboxStatus;
  attempts: number; maxAttempts: number; nextAttemptAt: string; leaseOwner?: string; leaseExpiresAt?: string;
  errorType?: string; errorMessage?: string; result?: unknown; outcome?: string; writeEligible: boolean;
  completedAt?: string; createdAt: string; updatedAt: string;
};

export type OutboxCommand<T = unknown> = {
  id: string; commandType: OutboxCommandType; aggregateType: string; aggregateId: string; actionId?: string; payload: T;
  idempotencyKey: string; orderingSequence: number; provider: string; status: OutboxStatus; attempts: number; maxAttempts: number;
  nextAttemptAt: string; leaseOwner?: string; leaseExpiresAt?: string; providerReference?: string; response?: unknown;
  reconciliationStatus: "none" | "pending" | "succeeded" | "failed"; errorType?: string; errorMessage?: string;
  traceId: string; completedAt?: string; createdAt: string; updatedAt: string;
};

export class TransientProviderError extends Error {
  constructor(message: string) { super(message); this.name = "TransientProviderError"; }
}

export class AmbiguousProviderError extends Error {
  constructor(message: string, readonly providerReference?: string, readonly response?: unknown) {
    super(message);
    this.name = "AmbiguousProviderError";
  }
}

export function receiveInboxEvent<T>(db: AppDatabase, input: {
  provider: string; eventType: InboxEventType; providerEventId: string; conversationKey: string; occurredAt?: string;
  providerSequence?: string; payload: T; payloadHashSource?: string; now?: string; maxAttempts?: number;
}): { event: InboxEvent<T>; duplicate: boolean } {
  const now = input.now ?? new Date().toISOString();
  const existing = db.prepare("SELECT * FROM inbox_events WHERE provider = $1 AND event_type = $2 AND provider_event_id = $3")
    .get(input.provider, input.eventType, input.providerEventId) as InboxRow | undefined;
  if (existing) return { event: mapInbox(existing) as InboxEvent<T>, duplicate: true };

  try {
    return runInTransaction(db, () => {
      const duplicate = db.prepare("SELECT * FROM inbox_events WHERE provider = $1 AND event_type = $2 AND provider_event_id = $3")
        .get(input.provider, input.eventType, input.providerEventId) as InboxRow | undefined;
      if (duplicate) return { event: mapInbox(duplicate) as InboxEvent<T>, duplicate: true };
      const payloadJson = canonicalJson(input.payload);
      const receipt = db.prepare(
        "UPDATE queue_sequences SET next_value = next_value + 1 WHERE name = 'inbox_receipt' RETURNING next_value - 1 AS next",
      ).get() as { next: number };
      const id = randomUUID();
      db.prepare(
        `INSERT INTO inbox_events (
          id, provider, event_type, provider_event_id, conversation_key, occurred_at, provider_sequence, receipt_order,
          payload_json, payload_hash, status, attempts, max_attempts, next_attempt_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', 0, $11, $12, $13, $14)`,
      ).run(id, input.provider, input.eventType, input.providerEventId, input.conversationKey, input.occurredAt ?? now,
        input.providerSequence ?? null, receipt.next, payloadJson, sha256(input.payloadHashSource ?? payloadJson), input.maxAttempts ?? 8, now, now, now);
      return { event: getInboxEvent<T>(db, id), duplicate: false };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const duplicate = db.prepare("SELECT * FROM inbox_events WHERE provider = $1 AND event_type = $2 AND provider_event_id = $3")
      .get(input.provider, input.eventType, input.providerEventId) as InboxRow | undefined;
    if (!duplicate) throw error;
    return { event: mapInbox(duplicate) as InboxEvent<T>, duplicate: true };
  }
}

export function enqueueOutboxCommand<T>(db: AppDatabase, input: {
  commandType: OutboxCommandType; aggregateType: string; aggregateId: string; actionId?: string; payload: T;
  idempotencyKey: string; orderingSequence: number; provider: string; traceId?: string; now?: string; maxAttempts?: number;
}): { command: OutboxCommand<T>; duplicate: boolean } {
  return runInTransaction(db, () => {
    const existing = db.prepare("SELECT * FROM outbox_commands WHERE idempotency_key = $1").get(input.idempotencyKey) as OutboxRow | undefined;
    if (existing) return { command: mapOutbox(existing) as OutboxCommand<T>, duplicate: true };
    const now = input.now ?? new Date().toISOString();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO outbox_aggregate_sequences (aggregate_type, aggregate_id, next_value)
       VALUES ($1, $2, $3) ON CONFLICT (aggregate_type, aggregate_id) DO NOTHING`,
    ).run(input.aggregateType, input.aggregateId, input.orderingSequence);
    const sequenceRow = db.prepare(
      `UPDATE outbox_aggregate_sequences
       SET next_value = CASE WHEN next_value < $1 THEN $2 ELSE next_value + 1 END
       WHERE aggregate_type = $3 AND aggregate_id = $4 RETURNING next_value - 1 AS next`,
    ).get(input.orderingSequence + 1, input.orderingSequence + 1, input.aggregateType, input.aggregateId) as { next: number };
    db.prepare(
      `INSERT INTO outbox_commands (
        id, command_type, aggregate_type, aggregate_id, action_id, canonical_payload_json, idempotency_key,
        ordering_sequence, provider, status, attempts, max_attempts, next_attempt_at, reconciliation_status,
        trace_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 0, $10, $11, 'none', $12, $13, $14)`,
    ).run(id, input.commandType, input.aggregateType, input.aggregateId, input.actionId ?? null, canonicalJson(input.payload),
      required(input.idempotencyKey, "Outbox idempotency key"), sequenceRow.next, input.provider, input.maxAttempts ?? 8,
      now, input.traceId ?? randomUUID(), now, now);
    return { command: getOutboxCommand<T>(db, id), duplicate: false };
  });
}

export function claimNextInboxEvent(db: AppDatabase, workerId: string, options: { now?: string; leaseMs?: number } = {}): InboxEvent | undefined {
  const now = options.now ?? new Date().toISOString();
  const leaseExpiresAt = new Date(Date.parse(now) + (options.leaseMs ?? 30_000)).toISOString();
  return runInTransaction(db, () => {
    if (db.dialect === "postgres") {
      const claimed = db.prepare(
        `WITH candidate AS (
           SELECT event.id FROM inbox_events event
           WHERE ((event.status IN ('pending', 'retry') AND event.next_attempt_at <= $1)
             OR (event.status = 'processing' AND event.lease_expires_at <= $2))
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
                 OR ((event.provider_sequence IS NULL OR earlier.provider_sequence IS NULL)
                   AND (earlier.occurred_at < event.occurred_at OR (earlier.occurred_at = event.occurred_at AND earlier.receipt_order < event.receipt_order))))
           )
           ORDER BY event.occurred_at, event.receipt_order
           FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE inbox_events event SET status = 'processing', attempts = event.attempts + 1,
           lease_owner = $4, lease_expires_at = $5, error_type = NULL, error_message = NULL, updated_at = $6
         FROM candidate WHERE event.id = candidate.id RETURNING event.*`,
      ).get(now, now, now, workerId, leaseExpiresAt, now) as InboxRow | undefined;
      return claimed ? mapInbox(claimed) : undefined;
    }
    const row = db.prepare(
      `SELECT * FROM inbox_events
       WHERE ((status IN ('pending', 'retry') AND next_attempt_at <= $1) OR (status = 'processing' AND lease_expires_at <= $2))
       AND NOT EXISTS (SELECT 1 FROM inbox_events active WHERE active.conversation_key = inbox_events.conversation_key
         AND active.id <> inbox_events.id AND active.status = 'processing' AND active.lease_expires_at > $3)
       ORDER BY occurred_at ASC, receipt_order ASC LIMIT 1`,
    ).get(now, now, now) as InboxRow | undefined;
    if (!row) return undefined;
    const result = db.prepare(
      `UPDATE inbox_events SET status = 'processing', attempts = attempts + 1, lease_owner = $1, lease_expires_at = $2,
       error_type = NULL, error_message = NULL, updated_at = $3
       WHERE id = $4 AND ((status IN ('pending', 'retry') AND next_attempt_at <= $5) OR (status = 'processing' AND lease_expires_at <= $6))`,
    ).run(workerId, leaseExpiresAt, now, row.id, now, now);
    return Number(result.changes) === 1 ? getInboxEvent(db, row.id) : undefined;
  });
}

export function claimNextOutboxCommand(db: AppDatabase, workerId: string, options: { now?: string; leaseMs?: number } = {}): OutboxCommand | undefined {
  const now = options.now ?? new Date().toISOString();
  const leaseExpiresAt = new Date(Date.parse(now) + (options.leaseMs ?? 30_000)).toISOString();
  return runInTransaction(db, () => {
    if (db.dialect === "postgres") {
      const claimed = db.prepare(
        `WITH candidate AS (
           SELECT command.id FROM outbox_commands command
           WHERE ((command.status IN ('pending', 'retry') AND command.next_attempt_at <= $1)
             OR (command.status = 'processing' AND command.lease_expires_at <= $2))
           AND NOT EXISTS (
             SELECT 1 FROM outbox_commands earlier
             WHERE earlier.aggregate_type = command.aggregate_type AND earlier.aggregate_id = command.aggregate_id
               AND earlier.ordering_sequence < command.ordering_sequence
               AND earlier.status NOT IN ('completed', 'cancelled')
           )
           ORDER BY command.created_at, command.ordering_sequence
           FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE outbox_commands command SET status = 'processing', attempts = command.attempts + 1,
           lease_owner = $3, lease_expires_at = $4, error_type = NULL, error_message = NULL, updated_at = $5
         FROM candidate WHERE command.id = candidate.id RETURNING command.*`,
      ).get(now, now, workerId, leaseExpiresAt, now) as OutboxRow | undefined;
      return claimed ? mapOutbox(claimed) : undefined;
    }
    const row = db.prepare(
      `SELECT command.* FROM outbox_commands command
       WHERE ((command.status IN ('pending', 'retry') AND command.next_attempt_at <= $1)
          OR (command.status = 'processing' AND command.lease_expires_at <= $2))
       AND NOT EXISTS (
         SELECT 1 FROM outbox_commands earlier
         WHERE earlier.aggregate_type = command.aggregate_type AND earlier.aggregate_id = command.aggregate_id
           AND earlier.ordering_sequence < command.ordering_sequence
           AND earlier.status NOT IN ('completed', 'cancelled')
       )
       ORDER BY command.created_at ASC, command.ordering_sequence ASC LIMIT 1`,
    ).get(now, now) as OutboxRow | undefined;
    if (!row) return undefined;
    const result = db.prepare(
      `UPDATE outbox_commands SET status = 'processing', attempts = attempts + 1, lease_owner = $1, lease_expires_at = $2,
       error_type = NULL, error_message = NULL, updated_at = $3
       WHERE id = $4 AND ((status IN ('pending', 'retry') AND next_attempt_at <= $5) OR (status = 'processing' AND lease_expires_at <= $6))`,
    ).run(workerId, leaseExpiresAt, now, row.id, now, now);
    return Number(result.changes) === 1 ? getOutboxCommand(db, row.id) : undefined;
  });
}

export function completeInboxEvent(db: AppDatabase, id: string, result?: unknown, now: string = new Date().toISOString(), outcome = "processed"): InboxEvent {
  const changed = db.prepare(
    `UPDATE inbox_events SET status = 'completed', result_json = $1, outcome = $2, completed_at = $3, lease_owner = NULL,
     lease_expires_at = NULL, updated_at = $4 WHERE id = $5 AND status = 'processing'`,
  ).run(result === undefined ? null : canonicalJson(result), outcome, now, now, id);
  if (Number(changed.changes) !== 1) throw new Error("Inbox event is not claimed for completion.");
  return getInboxEvent(db, id);
}

export function completeOutboxCommand(db: AppDatabase, id: string, input: { providerReference?: string; response?: unknown; now?: string } = {}): OutboxCommand {
  const now = input.now ?? new Date().toISOString();
  const changed = db.prepare(
    `UPDATE outbox_commands SET status = 'completed', provider_reference = COALESCE($1, provider_reference), response_json = $2,
     reconciliation_status = CASE WHEN reconciliation_status = 'pending' THEN 'succeeded' ELSE reconciliation_status END,
     completed_at = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = $4
     WHERE id = $5 AND status IN ('processing', 'reconciling')`,
  ).run(input.providerReference ?? null, input.response === undefined ? null : canonicalJson(input.response), now, now, id);
  if (Number(changed.changes) !== 1) throw new Error("Outbox command is not claimable for completion.");
  return getOutboxCommand(db, id);
}

export function failInboxEvent(db: AppDatabase, event: InboxEvent, error: unknown, now: string = new Date().toISOString()): InboxEvent {
  const terminal = event.attempts >= event.maxAttempts || !isTransient(error);
  const status: InboxStatus = terminal ? "dead_letter" : "retry";
  const next = terminal ? now : retryAt(event.attempts, now, event.id);
  db.prepare(
    `UPDATE inbox_events SET status = $1, next_attempt_at = $2, lease_owner = NULL, lease_expires_at = NULL,
     error_type = $3, error_message = $4, updated_at = $5 WHERE id = $6 AND status = 'processing'`,
  ).run(status, next, errorName(error), errorMessage(error), now, event.id);
  return getInboxEvent(db, event.id);
}

export function failOutboxCommand(db: AppDatabase, command: OutboxCommand, error: unknown, now: string = new Date().toISOString()): OutboxCommand {
  if (error instanceof AmbiguousProviderError) {
    db.prepare(
      `UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', provider_reference = COALESCE($1, provider_reference),
       response_json = $2, lease_owner = NULL, lease_expires_at = NULL, error_type = $3, error_message = $4, updated_at = $5
       WHERE id = $6 AND status = 'processing'`,
    ).run(error.providerReference ?? null, error.response === undefined ? null : canonicalJson(error.response), error.name, error.message, now, command.id);
    return getOutboxCommand(db, command.id);
  }
  const terminal = command.attempts >= command.maxAttempts || !isTransient(error);
  const status: OutboxStatus = terminal ? "dead_letter" : "retry";
  db.prepare(
    `UPDATE outbox_commands SET status = $1, next_attempt_at = $2, lease_owner = NULL, lease_expires_at = NULL,
     error_type = $3, error_message = $4, updated_at = $5 WHERE id = $6 AND status = 'processing'`,
  ).run(status, terminal ? now : retryAt(command.attempts, now, command.id), errorName(error), errorMessage(error), now, command.id);
  return getOutboxCommand(db, command.id);
}

export async function runDurableWorkerOnce(db: AppDatabase, handlers: {
  inbox: (event: InboxEvent) => Promise<unknown> | unknown;
  outbox: (command: OutboxCommand) => Promise<{ providerReference?: string; response?: unknown } | void> | { providerReference?: string; response?: unknown } | void;
}, options: { workerId?: string; now?: string; afterHandler?: (kind: "inbox" | "outbox", id: string) => void } = {}): Promise<{ inbox?: InboxEvent; outbox?: OutboxCommand }> {
  const workerId = options.workerId ?? `worker-${process.pid}`;
  const inbox = claimNextInboxEvent(db, workerId, { now: options.now });
  if (inbox) {
    try {
      const result = await db.withAdvisoryLock(`conversation:${inbox.conversationKey}`, () => handlers.inbox(inbox));
      options.afterHandler?.("inbox", inbox.id);
      const outcome = typeof result === "object" && result && "outcome" in result ? String((result as { outcome: unknown }).outcome) : "processed";
      completeInboxEvent(db, inbox.id, result, options.now, outcome);
    } catch (error) {
      failInboxEvent(db, getInboxEvent(db, inbox.id), error, options.now);
    }
  }
  const outbox = claimNextOutboxCommand(db, workerId, { now: options.now });
  if (outbox) {
    try {
      const result = await handlers.outbox(outbox);
      options.afterHandler?.("outbox", outbox.id);
      completeOutboxCommand(db, outbox.id, { ...(result ?? {}), now: options.now });
    } catch (error) {
      failOutboxCommand(db, getOutboxCommand(db, outbox.id), error, options.now);
    }
  }
  return { inbox: inbox ? getInboxEvent(db, inbox.id) : undefined, outbox: outbox ? getOutboxCommand(db, outbox.id) : undefined };
}

export function replayInboxEvent(db: AppDatabase, id: string, actor: AuditActor, now: string = new Date().toISOString()): InboxEvent {
  const before = getInboxEvent(db, id);
  if (!['dead_letter'].includes(before.status)) throw new Error("Only dead-letter inbox events can be replayed.");
  db.prepare("UPDATE inbox_events SET status = 'pending', attempts = 0, next_attempt_at = $1, error_type = NULL, error_message = NULL, updated_at = $2 WHERE id = $3")
    .run(now, now, id);
  const after = getInboxEvent(db, id);
  insertAuditLog(db, { actor, action: "inbox.replayed", entityType: "inbox_event", entityId: id, before, after });
  return after;
}

export function replayOutboxCommand(db: AppDatabase, id: string, actor: AuditActor, now: string = new Date().toISOString()): OutboxCommand {
  const before = getOutboxCommand(db, id);
  if (!['dead_letter', 'reconciling'].includes(before.status)) throw new Error("Only dead-letter or reconciling outbox commands can be replayed.");
  db.prepare(
    `UPDATE outbox_commands SET status = 'pending', attempts = 0, next_attempt_at = $1, reconciliation_status = 'none',
     error_type = NULL, error_message = NULL, updated_at = $2 WHERE id = $3`,
  ).run(now, now, id);
  const after = getOutboxCommand(db, id);
  insertAuditLog(db, { actor, action: "outbox.replayed", entityType: "outbox_command", entityId: id, before, after });
  return after;
}

export function resolveOutboxReconciliation(
  db: AppDatabase,
  id: string,
  input: { outcome: "succeeded" | "failed"; providerReference?: string; actor: AuditActor; note: string; now?: string },
): OutboxCommand {
  const before = getOutboxCommand(db, id);
  if (before.status !== "reconciling") throw new Error("Only reconciling outbox commands can be resolved.");
  const note = required(input.note, "Reconciliation note");
  const now = input.now ?? new Date().toISOString();
  if (input.outcome === "succeeded") {
    const providerReference = input.providerReference ?? before.providerReference;
    if (!providerReference || !hasLocalProviderEvidence(db, before, providerReference)) {
      throw new Error("Cannot mark reconciliation succeeded without matching local payment, shipment, or message evidence.");
    }
    db.prepare(
      `UPDATE outbox_commands SET status = 'completed', reconciliation_status = 'succeeded', provider_reference = $1,
       error_type = NULL, error_message = $2, completed_at = $3, updated_at = $4 WHERE id = $5 AND status = 'reconciling'`,
    ).run(providerReference, note, now, now, id);
  } else {
    db.prepare(
      `UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'failed', error_type = 'ReconciliationFailed',
       error_message = $1, updated_at = $2 WHERE id = $3 AND status = 'reconciling'`,
    ).run(note, now, id);
  }
  const after = getOutboxCommand(db, id);
  insertAuditLog(db, { actor: input.actor, action: `outbox.reconciliation_${input.outcome}`, entityType: "outbox_command", entityId: id, before, after });
  return after;
}

export function queueSnapshot(db: AppDatabase): { inbox: Record<string, number>; outbox: Record<string, number>; oldestInboxAt?: string; oldestOutboxAt?: string } {
  const inbox = Object.fromEntries((db.prepare("SELECT status, COUNT(*) AS count FROM inbox_events GROUP BY status").all() as { status: string; count: number }[]).map((row) => [row.status, row.count]));
  const outbox = Object.fromEntries((db.prepare("SELECT status, COUNT(*) AS count FROM outbox_commands GROUP BY status").all() as { status: string; count: number }[]).map((row) => [row.status, row.count]));
  const oldestInbox = db.prepare("SELECT MIN(created_at) AS value FROM inbox_events WHERE status NOT IN ('completed', 'dead_letter')").get() as { value: string | null };
  const oldestOutbox = db.prepare("SELECT MIN(created_at) AS value FROM outbox_commands WHERE status NOT IN ('completed', 'dead_letter', 'cancelled')").get() as { value: string | null };
  return { inbox, outbox, oldestInboxAt: oldestInbox.value ?? undefined, oldestOutboxAt: oldestOutbox.value ?? undefined };
}

export function getInboxEvent<T = unknown>(db: AppDatabase, id: string): InboxEvent<T> {
  const row = db.prepare("SELECT * FROM inbox_events WHERE id = $1").get(id) as InboxRow | undefined;
  if (!row) throw new Error(`Inbox event not found: ${id}`);
  return mapInbox(row) as InboxEvent<T>;
}

export function getOutboxCommand<T = unknown>(db: AppDatabase, id: string): OutboxCommand<T> {
  const row = db.prepare("SELECT * FROM outbox_commands WHERE id = $1").get(id) as OutboxRow | undefined;
  if (!row) throw new Error(`Outbox command not found: ${id}`);
  return mapOutbox(row) as OutboxCommand<T>;
}

function mapInbox(row: InboxRow): InboxEvent {
  return { id: row.id, provider: row.provider, eventType: row.event_type, providerEventId: row.provider_event_id,
    conversationKey: row.conversation_key, occurredAt: row.occurred_at, providerSequence: row.provider_sequence ?? undefined,
    receiptOrder: row.receipt_order, payload: JSON.parse(row.payload_json), payloadHash: row.payload_hash, status: row.status,
    attempts: row.attempts, maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at, leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined, errorType: row.error_type ?? undefined, errorMessage: row.error_message ?? undefined,
    result: row.result_json ? JSON.parse(row.result_json) : undefined, completedAt: row.completed_at ?? undefined,
    outcome: row.outcome ?? undefined, writeEligible: Boolean(row.write_eligible),
    createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapOutbox(row: OutboxRow): OutboxCommand {
  return { id: row.id, commandType: row.command_type, aggregateType: row.aggregate_type, aggregateId: row.aggregate_id,
    actionId: row.action_id ?? undefined, payload: JSON.parse(row.canonical_payload_json), idempotencyKey: row.idempotency_key,
    orderingSequence: row.ordering_sequence, provider: row.provider, status: row.status, attempts: row.attempts,
    maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at, leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined, providerReference: row.provider_reference ?? undefined,
    response: row.response_json ? JSON.parse(row.response_json) : undefined, reconciliationStatus: row.reconciliation_status,
    errorType: row.error_type ?? undefined, errorMessage: row.error_message ?? undefined, traceId: row.trace_id,
    completedAt: row.completed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function canonicalJson(value: unknown): string { return JSON.stringify(canonicalValue(value)); }
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function isTransient(error: unknown): boolean {
  if (error instanceof TransientProviderError) return true;
  const message = errorMessage(error);
  return /timeout|timed out|temporar|rate limit|429|502|503|504|ECONNRESET|ENOTFOUND|network/i.test(message);
}
function retryAt(attempt: number, now: string, seed: string): string {
  const base = Math.min(60_000, 500 * (2 ** Math.max(0, attempt - 1)));
  const jitter = Number.parseInt(sha256(seed).slice(0, 4), 16) % Math.max(1, Math.floor(base / 4));
  return new Date(Date.parse(now) + base + jitter).toISOString();
}
function errorName(error: unknown): string { return error instanceof Error ? error.name : "Error"; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function required(value: string | undefined, label: string): string { const text = value?.trim(); if (!text) throw new Error(`${label} is required.`); return text; }
function isUniqueViolation(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "23505" || /unique constraint|unique violation/i.test(typed?.message ?? "");
}

function hasLocalProviderEvidence(db: AppDatabase, command: OutboxCommand, providerReference: string): boolean {
  if (command.commandType === "payment_initialize") {
    const paymentId = (command.payload as { paymentId?: string }).paymentId;
    return Boolean(paymentId && db.prepare("SELECT id FROM payments WHERE id = $1 AND provider_reference = $2").get(paymentId, providerReference));
  }
  if (command.commandType === "logistics_book") {
    const orderId = (command.payload as { orderId?: string }).orderId;
    return Boolean(orderId && db.prepare("SELECT id FROM shipments WHERE order_id = $1 AND provider_reference = $2").get(orderId, providerReference));
  }
  if (command.commandType === "whatsapp_send") {
    return Boolean(db.prepare("SELECT id FROM message_events WHERE provider_message_id = $1 AND raw_payload LIKE $2").get(providerReference, `%\"commandId\":\"${command.id}\"%`));
  }
  return false;
}
