import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getUser } from "../commerce/commerce";
import { restoreOrderAfterWonChargeback } from "../commerce/payment-adjustments";
import { getPayout, type PayoutRecord } from "../commerce/payouts";
import type { AppDatabase } from "./db";
import { getOutboxCommand, type InboxEvent, type OutboxCommand } from "./durable-queue";
import {
  closeNeverSentPayoutCommands,
  confirmPayoutTransferFromEvidence,
  getPayoutTransferAttempt,
  markPayoutTransferReconciling,
  payoutEvidenceConflict,
  payoutTransferAttemptsForPayout,
  payoutTransferOperationsQueue,
  rejectPayoutTransferFromEvidence,
  withPayoutLocks,
  type PayoutTransferAttempt,
  type PayoutTransferCommandPayload,
} from "./payout-execution";
import type {
  PayoutProvider,
  PayoutProviderBalance,
  PayoutTransferProviderEvent,
  PayoutTransferProviderStatus,
  PayoutTransferStatusResult,
} from "./payout-provider";

export type PayoutReconciliationEvidence = {
  id: string;
  attemptId?: string;
  inboxEventId?: string;
  provider: string;
  providerEventId?: string;
  evidenceType: "callback" | "poll" | "manual";
  providerStatus: PayoutTransferProviderStatus;
  providerReference?: string;
  idempotencyKey?: string;
  amount?: number;
  currency?: string;
  outcome: "applied" | "observed" | "duplicate" | "conflict" | "unmatched" | "manual_exception";
  note: string;
  actor: AuditActor;
  occurredAt: string;
  createdAt: string;
};

export type PayoutProviderBalanceSnapshot = PayoutProviderBalance & {
  id: string;
  provider: string;
  actor: AuditActor;
  createdAt: string;
};

export type StoppedPayout = {
  payout: PayoutRecord;
  /** Every attempt provably stopped before the provider, so staff may return the payout to the normal checks. */
  canReopen: boolean;
};

type EvidenceRow = {
  id: string; payout_transfer_attempt_id: string | null; inbox_event_id: string | null; provider: string;
  provider_event_id: string | null; evidence_type: PayoutReconciliationEvidence["evidenceType"];
  provider_status: PayoutTransferProviderStatus; provider_reference: string | null; idempotency_key: string | null;
  amount: number | null; currency: string | null; outcome: PayoutReconciliationEvidence["outcome"];
  note: string; actor_type: AuditActor["actorType"]; actor_id: string; occurred_at: string; created_at: string;
};

type BalanceRow = {
  id: string; provider: string; currency: "NGN"; available: number; pending: number; provider_reference: string | null;
  actor_type: AuditActor["actorType"]; actor_id: string; observed_at: string; created_at: string;
};

export async function processPayoutCallbackEvent(
  db: AppDatabase,
  inboxEvent: InboxEvent<PayoutTransferProviderEvent>,
): Promise<{ outcome: PayoutReconciliationEvidence["outcome"]; attemptId?: string; status?: string }> {
  const event = inboxEvent.payload;
  const actor: AuditActor = { actorType: "provider", actorId: inboxEvent.provider };
  const attempt = await findAttempt(db, inboxEvent.provider, event.providerReference, event.idempotencyKey);
  if (!attempt) {
    await recordEvidence(db, {
      inboxEventId: inboxEvent.id, provider: inboxEvent.provider, providerEventId: event.eventId, evidenceType: "callback",
      providerStatus: event.status, providerReference: event.providerReference, idempotencyKey: event.idempotencyKey,
      amount: event.amount, currency: event.currency, outcome: "unmatched", note: "Signed payout callback did not match a local transfer attempt.",
      actor, occurredAt: event.occurredAt,
    });
    return { outcome: "unmatched" };
  }

  const mismatch = evidenceMismatch(attempt, inboxEvent.provider, event);
  if (mismatch) {
    await recordEvidence(db, { attemptId: attempt.id, inboxEventId: inboxEvent.id, provider: inboxEvent.provider,
      providerEventId: event.eventId, evidenceType: "callback", providerStatus: event.status,
      providerReference: event.providerReference, idempotencyKey: event.idempotencyKey, amount: event.amount,
      currency: event.currency, outcome: "conflict", note: mismatch, actor, occurredAt: event.occurredAt });
    return { outcome: "conflict", attemptId: attempt.id, status: attempt.status };
  }

  const result = await applyEvidence(db, attempt, {
    status: event.status, providerReference: event.providerReference, amount: event.amount, currency: event.currency,
    observedAt: event.occurredAt,
  }, actor, `Signed ${inboxEvent.provider} payout callback ${event.eventId}.`);
  await recordEvidence(db, { attemptId: attempt.id, inboxEventId: inboxEvent.id, provider: inboxEvent.provider,
    providerEventId: event.eventId, evidenceType: "callback", providerStatus: event.status,
    providerReference: event.providerReference, idempotencyKey: event.idempotencyKey, amount: event.amount,
    currency: event.currency, outcome: result.outcome, note: result.note, actor, occurredAt: event.occurredAt });
  return { outcome: result.outcome, attemptId: attempt.id, status: (await getPayoutTransferAttempt(db, attempt.id)).status };
}

export async function pollPayoutTransferAttempt(
  db: AppDatabase,
  input: { attemptId: string; actor: AuditActor; provider: PayoutProvider; note: string },
): Promise<{ attempt: PayoutTransferAttempt; evidence: PayoutReconciliationEvidence }> {
  await assertOperationsAdmin(db, input.actor);
  const attempt = await getPayoutTransferAttempt(db, input.attemptId);
  if (attempt.provider !== input.provider.name) throw new Error("Payout attempt belongs to a different provider.");
  const note = required(input.note, "Reconciliation note");
  const result = await input.provider.getTransferStatus({ idempotencyKey: attempt.idempotencyKey, providerReference: attempt.providerReference });
  validateProviderStatus(result);
  const mismatch = statusMismatch(attempt, result);
  const applied = mismatch
    ? { outcome: "conflict" as const, note: mismatch }
    : await applyEvidence(db, attempt, result, { actorType: "provider", actorId: input.provider.name }, note);
  const evidence = await recordEvidence(db, { attemptId: attempt.id, provider: input.provider.name,
    evidenceType: "poll", providerStatus: result.status, providerReference: result.providerReference,
    idempotencyKey: attempt.idempotencyKey, amount: result.amount, currency: result.currency,
    outcome: applied.outcome, note: `${note} ${applied.note}`.trim(), actor: input.actor, occurredAt: result.observedAt });
  return { attempt: await getPayoutTransferAttempt(db, attempt.id), evidence };
}

export async function safelyReplayPayoutTransfer(
  db: AppDatabase,
  input: { attemptId: string; actor: AuditActor; note: string; now?: string },
): Promise<OutboxCommand<PayoutTransferCommandPayload>> {
  await assertOperationsAdmin(db, input.actor);
  const now = input.now ?? new Date().toISOString();
  const note = required(input.note, "Replay note");
  return await db.withAdvisoryLock(`payout-reconciliation:${input.attemptId}`, async () => {
    const attempt = await getPayoutTransferAttempt(db, input.attemptId);
    if (attempt.status !== "reconciling" || !attempt.outboxCommandId) throw new Error("Only a reconciling payout attempt can be replayed.");
    const latest = await db.queryOne<EvidenceRow>(
      "SELECT * FROM payout_reconciliation_evidence WHERE payout_transfer_attempt_id = $1 AND evidence_type = 'poll' ORDER BY created_at DESC, id DESC LIMIT 1",
      [attempt.id],
    );
    if (!latest || latest.provider_status !== "not_found" || latest.outcome !== "observed" || Date.parse(now) - Date.parse(latest.created_at) > 5 * 60_000) {
      throw new Error("A fresh provider not-found poll is required before payout replay.");
    }
    const command = await getOutboxCommand<PayoutTransferCommandPayload>(db, attempt.outboxCommandId);
    if (!["dead_letter", "reconciling"].includes(command.status)) throw new Error("Payout command is not awaiting replay.");
    await db.transaction(async (transaction) => {
      await transaction.execute(
        `UPDATE outbox_commands SET status = 'pending', attempts = 0, next_attempt_at = $1, reconciliation_status = 'none',
         error_type = NULL, error_message = NULL, updated_at = $2 WHERE id = $3 AND status IN ('dead_letter', 'reconciling')`,
        [now, now, command.id],
      );
      await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.transfer_replayed_after_not_found", entityType: "payout_transfer_attempt", entityId: attempt.id,
        before: { attempt, command, providerEvidence: mapEvidence(latest) }, after: { command: await getOutboxCommand(transaction, command.id), note } });
    });
    return await getOutboxCommand<PayoutTransferCommandPayload>(db, command.id);
  });
}

export async function resolvePayoutTransferManually(
  db: AppDatabase,
  input: { attemptId: string; actor: AuditActor; outcome: "paid" | "failed"; note: string; providerReference?: string; manualException?: boolean },
): Promise<PayoutTransferAttempt> {
  const admin = await assertOperationsAdmin(db, input.actor);
  const note = required(input.note, "Manual resolution note");
  const attempt = await getPayoutTransferAttempt(db, input.attemptId);
  if (input.outcome === "paid") {
    if (!input.providerReference && !input.manualException) throw new Error("Provider reference or an explicitly audited manual exception is required to mark a payout paid.");
    if (input.manualException && !admin.roles.includes("super_admin")) throw new Error("Super admin access is required for a manual paid exception.");
    const providerReference = input.providerReference?.trim() || `manual-exception:${attempt.id}`;
    await confirmPayoutTransferFromEvidence(db, { attemptId: attempt.id, providerReference, actor: input.actor, note });
  } else {
    await rejectPayoutTransferFromEvidence(db, { attemptId: attempt.id, providerReference: input.providerReference, actor: input.actor, note });
  }
  await recordEvidence(db, { attemptId: attempt.id, provider: attempt.provider, evidenceType: "manual",
    providerStatus: input.outcome === "paid" ? "succeeded" : "failed", providerReference: input.providerReference,
    idempotencyKey: attempt.idempotencyKey, amount: attempt.amount, currency: attempt.currency,
    outcome: input.manualException ? "manual_exception" : "applied", note, actor: input.actor, occurredAt: new Date().toISOString() });
  return await getPayoutTransferAttempt(db, attempt.id);
}

/**
 * Returns a stopped payout to the normal checks. It sends nothing: the owner must confirm the recipient and amount
 * again. Refused whenever any earlier attempt may have reached the provider.
 */
export async function reopenPayoutTransfer(
  db: AppDatabase,
  input: { payoutId: string; actor: AuditActor; note: string },
): Promise<PayoutRecord> {
  await assertOperationsAdmin(db, input.actor);
  const note = required(input.note, "Reopen note");
  const { paymentId } = await getPayout(db, input.payoutId);
  if (!paymentId) throw new Error("This payout has no payment to check.");
  return await withPayoutLocks(db, paymentId, [input.payoutId], async () => await db.transaction(async (transaction) => {
    const payout = await getPayout(transaction, input.payoutId);
    const attempts = await payoutTransferAttemptsForPayout(transaction, payout.id);
    if (attempts.some((attempt) => ["queued", "processing", "reconciling"].includes(attempt.status))) throw new Error("This payout still has an active transfer attempt.");
    const now = new Date().toISOString();
    await closeNeverSentPayoutCommands(transaction, attempts, now);
    // A chargeback won before #798 left its order disputed, which holds the payout for good.
    const orderRestored = await restoreOrderAfterWonChargeback(transaction, paymentId, input.actor);
    const stopped = ["failed", "processing"].includes(payout.status) && attempts.length > 0;
    if (!stopped && !(payout.status === "held" && orderRestored)) throw new Error("This payout is not waiting for operations to reopen it.");
    await transaction.execute(
      "UPDATE payouts SET status = 'held', amount = 0, reason = $1, updated_at = $2 WHERE id = $3 AND status IN ('failed', 'processing', 'held', 'dispute_held')",
      ["Operations confirmed the provider was never called. The payout is going through the normal checks again.", now, payout.id],
    );
    const reopened = await getPayout(transaction, payout.id);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.transfer_reopened", entityType: "payout", entityId: payout.id, before: { payout, attempts }, after: { payout: reopened, orderRestored, note } });
    return reopened;
  }));
}

/** Payouts that will not move again without staff: failed, processing with nothing live, or held after an old win. */
async function stoppedPayouts(db: AppDatabase): Promise<StoppedPayout[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT payout.id FROM payouts payout INNER JOIN orders order_record ON order_record.id = payout.order_id
     WHERE payout.status = 'failed'
        OR (payout.status = 'processing' AND NOT EXISTS (SELECT 1 FROM payout_transfer_attempts attempt
              WHERE attempt.payout_id = payout.id AND attempt.status IN ('queued', 'processing', 'reconciling')))
        OR (payout.status IN ('held', 'dispute_held') AND order_record.status = 'disputed' AND EXISTS (SELECT 1 FROM payment_adjustment_evidence evidence
              WHERE evidence.payment_id = payout.payment_id AND evidence.provider_status = 'won' AND evidence.outcome = 'applied'))
     ORDER BY payout.updated_at, payout.id LIMIT 200`,
  );
  const stopped: StoppedPayout[] = [];
  for (const { id } of rows) {
    const payout = await getPayout(db, id);
    const attempts = await payoutTransferAttemptsForPayout(db, id);
    stopped.push({ payout, canReopen: attempts.every((attempt) => attempt.neverSent) && (attempts.length > 0 || payout.status === "held") });
  }
  return stopped;
}

export async function refreshPayoutProviderBalance(
  db: AppDatabase,
  input: { actor: AuditActor; provider: PayoutProvider },
): Promise<PayoutProviderBalanceSnapshot> {
  await assertOperationsAdmin(db, input.actor);
  const balance = await input.provider.getBalance();
  if (balance.currency !== "NGN" || !Number.isSafeInteger(balance.available) || balance.available < 0 || !Number.isSafeInteger(balance.pending) || balance.pending < 0 || !Number.isFinite(Date.parse(balance.observedAt))) {
    throw new Error("Provider returned an invalid payout balance.");
  }
  const now = new Date().toISOString();
  const id = randomUUID();
  await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO payout_provider_balance_snapshots
       (id, provider, currency, available, pending, provider_reference, actor_type, actor_id, observed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, input.provider.name, balance.currency, balance.available, balance.pending, balance.providerReference ?? null,
        input.actor.actorType, input.actor.actorId, balance.observedAt, now],
    );
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.provider_balance_observed", entityType: "payout_provider_balance", entityId: id, before: null, after: { ...balance, provider: input.provider.name } });
  });
  return { id, provider: input.provider.name, actor: input.actor, createdAt: now, ...balance };
}

export async function payoutReconciliationOperationsPage(db: AppDatabase): Promise<{
  attempts: PayoutTransferAttempt[];
  evidence: PayoutReconciliationEvidence[];
  balances: PayoutProviderBalanceSnapshot[];
  stopped: StoppedPayout[];
}> {
  const attempts = await payoutTransferOperationsQueue(db);
  const evidence = (await db.query<EvidenceRow>("SELECT * FROM payout_reconciliation_evidence ORDER BY created_at DESC, id DESC LIMIT 200")).map(mapEvidence);
  const balances = (await db.query<BalanceRow>(
    `SELECT b.* FROM payout_provider_balance_snapshots b
     WHERE NOT EXISTS (SELECT 1 FROM payout_provider_balance_snapshots newer WHERE newer.provider = b.provider AND newer.currency = b.currency AND (newer.observed_at > b.observed_at OR (newer.observed_at = b.observed_at AND newer.id > b.id)))
     ORDER BY b.provider, b.currency`,
  )).map(mapBalance);
  return { attempts, evidence, balances, stopped: await stoppedPayouts(db) };
}

async function applyEvidence(
  db: AppDatabase,
  attempt: PayoutTransferAttempt,
  result: PayoutTransferStatusResult,
  actor: AuditActor,
  note: string,
): Promise<{ outcome: "applied" | "observed" | "duplicate" | "conflict"; note: string }> {
  // Recorded as a conflict, this evidence also ends any claim that the provider was never called.
  if (result.status !== "not_found" && attempt.status !== "paid") {
    const conflict = await payoutEvidenceConflict(db, attempt);
    if (conflict) return { outcome: "conflict", note: conflict };
  }
  if (attempt.status === "paid") {
    if (result.status === "succeeded" && (!result.providerReference || result.providerReference === attempt.providerReference)) {
      if (attempt.providerReference) await confirmPayoutTransferFromEvidence(db, { attemptId: attempt.id, providerReference: attempt.providerReference, actor, note });
      return { outcome: "duplicate", note: "Provider evidence confirms the already-paid attempt and resolves any stranded command." };
    }
    return { outcome: "conflict", note: "Provider evidence conflicts with the terminal paid attempt and was not applied." };
  }
  if (result.status === "succeeded") {
    const providerReference = result.providerReference ?? attempt.providerReference;
    if (!providerReference) return { outcome: "conflict", note: "Successful provider evidence has no transfer reference." };
    await confirmPayoutTransferFromEvidence(db, { attemptId: attempt.id, providerReference, actor, note });
    return { outcome: "applied", note: "Provider success was applied without issuing another transfer." };
  }
  if (result.status === "failed") {
    if (attempt.status === "failed") return { outcome: "duplicate", note: "Provider failure confirms the already-failed attempt." };
    await rejectPayoutTransferFromEvidence(db, { attemptId: attempt.id, providerReference: result.providerReference, actor, note });
    return { outcome: "applied", note: "Provider failure was applied without retrying the transfer." };
  }
  if (attempt.status === "failed") return { outcome: "conflict", note: "Non-terminal provider evidence cannot reopen a failed attempt." };
  if (result.status === "pending" && ["queued", "processing"].includes(attempt.status)) {
    await markPayoutTransferReconciling(db, attempt.id, note);
  }
  return { outcome: "observed", note: result.status === "not_found" ? "Provider reports no transfer for the stable idempotency key." : "Provider outcome remains unresolved; no transfer was retried." };
}

async function recordEvidence(db: AppDatabase, input: {
  attemptId?: string; inboxEventId?: string; provider: string; providerEventId?: string;
  evidenceType: PayoutReconciliationEvidence["evidenceType"]; providerStatus: PayoutTransferProviderStatus;
  providerReference?: string; idempotencyKey?: string; amount?: number; currency?: string;
  outcome: PayoutReconciliationEvidence["outcome"]; note: string; actor: AuditActor; occurredAt: string;
}): Promise<PayoutReconciliationEvidence> {
  if (input.providerEventId) {
    const existing = await db.queryOne<EvidenceRow>("SELECT * FROM payout_reconciliation_evidence WHERE provider = $1 AND provider_event_id = $2", [input.provider, input.providerEventId]);
    if (existing) return mapEvidence(existing);
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO payout_reconciliation_evidence
       (id, payout_transfer_attempt_id, inbox_event_id, provider, provider_event_id, evidence_type, provider_status,
        provider_reference, idempotency_key, amount, currency, outcome, note, details_json, actor_type, actor_id, occurred_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [id, input.attemptId ?? null, input.inboxEventId ?? null, input.provider, input.providerEventId ?? null,
        input.evidenceType, input.providerStatus, input.providerReference ?? null, input.idempotencyKey ?? null,
        input.amount ?? null, input.currency ?? null, input.outcome, input.note,
        JSON.stringify({ source: input.evidenceType, status: input.providerStatus, outcome: input.outcome }),
        input.actor.actorType, input.actor.actorId, input.occurredAt, now],
    );
    if (input.attemptId) await transaction.execute(
      "UPDATE payout_transfer_attempts SET last_provider_status = $1, last_evidence_at = $2, updated_at = $3 WHERE id = $4",
      [input.providerStatus, now, now, input.attemptId],
    );
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.reconciliation_evidence_recorded", entityType: "payout_reconciliation_evidence", entityId: id, before: null,
      after: { attemptId: input.attemptId, provider: input.provider, providerEventId: input.providerEventId, evidenceType: input.evidenceType,
        providerStatus: input.providerStatus, providerReference: input.providerReference, amount: input.amount, currency: input.currency, outcome: input.outcome, note: input.note } });
  });
  return mapEvidence((await db.queryOne<EvidenceRow>("SELECT * FROM payout_reconciliation_evidence WHERE id = $1", [id]))!);
}

async function findAttempt(db: AppDatabase, provider: string, providerReference?: string, idempotencyKey?: string): Promise<PayoutTransferAttempt | undefined> {
  const row = providerReference
    ? await db.queryOne<{ id: string }>("SELECT id FROM payout_transfer_attempts WHERE provider = $1 AND provider_reference = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [provider, providerReference])
    : undefined;
  const byKey = row ?? (idempotencyKey ? await db.queryOne<{ id: string }>("SELECT id FROM payout_transfer_attempts WHERE provider = $1 AND idempotency_key = $2", [provider, idempotencyKey]) : undefined);
  return byKey ? await getPayoutTransferAttempt(db, byKey.id) : undefined;
}

function evidenceMismatch(attempt: PayoutTransferAttempt, provider: string, event: PayoutTransferProviderEvent): string | undefined {
  if (attempt.provider !== provider) return "Payout callback provider does not match the transfer attempt.";
  if (event.idempotencyKey && event.idempotencyKey !== attempt.idempotencyKey) return "Payout callback idempotency key does not match the transfer attempt.";
  if (event.amount !== attempt.amount || event.currency !== attempt.currency) return "Payout callback amount or currency does not match the transfer attempt.";
  if (attempt.providerReference && event.providerReference && attempt.providerReference !== event.providerReference) return "Payout callback provider reference conflicts with existing evidence.";
  return undefined;
}

function statusMismatch(attempt: PayoutTransferAttempt, result: PayoutTransferStatusResult): string | undefined {
  if (result.amount !== undefined && result.amount !== attempt.amount) return "Provider status amount does not match the transfer attempt.";
  if (result.currency !== undefined && result.currency !== attempt.currency) return "Provider status currency does not match the transfer attempt.";
  if (attempt.providerReference && result.providerReference && attempt.providerReference !== result.providerReference) return "Provider status reference conflicts with existing evidence.";
  return undefined;
}

function validateProviderStatus(result: PayoutTransferStatusResult): void {
  if (!["pending", "succeeded", "failed", "not_found", "unknown"].includes(result.status) || !Number.isFinite(Date.parse(result.observedAt))) {
    throw new Error("Provider returned an invalid payout status.");
  }
  if (result.amount !== undefined && (!Number.isSafeInteger(result.amount) || result.amount <= 0)) throw new Error("Provider returned an invalid payout status amount.");
  if (result.currency !== undefined && result.currency !== "NGN") throw new Error("Provider returned an invalid payout status currency.");
}

async function assertOperationsAdmin(db: AppDatabase, actor: AuditActor) {
  if (actor.actorType !== "admin") throw new Error("Ops admin access is required.");
  const admin = await getUser(db, actor.actorId);
  if (!admin.roles.some((role) => role === "ops_admin" || role === "super_admin")) throw new Error("Ops admin access is required.");
  return admin;
}

function mapEvidence(row: EvidenceRow): PayoutReconciliationEvidence {
  return { id: row.id, attemptId: row.payout_transfer_attempt_id ?? undefined, inboxEventId: row.inbox_event_id ?? undefined,
    provider: row.provider, providerEventId: row.provider_event_id ?? undefined, evidenceType: row.evidence_type,
    providerStatus: row.provider_status, providerReference: row.provider_reference ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined, amount: row.amount ?? undefined, currency: row.currency ?? undefined,
    outcome: row.outcome, note: row.note, actor: { actorType: row.actor_type, actorId: row.actor_id },
    occurredAt: row.occurred_at, createdAt: row.created_at };
}

function mapBalance(row: BalanceRow): PayoutProviderBalanceSnapshot {
  return { id: row.id, provider: row.provider, currency: row.currency, available: row.available, pending: row.pending,
    providerReference: row.provider_reference ?? undefined, actor: { actorType: row.actor_type, actorId: row.actor_id },
    observedAt: row.observed_at, createdAt: row.created_at };
}

function required(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}
