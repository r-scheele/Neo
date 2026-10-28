import { storeForMerchant } from "./commerce";
import type { SellerCatalogueListToolFact, SellerOrderListToolFact } from "./commerce-conversation-seller-facts";
import type { SellerAttentionToolFact } from "./commerce-conversation-retention-facts";
import { executeConversationReadPlan, type ConversationReadPlanResult } from "../shared/conversation-plan";
import type { AppDatabase } from "../shared/db";
import {
  readMerchantSystemInventory,
  readMerchantSystemOrders,
  readMerchantSystemSalesToday,
  type MerchantSystemConnectorRegistry,
  type MerchantSystemOperationResult,
  type MerchantSystemSource,
} from "./merchant-system-connectors";

export type MerchantSystemSellerReadRequest =
  | { kind: "inventory"; productQuery: string }
  | { kind: "sales_today" }
  | { kind: "unpaid_orders" }
  | { kind: "low_stock"; threshold: number };

export function parseMerchantSystemSellerReadRequest(message: string): MerchantSystemSellerReadRequest | undefined {
  const value = message.trim();
  const inventory = value.match(/^how many\s+(.+?)\s+do i have left\??$/i);
  if (inventory?.[1]?.trim()) return { kind: "inventory", productQuery: inventory[1].trim() };
  if (/^what did i sell today\??$/i.test(value)) return { kind: "sales_today" };
  if (/^(?:show me\s+)?unpaid orders\.?$/i.test(value)) return { kind: "unpaid_orders" };
  if (/^which products are running low\??$/i.test(value)) return { kind: "low_stock", threshold: 3 };
  return undefined;
}

export async function executeMerchantSystemSellerRead(
  db: AppDatabase,
  registry: MerchantSystemConnectorRegistry,
  input: { actorUserId: string; message: string; now?: string },
): Promise<MerchantSystemOperationResult<ConversationReadPlanResult>> {
  const request = parseMerchantSystemSellerReadRequest(input.message);
  if (!request) return { status: "unavailable", code: "merchant_system_seller_read_not_recognised" };
  const merchant = await db.queryOne<{ id: string }>("SELECT id FROM merchants WHERE owner_user_id = $1", [input.actorUserId]);
  if (!merchant) return { status: "unavailable", code: "verified_seller_workspace_required" };
  const now = input.now ?? new Date().toISOString();

  if (request.kind === "sales_today") {
    const sales = await readMerchantSystemSalesToday(db, registry, { actorUserId: input.actorUserId, merchantId: merchant.id, now });
    if (sales.status !== "ok") return sales;
    const result = await executeConversationReadPlan(db, {
      requiredTools: ["list_seller_orders"],
      actorUserId: input.actorUserId,
      sellerOrderListRead: async () => ({
        orders: [],
        providerGrounded: true,
        salesSummary: {
          orderCount: sales.value.orderCount,
          itemCount: sales.value.itemCount,
          gross: sales.value.grossMinor,
          currency: sales.value.currency,
          from: sales.value.from,
          to: sales.value.to,
          providerSource: sales.value.source,
        },
      }),
    });
    return { status: "ok", value: result };
  }

  if (request.kind === "unpaid_orders") {
    const orders = await readMerchantSystemOrders(db, registry, { actorUserId: input.actorUserId, merchantId: merchant.id, paymentStatus: "unpaid", now });
    if (orders.status !== "ok") return orders;
    const result = await executeConversationReadPlan(db, {
      requiredTools: ["list_seller_orders"],
      actorUserId: input.actorUserId,
      sellerOrderListRead: async (): Promise<Omit<SellerOrderListToolFact, "authorization">> => ({
        providerGrounded: true,
        orders: orders.value.map((order) => ({
          orderId: providerReference(order.source),
          orderNumber: order.externalOrderId,
          itemTitle: order.items.map((item) => `${item.quantity}× ${item.title}`).join(", ") || "Provider order",
          total: order.totalMinor,
          currency: order.currency,
          orderStatus: order.orderStatus,
          paymentStatus: order.paymentStatus,
          providerSource: order.source,
        })),
      }),
    });
    return { status: "ok", value: result };
  }

  const inventory = await readMerchantSystemInventory(db, registry, {
    actorUserId: input.actorUserId,
    merchantId: merchant.id,
    ...(request.kind === "inventory" ? { query: request.productQuery } : { lowStockAtOrBelow: request.threshold }),
    now,
  });
  if (inventory.status !== "ok") return inventory;

  if (request.kind === "low_stock") {
    const items: SellerAttentionToolFact["items"] = inventory.value.map((fact) => ({
      id: `low_stock:${providerReference(fact.source)}`,
      priority: 6,
      kind: "low_stock",
      merchantId: merchant.id,
      sourceType: "merchant_system_variant",
      sourceId: fact.externalVariantId,
      title: `Low stock: ${fact.productTitle}`,
      description: `${fact.variantName} has ${fact.stock} available in ${fact.source.providerId}.`,
      href: "/seller/catalogue",
      occurredAt: fact.observedAt,
      readOnly: true,
      providerSource: fact.source,
    }));
    const result = await executeConversationReadPlan(db, {
      requiredTools: ["get_seller_attention_summary"],
      actorUserId: input.actorUserId,
      sellerAttentionRead: async () => ({
        merchantId: merchant.id,
        generatedAt: now,
        total: items.length,
        countsByPriority: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: items.length },
        items,
        sourceStateOnly: true,
      }),
    });
    return { status: "ok", value: result };
  }

  const store = await storeForMerchant(db, merchant.id);
  if (!store) return { status: "unavailable", code: "verified_seller_store_required" };
  const byProduct = new Map<string, typeof inventory.value>();
  for (const fact of inventory.value) byProduct.set(fact.externalProductId, [...(byProduct.get(fact.externalProductId) ?? []), fact]);
  const items: SellerCatalogueListToolFact["items"] = [...byProduct.entries()].map(([externalProductId, facts]) => ({
    productId: providerReference(facts[0]!.source, externalProductId),
    title: facts[0]!.productTitle,
    status: facts.some((fact) => fact.availability === "available") ? "published" : "out_of_stock",
    basePrice: Math.min(...facts.map((fact) => fact.priceMinor)),
    currency: facts[0]!.currency,
    availableForSale: facts.reduce((sum, fact) => sum + (fact.availability === "available" ? fact.stock : 0), 0),
    providerSource: facts[0]!.source,
    variants: facts.map((fact) => ({
      variantId: providerReference(fact.source),
      name: fact.variantName,
      sku: fact.externalVariantId,
      price: fact.priceMinor,
      status: fact.availability === "available" ? "active" : "inactive",
      quantityAvailable: fact.stock,
      reservedQuantity: 0,
      availableForSale: fact.availability === "available" ? fact.stock : 0,
    })),
  }));
  const result = await executeConversationReadPlan(db, {
    requiredTools: ["list_seller_catalogue"],
    actorUserId: input.actorUserId,
    sellerCatalogueRead: async (): Promise<Omit<SellerCatalogueListToolFact, "authorization">> => ({
      merchantId: merchant.id,
      store: { id: store.id, name: store.name, status: store.status },
      summary: {
        totalProducts: items.length,
        publishedProducts: items.filter((item) => item.status === "published").length,
        activeVariants: items.flatMap((item) => item.variants).filter((variant) => variant.status === "active").length,
        availableForSale: items.reduce((sum, item) => sum + item.availableForSale, 0),
      },
      items,
      providerGrounded: true,
    }),
  });
  return { status: "ok", value: result };
}

function providerReference(source: MerchantSystemSource, externalEntityId = source.externalEntityId): string {
  return `merchant-system:${source.providerId}:${source.externalAccountId}:${externalEntityId}`;
}
