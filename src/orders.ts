import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { getProductVariant, releaseReservedInventory, reserveInventory } from "./catalog";
import type { AppDatabase } from "./db";
import {
  type CartStatus,
  type Currency,
  type OrderStatus,
  type SourceChannel,
  DEFAULT_CURRENCY,
  createOrderReference,
  isCartStatus,
  isCurrency,
  isOrderStatus,
  isSourceChannel,
} from "./domain";

type CartRow = {
  id: string;
  buyer_id: string;
  merchant_id: string;
  status: CartStatus;
  source_channel: SourceChannel;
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

  return mapCart(row);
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

export async function getOrder(db: AppDatabase, id: string): Promise<OrderRecord> {
  const row = await db.queryOne<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Order not found: ${id}`);
  }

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

  return await Promise.all(rows.map(async (row) => {
    const items = await db.query<OrderItemRow>(ORDER_ITEMS_SQL, [row.id]);
    return mapOrder(row, items.map(mapOrderItem));
  }));
}

export async function transitionOrderStatus(db: AppDatabase, orderId: string, nextStatus: OrderStatus, actor: AuditActor): Promise<OrderRecord> {
  assertOrderStatus(nextStatus);

  const before = await getOrder(db, orderId);
  const allowed = ORDER_STATUS_TRANSITIONS[before.status] ?? [];

  if (!allowed.includes(nextStatus)) {
    throw new Error(`Cannot move order from ${before.status} to ${nextStatus}.`);
  }

  return await db.transaction(async (transaction) => {
    if (nextStatus === "cancelled") {
      await releaseOrderReservations(transaction, before);
    }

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
  for (const item of order.items) {
    const variant = await getProductVariant(db, item.productVariantId);
    const quantityToRelease = Math.min(item.quantity, variant.reservedQuantity);

    if (quantityToRelease > 0) {
      await releaseReservedInventory(db, item.productVariantId, quantityToRelease, order.id);
    }
  }
}

async function updateCartStatus(db: AppDatabase, cartId: string, status: CartStatus): Promise<CartRecord> {
  assertCartStatus(status);
  await db.execute("UPDATE carts SET status = $1, updated_at = $2 WHERE id = $3", [status, new Date().toISOString(), cartId]);
  return await getCart(db, cartId);
}

async function orderItems(db: AppDatabase, orderId: string): Promise<OrderItemRecord[]> {
  return (await db.query<OrderItemRow>(ORDER_ITEMS_SQL, [orderId])).map(mapOrderItem);
}

const ORDER_ITEMS_SQL = "SELECT * FROM order_items WHERE order_id = $1 ORDER BY rowid ASC";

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

function mapCart(row: CartRow): CartRecord {
  return {
    id: row.id,
    buyerId: row.buyer_id,
    merchantId: row.merchant_id,
    status: row.status,
    sourceChannel: row.source_channel,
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
