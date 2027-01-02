import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { getUser } from "../commerce/commerce";
import type { AppDatabase } from "./db";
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
import { announceExtraPayment, closeHandConfirmedChecks, confirmedOnlyByHand, holdExtraPayment, newestPaymentTime, otherPaymentOfPaidOrder, reportSecondCharge, returnedAmount } from "./finance/extra-payments";
import { postPaymentCaptureAllocation } from "./finance/ledger";
import {
  assertOperationalEffectClear,
  executeOperationalEffect,
} from "./operations/convergence-scanner";
import { type OrderRecord, getOrder, lockOrder, orderDisplayName } from "../commerce/orders";
import { adjustmentsBeforePayment, applyAdjustmentsBeforePayment, askAboutOpenChargebacks, reportPaymentAfterRefund } from "../commerce/payment-adjustments";
import { privateUploadPath, requirePrivateUpload } from "./uploads";
import { sendOnce } from "./send-once";

type PaymentRow = {
  id: string;
  order_id: string;
  provider: PaymentProviderName;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  provider_fee: number | null;
  currency: Currency;
  provider_reference: string;
  provider_transaction_id: string | null;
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
  providerFee?: number;
  currency: Currency;
  providerReference: string;
  providerTransactionId?: string;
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
  kind?: "payment";
  eventId: string;
  providerReference: string;
  providerTransactionId?: string;
  orderId?: string;
  orderNumber?: string;
  status: Extract<PaymentStatus, "confirmed" | "failed" | "expired">;
  payerName?: string;
  confirmedAt?: string;
  amount?: number;
  /** Flutterwave successes only: the amount in kobo when it was sent as a plain, exact decimal. `amount` is converted and rounded. */
  exactAmount?: number;
  providerFee?: number;
  currency?: Currency;
  rawPayload: unknown;
};

export type PaymentAdjustmentWebhookEvent = {
  kind: "adjustment";
  eventId: string;
  providerReference: string;
  providerCaseReference: string;
  adjustmentType: "refund" | "reversal" | "chargeback";
  status: "pending" | "succeeded" | "failed" | "not_found" | "opened" | "won" | "lost";
  amount: number;
  currency: Currency;
  occurredAt: string;
  /** The charge that this is about, when the provider names it. One link can have two. */
  providerTransactionId?: string;
  /** The provider's own id for the refund, when the event has it beside another reference. */
  providerRefundId?: string;
  rawPayload: unknown;
};

/** Stands in for the reference of a refund when the provider sent none. Paystack does this until a refund is processed. */
export const NO_REFUND_REFERENCE = "no-reference:";

export type PaymentProviderEvent = PaymentWebhookEvent | PaymentAdjustmentWebhookEvent;

export type PaymentRefundResult = {
  providerReference: string;
  /** The provider's own id of the refund, only when its answer has one. `providerReference` can be another reference. */
  refundId?: string;
  status: "pending" | "succeeded";
  rawPayload: unknown;
};

export type PaymentProviderBalance = {
  currency: Currency;
  available: number;
  observedAt: string;
  providerReference?: string;
};

export type PaymentRefundStatusResult = {
  providerReference: string;
  status: "pending" | "succeeded" | "failed" | "not_found";
  amount?: number;
  currency?: Currency;
  observedAt: string;
  rawPayload: unknown;
};

export type PaymentProvider = {
  name: PaymentProviderName;
  /** Whether a payment by this person would be let through now. It grants nothing: the same check runs again when they pay. */
  acceptsPayment?(customerPhone: string): Promise<boolean>;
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
  createRefund?(request: {
    providerTransactionId: string;
    providerReference: string;
    amount: number;
    currency: Currency;
    reason: string;
    idempotencyKey: string;
    callbackUrl?: string;
    timeoutMs?: number;
    traceId?: string;
  }): PaymentRefundResult | Promise<PaymentRefundResult>;
  getRefundBalance?(currency: Currency): PaymentProviderBalance | Promise<PaymentProviderBalance>;
  getRefundStatus?(request: { providerReference: string; idempotencyKey: string; timeoutMs?: number }): PaymentRefundStatusResult | Promise<PaymentRefundStatusResult>;
  /** Looks for a refund whose answer never arrived. Only for a provider that documents how. Finding nothing does not prove that there is none. */
  findRefund?(request: { idempotencyKey: string; amount: number; currency: Currency; startedAt: string }): Promise<PaymentRefundStatusResult | undefined>;
  parseWebhook(payload: unknown): PaymentProviderEvent;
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
  createRefund(request) {
    return { providerReference: `mock_refund_${request.idempotencyKey}`, status: "pending", rawPayload: { accepted: true } };
  },
  getRefundBalance(currency) {
    return { currency, available: Number.MAX_SAFE_INTEGER, observedAt: new Date().toISOString(), providerReference: "mock-balance" };
  },
  getRefundStatus(request) {
    return { providerReference: request.providerReference, status: "pending", observedAt: new Date().toISOString(), rawPayload: { mock: true } };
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
      providerFee: event.providerFee ?? (event.status === "confirmed" ? 0 : undefined),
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
      const payWithTransfer = request.method === "bank_transfer" || request.method === "virtual_account";
      const response = await sendOnce(`${baseUrl}${payWithTransfer ? "/charge" : "/transaction/initialize"}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payWithTransfer
          ? {
              amount: request.amount,
              currency: request.currency,
              email: request.customerEmail ?? fallbackPaymentEmail(request),
              metadata: {
                orderId: request.orderId,
                orderNumber: request.orderNumber,
                phoneNumber: request.customerPhone,
              },
              reference: request.idempotencyKey ?? request.orderNumber,
              bank_transfer: { account_expires_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString() },
            }
          : {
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
        | {
            status?: boolean;
            message?: string;
            data?: {
              authorization_url?: string;
              reference?: string;
              status?: string;
              account_name?: string;
              account_number?: string;
              bank?: { name?: string };
            };
          }
        | undefined;

      if (!response.ok || !body?.status || !body.data?.reference) {
        throw Object.assign(new Error(`Paystack payment initialization failed: ${body?.message ?? response.statusText}`), { status: response.status });
      }

      if (payWithTransfer) {
        if (body.data.status !== "pending_bank_transfer"
          || !body.data.account_number
          || !body.data.account_name
          || !body.data.bank?.name) {
          throw new Error("Paystack payment initialization failed: a temporary transfer account was not returned.");
        }
        return {
          providerReference: body.data.reference,
          method: "bank_transfer",
          status: "pending",
          virtualAccountNumber: body.data.account_number,
          bankName: body.data.bank.name,
          accountName: body.data.account_name,
        };
      }

      if (!body.data.authorization_url) {
        throw new Error("Paystack payment initialization failed: a hosted checkout URL was not returned.");
      }

      return {
        providerReference: body.data.reference,
        method: "payment_link",
        status: "pending",
        checkoutUrl: body.data.authorization_url,
      };
    },
    async createRefund(request) {
      const response = await sendOnce(`${baseUrl}/refund`, {
        method: "POST",
        headers: { authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}`, "content-type": "application/json" },
        body: JSON.stringify({ transaction: request.providerReference, amount: request.amount, currency: request.currency, customer_note: request.reason, merchant_note: request.idempotencyKey }),
        signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
      });
      const body = await response.json().catch(() => undefined) as { status?: boolean; message?: string; data?: { id?: number | string; refund_reference?: string; status?: string } } | undefined;
      if (!response.ok || !body?.status || !body.data) {
        throw Object.assign(new Error(`Paystack refund failed: ${body?.message ?? response.statusText}`), { status: response.status });
      }
      const status = body.data.status === "processed" ? "succeeded" : "pending";
      return { providerReference: String(body.data.refund_reference ?? body.data.id ?? request.idempotencyKey), refundId: body.data.id == null ? undefined : String(body.data.id), status, rawPayload: body };
    },
    async getRefundBalance(currency) {
      const response = await fetch(`${baseUrl}/balance`, { headers: { authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}` }, signal: AbortSignal.timeout(10_000) });
      const body = await response.json().catch(() => undefined) as { status?: boolean; message?: string; data?: Array<{ currency?: string; balance?: number }> } | undefined;
      const item = body?.data?.find((candidate) => candidate.currency?.toUpperCase() === currency);
      if (!response.ok || !body?.status || !item || !Number.isSafeInteger(item.balance) || item.balance! < 0) throw new Error(`Paystack balance lookup failed: ${body?.message ?? response.statusText}`);
      return { currency, available: item.balance!, observedAt: new Date().toISOString() };
    },
    async getRefundStatus(request) {
      const response = await fetch(`${baseUrl}/refund/${encodeURIComponent(request.providerReference)}`, { headers: { authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}` }, signal: AbortSignal.timeout(request.timeoutMs ?? 10_000) });
      if (response.status === 404) return { providerReference: request.providerReference, status: "not_found", observedAt: new Date().toISOString(), rawPayload: { status: 404 } };
      const body = await response.json().catch(() => undefined) as { status?: boolean; message?: string; data?: { id?: number | string; refund_reference?: string; status?: string; amount?: number; currency?: string } } | undefined;
      if (!response.ok || !body?.status || !body.data) throw new Error(`Paystack refund status failed: ${body?.message ?? response.statusText}`);
      const status = paystackRefundStatus(body.data.status);
      const currency = body.data.currency?.toUpperCase();
      // Neo may have asked by the refund's id. The answer can carry another reference as well.
      const reference = String(body.data.id) === request.providerReference ? request.providerReference : String(body.data.refund_reference ?? request.providerReference);
      return { providerReference: reference, status, amount: body.data.amount,
        currency: currency && isCurrency(currency) ? currency : undefined, observedAt: new Date().toISOString(), rawPayload: body };
    },
    async findRefund(request) {
      // Paystack documents no filter by transaction. It does return our merchant note, which is different for every refund by Neo.
      // One day on each side is enough for other clocks and time zones, and keeps the list short. The whole search takes at most ten seconds.
      const [from, to] = [-1, 1].map((days) => new Date(Date.parse(request.startedAt) + days * 24 * 60 * 60_000).toISOString()) as [string, string];
      const signal = AbortSignal.timeout(10_000);
      const found: PaymentRefundStatusResult[] = [];
      for (let page = 1; page <= 20; page++) {
        const response = await fetch(`${baseUrl}/refund?${new URLSearchParams({ from, to, perPage: "100", page: String(page) })}`, { headers: { authorization: `Bearer ${required(input.secretKey, "Paystack secret key")}` }, signal });
        const body = await response.json().catch(() => undefined) as { status?: boolean; message?: string; data?: Array<{ id?: number | string; status?: string; amount?: number | string; currency?: string; merchant_note?: string }> } | undefined;
        if (!response.ok || !body?.status || !Array.isArray(body.data)) throw new Error(`Paystack refund list failed: ${body?.message ?? response.statusText}`);
        for (const item of body.data) {
          if (item.id === undefined || item.merchant_note !== request.idempotencyKey || Number(item.amount) !== request.amount || item.currency?.toUpperCase() !== request.currency) continue;
          found.push({ providerReference: String(item.id), status: paystackRefundStatus(item.status), amount: request.amount, currency: request.currency, observedAt: new Date().toISOString(), rawPayload: item });
        }
        if (body.data.length < 100) break;
      }
      // An earlier version of Neo could send one refund twice. Then a person must look.
      return new Set(found.map((refund) => refund.providerReference)).size === 1 ? found[0] : undefined;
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
          fees?: number;
          currency?: string;
          metadata?: { orderId?: string; orderNumber?: string };
          paid_at?: string;
          customer?: { first_name?: string; last_name?: string; email?: string };
          transaction_reference?: string;
          refund_reference?: string;
          refund_amount?: number;
          resolution?: string;
          transaction?: { id?: number | string; reference?: string; currency?: string; amount?: number };
        };
      };
      const eventType = required(event.event, "Paystack event type");
      if (["refund.pending", "refund.processing", "refund.needs-attention", "refund.failed", "refund.processed"].includes(eventType)) {
        const providerReference = required(event.data?.transaction_reference ?? event.data?.transaction?.reference, "Paystack refunded transaction reference");
        const providerCaseReference = String(event.data?.refund_reference ?? event.data?.id ?? `${NO_REFUND_REFERENCE}${providerReference}`);
        const amount = Number(event.data?.amount ?? event.data?.refund_amount);
        const currencyValue = required(event.data?.currency ?? event.data?.transaction?.currency, "Paystack refund currency").toUpperCase();
        if (!Number.isSafeInteger(amount) || amount <= 0 || !isCurrency(currencyValue)) throw new Error("Paystack refund amount or currency is invalid.");
        return { kind: "adjustment", eventId: `${eventType}:${providerCaseReference}`, providerReference, providerCaseReference,
          adjustmentType: "refund", status: eventType === "refund.processed" ? "succeeded" : eventType === "refund.failed" || eventType === "refund.needs-attention" ? "failed" : "pending",
          providerRefundId: event.data?.id === undefined ? undefined : String(event.data.id), amount, currency: currencyValue, occurredAt: new Date().toISOString(), rawPayload: event };
      }
      if (["charge.dispute.create", "charge.dispute.resolve"].includes(eventType)) {
        const providerReference = required(event.data?.transaction?.reference ?? event.data?.reference, "Paystack disputed transaction reference");
        const providerCaseReference = String(event.data?.id ?? `${eventType}:${providerReference}`);
        const amount = Number(event.data?.refund_amount ?? event.data?.amount ?? event.data?.transaction?.amount);
        const currencyValue = required(event.data?.currency ?? event.data?.transaction?.currency, "Paystack dispute currency").toUpperCase();
        if (!Number.isSafeInteger(amount) || amount <= 0 || !isCurrency(currencyValue)) throw new Error("Paystack dispute amount or currency is invalid.");
        const resolution = event.data?.resolution?.toLowerCase();
        const status = eventType === "charge.dispute.create" ? "opened" : resolution === "merchant-accepted" || resolution === "lost" ? "lost" : resolution === "won" || resolution === "declined" ? "won" : undefined;
        if (!status) throw new Error("Unsupported Paystack dispute resolution.");
        return { kind: "adjustment", eventId: `${eventType}:${providerCaseReference}`, providerReference, providerCaseReference,
          providerTransactionId: event.data?.transaction?.id === undefined ? undefined : String(event.data.transaction.id),
          adjustmentType: "chargeback", status, amount, currency: currencyValue, occurredAt: new Date().toISOString(), rawPayload: event };
      }
      if (!["charge.success", "charge.failed", "bank.transfer.rejected"].includes(eventType)) throw new Error(`Unsupported Paystack webhook event: ${eventType}.`);
      const reference = required(event.data?.reference, "Paystack reference");
      const paystackStatus = eventType === "bank.transfer.rejected" ? "failed" : required(event.data?.status, "Paystack transaction status");
      if (!["success", "failed", "abandoned"].includes(paystackStatus)) throw new Error(`Unsupported Paystack transaction status: ${paystackStatus}.`);
      if (eventType === "charge.success" && paystackStatus !== "success") throw new Error("Paystack success event has a non-success transaction status.");
      if ((eventType === "charge.failed" || eventType === "bank.transfer.rejected") && paystackStatus === "success") throw new Error("Paystack failed event has a success transaction status.");
      const amount = event.data?.amount;
      if (!Number.isSafeInteger(amount) || amount! < 0) throw new Error("Paystack webhook amount must be a non-negative integer in minor units.");
      const currencyValue = required(event.data?.currency, "Paystack currency").toUpperCase();
      if (!isCurrency(currencyValue)) throw new Error(`Unsupported Paystack currency: ${currencyValue}.`);
      const orderId = eventType === "charge.success" ? required(event.data?.metadata?.orderId, "Paystack order metadata id") : event.data?.metadata?.orderId;
      const orderNumber = eventType === "charge.success" ? required(event.data?.metadata?.orderNumber, "Paystack order metadata number") : event.data?.metadata?.orderNumber;
      const status: Extract<PaymentStatus, "confirmed" | "failed" | "expired"> =
        eventType === "charge.success" ? "confirmed" : paystackStatus === "abandoned" ? "expired" : "failed";
      const customerName = [event.data?.customer?.first_name, event.data?.customer?.last_name].filter(Boolean).join(" ").trim();

      return {
        eventId: `${eventType}:${event.data?.id ?? reference}`,
        providerReference: reference,
        providerTransactionId: String(event.data?.id ?? reference),
        orderId,
        orderNumber,
        status,
        payerName: customerName || event.data?.customer?.email,
        confirmedAt: status === "confirmed" ? event.data?.paid_at : undefined,
        amount,
        providerFee: event.data?.fees,
        currency: currencyValue,
        rawPayload: event,
      };
    },
  };
}

/** The only form in which Flutterwave gets one of our keys. */
function flutterwaveReference(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
}

const QUEUED_FLUTTERWAVE_REFERENCE = /^payment_initialize-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** The key of the one queued payment that a provider can know by this reference. Flutterwave got its two ids between dashes, so nothing else fits. */
function queuedPaymentKey(provider: PaymentProviderName, reference: string): string | null {
  if (provider !== "flutterwave") return reference;
  const ids = QUEUED_FLUTTERWAVE_REFERENCE.exec(reference);
  return ids && `payment_initialize:${ids[1]}:${ids[2]}`;
}

/** The amount of a Flutterwave event in kobo, or undefined unless it is a plain decimal without parts of a kobo. It is read from the text: as a number, 9999.99999999999999999 is already 10000. */
function exactFlutterwaveAmount(rawBody: string): number | undefined {
  const event = JSON.parse(rawBody, (_key, value: unknown, context?: { source?: string }) => typeof value === "number" ? context?.source : value) as { data?: { amount?: unknown } };
  const amount = event.data?.amount;
  const digits = typeof amount === "string" ? /^(0|[1-9]\d*)(?:\.(\d{1,2})0*)?$/.exec(amount) : null;
  const kobo = digits ? Number(digits[1] + (digits[2] ?? "").padEnd(2, "0")) : undefined;
  return Number.isSafeInteger(kobo) ? kobo : undefined;
}

export function createFlutterwavePaymentProvider(input: { secretKey: string; webhookSecret: string; baseUrl?: string }): PaymentProvider {
  const secretKey = required(input.secretKey, "Flutterwave secret key");
  const webhookSecret = required(input.webhookSecret, "Flutterwave webhook secret");
  const baseUrl = (input.baseUrl ?? "https://api.flutterwave.com/v3").replace(/\/$/, "");

  return {
    name: "flutterwave",
    async initiatePayment(request) {
      const email = request.customerEmail ?? fallbackPaymentEmail(request);
      const txRef = flutterwaveReference(request.idempotencyKey ?? request.commandId ?? request.orderNumber);
      const amount = request.amount / 100;
      const response = await sendOnce(`${baseUrl}/payments`, {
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
        throw Object.assign(new Error(`Flutterwave payment initialization failed: ${body?.message ?? response.statusText}`), { status: response.status });
      }

      return { providerReference: txRef, method: "payment_link", status: "pending", checkoutUrl: body.data.link };
    },
    async createRefund(request) {
      if (!request.providerTransactionId) throw new Error("Flutterwave refund requires the provider transaction id captured from the signed payment event.");
      const response = await sendOnce(`${baseUrl}/transactions/${encodeURIComponent(request.providerTransactionId)}/refund`, {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json", "x-idempotency-key": request.idempotencyKey, "x-trace-id": request.traceId ?? request.idempotencyKey },
        body: JSON.stringify({ amount: request.amount / 100, comments: request.reason, callbackurl: request.callbackUrl }),
        signal: AbortSignal.timeout(request.timeoutMs ?? 10_000),
      });
      const body = await response.json().catch(() => undefined) as { status?: string; message?: string; data?: { id?: number | string; refund_id?: number | string; status?: string } } | undefined;
      if (!response.ok || body?.status !== "success" || !body.data) {
        throw Object.assign(new Error(`Flutterwave refund failed: ${body?.message ?? response.statusText}`), { status: response.status });
      }
      return { providerReference: String(body.data.refund_id ?? body.data.id ?? request.idempotencyKey), status: body.data.status === "succeeded" ? "succeeded" : "pending", rawPayload: body };
    },
    async getRefundBalance(currency) {
      const response = await fetch(`${baseUrl}/balances/${currency}`, { headers: { authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(10_000) });
      const body = await response.json().catch(() => undefined) as { status?: string; message?: string; data?: { available_balance?: number; currency?: string } } | undefined;
      const amount = Number(body?.data?.available_balance);
      if (!response.ok || body?.status !== "success" || !Number.isFinite(amount) || amount < 0) throw new Error(`Flutterwave balance lookup failed: ${body?.message ?? response.statusText}`);
      return { currency, available: Math.round(amount * 100), observedAt: new Date().toISOString() };
    },
    async getRefundStatus(request) {
      const response = await fetch(`${baseUrl}/refunds/${encodeURIComponent(request.providerReference)}`, { headers: { authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(request.timeoutMs ?? 10_000) });
      if (response.status === 404) return { providerReference: request.providerReference, status: "not_found", observedAt: new Date().toISOString(), rawPayload: { status: 404 } };
      const body = await response.json().catch(() => undefined) as { status?: string; message?: string; data?: { id?: string | number; status?: string; amount?: number; currency?: string } } | undefined;
      if (!response.ok || body?.status !== "success" || !body.data) throw new Error(`Flutterwave refund status failed: ${body?.message ?? response.statusText}`);
      const status = body.data.status === "succeeded" ? "succeeded" : body.data.status === "failed" ? "failed" : "pending";
      const currency = body.data.currency?.toUpperCase();
      return { providerReference: String(body.data.id ?? request.providerReference), status,
        amount: Number.isFinite(body.data.amount) ? Math.round(body.data.amount! * 100) : undefined,
        currency: currency && isCurrency(currency) ? currency : undefined, observedAt: new Date().toISOString(), rawPayload: body };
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
          app_fee?: number | string;
          merchant_fee?: number | string;
          currency?: string;
          created_at?: string;
          customer?: { name?: string; email?: string };
          flw_ref?: string;
          refund_id?: string | number;
          transaction_id?: string | number;
          reason?: string;
        };
      };
      const eventType = event.type ?? event.event;
      if (eventType === "refund.completed") {
        const providerReference = required(event.data?.tx_ref ?? event.data?.reference, "Flutterwave refunded transaction reference");
        const providerCaseReference = String(event.data?.refund_id ?? event.data?.id ?? event.id ?? providerReference);
        const amount = Number(event.data?.amount);
        const currency = required(event.data?.currency, "Flutterwave refund currency").toUpperCase();
        if (!Number.isFinite(amount) || amount <= 0 || !isCurrency(currency)) throw new Error("Flutterwave refund amount or currency is invalid.");
        return { kind: "adjustment", eventId: event.id ?? `${eventType}:${providerCaseReference}`, providerReference, providerCaseReference,
          providerTransactionId: event.data?.transaction_id === undefined ? undefined : String(event.data.transaction_id),
          adjustmentType: "refund", status: event.data?.status === "failed" ? "failed" : "succeeded", amount: Math.round(amount * 100),
          currency, occurredAt: event.data?.created_at ?? new Date().toISOString(), rawPayload: event };
      }
      if (eventType?.startsWith("chargeback.")) {
        const providerReference = required(event.data?.tx_ref ?? event.data?.reference ?? event.data?.flw_ref, "Flutterwave disputed transaction reference");
        const providerCaseReference = String(event.data?.id ?? event.id ?? providerReference);
        const amount = Number(event.data?.amount);
        const currency = required(event.data?.currency, "Flutterwave chargeback currency").toUpperCase();
        if (!Number.isFinite(amount) || amount <= 0 || !isCurrency(currency)) throw new Error("Flutterwave chargeback amount or currency is invalid.");
        const providerStatus = event.data?.status?.toLowerCase();
        const status = eventType === "chargeback.initiated" ? "opened" : providerStatus === "won" || providerStatus === "declined" ? "won" : providerStatus === "lost" || providerStatus === "accepted" ? "lost" : undefined;
        if (!status) throw new Error("Unsupported Flutterwave chargeback status.");
        return { kind: "adjustment", eventId: event.id ?? `${eventType}:${providerCaseReference}`, providerReference, providerCaseReference,
          providerTransactionId: event.data?.transaction_id === undefined ? undefined : String(event.data.transaction_id),
          adjustmentType: "chargeback", status, amount: Math.round(amount * 100), currency,
          occurredAt: event.data?.created_at ?? new Date().toISOString(), rawPayload: event };
      }
      if (eventType !== "charge.completed") throw new Error(`Unsupported Flutterwave webhook event: ${eventType ?? "unknown"}.`);
      const providerReference = required(event.data?.tx_ref ?? event.data?.reference, "Flutterwave transaction reference");
      const status = flutterwavePaymentStatus(event.data?.status);
      const amount = Number(event.data?.amount);
      const providerFee = Number(event.data?.app_fee ?? event.data?.merchant_fee);
      const currency = event.data?.currency?.toUpperCase();
      if (currency && !isCurrency(currency)) throw new Error(`Unsupported Flutterwave currency: ${currency}.`);

      return {
        // A transaction can fail and then succeed under one id, so a success has its own event id. A failure keeps the id
        // that earlier versions stored for both, so a success still counts after a failure they received.
        eventId: event.id ?? `${eventType}:${event.data?.id ?? providerReference}${status === "confirmed" ? ":confirmed" : ""}`,
        providerReference,
        providerTransactionId: event.data?.id === undefined ? undefined : String(event.data.id),
        status,
        payerName: event.data?.customer?.name ?? event.data?.customer?.email,
        confirmedAt: status === "confirmed" ? event.data?.created_at : undefined,
        amount: Number.isFinite(amount) ? Math.round(amount * 100) : undefined,
        ...(status === "confirmed" && { exactAmount: exactFlutterwaveAmount(rawBody) }),
        providerFee: Number.isFinite(providerFee) ? Math.round(providerFee * 100) : undefined,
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

export async function reconcilePaymentManually(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    decision: ManualPaymentReconciliationDecision;
    paymentId: string;
    reason: string;
  },
): Promise<ManualPaymentReconciliationResult> {
  return await db.transaction(async (transaction) => {
    const beforePayment = await lockPaymentWithOrder(transaction, { id: input.paymentId });
    if (!beforePayment) throw new Error(`Payment not found: ${input.paymentId}`);
    const beforeOrder = await getOrder(transaction, beforePayment.orderId);

    assertManualPaymentReconciliationAllowed({
      decision: input.decision,
      orderStatus: beforeOrder.status,
      paymentStatus: beforePayment.status,
      reason: input.reason,
    });

    const now = new Date().toISOString();
    const nextStatus: Extract<PaymentStatus, "confirmed" | "failed"> = input.decision === "confirm" ? "confirmed" : "failed";

    await transaction.execute(
      "UPDATE payments SET status = $1, confirmed_at = $2, updated_at = $3, created_at = $4 WHERE id = $5",
      [nextStatus, nextStatus === "confirmed" ? now : beforePayment.confirmedAt ?? null, now,
        nextStatus === "confirmed" ? await newestPaymentTime(transaction, beforePayment) : beforePayment.createdAt, beforePayment.id],
    );

    const afterPayment = await getPayment(transaction, beforePayment.id);
    await insertAuditLogAsync(transaction, {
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
      await transaction.execute("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3", [
        afterPayment.id,
        now,
        beforeOrder.id,
      ]);
      afterOrder = await getOrder(transaction, beforeOrder.id);
      await insertAuditLogAsync(transaction, {
        actor: input.actor,
        action: "order.status_changed",
        entityType: "order",
        entityId: beforeOrder.id,
        before: beforeOrder,
        after: afterOrder,
      });
      await postPaymentCaptureAllocation(transaction, {
        order: afterOrder,
        payment: afterPayment,
        sourceEventId: `manual-payment-reconciliation:${afterPayment.id}`,
      });
    }

    return {
      order: afterOrder,
      payment: afterPayment,
    };
  });
}

export async function submitPaymentReceipt(
  db: AppDatabase,
  input: {
    buyerId: string;
    paymentId: string;
    receiptUrl: string;
  },
): Promise<PaymentReceiptRecord> {
  return await db.transaction(async (transaction) => {
    const payment = await getPayment(transaction, input.paymentId);
    const order = await getOrder(transaction, payment.orderId);

    if (order.buyerId !== input.buyerId) {
      throw new Error("Only this order's buyer can submit payment proof.");
    }

    const receiptUrl = privateUploadPath(
      await requirePrivateUpload(transaction, input.receiptUrl, {
        label: "Receipt proof",
        orderId: order.id,
        ownerUserId: input.buyerId,
        purpose: "payment_receipt",
      }),
    );

    if (!["initiated", "pending", "failed", "expired"].includes(payment.status)) {
      throw new Error("Payment proof can only be submitted before payment is confirmed.");
    }

    const latest = await latestPaymentReceiptForPayment(transaction, payment.id);

    if (latest?.status === "pending_review") {
      throw new Error("Payment proof is already awaiting review.");
    }

    const now = new Date().toISOString();
    const id = randomUUID();

    await transaction.execute(
      `INSERT INTO payment_receipts (
        id, payment_id, order_id, buyer_id, receipt_url, status, reviewed_by_user_id,
        review_note, submitted_at, reviewed_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'pending_review', NULL, NULL, $6, NULL, $7)`,
      [id, payment.id, order.id, order.buyerId, receiptUrl, now, now],
    );

    const receipt = await getPaymentReceipt(transaction, id);
    await insertAuditLogAsync(transaction, {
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

export async function reviewPaymentReceipt(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    decision: "confirm" | "reject";
    reason: string;
    receiptId: string;
  },
): Promise<PaymentReceiptReviewResult> {
  if (input.decision !== "confirm" && input.decision !== "reject") {
    throw new Error("Choose confirm or reject.");
  }

  const reason = required(input.reason, "Receipt review reason");

  return await db.transaction(async (transaction) => {
    const before = await getPaymentReceipt(transaction, input.receiptId);

    if (before.status !== "pending_review") {
      throw new Error("Payment proof has already been reviewed.");
    }

    const payment = await getPayment(transaction, before.paymentId);
    let result: ManualPaymentReconciliationResult = {
      order: await getOrder(transaction, payment.orderId),
      payment,
    };

    if (input.decision === "confirm" && payment.status !== "confirmed") {
      result = await reconcilePaymentManually(transaction, {
        actor: input.actor,
        decision: "confirm",
        paymentId: payment.id,
        reason,
      });
    }

    const now = new Date().toISOString();
    const reviewed = await transaction.execute(
      `UPDATE payment_receipts
       SET status = $1, reviewed_by_user_id = $2, review_note = $3, reviewed_at = $4, updated_at = $5
       WHERE id = $6 AND status = 'pending_review'`,
      [input.decision === "confirm" ? "confirmed" : "rejected", input.actor.actorId, reason, now, now, before.id],
    );
    if (reviewed.changes !== 1) throw new Error("Payment proof has already been reviewed.");

    const receipt = await getPaymentReceipt(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "payment_receipt.reviewed",
      entityType: "payment_receipt",
      entityId: before.id,
      before,
      after: receipt,
    });
    return {
      order: input.decision === "confirm" ? result.order : await getOrder(transaction, payment.orderId),
      payment: input.decision === "confirm" ? result.payment : await getPayment(transaction, payment.id),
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
  const order = await getOrder(db, input.orderId);

  assertPaymentMethod(method);
  assertPaymentProviderName(provider.name);

  if (!["awaiting_payment", "payment_pending"].includes(order.status)) {
    throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  }

  const existing = await openPaymentForOrder(db, order.id);
  if (existing) return existing;

  await assertOperationalEffectClear(db, {
    effectType: "payment_initialization",
    scopeType: "order",
    scopeId: order.id,
  });
  const providerPayment = provider.initiatePayment(await paymentProviderRequest(db, order, method));

  if (providerPayment instanceof Promise) {
    throw new Error("Use initiatePaymentAsync with async payment providers.");
  }

  return await persistInitiatedPayment(db, { actor: input.actor, order, provider, providerPayment });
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
  const order = await getOrder(db, input.orderId);

  assertPaymentMethod(method);
  assertPaymentProviderName(input.provider.name);

  if (!["awaiting_payment", "payment_pending"].includes(order.status)) {
    throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  }

  const existing = await openPaymentForOrder(db, order.id);
  if (existing) return existing;

  const attempt = await paymentAttemptNumber(db, order.id);
  const idempotencyKey = paymentAttemptKey(order, attempt);
  let providerPayment: PaymentProviderInitiation;
  try {
    providerPayment = await executeOperationalEffect(db, {
      effectType: "payment_initialization",
      scopes: [{ scopeType: "order", scopeId: order.id }],
    }, async () => await input.provider.initiatePayment({
        ...await paymentProviderRequest(db, order, method, input.callbackUrl),
        idempotencyKey,
        attempt,
        traceId: `payment:${idempotencyKey}`,
      }));
  } catch (error) {
    // Another request for this order may have used the same provider key first. The buyer gets that checkout.
    const opened = await openPaymentForOrder(db, order.id);
    if (opened) return opened;
    throw error;
  }
  return await persistInitiatedPayment(db, { actor: input.actor, order, provider: input.provider, providerPayment });
}

export async function queuePaymentInitialization(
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
): Promise<PaymentRecord> {
  const method = input.method ?? "bank_transfer";
  assertPaymentMethod(method);
  assertPaymentProviderName(input.provider.name);

  return await db.transaction(async (transaction) => {
    // Locked before looking for an open payment, so two requests at the same moment get the same one.
    const order = await lockOrder(transaction, input.orderId);
    if (!["awaiting_payment", "payment_pending"].includes(order.status)) throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
    const existing = await openPaymentForOrder(transaction, order.id);
    if (existing) return existing;

    const paymentId = randomUUID();
    const idempotencyKey = `payment_initialize:${order.id}:${paymentId}`;
    const { command } = await enqueueOutboxCommand<PaymentInitializeCommandPayload>(transaction, {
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
    await transaction.execute(
      `INSERT INTO payments (
        id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference,
        virtual_account_number, bank_name, account_name, checkout_url, payer_name, webhook_payload, confirmed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $9, $10)`,
      [paymentId, order.id, input.provider.name, method, order.total, order.currency, `outbox:${command.id}`, order.orderNumber, now, now],
    );
    const changed = await transaction.execute(
      "UPDATE orders SET status = 'payment_pending', payment_id = $1, updated_at = $2 WHERE id = $3 AND status IN ('awaiting_payment', 'payment_pending')",
      [paymentId, now, order.id],
    );
    if (changed.changes !== 1) throw new Error(`Cannot initiate payment for order in ${(await getOrder(transaction, order.id)).status} status.`);
    const payment = await getPayment(transaction, paymentId);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payment.initialization_queued", entityType: "payment", entityId: payment.id, before: null, after: { ...payment, commandId: command.id } });
    return payment;
  });
}

export async function deliverPaymentInitializationCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  provider: PaymentProvider,
): Promise<{ providerReference: string; response: PaymentProviderInitiation }> {
  if (command.provider !== provider.name) throw new Error(`Payment command provider ${command.provider} is not configured.`);
  const payment = await getPayment(db, command.payload.paymentId);
  if (!payment.providerReference.startsWith("outbox:")) {
    return { providerReference: payment.providerReference, response: {
      providerReference: payment.providerReference, method: payment.method, status: payment.status,
      virtualAccountNumber: payment.virtualAccountNumber, bankName: payment.bankName, accountName: payment.accountName, checkoutUrl: payment.checkoutUrl,
    } };
  }
  const order = await getOrder(db, command.payload.orderId);
  // An earlier link may have paid the order, or it may be cancelled, since this was queued.
  if (!["awaiting_payment", "payment_pending"].includes(order.status)) throw new Error(`Cannot initiate payment for order in ${order.status} status.`);
  const request = {
    ...await paymentProviderRequest(db, order, command.payload.method, command.payload.callbackUrl),
    commandId: command.id,
    idempotencyKey: command.idempotencyKey,
    attempt: command.attempts,
    timeoutMs: 10_000,
    traceId: command.traceId,
  };
  const providerPayment = await executeOperationalEffect(db, {
    effectType: "payment_initialization",
    scopes: [{ scopeType: "order", scopeId: order.id }],
  }, async () => await provider.initiatePayment(request));
  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);
  try {
    await persistQueuedPaymentInitialization(db, command, providerPayment);
  } catch (error) {
    throw new AmbiguousProviderError(error instanceof Error ? error.message : "Provider succeeded but payment persistence failed.", providerPayment.providerReference, providerPayment);
  }
  return { providerReference: providerPayment.providerReference, response: providerPayment };
}

export async function recoverPaymentInitializationCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  providerPayment: PaymentProviderInitiation,
): Promise<PaymentRecord> {
  return await persistQueuedPaymentInitialization(db, command, providerPayment);
}

async function persistQueuedPaymentInitialization(
  db: AppDatabase,
  command: OutboxCommand<PaymentInitializeCommandPayload>,
  providerPayment: PaymentProviderInitiation,
): Promise<PaymentRecord> {
  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);
  return await db.transaction(async (transaction) => {
    const before = await lockPaymentWithOrder(transaction, { id: command.payload.paymentId }) ?? await getPayment(transaction, command.payload.paymentId);
    // Staff may have closed this payment, and the buyer may have a new one, while the provider's answer was missing.
    const stillOpen = before.status === "initiated" || before.status === "pending";
    // Read under the lock: the order may have been paid by an older link, or cancelled, while the provider was asked. The buyer then gets no link.
    const order = await getOrder(transaction, command.payload.orderId);
    const awaitsPayment = ["awaiting_payment", "payment_pending"].includes(order.status);
    if (before.providerReference !== `outbox:${command.id}` && before.providerReference !== providerPayment.providerReference) {
      throw new Error("Queued payment was changed before provider result persistence.");
    }
    await transaction.execute(
      `UPDATE payments SET provider_reference = $1, method = $2, status = $3, virtual_account_number = $4, bank_name = $5,
       account_name = $6, checkout_url = $7, updated_at = $8 WHERE id = $9 AND provider_reference IN ($10, $11)`,
      [providerPayment.providerReference, providerPayment.method, stillOpen ? providerPayment.status : before.status, providerPayment.virtualAccountNumber ?? null,
        providerPayment.bankName ?? null, providerPayment.accountName ?? null, providerPayment.checkoutUrl ?? null,
        new Date().toISOString(), before.id, `outbox:${command.id}`, providerPayment.providerReference],
    );
    const after = await getPayment(transaction, before.id);
    if (after.providerReference !== providerPayment.providerReference) throw new Error("Queued payment result was not persisted.");
    if (before.providerReference !== after.providerReference) {
      await insertAuditLogAsync(transaction, { actor: command.payload.actor, action: "payment.initiated", entityType: "payment", entityId: before.id, before, after });
    }
    if (command.payload.notification && stillOpen && awaitsPayment) {
      const displayName = orderDisplayName(order);
      const paymentBody = providerPayment.checkoutUrl
        ? `Your secure payment link for ${displayName} is ready: ${providerPayment.checkoutUrl}`
        : providerPayment.virtualAccountNumber && providerPayment.bankName && providerPayment.accountName
          ? [
              `Payment instructions for ${displayName}.`,
              `Pay exactly ${formatPaymentAmount(order.total, order.currency)} to ${providerPayment.bankName} ${providerPayment.virtualAccountNumber}.`,
              `Account name: ${providerPayment.accountName}. Payment reference: ${order.orderNumber}.`,
              "Neo will confirm your payment and order here after the provider webhook verifies the transfer. Do not pay a different account or amount.",
            ].join("\n")
          : `Payment instructions for ${displayName} are not ready. Do not pay until Neo sends verified provider details here.`;
      await enqueueOutboxCommand(transaction, {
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

function formatPaymentAmount(amount: number, currency: Currency): string {
  return new Intl.NumberFormat("en-NG", { style: "currency", currency }).format(amount / 100);
}

async function persistInitiatedPayment(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    order: OrderRecord;
    provider: PaymentProvider;
    providerPayment: PaymentProviderInitiation;
  },
): Promise<PaymentRecord> {
  const { order, provider, providerPayment } = input;
  const now = new Date().toISOString();
  const paymentId = randomUUID();

  assertPaymentStatus(providerPayment.status);
  assertPaymentMethod(providerPayment.method);

  const { payment, cancelled } = await db.transaction(async (transaction) => {
    // Another request may have opened a checkout while this one was at the provider. The buyer gets that one, and this link is never shown.
    const current = await lockOrder(transaction, order.id);
    const opened = ["awaiting_payment", "payment_pending"].includes(current.status) ? await openPaymentForOrder(transaction, order.id) : undefined;
    if (opened) return { payment: opened, cancelled: false };
    await transaction.execute(
      `INSERT INTO payments (
        id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference,
        virtual_account_number, bank_name, account_name, checkout_url, payer_name, webhook_payload, confirmed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, NULL, NULL, $14, $15)`,
      [paymentId, order.id, provider.name, providerPayment.method, providerPayment.status, order.total, order.currency,
        providerPayment.providerReference, order.orderNumber, providerPayment.virtualAccountNumber ?? null,
        providerPayment.bankName ?? null, providerPayment.accountName ?? null, providerPayment.checkoutUrl ?? null, now, now],
    );

    const payment = await getPayment(transaction, paymentId);
    const changed = await transaction.execute(
      "UPDATE orders SET status = 'payment_pending', payment_id = $1, updated_at = $2 WHERE id = $3 AND status IN ('awaiting_payment', 'payment_pending')",
      [payment.id, now, order.id],
    );
    const updatedOrder = await getOrder(transaction, order.id);

    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "payment.initiated",
      entityType: "payment",
      entityId: payment.id,
      before: null,
      after: payment,
    });
    // The provider already has this payment, so its reference is kept with the cancelled order and money sent to it can be traced.
    // On a paid order nothing is saved: the newest payment decides refunds and payouts, and that must stay the confirmed one.
    if (changed.changes !== 1 && updatedOrder.status === "cancelled") return { payment, cancelled: true };
    if (changed.changes !== 1) throw new Error(`Cannot initiate payment for order in ${updatedOrder.status} status.`);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "order.status_changed",
      entityType: "order",
      entityId: order.id,
      before: order,
      after: updatedOrder,
    });
    return { payment, cancelled: false };
  });
  if (cancelled) throw new Error("Cannot initiate payment for order in cancelled status.");
  return payment;
}

/** The checkout this order already has. A failed or expired one can be replaced. */
export async function openPaymentForOrder(db: AppDatabase, orderId: string): Promise<PaymentRecord | undefined> {
  // Not "the newest payment": servers' clocks differ, so a closed one can have a later time than the open one.
  const row = await db.queryOne<PaymentRow>("SELECT * FROM payments WHERE order_id = $1 AND status NOT IN ('failed', 'expired') ORDER BY created_at DESC, id DESC LIMIT 1", [orderId]);
  return row ? mapPayment(row) : undefined;
}

async function paymentAttemptNumber(db: AppDatabase, orderId: string): Promise<number> {
  const row = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments WHERE order_id = $1", [orderId]);
  return (row?.count ?? 0) + 1;
}

function paymentAttemptKey(order: OrderRecord, attempt: number): string {
  return `${order.orderNumber}-P${attempt}`;
}

/** Once a buyer's data is erased, a late event must not bring the payer's name or the provider's payload back. */
export async function withoutErasedPayer<T extends PaymentProviderEvent>(db: AppDatabase, provider: PaymentProviderName, event: T): Promise<T> {
  const erased = await db.queryOne(
    `SELECT payments.id FROM payments JOIN orders ON orders.id = payments.order_id JOIN users buyer ON buyer.id = orders.buyer_id
     WHERE payments.provider = $1 AND buyer.phone_number LIKE 'deleted:%' AND payments.provider_reference IN ($2,
       (SELECT 'outbox:' || id FROM outbox_commands WHERE command_type = 'payment_initialize' AND idempotency_key = $3))`, [provider, event.providerReference, queuedPaymentKey(provider, event.providerReference)]);
  if (!erased) return event;
  const { payerName: _payerName, rawPayload: _rawPayload, ...kept } = event as PaymentWebhookEvent;
  return kept as T;
}

export async function processPaymentWebhook(
  db: AppDatabase,
  input: {
    provider?: PaymentProvider;
    payload: unknown;
    actor?: AuditActor;
    notificationProvider?: string;
  },
): Promise<{ payment: PaymentRecord; order: OrderRecord; duplicate: boolean }> {
  const provider = input.provider ?? mockPaymentProvider;
  const event = provider.parseWebhook(input.payload);
  if (event.kind === "adjustment") throw new Error("Payment adjustment events must use the durable adjustment processor.");
  return await processPaymentWebhookEvent(db, { provider: provider.name, event, actor: input.actor, notificationProvider: input.notificationProvider });
}

export async function processPaymentWebhookEvent(
  db: AppDatabase,
  input: { provider: PaymentProviderName; event: PaymentWebhookEvent; actor?: AuditActor; notificationProvider?: string },
): Promise<{ payment: PaymentRecord; order: OrderRecord; duplicate: boolean }> {
  const providerName = input.provider;
  const event = await withoutErasedPayer(db, providerName, input.event);
  const actor = input.actor ?? { actorType: "provider", actorId: providerName };
  if (event.providerFee !== undefined && (!Number.isSafeInteger(event.providerFee) || event.providerFee < 0)) {
    throw new Error("Payment provider fee must be a non-negative integer in minor units.");
  }

  const result = await db.transaction(async (transaction) => {
    // Locked before the duplicate check, so a repeated event that arrives together with the first one is seen as a duplicate.
    const beforePayment = await lockPaymentWithOrder(transaction, { provider: providerName, providerReference: event.providerReference })
      ?? await queuedPaymentWithLostAnswer(transaction, providerName, event, actor);
    const duplicate = await transaction.queryOne<WebhookEventRow>(
      "SELECT payment_id FROM payment_webhook_events WHERE provider = $1 AND provider_event_id = $2",
      [providerName, event.eventId],
    );

    if (duplicate) {
      const payment = await getPayment(transaction, duplicate.payment_id);
      const order = await getOrder(transaction, payment.orderId);
      return { payment, order, duplicate: true };
    }

    // Initialization can commit after a lock miss. A plain reread would see the payment without locking its order.
    if (!beforePayment) throw new Error(`Payment not found for provider reference: ${event.providerReference}`);
    const beforeOrder = await getOrder(transaction, beforePayment.orderId);

    if (providerName === "paystack" && (event.amount === undefined || event.currency === undefined || (event.status === "confirmed" && (!event.orderId || !event.orderNumber)))) {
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

    const isRepeat = event.status === "confirmed" && ["confirmed", "partially_refunded", "refunded"].includes(beforePayment.status)
      && !["awaiting_payment", "payment_pending"].includes(beforeOrder.status);
    // Only a transaction id from a confirmed event counts. Earlier versions also stored the id of a failed attempt.
    const provenNow = isRepeat && await confirmedOnlyByHand(transaction, beforePayment.id);
    const knownTransactionId = isRepeat && !provenNow ? beforePayment.providerTransactionId : undefined;

    await transaction.execute(
      `INSERT INTO payment_webhook_events (id, payment_id, provider, provider_event_id, payload_json, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), beforePayment.id, providerName, event.eventId, JSON.stringify(event.rawPayload ?? {}), new Date().toISOString()],
    );

    if (isRepeat) {
      if (!knownTransactionId) {
        await transaction.execute("UPDATE payments SET provider_transaction_id = $1 WHERE id = $2", [event.providerTransactionId ?? null, beforePayment.id]);
      } else if (event.providerTransactionId && event.providerTransactionId !== knownTransactionId) {
        await reportSecondCharge(transaction, { order: beforeOrder, payment: beforePayment, transactionId: event.providerTransactionId });
        await askAboutOpenChargebacks(transaction, { order: beforeOrder, payment: beforePayment });
      }
      // Both payments are real now, so the other one is an ordinary extra payment and the buyer can be told.
      for (const paymentId of provenNow ? await closeHandConfirmedChecks(transaction, beforeOrder.id) : []) {
        await announceExtraPayment(transaction, { order: beforeOrder, payment: await getPayment(transaction, paymentId), sourceEventId: `${providerName}:${event.eventId}`,
          returned: await returnedAmount(transaction, paymentId), notificationProvider: input.notificationProvider });
      }
      return { payment: await getPayment(transaction, beforePayment.id), order: beforeOrder, duplicate: false };
    }

    const earlier = event.status === "confirmed" ? await adjustmentsBeforePayment(transaction, beforePayment) : undefined;
    if (earlier?.applied) {
      await reportPaymentAfterRefund(transaction, { order: beforeOrder, payment: beforePayment });
      return { payment: beforePayment, order: beforeOrder, duplicate: false };
    }
    const paidBy = event.status === "confirmed" ? await otherPaymentOfPaidOrder(transaction, beforePayment) : undefined;

    let afterPayment = beforePayment;
    let afterOrder = beforeOrder;

    if (beforePayment.status !== event.status) {
      // A buyer can still pay an old link after it failed or expired here. The provider's signed confirmation wins.
      const paidOldLink = event.status === "confirmed" && ["failed", "expired"].includes(beforePayment.status);
      if (!paidOldLink && !canTransitionPaymentStatus(beforePayment.status, event.status)) {
        throw new Error(`Cannot move payment from ${beforePayment.status} to ${event.status}.`);
      }

      await transaction.execute(
        `UPDATE payments
         SET status = $1, payer_name = $2, webhook_payload = $3, confirmed_at = $4, provider_fee = $5,
             provider_transaction_id = $6, updated_at = $7, created_at = $8
         WHERE id = $9`,
        [event.status, event.payerName ?? beforePayment.payerName ?? null, event.rawPayload === undefined ? null : JSON.stringify(event.rawPayload),
          event.status === "confirmed" ? event.confirmedAt ?? new Date().toISOString() : beforePayment.confirmedAt ?? null,
          event.status === "confirmed" ? event.providerFee ?? beforePayment.providerFee ?? null : beforePayment.providerFee ?? null,
          (event.status === "confirmed" ? event.providerTransactionId : beforePayment.providerTransactionId) ?? null, new Date().toISOString(),
          event.status === "confirmed" && !paidBy ? await newestPaymentTime(transaction, beforePayment) : beforePayment.createdAt, beforePayment.id],
      );
      afterPayment = await getPayment(transaction, beforePayment.id);
      await insertAuditLogAsync(transaction, {
        actor,
        action: "payment.status_changed",
        entityType: "payment",
        entityId: beforePayment.id,
        before: beforePayment,
        after: afterPayment,
      });
    }

    if (paidBy) {
      await holdExtraPayment(transaction, {
        order: beforeOrder, payment: afterPayment, sourceEventId: `${providerName}:${event.eventId}`,
        handConfirmedPaymentId: await confirmedOnlyByHand(transaction, paidBy) ? paidBy : undefined,
        // A refund that came first is applied below. The buyer must not read that Neo holds money that went back.
        returned: earlier?.returned ?? 0, notificationProvider: input.notificationProvider,
      });
      return { payment: afterPayment, order: beforeOrder, duplicate: false };
    }

    if (event.status === "confirmed" && beforeOrder.status !== "paid") {
      if (!["awaiting_payment", "payment_pending"].includes(beforeOrder.status)) {
        throw new Error(`Cannot confirm payment for order in ${beforeOrder.status} status.`);
      }

      await transaction.execute("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3", [afterPayment.id, new Date().toISOString(), beforeOrder.id]);
      afterOrder = await getOrder(transaction, beforeOrder.id);
      await insertAuditLogAsync(transaction, {
        actor,
        action: "order.status_changed",
        entityType: "order",
        entityId: beforeOrder.id,
        before: beforeOrder,
        after: afterOrder,
      });
    }

    if (event.status === "confirmed") {
      await postPaymentCaptureAllocation(transaction, {
        order: afterOrder,
        payment: afterPayment,
        sourceEventId: `${providerName}:${event.eventId}`,
      });
    }

    return { payment: afterPayment, order: afterOrder, duplicate: false };
  });
  // After the commit, because an adjustment takes the payout locks before it locks the payment. A repeated event does this again.
  if (event.status !== "confirmed" || !await applyAdjustmentsBeforePayment(db, result.payment, input.notificationProvider)) return result;
  return { ...result, payment: await getPayment(db, result.payment.id), order: await getOrder(db, result.order.id) };
}

export async function getPayment(db: AppDatabase, id: string): Promise<PaymentRecord> {
  const row = await db.queryOne<PaymentRow>("SELECT * FROM payments WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Payment not found: ${id}`);
  }

  return mapPayment(row);
}

/** Neo received a refund or chargeback of this payment and did not process it: it waits behind older messages, or it failed for good and staff did not replay it yet. */
export async function hasUnreadAdjustment(db: AppDatabase, payment: PaymentRecord): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT 1 AS unread FROM inbox_events WHERE conversation_key = $1 AND provider = $2 AND event_type = 'payment_adjustment_callback'
     AND status IN ('pending', 'retry', 'processing', 'dead_letter') LIMIT 1`, [payment.providerReference, payment.provider]));
}

/** Locks a payment and then its order until the transaction ends, so neither status can change before it is written. */
export async function lockPaymentWithOrder(
  db: AppDatabase,
  by: { id: string } | { provider: PaymentProviderName; providerReference: string },
): Promise<PaymentRecord | undefined> {
  const [condition, params] = "id" in by
    ? ["payments.id = $1", [by.id]]
    : ["payments.provider = $1 AND payments.provider_reference = $2", [by.provider, by.providerReference]];
  const row = await db.queryOne<PaymentRow>(
    `SELECT payments.* FROM payments JOIN orders ON orders.id = payments.order_id WHERE ${condition} FOR NO KEY UPDATE OF payments, orders`,
    params,
  );
  return row ? mapPayment(row) : undefined;
}

export async function getPaymentReceipt(db: AppDatabase, id: string): Promise<PaymentReceiptRecord> {
  const row = await db.queryOne<PaymentReceiptRow>("SELECT * FROM payment_receipts WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Payment receipt not found: ${id}`);
  }

  return mapPaymentReceipt(row);
}

export async function latestPaymentReceiptForPayment(db: AppDatabase, paymentId: string): Promise<PaymentReceiptRecord | undefined> {
  const row = await db.queryOne<PaymentReceiptRow>(
    "SELECT * FROM payment_receipts WHERE payment_id = $1 ORDER BY submitted_at DESC, id DESC LIMIT 1",
    [paymentId],
  );
  return row ? mapPaymentReceipt(row) : undefined;
}

export async function paymentReceiptsForPayment(db: AppDatabase, paymentId: string): Promise<PaymentReceiptRecord[]> {
  return (await db.query<PaymentReceiptRow>("SELECT * FROM payment_receipts WHERE payment_id = $1 ORDER BY submitted_at DESC, id DESC", [paymentId]))
    .map(mapPaymentReceipt);
}

export async function paymentForOrder(db: AppDatabase, orderId: string): Promise<PaymentRecord | undefined> {
  // The payment that paid an order is stored as its newest one. See newestPaymentTime.
  const row = await db.queryOne<PaymentRow>("SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [orderId]);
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

/**
 * A queued payment that the provider made, but whose answer was lost: its reference is still the one of Neo's command. The provider knows it by
 * the key of that command, which nobody else has. Only a command that a worker has attempted counts, and the payment keeps its place and time.
 */
async function queuedPaymentWithLostAnswer(db: AppDatabase, provider: PaymentProviderName, event: PaymentWebhookEvent, actor: AuditActor): Promise<PaymentRecord | undefined> {
  if (event.status !== "confirmed") return undefined;
  const command = await db.queryOne<{ payment_id: string | null; reference: string }>(
    `SELECT action_id AS payment_id, 'outbox:' || id AS reference FROM outbox_commands
     WHERE command_type = 'payment_initialize' AND idempotency_key = $1 AND provider = $2 AND attempts > 0`, [queuedPaymentKey(provider, event.providerReference), provider]);
  if (!command?.payment_id) return undefined;
  const before = await lockPaymentWithOrder(db, { id: command.payment_id });
  // The answer, or another event, may have saved the reference while this one waited for the lock.
  if (before?.provider === provider && before.providerReference === event.providerReference) return before;
  if (before?.provider !== provider || before.providerReference !== command.reference) return undefined;
  // Flutterwave does not name the order, so its amount and currency must be there and match before this payment is taken as the one it is about.
  if (provider === "flutterwave" && (event.exactAmount !== before.amount || event.currency !== before.currency)) {
    throw new Error(`Late Flutterwave payment ${event.providerReference} needs the exact amount and currency.`);
  }
  await db.execute("UPDATE payments SET provider_reference = $1, updated_at = $2 WHERE id = $3", [event.providerReference, new Date().toISOString(), before.id]);
  const after = await getPayment(db, before.id);
  await insertAuditLogAsync(db, { actor, action: "payment.found_by_provider_event", entityType: "payment", entityId: before.id, before, after });
  return after;
}

function mapPayment(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    provider: row.provider,
    method: row.method,
    status: row.status,
    amount: row.amount,
    providerFee: row.provider_fee ?? undefined,
    currency: row.currency,
    providerReference: row.provider_reference,
    providerTransactionId: row.provider_transaction_id ?? undefined,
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

function paystackRefundStatus(status: string | undefined): "pending" | "succeeded" | "failed" {
  return status === "processed" ? "succeeded" : status === "failed" || status === "needs-attention" ? "failed" : "pending";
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

export function verifyPaystackSignature(rawBody: string, signature: string | undefined, secretKey: string): boolean {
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
