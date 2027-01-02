import { publishedCatalogueVariant } from "./catalog";
import { reviewedItemChanges, reviewedShop } from "./checkout-review";
import { getUser } from "./commerce";
import type { AppDatabase } from "../shared/db";
import {
  getBuyerCart,
  getOrderByNumber,
  type CartRecord,
  type OrderRecord,
} from "./orders";
import { paymentForOrder, type PaymentRecord } from "../shared/payments";
import {
  latestOpenPendingAction,
  type PendingActionRecord,
  type PendingPlaceOrderPayload,
} from "../shared/pending-actions";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { shipmentForOrder, trackingEventsForShipment, type ShipmentRecord } from "../shared/shipments";
import type { ConversationToolName } from "../shared/conversation-state";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  type ConversationToolAuthorization,
  type ConversationToolConfirmation,
  type ConversationToolIdempotency,
} from "./commerce-conversation-tools";
import {
  type BuyerPendingCheckoutToolFact,
  type BuyerReadAuthorization,
  type BuyerSavedCartToolFact,
  type OrderStatusToolFact,
} from "./commerce-conversation-buyer-facts";
import { defineDomainReadRuntime } from "../shared/platform/domain-reads";
import { getReorderCandidate, listBuyerOrders, resolveBuyerOrderFromText } from "./buyer-retention";
import { listBuyerSavedIntents } from "../shared/saved-intents";
import type {
  BuyerOrderHistoryToolFact,
  BuyerReorderCandidateToolFact,
  BuyerSavedIntentListToolFact,
} from "./commerce-conversation-retention-facts";

export type CommerceBuyerReadContext = {
  db: AppDatabase;
  now?: Date;
  actorPhoneNumber?: string;
  actorUserId?: string;
  buyerCartId?: string;
  buyerCartReferenceStatus?: "resolved" | "missing" | "stale";
  buyerCheckoutChatSessionId?: string;
  orderReference?: string;
  orderLookupText?: string;
  buyerOrderId?: string;
  buyerSavedCartContext?: { cart: CartRecord; fact: BuyerSavedCartToolFact };
  buyerPendingCheckoutContext?: {
    action: PendingActionRecord<PendingPlaceOrderPayload>;
    fact: BuyerPendingCheckoutToolFact;
  };
  buyerPendingCheckoutChecked: boolean;
  orderStatusContext?: {
    order: OrderRecord;
    payment?: PaymentRecord;
    shipment?: ShipmentRecord;
    fact: OrderStatusToolFact;
  };
  buyerOrderHistoryContext?: BuyerOrderHistoryToolFact;
  buyerReorderCandidateContext?: BuyerReorderCandidateToolFact;
  buyerSavedIntentContext?: BuyerSavedIntentListToolFact;
};

export type CommerceBuyerReadFact = BuyerSavedCartToolFact | BuyerPendingCheckoutToolFact | OrderStatusToolFact
  | BuyerOrderHistoryToolFact | BuyerReorderCandidateToolFact | BuyerSavedIntentListToolFact;

const BUYER_READ_TOOLS = new Set<ConversationToolName>([
  "get_buyer_saved_cart",
  "get_buyer_pending_checkout",
  "get_order_status",
  "list_buyer_orders",
  "get_reorder_candidate",
  "list_buyer_saved_intents",
]);

export function hasCommerceBuyerReadHandler(tool: ConversationToolName): boolean {
  return BUYER_READ_TOOLS.has(tool);
}

const blockedNonBuyerAuthorization = () => ({
  allowed: false as const,
  blocker: "buyer_read_handler_requires_verified_buyer_authorization",
});

export const COMMERCE_BUYER_READ_RUNTIME = defineDomainReadRuntime<
  "commerce",
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency,
  CommerceBuyerReadContext,
  CommerceBuyerReadFact
>({
  registration: COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  authorizationPolicies: {
    public: blockedNonBuyerAuthorization,
    verified_buyer: () => ({ allowed: true }),
    verified_seller: blockedNonBuyerAuthorization,
    pending_action: blockedNonBuyerAuthorization,
    verified_identity: blockedNonBuyerAuthorization,
    verified_requester: blockedNonBuyerAuthorization,
  },
  handlers: {
    list_buyer_orders: async ({ context }) => {
      const authorization = verifiedBuyerReadAuthorization(context);
      if (!authorization) return { status: "blocked", blocker: "verified_buyer_context_required" };
      const fact: BuyerOrderHistoryToolFact = { authorization, orders: await listBuyerOrders(context.db, context.actorUserId!, 10) };
      context.buyerOrderHistoryContext = fact;
      return { status: "executed", fact };
    },
    get_reorder_candidate: async ({ context }) => {
      const authorization = verifiedBuyerReadAuthorization(context);
      if (!authorization) return { status: "blocked", blocker: "verified_buyer_context_required" };
      const fact: BuyerReorderCandidateToolFact = {
        authorization,
        candidate: await getReorderCandidate(context.db, { buyerId: context.actorUserId!, orderId: context.buyerOrderId }),
      };
      context.buyerReorderCandidateContext = fact;
      return { status: "executed", fact };
    },
    list_buyer_saved_intents: async ({ context }) => {
      const authorization = verifiedBuyerReadAuthorization(context);
      if (!authorization) return { status: "blocked", blocker: "verified_buyer_context_required" };
      const fact: BuyerSavedIntentListToolFact = { authorization, intents: await listBuyerSavedIntents(context.db, context.actorUserId!) };
      context.buyerSavedIntentContext = fact;
      return { status: "executed", fact };
    },
    get_buyer_saved_cart: async ({ context }) => {
      if (!context.actorUserId?.trim() || !context.buyerCheckoutChatSessionId?.trim()) {
        return { status: "blocked", blocker: "verified_buyer_actor_required" };
      }
      if (!context.buyerCartId || context.buyerCartReferenceStatus !== "resolved") {
        return {
          status: "blocked",
          blocker: context.buyerCartReferenceStatus === "stale" ? "buyer_cart_reference_stale" : "buyer_cart_reference_required",
        };
      }
      const cart = await getBuyerCart(context.db, context.buyerCartId, context.actorUserId);
      if (!cart || cart.buyerId !== context.actorUserId || cart.status !== "active") {
        return { status: "blocked", blocker: "buyer_cart_not_active_or_not_owned" };
      }
      const items: BuyerSavedCartToolFact["items"] = [];
      for (const item of cart.items) {
        const current = await publishedCatalogueVariant(context.db, item.productVariantId);
        items.push({
          productId: item.productId,
          variantId: item.productVariantId,
          title: current?.product.title ?? item.titleSnapshot,
          quantity: item.quantity,
          savedUnitPrice: item.unitPrice,
          ...(current ? { currentUnitPrice: current.variant.price } : {}),
          availableForSale: current?.availableForSale ?? 0,
          currentlySellable: Boolean(current && current.availableForSale >= item.quantity),
        });
      }
      const fact: BuyerSavedCartToolFact = {
        authorization: {
          kind: "verified_buyer",
          chatSessionId: context.buyerCheckoutChatSessionId,
          actorUserId: context.actorUserId,
          subjectBuyerId: cart.buyerId,
        },
        cartId: cart.id,
        cartVersion: cart.version,
        status: cart.status,
        merchantId: cart.merchantId,
        itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: cart.items.length,
        subtotal: cart.subtotal,
        currency: cart.currency,
        items,
        readyForAddress: items.length > 0 && items.every(
          (item) => item.currentlySellable && item.currentUnitPrice === item.savedUnitPrice,
        ),
      };
      context.buyerSavedCartContext = { cart, fact };
      return { status: "executed", fact };
    },
    get_buyer_pending_checkout: async ({ context }) => {
      if (!context.actorUserId?.trim() || !context.buyerCheckoutChatSessionId?.trim()) {
        return { status: "blocked", blocker: "verified_buyer_checkout_context_required" };
      }
      context.buyerPendingCheckoutChecked = true;
      const authorization: BuyerReadAuthorization = {
        kind: "verified_buyer",
        chatSessionId: context.buyerCheckoutChatSessionId,
        actorUserId: context.actorUserId,
        subjectBuyerId: context.actorUserId,
      };
      const action = await latestOpenPendingAction<PendingPlaceOrderPayload>(
        context.db,
        context.buyerCheckoutChatSessionId,
        "place_order",
      );
      if (!action) return { status: "executed", fact: { authorization, state: "not_started" } };
      if (action.actorUserId !== context.actorUserId || action.payload.buyerId !== context.actorUserId) {
        return { status: "blocked", blocker: "pending_checkout_not_owned" };
      }
      const cart = action.payload.cartId
        ? await getBuyerCart(context.db, action.payload.cartId, context.actorUserId)
        : undefined;
      const items = action.payload.items?.length ? action.payload.items : [{
        productId: action.payload.productId,
        productVariantId: action.payload.productVariantId,
        productTitle: action.payload.productTitle,
        quantity: action.payload.quantity,
        unitPrice: action.payload.priceVersion.unitPrice,
        variantUpdatedAt: action.payload.priceVersion.variantUpdatedAt,
        availableForSale: action.payload.stockVersion.availableForSale,
      }];
      const quoteCurrent = Date.parse(action.payload.deliveryQuote.expiresAt) > (context.now ?? new Date()).getTime();
      const cartVersionMatches = !action.payload.cartId || Boolean(
        cart && cart.status === "active" && cart.version === action.payload.cartVersion,
      );
      let itemsCurrent = await reviewedShop(context.db, action.payload, action.createdAt) === "unchanged";
      for (const item of items) {
        const current = await publishedCatalogueVariant(context.db, item.productVariantId);
        if (!current
          || current.availableForSale < item.quantity
          || reviewedItemChanges(item, action.payload, current, action.createdAt).length > 0) {
          itemsCurrent = false;
          break;
        }
      }
      const fact: BuyerPendingCheckoutToolFact = {
        authorization,
        state: "pending",
        actionId: action.id,
        actionStatus: action.status,
        ...(action.payload.cartId ? { cartId: action.payload.cartId } : {}),
        ...(action.payload.cartVersion !== undefined ? { cartVersion: action.payload.cartVersion } : {}),
        cartVersionMatches,
        itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: items.length,
        itemsCurrent,
        addressPresent: true,
        deliveryArea: {
          city: action.payload.stagedAddress.city,
          state: action.payload.stagedAddress.state,
          country: action.payload.stagedAddress.country,
        },
        quote: {
          provider: action.payload.deliveryQuote.provider,
          service: action.payload.deliveryQuote.service,
          fee: action.payload.deliveryQuote.fee,
          currency: action.payload.deliveryQuote.currency,
          promisedDeliveryWindow: action.payload.deliveryQuote.promisedDeliveryWindow,
          expiresAt: action.payload.deliveryQuote.expiresAt,
          current: quoteCurrent,
        },
        total: action.payload.total,
        currency: action.payload.currency,
        readyForConfirmation: action.status === "awaiting_confirmation"
          && quoteCurrent
          && cartVersionMatches
          && itemsCurrent,
      };
      context.buyerPendingCheckoutContext = { action, fact };
      return { status: "executed", fact };
    },
    get_order_status: async ({ context }) => {
      let orderReference = context.orderReference?.trim().toUpperCase();
      if (!orderReference && !context.orderLookupText?.trim()) return { status: "blocked", blocker: "order_reference_required" };
      if (!context.actorPhoneNumber?.trim()) return { status: "blocked", blocker: "verified_buyer_identity_required" };
      if (!context.actorUserId?.trim()) return { status: "blocked", blocker: "verified_buyer_actor_required" };
      if (!orderReference) {
        const authorization = verifiedBuyerReadAuthorization(context);
        if (!authorization) return { status: "blocked", blocker: "verified_buyer_context_required" };
        const orders = await listBuyerOrders(context.db, context.actorUserId, 10);
        context.buyerOrderHistoryContext = { authorization, orders };
        const resolution = resolveBuyerOrderFromText(orders, context.orderLookupText!);
        if (resolution.status !== "selected") {
          return { status: "blocked", blocker: resolution.status === "ambiguous" ? "order_item_ambiguous" : orders.length ? "order_item_not_found" : "buyer_has_no_orders" };
        }
        orderReference = resolution.order.orderNumber;
      }
      const order = await getOrderByNumber(context.db, orderReference);
      const buyer = order ? await getUser(context.db, order.buyerId) : undefined;
      if (!order || !buyer || buyer.id !== context.actorUserId
        || normalizeNigerianWhatsAppPhone(buyer.phoneNumber) !== normalizeNigerianWhatsAppPhone(context.actorPhoneNumber)) {
        return { status: "blocked", blocker: "order_not_found_or_not_owned" };
      }
      const payment = await paymentForOrder(context.db, order.id);
      const shipment = await shipmentForOrder(context.db, order.id);
      const trackingEvents = shipment ? (await trackingEventsForShipment(context.db, shipment.id)).slice(-5) : [];
      const fact: OrderStatusToolFact = {
        authorization: {
          kind: "verified_buyer",
          actorUserId: context.actorUserId,
          subjectBuyerId: order.buyerId,
        },
        orderId: order.id,
        orderNumber: order.orderNumber,
        itemTitle: order.items[0]?.titleSnapshot ?? "Order item",
        total: order.total,
        currency: order.currency,
        orderStatus: order.status,
        paymentId: payment?.id,
        paymentStatus: payment?.status,
        shipmentId: shipment?.id,
        shipmentStatus: shipment?.status,
        shipmentTrackingNumber: shipment?.trackingNumber,
        trackingEvents: trackingEvents.map((event) => ({
          status: event.status,
          description: event.description,
          ...(event.location ? { location: event.location } : {}),
          occurredAt: event.occurredAt,
        })),
      };
      context.orderStatusContext = { order, payment, shipment, fact };
      return { status: "executed", fact };
    },
  },
});

function verifiedBuyerReadAuthorization(context: CommerceBuyerReadContext): BuyerReadAuthorization | undefined {
  if (!context.actorUserId?.trim() || !context.buyerCheckoutChatSessionId?.trim()) return undefined;
  return {
    kind: "verified_buyer",
    chatSessionId: context.buyerCheckoutChatSessionId,
    actorUserId: context.actorUserId,
    subjectBuyerId: context.actorUserId,
  };
}
