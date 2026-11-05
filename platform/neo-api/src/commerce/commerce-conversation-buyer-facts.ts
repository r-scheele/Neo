import type { CartRecord } from "./orders";
import type { PendingActionRecord } from "../shared/pending-actions";

export type OrderStatusToolFact = {
  authorization: {
    kind: "verified_buyer";
    actorUserId: string;
    subjectBuyerId: string;
  };
  orderId: string;
  orderNumber: string;
  itemTitle: string;
  total: number;
  currency: string;
  orderStatus: string;
  paymentId?: string;
  paymentStatus?: string;
  shipmentId?: string;
  shipmentStatus?: string;
  shipmentTrackingNumber?: string;
  trackingEvents: Array<{
    status: string;
    description: string;
    location?: string;
    occurredAt: string;
  }>;
};

export type BuyerReadAuthorization = {
  kind: "verified_buyer";
  chatSessionId: string;
  actorUserId: string;
  subjectBuyerId: string;
};

export type BuyerSavedCartToolFact = {
  authorization: BuyerReadAuthorization;
  cartId: string;
  cartVersion: number;
  status: CartRecord["status"];
  merchantId: string;
  itemCount: number;
  productCount: number;
  subtotal: number;
  currency: string;
  items: Array<{
    productId: string;
    variantId: string;
    title: string;
    quantity: number;
    savedUnitPrice: number;
    currentUnitPrice?: number;
    availableForSale: number;
    currentlySellable: boolean;
  }>;
  readyForAddress: boolean;
};

export type BuyerPendingCheckoutToolFact = {
  authorization: BuyerReadAuthorization;
  state: "not_started";
} | {
  authorization: BuyerReadAuthorization;
  state: "pending";
  actionId: string;
  actionStatus: PendingActionRecord["status"];
  cartId?: string;
  cartVersion?: number;
  cartVersionMatches: boolean;
  itemCount: number;
  productCount: number;
  itemsCurrent: boolean;
  addressPresent: true;
  deliveryArea: { city: string; state: string; country: string };
  quote: {
    provider: string;
    service: string;
    fee: number;
    currency: string;
    promisedDeliveryWindow: string;
    expiresAt: string;
    current: boolean;
  };
  total: number;
  currency: string;
  readyForConfirmation: boolean;
};
