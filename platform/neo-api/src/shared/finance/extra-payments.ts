import { randomUUID } from "node:crypto";

import { getUser } from "../../commerce/commerce";
import type { OrderRecord } from "../../commerce/orders";
import type { AppDatabase } from "../db";
import { isErasedPhone, type Currency } from "../domain";
import { enqueueOutboxCommand } from "../durable-queue";
import type { PaymentRecord } from "../payments";
import { guardOutboundDisclosure } from "../platform/outbound-disclosure";
import { postJournalTransaction, type FinancialJournalTransaction } from "./ledger";
import { ACTIVE_SETTLEMENT_POLICY_VERSION } from "./settlement-policy";

/**
 * An extra payment is a confirmed payment for an order that another payment already paid, for example through an old
 * payment link. The money belongs to the buyer. It is never credited to the seller, and only staff can refund it.
 */
const EXTRA_CAPTURE = "extra_payment_capture";
const EXTRA_PAYMENT_ALERT = "duplicate_order_payment";
/** The order was marked paid by hand, so the "extra" payment may be the only real one. */
const HAND_CONFIRMED_ALERT = "payment_confirmed_by_hand_check";
export const CHARGED_TWICE_ALERT = "payment_charged_twice";

/** SQL that is true for an extra payment. Anything that counts or judges an order by its payments must leave these out. */
export function extraPaymentSql(payment: string): string {
  return `EXISTS (SELECT 1 FROM financial_journal_transactions held WHERE held.idempotency_key = 'payment:' || ${payment}.id || ':capture-allocation'
    AND held.transaction_type = '${EXTRA_CAPTURE}')`;
}

/** The other payment that paid this order. Call with the order locked, so two payments confirmed at the same moment are compared one after the other. */
export async function otherPaymentOfPaidOrder(db: AppDatabase, payment: Pick<PaymentRecord, "id" | "orderId">): Promise<string | undefined> {
  return (await db.queryOne<{ id: string }>(
    "SELECT id FROM payments WHERE order_id = $1 AND id <> $2 AND status IN ('confirmed', 'partially_refunded', 'refunded') ORDER BY created_at DESC, id DESC LIMIT 1",
    [payment.orderId, payment.id],
  ))?.id;
}

/**
 * The creation time to store with a payment that pays its order. Payouts, refunds and order lists read an order's newest
 * payment, so the one that paid must be the newest, also for older code that runs during a deploy or after a rollback.
 */
export async function newestPaymentTime(db: AppDatabase, payment: Pick<PaymentRecord, "id" | "orderId" | "createdAt">): Promise<string> {
  const newer = await db.queryOne<{ created_at: string }>(
    "SELECT created_at FROM payments WHERE order_id = $1 AND id <> $2 AND created_at >= $3 ORDER BY created_at DESC LIMIT 1",
    [payment.orderId, payment.id, payment.createdAt],
  );
  return newer ? new Date(Date.parse(newer.created_at) + 1).toISOString() : payment.createdAt;
}

/** True when staff confirmed this payment and no provider event has confirmed it since. A confirmed payment accepts only confirmed events. */
export async function confirmedOnlyByHand(db: AppDatabase, paymentId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT payment.id FROM payments payment JOIN financial_journal_transactions capture ON capture.idempotency_key = $2 AND capture.source_event_id = $3
     WHERE payment.id = $1 AND NOT EXISTS (SELECT 1 FROM payment_webhook_events event WHERE event.payment_id = payment.id AND event.processed_at > payment.confirmed_at)`,
    [paymentId, captureKey(paymentId), `manual-payment-reconciliation:${paymentId}`],
  ));
}

export async function isExtraPayment(db: AppDatabase, paymentId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    "SELECT id FROM financial_journal_transactions WHERE idempotency_key = $1 AND transaction_type = $2",
    [captureKey(paymentId), EXTRA_CAPTURE],
  ));
}

/**
 * Books the money as owed to the buyer, asks staff to look at it and tells the buyer once. Safe to repeat.
 * With `handConfirmedPaymentId` the order's own payment is not proven, so staff must check that one first and the buyer is not told.
 */
export async function holdExtraPayment(
  db: AppDatabase,
  input: { order: OrderRecord; payment: PaymentRecord; sourceEventId: string; returned: number; notificationProvider?: string; handConfirmedPaymentId?: string },
): Promise<void> {
  const { order, payment, handConfirmedPaymentId: byHand } = input;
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
  if (byHand) {
    await alertStaff(db, { type: HAND_CONFIRMED_ALERT, entityId: payment.id, order, payment, now,
      message: `Order ${order.orderNumber} was marked paid by hand with payment ${byHand}. The provider has now confirmed another payment, ${payment.id}, of ${amountText(payment)}. Do not refund it yet: it may be the buyer's only real payment. First check with the provider or the bank whether the money for payment ${byHand} arrived. The new payment is held, the seller's payout has not changed and the buyer has not been told. If both arrived, queue a refund for payment ${payment.id}. If payment ${byHand} never arrived, do not refund; a developer must correct the records.` });
    return;
  }
  await announceExtraPayment(db, input);
}

/** `returned` is the part that the provider already sent back to the buyer. When that is all of it, the refund message says enough. */
export async function announceExtraPayment(
  db: AppDatabase,
  input: { order: OrderRecord; payment: PaymentRecord; sourceEventId: string; returned: number; notificationProvider?: string },
): Promise<void> {
  const { order, payment, returned } = input;
  const now = new Date().toISOString();
  const held = { amount: payment.amount - returned, currency: payment.currency };
  const back = amountText({ ...held, amount: returned });
  await alertStaff(db, { type: EXTRA_PAYMENT_ALERT, entityId: payment.id, order, payment, now,
    message: `Order ${order.orderNumber} was paid more than once. Extra payment ${payment.id} of ${amountText(payment)} is held for the buyer and is not in the seller's payout. ${returned ? `${back} of it already went back; ${amountText(held)} is still held` : "Nothing has been refunded"}. Check it with the provider, then queue a refund for this payment id.` });
  if (!input.notificationProvider || held.amount <= 0) return;
  const buyer = await getUser(db, order.buyerId);
  if (isErasedPhone(buyer.phoneNumber)) return;
  const holding = (money: string) => returned ? `${back} of it has already gone back, and we are holding the other ${amountText(held)} for you. Our team is checking it.`
    : `We are holding ${money} for you and our team is checking it.`;
  const body = orderIsClosed(order)
    ? `We received another payment of ${amountText(payment)} for order ${order.orderNumber}, which was already ${order.status}. ${holding("this money")} Please do not pay for this order again.`
    : `We received an extra payment of ${amountText(payment)} for order ${order.orderNumber}, which was already paid. Your order has not changed. ${holding("the extra money")} Please do not pay again.`;
  // The text carries no name, phone or address. If the guard refuses, the payment record and the staff alert stay.
  const disclosure = await guardOutboundDisclosure(db, {
    eventId: input.sourceEventId, purpose: "owner_reply", recipient: { tenantId: "neo", subjectKey: `user:${buyer.id}` }, fields: [],
  });
  if (!disclosure.allowed) return;
  await enqueueOutboxCommand(db, {
    commandType: "whatsapp_send",
    // The same queue as the refund notice for this payment, so the buyer reads this one first.
    aggregateType: "payment_adjustment_notice",
    aggregateId: payment.id,
    payload: { message: { toPhoneNumber: buyer.phoneNumber, messageType: "text", body } },
    idempotencyKey: `extra-payment:${payment.id}:received`,
    orderingSequence: 0,
    provider: input.notificationProvider,
  });
}

/** Messages to the buyer must not speak of such an order as if it goes on. */
export function orderIsClosed(order: Pick<OrderRecord, "status">): boolean {
  return order.status === "refunded" || order.status === "cancelled";
}

/** One link can be charged twice, for example by two bank transfers. Neo keeps one record per link, so staff must settle the second charge. */
export async function reportSecondCharge(db: AppDatabase, input: { order: OrderRecord; payment: PaymentRecord; transactionId: string }): Promise<void> {
  const { order, payment, transactionId } = input;
  const entityId = `${payment.id}:${transactionId}`;
  if (await db.queryOne("SELECT id FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment' AND entity_id = $2", [CHARGED_TWICE_ALERT, entityId])) return;
  const returned = await returnedAmount(db, payment.id);
  const refund = `refund transaction ${transactionId} in the provider's dashboard: Neo then asks you about that refund before it changes the order or the seller's payout. Do not use the refund form for it. Close this alert when the second charge is settled.`;
  await alertStaff(db, { type: CHARGED_TWICE_ALERT, entityId, order, payment, now: new Date().toISOString(),
    message: `Payment ${payment.id} for order ${order.orderNumber} was charged twice by the provider: transaction ${payment.providerTransactionId}, then transaction ${transactionId}, ${amountText(payment)} each. The second charge is not in the seller's payout or in Neo's books${returned
      ? `. Do not refund anything yet: ${amountText({ amount: returned, currency: payment.currency })} had already gone back on this payment before Neo saw the second charge, and Neo counted it as a return of transaction ${payment.providerTransactionId}. It may have been the second charge. Check both transactions with the provider. If transaction ${transactionId} already went back, do not refund it again; a developer must correct the order and the seller's balance. If it did not, you can ${refund}`
      : `, and Neo has not refunded it. Check both transactions with the provider. You can ${refund}`}` });
}

/**
 * True when a refund or chargeback of this payment may be about its second charge, because the provider did not name the
 * first one. This stays true after staff close the alert: the provider can report a refund or a chargeback weeks later.
 */
export async function mayBeSecondCharge(db: AppDatabase, payment: PaymentRecord, providerTransactionId: string | undefined): Promise<boolean> {
  if (providerTransactionId && providerTransactionId === payment.providerTransactionId) return false;
  return Boolean(await db.queryOne(
    "SELECT id FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment' AND entity_id LIKE $2 || ':%' LIMIT 1",
    [CHARGED_TWICE_ALERT, payment.id],
  ));
}

/** What the provider already sent back on this payment, by refund or lost chargeback, as far as Neo counted it. */
export async function returnedAmount(db: AppDatabase, paymentId: string): Promise<number> {
  const row = await db.queryOne<{ amount: number }>(
    "SELECT COALESCE(SUM(amount), 0) AS amount FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status IN ('succeeded', 'lost')", [paymentId]);
  return Number(row?.amount ?? 0);
}

/** Closes the "paid by hand" checks of an order whose own payment is now proven, and returns the payments they were about. */
export async function closeHandConfirmedChecks(db: AppDatabase, orderId: string): Promise<string[]> {
  const checks = await db.query<{ id: string; entity_id: string }>(
    "SELECT alert.id, alert.entity_id FROM financial_operations_alerts alert JOIN payments payment ON payment.id = alert.entity_id WHERE alert.alert_type = $1 AND alert.status = 'open' AND payment.order_id = $2", [HAND_CONFIRMED_ALERT, orderId]);
  for (const check of checks) await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE id = $2", [new Date().toISOString(), check.id]);
  return checks.map((check) => check.entity_id);
}

export async function alertStaff(db: AppDatabase, input: { type: string; entityId: string; message: string; order: OrderRecord; payment: PaymentRecord; now: string }): Promise<void> {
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

export function amountText(payment: Pick<PaymentRecord, "amount" | "currency">): string {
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
      "UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type IN ($2, $3) AND entity_type = 'payment' AND entity_id = $4 AND status = 'open'",
      [new Date().toISOString(), EXTRA_PAYMENT_ALERT, HAND_CONFIRMED_ALERT, payment.id],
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
