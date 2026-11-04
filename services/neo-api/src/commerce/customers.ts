import { getUser, type MerchantRecord, type UserRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";
import type { OrderStatus } from "../shared/domain";
import { ordersForMerchant, type OrderRecord } from "./orders";

export type SellerCustomerSegment = "unpaid" | "repeat" | "inactive";
export type SellerFollowUpTemplate = "payment_reminder" | "thank_you" | "fresh_stock";

export type SellerFollowUpPermission = {
  allowed: boolean;
  optedOut: boolean;
  reason: string;
};

export type SellerCustomerRecord = {
  buyer: UserRecord;
  confirmedOrders: number;
  lastOrderAt: string;
  orders: OrderRecord[];
  segments: SellerCustomerSegment[];
  totalOrders: number;
  totalSpent: number;
  unpaidOrders: number;
};

const UNPAID_STATUSES = new Set<OrderStatus>(["awaiting_payment", "payment_pending"]);
const SPEND_STATUSES = new Set<OrderStatus>(["paid", "accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed", "disputed", "refund_requested"]);
const INACTIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export async function sellerCustomersForMerchant(
  db: AppDatabase,
  merchantId: string,
  options: { now?: Date; segment?: SellerCustomerSegment } = {},
): Promise<SellerCustomerRecord[]> {
  const grouped = new Map<string, OrderRecord[]>();

  for (const order of await ordersForMerchant(db, merchantId)) {
    grouped.set(order.buyerId, [...(grouped.get(order.buyerId) ?? []), order]);
  }

  const now = options.now ?? new Date();
  const customers = await Promise.all([...grouped.entries()].map(([buyerId, orders]) => customerFromOrders(db, buyerId, orders, now)));
  const filtered = options.segment ? customers.filter((customer) => customer.segments.includes(options.segment!)) : customers;

  return filtered.sort((left, right) => customerPriority(right) - customerPriority(left) || Date.parse(right.lastOrderAt) - Date.parse(left.lastOrderAt));
}

export async function sellerCustomerForMerchant(
  db: AppDatabase,
  merchantId: string,
  buyerId: string,
  options: { now?: Date } = {},
): Promise<SellerCustomerRecord | undefined> {
  return (await sellerCustomersForMerchant(db, merchantId, { now: options.now })).find((customer) => customer.buyer.id === buyerId);
}

export function sellerCustomerSegmentCounts(customers: SellerCustomerRecord[]): Record<"all" | SellerCustomerSegment, number> {
  return {
    all: customers.length,
    inactive: customers.filter((customer) => customer.segments.includes("inactive")).length,
    repeat: customers.filter((customer) => customer.segments.includes("repeat")).length,
    unpaid: customers.filter((customer) => customer.segments.includes("unpaid")).length,
  };
}

export function sellerFollowUpBody(merchant: Pick<MerchantRecord, "businessName">, customer: SellerCustomerRecord, template: SellerFollowUpTemplate): string {
  if (template === "payment_reminder") {
    const unpaidOrder = customer.orders.find((order) => UNPAID_STATUSES.has(order.status));

    if (!unpaidOrder) {
      throw new Error("Choose a customer with an unpaid order for a payment nudge.");
    }

    return `Hi, this is ${merchant.businessName} on Neo. Your order ${unpaidOrder.orderNumber} is still waiting for payment. Reply here if you want help completing it.`;
  }

  if (template === "thank_you") {
    return `Hi, thank you for shopping with ${merchant.businessName}. Reply here whenever you need help choosing again.`;
  }

  return `Hi, ${merchant.businessName} has fresh stock on Neo. Reply here and we can help you pick the right item fast.`;
}

export async function sellerFollowUpPermission(
  db: AppDatabase,
  customer: SellerCustomerRecord,
  template: SellerFollowUpTemplate,
): Promise<SellerFollowUpPermission> {
  const purposes = template === "payment_reminder"
    ? ["checkout_reminder"]
    : template === "fresh_stock"
      ? ["restock_alert", "saved_search_match"]
      : ["restock_alert", "price_alert", "checkout_reminder", "saved_search_match"];
  const consents = await db.query<{ status: "granted" | "withdrawn" }>(
    `SELECT status FROM buyer_notification_consents
     WHERE buyer_id = $1 AND purpose = ANY($2::text[]) AND channel = 'whatsapp'`,
    [customer.buyer.id, purposes],
  );
  const optedOut = consents.some((consent) => consent.status === "withdrawn")
    && !consents.some((consent) => consent.status === "granted");
  if (optedOut) {
    return { allowed: false, optedOut: true, reason: "This customer has opted out of follow-up messages." };
  }
  if (template === "payment_reminder" && customer.unpaidOrders === 0) {
    return { allowed: false, optedOut: false, reason: "A payment follow-up is available only while this customer has an unpaid order." };
  }
  return {
    allowed: true,
    optedOut: false,
    reason: template === "payment_reminder"
      ? "Allowed because this customer has an unpaid order with your shop and has not opted out of payment follow-ups."
      : template === "fresh_stock"
        ? "Allowed because this customer has purchase history with your shop and has not opted out of stock follow-ups."
        : "Allowed because this customer has purchase history with your shop and has not opted out of follow-up messages.",
  };
}

async function customerFromOrders(db: AppDatabase, buyerId: string, orders: OrderRecord[], now: Date): Promise<SellerCustomerRecord> {
  const sortedOrders = [...orders].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const unpaidOrders = sortedOrders.filter((order) => UNPAID_STATUSES.has(order.status)).length;
  const confirmedOrders = sortedOrders.filter((order) => SPEND_STATUSES.has(order.status)).length;
  const totalSpent = sortedOrders.filter((order) => SPEND_STATUSES.has(order.status)).reduce((sum, order) => sum + order.total, 0);
  const lastOrderAt = sortedOrders[0]?.createdAt ?? now.toISOString();
  const segments: SellerCustomerSegment[] = [];

  if (unpaidOrders > 0) {
    segments.push("unpaid");
  }

  if (sortedOrders.length > 1) {
    segments.push("repeat");
  }

  if (Date.parse(lastOrderAt) < now.getTime() - INACTIVE_AFTER_MS) {
    segments.push("inactive");
  }

  return {
    buyer: await getUser(db, buyerId),
    confirmedOrders,
    lastOrderAt,
    orders: sortedOrders,
    segments,
    totalOrders: sortedOrders.length,
    totalSpent,
    unpaidOrders,
  };
}

function customerPriority(customer: SellerCustomerRecord): number {
  return Number(customer.segments.includes("unpaid")) * 4 + Number(customer.segments.includes("inactive")) * 2 + Number(customer.segments.includes("repeat"));
}
