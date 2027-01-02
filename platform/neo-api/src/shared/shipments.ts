import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import type { AppDatabase } from "./db";
import { AmbiguousProviderError, DeferredCommandError, enqueueOutboxCommand, getOutboxCommand, TransientProviderError, type OutboxCommand, type OutboxStatus } from "./durable-queue";
import {
  type Currency,
  type LogisticsProviderName,
  type OrderStatus,
  type ShipmentStatus,
  createSortableId,
  isCurrency,
  isLogisticsProviderName,
  isShipmentStatus,
} from "./domain";
import { getOrder, lockOrder, type OrderRecord } from "../commerce/orders";
import { apiUrl, type RuntimeEnv } from "./env";
import { isPaymentReserved } from "./finance/ledger";
import { executeOperationalEffect, OperationalEffectBlockedError, type OperationsEffectScope } from "./operations/convergence-scanner";
import { hasUnreadAdjustment, paymentForOrder } from "./payments";
import type { PendingDeliveryQuote, StagedDeliveryAddress } from "./pending-actions";
import { sendOnce } from "./send-once";

export type LogisticsAddress = { id: string; recipientName: string; phoneNumber: string; line1: string; line2?: string; city: string; state: string; country: string; landmark?: string; latitude?: number; longitude?: number; deliveryInstructions?: string; preferredDeliveryWindow?: string };

type ShipmentRow = {
  id: string;
  order_id: string;
  provider: LogisticsProviderName;
  status: ShipmentStatus;
  pickup_address_id: string;
  delivery_address_id: string;
  tracking_number: string;
  tracking_url: string | null;
  quoted_fee: number;
  promised_delivery_window: string;
  provider_reference: string;
  provider_payload: string | null;
  created_at: string;
  updated_at: string;
};

type TrackingEventRow = {
  id: string;
  shipment_id: string;
  status: ShipmentStatus;
  description: string;
  location: string | null;
  occurred_at: string;
  raw_payload: string;
  created_at: string;
};

type ShipmentWebhookEventRow = {
  shipment_id: string;
};

type ShipmentQuoteRow = {
  id: string; order_id: string; provider: LogisticsProviderName; provider_reference: string; fee: number; currency: Currency;
  promised_delivery_window: string; pickup_address_id: string; delivery_address_id: string; provider_payload: string | null;
  status: ShipmentQuoteStatus; expires_at: string; created_at: string; updated_at: string;
};

export type ShipmentQuoteStatus = "pending" | "accepted" | "expired" | "failed";
export type ShipmentQuoteRecord = LogisticsQuote & { id: string; orderId: string; provider: LogisticsProviderName; pickupAddressId: string; deliveryAddressId: string; status: ShipmentQuoteStatus; expiresAt: string; createdAt: string; updatedAt: string };

export type ShipmentRecord = {
  id: string;
  orderId: string;
  provider: LogisticsProviderName;
  status: ShipmentStatus;
  pickupAddressId: string;
  deliveryAddressId: string;
  trackingNumber: string;
  trackingUrl?: string;
  quotedFee: number;
  promisedDeliveryWindow: string;
  providerReference: string;
  providerPayload?: unknown;
  createdAt: string;
  updatedAt: string;
};

export type TrackingEventRecord = {
  id: string;
  shipmentId: string;
  status: ShipmentStatus;
  description: string;
  location?: string;
  occurredAt: string;
  rawPayload: unknown;
  createdAt: string;
};

export type LogisticsQuote = {
  providerReference: string;
  fee: number;
  currency: Currency;
  promisedDeliveryWindow: string;
  rawPayload?: unknown;
};

export async function shipmentQuoteAddresses(db: AppDatabase, quote: ShipmentQuoteRecord): Promise<{ pickup: LogisticsAddress; delivery: LogisticsAddress }> {
  return {
    pickup: await getLogisticsAddress(db, quote.pickupAddressId),
    delivery: await getLogisticsAddress(db, quote.deliveryAddressId),
  };
}

export type LogisticsShipmentBooking = {
  providerReference: string;
  trackingNumber: string;
  trackingUrl?: string;
  status: ShipmentStatus;
  quotedFee: number;
  promisedDeliveryWindow: string;
  rawPayload?: unknown;
};

export type LogisticsTrackingWebhookEvent = {
  eventId: string;
  trackingNumber: string;
  status?: ShipmentStatus;
  ignored?: boolean;
  description: string;
  location?: string;
  occurredAt?: string;
  rawPayload: unknown;
};

export type LogisticsProvider = {
  name: LogisticsProviderName;
  quoteShipment(request: {
    orderId: string;
    orderNumber: string;
    pickup: LogisticsAddress;
    delivery: LogisticsAddress;
    currency: Currency;
    totalValue: number;
    weightKg: number;
  }): Promise<LogisticsQuote> | LogisticsQuote;
  createShipment(request: {
    orderId: string;
    orderNumber: string;
    pickup: LogisticsAddress;
    delivery: LogisticsAddress;
    quote: LogisticsQuote;
    totalValue: number;
    weightKg: number;
    commandId?: string;
    idempotencyKey?: string;
    attempt?: number;
    timeoutMs?: number;
    traceId?: string;
  }): Promise<LogisticsShipmentBooking> | LogisticsShipmentBooking;
  parseTrackingWebhook(payload: unknown): LogisticsTrackingWebhookEvent;
  verifyWebhook?(rawBody: string, signature: string | undefined): boolean;
};

export type PendingOrderDeliveryQuoteInput = {
  provider: LogisticsProvider;
  actionReference: string;
  pickupAddressId: string;
  delivery: StagedDeliveryAddress;
  productVariantId: string;
  quantity: number;
  items?: Array<{ productVariantId: string; quantity: number }>;
  subtotal: number;
  currency: Currency;
  ttlMinutes?: number;
  now?: string;
};

export const mockLogisticsProvider = {
  name: "mock",
  quoteShipment(request) {
    return {
      providerReference: `mock_quote_${request.orderNumber}_${randomUUID().slice(0, 8)}`,
      fee: 2_500_00,
      currency: request.currency,
      promisedDeliveryWindow: "2-4 business days",
      rawPayload: { provider: "mock", orderId: request.orderId },
    };
  },
  createShipment(request) {
    const suffix = request.orderNumber.split("-").at(-1) ?? randomUUID().slice(0, 8);
    const trackingNumber = `NEO-MOCK-${suffix}`;

    return {
      providerReference: `mock_ship_${request.orderNumber}_${randomUUID().slice(0, 8)}`,
      trackingNumber,
      trackingUrl: `https://mock.neo.local/track/${trackingNumber}`,
      status: "booked",
      quotedFee: request.quote.fee,
      promisedDeliveryWindow: request.quote.promisedDeliveryWindow,
      rawPayload: { provider: "mock", orderId: request.orderId, trackingNumber },
    };
  },
  parseTrackingWebhook(payload) {
    const event = payload as Partial<LogisticsTrackingWebhookEvent>;

    if (!event.eventId || !event.trackingNumber || !event.status) {
      throw new Error("Mock logistics webhook requires eventId, trackingNumber, and status.");
    }

    assertShipmentStatus(event.status);

    return {
      eventId: event.eventId,
      trackingNumber: event.trackingNumber,
      status: event.status,
      description: event.description ?? event.status.replaceAll("_", " "),
      location: event.location,
      occurredAt: event.occurredAt,
      rawPayload: payload,
    };
  },
} satisfies LogisticsProvider;

export const manualLogisticsProvider: LogisticsProvider = {
  name: "manual",
  quoteShipment() {
    throw new Error("Automated delivery is unavailable. Configure Kwik or Sendbox before requesting dispatch.");
  },
  createShipment() {
    throw new Error("Automated delivery is unavailable. Configure Kwik or Sendbox before requesting dispatch.");
  },
  parseTrackingWebhook() {
    throw new Error("Manual logistics does not accept tracking webhooks.");
  },
};

export function canTransitionShipmentStatus(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return (SHIPMENT_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

export async function quotePendingOrderDelivery(db: AppDatabase, input: PendingOrderDeliveryQuoteInput): Promise<PendingDeliveryQuote> {
  assertLogisticsProviderName(input.provider.name);
  if (input.provider.name === "manual") {
    throw new Error("Automated delivery is unavailable because no live courier is configured.");
  }
  const items = input.items ?? [{ productVariantId: input.productVariantId, quantity: input.quantity }];
  if (items.length === 0 || items.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) {
    throw new Error("Every delivery quote quantity must be a positive integer.");
  }
  assertMinorUnits(input.subtotal, "Pending order subtotal");
  assertCurrency(input.currency);

  const pickup = await getLogisticsAddress(db, input.pickupAddressId);
  const delivery: LogisticsAddress = {
    id: `pending:${createHash("sha256").update(input.actionReference).digest("hex").slice(0, 20)}`,
    ...input.delivery,
  };
  const referenceHash = createHash("sha256").update(input.actionReference).digest("hex").slice(0, 16).toUpperCase();
  const quote = validateLogisticsQuote(await input.provider.quoteShipment({
    orderId: `pending:${referenceHash}`,
    orderNumber: `NEO-PENDING-${referenceHash}`,
    pickup,
    delivery,
    currency: input.currency,
    totalValue: input.subtotal,
    weightKg: await pendingItemsWeightKg(db, items, input.provider.name === "sendbox"),
  }));
  const now = input.now ?? new Date().toISOString();

  return {
    provider: input.provider.name,
    providerReference: quote.providerReference,
    service: deliveryServiceName(input.provider.name, quote),
    fee: quote.fee,
    currency: quote.currency,
    promisedDeliveryWindow: quote.promisedDeliveryWindow,
    pickupAddressId: input.pickupAddressId,
    expiresAt: new Date(Date.parse(now) + (input.ttlMinutes ?? 15) * 60_000).toISOString(),
  };
}

type ShipmentQuoteInput = { orderId: string; pickupAddressId: string; deliveryAddressId: string; provider?: LogisticsProvider };
type ShipmentCreateInput = ShipmentQuoteInput & {
  quote?: LogisticsQuote;
  actor: AuditActor;
  providerContext?: { commandId: string; idempotencyKey: string; attempt: number; timeoutMs: number; traceId: string };
  /** Runs right before the courier is asked. When it fails, the courier is not asked. */
  markStarted?: () => Promise<void>;
  /** The command that asks. Another one of the same order may be at the courier. */
  commandId?: string;
  effectScopes?: readonly OperationsEffectScope[];
};

class ShipmentProviderPersistenceError extends Error {
  constructor(message: string, readonly booking: LogisticsShipmentBooking) {
    super(message);
    this.name = "ShipmentProviderPersistenceError";
  }
}

export type LogisticsBookCommandPayload = { quoteId: string; orderId: string; actor: AuditActor };
export type LogisticsQuoteCommandPayload = {
  orderId: string;
  pickupAddressId: string;
  deliveryAddressId: string;
  actor: AuditActor;
};

export async function queueShipmentQuote(
  db: AppDatabase,
  input: LogisticsQuoteCommandPayload & { provider: LogisticsProvider; idempotencyKey: string; traceId: string },
): Promise<OutboxCommand<LogisticsQuoteCommandPayload>> {
  const { command } = await enqueueOutboxCommand<LogisticsQuoteCommandPayload>(db, {
    commandType: "logistics_quote",
    aggregateType: "order",
    aggregateId: input.orderId,
    actionId: input.orderId,
    payload: { orderId: input.orderId, pickupAddressId: input.pickupAddressId, deliveryAddressId: input.deliveryAddressId, actor: input.actor },
    idempotencyKey: `logistics_quote:${input.idempotencyKey}`,
    orderingSequence: 0,
    provider: input.provider.name,
    traceId: input.traceId,
  });
  return command;
}

const IN_FLIGHT_OUTBOX_STATUSES: ReadonlySet<OutboxStatus> = new Set(["pending", "processing", "retry", "reconciling"]);

/**
 * Queues a staging seller quote request for an order. The outbox runs an order's commands in sequence, and an
 * unresolved quote dead letter (from any key or channel) blocks every later one while carrying a payload that may be
 * stale. So each unresolved quote dead letter is retired with an audited cancel, never replayed. An in-flight quote is
 * then returned unchanged; otherwise the next numbered attempt is queued with the current addresses. Concurrent
 * requests agree on the attempt number, so they converge on one command.
 */
export async function queueRetryableShipmentQuote(
  db: AppDatabase,
  input: LogisticsQuoteCommandPayload & { provider: LogisticsProvider; traceId: string },
): Promise<OutboxCommand<LogisticsQuoteCommandPayload>> {
  const rows = await db.query<{ id: string; idempotency_key: string; status: OutboxStatus; reconciliation_status: string }>(
    "SELECT id, idempotency_key, status, reconciliation_status FROM outbox_commands WHERE command_type = 'logistics_quote' AND aggregate_id = $1",
    [input.orderId],
  );
  for (const row of rows) {
    if (row.status === "dead_letter" && row.reconciliation_status !== "failed") await cancelBlockingQuoteDeadLetter(db, row.id, input.actor);
  }
  const inFlight = rows.find((row) => IN_FLIGHT_OUTBOX_STATUSES.has(row.status));
  if (inFlight) return await getOutboxCommand<LogisticsQuoteCommandPayload>(db, inFlight.id);
  const attemptKey = `seller-order:${input.orderId}:quote:attempt:`;
  const attempt = rows.filter((row) => row.idempotency_key.startsWith(`logistics_quote:${attemptKey}`)).length + 1;
  return await queueShipmentQuote(db, { ...input, idempotencyKey: `${attemptKey}${attempt}` });
}

async function cancelBlockingQuoteDeadLetter(db: AppDatabase, id: string, actor: AuditActor): Promise<void> {
  await db.transaction(async (transaction) => {
    const before = await getOutboxCommand(transaction, id);
    const now = new Date().toISOString();
    const changed = await transaction.execute(
      `UPDATE outbox_commands SET status = 'cancelled', error_type = 'SupersededBySellerRetry', error_message = $1, updated_at = $2
       WHERE id = $3 AND command_type = 'logistics_quote' AND status = 'dead_letter' AND reconciliation_status <> 'failed'`,
      ["Superseded by a fresh seller quote request.", now, id],
    );
    if (Number(changed.changes) !== 1) return; // A concurrent request already retired it.
    await insertAuditLogAsync(transaction, {
      actor, action: "outbox.cancelled", entityType: "outbox_command", entityId: id, before, after: await getOutboxCommand(transaction, id),
    });
  });
}

export async function deliverShipmentQuoteCommand(
  db: AppDatabase,
  command: OutboxCommand<LogisticsQuoteCommandPayload>,
  provider: LogisticsProvider,
): Promise<{ providerReference: string; response: ShipmentQuoteRecord }> {
  if (command.provider !== provider.name) throw new Error(`Logistics command provider ${command.provider} is not configured.`);
  const quote = await requestShipmentQuote(db, { ...command.payload, provider });
  return { providerReference: quote.providerReference, response: quote };
}

export function quoteShipment(db: AppDatabase, input: ShipmentQuoteInput & { provider: LogisticsProvider }): Promise<LogisticsQuote>;
export function quoteShipment(db: AppDatabase, input: Omit<ShipmentQuoteInput, "provider">): Promise<LogisticsQuote>;
export async function quoteShipment(
  db: AppDatabase,
  input: ShipmentQuoteInput,
): Promise<LogisticsQuote> {
  const provider = input.provider ?? mockLogisticsProvider;
  const order = await getOrder(db, input.orderId);

  assertLogisticsProviderName(provider.name);
  assertShippableOrder(order);
  const pickup = await getLogisticsAddress(db, input.pickupAddressId);
  const delivery = await getLogisticsAddress(db, input.deliveryAddressId);

  const result = provider.quoteShipment({
    orderId: order.id,
    orderNumber: order.orderNumber,
    pickup,
    delivery,
    currency: order.currency,
    totalValue: order.total,
    weightKg: await shipmentWeightKg(db, order, provider.name === "sendbox"),
  });

  return result instanceof Promise ? result.then(validateLogisticsQuote) : validateLogisticsQuote(result);
}

type RequestShipmentQuoteInput = ShipmentQuoteInput & { actor: AuditActor; ttlMinutes?: number };
export function requestShipmentQuote(db: AppDatabase, input: RequestShipmentQuoteInput & { provider: LogisticsProvider }): Promise<ShipmentQuoteRecord>;
export function requestShipmentQuote(db: AppDatabase, input: Omit<RequestShipmentQuoteInput, "provider">): Promise<ShipmentQuoteRecord>;
export async function requestShipmentQuote(db: AppDatabase, input: RequestShipmentQuoteInput): Promise<ShipmentQuoteRecord> {
  const provider = input.provider ?? mockLogisticsProvider;
  const existing = await latestPendingShipmentQuote(db, input.orderId);
  if (existing && new Date(existing.expiresAt).getTime() > Date.now()) return existing;
  if (existing) await db.execute("UPDATE shipment_quotes SET status = 'expired', updated_at = $1 WHERE id = $2", [new Date().toISOString(), existing.id]);
  const quoteResult = input.provider ? await quoteShipment(db, { ...input, provider }) : await quoteShipment(db, input);
  const persist = async (quote: LogisticsQuote) => {
    const now = new Date().toISOString();
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + (input.ttlMinutes ?? 15) * 60_000).toISOString();
    await db.execute(
      `INSERT INTO shipment_quotes (id, order_id, provider, provider_reference, fee, currency, promised_delivery_window, pickup_address_id, delivery_address_id, provider_payload, status, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11, $12, $13)`,
      [id, input.orderId, provider.name, quote.providerReference, quote.fee, quote.currency, quote.promisedDeliveryWindow,
        input.pickupAddressId, input.deliveryAddressId, JSON.stringify(quote.rawPayload ?? quote), expiresAt, now, now],
    );
    const record = await getShipmentQuote(db, id);
    await insertAuditLogAsync(db, { actor: input.actor, action: "shipment.quote_created", entityType: "shipment_quote", entityId: id, before: null, after: record });
    return record;
  };
  return await persist(quoteResult);
}

/** The courier was not asked. The booking can go out later. */
class BookingWaitsError extends Error {}
/** Shorter than the 15 minutes after which the operations scan calls a command aged. */
const BOOKING_WAIT_MS = 10 * 60_000;

/** What a booking command stores: the last attempt that certainly did not ask the courier, or when Neo asked. */
type BookingNote = { notAskedIn: number } | { askedAt: string };

/** Older releases store no note. A booking that they took once and that ended with one of these messages was not sent, or got a 4xx status. A message with the courier's own words proves nothing. */
const NEVER_BOOKED = String.raw`^(Cannot create shipment for order in [a-z_]+ status\.|Logistics command provider [a-z]+ is not configured\.|Address not found: [0-9a-f-]{36}|Sendbox booking requires a catalogue weight for every ordered variant\.|(Sendbox|Kwik) request failed \(4(?!08|09|29)[0-9][0-9]\)\.)$`;

/** Another booking of this order that the courier may have, also one that ended without an answer. It counts until staff end it, and the seller can take a new price meanwhile. */
async function hasUnclearBooking(db: AppDatabase, orderId: string, commandId = ""): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT 1 AS unclear FROM outbox_commands command JOIN shipment_quotes quote ON quote.id = command.aggregate_id
     WHERE quote.order_id = $1 AND command.command_type = 'logistics_book' AND command.id <> $2 AND command.attempts > 0
       AND command.status NOT IN ('completed', 'cancelled') AND command.reconciliation_status <> 'failed' AND COALESCE((command.response_json::jsonb ->> 'notAskedIn')::int, 0) <> command.attempts
       AND NOT (command.status = 'dead_letter' AND command.attempts = 1 AND COALESCE(command.error_message, '') ~ $3
         AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = command.id AND action = 'outbox.replayed')) LIMIT 1`, [orderId, commandId, NEVER_BOOKED]));
}

/** The last look before the courier is asked. A chargeback opens under the same lock, so it comes after the start, or the booking waits for its end. Returns the shipment that another booking saved meanwhile; the courier is not asked again then. */
async function startBooking(db: AppDatabase, orderId: string, { markStarted, commandId }: Pick<ShipmentCreateInput, "markStarted" | "commandId">): Promise<ShipmentRecord | undefined> {
  const payment = await paymentForOrder(db, orderId);
  const start = async () => {
    if (payment && (await hasUnreadAdjustment(db, payment) || await isPaymentReserved(db, payment.id))) throw new BookingWaitsError("The payment for this order is on hold, so no courier is booked. Contact Neo support before you send anything.");
    assertShippableOrder(await getOrder(db, orderId));
    if (await hasUnclearBooking(db, orderId, commandId)) throw new BookingWaitsError("The courier may have another booking of this order. Contact Neo support before you book again.");
    // After the look at the other bookings: one of them can end in between, and it saves its shipment before it ends.
    const saved = await shipmentForOrder(db, orderId);
    if (!saved) await markStarted?.();
    return saved;
  };
  return await (payment ? db.withAdvisoryLock(`payment-adjustment:${payment.id}`, start) : start());
}

export function createShipment(db: AppDatabase, input: ShipmentCreateInput & { provider: LogisticsProvider }): Promise<ShipmentRecord>;
export function createShipment(db: AppDatabase, input: Omit<ShipmentCreateInput, "provider">): Promise<ShipmentRecord>;
export async function createShipment(
  db: AppDatabase,
  input: ShipmentCreateInput,
): Promise<ShipmentRecord> {
  const provider = input.provider ?? mockLogisticsProvider;
  const order = await getOrder(db, input.orderId);
  const existing = await shipmentForOrder(db, order.id);

  assertLogisticsProviderName(provider.name);

  if (existing) {
    return existing;
  }

  assertShippableOrder(order);
  const pickup = await getLogisticsAddress(db, input.pickupAddressId);
  const delivery = await getLogisticsAddress(db, input.deliveryAddressId);

  const quoteResult = input.quote ?? await quoteShipment(db, {
      orderId: order.id,
      pickupAddressId: input.pickupAddressId,
      deliveryAddressId: input.deliveryAddressId,
      ...(input.provider ? { provider } : {}),
    });
  const weightKg = await shipmentWeightKg(db, order, provider.name === "sendbox");
  const { saved, booking } = await executeOperationalEffect<{ saved: ShipmentRecord; booking?: never } | { saved?: never; booking: LogisticsShipmentBooking }>(db, {
    effectType: "logistics_booking",
    scopes: input.effectScopes ?? [{ scopeType: "order", scopeId: order.id }],
  }, async () => {
    const saved = await startBooking(db, order.id, input);
    return saved ? { saved } : { booking: await provider.createShipment({
      orderId: order.id,
      orderNumber: order.orderNumber,
      pickup,
      delivery,
      quote: quoteResult,
      totalValue: order.total,
      weightKg,
      ...input.providerContext,
    }) };
  });
  if (saved) return saved;
  try {
    return await persistShipmentBooking(db, { order, provider: provider.name, pickupAddressId: input.pickupAddressId,
      deliveryAddressId: input.deliveryAddressId, quote: quoteResult, booking, actor: input.actor });
  } catch (error) {
    throw new ShipmentProviderPersistenceError(error instanceof Error ? error.message : "Courier booking succeeded but local persistence failed.", booking);
  }
}

async function persistShipmentBooking(db: AppDatabase, input: {
  order: OrderRecord; provider: LogisticsProviderName; pickupAddressId: string; deliveryAddressId: string;
  quote: LogisticsQuote; booking: LogisticsShipmentBooking; actor: AuditActor;
}): Promise<ShipmentRecord> {
  const existing = await shipmentForOrder(db, input.order.id);
  if (existing) {
    if (existing.providerReference !== input.booking.providerReference) throw new Error("Order already has a different courier booking.");
    return existing;
  }
  validateLogisticsBooking(input.booking);
  const now = new Date().toISOString();
  const shipmentId = randomUUID();
  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO shipments (
        id, order_id, provider, status, pickup_address_id, delivery_address_id, tracking_number,
        tracking_url, quoted_fee, promised_delivery_window, provider_reference, provider_payload, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [shipmentId, input.order.id, input.provider, input.booking.status, input.pickupAddressId, input.deliveryAddressId,
        input.booking.trackingNumber, input.booking.trackingUrl ?? null, input.booking.quotedFee,
        input.booking.promisedDeliveryWindow, input.booking.providerReference,
        JSON.stringify(input.booking.rawPayload ?? input.booking), now, now],
    );
    const shipment = await getShipment(transaction, shipmentId);
    await updateOrderForShipment(transaction, input.order, shipment, "accepted", input.actor);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "shipment.created", entityType: "shipment", entityId: shipment.id, before: null, after: shipment });
    return shipment;
  });
}

type ConfirmShipmentQuoteInput = { quoteId: string; orderId: string; provider?: LogisticsProvider; actor: AuditActor };
const shipmentBookings = new Map<string, Promise<ShipmentRecord>>();
export function confirmShipmentQuote(db: AppDatabase, input: ConfirmShipmentQuoteInput & { provider: LogisticsProvider }): Promise<ShipmentRecord>;
export function confirmShipmentQuote(db: AppDatabase, input: Omit<ConfirmShipmentQuoteInput, "provider">): Promise<ShipmentRecord>;
export async function confirmShipmentQuote(db: AppDatabase, input: ConfirmShipmentQuoteInput): Promise<ShipmentRecord> {
  const quote = await getShipmentQuote(db, input.quoteId);
  if (quote.orderId !== input.orderId) throw new Error("Shipment quote does not belong to this order.");
  if (input.provider && quote.provider !== input.provider.name) throw new Error("Shipment quote provider does not match the booking provider.");
  const existing = await shipmentForOrder(db, input.orderId);
  if (existing) return existing;
  if (quote.status !== "pending") throw new Error("Shipment quote is no longer available.");
  if (new Date(quote.expiresAt).getTime() <= Date.now()) {
    await db.execute("UPDATE shipment_quotes SET status = 'expired', updated_at = $1 WHERE id = $2", [new Date().toISOString(), quote.id]);
    throw new Error("Shipment quote has expired. Request a new quote.");
  }
  const accept = async (shipment: ShipmentRecord) => {
    await db.execute("UPDATE shipment_quotes SET status = 'accepted', updated_at = $1 WHERE id = $2", [new Date().toISOString(), quote.id]);
    await insertAuditLogAsync(db, { actor: input.actor, action: "shipment.quote_accepted", entityType: "shipment_quote", entityId: quote.id, before: quote, after: await getShipmentQuote(db, quote.id) });
    return shipment;
  };
  if (input.provider) {
    const pending = shipmentBookings.get(input.orderId);
    if (pending) return pending;
    const booking = createShipment(db, { orderId: input.orderId, pickupAddressId: quote.pickupAddressId, deliveryAddressId: quote.deliveryAddressId, quote, provider: input.provider, actor: input.actor }).then(accept);
    shipmentBookings.set(input.orderId, booking);
    void booking.then(() => shipmentBookings.delete(input.orderId), () => shipmentBookings.delete(input.orderId));
    return booking;
  }
  return await accept(await createShipment(db, { orderId: input.orderId, pickupAddressId: quote.pickupAddressId, deliveryAddressId: quote.deliveryAddressId, quote, actor: input.actor }));
}

export async function latestPendingShipmentQuote(db: AppDatabase, orderId: string): Promise<ShipmentQuoteRecord | undefined> {
  const row = await db.queryOne<ShipmentQuoteRow>(
    "SELECT * FROM shipment_quotes WHERE order_id = $1 AND status IN ('pending', 'accepted') ORDER BY created_at DESC, id DESC LIMIT 1",
    [orderId],
  );
  return row ? mapShipmentQuote(row) : undefined;
}

export async function shipmentBookingStateForQuote(
  db: AppDatabase,
  quoteId: string,
): Promise<{ status: OutboxStatus; updatedAt: string; errorMessage?: string } | undefined> {
  const row = await db.queryOne<{ status: OutboxStatus; updated_at: string; error_message: string | null }>(
    "SELECT status, updated_at, error_message FROM outbox_commands WHERE idempotency_key = $1",
    [`logistics_book:${quoteId}`],
  );
  return row ? { status: row.status, updatedAt: row.updated_at, errorMessage: row.error_message ?? undefined } : undefined;
}

export async function queueShipmentBooking(
  db: AppDatabase,
  input: { quoteId: string; orderId: string; provider: LogisticsProvider; actor: AuditActor; traceId: string },
): Promise<OutboxCommand<LogisticsBookCommandPayload>> {
  const quote = await getShipmentQuote(db, input.quoteId);
  if (quote.orderId !== input.orderId) throw new Error("Shipment quote does not belong to this order.");
  if (quote.provider !== input.provider.name) throw new Error("Shipment quote provider does not match the booking provider.");
  const existingShipment = await shipmentForOrder(db, input.orderId);
  if (existingShipment) throw new Error("Shipment is already booked for this order.");
  if (quote.status !== "pending") {
    const existing = await db.queryOne<{ id?: string }>("SELECT * FROM outbox_commands WHERE idempotency_key = $1", [`logistics_book:${quote.id}`]);
    if (existing?.id) return getOutboxCommand<LogisticsBookCommandPayload>(db, existing.id);
    throw new Error("Shipment quote is no longer available.");
  }
  if (Date.parse(quote.expiresAt) <= Date.now()) {
    await db.execute("UPDATE shipment_quotes SET status = 'expired', updated_at = $1 WHERE id = $2", [new Date().toISOString(), quote.id]);
    throw new Error("Shipment quote has expired. Request a new quote.");
  }
  return await db.transaction(async (transaction) => {
    const { command } = await enqueueOutboxCommand<LogisticsBookCommandPayload>(transaction, {
      commandType: "logistics_book", aggregateType: "shipment_quote", aggregateId: quote.id, actionId: quote.id,
      payload: { quoteId: quote.id, orderId: input.orderId, actor: input.actor }, idempotencyKey: `logistics_book:${quote.id}`,
      orderingSequence: 0, provider: input.provider.name, traceId: input.traceId,
    });
    await transaction.execute("UPDATE shipment_quotes SET status = 'accepted', updated_at = $1 WHERE id = $2 AND status = 'pending'", [new Date().toISOString(), quote.id]);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "shipment.booking_queued", entityType: "shipment_quote", entityId: quote.id, before: quote, after: { ...await getShipmentQuote(transaction, quote.id), commandId: command.id } });
    return command;
  });
}

export async function deliverShipmentBookingCommand(
  db: AppDatabase,
  command: OutboxCommand<LogisticsBookCommandPayload>,
  provider: LogisticsProvider,
): Promise<{ providerReference: string; response: ShipmentRecord }> {
  if (command.provider !== provider.name) throw new Error(`Logistics command provider ${command.provider} is not configured.`);
  const existing = await shipmentForOrder(db, command.payload.orderId);
  if (existing) return { providerReference: existing.providerReference, response: existing };
  // An earlier attempt may have asked, unless it stored that it did not. An older release stores nothing, so its bookings end here too.
  const last = command.response as { notAskedIn?: number; askedAt?: string } | undefined;
  if (command.attempts > 1 && last?.notAskedIn !== command.attempts - 1) {
    throw new AmbiguousProviderError(`Neo ${last?.askedAt ? `asked the courier for this booking at ${last.askedAt}` : "may have asked the courier for this booking"} and did not see the answer. Look at the courier for ${command.idempotencyKey} before it is booked again.`);
  }
  const quote = await getShipmentQuote(db, command.payload.quoteId);
  let isStarted = false;
  // The lease names this claim, so a worker that was overtaken does not ask the courier.
  const mark = async (note: BookingNote) => {
    const { changes } = await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2 AND status = 'processing' AND attempts = $3 AND lease_expires_at = $4",
      [JSON.stringify(note), command.id, command.attempts, command.leaseExpiresAt ?? null]);
    if (Number(changes) !== 1) throw new BookingWaitsError("Another worker has this booking now.");
  };
  try {
    await mark({ notAskedIn: command.attempts });
    const shipment = await createShipment(db, {
      orderId: command.payload.orderId,
      pickupAddressId: quote.pickupAddressId,
      deliveryAddressId: quote.deliveryAddressId,
      quote,
      provider,
      actor: command.payload.actor,
      effectScopes: [
        { scopeType: "shipment_quote", scopeId: quote.id },
        { scopeType: "order", scopeId: command.payload.orderId },
      ],
      providerContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: command.attempts, timeoutMs: 10_000, traceId: command.traceId },
      commandId: command.id,
      markStarted: async () => {
        await mark({ askedAt: new Date().toISOString() });
        isStarted = true;
      },
    });
    return { providerReference: shipment.providerReference, response: shipment };
  } catch (error) {
    if (error instanceof BookingWaitsError || error instanceof OperationalEffectBlockedError) {
      // The queue takes the attempt back, so the note goes back with it.
      await mark({ notAskedIn: command.attempts - 1 }).catch(() => undefined);
      throw new DeferredCommandError(new Date(Date.now() + BOOKING_WAIT_MS).toISOString(), error.message);
    }
    const after = await shipmentForOrder(db, command.payload.orderId);
    if (after) return { providerReference: after.providerReference, response: after };
    if (error instanceof ShipmentProviderPersistenceError) {
      throw new AmbiguousProviderError(error.message, error.booking.providerReference, error.booking);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!isStarted) {
      if (/abort|connection|econn|network|socket|timed?\s*out|timeout|database/i.test(message)) throw new TransientProviderError(message);
      throw error;
    }
    // Only a clear refusal by the courier proves that there is no booking. The words of a message prove nothing.
    const status = (error as { status?: number } | undefined)?.status ?? 0;
    if (status < 400 || status >= 500 || [408, 409].includes(status)) throw new AmbiguousProviderError(message);
    await mark({ notAskedIn: command.attempts });
    throw status === 429 ? new TransientProviderError(message) : error;
  }
}

export async function recoverShipmentBookingCommand(
  db: AppDatabase,
  command: OutboxCommand<LogisticsBookCommandPayload>,
  booking: LogisticsShipmentBooking,
): Promise<ShipmentRecord> {
  const quote = await getShipmentQuote(db, command.payload.quoteId);
  return await persistShipmentBooking(db, {
    order: await getOrder(db, command.payload.orderId), provider: command.provider as LogisticsProviderName,
    pickupAddressId: quote.pickupAddressId, deliveryAddressId: quote.deliveryAddressId,
    quote, booking, actor: command.payload.actor,
  });
}


export async function getShipmentQuote(db: AppDatabase, id: string): Promise<ShipmentQuoteRecord> {
  const row = await db.queryOne<ShipmentQuoteRow>("SELECT * FROM shipment_quotes WHERE id = $1", [id]);
  if (!row) throw new Error("Shipment quote not found.");
  return mapShipmentQuote(row);
}

export async function processTrackingWebhook(
  db: AppDatabase,
  input: {
    provider?: LogisticsProvider;
    payload: unknown;
    actor?: AuditActor;
  },
): Promise<{ shipment: ShipmentRecord; order: OrderRecord; trackingEvent?: TrackingEventRecord; duplicate: boolean }> {
  const provider = input.provider ?? mockLogisticsProvider;
  const event: LogisticsTrackingWebhookEvent = provider.parseTrackingWebhook(input.payload);
  return await processTrackingWebhookEvent(db, { provider: provider.name, event, actor: input.actor });
}

export async function processTrackingWebhookEvent(
  db: AppDatabase,
  input: { provider: LogisticsProviderName; event: LogisticsTrackingWebhookEvent; actor?: AuditActor },
): Promise<{ shipment: ShipmentRecord; order: OrderRecord; trackingEvent?: TrackingEventRecord; duplicate: boolean }> {
  const providerName = input.provider;
  const event = input.event;
  const actor = input.actor ?? { actorType: "provider", actorId: providerName };

  assertLogisticsProviderName(providerName);

  return await db.transaction(async (transaction) => {
    const duplicate = await transaction.queryOne<ShipmentWebhookEventRow>(
      "SELECT shipment_id FROM shipment_webhook_events WHERE provider = $1 AND provider_event_id = $2",
      [providerName, event.eventId],
    );

    if (duplicate) {
      const shipment = await getShipment(transaction, duplicate.shipment_id);
      const order = await getOrder(transaction, shipment.orderId);
      return { shipment, order, duplicate: true };
    }

    const beforeShipment = await shipmentByTrackingNumber(transaction, providerName, event.trackingNumber);
    const now = new Date().toISOString();

    await transaction.execute(
      `INSERT INTO shipment_webhook_events (id, shipment_id, provider, provider_event_id, payload_json, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), beforeShipment.id, providerName, event.eventId, JSON.stringify(event.rawPayload), now],
    );

    if (event.ignored || !event.status) {
      const order = await getOrder(transaction, beforeShipment.orderId);
      await insertAuditLogAsync(transaction, { actor, action: "shipment.webhook_ignored", entityType: "shipment", entityId: beforeShipment.id, before: beforeShipment, after: { ...beforeShipment, ignoredProviderEvent: event.eventId, reason: event.description } });
      return { shipment: beforeShipment, order, duplicate: false };
    }

    const trackingEventId = createSortableId(new Date(event.occurredAt ?? now));

    await transaction.execute(
      `INSERT INTO tracking_events (id, shipment_id, status, description, location, occurred_at, raw_payload, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [trackingEventId, beforeShipment.id, event.status, requireText(event.description, "Tracking description"),
        event.location ?? null, event.occurredAt ?? now, JSON.stringify(event.rawPayload), now],
    );

    let afterShipment = beforeShipment;

    if (beforeShipment.status !== event.status) {
      if (!canTransitionShipmentStatus(beforeShipment.status, event.status)) {
        throw new Error(`Cannot move shipment from ${beforeShipment.status} to ${event.status}.`);
      }

      await transaction.execute(
        "UPDATE shipments SET status = $1, provider_payload = $2, updated_at = $3 WHERE id = $4",
        [event.status, JSON.stringify(event.rawPayload), now, beforeShipment.id],
      );
      afterShipment = await getShipment(transaction, beforeShipment.id);
      await insertAuditLogAsync(transaction, {
        actor,
        action: "shipment.status_changed",
        entityType: "shipment",
        entityId: beforeShipment.id,
        before: beforeShipment,
        after: afterShipment,
      });
    }

    const beforeOrder = await lockOrder(transaction, afterShipment.orderId);
    const afterOrder = await syncOrderWithShipmentStatus(transaction, beforeOrder, afterShipment, event.status, actor);
    const trackingEvent = await getTrackingEvent(transaction, trackingEventId);

    return { shipment: afterShipment, order: afterOrder, trackingEvent, duplicate: false };
  });
}

export async function getShipment(db: AppDatabase, id: string): Promise<ShipmentRecord> {
  const row = await db.queryOne<ShipmentRow>("SELECT * FROM shipments WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Shipment not found: ${id}`);
  }

  return mapShipment(row);
}

export async function shipmentForOrder(db: AppDatabase, orderId: string): Promise<ShipmentRecord | undefined> {
  const row = await db.queryOne<ShipmentRow>("SELECT * FROM shipments WHERE order_id = $1", [orderId]);
  return row ? mapShipment(row) : undefined;
}

export async function trackingEventsForShipment(db: AppDatabase, shipmentId: string): Promise<TrackingEventRecord[]> {
  return (await db.query<TrackingEventRow>("SELECT * FROM tracking_events WHERE shipment_id = $1 ORDER BY occurred_at ASC, id ASC", [shipmentId]))
    .map(mapTrackingEvent);
}

export function createLogisticsProviderFromEnv(env: RuntimeEnv): LogisticsProvider {
  if (env.CLOSED_BETA_PROVIDER_WRITES_ENABLED && env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED) return mockLogisticsProvider;
  if (env.MOCK_LOGISTICS_PROVIDER) return mockLogisticsProvider;
  const provider = env.LOGISTICS_PROVIDER ?? "kwik";
  if (provider === "kwik") return createKwikLogisticsProviderFromEnv(env);
  if (provider === "sendbox") return createSendboxLogisticsProviderFromEnv(env);
  if (provider === "manual") return manualLogisticsProvider;
  throw new Error(`Unsupported logistics provider: ${provider}.`);
}

export function createSendboxLogisticsProviderFromEnv(env: RuntimeEnv): LogisticsProvider {
  if (env.MOCK_LOGISTICS_PROVIDER) return mockLogisticsProvider;
  if ((env.LOGISTICS_PROVIDER ?? "sendbox") !== "sendbox" || !env.SENDBOX_API_BASE_URL || !env.SENDBOX_API_KEY || !env.SENDBOX_WEBHOOK_SECRET) {
    throw new Error("Sendbox logistics provider is not configured.");
  }

  const baseUrl = env.SENDBOX_API_BASE_URL;
  const callbackToken = createHmac("sha256", env.SENDBOX_WEBHOOK_SECRET).update("sendbox:webhook").digest("hex");
  const callbackUrl = new URL("/webhooks/sendbox", apiUrl(env));
  callbackUrl.searchParams.set("token", callbackToken);
  const api = async <T>(path: string, body: Record<string, unknown>, send: typeof fetch | typeof sendOnce = fetch): Promise<T> => {
    const response = await send(new URL(path, `${baseUrl}/`), {
      method: "POST",
      ...(env.APP_ENV === "staging" && { redirect: "error" as const }),
      headers: { Accept: "application/json", Authorization: env.SENDBOX_API_KEY!, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json() as Record<string, unknown>;
    if (!response.ok) {
      throw Object.assign(new Error(sendboxError(payload) ?? `Sendbox request failed (${response.status}).`), { status: response.status });
    }
    return ((payload.data && typeof payload.data === "object" ? payload.data : payload) as T);
  };
  const address = (value: LogisticsAddress) => {
    const [firstName, ...lastName] = value.recipientName.trim().split(/\s+/);
    return {
      first_name: firstName,
      last_name: lastName.join(" ") || firstName,
      name: value.recipientName,
      phone: value.phoneNumber,
      email: "",
      street: value.line1,
      street_line_2: [value.line2, value.landmark, value.deliveryInstructions].filter(Boolean).join(" · "),
      city: value.city,
      state: value.state,
      country: "NG",
      ...(value.latitude !== undefined ? { lat: value.latitude } : {}),
      ...(value.longitude !== undefined ? { lng: value.longitude } : {}),
    };
  };
  const shipmentPayload = (request: { orderNumber: string; pickup: LogisticsAddress; delivery: LogisticsAddress; currency?: Currency; totalValue: number; weightKg: number; idempotencyKey?: string }) => ({
    origin: address(request.pickup),
    destination: address(request.delivery),
    weight: request.weightKg,
    dimension: { length: 1, width: 1, height: 1 },
    incoming_option: "pickup",
    region: "NG",
    service_type: "local",
    package_type: "general",
    total_value: request.totalValue / 100,
    currency: request.currency ?? "NGN",
    channel_code: "api",
    pickup_date: new Date().toISOString().slice(0, 10),
    service_code: "standard",
    customs_option: "recipient",
    reference: request.idempotencyKey ?? request.orderNumber,
    items: [{ name: `Neo order ${request.orderNumber}`, quantity: 1, value: request.totalValue / 100, weight: request.weightKg }],
  });

  return {
    name: "sendbox",
    async quoteShipment(request) {
      if (request.currency !== "NGN") throw new Error("Sendbox logistics currently supports NGN orders only.");
      const data = await api<Record<string, unknown>>("shipping/shipment_delivery_quote", shipmentPayload(request));
      const rates = Array.isArray(data.rates) ? data.rates.filter((rate): rate is Record<string, unknown> => Boolean(rate) && typeof rate === "object") : [];
      const selectedRate = rates.filter((rate) => rate.enabled !== false && rate.is_enabled !== false && Number.isFinite(Number(rate.fee))).sort((left, right) => Number(left.fee) - Number(right.fee))[0];
      if (!selectedRate) throw new Error("Sendbox returned no available delivery rate.");
      if (selectedRate.currency && String(selectedRate.currency).toUpperCase() !== "NGN") throw new Error("Sendbox returned a non-NGN delivery rate.");
      const fee = Math.round(Number(selectedRate.fee) * 100);
      const providerReference = String(selectedRate.key ?? selectedRate.rate_card_id ?? selectedRate.id ?? "");
      if (!providerReference) throw new Error("Sendbox did not return a quote reference.");
      return {
        providerReference,
        fee,
        currency: "NGN",
        promisedDeliveryWindow: sendboxDeliveryWindow(selectedRate),
        rawPayload: { selectedRate: sanitizeProviderPayload(selectedRate) },
      };
    },
    async createShipment(request) {
      const raw = (request.quote.rawPayload ?? {}) as { selectedRate?: Record<string, unknown> };
      const selectedRate = raw.selectedRate ?? {};
      const data = await api<Record<string, unknown>>("shipping/shipments", {
        ...shipmentPayload(request),
        callback_url: callbackUrl.toString(),
        rate_card_id: selectedRate.rate_card_id ?? request.quote.providerReference,
        service_code: selectedRate.service_code,
      }, sendOnce);
      const statusCode = String(data.status_code ?? (data.status as Record<string, unknown> | undefined)?.code ?? "").toLowerCase();
      if (statusCode === "drafted") throw new Error("Sendbox shipment was drafted instead of booked; confirm the Sendbox wallet and shipment details.");
      if (data.fee !== undefined && Math.round(Number(data.fee) * 100) !== request.quote.fee) throw new Error("Sendbox booking fee does not match the accepted quote.");
      const trackingNumber = String(data.tracking_code ?? data.code ?? data.reference ?? "");
      const providerReference = String(data.id ?? data._id ?? data.pk ?? trackingNumber);
      if (!trackingNumber) throw new Error("Sendbox did not return a tracking code.");
      return {
        providerReference,
        trackingNumber,
        trackingUrl: typeof data.tracking_url === "string" ? data.tracking_url : undefined,
        status: sendboxShipmentStatus(statusCode) ?? "booked",
        quotedFee: request.quote.fee,
        promisedDeliveryWindow: request.quote.promisedDeliveryWindow,
        rawPayload: sanitizeProviderPayload(data),
      };
    },
    verifyWebhook(rawBody, signature) {
      if (!signature) return false;
      if (safeEqual(signature, callbackToken)) return true;
      const supplied = signature.replace(/^sha256=/, "");
      const hex = createHmac("sha256", env.SENDBOX_WEBHOOK_SECRET!).update(rawBody).digest("hex");
      const base64 = createHmac("sha256", env.SENDBOX_WEBHOOK_SECRET!).update(rawBody).digest("base64");
      return safeEqual(supplied, hex) || safeEqual(supplied, base64);
    },
    parseTrackingWebhook(payload) {
      const body = payload as Record<string, unknown>;
      const data = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
      const statusObject = data.status && typeof data.status === "object" ? data.status as Record<string, unknown> : undefined;
      const currentStatus = data.current_status && typeof data.current_status === "object" ? data.current_status as Record<string, unknown> : undefined;
      const rawStatus = data.status_code ?? statusObject?.code ?? currentStatus?.code ?? data.current_status ?? body.status;
      const trackingNumber = String(data.tracking_code ?? data.code ?? data.reference ?? body.tracking_code ?? "");
      const occurredAt = stringValue(data.updated_at) ?? stringValue(data.last_updated) ?? stringValue(data.date_created) ?? stringValue(body.created_at);
      const eventId = String(body.event_id ?? body.id ?? data.event_id ?? `${trackingNumber}:${rawStatus}:${occurredAt ?? ""}`);
      if (!trackingNumber || !eventId) throw new Error("Sendbox callback is missing its event or tracking reference.");
      const status = sendboxShipmentStatus(rawStatus);
      return {
        eventId,
        trackingNumber,
        status,
        ignored: !status,
        description: status ? (stringValue(data.status_message) ?? stringValue(data.description) ?? `Sendbox shipment ${String(rawStatus)}`) : `Unsupported Sendbox status ignored: ${String(rawStatus)}`,
        location: stringValue(data.location) ?? stringValue(data.location_description),
        occurredAt,
        rawPayload: sanitizeProviderPayload(payload),
      };
    },
  };
}

export function createKwikLogisticsProviderFromEnv(env: RuntimeEnv): LogisticsProvider {
  if (env.MOCK_LOGISTICS_PROVIDER) return mockLogisticsProvider;
  if ((env.LOGISTICS_PROVIDER ?? "kwik") !== "kwik" || !env.KWIK_API_BASE_URL || !env.KWIK_CLIENT_ID || !env.KWIK_CLIENT_SECRET || !env.KWIK_WEBHOOK_SECRET) {
    throw new Error("Kwik logistics provider is not configured.");
  }
  const baseUrl = env.KWIK_API_BASE_URL;
  let session: Promise<{ accessToken: string; vendorId: number; userId: number }> | undefined;
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await (path === "create_task_via_vendor" ? sendOnce : fetch)(new URL(path, `${baseUrl}/`), { ...init, headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers }, signal: AbortSignal.timeout(15_000) });
    const payload = (await response.json()) as { status?: number | boolean; message?: string; data?: T };
    if (!response.ok || payload.status === false || payload.status === 100 || payload.status === 101 || payload.status === 404 || !payload.data) {
      throw Object.assign(new Error(payload.message ?? `Kwik request failed (${response.status}).`), { status: response.status });
    }
    return payload.data;
  };
  const login = () => session ??= api<{ access_token: string; vendor_details: { vendor_id: number; user_id: number } }>("vendor_login", { method: "POST", body: JSON.stringify({ domain_name: new URL(baseUrl).hostname, email: env.KWIK_CLIENT_ID, password: env.KWIK_CLIENT_SECRET, api_login: 1 }) }).then((data) => ({ accessToken: requireText(data.access_token, "Kwik access token"), vendorId: data.vendor_details.vendor_id, userId: data.vendor_details.user_id }));
  const taskPoint = (address: LogisticsAddress, orderNumber: string) => ({ address: [address.line1, address.line2, address.landmark, address.deliveryInstructions, address.city, address.state, address.country].filter(Boolean).join(", "), name: address.recipientName, phone: address.phoneNumber, latitude: address.latitude, longitude: address.longitude, time: new Date().toISOString().replace("T", " ").replace(/\.\d{3}Z$/, ""), unique_order_id: orderNumber });

  return {
    name: "kwik",
    async quoteShipment(request) {
      const auth = await login();
      const vehicleData = await api<Array<{ vehicle_id: number }>>(`getVehicle?${new URLSearchParams({ access_token: auth.accessToken, is_vendor: "1", size: "0" })}`);
      const vehicleId = vehicleData[0]?.vehicle_id;
      if (vehicleId === undefined) throw new Error("Kwik returned no available delivery vehicle.");
      const deliveries = JSON.stringify([taskPoint(request.delivery, request.orderNumber)]);
      const pickups = JSON.stringify([taskPoint(request.pickup, request.orderNumber)]);
      const exact = await api<Record<string, unknown>>("send_payment_for_task", { method: "POST", body: JSON.stringify({ access_token: auth.accessToken, vendor_id: auth.vendorId, user_id: auth.userId, domain_name: new URL(baseUrl).hostname, form_id: 2, payment_method: 131072, is_multiple_tasks: 1, has_pickup: 1, has_delivery: 1, timezone: "+60", auto_assignment: 0, layout_type: 0, is_cod_job: 0, is_loader_required: 0, is_schedule_task: 0, vehicle_id: vehicleId, deliveries, pickups }) });
      const feeNaira = Number(exact.per_task_cost ?? exact.total_service_charge ?? exact.amount);
      if (!Number.isFinite(feeNaira) || feeNaira < 0) throw new Error("Kwik returned an invalid quote amount.");
      const breakdown = await api<Record<string, unknown>>("get_bill_breakdown", { method: "POST", body: JSON.stringify({ access_token: auth.accessToken, amount: String(feeNaira), promo_value: 0, total_service_charge: exact.total_service_charge ?? feeNaira, vehicle_id: exact.vehicle_id ?? vehicleId, delivery_charge_by_buyer: 2, is_cod_job: exact.is_cod_job ?? 0, parcel_amount: exact.parcel_amount ?? 0, is_loader_required: exact.is_loader_required ?? 0 }) });
      return { providerReference: String(exact.quote_id ?? exact.unique_order_id ?? `${request.orderNumber}:${Date.now()}`), fee: Math.round(feeNaira * 100), currency: "NGN", promisedDeliveryWindow: String(exact.delivery_window ?? exact.estimated_delivery_time ?? "Same-day delivery"), rawPayload: { exact: sanitizeProviderPayload(exact), breakdown: sanitizeProviderPayload(breakdown) } };
    },
    async createShipment(request) {
      const auth = await login();
      const raw = (request.quote.rawPayload ?? {}) as { exact?: Record<string, unknown>; breakdown?: Record<string, unknown> };
      const exact = raw.exact ?? {};
      const breakdown = raw.breakdown ?? {};
      const bookingReference = request.idempotencyKey ?? request.orderNumber;
      const data = await api<Record<string, unknown>>("create_task_via_vendor", { method: "POST", body: JSON.stringify({ access_token: auth.accessToken, vendor_id: auth.vendorId, domain_name: new URL(baseUrl).hostname, timezone: "+60", payment_method: 131072, amount: String(request.quote.fee / 100), is_multiple_tasks: 1, has_pickup: 1, has_delivery: 1, auto_assignment: 0, layout_type: 0, is_cod_job: exact.is_cod_job ?? 0, is_loader_required: exact.is_loader_required ?? 0, vehicle_id: exact.vehicle_id, total_no_of_tasks: String(exact.total_no_of_tasks ?? 1), total_service_charge: exact.total_service_charge ?? request.quote.fee / 100, parcel_amount: exact.parcel_amount ?? 0, delivery_charge_by_buyer: breakdown.delivery_charge_by_buyer ?? 2, delivery_charge: breakdown.DELIVERY_CHARGE ?? 0, collect_on_delivery: breakdown.COLLECT_ON_DELIVERY ?? 0, surge_cost: breakdown.SURGE_PRICING ?? 0, surge_type: breakdown.SURGE_TYPE ?? 0, cash_handling_charges: breakdown.CASH_HANDLING_CHARGE ?? 0, cash_handling_percentage: breakdown.CASH_HANDLING_PERCENTAGE ?? 0, net_processed_amount: breakdown.NET_CASH_PROCEEDS ?? 0, kwister_cash_handling_charge: breakdown.KWISTER_CASH_HANDLING_CHARGE ?? "0", deliveries: JSON.stringify([taskPoint(request.delivery, bookingReference)]), pickups: JSON.stringify([taskPoint(request.pickup, bookingReference)]), unique_order_id: bookingReference }) });
      const trackingNumber = String(data.unique_order_id ?? data.job_id ?? data.task_id ?? "");
      if (!trackingNumber) throw new Error("Kwik did not return a tracking reference.");
      return { providerReference: String(data.job_id ?? data.task_id ?? trackingNumber), trackingNumber, trackingUrl: typeof data.tracking_url === "string" ? data.tracking_url : undefined, status: "booked", quotedFee: request.quote.fee, promisedDeliveryWindow: request.quote.promisedDeliveryWindow, rawPayload: sanitizeProviderPayload(data) };
    },
    verifyWebhook(rawBody, signature) {
      if (!signature) return false;
      const expected = createHmac("sha256", env.KWIK_WEBHOOK_SECRET!).update(rawBody).digest("hex");
      const supplied = signature.replace(/^sha256=/, "");
      return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    },
    parseTrackingWebhook(payload) {
      const body = payload as Record<string, unknown>;
      const data = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
      const trackingNumber = String(data.unique_order_id ?? data.tracking_number ?? data.job_id ?? "");
      const eventId = String(body.id ?? body.event_id ?? data.event_id ?? `${trackingNumber}:${body.status ?? data.status}:${body.created_at ?? data.updated_at ?? ""}`);
      if (!trackingNumber || !eventId) throw new Error("Kwik webhook is missing its event or tracking reference.");
      const rawStatus = data.job_status ?? data.status ?? body.status;
      const status = kwikShipmentStatus(rawStatus);
      return { eventId, trackingNumber, status, ignored: !status, description: status ? String(data.description ?? data.message ?? body.event ?? "Kwik delivery status updated") : `Unsupported Kwik status ignored: ${rawStatus}`, location: typeof data.location === "string" ? data.location : undefined, occurredAt: typeof body.created_at === "string" ? body.created_at : typeof data.updated_at === "string" ? data.updated_at : undefined, rawPayload: sanitizeProviderPayload(payload) };
    },
  };
}

const SHIPMENT_STATUS_TRANSITIONS: Record<ShipmentStatus, ShipmentStatus[]> = {
  quote_requested: ["quoted", "failed"],
  quoted: ["booked", "failed"],
  booked: ["pickup_scheduled", "picked_up", "in_transit", "delivered", "failed", "returned"],
  pickup_scheduled: ["picked_up", "in_transit", "delivered", "failed", "returned"],
  picked_up: ["in_transit", "delivered", "failed", "returned"],
  in_transit: ["delivered", "failed", "returned"],
  delivered: [],
  failed: [],
  returned: [],
};

const ORDER_STATUS_FOR_SHIPMENT: Partial<Record<ShipmentStatus, OrderStatus>> = {
  picked_up: "dispatched",
  in_transit: "in_transit",
  delivered: "delivered",
};

const ORDER_STATUS_RANK: Partial<Record<OrderStatus, number>> = {
  paid: 1,
  accepted: 2,
  preparing: 3,
  ready_for_dispatch: 4,
  dispatched: 5,
  in_transit: 6,
  delivered: 7,
  completed: 8,
};

async function syncOrderWithShipmentStatus(
  db: AppDatabase,
  beforeOrder: OrderRecord,
  shipment: ShipmentRecord,
  shipmentStatus: ShipmentStatus,
  actor: AuditActor,
): Promise<OrderRecord> {
  const target = ORDER_STATUS_FOR_SHIPMENT[shipmentStatus];

  if (!target) {
    return beforeOrder;
  }

  return await updateOrderForShipment(db, beforeOrder, shipment, target, actor);
}

async function updateOrderForShipment(db: AppDatabase, beforeOrder: OrderRecord, shipment: ShipmentRecord, targetStatus: OrderStatus, actor: AuditActor): Promise<OrderRecord> {
  // The money can go back while the courier is asked or on its way. Tracking goes on, and the order keeps the status that the payment gave it.
  const currentRank = ["refund_requested", "disputed", "refunded"].includes(beforeOrder.status) ? Infinity : ORDER_STATUS_RANK[beforeOrder.status];
  const targetRank = ORDER_STATUS_RANK[targetStatus];

  if (currentRank === undefined || targetRank === undefined) {
    throw new Error(`Cannot update shipment state for order in ${beforeOrder.status} status.`);
  }

  if (currentRank >= targetRank) {
    if (beforeOrder.shipmentId === shipment.id) {
      return beforeOrder;
    }

    await db.execute("UPDATE orders SET shipment_id = $1, updated_at = $2 WHERE id = $3", [shipment.id, new Date().toISOString(), beforeOrder.id]);
    const afterOrder = await getOrder(db, beforeOrder.id);

    await insertAuditLogAsync(db, {
      actor,
      action: "order.shipment_linked",
      entityType: "order",
      entityId: beforeOrder.id,
      before: beforeOrder,
      after: afterOrder,
    });
    return afterOrder;
  }

  await db.execute("UPDATE orders SET status = $1, shipment_id = $2, updated_at = $3 WHERE id = $4", [targetStatus, shipment.id, new Date().toISOString(), beforeOrder.id]);
  const afterOrder = await getOrder(db, beforeOrder.id);

  await insertAuditLogAsync(db, {
    actor,
    action: "order.status_changed",
    entityType: "order",
    entityId: beforeOrder.id,
    before: beforeOrder,
    after: afterOrder,
  });
  return afterOrder;
}

async function shipmentByTrackingNumber(db: AppDatabase, provider: LogisticsProviderName, trackingNumber: string): Promise<ShipmentRecord> {
  const row = await db.queryOne<ShipmentRow>("SELECT * FROM shipments WHERE provider = $1 AND tracking_number = $2", [provider, trackingNumber]);

  if (!row) {
    throw new Error(`Shipment not found for tracking number: ${trackingNumber}`);
  }

  return mapShipment(row);
}

async function getTrackingEvent(db: AppDatabase, id: string): Promise<TrackingEventRecord> {
  const row = await db.queryOne<TrackingEventRow>("SELECT * FROM tracking_events WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Tracking event not found: ${id}`);
  }

  return mapTrackingEvent(row);
}

function mapShipment(row: ShipmentRow): ShipmentRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    provider: row.provider,
    status: row.status,
    pickupAddressId: row.pickup_address_id,
    deliveryAddressId: row.delivery_address_id,
    trackingNumber: row.tracking_number,
    trackingUrl: row.tracking_url ?? undefined,
    quotedFee: row.quoted_fee,
    promisedDeliveryWindow: row.promised_delivery_window,
    providerReference: row.provider_reference,
    providerPayload: row.provider_payload ? (JSON.parse(row.provider_payload) as unknown) : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTrackingEvent(row: TrackingEventRow): TrackingEventRecord {
  return {
    id: row.id,
    shipmentId: row.shipment_id,
    status: row.status,
    description: row.description,
    location: row.location ?? undefined,
    occurredAt: row.occurred_at,
    rawPayload: JSON.parse(row.raw_payload) as unknown,
    createdAt: row.created_at,
  };
}

function assertShippableOrder(order: OrderRecord): void {
  if (!["paid", "accepted", "preparing", "ready_for_dispatch"].includes(order.status)) {
    throw new Error(`Cannot create shipment for order in ${order.status} status.`);
  }
}

async function getLogisticsAddress(db: AppDatabase, addressId: string): Promise<LogisticsAddress> {
  const row = await db.queryOne<{ id: string; recipient_name: string; phone_number: string; line_1: string; line_2: string | null; city: string; state: string; country: string; landmark: string | null; latitude: number | null; longitude: number | null; delivery_instructions: string | null; preferred_delivery_window: string | null }>("SELECT * FROM addresses WHERE id = $1", [addressId]);
  if (!row) throw new Error(`Address not found: ${addressId}`);
  return { id: row.id, recipientName: row.recipient_name, phoneNumber: row.phone_number, line1: row.line_1, line2: row.line_2 ?? undefined, city: row.city, state: row.state, country: row.country, landmark: row.landmark ?? undefined, latitude: row.latitude ?? undefined, longitude: row.longitude ?? undefined, deliveryInstructions: row.delivery_instructions ?? undefined, preferredDeliveryWindow: row.preferred_delivery_window ?? undefined };
}

async function shipmentWeightKg(db: AppDatabase, order: OrderRecord, requireCatalogueWeight = false): Promise<number> {
  const rows = await db.query<{ quantity: number; weight_kg: number | null }>(
    `SELECT order_items.quantity, product_variants.weight_kg
     FROM order_items
     JOIN product_variants ON product_variants.id = order_items.product_variant_id
     WHERE order_items.order_id = $1`,
    [order.id],
  );
  if (requireCatalogueWeight && rows.some((row) => row.weight_kg === null)) {
    throw new Error("Sendbox booking requires a catalogue weight for every ordered variant.");
  }
  const weight = rows.reduce((total, row) => total + row.quantity * (row.weight_kg ?? 1), 0);
  return Math.max(0.1, Math.round(weight * 1000) / 1000);
}

async function pendingItemsWeightKg(
  db: AppDatabase,
  items: Array<{ productVariantId: string; quantity: number }>,
  requireCatalogueWeight: boolean,
): Promise<number> {
  let total = 0;
  for (const item of items) {
    const row = await db.queryOne<{ weight_kg: number | null }>("SELECT weight_kg FROM product_variants WHERE id = $1", [item.productVariantId]);
    if (!row) throw new Error("A product variant is no longer available for a delivery quote.");
    if (requireCatalogueWeight && row.weight_kg === null) throw new Error("Delivery quoting requires the seller to add every product's weight.");
    total += item.quantity * (row.weight_kg ?? 1);
  }
  return Math.max(0.1, Math.round(total * 1000) / 1000);
}

function deliveryServiceName(provider: LogisticsProviderName, quote: LogisticsQuote): string {
  const raw = quote.rawPayload && typeof quote.rawPayload === "object" ? quote.rawPayload as Record<string, unknown> : {};
  const selectedRate = raw.selectedRate && typeof raw.selectedRate === "object" ? raw.selectedRate as Record<string, unknown> : {};
  const supplied = stringValue(selectedRate.service_name) ?? stringValue(selectedRate.service_code) ?? stringValue(raw.service_name) ?? stringValue(raw.service_code);
  if (supplied) return supplied;
  if (provider === "kwik") return "Kwik delivery";
  if (provider === "sendbox") return "Sendbox delivery";
  return "Standard delivery";
}

function mapShipmentQuote(row: ShipmentQuoteRow): ShipmentQuoteRecord {
  return { id: row.id, orderId: row.order_id, provider: row.provider, providerReference: row.provider_reference, fee: row.fee, currency: row.currency, promisedDeliveryWindow: row.promised_delivery_window, pickupAddressId: row.pickup_address_id, deliveryAddressId: row.delivery_address_id, rawPayload: row.provider_payload ? JSON.parse(row.provider_payload) : undefined, status: row.status, expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at };
}

function kwikShipmentStatus(value: unknown): ShipmentStatus | undefined {
  const normalized = String(value).trim().toLowerCase().replaceAll(" ", "_");
  const mapped: Record<string, ShipmentStatus> = { "0": "pickup_scheduled", "1": "picked_up", "2": "delivered", "3": "failed", "4": "pickup_scheduled", "6": "booked", "7": "pickup_scheduled", "8": "failed", "9": "failed", "10": "failed", upcoming: "pickup_scheduled", started: "picked_up", ended: "delivered", failed: "failed", arrived: "pickup_scheduled", unassigned: "booked", accepted: "pickup_scheduled", decline: "failed", cancelled: "failed", canceled: "failed", deleted: "failed", booked: "booked", picked_up: "picked_up", in_transit: "in_transit", out_for_delivery: "in_transit", delivered: "delivered", returned: "returned" };
  return mapped[normalized];
}

function sendboxShipmentStatus(value: unknown): ShipmentStatus | undefined {
  const normalized = String(value).trim().toLowerCase().replaceAll(" ", "_");
  const mapped: Record<string, ShipmentStatus> = {
    drafted: "quoted",
    pending: "booked",
    processing: "in_transit",
    pickup_started: "picked_up",
    pickup_completed: "picked_up",
    in_delivery: "in_transit",
    in_transit: "in_transit",
    completed: "delivered",
    delivered: "delivered",
    deliverd: "delivered",
    failed: "failed",
    cancelled: "failed",
    canceled: "failed",
    returned: "returned",
    returning: "returned",
  };
  return mapped[normalized];
}

function sendboxDeliveryWindow(rate: Record<string, unknown>): string {
  return stringValue(rate.delivery_eta_string)
    ?? stringValue(rate.delivery_window)
    ?? stringValue(rate.sla_description)
    ?? "Delivery estimate supplied after booking";
}

function sendboxError(payload: Record<string, unknown>): string | undefined {
  return stringValue(payload.message) ?? stringValue(payload.error) ?? stringValue(payload.detail);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeEqual(left: string, right: string): boolean {
  return left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function sanitizeProviderPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeProviderPayload);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !/(token|secret|password|authorization|callback_url)/i.test(key)).map(([key, item]) => [key, sanitizeProviderPayload(item)]));
}

function assertLogisticsProviderName(provider: string): asserts provider is LogisticsProviderName {
  if (!isLogisticsProviderName(provider)) {
    throw new Error(`Invalid logistics provider: ${provider}`);
  }
}

function assertShipmentStatus(status: string): asserts status is ShipmentStatus {
  if (!isShipmentStatus(status)) {
    throw new Error(`Invalid shipment status: ${status}`);
  }
}

function assertCurrency(currency: string): asserts currency is Currency {
  if (!isCurrency(currency)) {
    throw new Error(`Unsupported currency: ${currency}`);
  }
}

function assertMinorUnits(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer minor-unit value.`);
  }
}

export function validateLogisticsQuote(quote: LogisticsQuote): LogisticsQuote {
  assertCurrency(quote.currency);
  assertMinorUnits(quote.fee, "Shipment quote fee");
  requireText(quote.providerReference, "Provider quote reference");
  requireText(quote.promisedDeliveryWindow, "Promised delivery window");
  return quote;
}

function validateLogisticsBooking(booking: LogisticsShipmentBooking): LogisticsShipmentBooking {
  assertShipmentStatus(booking.status);
  assertMinorUnits(booking.quotedFee, "Shipment quoted fee");
  requireText(booking.providerReference, "Provider shipment reference");
  requireText(booking.trackingNumber, "Tracking number");
  requireText(booking.promisedDeliveryWindow, "Promised delivery window");
  return booking;
}

function requireText(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
