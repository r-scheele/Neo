import type { MerchantRecord, UserRecord } from "./commerce";
import { assertStagingCommerceWrite } from "./staging-writes";
import type { RuntimeEnv } from "../shared/env";
import type { AppDatabase } from "../shared/db";
import type { DeliveryMode } from "../shared/durable-queue";
import { isPaymentReserved } from "../shared/finance/ledger";
import { hasUnreadAdjustment, paymentForOrder } from "../shared/payments";
import type { OrderRecord } from "./orders";
import { getOrder, lockOrder, transitionOrderStatus } from "./orders";
import { confirmShipmentQuote, latestPendingShipmentQuote, queueShipmentBooking, queueRetryableShipmentQuote, requestShipmentQuote, shipmentForOrder, type LogisticsProvider, type ShipmentQuoteRecord, type ShipmentRecord } from "../shared/shipments";

export type SellerOrderActionIntent = "confirm_stock" | "mark_preparing" | "mark_ready" | "request_dispatch" | "confirm_dispatch" | "complete_order";

export function nextSellerOrderAction(order: OrderRecord, quote?: ShipmentQuoteRecord): { intent: SellerOrderActionIntent; label: string } | undefined {
  if (order.status === "paid") {
    return { intent: "confirm_stock", label: "Accept order" };
  }

  if (order.status === "accepted") {
    return { intent: "mark_preparing", label: "Mark preparing" };
  }

  if (order.status === "preparing") {
    return { intent: "mark_ready", label: "Mark ready" };
  }

  if (order.status === "ready_for_dispatch" && !order.shipmentId) {
    if (quote?.status === "accepted") return undefined;
    if (quote?.status === "pending" && new Date(quote.expiresAt).getTime() > Date.now()) return { intent: "confirm_dispatch", label: "Confirm dispatch" };
    return { intent: "request_dispatch", label: "Request dispatch" };
  }

  if (order.status === "delivered") return { intent: "complete_order", label: "Complete order" };

  return undefined;
}

export function sellerOrderNoActionCopy(order: OrderRecord): string {
  if (["awaiting_payment", "payment_pending"].includes(order.status)) {
    return "Waiting for buyer payment confirmation.";
  }

  if (order.status === "ready_for_dispatch" && order.shipmentId) {
    return "Dispatch has been requested.";
  }

  if (["dispatched", "in_transit"].includes(order.status)) {
    return "Courier delivery is in progress.";
  }

  if (order.status === "delivered") {
    return "Delivered. Watch for buyer support or return cases.";
  }

  return "No seller action is available for this status.";
}

/** The step changed nothing, so the seller can take it again when the payment is free. */
export class PaymentOnHoldError extends Error {}

/** A chargeback can open, or take the rest of the payment, while the seller goes on with the order. Neo may also not have processed it yet. */
async function assertPaymentIsFree(db: AppDatabase, orderId: string): Promise<void> {
  const payment = await paymentForOrder(db, orderId);
  if (payment && (payment.status === "refunded" || await hasUnreadAdjustment(db, payment) || await isPaymentReserved(db, payment.id))) {
    throw new PaymentOnHoldError("The payment for this order went back or is on hold, so this order cannot go on. Contact Neo support before you send anything.");
  }
}

export async function applySellerOrderAction(
  db: AppDatabase,
  input: {
    merchant: MerchantRecord;
    user: UserRecord;
    order: OrderRecord;
    intent: SellerOrderActionIntent;
    stagingCommerceEnv?: RuntimeEnv;
    logisticsProvider?: LogisticsProvider;
    logisticsDeliveryMode?: DeliveryMode;
    traceId?: string;
  },
): Promise<{ order: OrderRecord; quote?: ShipmentQuoteRecord; shipment?: ShipmentRecord }> {
  if (input.order.merchantId !== input.merchant.id) {
    throw new Error("Order is not linked to this seller.");
  }

  await assertStagingCommerceWrite(db, input.stagingCommerceEnv, input.user.phoneNumber);
  await assertPaymentIsFree(db, input.order.id);
  const actor = { actorType: "user" as const, actorId: input.user.id };
  // A chargeback changes the order row when it opens, so with this lock none opens between the check and the new status.
  const moveTo = async (status: OrderRecord["status"]) => ({ order: await db.transaction(async (transaction) => {
    await lockOrder(transaction, input.order.id);
    await assertPaymentIsFree(transaction, input.order.id);
    return await transitionOrderStatus(transaction, input.order.id, status, actor);
  }) });

  if (input.intent === "confirm_stock") {
    return await moveTo("accepted");
  }

  if (input.intent === "mark_preparing") {
    return await moveTo("preparing");
  }

  if (input.intent === "mark_ready") {
    return await moveTo("ready_for_dispatch");
  }
  if (input.intent === "complete_order") {
    return await moveTo("completed");
  }

  if (input.order.status !== "ready_for_dispatch") {
    throw new Error("Mark the order ready before requesting dispatch.");
  }

  if (!input.merchant.pickupAddressId && !input.order.deliveryAddressId) {
    throw new Error("Add a merchant pickup address and ask the buyer to confirm the delivery address before requesting dispatch.");
  }

  if (!input.merchant.pickupAddressId) {
    throw new Error("Add a merchant pickup address before requesting dispatch.");
  }

  if (!input.order.deliveryAddressId) {
    throw new Error("Delivery address is missing for this order. Ask the buyer to complete web checkout or confirm the address in WhatsApp.");
  }

  const pendingQuote = await latestPendingShipmentQuote(db, input.order.id);
  if (input.intent === "confirm_dispatch") {
    if (!pendingQuote) throw new Error("Request a fresh dispatch quote first.");
    if (input.stagingCommerceEnv?.APP_ENV === "staging" || input.logisticsDeliveryMode === "outbox") {
      if (!input.logisticsProvider) throw new Error("A configured logistics provider is required for queued dispatch.");
      await queueShipmentBooking(db, {
        quoteId: pendingQuote.id,
        orderId: input.order.id,
        provider: input.logisticsProvider,
        actor,
        traceId: input.traceId ?? `seller-order:${input.order.id}`,
      });
      return { order: await getOrder(db, input.order.id) };
    }
    const shipment = await (input.logisticsProvider
      ? await confirmShipmentQuote(db, { quoteId: pendingQuote.id, orderId: input.order.id, provider: input.logisticsProvider, actor })
      : await confirmShipmentQuote(db, { quoteId: pendingQuote.id, orderId: input.order.id, actor }));
    return { order: await getOrder(db, input.order.id), shipment: await shipmentForOrder(db, input.order.id) ?? shipment };
  }

  if (input.stagingCommerceEnv?.APP_ENV === "staging") {
    if (!input.logisticsProvider) throw new Error("A configured logistics provider is required for queued dispatch.");
    await queueRetryableShipmentQuote(db, {
      orderId: input.order.id, pickupAddressId: input.merchant.pickupAddressId,
      deliveryAddressId: input.order.deliveryAddressId, provider: input.logisticsProvider,
      actor, traceId: input.traceId ?? `seller-order:${input.order.id}`,
    });
    return { order: await getOrder(db, input.order.id) };
  }

  const quote = await (input.logisticsProvider
    ? await requestShipmentQuote(db, { orderId: input.order.id, pickupAddressId: input.merchant.pickupAddressId, deliveryAddressId: input.order.deliveryAddressId, provider: input.logisticsProvider, actor })
    : await requestShipmentQuote(db, { orderId: input.order.id, pickupAddressId: input.merchant.pickupAddressId, deliveryAddressId: input.order.deliveryAddressId, actor }));

  return {
    order: await getOrder(db, input.order.id),
    quote,
  };
}
