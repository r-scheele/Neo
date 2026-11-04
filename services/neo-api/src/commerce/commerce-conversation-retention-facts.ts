import type { BuyerOrderSummary, ReorderCandidate } from "./buyer-retention";
import type { SellerReadAuthorization } from "./commerce-conversation-seller-facts";
import type { BuyerReadAuthorization } from "./commerce-conversation-buyer-facts";
import type { SellerAttentionSummary } from "./seller-attention";
import type { BuyerSavedIntent, NotificationConsent } from "../shared/saved-intents";

export type SellerAttentionToolFact = SellerAttentionSummary & { authorization: SellerReadAuthorization };
export type BuyerOrderHistoryToolFact = { authorization: BuyerReadAuthorization; orders: BuyerOrderSummary[] };
export type BuyerReorderCandidateToolFact = { authorization: BuyerReadAuthorization; candidate: ReorderCandidate };
export type BuyerSavedIntentListToolFact = { authorization: BuyerReadAuthorization; intents: BuyerSavedIntent[] };

export type BuyerReorderCartActionFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  sourceOrderId: string;
  cartId: string;
  cartVersion: number;
  itemCount: number;
  subtotal: number;
  currency: string;
  replayed: boolean;
  orderCreated: false;
  paymentInitiated: false;
  inventoryReserved: false;
  freshQuoteRequired: true;
};

export type BuyerSavedIntentActionFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  operation: "saved" | "removed";
  intent: BuyerSavedIntent;
  authorizesCommerceAction: false;
};

export type BuyerNotificationConsentActionFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  consent: NotificationConsent;
  liveDeliveryActivated: false;
};
