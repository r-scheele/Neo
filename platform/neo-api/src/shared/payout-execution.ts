import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "./audit";
import { getMerchant, getUser } from "../commerce/commerce";
import { getCreatorProfile } from "../commerce/creators";
import type { AppDatabase } from "./db";
import { AmbiguousProviderError, enqueueOutboxCommand, getOutboxCommand, type OutboxCommand } from "./durable-queue";
import type { Currency, PayoutRecipientType } from "./domain";
import { latestReturnCaseForOrder } from "../commerce/disputes";
import { ensurePaymentSettlement, postPayoutTransferJournal, recipientSettlementBalance, settlementNegativeBalance, settlementRecoveryAllocatedForPayment } from "./finance/ledger";
import { assertFinancialReconciliationClear } from "./finance/reconciliation";
import { assertPayoutExecutionAllowed } from "./finance/settlement-policy";
import { getOrder } from "../commerce/orders";
import { withProviderFailureDisposition } from "./observability";
import { executeOperationalEffect } from "./operations/convergence-scanner";
import { getPayment } from "./payments";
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
};

export type PayoutTransferAttempt = {
  id: string; payoutId: string; ownerType: PayoutRecipientType; ownerId: string; paymentId: string; recipientId: string;
  outboxCommandId?: string; provider: string; idempotencyKey: string; amount: number; currency: Currency;
  status: PayoutTransferStatus; providerReference?: string; failureReason?: string;
  notificationStatus: PayoutNotificationStatus; notificationCommandId?: string; startedAt?: string;
  completedAt?: string; createdAt: string; updatedAt: string;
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

  return await db.withAdvisoryLock(`payout-transfer:${input.payoutId}`, async () => {
    const payout = await getPayout(db, input.payoutId);
    await assertPayoutActor(db, input.actor, payout);
    const idempotencyKey = `payout:${payout.id}:transfer:v1`;
    const existing = await attemptByIdempotencyKey(db, idempotencyKey);
    if (existing) {
      if (["queued", "processing", "reconciling"].includes(existing.status) && existing.outbox_command_id) {
        return { attempt: mapAttempt(existing), command: await getOutboxCommand<PayoutTransferCommandPayload>(db, existing.outbox_command_id), duplicate: true };
      }
      throw new Error(existing.status === "paid" ? "This payout has already been paid." : "This payout has a terminal transfer attempt and cannot be replayed.");
    }
    if (payout.status !== "eligible") throw new Error(`Only an eligible payout can enter processing; current status is ${payout.status}.`);
    if (!payout.paymentId || !payout.orderId) throw new Error("Payout execution requires linked payment and order records.");
    if (!Number.isSafeInteger(payout.amount) || payout.amount <= 0) throw new Error("Payout amount must be a positive integer in minor units.");
    await assertFinancialReconciliationClear(db, payout.currency);

    const payment = await getPayment(db, payout.paymentId);
    const order = await getOrder(db, payout.orderId);
    if (payment.status !== "confirmed") throw new Error("Payout execution requires a confirmed payment.");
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
    const negative = await settlementNegativeBalance(db, { ownerType: payout.recipientType, ownerId: payout.recipientId, currency: payout.currency });
    if (negative.amount > 0) throw new Error("Outstanding negative settlement balance blocks payout execution until future proceeds recover it.");
    assertPayoutExecutionAllowed({
      policyVersion: settlement.allocation.policyVersion,
      allocation: settlement.allocation,
      recipientType: payout.recipientType,
      amount: payout.amount,
      providerMinimum: input.provider.transferLimits.currency === payout.currency ? input.provider.transferLimits.minimum : undefined,
      providerMaximum: input.provider.transferLimits.currency === payout.currency ? input.provider.transferLimits.maximum : undefined,
      recoveryOffset,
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
        orderingSequence: 0,
        provider: input.provider.name,
        traceId: input.traceId,
        maxAttempts: 5,
      });
      await transaction.execute("UPDATE payout_transfer_attempts SET outbox_command_id = $1, updated_at = $2 WHERE id = $3", [queued.command.id, now, attemptId]);
      await transaction.execute("UPDATE payouts SET status = 'processing', reason = $1, updated_at = $2 WHERE id = $3 AND status = 'eligible'", ["Transfer queued through the transactional outbox.", now, payout.id]);
      await insertAttemptEvent(transaction, attemptId, "queued", input.actor, "Transfer passed eligibility gates and was queued.", undefined, now);
      const attempt = await getPayoutTransferAttempt(transaction, attemptId);
      await insertAuditLogAsync(transaction, { actor: input.actor, action: "payout.transfer_queued", entityType: "payout_transfer_attempt", entityId: attemptId, before: null, after: attempt });
      return { attempt, command: await getOutboxCommand<PayoutTransferCommandPayload>(transaction, queued.command.id), duplicate: false };
    });
  });
}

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
  if (command.provider !== input.provider.name || attempt.provider !== input.provider.name) {
    await failPayoutTransferAttempt(db, attempt.id, "Payout transfer provider mismatch.");
    throw new Error("Payout transfer provider mismatch.");
  }
  if (attempt.status === "paid" && attempt.providerReference) return { providerReference: attempt.providerReference, response: { status: "succeeded", recovered: true } };
  if (["failed", "cancelled"].includes(attempt.status)) throw new Error("Terminal payout transfer attempts cannot be replayed.");
  if (!input.transfersEnabled) {
    await failPayoutTransferAttempt(db, attempt.id, "Payout transfers were disabled before provider delivery.");
    throw new Error("Payout transfers are disabled by the payout kill switch.");
  }

  await moveAttemptToProcessing(db, attempt.id);
  try {
    await revalidateAttemptForDelivery(db, command.payload, input.provider);
  } catch (error) {
    await failPayoutTransferAttempt(db, attempt.id, error instanceof Error ? error.message : String(error));
    throw error;
  }

  const recipientReference = await decryptPayoutRecipientReference(db, {
    encryptionSecret: input.encryptionSecret,
    ownerType: command.payload.ownerType,
    ownerId: command.payload.ownerId,
    recipientId: command.payload.recipientId,
  });
  let providerResult: { providerReference: string; status: "pending" | "succeeded" };
  const failureDisposition = (error: unknown) => payoutFailureDisposition(command, error);
  try {
    providerResult = await executeOperationalEffect(db, {
      effectType: "payout_transfer",
      scopes: [
        { scopeType: "payout", scopeId: command.payload.payoutId },
        { scopeType: "currency", scopeId: command.payload.currency },
        { scopeType: "owner_currency", scopeId: `${command.payload.ownerType}:${command.payload.ownerId}:${command.payload.currency}` },
      ],
    }, () => withProviderFailureDisposition(failureDisposition, () => input.provider.createTransfer({
        amount: command.payload.amount,
        currency: command.payload.currency,
        idempotencyKey: command.idempotencyKey,
        ownerId: command.payload.ownerId,
        ownerType: command.payload.ownerType,
        recipientReference,
        traceId: command.traceId,
    })));
  } catch (error) {
    if (error instanceof AmbiguousProviderError) {
      await markPayoutTransferReconciling(db, attempt.id, error.message, error.providerReference);
      throw error;
    }
    if (failureDisposition(error) === "final_failure") {
      await failPayoutTransferAttempt(db, attempt.id, error instanceof Error ? error.message : String(error));
    }
    throw error;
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
  const row = await db.queryOne<PayoutTransferAttemptRow>("SELECT * FROM payout_transfer_attempts WHERE id = $1", [id]);
  if (!row) throw new Error(`Payout transfer attempt not found: ${id}`);
  return mapAttempt(row);
}

export async function payoutTransferAttemptsForOwner(db: AppDatabase, ownerType: PayoutRecipientType, ownerId: string): Promise<PayoutTransferAttempt[]> {
  return (await db.query<PayoutTransferAttemptRow>(
    "SELECT * FROM payout_transfer_attempts WHERE owner_type = $1 AND owner_id = $2 ORDER BY created_at DESC, id DESC",
    [ownerType, ownerId],
  )).map(mapAttempt);
}

export async function payoutTransferOperationsQueue(db: AppDatabase): Promise<PayoutTransferAttempt[]> {
  return (await db.query<PayoutTransferAttemptRow>(
    "SELECT * FROM payout_transfer_attempts ORDER BY CASE status WHEN 'reconciling' THEN 0 WHEN 'failed' THEN 1 WHEN 'processing' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END, updated_at ASC, id ASC",
  )).map(mapAttempt);
}

export async function confirmPayoutTransferFromEvidence(
  db: AppDatabase,
  input: { attemptId: string; providerReference: string; actor: AuditActor; note: string },
): Promise<PayoutTransferAttempt> {
  const attempt = await getPayoutTransferAttempt(db, input.attemptId);
  if (!attempt.outboxCommandId) throw new Error("Payout attempt has no transfer command.");
  const command = await getOutboxCommand<PayoutTransferCommandPayload>(db, attempt.outboxCommandId);
  await persistPayoutTransferSuccess(db, command, { providerReference: input.providerReference, status: "succeeded" }, input.actor, input.note, true);
  return await getPayoutTransferAttempt(db, input.attemptId);
}

export async function rejectPayoutTransferFromEvidence(
  db: AppDatabase,
  input: { attemptId: string; actor: AuditActor; note: string; providerReference?: string },
): Promise<PayoutTransferAttempt> {
  await failPayoutTransferAttempt(db, input.attemptId, input.note, input.actor, input.providerReference);
  const attempt = await getPayoutTransferAttempt(db, input.attemptId);
  if (attempt.outboxCommandId) {
    const now = new Date().toISOString();
    await db.execute(
      "UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'failed', provider_reference = COALESCE($1, provider_reference), error_type = 'PayoutProviderRejected', error_message = $2, lease_owner = NULL, lease_expires_at = NULL, updated_at = $3 WHERE id = $4 AND status IN ('processing', 'reconciling', 'dead_letter')",
      [input.providerReference ?? null, input.note, now, attempt.outboxCommandId],
    );
  }
  return await getPayoutTransferAttempt(db, input.attemptId);
}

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

async function revalidateAttemptForDelivery(db: AppDatabase, payload: PayoutTransferCommandPayload, provider: PayoutProvider): Promise<void> {
  await assertFinancialReconciliationClear(db, payload.currency);
  const payout = await getPayout(db, payload.payoutId);
  if (payout.status !== "processing" || payout.amount !== payload.amount || payout.currency !== payload.currency || payout.paymentId !== payload.paymentId) throw new Error("Payout changed after transfer queuing.");
  const recipient = await activePayoutRecipientForOwner(db, payload.ownerType, payload.ownerId);
  const eligibility = await payoutEligibilityForOwner(db, payload.ownerType, payload.ownerId);
  if (!recipient || recipient.id !== payload.recipientId || recipient.status !== "active" || recipient.provider !== provider.name) throw new Error("The queued payout recipient is no longer active.");
  if (!eligibility || eligibility.status !== "eligible" || eligibility.recipientId !== recipient.id) throw new Error("The payout owner is no longer eligible.");
  if (payload.ownerType === "merchant") {
    const hold = await payoutHoldReasonForMerchant(db, payload.ownerId);
    if (hold) throw new Error(hold);
  }
  const payment = await getPayment(db, payload.paymentId);
  const order = await getOrder(db, payout.orderId!);
  if (payment.status !== "confirmed" || order.status !== "completed") throw new Error("Payment or order became ineligible before payout delivery.");
  if (await latestReturnCaseForOrder(db, order.id)) throw new Error("A return or dispute case blocks payout delivery.");
  if (await db.queryOne("SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1", [payload.paymentId])) {
    throw new Error("A payment adjustment is active for this payout.");
  }
  const negative = await settlementNegativeBalance(db, { ownerType: payload.ownerType, ownerId: payload.ownerId, currency: payload.currency });
  if (negative.amount > 0) throw new Error("Outstanding negative settlement balance blocks payout delivery.");
  const balance = await recipientSettlementBalance(db, { paymentId: payload.paymentId, recipientType: payload.ownerType, recipientId: payload.ownerId, currency: payload.currency });
  if (balance.held !== 0 || balance.available !== payload.amount) throw new Error("Funded payout balance changed before provider delivery.");
}

async function moveAttemptToProcessing(db: AppDatabase, id: string): Promise<void> {
  const before = await getPayoutTransferAttempt(db, id);
  if (before.status === "processing") return;
  if (!["queued", "reconciling"].includes(before.status)) throw new Error("Payout transfer attempt cannot enter processing.");
  const now = new Date().toISOString();
  await db.transaction(async (transaction) => {
    await transaction.execute("UPDATE payout_transfer_attempts SET status = 'processing', started_at = COALESCE(started_at, $1), failure_reason = NULL, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'reconciling')", [now, now, id]);
    await insertAttemptEvent(transaction, id, "processing", { actorType: "system", actorId: "payout-worker" }, "Payout worker claimed the transfer command.", undefined, now);
  });
}

async function markPayoutTransferReconciling(db: AppDatabase, id: string, reason: string, providerReference?: string): Promise<void> {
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

async function attemptByIdempotencyKey(db: AppDatabase, idempotencyKey: string): Promise<PayoutTransferAttemptRow | undefined> {
  return await db.queryOne<PayoutTransferAttemptRow>("SELECT * FROM payout_transfer_attempts WHERE idempotency_key = $1", [idempotencyKey]);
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
  };
}

function formatMinorUnits(amount: number, currency: Currency): string {
  return new Intl.NumberFormat("en-NG", { style: "currency", currency }).format(amount / 100);
}

function isTransientProviderFailure(error: unknown): boolean {
  return /timeout|timed out|temporar|rate limit|429|502|503|504|ECONNRESET|ENOTFOUND|network/i.test(error instanceof Error ? error.message : String(error));
}

function payoutFailureDisposition(command: OutboxCommand<PayoutTransferCommandPayload>, error: unknown) {
  if (error instanceof AmbiguousProviderError) return "unknown";
  return error instanceof PayoutTransferRejectedError || command.attempts >= command.maxAttempts || !isTransientProviderFailure(error)
    ? "final_failure" : "retryable_failure";
}
