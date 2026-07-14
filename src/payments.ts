import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { type AuditActor, insertAuditLog } from "./audit";
import { getUser } from "./commerce";
import { runInTransaction, type AppDatabase } from "./db";
import { AmbiguousProviderError, enqueueOutboxCommand, type OutboxCommand } from "./durable-queue";
import {
  type Currency,
  type OrderStatus,
  type PaymentMethod,
  type PaymentProviderName,
  type PaymentStatus,
  isCurrency,
  isPaymentMethod,
  isPaymentProviderName,
  isPaymentStatus,
} from "./domain";
import type { RuntimeEnv } from "./env";
import { type OrderRecord, getOrder } from "./orders";
import { privateUploadPath, requirePrivateUpload } from "./uploads";

type PaymentRow = {
  id: string;
  order_id: string;
  provider: PaymentProviderName;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  currency: Currency;
  provider_reference: string;
  neo_reference: string;
  virtual_account_number: string | null;
  bank_name: string | null;
  account_name: string | null;
  checkout_url: string | null;
  payer_name: string | null;
  webhook_payload: string | null;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
};

type WebhookEventRow = {
  payment_id: string;
};

type PaymentReceiptRow = {
  id: string;
  payment_id: string;
  order_id: string;
  buyer_id: string;
  receipt_url: string;
  status: PaymentReceiptStatus;
  reviewed_by_user_id: string | null;
  review_note: string | null;
  submitted_at: string;
  reviewed_at: string | null;
  updated_at: string;
};

export type PaymentRecord = {
  id: string;
  orderId: string;
  provider: PaymentProviderName;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  currency: Currency;
  providerReference: string;
  neoReference: string;
  virtualAccountNumber?: string;
  bankName?: string;
  accountName?: string;
  checkoutUrl?: string;
  payerName?: string;
  webhookPayload?: unknown;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type PaymentReceiptStatus = "pending_review" | "confirmed" | "rejected";

export type PaymentReceiptRecord = {
  id: string;
  paymentId: string;
  orderId: string;
  buyerId: string;
  receiptUrl: string;
  status: PaymentReceiptStatus;
  reviewedByUserId?: string;
  reviewNote?: string;
  submittedAt: string;
  reviewedAt?: string;
  updatedAt: string;
};

export type PaymentProviderInitiation = {
  providerReference: string;
  method: PaymentMethod;
  status: PaymentStatus;
  virtualAccountNumber?: string;
  bankName?: string;
  accountName?: string;
  checkoutUrl?: string;
};

export type PaymentWebhookEvent = {
  eventId: string;
  providerReference: string;
  orderId?: string;
  orderNumber?: string;
  status: Extract<PaymentStatus, "confirmed" | "failed" | "expired">;
  payerName?: string;
  confirmedAt?: string;
  amount?: number;
  currency?: Currency;
  rawPayload: unknown;
};

export type PaymentProvider = {
  name: PaymentProviderName;
  initiatePayment(request: {
    orderId: string;
    orderNumber: string;
    amount: number;
    currency: Currency;
    method: PaymentMethod;
    callbackUrl?: string;
    customerEmail?: string;
    customerPhone?: string;
    commandId?: string;
    idempotencyKey?: string;
    attempt?: number;
    timeoutMs?: number;
    traceId?: string;
  }): PaymentProviderInitiation | Promise<PaymentProviderInitiation>;
  parseWebhook(payload: unknown): PaymentWebhookEvent;
};

export type PaymentInitializeCommandPayload = {
  paymentId: string;
  orderId: string;
  method: PaymentMethod;
  callbackUrl?: string;
  actor: AuditActor;
  notification?: { chatSessionId: string; phoneNumber: string; provider: string };
};

export type ManualPaymentReconciliationDecision = "confirm" | "fail";

export type ManualPaymentReconciliationResult = {
  order: OrderRecord;
  payment: PaymentRecord;
};

export type PaymentReceiptReviewResult = {
  order: OrderRecord;
  payment: PaymentRecord;
  receipt: PaymentReceiptRecord;
};

export const mockPaymentProvider: PaymentProvider = {
  name: "mock",
  initiatePayment(request) {
    return {
      providerReference: `mock_${request.orderNumber}_${randomUUID().slice(0, 8)}`,
      method: request.method,
      status: "pending",
      virtualAccountNumber: "0000000000",
      bankName: "Mock Bank",
      accountName: "Neo Mock Collections",
    };
  },
  parseWebhook(payload) {
    const event = payload as Partial<PaymentWebhookEvent>;

    if (!event.eventId || !event.providerReference || !event.status) {
      throw new Error("Mock payment webhook requires eventId, providerReference, and status.");
    }

    if (!["confirmed", "failed", "expired"].includes(event.status)) {
      throw new Error(`Unsupported mock payment webhook status: ${event.status}`);
    }

    return {
      eventId: event.eventId,
      providerReference: event.providerReference,
      status: event.status,
      payerName: event.payerName,
      confirmedAt: event.confirmedAt,
      rawPayload: payload,
    };
  },
};

export function createPaymentProviderFromEnv(env: RuntimeEnv): PaymentProvider {
  if (env.MOCK_PAYMENT_PROVIDER) {
    return mockPaymentProvider;
  }

  const provider = env.PAYMENT_PROVIDER ?? "paystack";

  if (provider === "paystack" && env.PAYSTACK_SECRET_KEY) {
    return createPaystackPaymentProvider({ secretKey: env.PAYSTACK_SECRET_KEY });
  }

  if (provider === "flutterwave" && env.FLUTTERWAVE_SECRET_KEY && env.FLUTTERWAVE_WEBHOOK_SECRET) {
    return createFlutterwavePaymentProvider({ secretKey: env.FLUTTERWAVE_SECRET_KEY, webhookSecret: env.FLUTTERWAVE_WEBHOOK_SECRET });
  }

  throw new Error(`Live payment provider ${provider} is not configured.`);
}

export function createPaystackPaymentProvider(input: { secretKey: string; baseUrl?: string }): PaymentProvider {
  const baseUrl = input.baseUrl ?? "https://api.paystack.co";

  return {
    name: "paystack",
    async initiatePayment(request) {
      const response = await fetch(`${baseUrl}/transaction/initialize`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount: request.amount,
          callback_url: request.callbackUrl,
          currency: request.currency,
          email: request.customerEmail ?? fallbackPaymentEmail(request),
          metadata: {
            orderId: request.orderId,
            orderNumber: request.orderNumber,
            phoneNumber: request.customerPhone,
          },
          reference: request.idempotencyKey ?? request.orderNumber,
        }),
        signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
      });
      const body = (await response.json().catch(() => undefined)) as
        | { status?: boolean; message?: string; data?: { authorization_url?: string; reference?: string } }
        | undefined;

      if (!response.ok || !body?.status || !body.data?.authorization_url) {
        throw new Error(`Paystack payment initialization failed: ${body?.message ?? response.statusText}`);
      }

      return {
        providerReference: body.data.reference ?? request.orderNumber,
        method: "payment_link",
        status: "pending",
        checkoutUrl: body.data.authorization_url,
      };
    },
    parseWebhook(payload) {
      const { rawBody, signature } = paystackWebhookPayload(payload);

      if (!verifyPaystackSignature(rawBody, signature, input.secretKey)) {
        throw new Error("Invalid Paystack webhook signature.");
      }

      const event = JSON.parse(rawBody) as {
        event?: string;
        data?: {
          id?: number | string;
          reference?: string;
          status?: string;
          amount?: number;
          currency?: string;
          metadata?: { orderId?: string; orderNumber?: string };
          paid_at?: string;
          customer?: { first_name?: string; last_name?: string; email?: string };
        };
      };
      const eventType = required(event.event, "Paystack event type");
      if (!["charge.success", "charge.failed"].includes(eventType)) throw new Error(`Unsupported Paystack webhook event: ${eventType}.`);
      const reference = required(event.data?.reference, "Paystack reference");
      const paystackStatus = required(event.data?.status, "Paystack transaction status");
      if (!["success", "failed", "abandoned"].includes(paystackStatus)) throw new Error(`Unsupported Paystack transaction status: ${paystackStatus}.`);
      if (eventType === "charge.success" && paystackStatus !== "success") throw new Error("Paystack success event has a non-success transaction status.");
      if (eventType === "charge.failed" && paystackStatus === "success") throw new Error("Paystack failed event has a success transaction status.");
      const amount = event.data?.amount;
      if (!Number.isSafeInteger(amount) || amount! < 0) throw new Error("Paystack webhook amount must be a non-negative integer in minor units.");
      const currencyValue = required(event.data?.currency, "Paystack currency").toUpperCase();
      if (!isCurrency(currencyValue)) throw new Error(`Unsupported Paystack currency: ${currencyValue}.`);
      const orderId = required(event.data?.metadata?.orderId, "Paystack order metadata id");
      const orderNumber = required(event.data?.metadata?.orderNumber, "Paystack order metadata number");
      const status: Extract<PaymentStatus, "confirmed" | "failed" | "expired"> =
        eventType === "charge.success" ? "confirmed" : paystackStatus === "abandoned" ? "expired" : "failed";
      const customerName = [event.data?.customer?.first_name, event.data?.customer?.last_name].filter(Boolean).join(" ").trim();

      return {
        eventId: `${eventType}:${event.data?.id ?? reference}`,
        providerReference: reference,
        orderId,
        orderNumber,
        status,
        payerName: customerName || event.data?.customer?.email,
        confirmedAt: status === "confirmed" ? event.data?.paid_at : undefined,
        amount,
        currency: currencyValue,
        rawPayload: event,
      };
    },
  };
}

export function createFlutterwavePaymentProvider(input: { secretKey: string; webhookSecret: string; baseUrl?: string }): PaymentProvider {
  const secretKey = required(input.secretKey, "Flutterwave secret key");
  const webhookSecret = required(input.webhookSecret, "Flutterwave webhook secret");
  const baseUrl = (input.baseUrl ?? "https://api.flutterwave.com/v3").replace(/\/$/, "");

  return {
    name: "flutterwave",
    async initiatePayment(request) {
      const email = request.customerEmail ?? fallbackPaymentEmail(request);
      const txRef = (request.idempotencyKey ?? request.commandId ?? request.orderNumber).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
      const amount = request.amount / 100;
      const response = await fetch(`${baseUrl}/payments`, {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          amount,
          currency: request.currency,
          customer: { email, phonenumber: request.customerPhone },
          customizations: { description: `Payment for ${request.orderNumber}`, title: "Neo order payment" },
          meta: { orderId: request.orderId, orderNumber: request.orderNumber },
          payment_options: "card,banktransfer,ussd",
          payload_hash: flutterwavePayloadHash({ amount, currency: request.currency, email, secretKey, txRef }),
          redirect_url: required(request.callbackUrl, "Flutterwave redirect URL"),
          tx_ref: txRef,
        }),
        signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
      });
      const body = (await response.json().catch(() => undefined)) as { status?: string; message?: string; data?: { link?: string } } | undefined;

      if (!response.ok || body?.status !== "success" || !body.data?.link) {
        throw new Error(`Flutterwave payment initialization failed: ${body?.message ?? response.statusText}`);
      }

      return { providerReference: txRef, method: "payment_link", status: "pending", checkoutUrl: body.data.link };
    },
    parseWebhook(payload) {
      const { legacySignature, rawBody, signature } = flutterwaveWebhookPayload(payload);

      if (!verifyFlutterwaveSignature(rawBody, signature, legacySignature, webhookSecret)) {
        throw new Error("Invalid Flutterwave webhook signature.");
      }

      const event = JSON.parse(rawBody) as {
        id?: string;
        type?: string;
        event?: string;
        data?: {
          id?: string | number;
          tx_ref?: string;
          reference?: string;
          status?: string;
          amount?: number | string;
          currency?: string;
          created_at?: string;
          customer?: { name?: string; email?: string };
        };
      };
      const eventType = event.type ?? event.event;
      if (eventType !== "charge.completed") throw new Error(`Unsupported Flutterwave webhook event: ${eventType ?? "unknown"}.`);
      const providerReference = required(event.data?.tx_ref ?? event.data?.reference, "Flutterwave transaction reference");
      const status = flutterwavePaymentStatus(event.data?.status);
      const amount = Number(event.data?.amount);
      const currency = event.data?.currency?.toUpperCase();
      if (currency && !isCurrency(currency)) throw new Error(`Unsupported Flutterwave currency: ${currency}.`);

      return {
        eventId: event.id ?? `${eventType}:${event.data?.id ?? providerReference}`,
        providerReference,
        status,
        payerName: event.data?.customer?.name ?? event.data?.customer?.email,
        confirmedAt: status === "confirmed" ? event.data?.created_at : undefined,
        amount: Number.isFinite(amount) ? Math.round(amount * 100) : undefined,
        currency: currency as Currency | undefined,
        rawPayload: event,
      };
    },
  };
}

export function canTransitionPaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  return (PAYMENT_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

export function assertManualPaymentReconciliationAllowed(input: {
  decision: ManualPaymentReconciliationDecision;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  reason?: string;
}): void {
  const reason = input.reason?.trim();

  if (!reason) {
    throw new Error("A reconciliation reason is required.");
  }

  if (input.decision === "confirm") {
    if (input.paymentStatus === "confirmed") {
      throw new Error("Payment is already confirmed.");
    }

    if (input.paymentStatus === "refunded" || input.paymentStatus === "partially_refunded") {
      throw new Error("Refunded payments cannot be manually confirmed.");
    }

    if (!["awaiting_payment", "payment_pending"].includes(input.orderStatus)) {
      throw new Error(`Cannot confirm payment for order in ${input.orderStatus} status.`);
    }

    return;
  }

  if (input.decision === "fail") {
    if (input.paymentStatus === "failed") {
      throw new Error("Payment is already failed.");
    }

    if (input.paymentStatus === "confirmed" || input.paymentStatus === "refunded" || input.paymentStatus === "partially_refunded") {
      throw new Error("Captured or refunded payments cannot be manually failed.");
    }

    if (!["initiated", "pending", "expired"].includes(input.paymentStatus)) {
      throw new Error(`Cannot manually fail a ${input.paymentStatus} payment.`);
    }

    return;
  }

  throw new Error("Choose confirm or fail.");
}

export function reconcilePaymentManually(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    decision: ManualPaymentReconciliationDecision;
    paymentId: string;
    reason: string;
  },
): ManualPaymentReconciliationResult {
  return runInTransaction(db, () => {
    const beforePayment = getPayment(db, input.paymentId);
    const beforeOrder = getOrder(db, beforePayment.orderId);

    assertManualPaymentReconciliationAllowed({
      decision: input.decision,
      orderStatus: beforeOrder.status,
      paymentStatus: beforePayment.status,
      reason: input.reason,
    });

    const now = new Date().toISOString();
    const nextStatus: Extract<PaymentStatus, "confirmed" | "failed"> = input.decision === "confirm" ? "confirmed" : "failed";

    db.prepare("UPDATE payments SET status = $1, confirmed_at = $2, updated_at = $3 WHERE id = $4").run(
      nextStatus,
      nextStatus === "confirmed" ? now : beforePayment.confirmedAt ?? null,
      now,
      beforePayment.id,
    );

    const afterPayment = getPayment(db, beforePayment.id);
    insertAuditLog(db, {
      actor: input.actor,
      action: "payment.reconciled_by_admin",
      entityType: "payment",
      entityId: beforePayment.id,
      before: {
        payment: beforePayment,
      },
      after: {
        decision: input.decision,
        payment: afterPayment,
        reason: input.reason.trim(),
      },
    });

    let afterOrder = beforeOrder;

    if (nextStatus === "confirmed") {
      db.prepare("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3").run(afterPayment.id, now, beforeOrder.id);
      afterOrder = getOrder(db, beforeOrder.id);
      insertAuditLog(db, {
        actor: input.actor,
        action: "order.status_changed",
        entityType: "order",
        entityId: beforeOrder.id,
        before: beforeOrder,
        after: afterOrder,
      });
    }

    return {
      order: afterOrder,
      payment: afterPayment,
    };
  });
}

export function submitPaymentReceipt(
  db: AppDatabase,
  input: {
    buyerId: string;
    paymentId: string;
    receiptUrl: string;
  },
): PaymentReceiptRecord {
  return runInTransaction(db, () => {
    const payment = getPayment(db, input.paymentId);
    const order = getOrder(db, payment.orderId);

    if (order.buyerId !== input.buyerId) {
      throw new Error("Only this order's buyer can submit payment proof.");
    }

    const receiptUrl = privateUploadPath(
      requirePrivateUpload(db, input.receiptUrl, {
        label: "Receipt proof",
        orderId: order.id,
        ownerUserId: input.buyerId,
        purpose: "payment_receipt",
      }),
    );

    if (!["initiated", "pending", "failed", "expired"].includes(payment.status)) {
      throw new Error("Payment proof can only be submitted before payment is confirmed.");
    }

    const latest = latestPaymentReceiptForPayment(db, payment.id);

    if (latest?.status === "pending_review") {
      throw new Error("Payment proof is already awaiting review.");
    }

    const now = new Date().toISOString();
    const id = randomUUID();

    db.prepare(
      `INSERT INTO payment_receipts (
        id, payment_id, order_id, buyer_id, receipt_url, status, reviewed_by_user_id,
        review_note, submitted_at, reviewed_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'pending_review', NULL, NULL, $6, NULL, $7)`,
    ).run(id, payment.id, order.id, order.buyerId, receiptUrl, now, now);

    const receipt = getPaymentReceipt(db, id);
    insertAuditLog(db, {
      actor: { actorType: "user", actorId: order.buyerId },
      action: "payment_receipt.submitted",
      entityType: "payment_receipt",
      entityId: receipt.id,
      before: null,
      after: receipt,
    });
    return receipt;
  });
}

export function reviewPaymentReceipt(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    decision: "confirm" | "reject";
    reason: string;
    receiptId: string;
  },
): PaymentReceiptReviewResult {
  if (input.decision !== "confirm" && input.decision !== "reject") {
    throw new Error("Choose confirm or reject.");
  }

  const reason = required(input.reason, "Receipt review reason");

  return runInTransaction(db, () => {
    const before = getPaymentReceipt(db, input.receiptId);

    if (before.status !== "pending_review") {
      throw new Error("Payment proof has already been reviewed.");
    }

    const payment = getPayment(db, before.paymentId);
    let result: ManualPaymentReconciliationResult = {
      order: getOrder(db, payment.orderId),
      payment,
    };

    if (input.decision === "confirm" && payment.status !== "confirmed") {
      result = reconcilePaymentManually(db, {
        actor: input.actor,
        decision: "confirm",
        paymentId: payment.id,
        reason,
      });
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE payment_receipts
       SET status = $1, reviewed_by_user_id = $2, review_note = $3, reviewed_at = $4, updated_at = $5
       WHERE id = $6`,
    ).run(input.decision === "confirm" ? "confirmed" : "rejected", input.actor.actorId, reason, now, now, before.id);

    const receipt = getPaymentReceipt(db, before.id);
    insertAuditLog(db, {
      actor: input.actor,
      action: "payment_receipt.reviewed",
      entityType: "payment_receipt",
      entityId: before.id,
      before,
      after: receipt,
    });
    return {
      order: input.decision === "confirm" ? result.order : getOrder(db, payment.orderId),
      payment: input.decision === "confirm" ? result.payment : getPayment(db, payment.id),
      receipt,
    };
  });
}

export async function initiatePayment(
  db: AppDatabase,
  input: {
    orderId: string;
    method?: PaymentMethod;
    provider?: PaymentProvider;
    actor: AuditActor;
  },
): Promise<PaymentRecord> {
  const provider = input.provider ?? mockPaymentProvider;
  const method = input.method ?? "bank_transfer";
  const order = getOrder(db, input.orderId);

  assertPaymentMethod(method);
  assertPaymentProviderName(provider.name);

  if (!["awaiting_payment", "payment_pending"].includes(order.status)) {
    throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  }

  const existing = paymentForOrder(db, order.id);

  if (existing && existing.status !== "expired" && existing.status !== "failed") {
    return existing;
  }

  const providerPayment = provider.initiatePayment(await paymentProviderRequest(db, order, method));

  if (providerPayment instanceof Promise) {
    throw new Error("Use initiatePaymentAsync with async payment providers.");
  }

  return persistInitiatedPayment(db, { actor: input.actor, order, provider, providerPayment });
}

export async function initiatePaymentAsync(
  db: AppDatabase,
  input: {
    orderId: string;
    method?: PaymentMethod;
    provider: PaymentProvider;
    callbackUrl?: string;
    actor: AuditActor;
  },
): Promise<PaymentRecord> {
  const method = input.method ?? "bank_transfer";
  const order = getOrder(db, input.orderId);

  assertPaymentMethod(method);
  assertPaymentProviderName(input.provider.name);

  if (!["awaiting_payment", "payment_pending"].includes(order.status)) {
    throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  }

  const existing = paymentForOrder(db, order.id);

  if (existing && existing.status !== "expired" && existing.status !== "failed") {
    return existing;
  }

  const idempotencyKey = paymentAttemptKey(db, order);
  const providerPayment = await input.provider.initiatePayment({
    ...await paymentProviderRequest(db, order, method, input.callbackUrl),
    idempotencyKey,
    attempt: paymentAttemptNumber(db, order.id),
    traceId: `payment:${idempotencyKey}`,
  });
  return persistInitiatedPayment(db, { actor: input.actor, order, provider: input.provider, providerPayment });
}

export function queuePaymentInitialization(
  db: AppDatabase,
  input: {
    orderId: string;
    method?: PaymentMethod;
    provider: PaymentProvider;
    callbackUrl?: string;
    actor: AuditActor;
    traceId: string;
    notification?: PaymentInitializeCommandPayload["notification"];
  },
): PaymentRecord {
  const method = input.method ?? "bank_transfer";
  const order = getOrder(db, input.orderId);
  assertPaymentMethod(method);
  assertPaymentProviderName(input.provider.name);
  if (!["awaiting_payment", "payment_pending"].includes(order.status)) throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  const existing = paymentForOrder(db, order.id);
  if (existing && existing.status !== "expired" && existing.status !== "failed") return existing;

  return runInTransaction(db, () => {
    const paymentId = randomUUID();
    const idempotencyKey = `payment_initialize:${order.id}:${paymentId}`;
    const { command } = enqueueOutboxCommand<PaymentInitializeCommandPayload>(db, {
      commandType: "payment_initialize",
      aggregateType: "order",
      aggregateId: order.id,
      actionId: paymentId,
      payload: { paymentId, orderId: order.id, method, callbackUrl: input.callbackUrl, actor: input.actor, notification: input.notification },
      idempotencyKey,
      orderingSequence: 0,
      provider: input.provider.name,
      traceId: input.traceId,
    });
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO payments (
        id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference,
        virtual_account_number, bank_name, account_name, checkout_url, payer_name, webhook_payload, confirmed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $9, $10)`,
    ).run(paymentId, order.id, input.provider.name, method, order.total, order.currency, `outbox:${command.id}`, order.orderNumber, now, now);
    db.prepare("UPDATE orders SET status = 'payment_pending', payment_id = $1, updated_at = $2 WHERE id = $3")
      .run(paymentId, now, order.id);
    const payment = getPayment(db, paymentId);
    insertAuditLog(db, { actor: input.actor, action: "payment.initialization_queued", entityType: "payment", entityId: payment.id, before: null, after: { ...payment, commandId: command.id } });
    return payment;
  });
}

export async function deliverPaymentInitializationCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  provider: PaymentProvider,
): Promise<{ providerReference: string; response: PaymentProviderInitiation }> {
  if (command.provider !== provider.name) throw new Error(`Payment command provider ${command.provider} is not configured.`);
  const payment = getPayment(db, command.payload.paymentId);
  if (!payment.providerReference.startsWith("outbox:")) {
    return { providerReference: payment.providerReference, response: {
      providerReference: payment.providerReference, method: payment.method, status: payment.status,
      virtualAccountNumber: payment.virtualAccountNumber, bankName: payment.bankName, accountName: payment.accountName, checkoutUrl: payment.checkoutUrl,
    } };
  }
  const order = getOrder(db, command.payload.orderId);
  const request = {
    ...await paymentProviderRequest(db, order, command.payload.method, command.payload.callbackUrl),
    commandId: command.id,
    idempotencyKey: command.idempotencyKey,
    attempt: command.attempts,
    timeoutMs: 10_000,
    traceId: command.traceId,
  };
  const providerPayment = await provider.initiatePayment(request);
  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);
  try {
    persistQueuedPaymentInitialization(db, command, providerPayment);
  } catch (error) {
    throw new AmbiguousProviderError(error instanceof Error ? error.message : "Provider succeeded but payment persistence failed.", providerPayment.providerReference, providerPayment);
  }
  return { providerReference: providerPayment.providerReference, response: providerPayment };
}

export function recoverPaymentInitializationCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  providerPayment: PaymentProviderInitiation,
): PaymentRecord {
  return persistQueuedPaymentInitialization(db, command, providerPayment);
}

function persistQueuedPaymentInitialization(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  providerPayment: PaymentProviderInitiation,
): PaymentRecord {
  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);
  const order = getOrder(db, command.payload.orderId);
  return runInTransaction(db, () => {
    const before = getPayment(db, command.payload.paymentId);
    if (before.providerReference !== `outbox:${command.id}` && before.providerReference !== providerPayment.providerReference) {
      throw new Error("Queued payment was changed before provider result persistence.");
    }
    db.prepare(
      `UPDATE payments SET provider_reference = $1, method = $2, status = $3, virtual_account_number = $4, bank_name = $5,
       account_name = $6, checkout_url = $7, updated_at = $8 WHERE id = $9 AND provider_reference IN ($10, $11)`,
    ).run(providerPayment.providerReference, providerPayment.method, providerPayment.status, providerPayment.virtualAccountNumber ?? null,
      providerPayment.bankName ?? null, providerPayment.accountName ?? null, providerPayment.checkoutUrl ?? null,
      new Date().toISOString(), before.id, `outbox:${command.id}`, providerPayment.providerReference);
    const after = getPayment(db, before.id);
    if (after.providerReference !== providerPayment.providerReference) throw new Error("Queued payment result was not persisted.");
    if (before.providerReference !== after.providerReference) {
      insertAuditLog(db, { actor: command.payload.actor, action: "payment.initiated", entityType: "payment", entityId: before.id, before, after });
    }
    if (command.payload.notification) {
      const paymentBody = providerPayment.checkoutUrl
        ? `Your hosted payment link for ${order.orderNumber} is ready: ${providerPayment.checkoutUrl}`
        : `Payment instructions for ${order.orderNumber} are ready. Open Neo order tracking for the verified provider details.`;
      enqueueOutboxCommand(db, {
        commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: command.payload.notification.chatSessionId,
        payload: { chatSessionId: command.payload.notification.chatSessionId,
          message: { toPhoneNumber: command.payload.notification.phoneNumber, messageType: "text", body: paymentBody } },
        idempotencyKey: `${command.id}:payment_ready:0`, orderingSequence: 0,
        provider: command.payload.notification.provider, traceId: command.traceId,
      });
    }
    return after;
  });
}

function persistInitiatedPayment(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    order: OrderRecord;
    provider: PaymentProvider;
    providerPayment: PaymentProviderInitiation;
  },
): PaymentRecord {
  const { order, provider, providerPayment } = input;
  const now = new Date().toISOString();
  const paymentId = randomUUID();

  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);

  return runInTransaction(db, () => {
    db.prepare(
      `INSERT INTO payments (
        id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference,
        virtual_account_number, bank_name, account_name, checkout_url, payer_name, webhook_payload, confirmed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, NULL, NULL, $14, $15)`,
    ).run(
      paymentId,
      order.id,
      provider.name,
      providerPayment.method,
      providerPayment.status,
      order.total,
      order.currency,
      providerPayment.providerReference,
      order.orderNumber,
      providerPayment.virtualAccountNumber ?? null,
      providerPayment.bankName ?? null,
      providerPayment.accountName ?? null,
      providerPayment.checkoutUrl ?? null,
      now,
      now,
    );

    const payment = getPayment(db, paymentId);
    db.prepare("UPDATE orders SET status = 'payment_pending', payment_id = $1, updated_at = $2 WHERE id = $3").run(payment.id, now, order.id);
    const updatedOrder = getOrder(db, order.id);

    insertAuditLog(db, {
      actor: input.actor,
      action: "payment.initiated",
      entityType: "payment",
      entityId: payment.id,
      before: null,
      after: payment,
    });
    insertAuditLog(db, {
      actor: input.actor,
      action: "order.status_changed",
      entityType: "order",
      entityId: order.id,
      before: order,
      after: updatedOrder,
    });
    return payment;
  });
}

function paymentAttemptNumber(db: AppDatabase, orderId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM payments WHERE order_id = $1").get(orderId) as { count: number };
  return row.count + 1;
}

function paymentAttemptKey(db: AppDatabase, order: OrderRecord): string {
  return `${order.orderNumber}-P${paymentAttemptNumber(db, order.id)}`;
}

export function processPaymentWebhook(
  db: AppDatabase,
  input: {
    provider?: PaymentProvider;
    payload: unknown;
    actor?: AuditActor;
  },
): { payment: PaymentRecord; order: OrderRecord; duplicate: boolean } {
  const provider = input.provider ?? mockPaymentProvider;
  const event = provider.parseWebhook(input.payload);
  return processPaymentWebhookEvent(db, { provider: provider.name, event, actor: input.actor });
}

export function processPaymentWebhookEvent(
  db: AppDatabase,
  input: { provider: PaymentProviderName; event: PaymentWebhookEvent; actor?: AuditActor },
): { payment: PaymentRecord; order: OrderRecord; duplicate: boolean } {
  const providerName = input.provider;
  const event = input.event;
  const actor = input.actor ?? { actorType: "provider", actorId: providerName };

  return runInTransaction(db, () => {
    const duplicate = db
      .prepare("SELECT payment_id FROM payment_webhook_events WHERE provider = $1 AND provider_event_id = $2")
      .get(providerName, event.eventId) as WebhookEventRow | undefined;

    if (duplicate) {
      const payment = getPayment(db, duplicate.payment_id);
      const order = getOrder(db, payment.orderId);
      return { payment, order, duplicate: true };
    }

    const beforePayment = paymentByProviderReference(db, providerName, event.providerReference);
    const beforeOrder = getOrder(db, beforePayment.orderId);

    if (providerName === "paystack" && (event.amount === undefined || event.currency === undefined || !event.orderId || !event.orderNumber)) {
      throw new Error("Paystack webhook is missing required amount, currency, or order metadata.");
    }
    if (event.orderId !== undefined && event.orderId !== beforeOrder.id) {
      throw new Error(`Payment order id mismatch for ${event.providerReference}.`);
    }
    if (event.orderNumber !== undefined && event.orderNumber !== beforeOrder.orderNumber) {
      throw new Error(`Payment order number mismatch for ${event.providerReference}.`);
    }
    if (event.amount !== undefined && event.amount !== beforePayment.amount) {
      throw new Error(`Payment amount mismatch for ${event.providerReference}.`);
    }
    if (event.currency !== undefined && event.currency !== beforePayment.currency) {
      throw new Error(`Payment currency mismatch for ${event.providerReference}.`);
    }

    db.prepare(
      `INSERT INTO payment_webhook_events (id, payment_id, provider, provider_event_id, payload_json, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
    ).run(randomUUID(), beforePayment.id, providerName, event.eventId, JSON.stringify(event.rawPayload), new Date().toISOString());

    let afterPayment = beforePayment;
    let afterOrder = beforeOrder;

    if (beforePayment.status !== event.status) {
      if (!canTransitionPaymentStatus(beforePayment.status, event.status)) {
        throw new Error(`Cannot move payment from ${beforePayment.status} to ${event.status}.`);
      }

      db.prepare(
        `UPDATE payments
         SET status = $1, payer_name = $2, webhook_payload = $3, confirmed_at = $4, updated_at = $5
         WHERE id = $6`,
      ).run(
        event.status,
        event.payerName ?? beforePayment.payerName ?? null,
        JSON.stringify(event.rawPayload),
        event.status === "confirmed" ? event.confirmedAt ?? new Date().toISOString() : beforePayment.confirmedAt ?? null,
        new Date().toISOString(),
        beforePayment.id,
      );
      afterPayment = getPayment(db, beforePayment.id);
      insertAuditLog(db, {
        actor,
        action: "payment.status_changed",
        entityType: "payment",
        entityId: beforePayment.id,
        before: beforePayment,
        after: afterPayment,
      });
    }

    if (event.status === "confirmed" && beforeOrder.status !== "paid") {
      if (!["awaiting_payment", "payment_pending"].includes(beforeOrder.status)) {
        throw new Error(`Cannot confirm payment for order in ${beforeOrder.status} status.`);
      }

      db.prepare("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3").run(afterPayment.id, new Date().toISOString(), beforeOrder.id);
      afterOrder = getOrder(db, beforeOrder.id);
      insertAuditLog(db, {
        actor,
        action: "order.status_changed",
        entityType: "order",
        entityId: beforeOrder.id,
        before: beforeOrder,
        after: afterOrder,
      });
    }

    return { payment: afterPayment, order: afterOrder, duplicate: false };
  });
}

export function getPayment(db: AppDatabase, id: string): PaymentRecord {
  const row = db.prepare("SELECT * FROM payments WHERE id = $1").get(id) as PaymentRow | undefined;

  if (!row) {
    throw new Error(`Payment not found: ${id}`);
  }

  return mapPayment(row);
}

export function getPaymentReceipt(db: AppDatabase, id: string): PaymentReceiptRecord {
  const row = db.prepare("SELECT * FROM payment_receipts WHERE id = $1").get(id) as PaymentReceiptRow | undefined;

  if (!row) {
    throw new Error(`Payment receipt not found: ${id}`);
  }

  return mapPaymentReceipt(row);
}

export function latestPaymentReceiptForPayment(db: AppDatabase, paymentId: string): PaymentReceiptRecord | undefined {
  const row = db.prepare("SELECT * FROM payment_receipts WHERE payment_id = $1 ORDER BY submitted_at DESC, rowid DESC LIMIT 1").get(paymentId) as
    | PaymentReceiptRow
    | undefined;
  return row ? mapPaymentReceipt(row) : undefined;
}

export function paymentReceiptsForPayment(db: AppDatabase, paymentId: string): PaymentReceiptRecord[] {
  return db
    .prepare("SELECT * FROM payment_receipts WHERE payment_id = $1 ORDER BY submitted_at DESC, rowid DESC")
    .all(paymentId)
    .map((row) => mapPaymentReceipt(row as PaymentReceiptRow));
}

export function paymentForOrder(db: AppDatabase, orderId: string): PaymentRecord | undefined {
  const row = db.prepare("SELECT * FROM payments WHERE order_id = $1 ORDER BY rowid DESC LIMIT 1").get(orderId) as PaymentRow | undefined;
  return row ? mapPayment(row) : undefined;
}

const PAYMENT_STATUS_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  initiated: ["pending", "failed", "expired"],
  pending: ["confirmed", "failed", "expired"],
  confirmed: ["partially_refunded", "refunded"],
  failed: [],
  expired: [],
  partially_refunded: ["refunded"],
  refunded: [],
};

function paymentByProviderReference(db: AppDatabase, provider: PaymentProviderName, providerReference: string): PaymentRecord {
  const row = db.prepare("SELECT * FROM payments WHERE provider = $1 AND provider_reference = $2").get(provider, providerReference) as PaymentRow | undefined;

  if (!row) {
    throw new Error(`Payment not found for provider reference: ${providerReference}`);
  }

  return mapPayment(row);
}

function mapPayment(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    provider: row.provider,
    method: row.method,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    providerReference: row.provider_reference,
    neoReference: row.neo_reference,
    virtualAccountNumber: row.virtual_account_number ?? undefined,
    bankName: row.bank_name ?? undefined,
    accountName: row.account_name ?? undefined,
    checkoutUrl: row.checkout_url ?? undefined,
    payerName: row.payer_name ?? undefined,
    webhookPayload: row.webhook_payload ? (JSON.parse(row.webhook_payload) as unknown) : undefined,
    confirmedAt: row.confirmed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPaymentReceipt(row: PaymentReceiptRow): PaymentReceiptRecord {
  assertPaymentReceiptStatus(row.status);

  return {
    id: row.id,
    paymentId: row.payment_id,
    orderId: row.order_id,
    buyerId: row.buyer_id,
    receiptUrl: row.receipt_url,
    status: row.status,
    reviewedByUserId: row.reviewed_by_user_id ?? undefined,
    reviewNote: row.review_note ?? undefined,
    submittedAt: row.submitted_at,
    reviewedAt: row.reviewed_at ?? undefined,
    updatedAt: row.updated_at,
  };
}

async function paymentProviderRequest(db: AppDatabase, order: OrderRecord, method: PaymentMethod, callbackUrl?: string) {
  const buyer = await getUser(db, order.buyerId);

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    amount: order.total,
    currency: order.currency,
    method,
    callbackUrl,
    customerEmail: buyer.email ?? fallbackPaymentEmail({ orderNumber: order.orderNumber }),
    customerPhone: buyer.phoneNumber,
  };
}

function paystackWebhookPayload(payload: unknown): { rawBody: string; signature: string | undefined } {
  if (payload && typeof payload === "object" && "rawBody" in payload) {
    const value = payload as { rawBody?: unknown; signature?: unknown };

    if (typeof value.rawBody === "string") {
      return {
        rawBody: value.rawBody,
        signature: typeof value.signature === "string" ? value.signature : undefined,
      };
    }
  }

  throw new Error("Paystack webhook requires a raw body and signature.");
}

function verifyPaystackSignature(rawBody: string, signature: string | undefined, secretKey: string): boolean {
  if (!signature) {
    return false;
  }

  const expected = createHmac("sha512", required(secretKey, "Paystack secret key")).update(rawBody).digest("hex");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function flutterwaveWebhookPayload(payload: unknown): { rawBody: string; signature?: string; legacySignature?: string } {
  if (payload && typeof payload === "object" && "rawBody" in payload) {
    const value = payload as { rawBody?: unknown; signature?: unknown; legacySignature?: unknown };
    if (typeof value.rawBody === "string") {
      return {
        rawBody: value.rawBody,
        signature: typeof value.signature === "string" ? value.signature : undefined,
        legacySignature: typeof value.legacySignature === "string" ? value.legacySignature : undefined,
      };
    }
  }
  throw new Error("Flutterwave webhook requires a raw body and signature.");
}

function verifyFlutterwaveSignature(rawBody: string, signature: string | undefined, legacySignature: string | undefined, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(rawBody).digest("base64");
  return safeEqual(signature, expected) || safeEqual(legacySignature, secret);
}

function flutterwavePayloadHash(input: { amount: number; currency: Currency; email: string; secretKey: string; txRef: string }): string {
  const hashedSecret = createHash("sha256").update(input.secretKey, "utf8").digest("hex");
  return createHash("sha256").update(`${input.amount}${input.currency}${input.email}${input.txRef}${hashedSecret}`, "utf8").digest("hex");
}

function flutterwavePaymentStatus(status: string | undefined): Extract<PaymentStatus, "confirmed" | "failed" | "expired"> {
  if (status === "successful" || status === "succeeded") return "confirmed";
  if (status === "failed") return "failed";
  if (status === "cancelled" || status === "canceled") return "expired";
  throw new Error(`Unsupported Flutterwave payment status: ${status ?? "unknown"}.`);
}

function safeEqual(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function fallbackPaymentEmail(request: { orderNumber: string }): string {
  return `payments+${request.orderNumber.toLowerCase()}@neo.africa`;
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function assertPaymentStatus(status: string): asserts status is PaymentStatus {
  if (!isPaymentStatus(status)) {
    throw new Error(`Invalid payment status: ${status}`);
  }
}

function assertPaymentReceiptStatus(status: string): asserts status is PaymentReceiptStatus {
  if (!["pending_review", "confirmed", "rejected"].includes(status)) {
    throw new Error(`Invalid payment receipt status: ${status}`);
  }
}

function assertPaymentMethod(method: string): asserts method is PaymentMethod {
  if (!isPaymentMethod(method)) {
    throw new Error(`Invalid payment method: ${method}`);
  }
}

function assertPaymentProviderName(provider: string): asserts provider is PaymentProviderName {
  if (!isPaymentProviderName(provider)) {
    throw new Error(`Invalid payment provider: ${provider}`);
  }
}
