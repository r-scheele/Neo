import { randomUUID } from "node:crypto";

import { getUser } from "../../commerce/commerce";
import type { OrderRecord } from "../../commerce/orders";
import type { AppDatabase } from "../db";
import type { Currency } from "../domain";
import { enqueueOutboxCommand } from "../durable-queue";
import type { PaymentRecord } from "../payments";
import { postJournalTransaction, type FinancialJournalTransaction } from "./ledger";
import { ACTIVE_SETTLEMENT_POLICY_VERSION } from "./settlement-policy";

/**
 * An extra payment is a confirmed payment for an order that another payment already paid, for example through an old
 * payment link. The money belongs to the buyer. It is never credited to the seller, and only staff can refund it.
 */
const EXTRA_CAPTURE = "extra_payment_capture";
const EXTRA_PAYMENT_ALERT = "duplicate_order_payment";

/** SQL that is true for an extra payment. Anything that counts or judges an order by its payments must leave these out. */
export function extraPaymentSql(payment: string): string {
  return `EXISTS (SELECT 1 FROM financial_journal_transactions held WHERE held.idempotency_key = 'payment:' || ${payment}.id || ':capture-allocation'
    AND held.transaction_type = '${EXTRA_CAPTURE}')`;
}

/**
 * The SQL order that puts first the payment an order stands on: one that took money before one that did not, an extra
 * payment after the one that paid the order, then the newest.
 */
export function orderPaymentPriority(payment: string): string {
  return `(${payment}.status IN ('confirmed', 'partially_refunded', 'refunded')) DESC,
    ${extraPaymentSql(payment)} ASC,
    ${payment}.created_at DESC, ${payment}.id DESC`;
}

/** Call with the order locked, so two payments confirmed at the same moment are compared one after the other. */
export async function orderPaidByAnotherPayment(db: AppDatabase, payment: Pick<PaymentRecord, "id" | "orderId">): Promise<boolean> {
  return Boolean(await db.queryOne(
    "SELECT id FROM payments WHERE order_id = $1 AND id <> $2 AND status IN ('confirmed', 'partially_refunded', 'refunded') LIMIT 1",
    [payment.orderId, payment.id],
  ));
}

export async function isExtraPayment(db: AppDatabase, paymentId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    "SELECT id FROM financial_journal_transactions WHERE idempotency_key = $1 AND transaction_type = $2",
    [captureKey(paymentId), EXTRA_CAPTURE],
  ));
}

/** Books the money as owed to the buyer, asks staff to look at it and tells the buyer once. Safe to repeat. */
export async function holdExtraPayment(
  db: AppDatabase,
  input: { order: OrderRecord; payment: PaymentRecord; sourceEventId: string; notificationProvider?: string },
): Promise<void> {
  const { order, payment } = input;
  const now = new Date().toISOString();
  await postJournalTransaction(db, {
    transactionType: EXTRA_CAPTURE,
    sourceType: "payment",
    sourceId: payment.id,
    sourceEventId: input.sourceEventId,
    // The key of the normal seller allocation, so no other path can credit a seller for this payment later.
    idempotencyKey: captureKey(payment.id),
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency: payment.currency,
    description: `Extra payment for order ${order.orderNumber}, held for the buyer.`,
    occurredAt: payment.confirmedAt ?? now,
    entries: [
      { account: clearingAccount(payment.currency), direction: "debit", amount: payment.amount, memo: "Provider-funded extra payment." },
      { account: buyerRefundAccount(payment.currency), direction: "credit", amount: payment.amount, memo: "Owed to the buyer until refunded." },
    ],
  });
  await alertStaff(db, { type: EXTRA_PAYMENT_ALERT, entityId: payment.id, order, payment, now,
    message: `Order ${order.orderNumber} was paid more than once. Extra payment ${payment.id} of ${amountText(payment)} is held for the buyer and is not in the seller's payout. Nothing has been refunded. Check it with the provider, then queue a refund for this payment id.` });
  if (!input.notificationProvider) return;
  const buyer = await getUser(db, order.buyerId);
  await enqueueOutboxCommand(db, {
    commandType: "whatsapp_send",
    // The same queue as the refund notice for this payment, so the buyer reads this one first.
    aggregateType: "payment_adjustment_notice",
    aggregateId: payment.id,
    payload: { message: { toPhoneNumber: buyer.phoneNumber, messageType: "text",
      body: `We received an extra payment of ${amountText(payment)} for order ${order.orderNumber}, which was already paid. Your order has not changed. We are holding the extra money for you and our team is checking it. Please do not pay again.` } },
    idempotencyKey: `extra-payment:${payment.id}:received`,
    orderingSequence: 0,
    provider: input.notificationProvider,
  });
}

/** One link can be charged twice, for example by two bank transfers. Neo keeps one record per link, so staff must settle the second charge. */
export async function reportSecondCharge(db: AppDatabase, input: { order: OrderRecord; payment: PaymentRecord; transactionId: string }): Promise<void> {
  const { order, payment, transactionId } = input;
  await alertStaff(db, { type: "payment_charged_twice", entityId: `${payment.id}:${transactionId}`, order, payment, now: new Date().toISOString(),
    message: `Payment ${payment.id} for order ${order.orderNumber} was charged twice by the provider: transaction ${payment.providerTransactionId}, then transaction ${transactionId}, ${amountText(payment)} each. The second charge is not in the seller's payout or in Neo's books, and nothing has been refunded. Check both transactions with the provider.` });
}

async function alertStaff(db: AppDatabase, input: { type: string; entityId: string; message: string; order: OrderRecord; payment: PaymentRecord; now: string }): Promise<void> {
  const { order, payment } = input;
  await db.execute(
    `INSERT INTO financial_operations_alerts
     (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at, resolved_at)
     VALUES ($1, $2, 'payment', $3, 'critical', $4, $5, 'open', $6, NULL)
     ON CONFLICT (alert_type, entity_type, entity_id, status) DO NOTHING`,
    [randomUUID(), input.type, input.entityId, input.message,
      JSON.stringify({ orderId: order.id, orderNumber: order.orderNumber, provider: payment.provider, providerReference: payment.providerReference, amount: payment.amount, currency: payment.currency }), input.now],
  );
}

function amountText(payment: PaymentRecord): string {
  return `${payment.currency} ${(payment.amount / 100).toFixed(2)}`;
}

/** Takes a refund, reversal or chargeback of an extra payment out of the money held for the buyer. */
export async function postExtraPaymentAdjustment(
  db: AppDatabase,
  input: { payment: PaymentRecord; amount: number; adjustmentType: "refund" | "reversal" | "chargeback"; sourceEventId: string; occurredAt: string; fullyReturned: boolean },
): Promise<FinancialJournalTransaction> {
  const { payment, amount } = input;
  const transaction = await postJournalTransaction(db, {
    transactionType: `payment_${input.adjustmentType}`,
    sourceType: "payment",
    sourceId: payment.id,
    sourceEventId: input.sourceEventId,
    idempotencyKey: `payment-adjustment:${input.sourceEventId}`,
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    currency: payment.currency,
    description: `${input.adjustmentType} of an extra payment held for the buyer.`,
    occurredAt: input.occurredAt,
    entries: [
      { account: buyerRefundAccount(payment.currency), direction: "debit", amount, memo: "Return an extra payment to the buyer." },
      { account: clearingAccount(payment.currency), direction: "credit", amount, memo: "Record provider refund, reversal, or chargeback." },
    ],
  });
  if (input.fullyReturned) {
    await db.execute(
      "UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND entity_id = $3 AND status = 'open'",
      [new Date().toISOString(), EXTRA_PAYMENT_ALERT, payment.id],
    );
  }
  return transaction;
}

function captureKey(paymentId: string): string {
  return `payment:${paymentId}:capture-allocation`;
}

function clearingAccount(currency: Currency) {
  return { ownerType: "platform", ownerId: "neo", accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit", currency } as const;
}

function buyerRefundAccount(currency: Currency) {
  return { ownerType: "platform", ownerId: "neo", accountCode: "buyer_refund_payable", accountClass: "liability", normalSide: "credit", currency } as const;
}
