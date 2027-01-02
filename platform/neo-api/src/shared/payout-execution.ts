import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getMerchant, getUser } from "../commerce/commerce";
import { getCreatorProfile } from "../commerce/creators";
import type { AppDatabase } from "./db";
import { AmbiguousProviderError, DeferredCommandError, enqueueOutboxCommand, getOutboxCommand, isRetryablePostgresError, type OutboxCommand } from "./durable-queue";
import type { Currency, PayoutRecipientType } from "./domain";
import { latestReturnCaseForOrder } from "../commerce/disputes";
import { amountOwedByOwner, chargebackLosses, payoutWaitReason, ensurePaymentSettlement, lockOwnerDebt, postPayoutTransferJournal, recipientSettlementBalance, settlementRecoveryAllocatedForPayment } from "./finance/ledger";
import { assertFinancialReconciliationClear } from "./finance/reconciliation";
import { assertPayoutExecutionAllowed } from "./finance/settlement-policy";
import { getOrder, withAdvisoryLocks } from "../commerce/orders";
import { withProviderFailureDisposition } from "./observability";
import { executeOperationalEffect, type OperationsEffectScope } from "./operations/convergence-scanner";
import { getPayment, hasUnreadAdjustment } from "./payments";
import { PayoutTransferRejectedError, type PayoutProvider } from "./payout-provider";
import { activePayoutRecipientForOwner, decryptPayoutRecipientReference, payoutEligibilityForOwner } from "./payout-verification";
import { getPayout, type PayoutRecord } from "../commerce/payouts";
import { payoutHoldReasonForMerchant } from "./risk";

export type PayoutTransferStatus = "queued" | "processing" | "reconciling" | "paid" | "failed" | "cancelled";
export type PayoutNotificationStatus = "pending" | "queued" | "not_requested" | "failed";

type PayoutTransferAttemptRow = {
  id: string; payout_id: string; owner_type: PayoutRecipientType; owner_id: string; payment_id: string; recipient_id: string;
  outbox_command_id: string | null; provider: string; idempotency_key: string; amount: number; currency: Currency;
  status: PayoutTransferStatus; provider_reference: string | null; failure_reason: string | null;
  notification_status: PayoutNotificationStatus; notification_command_id: string | null; started_at: string | null;
  completed_at: string | null; created_at: string; updated_at: string;
  never_sent: boolean;
};

export type PayoutTransferAttempt = {
  id: string; payoutId: string; ownerType: PayoutRecipientType; ownerId: string; paymentId: string; recipientId: string;
  outboxCommandId?: string; provider: string; idempotencyKey: string; amount: number; currency: Currency;
  status: PayoutTransferStatus; providerReference?: string; failureReason?: string;
  notificationStatus: PayoutNotificationStatus; notificationCommandId?: string; startedAt?: string;
  completedAt?: string; createdAt: string; updatedAt: string;
  /** The attempt has ended and the stored rows prove the provider was never called. */
  neverSent: boolean;
};

export type PayoutTransferCommandPayload = {
  attemptId: string;
  payoutId: string;
  ownerType: PayoutRecipientType;
  ownerId: string;
  paymentId: string;
  recipientId: string;
  amount: number;
  currency: Currency;
  notificationPhoneNumber?: string;
  notificationProvider?: string;
};

/**
 * No stored row shows a provider call for `attempt`. `started_at` is committed before every call, so a worker that
 * stopped between the marker and the call leaves it set: that is uncertain, never proof.
 */
// The payment provider that reports a chargeback is the actor of a 'cancelled' event. It says nothing about the transfer.
const NO_PROVIDER_CALL_SQL = `(attempt.started_at IS NULL AND attempt.provider_reference IS NULL
  AND NOT EXISTS (SELECT 1 FROM payout_transfer_events event WHERE event.payout_transfer_attempt_id = attempt.id
    AND (event.status IN ('processing', 'reconciling', 'paid') OR (event.actor_type = 'provider' AND event.status <> 'cancelled') OR event.provider_reference IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM payout_reconciliation_evidence evidence WHERE evidence.payout_transfer_attempt_id = attempt.id
    AND NOT (evidence.provider_reference IS NULL AND (
      (evidence.evidence_type = 'poll' AND evidence.provider_status = 'not_found')
      OR (evidence.evidence_type = 'manual' AND evidence.provider_status = 'failed'))))
  AND NOT EXISTS (SELECT 1 FROM outbox_commands command WHERE command.id = attempt.outbox_command_id
    AND (command.provider_reference IS NOT NULL OR command.response_json IS NOT NULL OR command.status IN ('reconciling', 'completed'))))`;
const NEVER_SENT_SQL = `(attempt.status IN ('failed', 'cancelled') AND ${NO_PROVIDER_CALL_SQL})`;
const ATTEMPT_SELECT = `SELECT attempt.*, ${NEVER_SENT_SQL} AS never_sent FROM payout_transfer_attempts attempt`;
const LIVE_STATUSES: readonly PayoutTransferStatus[] = ["queued", "processing", "reconciling"];

/** The one lock order for payment and payout changes: the payment, then its payouts by ID. */
export async function withPayoutLocks<T>(db: AppDatabase, paymentId: string, payoutIds: string[], action: () => Promise<T>): Promise<T> {
  return await withAdvisoryLocks(db, [`payment-adjustment:${paymentId}`, ...[...payoutIds].sort().map((id) => `payout-transfer:${id}`)], action);
}

/** The same locks for a change to the whole order. The payouts are listed under the payment lock. */
export async function withOrderPayoutLocks<T>(db: AppDatabase, paymentId: string, orderId: string, action: () => Promise<T>): Promise<T> {
  return await db.withAdvisoryLock(`payment-adjustment:${paymentId}`, async () => {
    const payouts = await db.query<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1 ORDER BY id", [orderId]);
    return await withAdvisoryLocks(db, payouts.map((payout) => `payout-transfer:${payout.id}`), action);
  });
}

export async function payoutTransferAttemptsForPayout(db: AppDatabase, payoutId: string): Promise<PayoutTransferAttempt[]> {
  return (await db.query<PayoutTransferAttemptRow>(`${ATTEMPT_SELECT} WHERE attempt.payout_id = $1 ORDER BY attempt.created_at, attempt.id`, [payoutId])).map(mapAttempt);
}

/** Closes the commands of attempts that never reached the provider, so they neither run again nor block a new one. */
export async function closeNeverSentPayoutCommands(db: AppDatabase, attempts: PayoutTransferAttempt[], now: string): Promise<void> {
  for (const attempt of attempts) {
    if (!attempt.neverSent) throw new Error("This payout has a transfer attempt that may have reached the provider, so it cannot be sent again.");
    if (!attempt.outboxCommandId) continue;
    await db.execute("UPDATE outbox_commands SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status IN ('pending', 'retry', 'dead_letter')", [now, attempt.outboxCommandId]);
    if ((await getOutboxCommand(db, attempt.outboxCommandId)).status !== "cancelled") throw new Error("An earlier transfer of this payout is still closing. Try again shortly.");
  }
}

/** The queue dead-letters a command claimed just before its transfer was cancelled. It closes the same way as an unclaimed one. */
export async function closeCancelledPayoutCommand(db: AppDatabase, commandId: string): Promise<void> {
  await db.execute(
    `UPDATE outbox_commands SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status = 'dead_letter'
     AND EXISTS (SELECT 1 FROM payout_transfer_attempts attempt WHERE attempt.outbox_command_id = $2 AND attempt.status = 'cancelled' AND ${NEVER_SENT_SQL})`,
    [new Date().toISOString(), commandId],
  );
}

function payoutEffectScopes(payout: { payoutId: string; ownerType: PayoutRecipientType; ownerId: string; currency: Currency }): OperationsEffectScope[] {
  return [
    { scopeType: "payout", scopeId: payout.payoutId },
    { scopeType: "currency", scopeId: payout.currency },
    { scopeType: "owner_currency", scopeId: `${payout.ownerType}:${payout.ownerId}:${payout.currency}` },
  ];
}

export async function queuePayoutTransfer(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    payoutId: string;
    provider: PayoutProvider;
    transfersEnabled: boolean;
    traceId?: string;
    notificationProvider?: string;
  },
): Promise<{ attempt: PayoutTransferAttempt; command: OutboxCommand<PayoutTransferCommandPayload>; duplicate: boolean }> {
  if (!input.transfersEnabled) throw new Error("Payout transfers are disabled by the payout kill switch.");
  if (input.provider.name === "disabled") throw new Error("Payout transfer provider is not configured.");

  const requested = await getPayout(db, input.payoutId);
  await assertPayoutActor(db, input.actor, requested);
  if (!requested.paymentId || !requested.orderId) throw new Error("Payout execution requires linked payment and order records.");
  return await withPayoutLocks(db, requested.paymentId, [requested.id], async () => {
    const payout = await getPayout(db, input.payoutId);
    const earlier = await payoutTransferAttemptsForPayout(db, payout.id);
    const live = earlier.find((attempt) => LIVE_STATUSES.includes(attempt.status));
    if (live?.outboxCommandId) {
      return { attempt: live, command: await getOutboxCommand<PayoutTransferCommandPayload>(db, live.outboxCommandId), duplicate: true };
    }
    if (earlier.some((attempt) => attempt.status === "paid")) throw new Error("This payout has already been paid.");
    if (!earlier.every((attempt) => attempt.neverSent)) throw new Error("This payout has a transfer attempt that may have reached the provider, so it cannot be sent again.");
    if (payout.status !== "eligible") throw new Error(`Only an eligible payout can enter processing; current status is ${payout.status}.`);
    if (!payout.paymentId || payout.paymentId !== requested.paymentId || !payout.orderId) throw new Error("The payout changed while the transfer was being requested. Try again.");
    if (!Number.isSafeInteger(payout.amount) || payout.amount <= 0) throw new Error("Payout amount must be a positive integer in minor units.");
    await assertFinancialReconciliationClear(db, payout.currency);
    // Delivery checks this block too. Refusing here keeps a blocked payout from being queued only to stop again.
    await executeOperationalEffect(db, { effectType: "payout_transfer", scopes: payoutEffectScopes({ payoutId: payout.id, ownerType: payout.recipientType, ownerId: payout.recipientId, currency: payout.currency }) }, () => undefined);
    // The key and position are new because the queue refuses a second command with the same ones.
    const idempotencyKey = `payout:${payout.id}:transfer:v${earlier.length + 1}`;

    const payment = await getPayment(db, payout.paymentId);
    const order = await getOrder(db, payout.orderId);
    const losses = await chargebackLosses(db, payment);
    if (!losses) throw new Error("Payout execution requires a confirmed payment.");
    await assertNothingOpen(db, payment.id);
    if (order.status !== "completed") throw new Error("Payout execution requires a completed order.");
    if (await latestReturnCaseForOrder(db, order.id)) throw new Error("An open or historical return case blocks payout execution until operations review.");
    if (payout.recipientType === "merchant") {
      const hold = await payoutHoldReasonForMerchant(db, payout.recipientId);
      if (hold) throw new Error(hold);
    }

    const eligibility = await payoutEligibilityForOwner(db, payout.recipientType, payout.recipientId);
    const recipient = await activePayoutRecipientForOwner(db, payout.recipientType, payout.recipientId);
    if (!eligibility || eligibility.status !== "eligible" || !eligibility.recipientId) throw new Error("Payout owner is not eligible for transfer execution.");
    if (!recipient || recipient.id !== eligibility.recipientId || recipient.status !== "active") throw new Error("Payout execution requires the eligible active recipient.");
    if (recipient.provider !== input.provider.name) throw new Error("Payout recipient belongs to a different provider.");
    if (recipient.coolingUntil && recipient.coolingUntil > new Date().toISOString()) throw new Error(`Payout recipient is cooling until ${recipient.coolingUntil}.`);

    const settlement = await ensurePaymentSettlement(db, { order, payment, releaseState: "releasable" });
    const recoveryOffset = await settlementRecoveryAllocatedForPayment(db, { paymentId: payment.id, ownerType: payout.recipientType, ownerId: payout.recipientId });
    const owed = await amountOwedByOwner(db, { ownerType: payout.recipientType, ownerId: payout.recipientId, currency: payout.currency });
    if (owed > 0) throw new Error("Outstanding negative settlement balance blocks payout execution until future proceeds recover it.");
    assertPayoutExecutionAllowed({
      policyVersion: settlement.allocation.policyVersion,
      allocation: settlement.allocation,
      recipientType: payout.recipientType,
      amount: payout.amount,
      providerMinimum: input.provider.transferLimits.currency === payout.currency ? input.provider.transferLimits.minimum : undefined,
      providerMaximum: input.provider.transferLimits.currency === payout.currency ? input.provider.transferLimits.maximum : undefined,
      recoveryOffset: recoveryOffset + losses[payout.recipientType],
    });
    const balance = await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: payout.recipientType, recipientId: payout.recipientId, currency: payout.currency });
    if (balance.held !== 0 || balance.available !== payout.amount) throw new Error("Payout amount is not backed by the exact funded, unheld ledger balance.");

    const activeOwnerAttempt = await db.queryOne<PayoutTransferAttemptRow>(
      "SELECT * FROM payout_transfer_attempts WHERE owner_type = $1 AND owner_id = $2 AND currency = $3 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1",
      [payout.recipientType, payout.recipientId, payout.currency],
    );
    if (activeOwnerAttempt) throw new Error("Another payout transfer is already active for this owner and currency.");

    const attemptId = randomUUID();
    const now = new Date().toISOString();
    const notificationPhoneNumber = await payoutOwnerPhoneNumber(db, payout.recipientType, payout.recipientId);
    return await db.transaction(async (transaction) => {
      await closeNeverSentPayoutCommands(transaction, earlier, now);
      await transaction.execute(
        `INSERT INTO payout_transfer_attempts (
          id, payout_id, owner_type, owner_id, payment_id, recipient_id, outbox_command_id, provider,
          idempotency_key, amount, currency, status, provider_reference, failure_reason, notification_status,
          notification_command_id, started_at, completed_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9, $10, 'queued', NULL, NULL, $11, NULL, NULL, NULL, $12, $13)`,
        [attemptId, payout.id, payout.recipientType, payout.recipientId, payment.id, recipient.id, input.provider.name,
          idempotencyKey, payout.amount, payout.currency, input.notificationProvider ? "pending" : "not_requested", now, now],
      );
      const queued = await enqueueOutboxCommand<PayoutTransferCommandPayload>(transaction, {
        commandType: "payout_transfer",
        aggregateType: "payout",
        aggregateId: payout.id,
        actionId: attemptId,
        payload: { attemptId, payoutId: payout.id, ownerType: payout.recipientType, ownerId: payout.recipientId, paymentId: payment.id, recipientId: recipient.id, amount: payout.amount, currency: payout.currency, notificationPhoneNumber, notificationProvider: input.notificationProvider },
        idempotencyKey,
        orderingSequence: earlier.length,
        provider: input.provider.name,
        traceId: input.traceId,
        maxAttempts: 5,
      });
      await transaction.execute("UPDATE payout_transfer_attempts SET outbox_command_id = $1, updated_at = $2 WHERE id = $3", [queued.command.id, now, attemptId]);
      const moved = await transaction.execute("UPDATE payouts SET status = 'processing', reason = $1, updated_at = $2 WHERE id = $3 AND status = 'eligible' AND amount = $4", ["Transfer queued through the transactional outbox.", now, payout.id, payout.amount]);
      if (moved.changes !== 1) throw new Error("The payout changed while the transfer was being requested. Try again.");
      await insertAttemptEvent(transaction, attemptId, "queued", input.actor, "Transfer passed eligibility gates and was queued.", undefined, now);
      const attempt = await getPayoutTransferAttempt(transaction, attemptId);
      await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.transfer_queued", entityType: "payout_transfer_attempt", entityId: attemptId, before: null, after: attempt });
      return { attempt, command: await getOutboxCommand<PayoutTransferCommandPayload>(transaction, queued.command.id), duplicate: false };
    });
  });
}

const PAYOUT_LOCK_RETRY_MS = 5_000;

export async function deliverPayoutTransferCommand(
  db: AppDatabase,
  command: OutboxCommand<PayoutTransferCommandPayload>,
  input: { provider: PayoutProvider; transfersEnabled: boolean; encryptionSecret: string },
): Promise<{ providerReference: string; response: unknown }> {
  return await db.withAdvisoryLock(`payment-adjustment:${command.payload.paymentId}`, async () => await deliverPayoutTransferCommandLocked(db, command, input));
}

async function deliverPayoutTransferCommandLocked(
  db: AppDatabase,
  command: OutboxCommand<PayoutTransferCommandPayload>,
  input: { provider: PayoutProvider; transfersEnabled: boolean; encryptionSecret: string },
): Promise<{ providerReference: string; response: unknown }> {
  const attempt = await getPayoutTransferAttempt(db, command.payload.attemptId);
  if (attempt.outboxCommandId !== command.id || attempt.payoutId !== command.payload.payoutId) throw new Error("Payout transfer command does not match its attempt.");
  if (attempt.status === "paid" && attempt.providerReference) return { providerReference: attempt.providerReference, response: { status: "succeeded", recovered: true } };
  if (["failed", "cancelled"].includes(attempt.status)) throw new Error("Terminal payout transfer attempts cannot be replayed.");

  const reconcile = async (error: unknown, current: PayoutTransferAttempt): Promise<never> => {
    const reason = error instanceof Error ? error.message : String(error);
    const evidence = error instanceof AmbiguousProviderError ? error : undefined;
    const providerReference = evidence?.providerReference ?? current.providerReference ?? command.providerReference;
    await markPayoutTransferReconciling(db, current.id, reason, providerReference);
    throw new AmbiguousProviderError(reason, providerReference, evidence?.response ?? command.response);
  };

  // A committed marker permits only the worker that wrote it to make the call.
  if (attempt.status !== "queued" || attempt.startedAt !== undefined) {
    return await reconcile(new Error("A previous delivery may have reached the provider. Check its status before resolving the payout."), attempt);
  }

  // The transfer stays queued. A chargeback cancels it when it is processed.
  if (await hasUnreadAdjustment(db, await getPayment(db, attempt.paymentId))) {
    throw new DeferredCommandError(new Date(Date.now() + 60_000).toISOString(), "A refund or chargeback of this payment is not processed yet.");
  }

  const stopBeforeCall = async (error: unknown): Promise<never> => {
    // The marker transaction can commit before the worker receives its result.
    const current = await getPayoutTransferAttempt(db, attempt.id);
    if (current.status === "processing" || current.status === "reconciling" || current.startedAt !== undefined) {
      return await reconcile(error, current);
    }
    // Postgres undid the marker because a lock was not free, so the same queued attempt can run again.
    if (isRetryablePostgresError(error)) throw new DeferredCommandError(new Date(Date.now() + PAYOUT_LOCK_RETRY_MS).toISOString(), "The payout waits for a lock.");
    await failPayoutTransferAttempt(db, attempt.id, error instanceof Error ? error.message : String(error));
    throw error;
  };

  let recipientReference: string;
  try {
    if (command.provider !== input.provider.name || attempt.provider !== input.provider.name) throw new Error("Payout transfer provider mismatch.");
    if (!input.transfersEnabled) throw new Error("Payout transfers are disabled by the payout kill switch.");
    recipientReference = await decryptPayoutRecipientReference(db, {
      encryptionSecret: input.encryptionSecret,
      ownerType: command.payload.ownerType,
      ownerId: command.payload.ownerId,
      recipientId: command.payload.recipientId,
    });
  } catch (error) {
    return await stopBeforeCall(error);
  }

  let calling = false;
  let providerResult: { providerReference: string; status: "pending" | "succeeded" };
  try {
    providerResult = await executeOperationalEffect(db, {
      effectType: "payout_transfer",
      scopes: payoutEffectScopes(command.payload),
    }, async () => {
      await markProviderCallStarted(db, attempt, command.payload, input.provider);
      calling = true;
      return await withProviderFailureDisposition(payoutFailureDisposition, () => input.provider.createTransfer({
        amount: command.payload.amount,
        currency: command.payload.currency,
        idempotencyKey: command.idempotencyKey,
        ownerId: command.payload.ownerId,
        ownerType: command.payload.ownerType,
        recipientReference,
        traceId: command.traceId,
      }));
    });
  } catch (error) {
    if (!calling) return await stopBeforeCall(error);
    if (error instanceof PayoutTransferRejectedError) {
      await failPayoutTransferAttempt(db, attempt.id, error.message);
      // The queue otherwise infers retries from words in the provider's message.
      throw new PayoutTransferRejectedError("The payout provider rejected the transfer.");
    }
    return await reconcile(error, attempt);
  }

  if (providerResult.status === "pending") {
    await markPayoutTransferReconciling(db, attempt.id, "Provider accepted the payout transfer; awaiting a signed terminal callback or status reconciliation.", providerResult.providerReference);
    return { providerReference: providerResult.providerReference, response: providerResult };
  }
  const succeededResult = { providerReference: providerResult.providerReference, status: "succeeded" as const };

  try {
    await persistPayoutTransferSuccess(db, command, succeededResult, { actorType: "provider", actorId: attempt.provider }, "Provider confirmed the payout transfer.", false);
  } catch (error) {
    await markPayoutTransferReconciling(db, attempt.id, error instanceof Error ? error.message : "Provider succeeded but payout persistence failed.", succeededResult.providerReference);
    throw new AmbiguousProviderError(error instanceof Error ? error.message : "Provider succeeded but payout persistence failed.", succeededResult.providerReference, succeededResult);
  }
  return { providerReference: succeededResult.providerReference, response: succeededResult };
}

export async function getPayoutTransferAttempt(db: AppDatabase, id: string): Promise<PayoutTransferAttempt> {
  const row = await db.queryOne<PayoutTransferAttemptRow>(`${ATTEMPT_SELECT} WHERE attempt.id = $1`, [id]);
  if (!row) throw new Error(`Payout transfer attempt not found: ${id}`);
  return mapAttempt(row);
}

export async function payoutTransferAttemptsForOwner(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<PayoutTransferAttempt[]> {
  return (await db.query<PayoutTransferAttemptRow>(
    `${ATTEMPT_SELECT} WHERE attempt.owner_type = $1 AND attempt.owner_id = $2 ORDER BY attempt.created_at DESC, attempt.id DESC`,
    [ownerType, ownerId],
  )).map(mapAttempt);
}

export async function payoutTransferOperationsQueue(db: AppDatabase): Promise<PayoutTransferAttempt[]> {
  return (await db.query<PayoutTransferAttemptRow>(
    `${ATTEMPT_SELECT} ORDER BY CASE attempt.status WHEN 'reconciling' THEN 0 WHEN 'failed' THEN 1 WHEN 'processing' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END, attempt.updated_at ASC, attempt.id ASC`,
  )).map(mapAttempt);
}

export async function confirmPayoutTransferFromEvidence(
  db: AppDatabase,
  input: { attemptId: string; providerReference: string; actor: AuditActor; note: string },
): Promise<PayoutTransferAttempt> {
  const attempt = await getPayoutTransferAttempt(db, input.attemptId);
  if (!attempt.outboxCommandId) throw new Error("Payout attempt has no transfer command.");
  const command = await getOutboxCommand<PayoutTransferCommandPayload>(db, attempt.outboxCommandId);
  await withPayoutLocks(db, attempt.paymentId, [], async () =>
    await persistPayoutTransferSuccess(db, command, { providerReference: input.providerReference, status: "succeeded" }, input.actor, input.note, true));
  return await getPayoutTransferAttempt(db, input.attemptId);
}

export async function rejectPayoutTransferFromEvidence(
  db: AppDatabase,
  input: { attemptId: string; actor: AuditActor; note: string; providerReference?: string },
): Promise<PayoutTransferAttempt> {
  const target = await getPayoutTransferAttempt(db, input.attemptId);
  return await withPayoutLocks(db, target.paymentId, [target.payoutId], async () => await db.transaction(async (transaction) => {
    await failPayoutTransferAttempt(transaction, input.attemptId, input.note, input.actor, input.providerReference);
    const attempt = await getPayoutTransferAttempt(transaction, input.attemptId);
    if (attempt.status !== "failed" || !attempt.outboxCommandId) return attempt;
    await transaction.execute(
      "UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'failed', provider_reference = COALESCE($1, provider_reference), error_type = 'PayoutProviderRejected', error_message = $2, lease_owner = NULL, lease_expires_at = NULL, updated_at = $3 WHERE id = $4 AND status IN ('processing', 'reconciling', 'dead_letter')",
      [input.providerReference ?? null, input.note, new Date().toISOString(), attempt.outboxCommandId],
    );
    return await getPayoutTransferAttempt(transaction, input.attemptId);
  }));
}

/** Why provider evidence for this attempt cannot change it, if it cannot. */
export async function payoutEvidenceConflict(db: AppDatabase, attempt: PayoutTransferAttempt): Promise<string | undefined> {
  if (attempt.status === "cancelled") return "Provider evidence conflicts with a transfer that was cancelled before the provider was called.";
  const other = await db.queryOne(
    "SELECT id FROM payout_transfer_attempts WHERE payout_id = $1 AND id <> $2 AND status IN ('queued', 'processing', 'reconciling', 'paid') LIMIT 1",
    [attempt.payoutId, attempt.id],
  );
  return other ? "Another transfer attempt of this payout is active or paid, so this evidence was not applied." : undefined;
}

/**
 * Cancels the order's queued transfers that never reached the provider and holds their payouts, inside the caller's
 * transaction and payout locks. A transfer that may have reached the provider keeps its status until evidence arrives.
 */
export async function cancelQueuedPayoutTransfers(db: AppDatabase, input: { orderId: string; actor: AuditActor; reason: string; now: string }): Promise<void> {
  const queued = (await db.query<PayoutTransferAttemptRow>(
    `${ATTEMPT_SELECT} WHERE attempt.status = 'queued' AND ${NO_PROVIDER_CALL_SQL}
     AND attempt.payout_id IN (SELECT id FROM payouts WHERE order_id = $1) ORDER BY attempt.id`,
    [input.orderId],
  )).map(mapAttempt);
  for (const attempt of queued) {
    const payout = await getPayout(db, attempt.payoutId);
    const cancelled = await db.execute("UPDATE payout_transfer_attempts SET status = 'cancelled', failure_reason = $1, completed_at = $2, updated_at = $3 WHERE id = $4 AND status = 'queued' AND started_at IS NULL", [input.reason, input.now, input.now, attempt.id]);
    if (cancelled.changes !== 1) throw new Error("A payout transfer changed while its settlement was being held.");
    if (attempt.outboxCommandId) await db.execute("UPDATE outbox_commands SET status = 'cancelled', error_type = 'SettlementHeld', error_message = $1, updated_at = $2 WHERE id = $3 AND status IN ('pending', 'retry')", [input.reason, input.now, attempt.outboxCommandId]);
    await db.execute("UPDATE payouts SET status = 'held', amount = 0, reason = $1, updated_at = $2 WHERE id = $3 AND status = 'processing'", [input.reason, input.now, payout.id]);
    await insertAttemptEvent(db, attempt.id, "cancelled", input.actor, input.reason, undefined, input.now);
    await insertAuditLogAsync(db, { actor: input.actor, action: "payout.transfer_cancelled_for_hold", entityType: "payout_transfer_attempt", entityId: attempt.id, before: { attempt, payout }, after: { attempt: await getPayoutTransferAttempt(db, attempt.id), payout: await getPayout(db, payout.id) } });
  }
}

/** The caller holds the payment lock, so a chargeback cannot reserve the same money at the same time. */
async function persistPayoutTransferSuccess(
  db: AppDatabase,
  command: OutboxCommand<PayoutTransferCommandPayload>,
  providerResult: { providerReference: string; status: "succeeded" },
  actor: AuditActor,
  note: string,
  resolveOutbox: boolean,
): Promise<void> {
  const now = new Date().toISOString();
  await db.withAdvisoryLock(`payout-transfer:${command.payload.payoutId}`, async () => db.transaction(async (transaction) => {
    // A payout sync holds this row while it uses the same money, for example to repay a debt.
    await transaction.queryOne("SELECT id FROM payments WHERE id = $1 FOR NO KEY UPDATE", [command.payload.paymentId]);
    const beforeAttempt = await getPayoutTransferAttempt(transaction, command.payload.attemptId);
    if (beforeAttempt.status === "paid") {
      if (beforeAttempt.providerReference !== providerResult.providerReference) throw new Error("Paid payout attempt has conflicting provider evidence.");
      if (resolveOutbox) await transaction.execute(
        "UPDATE outbox_commands SET status = 'completed', reconciliation_status = 'succeeded', provider_reference = $1, error_type = NULL, error_message = NULL, completed_at = COALESCE(completed_at, $2), lease_owner = NULL, lease_expires_at = NULL, updated_at = $3 WHERE id = $4 AND status IN ('processing', 'reconciling', 'dead_letter')",
        [providerResult.providerReference, now, now, command.id],
      );
      return;
    }
    if (!["processing", "reconciling", "failed"].includes(beforeAttempt.status)) throw new Error("Payout attempt is not awaiting provider confirmation.");
    const conflict = await payoutEvidenceConflict(transaction, beforeAttempt);
    if (conflict) throw new Error(conflict);
    const beforePayout = await getPayout(transaction, command.payload.payoutId);
    if (!["processing", "failed"].includes(beforePayout.status)) throw new Error("Payout is not awaiting provider evidence.");
    await postPayoutTransferJournal(transaction, {
      attemptId: beforeAttempt.id,
      paymentId: beforeAttempt.paymentId,
      recipientType: beforeAttempt.ownerType,
      recipientId: beforeAttempt.ownerId,
      amount: beforeAttempt.amount,
      currency: beforeAttempt.currency,
      occurredAt: now,
    });
    await transaction.execute("UPDATE payouts SET status = 'paid', reason = $1, paid_at = $2, provider_reference = $3, updated_at = $4 WHERE id = $5 AND status IN ('processing', 'failed')", [note, now, providerResult.providerReference, now, beforePayout.id]);
    await transaction.execute("UPDATE payout_transfer_attempts SET status = 'paid', provider_reference = $1, failure_reason = NULL, completed_at = $2, updated_at = $3 WHERE id = $4 AND status IN ('processing', 'reconciling', 'failed')", [providerResult.providerReference, now, now, beforeAttempt.id]);
    if (resolveOutbox) await transaction.execute(
      "UPDATE outbox_commands SET status = 'completed', reconciliation_status = 'succeeded', provider_reference = $1, error_type = NULL, error_message = NULL, completed_at = $2, lease_owner = NULL, lease_expires_at = NULL, updated_at = $3 WHERE id = $4 AND status IN ('processing', 'reconciling', 'dead_letter')",
      [providerResult.providerReference, now, now, command.id],
    );
    await insertAttemptEvent(transaction, beforeAttempt.id, "paid", actor, note, providerResult.providerReference, now);
    if (command.payload.notificationPhoneNumber && command.payload.notificationProvider) {
      const body = command.payload.ownerType === "merchant"
        ? `Payout completed. ${formatMinorUnits(command.payload.amount, command.payload.currency)} was confirmed by the provider.`
        : `Your Neo creator payout of ${formatMinorUnits(command.payload.amount, command.payload.currency)} has been confirmed by the provider.`;
      const notification = await enqueueOutboxCommand(transaction, {
        commandType: "whatsapp_send",
        aggregateType: "payout_owner",
        aggregateId: command.payload.ownerId,
        payload: { message: { toPhoneNumber: command.payload.notificationPhoneNumber, messageType: "text", body } },
        idempotencyKey: `${command.id}:payout_paid:0`,
        orderingSequence: 0,
        provider: command.payload.notificationProvider,
        traceId: command.traceId,
      });
      await transaction.execute("UPDATE payout_transfer_attempts SET notification_status = 'queued', notification_command_id = $1, updated_at = $2 WHERE id = $3", [notification.command.id, now, beforeAttempt.id]);
    }
    const afterAttempt = await getPayoutTransferAttempt(transaction, beforeAttempt.id);
    await insertAuditLogAsync(transaction, { actor, action: "payout.transfer_paid", entityType: "payout_transfer_attempt", entityId: beforeAttempt.id, before: { attempt: beforeAttempt, payout: beforePayout }, after: { attempt: afterAttempt, payout: await getPayout(transaction, beforePayout.id), evidence: { providerReference: providerResult.providerReference, note } } });
  }));
}

async function assertNothingOpen(db: AppDatabase, paymentId: string): Promise<void> {
  const reason = await payoutWaitReason(db, paymentId);
  if (reason) throw new Error(reason);
}

async function revalidateAttemptForDelivery(db: AppDatabase, payload: PayoutTransferCommandPayload, provider: PayoutProvider): Promise<void> {
  const payout = await getPayout(db, payload.payoutId);
  if (payout.status !== "processing" || payout.amount !== payload.amount || payout.currency !== payload.currency || payout.paymentId !== payload.paymentId) throw new Error("Payout changed after transfer queuing.");
  const recipient = await activePayoutRecipientForOwner(db, payload.ownerType, payload.ownerId);
  const eligibility = await payoutEligibilityForOwner(db, payload.ownerType, payload.ownerId);
  if (!recipient || recipient.id !== payload.recipientId || recipient.status !== "active" || recipient.provider !== provider.name) throw new Error("The queued payout recipient is no longer active.");
  if (!eligibility || eligibility.status !== "eligible" || eligibility.recipientId !== recipient.id) throw new Error("The payout owner is no longer eligible.");
  const payment = await getPayment(db, payload.paymentId);
  const order = await getOrder(db, payout.orderId!);
  if (!await chargebackLosses(db, payment) || order.status !== "completed") throw new Error("Payment or order became ineligible before payout delivery.");
  await assertNothingOpen(db, payment.id);
  if (await latestReturnCaseForOrder(db, order.id)) throw new Error("A return or dispute case blocks payout delivery.");
  if (await db.queryOne("SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1", [payload.paymentId])) {
    throw new Error("A payment adjustment is active for this payout.");
  }
  if (await db.queryOne(
    `SELECT attempt.id FROM payout_transfer_attempts attempt WHERE attempt.payout_id = $1 AND attempt.id <> $2 AND NOT ${NEVER_SENT_SQL} LIMIT 1`,
    [payload.payoutId, payload.attemptId],
  )) throw new Error("An earlier transfer attempt of this payout may have reached the provider.");
  const balance = await recipientSettlementBalance(db, { paymentId: payload.paymentId, recipientType: payload.ownerType, recipientId: payload.ownerId, currency: payload.currency });
  if (balance.held !== 0 || balance.available !== payload.amount) throw new Error("Funded payout balance changed before provider delivery.");
  // Last, because an earlier version can start these without waiting for any lock taken here.
  await assertFinancialReconciliationClear(db, payload.currency);
  await executeOperationalEffect(db, { effectType: "payout_transfer", scopes: payoutEffectScopes(payload) }, () => undefined);
  if (payload.ownerType === "merchant") {
    const hold = await payoutHoldReasonForMerchant(db, payload.ownerId);
    if (hold) throw new Error(hold);
  }
}

/**
 * Commits the marker that a provider call is about to start. Nothing else may run between this and the call. The debt is checked
 * here, under a lock, because another payment of the same owner can be charged back at any moment before the marker. All checks
 * come after the locks, because anything can change while this waits for one, and after the marker's own writes, so that only the
 * commit follows the last check.
 */
async function markProviderCallStarted(db: AppDatabase, attempt: PayoutTransferAttempt, payload: PayoutTransferCommandPayload, provider: PayoutProvider): Promise<void> {
  const { id } = attempt;
  const now = new Date().toISOString();
  await db.transaction(async (transaction) => {
    await transaction.execute("SET LOCAL lock_timeout = '1s'");
    await lockOwnerDebt(transaction, attempt);
    // A changed bank account and a suspended seller update these rows, and a refund or dispute locks the seller's, so they wait too.
    await transaction.queryOne("SELECT id FROM payout_eligibilities WHERE owner_type = $1 AND owner_id = $2 FOR SHARE", [payload.ownerType, payload.ownerId]);
    if (payload.ownerType === "merchant") await transaction.queryOne("SELECT id FROM merchants WHERE id = $1 FOR NO KEY UPDATE", [payload.ownerId]);
    const started = await transaction.execute(
      "UPDATE payout_transfer_attempts SET status = 'processing', started_at = $1, failure_reason = NULL, updated_at = $2 WHERE id = $3 AND status = 'queued' AND started_at IS NULL",
      [now, now, id],
    );
    if (started.changes !== 1) throw new Error("Payout transfer attempt cannot enter processing with a fresh call marker.");
    await insertAttemptEvent(transaction, id, "processing", { actorType: "system", actorId: "payout-worker" }, "Payout worker is calling the provider.", undefined, now);
    // New operations blocks and reconciliation cases wait for the marker. After the other locks and without waiting, because a scan
    // can keep these tables for long, and a payout that waits while it holds or wants them would stop every other write to them.
    await transaction.execute("LOCK TABLE operations_effect_blocks, financial_reconciliation_cases IN SHARE MODE NOWAIT");
    if (await amountOwedByOwner(transaction, attempt) > 0) throw new Error("Outstanding negative settlement balance blocks payout delivery.");
    await revalidateAttemptForDelivery(transaction, payload, provider);
  }, { requireTopLevel: true });
}

export async function markPayoutTransferReconciling(db: AppDatabase, id: string, reason: string, providerReference?: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(async (transaction) => {
    const before = await getPayoutTransferAttempt(transaction, id);
    if (before.status === "paid" || before.status === "reconciling") return;
    await transaction.execute("UPDATE payout_transfer_attempts SET status = 'reconciling', provider_reference = COALESCE($1, provider_reference), failure_reason = $2, updated_at = $3 WHERE id = $4 AND status IN ('queued', 'processing')", [providerReference ?? null, reason, now, id]);
    await insertAttemptEvent(transaction, id, "reconciling", { actorType: "system", actorId: "payout-worker" }, reason, providerReference, now);
    await insertAuditLogAsync(transaction, { actor: { actorType: "system", actorId: "payout-worker" }, action: "payout.transfer_reconciling", entityType: "payout_transfer_attempt", entityId: id, before, after: await getPayoutTransferAttempt(transaction, id) });
  });
}

async function failPayoutTransferAttempt(db: AppDatabase, id: string, reason: string, actor: AuditActor = { actorType: "system", actorId: "payout-worker" }, providerReference?: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(async (transaction) => {
    const before = await getPayoutTransferAttempt(transaction, id);
    if (["failed", "paid", "cancelled"].includes(before.status)) return;
    const payout = await getPayout(transaction, before.payoutId);
    await transaction.execute("UPDATE payout_transfer_attempts SET status = 'failed', provider_reference = COALESCE($1, provider_reference), failure_reason = $2, completed_at = $3, updated_at = $4 WHERE id = $5 AND status IN ('queued', 'processing', 'reconciling')", [providerReference ?? null, reason, now, now, id]);
    await transaction.execute("UPDATE payouts SET status = 'failed', reason = $1, updated_at = $2 WHERE id = $3 AND status = 'processing'", [reason, now, payout.id]);
    await insertAttemptEvent(transaction, id, "failed", actor, reason, providerReference, now);
    await insertAuditLogAsync(transaction, { actor, action: "payout.transfer_failed", entityType: "payout_transfer_attempt", entityId: id, before: { attempt: before, payout }, after: { attempt: await getPayoutTransferAttempt(transaction, id), payout: await getPayout(transaction, payout.id), evidence: { providerReference, note: reason } } });
  });
}

async function insertAttemptEvent(db: AppDatabase, attemptId: string, status: PayoutTransferStatus, actor: AuditActor, reason: string, providerReference: string | undefined, now: string): Promise<void> {
  await db.execute(
    "INSERT INTO payout_transfer_events (id, payout_transfer_attempt_id, status, actor_type, actor_id, reason, provider_reference, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [randomUUID(), attemptId, status, actor.actorType, actor.actorId, reason, providerReference ?? null, now],
  );
}

async function assertPayoutActor(db: AppDatabase, actor: AuditActor, payout: PayoutRecord): Promise<void> {
  if (actor.actorType === "user") {
    const ownerUserId = payout.recipientType === "merchant"
      ? (await getMerchant(db, payout.recipientId)).ownerUserId
      : (await getCreatorProfile(db, payout.recipientId)).userId;
    if (actor.actorId !== ownerUserId) throw new Error("Only the payout owner can request this transfer.");
    return;
  }
  if (actor.actorType === "admin") {
    const admin = await getUser(db, actor.actorId);
    if (!admin.roles.some((role) => role === "ops_admin" || role === "super_admin")) throw new Error("Ops admin access is required.");
    return;
  }
  throw new Error("Only the payout owner or an operations admin can request a transfer.");
}

async function payoutOwnerPhoneNumber(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<string> {
  if (ownerType === "merchant") return (await getMerchant(db, ownerId)).whatsappNumber;
  return (await getUser(db, (await getCreatorProfile(db, ownerId)).userId)).phoneNumber;
}

function mapAttempt(row: PayoutTransferAttemptRow): PayoutTransferAttempt {
  return {
    id: row.id, payoutId: row.payout_id, ownerType: row.owner_type, ownerId: row.owner_id, paymentId: row.payment_id,
    recipientId: row.recipient_id, outboxCommandId: row.outbox_command_id ?? undefined, provider: row.provider,
    idempotencyKey: row.idempotency_key, amount: row.amount, currency: row.currency, status: row.status,
    providerReference: row.provider_reference ?? undefined, failureReason: row.failure_reason ?? undefined,
    notificationStatus: row.notification_status, notificationCommandId: row.notification_command_id ?? undefined,
    startedAt: row.started_at ?? undefined, completedAt: row.completed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at,
    neverSent: Boolean(row.never_sent),
  };
}

function formatMinorUnits(amount: number, currency: Currency): string {
  return new Intl.NumberFormat("en-NG", { style: "currency", currency }).format(amount / 100);
}

function payoutFailureDisposition(error: unknown) {
  return error instanceof PayoutTransferRejectedError ? "final_failure" : "unknown";
}
