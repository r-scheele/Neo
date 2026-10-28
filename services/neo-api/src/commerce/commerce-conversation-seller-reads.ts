import { catalogueSummaryForStore, sellerCatalogueForStore } from "./catalog";
import { merchantForOwner, storeForMerchant, type MerchantRecord } from "./commerce";
import type { AppDatabase } from "../shared/db";
import { getMerchantOrderByNumber, getOrder, ordersForMerchant, type OrderRecord } from "./orders";
import type { ConversationToolName } from "../shared/conversation-state";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
} from "./commerce-conversation-tools";
import {
  type CommerceSellerReadFact,
  type ConversationSellerCustomerContext,
  type ConversationSellerOrderContext,
  type ConversationSellerPayoutContext,
  type ConversationSellerProductContext,
  type ConversationSellerWorkspaceStatusContext,
  type SellerCustomerDetailToolFact,
  type SellerCustomerListToolFact,
  type SellerCustomerSummaryToolFact,
  type SellerOrderDetailToolFact,
  type SellerOrderListToolFact,
  type SellerOrderSummaryToolFact,
  type SellerPayoutSummaryToolFact,
  type SellerProductDraftCheckpointInput,
  type SellerProductDraftToolFact,
  type SellerReadAuthorization,
  type SellerWorkspaceStatusToolFact,
  type SellerCatalogueListToolFact,
} from "./commerce-conversation-seller-facts";
import { defineDomainReadRuntime } from "../shared/platform/domain-reads";
import { getSellerAttentionSummary } from "./seller-attention";
import type { SellerAttentionToolFact } from "./commerce-conversation-retention-facts";

export type CommerceSellerReadContext = {
  db: AppDatabase;
  actorUserId?: string;
  sellerOrderId?: string;
  sellerOrderReference?: string;
  sellerOrderReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
  sellerOrderReadDetails?: (merchant: MerchantRecord, order: OrderRecord) => Promise<Omit<SellerOrderDetailToolFact, "authorization">>;
  sellerOrderListItems?: (merchant: MerchantRecord) => Promise<SellerOrderSummaryToolFact[]>;
  sellerOrderListRead?: (merchant: MerchantRecord) => Promise<Omit<SellerOrderListToolFact, "authorization">>;
  sellerPayoutReferenceStatus?: "resolved" | "missing" | "stale";
  sellerPayoutReadSummary?: (merchant: MerchantRecord) => Promise<Omit<SellerPayoutSummaryToolFact, "authorization">>;
  sellerCustomerId?: string;
  sellerCustomerReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
  sellerCustomerListItems?: (merchant: MerchantRecord) => Promise<SellerCustomerSummaryToolFact[]>;
  sellerCustomerReadDetails?: (merchant: MerchantRecord, buyerId: string) => Promise<Omit<SellerCustomerDetailToolFact, "authorization"> | undefined>;
  sellerWorkspaceReferenceStatus?: "resolved" | "missing" | "stale";
  sellerProductReferenceStatus?: "resolved" | "missing" | "stale";
  sellerProductCheckpoint?: SellerProductDraftCheckpointInput;
  sellerOrderContext?: ConversationSellerOrderContext;
  sellerPayoutContext?: ConversationSellerPayoutContext;
  sellerCustomerContext?: ConversationSellerCustomerContext;
  sellerWorkspaceStatusContext?: ConversationSellerWorkspaceStatusContext;
  sellerProductContext?: ConversationSellerProductContext;
  sellerAttentionContext?: SellerAttentionToolFact;
  sellerCatalogueRead?: (merchant: MerchantRecord) => Promise<Omit<SellerCatalogueListToolFact, "authorization">>;
  sellerAttentionRead?: (merchant: MerchantRecord) => Promise<Omit<SellerAttentionToolFact, "authorization">>;
};

const SELLER_READ_TOOLS = new Set<ConversationToolName>([
  "list_seller_catalogue",
  "get_seller_product_draft",
  "get_seller_workspace_status",
  "get_seller_payout_summary",
  "list_seller_customers",
  "get_seller_customer",
  "list_seller_orders",
  "get_seller_order",
  "get_seller_attention_summary",
]);

export function hasCommerceSellerReadHandler(tool: ConversationToolName): boolean {
  return SELLER_READ_TOOLS.has(tool);
}

const blockedNonSellerAuthorization = () => ({
  allowed: false as const,
  blocker: "seller_read_handler_requires_verified_seller_authorization",
});

async function verifiedSeller(context: CommerceSellerReadContext): Promise<
  | { allowed: true; merchant: MerchantRecord; authorization: SellerReadAuthorization }
  | { allowed: false; blocker: string }
> {
  if (!context.actorUserId?.trim()) return { allowed: false, blocker: "verified_seller_actor_required" };
  const merchant = await merchantForOwner(context.db, context.actorUserId);
  if (!merchant || merchant.ownerUserId !== context.actorUserId) {
    return { allowed: false, blocker: "verified_seller_workspace_required" };
  }
  return {
    allowed: true,
    merchant,
    authorization: {
      kind: "verified_seller",
      actorUserId: context.actorUserId,
      merchantOwnerUserId: merchant.ownerUserId,
      merchantId: merchant.id,
    },
  };
}

export const COMMERCE_SELLER_READ_RUNTIME = defineDomainReadRuntime<
  "commerce",
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency,
  CommerceSellerReadContext,
  CommerceSellerReadFact | SellerAttentionToolFact
>({
  registration: COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  authorizationPolicies: {
    public: blockedNonSellerAuthorization,
    verified_buyer: blockedNonSellerAuthorization,
    verified_seller: () => ({ allowed: true }),
    pending_action: blockedNonSellerAuthorization,
    verified_identity: blockedNonSellerAuthorization,
    verified_requester: blockedNonSellerAuthorization,
  },
  handlers: {
    get_seller_attention_summary: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      const fact: SellerAttentionToolFact = {
        authorization: seller.authorization,
        ...(context.sellerAttentionRead
          ? await context.sellerAttentionRead(seller.merchant)
          : await getSellerAttentionSummary(context.db, { merchantId: seller.merchant.id, actorUserId: context.actorUserId! })),
      };
      context.sellerAttentionContext = fact;
      return { status: "executed", fact };
    },
    list_seller_catalogue: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      const store = await storeForMerchant(context.db, seller.merchant.id);
      if (!store || store.merchantId !== seller.merchant.id) {
        return { status: "blocked", blocker: "verified_seller_store_required" };
      }
      const fact: SellerCatalogueListToolFact = {
        authorization: seller.authorization,
        ...(context.sellerCatalogueRead ? await context.sellerCatalogueRead(seller.merchant) : {
          merchantId: seller.merchant.id,
          store: { id: store.id, name: store.name, status: store.status },
          summary: await catalogueSummaryForStore(context.db, store.id),
          items: (await sellerCatalogueForStore(context.db, store.id)).map((item) => ({
          productId: item.product.id,
          title: item.product.title,
          status: item.product.status,
          basePrice: item.product.basePrice,
          currency: item.product.currency,
          availableForSale: item.availableForSale,
          variants: item.variants.map((variant) => ({
            variantId: variant.id,
            name: variant.name,
            sku: variant.sku,
            price: variant.price,
            status: variant.status,
            quantityAvailable: variant.quantityAvailable,
            reservedQuantity: variant.reservedQuantity,
            availableForSale: variant.availableForSale,
          })),
          })),
        }),
      };
      context.sellerProductContext = { merchant: seller.merchant, store, catalogue: fact };
      return { status: "executed", fact };
    },
    get_seller_product_draft: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      const store = await storeForMerchant(context.db, seller.merchant.id);
      if (!store || store.merchantId !== seller.merchant.id) {
        return { status: "blocked", blocker: "verified_seller_store_required" };
      }
      if (context.sellerProductReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.sellerProductReferenceStatus === "stale" ? "seller_product_reference_stale" : "seller_product_reference_missing",
        };
      }
      const checkpoint = context.sellerProductCheckpoint;
      const draft = checkpoint?.productCreation;
      if (!checkpoint || checkpoint.merchantId !== seller.merchant.id || checkpoint.storeId !== store.id
        || !draft || (draft.step !== "details" && draft.step !== "confirm")) {
        return { status: "blocked", blocker: "seller_product_checkpoint_not_found_or_not_owned" };
      }
      if (draft.step === "confirm" && (!draft.title?.trim() || !draft.category?.trim() || !draft.description?.trim()
        || !Number.isInteger(draft.price) || draft.price! <= 0 || !Number.isInteger(draft.stock) || draft.stock! < 0)) {
        return { status: "blocked", blocker: "seller_product_checkpoint_invalid" };
      }
      if (draft.publishConfirmationFor !== undefined && !draft.publishConfirmationFor.trim()) {
        return { status: "blocked", blocker: "seller_product_checkpoint_invalid" };
      }
      const fact: SellerProductDraftToolFact = {
        authorization: seller.authorization,
        merchantId: seller.merchant.id,
        store: { id: store.id, name: store.name, status: store.status },
        listingState: draft.step === "confirm" ? "ready_for_confirmation" : "collecting_details",
        ...(draft.productId ? { persistedProductId: draft.productId } : {}),
        ...(draft.variantId ? { persistedVariantId: draft.variantId } : {}),
        draft: {
          step: draft.step,
          ...(draft.checkpointId ? { checkpointId: draft.checkpointId } : {}),
          ...(draft.publishConfirmationFor ? { publishConfirmationFor: draft.publishConfirmationFor } : {}),
          ...(draft.title ? { title: draft.title } : {}),
          ...(draft.category ? { category: draft.category } : {}),
          ...(draft.description ? { description: draft.description } : {}),
          ...(draft.price !== undefined ? { price: draft.price } : {}),
          ...(draft.stock !== undefined ? { stock: draft.stock } : {}),
          ...(draft.imageUrl ? { imageUrl: draft.imageUrl } : {}),
          ...(draft.pendingImageUrl ? { pendingImageUrl: draft.pendingImageUrl } : {}),
        },
      };
      context.sellerProductContext = { merchant: seller.merchant, store, draft: fact };
      return { status: "executed", fact };
    },
    get_seller_workspace_status: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      if (context.sellerWorkspaceReferenceStatus && context.sellerWorkspaceReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.sellerWorkspaceReferenceStatus === "stale" ? "seller_workspace_reference_stale" : "seller_workspace_reference_missing",
        };
      }
      const store = await storeForMerchant(context.db, seller.merchant.id);
      if (!store || store.merchantId !== seller.merchant.id) {
        return { status: "blocked", blocker: "verified_seller_store_required" };
      }
      const workspaceInactive = ["paused", "suspended"].includes(seller.merchant.status)
        || ["paused", "suspended"].includes(store.status);
      const reason = workspaceInactive
        ? "workspace_inactive" as const
        : seller.merchant.verificationStatus === "verified"
          ? "already_verified" as const
          : seller.merchant.verificationStatus === "pending"
            ? "verification_pending" as const
            : seller.merchant.verificationStatus === "suspended"
              ? "verification_suspended" as const
              : "verification_available" as const;
      const available = !workspaceInactive && !["verified", "suspended"].includes(seller.merchant.verificationStatus);
      const fact: SellerWorkspaceStatusToolFact = {
        authorization: seller.authorization,
        merchantId: seller.merchant.id,
        merchantName: seller.merchant.businessName,
        merchantStatus: seller.merchant.status,
        verificationStatus: seller.merchant.verificationStatus,
        storeId: store.id,
        storeName: store.name,
        storeStatus: store.status,
        protectedNextStep: {
          available,
          ...(available ? { destination: "/seller/payout-verification" as const } : {}),
          reason,
        },
      };
      context.sellerWorkspaceStatusContext = { merchant: seller.merchant, store, fact };
      return { status: "executed", fact };
    },
    get_seller_payout_summary: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      if (context.sellerPayoutReferenceStatus && context.sellerPayoutReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.sellerPayoutReferenceStatus === "stale" ? "seller_payout_reference_stale" : "seller_payout_reference_missing",
        };
      }
      if (!context.sellerPayoutReadSummary) return { status: "blocked", blocker: "seller_payout_read_unavailable" };
      const fact: SellerPayoutSummaryToolFact = {
        authorization: seller.authorization,
        ...await context.sellerPayoutReadSummary(seller.merchant),
      };
      context.sellerPayoutContext = { merchant: seller.merchant, summary: fact };
      return { status: "executed", fact };
    },
    list_seller_customers: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      if (!context.sellerCustomerListItems) return { status: "blocked", blocker: "seller_customer_read_unavailable" };
      const fact: SellerCustomerListToolFact = {
        authorization: seller.authorization,
        customers: await context.sellerCustomerListItems(seller.merchant),
      };
      context.sellerCustomerContext = { merchant: seller.merchant, list: fact };
      return { status: "executed", fact };
    },
    get_seller_customer: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      if (context.sellerCustomerReferenceStatus && context.sellerCustomerReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.sellerCustomerReferenceStatus === "stale"
            ? "seller_customer_reference_stale"
            : `seller_customer_reference_${context.sellerCustomerReferenceStatus}`,
        };
      }
      if (!context.sellerCustomerId) return { status: "blocked", blocker: "seller_customer_reference_missing" };
      const detail = await context.sellerCustomerReadDetails?.(seller.merchant, context.sellerCustomerId);
      if (!detail) return { status: "blocked", blocker: "seller_customer_not_found_or_not_owned" };
      const fact: SellerCustomerDetailToolFact = { authorization: seller.authorization, ...detail };
      context.sellerCustomerContext = { merchant: seller.merchant, detail: fact };
      return { status: "executed", fact };
    },
    list_seller_orders: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      const read = context.sellerOrderListRead
        ? await context.sellerOrderListRead(seller.merchant)
        : { orders: context.sellerOrderListItems
          ? await context.sellerOrderListItems(seller.merchant)
          : (await ordersForMerchant(context.db, seller.merchant.id)).slice(0, 5).map(sellerOrderSummaryFact) };
      const fact: SellerOrderListToolFact = { authorization: seller.authorization, ...read };
      context.sellerOrderContext = { merchant: seller.merchant, list: fact };
      return { status: "executed", fact };
    },
    get_seller_order: async ({ context }) => {
      const seller = await verifiedSeller(context);
      if (!seller.allowed) return { status: "blocked", blocker: seller.blocker };
      if (context.sellerOrderReferenceStatus && context.sellerOrderReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.sellerOrderReferenceStatus === "stale"
            ? "seller_order_reference_stale"
            : `seller_order_reference_${context.sellerOrderReferenceStatus}`,
        };
      }
      if (!context.sellerOrderId && !context.sellerOrderReference?.trim()) {
        return { status: "blocked", blocker: "seller_order_reference_missing" };
      }
      let order: OrderRecord | undefined;
      if (context.sellerOrderId) {
        try {
          const candidate = await getOrder(context.db, context.sellerOrderId);
          if (candidate.merchantId === seller.merchant.id) order = candidate;
        } catch {
          order = undefined;
        }
      } else if (context.sellerOrderReference?.trim()) {
        order = await getMerchantOrderByNumber(
          context.db,
          seller.merchant.id,
          context.sellerOrderReference.trim().toUpperCase(),
        );
      }
      if (!order) return { status: "blocked", blocker: "seller_order_not_found_or_not_owned" };
      const detail = context.sellerOrderReadDetails
        ? await context.sellerOrderReadDetails(seller.merchant, order)
        : { ...sellerOrderSummaryFact(order), buyerPhoneNumber: "Unavailable" };
      const fact: SellerOrderDetailToolFact = { authorization: seller.authorization, ...detail };
      context.sellerOrderContext = { merchant: seller.merchant, order, detail: fact };
      return { status: "executed", fact };
    },
  },
});

function sellerOrderSummaryFact(order: OrderRecord): SellerOrderSummaryToolFact {
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    itemTitle: order.items[0]?.titleSnapshot ?? "Order item",
    total: order.total,
    currency: order.currency,
    orderStatus: order.status,
  };
}
