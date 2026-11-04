import type { CatalogueSearchResult } from "../commerce/catalog";
import type { MerchantRecord } from "../commerce/commerce";
import type { AppDatabase } from "./db";
import type { CartRecord, OrderRecord } from "../commerce/orders";
import type { GroupDealJoinResult, GroupDealPage } from "../commerce/group-deals";
import type { PaymentRecord } from "./payments";
import type { PendingActionRecord, PendingPlaceOrderPayload } from "./pending-actions";
import type { ReviewSummary } from "../commerce/reviews";
import type { ShipmentRecord } from "./shipments";
import type { ConversationToolName } from "./conversation-state";
import type { SellerActionFact } from "../commerce/seller-conversation-actions";
import type {
  BuyerNotificationConsentActionFact,
  BuyerOrderHistoryToolFact,
  BuyerReorderCandidateToolFact,
  BuyerReorderCartActionFact,
  BuyerSavedIntentActionFact,
  BuyerSavedIntentListToolFact,
  SellerAttentionToolFact,
} from "../commerce/commerce-conversation-retention-facts";
import { compileDomainToolPlan } from "./platform/domain-tools";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  CONVERSATION_TOOL_REGISTRY,
  type ConversationToolDefinition,
  type ConversationToolKind,
} from "../commerce/commerce-conversation-tools";
import {
  CONVERSATION_TOOL_OPERATIONAL_REGISTRY,
  validateConversationToolOperationalRegistry,
} from "../commerce/commerce-conversation-tool-operations";
import {
  type RegisteredConversationActionAuthorization,
} from "../commerce/commerce-conversation-action-runtime";
import {
  catalogueToolFact,
  groupDealToolFact,
  type CatalogueToolFact,
  type GroupDealToolFact,
} from "../commerce/commerce-conversation-facts";
import type {
  BuyerPendingCheckoutToolFact,
  BuyerReadAuthorization,
  BuyerSavedCartToolFact,
  OrderStatusToolFact,
} from "../commerce/commerce-conversation-buyer-facts";
import type {
  ConversationSellerCustomerContext,
  ConversationSellerOrderContext,
  ConversationSellerPayoutContext,
  ConversationSellerProductContext,
  ConversationSellerWorkspaceStatusContext,
  SellerCatalogueListToolFact,
  SellerCustomerDetailToolFact,
  SellerCustomerListToolFact,
  SellerCustomerSummaryToolFact,
  SellerOrderDetailToolFact,
  SellerOrderListToolFact,
  SellerOrderSummaryToolFact,
  SellerPayoutSummaryToolFact,
  SellerProductDraftCheckpointInput,
  SellerProductDraftToolFact,
  SellerWorkspaceStatusToolFact,
} from "../commerce/commerce-conversation-seller-facts";
import {
  COMMERCE_CONVERSATION_DOMAIN_REGISTRATION,
  type CommerceConversationReadInput,
} from "../commerce/commerce-conversation-domain";
import { dispatchDomainAction, dispatchDomainRead } from "./platform/domain-runtime";

export {
  CONVERSATION_TOOL_REGISTRY,
  CONVERSATION_TOOL_REGISTRY_VERSION,
} from "../commerce/commerce-conversation-tools";
export type {
  ConversationToolAuthorization,
  ConversationToolDefinition,
  ConversationToolIdempotency,
  ConversationToolKind,
} from "../commerce/commerce-conversation-tools";
export type { RegisteredConversationActionAuthorization } from "../commerce/commerce-conversation-action-runtime";
export { catalogueToolFact, groupDealToolFact } from "../commerce/commerce-conversation-facts";
export type { CatalogueToolFact, GroupDealToolFact } from "../commerce/commerce-conversation-facts";
export type {
  BuyerPendingCheckoutToolFact,
  BuyerReadAuthorization,
  BuyerSavedCartToolFact,
  OrderStatusToolFact,
} from "../commerce/commerce-conversation-buyer-facts";
export type {
  ConversationSellerCustomerContext,
  ConversationSellerOrderContext,
  ConversationSellerPayoutContext,
  ConversationSellerProductContext,
  ConversationSellerWorkspaceStatusContext,
  SellerCatalogueItemToolFact,
  SellerCatalogueListToolFact,
  SellerCustomerAuthorization,
  SellerCustomerDetailToolFact,
  SellerCustomerListToolFact,
  SellerCustomerSummaryToolFact,
  SellerOrderAuthorization,
  SellerOrderDetailToolFact,
  SellerOrderListToolFact,
  SellerOrderSummaryToolFact,
  SellerPayoutAuthorization,
  SellerPayoutSummaryToolFact,
  SellerProductAuthorization,
  SellerProductDraftCheckpointInput,
  SellerProductDraftToolFact,
  SellerReadAuthorization,
  SellerWorkspaceStatusToolFact,
} from "../commerce/commerce-conversation-seller-facts";

export type CompiledConversationToolStep = {
  tool: ConversationToolName;
  kind: ConversationToolKind;
  authorization: ConversationToolDefinition["authorization"];
  idempotency: ConversationToolDefinition["idempotency"];
  requested: boolean;
  dependencies: ConversationToolName[];
};

export type GroupDealParticipationToolFact = {
  authorization: {
    kind: "pending_action";
    chatSessionId: string;
    actorUserId: string;
    subjectBuyerId: string;
    actionId: string;
    confirmationEventId: string;
  };
  deal: GroupDealToolFact & { threshold: number; joinedCount: number };
  participant: {
    id: string;
    buyerId: string;
    status: string;
  };
  conversion: {
    state: "threshold_not_met" | "order_committed";
    orderId?: string;
    orderNumber?: string;
    orderStatus?: string;
    total?: number;
    currency?: string;
  };
};

export type VerifiedIdentityActionAuthorization = {
  kind: "verified_identity";
  chatSessionId: string;
  sessionUserId: string;
  actorUserId: string;
  subjectUserId: string;
};

export type PrivacyDeletionActionFact = {
  authorization: VerifiedIdentityActionAuthorization;
  privacyRequestId: string;
  confirmationReference: string;
  status: "pending" | "in_review";
  duplicate: boolean;
  expectedHandling: "admin_review_required";
  retentionDisclosure: string;
};

export type VerifiedRequesterActionAuthorization = {
  kind: "verified_requester";
  chatSessionId: string;
  sessionUserId: string;
  actorUserId: string;
  requesterUserId: string;
};

export type HumanSupportActionFact = {
  authorization: VerifiedRequesterActionAuthorization;
  supportCaseId: string;
  supportReference: string;
  status: "open" | "assigned";
  duplicate: boolean;
  severity: "low" | "normal" | "high" | "urgent";
  slaDueAt: string;
  slaStatus: "within_sla" | "overdue";
  transcriptCheckpoint: {
    firstMessageId?: string;
    lastMessageId?: string;
    messageCount: number;
    capturedAt: string;
  };
  resumeState: {
    roleContext: string;
    currentIntent?: string;
    state: string;
    stateVersion: number;
  };
  automationScope: "none" | "subject" | "conversation";
  automationStatus: "active" | "paused";
  expectedHandling: "support_review_in_parallel" | "subject_review_required" | "assigned_admin_resume_required";
};

export type BuyerCartMutationToolFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  cartId: string;
  cartVersion: number;
  merchantId: string;
  status: CartRecord["status"];
  itemCount: number;
  productCount: number;
  subtotal: number;
  currency: string;
  items: Array<{ productId: string; variantId: string; quantity: number; unitPrice: number }>;
};

export type BuyerCheckoutQuoteAcceptanceToolFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  actionId: string;
  payloadDigest: string;
  cartId?: string;
  cartVersion?: number;
  addressPresent: true;
  deliveryArea: { city: string; state: string; country: string };
  quote: { provider: string; service: string; fee: number; currency: string; promisedDeliveryWindow: string; expiresAt: string };
  total: number;
  currency: string;
  readyForConfirmation: true;
};

export type BuyerCheckoutOrderToolFact = {
  authorization: {
    kind: "pending_action";
    chatSessionId: string;
    actorUserId: string;
    subjectBuyerId: string;
    actionId: string;
    confirmationEventId: string;
  };
  cartId?: string;
  cartVersion?: number;
  addressId: string;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  itemCount: number;
  total: number;
  currency: string;
};

export type BuyerCheckoutPaymentToolFact = {
  authorization: BuyerCheckoutOrderToolFact["authorization"];
  orderId: string;
  paymentId: string;
  paymentStatus: string;
  provider: string;
  providerDelivery: "inline" | "outbox" | "mock";
};

export type BuyerOrderRemedyActionToolFact = {
  authorization: {
    kind: "pending_action";
    chatSessionId: string;
    actorUserId: string;
    subjectBuyerId: string;
    actionId: string;
    confirmationEventId: string;
  };
  action: "cancel_order" | "request_refund";
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  payment?: { id: string; status: string };
  alreadyApplied: boolean;
  inventoryCompensated?: boolean;
  providerRefund?: "not_initiated";
};

export type BuyerOrderReviewActionToolFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  reviewId: string;
  orderId: string;
  productId: string;
  merchantId: string;
  rating: number;
  status: string;
  alreadyApplied: boolean;
};

export type BuyerReturnCaseActionToolFact = {
  authorization: BuyerReadAuthorization & { idempotencyKey: string };
  returnCaseId: string;
  orderId: string;
  type: string;
  status: string;
  evidenceCount: number;
  alreadyApplied: boolean;
};

export type ConversationToolResult =
  | { query: string; matches: CatalogueToolFact[] }
  | { query: string; deals: GroupDealToolFact[] }
  | GroupDealParticipationToolFact
  | CatalogueToolFact
  | { inventory: Array<Pick<CatalogueToolFact, "productId" | "variantId" | "availableForSale">> }
  | { merchants: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> }
  | OrderStatusToolFact
  | BuyerSavedCartToolFact
  | BuyerPendingCheckoutToolFact
  | BuyerCartMutationToolFact
  | BuyerCheckoutQuoteAcceptanceToolFact
  | BuyerCheckoutOrderToolFact
  | BuyerCheckoutPaymentToolFact
  | BuyerOrderRemedyActionToolFact
  | BuyerOrderReviewActionToolFact
  | BuyerReturnCaseActionToolFact
  | SellerOrderListToolFact
  | SellerOrderDetailToolFact
  | SellerPayoutSummaryToolFact
  | SellerCustomerListToolFact
  | SellerCustomerDetailToolFact
  | SellerWorkspaceStatusToolFact
  | SellerCatalogueListToolFact
  | SellerProductDraftToolFact
  | SellerActionFact
  | { provider: string; service: string; fee: number; currency: string; promisedDeliveryWindow: string; expiresAt: string }
  | { orderId: string; orderNumber: string }
  | { paymentId: string; orderId: string; paymentStatus: string; provider: string }
  | { orderId: string; orderNumber: string; orderStatus: string; alreadyApplied: boolean; providerRefund?: "not_initiated" }
  | PrivacyDeletionActionFact
  | HumanSupportActionFact
  | SellerAttentionToolFact
  | BuyerOrderHistoryToolFact
  | BuyerReorderCandidateToolFact
  | BuyerReorderCartActionFact
  | BuyerSavedIntentListToolFact
  | BuyerSavedIntentActionFact
  | BuyerNotificationConsentActionFact;

export type ConversationToolExecution = {
  tool: ConversationToolName;
  status: "executed" | "blocked" | "deferred_action";
  result?: ConversationToolResult;
  blocker?: string;
  evidence?: { receiptId: string };
};

export type ConversationReadPlanResult = {
  plan: CompiledConversationToolStep[];
  results: ConversationToolExecution[];
  executed: ConversationToolName[];
  missing: ConversationToolName[];
  catalogueResults?: CatalogueSearchResult[];
  groupDealResults?: GroupDealPage[];
  orderStatusContext?: ConversationOrderStatusContext;
  buyerSavedCartContext?: { cart: CartRecord; fact: BuyerSavedCartToolFact };
  buyerPendingCheckoutContext?: { action: PendingActionRecord<PendingPlaceOrderPayload>; fact: BuyerPendingCheckoutToolFact };
  buyerPendingCheckoutChecked?: boolean;
  sellerOrderContext?: ConversationSellerOrderContext;
  sellerPayoutContext?: ConversationSellerPayoutContext;
  sellerCustomerContext?: ConversationSellerCustomerContext;
  sellerWorkspaceStatusContext?: ConversationSellerWorkspaceStatusContext;
  sellerProductContext?: ConversationSellerProductContext;
  sellerAttentionContext?: SellerAttentionToolFact;
  buyerOrderHistoryContext?: BuyerOrderHistoryToolFact;
  buyerReorderCandidateContext?: BuyerReorderCandidateToolFact;
  buyerSavedIntentContext?: BuyerSavedIntentListToolFact;
};

export type ConversationOrderStatusContext = {
  order: OrderRecord;
  payment?: PaymentRecord;
  shipment?: ShipmentRecord;
  fact: OrderStatusToolFact;
};

export function mergeRequiredConversationTools(
  plannerTools: ConversationToolName[],
  backendTools: ConversationToolName[],
): ConversationToolName[] {
  return [...new Set([...plannerTools, ...backendTools])];
}

export function compileConversationToolPlan(requiredTools: ConversationToolName[]): CompiledConversationToolStep[] {
  validateConversationToolOperationalRegistry();
  return compileDomainToolPlan(COMMERCE_CONVERSATION_TOOL_REGISTRATION, requiredTools).map(({
    confirmation: _confirmation,
    resultSchemaVersion: _resultSchemaVersion,
    ...legacyStep
  }) => legacyStep);
}
export async function executeConversationReadPlan(
  db: AppDatabase,
  input: CommerceConversationReadInput,
): Promise<ConversationReadPlanResult> {
  return dispatchDomainRead(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION, "commerce", { db, input });
}
export async function executeRegisteredConversationAction<T>(input: {
  tool: Extract<ConversationToolName, "join_group_deal" | "update_buyer_cart" | "accept_checkout_quote" | "create_order" | "initiate_payment" | "cancel_order" | "request_refund" | "create_review" | "open_return_case" | "record_privacy_request" | "request_human_support" | "create_reorder_cart" | "save_buyer_intent" | "remove_buyer_saved_intent" | "set_buyer_notification_consent">;
  authorization: RegisteredConversationActionAuthorization;
  execute: () => Promise<T>;
  summarize: (value: T) => ConversationToolResult;
}): Promise<{ value: T; execution: ConversationToolExecution }> {
  validateConversationToolOperationalRegistry();
  const operationalContract = CONVERSATION_TOOL_OPERATIONAL_REGISTRY[input.tool];
  if (operationalContract.kind !== "action") throw new Error(`Operational tool contract rejected non-action tool ${input.tool}.`);
  let value: T | undefined;
  const execution = await dispatchDomainAction(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION, "commerce", {
    tool: input.tool,
    authorization: input.authorization,
    execute: async () => {
      value = await input.execute();
      return input.summarize(value);
    },
  });
  return { value: value!, execution };
}

export function groupDealParticipationToolFact(input: {
  chatSessionId: string;
  actorUserId: string;
  actionId: string;
  confirmationEventId: string;
  result: GroupDealJoinResult;
}): GroupDealParticipationToolFact {
  const { page, participant, order } = input.result;
  return {
    authorization: {
      kind: "pending_action",
      chatSessionId: input.chatSessionId,
      actorUserId: input.actorUserId,
      subjectBuyerId: participant.buyerId,
      actionId: input.actionId,
      confirmationEventId: input.confirmationEventId,
    },
    deal: { ...groupDealToolFact(page), threshold: page.deal.threshold, joinedCount: page.joinedCount },
    participant: { id: participant.id, buyerId: participant.buyerId, status: participant.status },
    conversion: order
      ? { state: "order_committed", orderId: order.id, orderNumber: order.orderNumber, orderStatus: order.status, total: order.total, currency: order.currency }
      : { state: "threshold_not_met" },
  };
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
