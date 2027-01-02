import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "../shared/audit";
import { getProductVariant, lockVariantStock, releaseReservedInventory, reserveInventory } from "./catalog";
import type { AppDatabase } from "../shared/db";
import {
  type CartStatus,
  type Currency,
  type OrderStatus,
  type PaymentStatus,
  type SourceChannel,
  DEFAULT_CURRENCY,
  createOrderReference,
  isCartStatus,
  isCurrency,
  isOrderStatus,
  isSourceChannel,
} from "../shared/domain";

type CartRow = {
  id: string;
  buyer_id: string;
  merchant_id: string;
  status: CartStatus;
  source_channel: SourceChannel;
  version: number;
  subtotal: number;
  currency: Currency;
  created_at: string;
  updated_at: string;
};

type CartItemRow = {
  id: string;
  cart_id: string;
  product_id: string;
  product_variant_id: string;
  title_snapshot: string;
  unit_price: number;
  quantity: number;
  currency: Currency;
  created_at: string;
  updated_at: string;
};

type OrderRow = {
  id: string;
  order_number: string;
  buyer_id: string;
  merchant_id: string;
  store_id: string;
  cart_id: string | null;
  status: OrderStatus;
  subtotal: number;
  delivery_fee: number;
  service_fee: number;
  discount: number;
  total: number;
  currency: Currency;
  payment_id: string | null;
  shipment_id: string | null;
  attribution_id: string | null;
  delivery_address_id: string | null;
  created_at: string;
  updated_at: string;
};

type OrderItemRow = {
  id: string;
  order_id: string;
  product_id: string;
  product_variant_id: string;
  title_snapshot: string;
  price_snapshot: number;
  quantity: number;
  image_snapshot: string | null;
  return_eligible: number;
  created_at: string;
};

type SaleVariantRow = {
  product_id: string;
  product_title: string;
  images_json: string;
  product_status: string;
  store_id: string;
  merchant_id: string;
  variant_id: string;
  variant_status: string;
  price: number;
  currency: Currency;
};

export type CartRecord = {
  id: string;
  buyerId: string;
  merchantId: string;
  status: CartStatus;
  sourceChannel: SourceChannel;
  version: number;
  subtotal: number;
  currency: Currency;
  items: CartItemRecord[];
  createdAt: string;
  updatedAt: string;
};

export type CartItemRecord = {
  id: string;
  cartId: string;
  productId: string;
  productVariantId: string;
  titleSnapshot: string;
  unitPrice: number;
  quantity: number;
  currency: Currency;
  createdAt: string;
  updatedAt: string;
};

export type OrderItemRecord = {
  id: string;
  orderId: string;
  productId: string;
  productVariantId: string;
  titleSnapshot: string;
  priceSnapshot: number;
  quantity: number;
  imageSnapshot?: string;
  returnEligible: boolean;
  createdAt: string;
};

export type OrderRecord = {
  id: string;
  orderNumber: string;
  buyerId: string;
  merchantId: string;
  storeId: string;
  cartId?: string;
  status: OrderStatus;
  subtotal: number;
  deliveryFee: number;
  serviceFee: number;
  discount: number;
  total: number;
  currency: Currency;
  paymentId?: string;
  shipmentId?: string;
  attributionId?: string;
  deliveryAddressId?: string;
  createdAt: string;
  updatedAt: string;
  items: OrderItemRecord[];
};

export function orderDisplayName(order: Pick<OrderRecord, "items">): string {
  const firstItem = order.items[0]?.titleSnapshot?.trim() || "Your order";
  return order.items.length > 1 ? `${firstItem} +${order.items.length - 1} more` : firstItem;
}

export type OrderPaymentSnapshot = { id: string; status: PaymentStatus };

type LinkedPayoutRow = { id: string; payment_id: string | null; status: string };
type LinkedPayoutTransferRow = {
  id: string;
  payout_id: string;
  status: "queued" | "processing" | "reconciling" | "paid" | "failed" | "cancelled";
  outbox_command_id: string | null;
  provider_reference: string | null;
  started_at: string | null;
  outbox_status: "pending" | "processing" | "retry" | "reconciling" | "completed" | "dead_letter" | "cancelled" | null;
  outbox_attempts: number | null;
  outbox_provider_reference: string | null;
  outbox_response_json: string | null;
  outbox_reconciliation_status: "none" | "pending" | "succeeded" | "failed" | null;
  outbox_lease_owner: string | null;
};

export type BuyerOrderRemedyEligibility =
  | { eligible: true; order: OrderRecord; payment?: OrderPaymentSnapshot }
  | { eligible: false; order: OrderRecord; payment?: OrderPaymentSnapshot; reason: string };

export class BuyerOrderRemedyError extends Error {
  constructor(readonly code: "wrong_buyer" | "state_changed" | "not_eligible", message: string) {
    super(message);
    this.name = "BuyerOrderRemedyError";
  }
}

export async function createCart(
  db: AppDatabase,
  input: {
    buyerId: string;
    merchantId: string;
    sourceChannel?: SourceChannel;
  },
): Promise<CartRecord> {
  const now = new Date().toISOString();
  const id = randomUUID();
  const sourceChannel = input.sourceChannel ?? "whatsapp";

  assertSourceChannel(sourceChannel);

  await db.execute(
    `INSERT INTO carts (id, buyer_id, merchant_id, status, source_channel, created_at, updated_at)
     VALUES ($1, $2, $3, 'active', $4, $5, $6)`,
    [id, input.buyerId, input.merchantId, sourceChannel, now, now],
  );

  return await getCart(db, id);
}

export async function getCart(db: AppDatabase, id: string): Promise<CartRecord> {
  const row = await db.queryOne<CartRow>("SELECT * FROM carts WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Cart not found: ${id}`);
  }

  return mapCart(row, await cartItems(db, id));
}

export async function getBuyerCart(db: AppDatabase, id: string, buyerId: string): Promise<CartRecord | undefined> {
  const row = await db.queryOne<CartRow>("SELECT * FROM carts WHERE id = $1 AND buyer_id = $2", [id, buyerId]);
  if (!row) return undefined;
  return mapCart(row, await cartItems(db, id));
}

export async function replaceActiveBuyerCart(
  db: AppDatabase,
  input: {
    buyerId: string;
    merchantId: string;
    sourceChannel?: SourceChannel;
    items: Array<{ productVariantId: string; quantity: number }>;
  },
): Promise<CartRecord> {
  if (input.items.length === 0) throw new Error("Cart must include at least one item.");
  const sourceChannel = input.sourceChannel ?? "whatsapp";
  assertSourceChannel(sourceChannel);
  const quantities = new Map<string, number>();
  for (const item of input.items) {
    assertPositiveQuantity(item.quantity, "Cart item quantity");
    quantities.set(item.productVariantId, (quantities.get(item.productVariantId) ?? 0) + item.quantity);
  }

  const sales: Array<SaleVariantRow & { quantity: number }> = [];
  for (const [variantId, quantity] of quantities) {
    const sale = await saleVariant(db, variantId);
    if (sale.merchant_id !== input.merchantId) throw new Error("Every cart item must belong to the selected merchant.");
    if (sale.product_status !== "published" || sale.variant_status !== "active") throw new Error("Cart items must be published and active.");
    const inventory = await getProductVariant(db, variantId);
    if (inventory.availableForSale < quantity) throw new Error("The requested cart quantity is no longer in stock.");
    sales.push({ ...sale, quantity });
  }
  if (new Set(sales.map((sale) => sale.currency)).size !== 1) throw new Error("Every cart item must use the same currency.");

  return await db.withAdvisoryLock(cartLockKey({ buyerId: input.buyerId, merchantId: input.merchantId, sourceChannel }), async () => await db.transaction(async (transaction) => {
    const existingRow = await transaction.queryOne<CartRow>(
      "SELECT * FROM carts WHERE buyer_id = $1 AND merchant_id = $2 AND source_channel = $3 AND status = 'active' ORDER BY created_at DESC, id DESC LIMIT 1",
      [input.buyerId, input.merchantId, sourceChannel],
    );
    const now = new Date().toISOString();
    const cartId = existingRow?.id ?? randomUUID();
    const existingItems = existingRow ? await cartItems(transaction, cartId) : [];
    const nextComparable = sales
      .map((sale) => ({ productVariantId: sale.variant_id, quantity: sale.quantity, unitPrice: sale.price }))
      .sort((left, right) => left.productVariantId.localeCompare(right.productVariantId));
    const currentComparable = existingItems
      .map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity, unitPrice: item.unitPrice }))
      .sort((left, right) => left.productVariantId.localeCompare(right.productVariantId));
    if (existingRow && JSON.stringify(currentComparable) === JSON.stringify(nextComparable)) return mapCart(existingRow, existingItems);

    const subtotal = sales.reduce((sum, sale) => sum + sale.price * sale.quantity, 0);
    const currency = sales[0]!.currency;
    if (!existingRow) {
      await transaction.execute(
        `INSERT INTO carts (id, buyer_id, merchant_id, status, source_channel, version, subtotal, currency, created_at, updated_at)
         VALUES ($1, $2, $3, 'active', $4, 1, $5, $6, $7, $8)`,
        [cartId, input.buyerId, input.merchantId, sourceChannel, subtotal, currency, now, now],
      );
    } else {
      await transaction.execute(
        "UPDATE carts SET version = version + 1, subtotal = $1, currency = $2, updated_at = $3 WHERE id = $4",
        [subtotal, currency, now, cartId],
      );
      await transaction.execute("DELETE FROM cart_items WHERE cart_id = $1", [cartId]);
    }
    for (const sale of sales) {
      await transaction.execute(
        `INSERT INTO cart_items (id, cart_id, product_id, product_variant_id, title_snapshot, unit_price, quantity, currency, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [randomUUID(), cartId, sale.product_id, sale.variant_id, sale.product_title, sale.price, sale.quantity, sale.currency, now, now],
      );
    }
    const cart = await getCart(transaction, cartId);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.buyerId },
      action: existingRow ? "cart.updated" : "cart.created",
      entityType: "cart",
      entityId: cartId,
      before: existingRow ? mapCart(existingRow, existingItems) : null,
      after: cart,
    });
    return cart;
  }));
}

export async function createOrderFromVariant(
  db: AppDatabase,
  input: {
    buyerId: string;
    merchantId: string;
    storeId: string;
    productVariantId: string;
    quantity: number;
    cartId?: string;
    deliveryAddressId?: string;
    deliveryFee?: number;
    serviceFee?: number;
    discount?: number;
    actor: AuditActor;
  },
): Promise<OrderRecord> {
  assertPositiveQuantity(input.quantity, "Order quantity");

  const sale = await saleVariant(db, input.productVariantId);
  await assertNeoNativeOrderVariant(db, sale.variant_id);

  if (sale.store_id !== input.storeId) {
    throw new Error("Product variant does not belong to the selected store.");
  }

  if (sale.merchant_id !== input.merchantId) {
    throw new Error("Product variant does not belong to the selected merchant.");
  }

  const totals = calculateOrderTotals({
    items: [{ price: sale.price, quantity: input.quantity }],
    deliveryFee: input.deliveryFee ?? 0,
    serviceFee: input.serviceFee ?? 0,
    discount: input.discount ?? 0,
  });
  const now = new Date().toISOString();
  const orderId = randomUUID();
  const orderNumber = createOrderReference();

  return await db.transaction(async (transaction) => {
    await transaction.execute(
      `INSERT INTO orders (
        id, order_number, buyer_id, merchant_id, store_id, cart_id, status,
        subtotal, delivery_fee, service_fee, discount, total, currency,
        payment_id, shipment_id, attribution_id, delivery_address_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'awaiting_payment', $7, $8, $9, $10, $11, $12, NULL, NULL, NULL, $13, $14, $15)`,
      [
        orderId,
        orderNumber,
        input.buyerId,
        input.merchantId,
        input.storeId,
        input.cartId ?? null,
        totals.subtotal,
        totals.deliveryFee,
        totals.serviceFee,
        totals.discount,
        totals.total,
        sale.currency,
        input.deliveryAddressId ?? null,
        now,
        now,
      ],
    );

    await transaction.execute(
      `INSERT INTO order_items (
        id, order_id, product_id, product_variant_id, title_snapshot, price_snapshot, quantity, image_snapshot, return_eligible, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
      [randomUUID(), orderId, sale.product_id, sale.variant_id, sale.product_title, sale.price, input.quantity, firstImage(sale.images_json), now],
    );

    await reserveInventory(transaction, sale.variant_id, input.quantity, orderId);

    if (input.cartId) {
      await updateCartStatus(transaction, input.cartId, "converted");
    }

    const order = await getOrder(transaction, orderId);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "order.created",
      entityType: "order",
      entityId: orderId,
      before: null,
      after: order,
    });
    return order;
  });
}

/** Taken before the stock rows wherever both are locked. */
export function cartLockKey(cart: Pick<CartRecord, "buyerId" | "merchantId" | "sourceChannel">): string {
  return `cart:${cart.buyerId}:${cart.merchantId}:${cart.sourceChannel}`;
}

export async function createOrderFromCart(
  db: AppDatabase,
  input: {
    buyerId: string;
    cartId: string;
    expectedCartVersion: number;
    deliveryAddressId?: string;
    deliveryFee?: number;
    serviceFee?: number;
    discount?: number;
    actor: AuditActor;
  },
): Promise<OrderRecord> {
  const initial = await getBuyerCart(db, input.cartId, input.buyerId);
  if (!initial || initial.status !== "active") throw new Error("The buyer-owned cart is no longer active.");

  return await db.withAdvisoryLock(cartLockKey(initial), async () => await db.transaction(async (transaction) => {
    const cart = await getBuyerCart(transaction, input.cartId, input.buyerId);
    if (!cart || cart.status !== "active" || cart.version !== input.expectedCartVersion) {
      throw new Error("The buyer-owned cart changed before order creation.");
    }
    if (cart.items.length === 0) throw new Error("The cart is empty.");

    const sales: Array<SaleVariantRow & { quantity: number }> = [];
    for (const item of cart.items) {
      const sale = await saleVariant(transaction, item.productVariantId);
      await assertNeoNativeOrderVariant(transaction, sale.variant_id);
      if (sale.merchant_id !== cart.merchantId) throw new Error("Every cart item must belong to the selected merchant.");
      if (sale.product_status !== "published" || sale.variant_status !== "active") throw new Error("Every cart item must still be published and active.");
      if (sale.price !== item.unitPrice || sale.currency !== item.currency) throw new Error("A cart item's price or currency changed before order creation.");
      sales.push({ ...sale, quantity: item.quantity });
    }
    if (new Set(sales.map((sale) => sale.store_id)).size !== 1) throw new Error("Every order item must belong to one store.");
    if (new Set(sales.map((sale) => sale.currency)).size !== 1) throw new Error("Every order item must use the same currency.");

    const totals = calculateOrderTotals({
      items: sales.map((sale) => ({ price: sale.price, quantity: sale.quantity })),
      deliveryFee: input.deliveryFee ?? 0,
      serviceFee: input.serviceFee ?? 0,
      discount: input.discount ?? 0,
    });
    const now = new Date().toISOString();
    const orderId = randomUUID();
    const orderNumber = createOrderReference();
    const storeId = sales[0]!.store_id;
    const currency = sales[0]!.currency;

    await transaction.execute(
      `INSERT INTO orders (
        id, order_number, buyer_id, merchant_id, store_id, cart_id, status,
        subtotal, delivery_fee, service_fee, discount, total, currency,
        payment_id, shipment_id, attribution_id, delivery_address_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'awaiting_payment', $7, $8, $9, $10, $11, $12, NULL, NULL, NULL, $13, $14, $15)`,
      [orderId, orderNumber, input.buyerId, cart.merchantId, storeId, cart.id, totals.subtotal, totals.deliveryFee,
        totals.serviceFee, totals.discount, totals.total, currency, input.deliveryAddressId ?? null, now, now],
    );

    await lockVariantStock(transaction, sales.map((sale) => sale.variant_id), false);
    for (const sale of sales) {
      await transaction.execute(
        `INSERT INTO order_items (
          id, order_id, product_id, product_variant_id, title_snapshot, price_snapshot, quantity, image_snapshot, return_eligible, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
        [randomUUID(), orderId, sale.product_id, sale.variant_id, sale.product_title, sale.price, sale.quantity, firstImage(sale.images_json), now],
      );
      await reserveInventory(transaction, sale.variant_id, sale.quantity, orderId);
    }

    const converted = await transaction.execute(
      "UPDATE carts SET status = 'converted', updated_at = $1 WHERE id = $2 AND buyer_id = $3 AND status = 'active' AND version = $4",
      [now, cart.id, input.buyerId, input.expectedCartVersion],
    );
    if (converted.changes !== 1) throw new Error("The buyer-owned cart changed before conversion.");

    const order = await getOrder(transaction, orderId);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "order.created",
      entityType: "order",
      entityId: orderId,
      before: null,
      after: order,
    });
    return order;
  }));
}

async function assertNeoNativeOrderVariant(db: AppDatabase, productVariantId: string): Promise<void> {
  const projection = await db.queryOne<{ connection_status: string; provider_state: string }>(
    `SELECT connection.status AS connection_status, connection.provider_state
     FROM merchant_system_variant_projections projection
     JOIN merchant_system_connections connection ON connection.id = projection.connection_id
     WHERE projection.neo_variant_id = $1`,
    [productVariantId],
  );
  if (projection) {
    throw new Error("This offer is owned by a connected merchant system and must be revalidated through its confirmed provider order path.");
  }
}

export async function getOrder(db: AppDatabase, id: string): Promise<OrderRecord> {
  const row = await db.queryOne<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Order not found: ${id}`);
  }

  return mapOrder(row, await orderItems(db, id));
}

/**
 * Reads an order and locks it until the transaction ends, so the status that was checked is the status that changes.
 * Lock order everywhere: payment, order, products and variants.
 */
export async function lockOrder(db: AppDatabase, id: string): Promise<OrderRecord> {
  const row = await db.queryOne<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE", [id]);
  if (!row) throw new Error(`Order not found: ${id}`);
  return mapOrder(row, await orderItems(db, id));
}

export async function getOrderByNumber(db: AppDatabase, orderNumber: string): Promise<OrderRecord | undefined> {
  const row = await db.queryOne<OrderRow>("SELECT * FROM orders WHERE order_number = $1", [orderNumber]);
  if (!row) return undefined;
  const items = await db.query<OrderItemRow>(ORDER_ITEMS_SQL, [row.id]);
  return mapOrder(row, items.map(mapOrderItem));
}

export async function getMerchantOrderByNumber(db: AppDatabase, merchantId: string, orderNumber: string): Promise<OrderRecord | undefined> {
  const row = await db.queryOne<OrderRow>("SELECT * FROM orders WHERE merchant_id = $1 AND order_number = $2", [merchantId, orderNumber]);
  if (!row) return undefined;
  const items = await db.query<OrderItemRow>(ORDER_ITEMS_SQL, [row.id]);
  return mapOrder(row, items.map(mapOrderItem));
}

export async function orderStatusCountsForMerchant(db: AppDatabase, merchantId: string): Promise<Partial<Record<OrderStatus, number>>> {
  const rows = await db.query<{ status: OrderStatus; count: number }>(
    "SELECT status, COUNT(*) AS count FROM orders WHERE merchant_id = $1 GROUP BY status",
    [merchantId],
  );
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}

export async function ordersForMerchant(
  db: AppDatabase,
  merchantId: string,
  options: {
    status?: OrderStatus;
  } = {},
): Promise<OrderRecord[]> {
  if (options.status) {
    assertOrderStatus(options.status);
  }

  const params = options.status ? [merchantId, options.status] : [merchantId];
  const rows = await db.query<OrderRow>(
      `SELECT * FROM orders
       WHERE merchant_id = $1${options.status ? " AND status = $2" : ""}
       ORDER BY
        CASE status
          WHEN 'paid' THEN 0
          WHEN 'accepted' THEN 1
          WHEN 'preparing' THEN 2
          WHEN 'ready_for_dispatch' THEN 3
          WHEN 'payment_pending' THEN 4
          WHEN 'awaiting_payment' THEN 5
          WHEN 'dispatched' THEN 6
          WHEN 'in_transit' THEN 7
          WHEN 'delivered' THEN 8
          ELSE 9
        END,
        updated_at DESC,
        created_at DESC`,
      params,
    );

  if (rows.length === 0) return [];
  const itemRows = await db.query<OrderItemRow>(
    "SELECT * FROM order_items WHERE order_id = ANY($1::text[]) ORDER BY created_at ASC, id ASC",
    [rows.map((row) => row.id)],
  );
  const items = new Map<string, OrderItemRecord[]>(rows.map((row) => [row.id, []]));
  for (const item of itemRows) items.get(item.order_id)?.push(mapOrderItem(item));
  return rows.map((row) => mapOrder(row, items.get(row.id) ?? []));
}

export async function buyerOrderCancellationEligibility(
  db: AppDatabase,
  orderId: string,
  buyerId: string,
): Promise<BuyerOrderRemedyEligibility> {
  const order = await getOrder(db, orderId);
  assertBuyerOwnsOrder(order, buyerId);
  const payment = await latestOrderPaymentSnapshot(db, order.id);
  const reason = cancellationIneligibilityReason(order, payment);
  return reason ? { eligible: false, order, payment, reason } : { eligible: true, order, payment };
}

export async function buyerOrderRefundEligibility(
  db: AppDatabase,
  orderId: string,
  buyerId: string,
): Promise<BuyerOrderRemedyEligibility> {
  const order = await getOrder(db, orderId);
  assertBuyerOwnsOrder(order, buyerId);
  const payment = await latestOrderPaymentSnapshot(db, order.id);
  const reason = refundIneligibilityReason(order, payment);
  return reason ? { eligible: false, order, payment, reason } : { eligible: true, order, payment };
}

export async function cancelUnpaidOrderByBuyer(
  db: AppDatabase,
  input: {
    orderId: string;
    buyerId: string;
    expectedOrderStatus: OrderStatus;
    expectedPaymentId?: string;
    expectedPaymentStatus?: PaymentStatus;
    reason: string;
  },
): Promise<{ order: OrderRecord; payment?: OrderPaymentSnapshot; alreadyApplied: boolean; inventoryCompensated: boolean }> {
  const reason = requiredReason(input.reason);
  return await db.withAdvisoryLock(`buyer-order-remedy:${input.orderId}`, async () => await db.transaction(async (transaction) => {
    const before = await lockOrder(transaction, input.orderId);
    assertBuyerOwnsOrder(before, input.buyerId);
    const payment = await latestOrderPaymentSnapshot(transaction, before.id);
    if (before.status === "cancelled") {
      if (payment && ["confirmed", "partially_refunded", "refunded"].includes(payment.status)) {
        throw new BuyerOrderRemedyError("state_changed", "This cancelled order has captured or refunded payment state and requires reconciliation.");
      }
      return { order: before, payment, alreadyApplied: true, inventoryCompensated: false };
    }
    assertExpectedOrderRemedyState(before, payment, input);
    const ineligible = cancellationIneligibilityReason(before, payment);
    if (ineligible) throw new BuyerOrderRemedyError("not_eligible", ineligible);

    await releaseOrderReservations(transaction, before);
    const now = new Date().toISOString();
    const changed = await transaction.execute(
      "UPDATE orders SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status = $3",
      [now, before.id, before.status],
    );
    if (Number(changed.changes) !== 1) throw new BuyerOrderRemedyError("state_changed", "The order changed before cancellation could complete.");
    const after = await getOrder(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.buyerId },
      action: "order.cancelled_by_buyer",
      entityType: "order",
      entityId: before.id,
      before: { order: before, payment },
      after: { order: after, payment, reason, inventoryCompensated: true },
    });
    return { order: after, payment, alreadyApplied: false, inventoryCompensated: true };
  }));
}

export async function requestOrderRefundByBuyer(
  db: AppDatabase,
  input: {
    orderId: string;
    buyerId: string;
    expectedOrderStatus: OrderStatus;
    expectedPaymentId: string;
    expectedPaymentStatus: "confirmed";
    reason: string;
  },
): Promise<{ order: OrderRecord; payment: OrderPaymentSnapshot; alreadyApplied: boolean; providerRefund: "not_initiated" }> {
  const reason = requiredReason(input.reason);
  return await db.withAdvisoryLock(`payment-adjustment:${input.expectedPaymentId}`, async () => {
    const payoutIds = (await db.query<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1 ORDER BY id", [input.orderId])).map((row) => row.id);
    return await withAdvisoryLocks(db, payoutIds.map((id) => `payout-transfer:${id}`), async () => await db.withAdvisoryLock(`buyer-order-remedy:${input.orderId}`, async () => await db.transaction(async (transaction) => {
    const before = await lockOrder(transaction, input.orderId);
    assertBuyerOwnsOrder(before, input.buyerId);
    const payment = await latestOrderPaymentSnapshot(transaction, before.id);
    if (!payment) throw new BuyerOrderRemedyError("not_eligible", "A captured payment is required before a refund can be requested.");
    const payouts = await transaction.query<LinkedPayoutRow>("SELECT id, payment_id, status FROM payouts WHERE order_id = $1 ORDER BY id", [before.id]);
    if (payouts.some((payout) => !payoutIds.includes(payout.id))) {
      throw new BuyerOrderRemedyError("state_changed", "A linked payout appeared while the refund was being confirmed. Retry after the payout state settles.");
    }
    const transfers = await linkedPayoutTransferRows(transaction, before.id);
    const cancellableTransfers = assertRefundPayoutState(payouts, transfers, payment.id);
    if (before.status === "refund_requested") {
      if (payment.id !== input.expectedPaymentId || payment.status !== "confirmed") {
        throw new BuyerOrderRemedyError("state_changed", "The refund-requested order no longer matches the confirmed payment snapshot.");
      }
      return { order: before, payment, alreadyApplied: true, providerRefund: "not_initiated" };
    }
    assertExpectedOrderRemedyState(before, payment, input);
    const ineligible = refundIneligibilityReason(before, payment);
    if (ineligible) throw new BuyerOrderRemedyError("not_eligible", ineligible);

    const now = new Date().toISOString();
    for (const attempt of cancellableTransfers) {
      const cancellationReason = "Buyer requested a refund before provider delivery.";
      const outboxChanged = await transaction.execute(
        `UPDATE outbox_commands SET status = 'cancelled', error_type = 'RefundRequested', error_message = $1, updated_at = $2
         WHERE id = $3 AND status = 'pending' AND attempts = 0 AND provider_reference IS NULL AND response_json IS NULL
           AND reconciliation_status = 'none' AND lease_owner IS NULL`,
        [cancellationReason, now, attempt.outbox_command_id],
      );
      if (Number(outboxChanged.changes) !== 1) throw new BuyerOrderRemedyError("state_changed", "A payout command was claimed while the refund was being confirmed. Reconciliation is required.");
      const attemptChanged = await transaction.execute(
        "UPDATE payout_transfer_attempts SET status = 'cancelled', failure_reason = $1, completed_at = $2, updated_at = $3 WHERE id = $4 AND status = 'queued' AND outbox_command_id = $5",
        [cancellationReason, now, now, attempt.id, attempt.outbox_command_id],
      );
      if (Number(attemptChanged.changes) !== 1) throw new BuyerOrderRemedyError("state_changed", "A payout transfer changed while the refund was being confirmed. Reconciliation is required.");
      await transaction.execute(
        "INSERT INTO payout_transfer_events (id, payout_transfer_attempt_id, status, actor_type, actor_id, reason, provider_reference, created_at) VALUES ($1, $2, 'cancelled', 'user', $3, $4, NULL, $5)",
        [randomUUID(), attempt.id, input.buyerId, cancellationReason, now],
      );
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "user", actorId: input.buyerId },
        action: "payout.transfer_cancelled_for_refund",
        entityType: "payout_transfer_attempt",
        entityId: attempt.id,
        before: attempt,
        after: { ...attempt, status: "cancelled", failureReason: cancellationReason },
      });
    }
    await transaction.execute(
      "UPDATE payouts SET status = 'held', amount = 0, reason = $1, updated_at = $2 WHERE order_id = $3 AND status IN ('pending', 'eligible', 'held', 'dispute_held', 'processing', 'failed')",
      ["Buyer refund request is awaiting finance operations review.", now, before.id],
    );
    await lockSellerForHold(transaction, before.merchantId);
    const changed = await transaction.execute(
      "UPDATE orders SET status = 'refund_requested', updated_at = $1 WHERE id = $2 AND status = $3",
      [now, before.id, before.status],
    );
    if (Number(changed.changes) !== 1) throw new BuyerOrderRemedyError("state_changed", "The order changed before the refund request could complete.");
    const after = await getOrder(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.buyerId },
      action: "order.refund_requested_by_buyer",
      entityType: "order",
      entityId: before.id,
      before: { order: before, payment },
      after: { order: after, payment, reason, providerRefund: "not_initiated" },
    });
    return { order: after, payment, alreadyApplied: false, providerRefund: "not_initiated" };
    })));
  });
}

async function linkedPayoutTransferRows(db: AppDatabase, orderId: string): Promise<LinkedPayoutTransferRow[]> {
  return await db.query<LinkedPayoutTransferRow>(
    `SELECT attempt.id, attempt.payout_id, attempt.status, attempt.outbox_command_id, attempt.provider_reference, attempt.started_at,
            command.status AS outbox_status, command.attempts AS outbox_attempts,
            command.provider_reference AS outbox_provider_reference, command.response_json AS outbox_response_json,
            command.reconciliation_status AS outbox_reconciliation_status, command.lease_owner AS outbox_lease_owner
     FROM payout_transfer_attempts attempt
     INNER JOIN payouts payout ON payout.id = attempt.payout_id
     LEFT JOIN outbox_commands command ON command.id = attempt.outbox_command_id
     WHERE payout.order_id = $1
     ORDER BY attempt.created_at, attempt.id`,
    [orderId],
  );
}

function assertRefundPayoutState(
  payouts: LinkedPayoutRow[],
  transfers: LinkedPayoutTransferRow[],
  paymentId: string,
): LinkedPayoutTransferRow[] {
  for (const payout of payouts) {
    if (payout.payment_id !== paymentId) throw new BuyerOrderRemedyError("state_changed", "A linked payout no longer matches the confirmed payment.");
    const attempts = transfers.filter((attempt) => attempt.payout_id === payout.id);
    if (payout.status === "paid") throw new BuyerOrderRemedyError("state_changed", "A linked payout is already paid. Provider reconciliation is required before requesting a refund.");
    if (payout.status === "processing" && attempts.every((attempt) => attempt.status !== "queued")) {
      throw new BuyerOrderRemedyError("state_changed", "A linked payout is processing without a cancellable queued command. Provider reconciliation is required.");
    }
  }

  const cancellable: LinkedPayoutTransferRow[] = [];
  for (const attempt of transfers) {
    if (["processing", "reconciling", "paid"].includes(attempt.status)) {
      throw new BuyerOrderRemedyError("state_changed", `A linked payout transfer is ${attempt.status}. Provider reconciliation is required before requesting a refund.`);
    }
    if (attempt.status === "queued") {
      const provablyUndelivered = Boolean(
        attempt.outbox_command_id
        && attempt.outbox_status === "pending"
        && attempt.outbox_attempts === 0
        && !attempt.provider_reference
        && !attempt.outbox_provider_reference
        && !attempt.outbox_response_json
        && attempt.outbox_reconciliation_status === "none"
        && !attempt.outbox_lease_owner
      );
      if (!provablyUndelivered) {
        throw new BuyerOrderRemedyError("state_changed", "A queued payout is no longer provably undelivered. Provider reconciliation is required before requesting a refund.");
      }
      cancellable.push(attempt);
    }
    // A worker that had already claimed a cancelled transfer stops before the provider and can leave its command dead-lettered.
    const stoppedBeforeProvider = attempt.outbox_status === "dead_letter" && !attempt.started_at && !attempt.provider_reference
      && !attempt.outbox_provider_reference && !attempt.outbox_response_json;
    if (attempt.status === "cancelled" && attempt.outbox_status !== "cancelled" && !stoppedBeforeProvider) {
      throw new BuyerOrderRemedyError("state_changed", "A cancelled payout transfer has inconsistent delivery state. Reconciliation is required.");
    }
  }
  return cancellable;
}

export async function withAdvisoryLocks<T>(db: AppDatabase, keys: string[], action: () => Promise<T>): Promise<T> {
  const [key, ...remaining] = keys;
  return key ? await db.withAdvisoryLock(key, () => withAdvisoryLocks(db, remaining, action)) : await action();
}

/**
 * Call this before a change that can hold the seller's payouts, last in the transaction. A payout that is being marked as sent
 * keeps this row until its marker is saved, so the change is saved either before the payout's last check or after the marker.
 */
export async function lockSellerForHold(transaction: AppDatabase, merchantId: string): Promise<void> {
  await transaction.queryOne("SELECT id FROM merchants WHERE id = $1 FOR SHARE", [merchantId]);
}

export async function transitionOrderStatus(db: AppDatabase, orderId: string, nextStatus: OrderStatus, actor: AuditActor): Promise<OrderRecord> {
  assertOrderStatus(nextStatus);

  return await db.transaction(async (transaction) => {
    const before = await lockOrder(transaction, orderId);
    const allowed = ORDER_STATUS_TRANSITIONS[before.status] ?? [];

    if (!allowed.includes(nextStatus)) {
      throw new Error(`Cannot move order from ${before.status} to ${nextStatus}.`);
    }

    if (nextStatus === "cancelled") {
      await releaseOrderReservations(transaction, before);
    }

    if (["refund_requested", "refunded", "disputed"].includes(nextStatus)) await lockSellerForHold(transaction, before.merchantId);
    await transaction.execute("UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3", [nextStatus, new Date().toISOString(), orderId]);
    const after = await getOrder(transaction, orderId);
    await insertAuditLogAsync(transaction, {
      actor,
      action: "order.status_changed",
      entityType: "order",
      entityId: orderId,
      before,
      after,
    });
    return after;
  });
}

export function calculateOrderTotals(input: {
  items: Array<{ price: number; quantity: number }>;
  deliveryFee?: number;
  serviceFee?: number;
  discount?: number;
}) {
  if (input.items.length === 0) {
    throw new Error("Order must include at least one item.");
  }

  const subtotal = input.items.reduce((sum, item) => {
    assertMinorUnits(item.price, "Item price");
    assertPositiveQuantity(item.quantity, "Item quantity");
    return sum + item.price * item.quantity;
  }, 0);
  const deliveryFee = input.deliveryFee ?? 0;
  const serviceFee = input.serviceFee ?? 0;
  const discount = input.discount ?? 0;

  assertMinorUnits(deliveryFee, "Delivery fee");
  assertMinorUnits(serviceFee, "Service fee");
  assertMinorUnits(discount, "Discount");

  const totalBeforeDiscount = subtotal + deliveryFee + serviceFee;

  if (discount > totalBeforeDiscount) {
    throw new Error("Discount cannot exceed order total.");
  }

  return {
    subtotal,
    deliveryFee,
    serviceFee,
    discount,
    total: totalBeforeDiscount - discount,
  };
}

const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ["awaiting_stock_confirmation", "awaiting_payment", "cancelled"],
  awaiting_stock_confirmation: ["awaiting_payment", "cancelled"],
  awaiting_payment: ["payment_pending", "paid", "cancelled"],
  payment_pending: ["paid", "cancelled"],
  paid: ["accepted", "refund_requested", "disputed"],
  accepted: ["preparing"],
  preparing: ["ready_for_dispatch"],
  ready_for_dispatch: ["dispatched"],
  dispatched: ["in_transit"],
  in_transit: ["delivered"],
  delivered: ["completed", "disputed"],
  completed: [],
  cancelled: [],
  refund_requested: ["refunded"],
  refunded: [],
  disputed: ["refund_requested", "refunded"],
};

async function releaseOrderReservations(db: AppDatabase, order: OrderRecord): Promise<void> {
  await lockVariantStock(db, order.items.map((item) => item.productVariantId));
  for (const item of order.items) {
    const variant = await getProductVariant(db, item.productVariantId);
    const quantityToRelease = Math.min(item.quantity, variant.reservedQuantity);

    if (quantityToRelease > 0) {
      await releaseReservedInventory(db, item.productVariantId, quantityToRelease, order.id);
    }
  }
}

async function latestOrderPaymentSnapshot(db: AppDatabase, orderId: string): Promise<OrderPaymentSnapshot | undefined> {
  return await db.queryOne<OrderPaymentSnapshot>(
    "SELECT id, status FROM payments WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
    [orderId],
  );
}

function assertBuyerOwnsOrder(order: OrderRecord, buyerId: string): void {
  if (order.buyerId !== buyerId) throw new BuyerOrderRemedyError("wrong_buyer", "Order not found for this buyer.");
}

function cancellationIneligibilityReason(order: OrderRecord, payment: OrderPaymentSnapshot | undefined): string | undefined {
  if (!["draft", "awaiting_stock_confirmation", "awaiting_payment", "payment_pending"].includes(order.status)) {
    return "Only an unpaid order that has not entered fulfilment can be cancelled here.";
  }
  if (payment && ["confirmed", "partially_refunded", "refunded"].includes(payment.status)) {
    return "A captured or refunded payment cannot be handled as an unpaid cancellation.";
  }
  return undefined;
}

function refundIneligibilityReason(order: OrderRecord, payment: OrderPaymentSnapshot | undefined): string | undefined {
  if (!payment || payment.status !== "confirmed") return "A captured payment is required before a refund can be requested.";
  if (!["paid", "disputed"].includes(order.status)) {
    return "This order cannot enter the refund queue from its current state; open a support case instead.";
  }
  return undefined;
}

function assertExpectedOrderRemedyState(
  order: OrderRecord,
  payment: OrderPaymentSnapshot | undefined,
  expected: { expectedOrderStatus: OrderStatus; expectedPaymentId?: string; expectedPaymentStatus?: PaymentStatus },
): void {
  if (order.status !== expected.expectedOrderStatus
    || payment?.id !== expected.expectedPaymentId
    || payment?.status !== expected.expectedPaymentStatus) {
    throw new BuyerOrderRemedyError("state_changed", "The order or payment changed after the confirmation summary was shown.");
  }
}

function requiredReason(value: string): string {
  const reason = value.trim();
  if (!reason) throw new BuyerOrderRemedyError("not_eligible", "A cancellation or refund reason is required.");
  return reason;
}

async function updateCartStatus(db: AppDatabase, cartId: string, status: CartStatus): Promise<CartRecord> {
  assertCartStatus(status);
  await db.execute("UPDATE carts SET status = $1, updated_at = $2 WHERE id = $3", [status, new Date().toISOString(), cartId]);
  return await getCart(db, cartId);
}

async function orderItems(db: AppDatabase, orderId: string): Promise<OrderItemRecord[]> {
  return (await db.query<OrderItemRow>(ORDER_ITEMS_SQL, [orderId])).map(mapOrderItem);
}

const ORDER_ITEMS_SQL = "SELECT * FROM order_items WHERE order_id = $1 ORDER BY created_at ASC, id ASC";

async function saleVariant(db: AppDatabase, variantId: string): Promise<SaleVariantRow> {
  const row = await db.queryOne<SaleVariantRow>(
      `SELECT
        products.id AS product_id,
        products.title AS product_title,
        products.images_json,
        products.status AS product_status,
        products.store_id,
        products.currency,
        stores.merchant_id,
        product_variants.id AS variant_id,
        product_variants.status AS variant_status,
        product_variants.price
      FROM product_variants
      INNER JOIN products ON products.id = product_variants.product_id
      INNER JOIN stores ON stores.id = products.store_id
      WHERE product_variants.id = $1`,
      [variantId],
    );

  if (!row) {
    throw new Error(`Product variant not found: ${variantId}`);
  }

  assertCurrency(row.currency);
  return row;
}

async function cartItems(db: AppDatabase, cartId: string): Promise<CartItemRecord[]> {
  const rows = await db.query<CartItemRow>("SELECT * FROM cart_items WHERE cart_id = $1 ORDER BY created_at ASC, id ASC", [cartId]);
  return rows.map(mapCartItem);
}

function mapCart(row: CartRow, items: CartItemRecord[]): CartRecord {
  return {
    id: row.id,
    buyerId: row.buyer_id,
    merchantId: row.merchant_id,
    status: row.status,
    sourceChannel: row.source_channel,
    version: row.version,
    subtotal: row.subtotal,
    currency: row.currency,
    items,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCartItem(row: CartItemRow): CartItemRecord {
  return {
    id: row.id,
    cartId: row.cart_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    titleSnapshot: row.title_snapshot,
    unitPrice: row.unit_price,
    quantity: row.quantity,
    currency: row.currency,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOrder(row: OrderRow, items: OrderItemRecord[]): OrderRecord {
  return {
    id: row.id,
    orderNumber: row.order_number,
    buyerId: row.buyer_id,
    merchantId: row.merchant_id,
    storeId: row.store_id,
    cartId: row.cart_id ?? undefined,
    status: row.status,
    subtotal: row.subtotal,
    deliveryFee: row.delivery_fee,
    serviceFee: row.service_fee,
    discount: row.discount,
    total: row.total,
    currency: row.currency,
    paymentId: row.payment_id ?? undefined,
    shipmentId: row.shipment_id ?? undefined,
    attributionId: row.attribution_id ?? undefined,
    deliveryAddressId: row.delivery_address_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    items,
  };
}

function mapOrderItem(row: OrderItemRow): OrderItemRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    titleSnapshot: row.title_snapshot,
    priceSnapshot: row.price_snapshot,
    quantity: row.quantity,
    imageSnapshot: row.image_snapshot ?? undefined,
    returnEligible: row.return_eligible === 1,
    createdAt: row.created_at,
  };
}

function firstImage(imagesJson: string): string | null {
  const images = JSON.parse(imagesJson) as string[];
  return images[0] ?? null;
}

function assertCartStatus(status: string): asserts status is CartStatus {
  if (!isCartStatus(status)) {
    throw new Error(`Invalid cart status: ${status}`);
  }
}

function assertOrderStatus(status: string): asserts status is OrderStatus {
  if (!isOrderStatus(status)) {
    throw new Error(`Invalid order status: ${status}`);
  }
}

function assertSourceChannel(sourceChannel: string): asserts sourceChannel is SourceChannel {
  if (!isSourceChannel(sourceChannel)) {
    throw new Error(`Invalid source channel: ${sourceChannel}`);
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

function assertPositiveQuantity(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
}
