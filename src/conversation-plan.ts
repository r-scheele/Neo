import { catalogueSummaryForStore, publishedCatalogueVariant, searchPublishedProducts, sellerCatalogueForStore, type CatalogueSearchResult } from "./catalog";
import { getUser, merchantForOwner, storeForMerchant, type MerchantRecord, type StoreRecord } from "./commerce";
import type { MerchantStatus, MerchantVerificationStatus, ProductStatus, ProductVariantStatus, StoreStatus } from "./domain";
import type { AppDatabase } from "./db";
import { getBuyerCart, getMerchantOrderByNumber, getOrder, getOrderByNumber, ordersForMerchant, type CartRecord, type OrderRecord } from "./orders";
import { searchActiveGroupDeals, type GroupDealJoinResult, type GroupDealPage } from "./group-deals";
import { paymentForOrder, type PaymentRecord } from "./payments";
import { latestOpenPendingAction, type PendingActionRecord, type PendingPlaceOrderPayload } from "./pending-actions";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import { reviewSummaryForMerchant, type ReviewSummary } from "./reviews";
import { shipmentForOrder, type ShipmentRecord } from "./shipments";
import type { ConversationToolName } from "./conversation-state";
import type { SellerActionFact } from "./seller-conversation-actions";

export type ConversationToolKind = "read" | "action";
export type ConversationToolAuthorization = "public" | "verified_buyer" | "verified_seller" | "pending_action" | "verified_identity" | "verified_requester";
export type ConversationToolIdempotency = "read_only" | "pending_action" | "unique_subject" | "unique_session_requester";

export const CONVERSATION_TOOL_REGISTRY_VERSION = "neo-conversation-tools-v20" as const;

export type ConversationToolDefinition = {
  kind: ConversationToolKind;
  dependencies: ConversationToolName[];
  authorization: ConversationToolAuthorization;
  idempotency: ConversationToolIdempotency;
};

export const CONVERSATION_TOOL_REGISTRY: Record<ConversationToolName, ConversationToolDefinition> = {
  search_products: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  search_active_group_deals: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  join_group_deal: { kind: "action", dependencies: [], authorization: "pending_action", idempotency: "pending_action" },
  get_product_details: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  check_inventory: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  get_delivery_options: { kind: "read", dependencies: ["get_product_details", "check_inventory"], authorization: "public", idempotency: "read_only" },
  get_seller_reputation: { kind: "read", dependencies: [], authorization: "public", idempotency: "read_only" },
  get_buyer_saved_cart: { kind: "read", dependencies: [], authorization: "verified_buyer", idempotency: "read_only" },
  get_buyer_pending_checkout: { kind: "read", dependencies: [], authorization: "verified_buyer", idempotency: "read_only" },
  update_buyer_cart: { kind: "action", dependencies: [], authorization: "verified_buyer", idempotency: "unique_subject" },
  accept_checkout_quote: { kind: "action", dependencies: [], authorization: "verified_buyer", idempotency: "unique_subject" },
  get_order_status: { kind: "read", dependencies: [], authorization: "verified_buyer", idempotency: "read_only" },
  list_seller_orders: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  get_seller_order: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  get_seller_payout_summary: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  list_seller_customers: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  get_seller_customer: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  get_seller_workspace_status: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  list_seller_catalogue: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  get_seller_product_draft: { kind: "read", dependencies: [], authorization: "verified_seller", idempotency: "read_only" },
  create_seller_workspace: { kind: "action", dependencies: [], authorization: "verified_identity", idempotency: "unique_subject" },
  publish_seller_product: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_confirm_stock: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_mark_preparing: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_mark_ready: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_request_dispatch: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_confirm_dispatch: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  seller_order_complete_order: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  queue_seller_customer_follow_up: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  open_seller_protected_handoff: { kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject" },
  create_order: { kind: "action", dependencies: ["get_product_details", "check_inventory", "get_delivery_options"], authorization: "pending_action", idempotency: "pending_action" },
  initiate_payment: { kind: "action", dependencies: ["create_order"], authorization: "pending_action", idempotency: "pending_action" },
  cancel_order: { kind: "action", dependencies: ["get_order_status"], authorization: "pending_action", idempotency: "pending_action" },
  request_refund: { kind: "action", dependencies: ["get_order_status"], authorization: "pending_action", idempotency: "pending_action" },
  create_review: { kind: "action", dependencies: ["get_order_status"], authorization: "verified_buyer", idempotency: "unique_subject" },
  record_privacy_request: { kind: "action", dependencies: [], authorization: "verified_identity", idempotency: "unique_subject" },
  request_human_support: { kind: "action", dependencies: [], authorization: "verified_requester", idempotency: "unique_session_requester" },
};

export type CompiledConversationToolStep = {
  tool: ConversationToolName;
  kind: ConversationToolKind;
  authorization: ConversationToolDefinition["authorization"];
  idempotency: ConversationToolDefinition["idempotency"];
  requested: boolean;
  dependencies: ConversationToolName[];
};

export type CatalogueToolFact = {
  productId: string;
  variantId: string;
  storeId?: string;
  title: string;
  variantName: string;
  price: number;
  availableForSale: number;
  merchantId: string;
  merchantName: string;
  merchantVerificationStatus: CatalogueSearchResult["merchantVerificationStatus"];
};

export type GroupDealToolFact = {
  dealId: string;
  code: string;
  title: string;
  regularPrice: number;
  discountedPrice: number;
  currency: string;
  remainingToSuccess: number;
  deadlineAt: string;
  status: string;
  productId: string;
  variantId: string;
  availableForSale: number;
  storeId: string;
  storeName: string;
  merchantId: string;
  merchantName: string;
  merchantVerificationStatus: string;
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
};

export type BuyerReadAuthorization = {
  kind: "verified_buyer";
  chatSessionId: string;
  actorUserId: string;
  subjectBuyerId: string;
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
  automationStatus: "paused";
  expectedHandling: "assigned_admin_resume_required";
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

export type SellerOrderAuthorization = {
  kind: "verified_seller";
  actorUserId: string;
  merchantOwnerUserId: string;
  merchantId: string;
};

export type SellerPayoutAuthorization = {
  kind: "verified_seller";
  actorUserId: string;
  merchantOwnerUserId: string;
  merchantId: string;
};

export type SellerCustomerAuthorization = SellerPayoutAuthorization;
export type SellerProductAuthorization = SellerPayoutAuthorization;

export type SellerCatalogueItemToolFact = {
  productId: string;
  title: string;
  status: ProductStatus;
  basePrice: number;
  currency: string;
  availableForSale: number;
  variants: Array<{
    variantId: string;
    name: string;
    sku: string;
    price: number;
    status: ProductVariantStatus;
    quantityAvailable: number;
    reservedQuantity: number;
    availableForSale: number;
  }>;
};

export type SellerCatalogueListToolFact = {
  authorization: SellerProductAuthorization;
  merchantId: string;
  store: { id: string; name: string; status: StoreStatus };
  summary: { totalProducts: number; publishedProducts: number; activeVariants: number; availableForSale: number };
  items: SellerCatalogueItemToolFact[];
};

export type SellerProductDraftCheckpointInput = {
  merchantId?: string;
  storeId?: string;
  productCreation?: {
    step: "details" | "confirm" | "completed";
    checkpointId?: string;
    title?: string;
    category?: string;
    description?: string;
    price?: number;
    stock?: number;
    imageUrl?: string;
    productId?: string;
    variantId?: string;
  };
};

export type SellerProductDraftToolFact = {
  authorization: SellerProductAuthorization;
  merchantId: string;
  store: { id: string; name: string; status: StoreStatus };
  listingState: "collecting_details" | "ready_for_confirmation";
  persistedProductId?: string;
  persistedVariantId?: string;
  draft: {
    step: "details" | "confirm";
    checkpointId?: string;
    title?: string;
    category?: string;
    description?: string;
    price?: number;
    stock?: number;
    imageUrl?: string;
  };
};

export type SellerWorkspaceStatusToolFact = {
  authorization: SellerPayoutAuthorization;
  merchantId: string;
  merchantName: string;
  merchantStatus: MerchantStatus;
  verificationStatus: MerchantVerificationStatus;
  storeId: string;
  storeName: string;
  storeStatus: StoreStatus;
  protectedNextStep: {
    available: boolean;
    destination?: "/seller/payout-verification";
    reason: "verification_available" | "verification_pending" | "already_verified" | "workspace_inactive" | "verification_suspended";
  };
};

export type SellerCustomerSummaryToolFact = {
  buyerId: string;
  displayName: string;
  totalOrders: number;
  totalSpent: number;
  unpaidOrders: number;
  segments: Array<"unpaid" | "repeat" | "inactive">;
  lastOrderAt: string;
};

export type SellerCustomerListToolFact = {
  authorization: SellerCustomerAuthorization;
  customers: SellerCustomerSummaryToolFact[];
};

export type SellerCustomerDetailToolFact = SellerCustomerSummaryToolFact & {
  authorization: SellerCustomerAuthorization;
  buyerPhoneNumber: string;
  confirmedOrders: number;
  latestOrder?: {
    orderId: string;
    orderNumber: string;
    orderStatus: string;
  };
};

export type SellerPayoutSummaryToolFact = {
  authorization: SellerPayoutAuthorization;
  currency: "NGN";
  itemCount: number;
  totals: Partial<Record<"pending" | "eligible" | "held" | "processing" | "paid" | "failed", number>>;
  heldBalance: number;
  availableBalance: number;
  eligibilityStatus: "not_started" | "ineligible" | "pending_review" | "cooling" | "eligible" | "rejected" | "revoked";
  eligibilityReason: string;
  coolingUntil?: string;
  readiness: "verification_required" | "no_released_balance" | "protected_review_required";
  protectedDestination: "/seller/payout-verification" | "/seller/payouts";
  protectedBoundary?: {
    bankNameResolutionIsVerification: false;
    accountNumberDisclosure: "last4_only";
    explicitConfirmationRequired: true;
    recipientVersionRequired: true;
    coolingPeriodEnforced: true;
    payoutEligibilityRequired: true;
    ledgerBalanceRequired: true;
    killSwitchRequired: true;
    providerSuccessRequired: true;
    ambiguousOutcomeRequiresReconciliation: true;
    sandboxSuccessIsLive: false;
    chatCanQueueTransfer: false;
    moneyMoved: false;
  };
};

export type SellerOrderSummaryToolFact = {
  orderId: string;
  orderNumber: string;
  itemTitle: string;
  total: number;
  currency: string;
  orderStatus: string;
  nextAction?: string;
  nextActionLabel?: string;
};

export type SellerOrderListToolFact = {
  authorization: SellerOrderAuthorization;
  orders: SellerOrderSummaryToolFact[];
};

export type SellerOrderDetailToolFact = SellerOrderSummaryToolFact & {
  authorization: SellerOrderAuthorization;
  buyerPhoneNumber: string;
  paymentStatus?: string;
  shipmentId?: string;
  shipmentStatus?: string;
  shipmentTrackingNumber?: string;
  deliveryQuote?: {
    fee: number;
    currency: string;
    promisedDeliveryWindow: string;
    expiresAt: string;
  };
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
  | HumanSupportActionFact;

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
  sellerWorkspaceStatusContext?: { merchant: MerchantRecord; store: StoreRecord; fact: SellerWorkspaceStatusToolFact };
  sellerProductContext?: { merchant: MerchantRecord; store: StoreRecord; catalogue?: SellerCatalogueListToolFact; draft?: SellerProductDraftToolFact };
};

export type ConversationOrderStatusContext = {
  order: OrderRecord;
  payment?: PaymentRecord;
  shipment?: ShipmentRecord;
  fact: OrderStatusToolFact;
};

export type ConversationSellerOrderContext = {
  merchant: MerchantRecord;
  order?: OrderRecord;
  list?: SellerOrderListToolFact;
  detail?: SellerOrderDetailToolFact;
};

export type ConversationSellerPayoutContext = {
  merchant: MerchantRecord;
  summary: SellerPayoutSummaryToolFact;
};

export type ConversationSellerCustomerContext = {
  merchant: MerchantRecord;
  list?: SellerCustomerListToolFact;
  detail?: SellerCustomerDetailToolFact;
};

export type RegisteredConversationActionAuthorization =
  | {
      kind: "pending_action";
      actorUserId: string;
      idempotencyKey: string;
      pendingAction: Pick<PendingActionRecord, "id" | "actorUserId" | "status" | "confirmationEventId">;
    }
  | {
      kind: "verified_identity";
      chatSessionId: string;
      sessionUserId: string;
      actorUserId: string;
      subjectUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "verified_buyer";
      actorUserId: string;
      idempotencyKey: string;
    }
  | {
      kind: "verified_requester";
      chatSessionId: string;
      sessionUserId: string;
      actorUserId: string;
      requesterUserId: string;
      idempotencyKey: string;
    };

export function mergeRequiredConversationTools(
  plannerTools: ConversationToolName[],
  backendTools: ConversationToolName[],
): ConversationToolName[] {
  return [...new Set([...plannerTools, ...backendTools])];
}

export function compileConversationToolPlan(requiredTools: ConversationToolName[]): CompiledConversationToolStep[] {
  const requested = new Set(requiredTools);
  const included = new Set<ConversationToolName>();
  const visiting = new Set<ConversationToolName>();
  const ordered: ConversationToolName[] = [];

  const visit = (tool: ConversationToolName): void => {
    if (included.has(tool)) return;
    if (visiting.has(tool)) throw new Error(`Conversation tool dependency cycle at ${tool}.`);
    visiting.add(tool);
    for (const dependency of CONVERSATION_TOOL_REGISTRY[tool].dependencies) visit(dependency);
    visiting.delete(tool);
    included.add(tool);
    ordered.push(tool);
  };

  for (const tool of requiredTools) visit(tool);

  return ordered.map((tool) => ({
    tool,
    ...CONVERSATION_TOOL_REGISTRY[tool],
    requested: requested.has(tool),
  }));
}

export async function executeConversationReadPlan(
  db: AppDatabase,
  input: {
    requiredTools: ConversationToolName[];
    searchQuery?: string;
    groupDealQuery?: string;
    now?: Date;
    selectedVariantId?: string;
    orderReference?: string;
    actorPhoneNumber?: string;
    actorUserId?: string;
    buyerCartId?: string;
    buyerCartReferenceStatus?: "resolved" | "missing" | "stale";
    buyerCheckoutChatSessionId?: string;
    sellerOrderId?: string;
    sellerOrderReference?: string;
    sellerOrderReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
    sellerOrderReadDetails?: (merchant: MerchantRecord, order: OrderRecord) => Promise<Omit<SellerOrderDetailToolFact, "authorization">>;
    sellerOrderListItems?: (merchant: MerchantRecord) => Promise<SellerOrderSummaryToolFact[]>;
    sellerPayoutReferenceStatus?: "resolved" | "missing" | "stale";
    sellerPayoutReadSummary?: (merchant: MerchantRecord) => Promise<Omit<SellerPayoutSummaryToolFact, "authorization">>;
    sellerCustomerId?: string;
    sellerCustomerReferenceStatus?: "resolved" | "missing" | "stale" | "ambiguous";
    sellerCustomerListItems?: (merchant: MerchantRecord) => Promise<SellerCustomerSummaryToolFact[]>;
    sellerCustomerReadDetails?: (merchant: MerchantRecord, buyerId: string) => Promise<Omit<SellerCustomerDetailToolFact, "authorization"> | undefined>;
    sellerWorkspaceReferenceStatus?: "resolved" | "missing" | "stale";
    sellerProductReferenceStatus?: "resolved" | "missing" | "stale";
    sellerProductCheckpoint?: SellerProductDraftCheckpointInput;
  },
): Promise<ConversationReadPlanResult> {
  const plan = compileConversationToolPlan(input.requiredTools);
  const results: ConversationToolExecution[] = [];
  let catalogueResults: CatalogueSearchResult[] | undefined;
  let groupDealResults: GroupDealPage[] | undefined;
  let selectedResult: CatalogueSearchResult | undefined;
  let orderStatusContext: ConversationOrderStatusContext | undefined;
  let buyerSavedCartContext: ConversationReadPlanResult["buyerSavedCartContext"];
  let buyerPendingCheckoutContext: ConversationReadPlanResult["buyerPendingCheckoutContext"];
  let buyerPendingCheckoutChecked = false;
  let sellerOrderContext: ConversationSellerOrderContext | undefined;
  let sellerPayoutContext: ConversationSellerPayoutContext | undefined;
  let sellerCustomerContext: ConversationSellerCustomerContext | undefined;
  let sellerWorkspaceStatusContext: { merchant: MerchantRecord; store: StoreRecord; fact: SellerWorkspaceStatusToolFact } | undefined;
  let sellerProductContext: ConversationReadPlanResult["sellerProductContext"];

  for (const step of plan) {
    if (step.kind === "action") {
      results.push({ tool: step.tool, status: "deferred_action", blocker: "requires_confirmed_action_path" });
      continue;
    }

    const failedDependency = step.dependencies.find((dependency) => {
      const result = results.find((candidate) => candidate.tool === dependency);
      return result?.status === "blocked";
    });
    if (failedDependency) {
      results.push({ tool: step.tool, status: "blocked", blocker: `dependency_failed:${failedDependency}` });
      continue;
    }

    if (step.tool === "search_products") {
      if (!input.searchQuery?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "product_query_required" });
        continue;
      }
      catalogueResults = await searchPublishedProducts(db, input.searchQuery, 3);
      results.push({
        tool: step.tool,
        status: "executed",
        result: {
          query: input.searchQuery,
          matches: catalogueResults.map(catalogueToolFact),
        },
      });
      continue;
    }

    if (step.tool === "search_active_group_deals") {
      if (!input.groupDealQuery?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "group_deal_query_required" });
        continue;
      }
      groupDealResults = await searchActiveGroupDeals(db, input.groupDealQuery, { limit: 10, now: input.now });
      results.push({
        tool: step.tool,
        status: "executed",
        result: { query: input.groupDealQuery, deals: groupDealResults.map(groupDealToolFact) },
      });
      continue;
    }

    if (step.tool === "get_product_details") {
      selectedResult = input.selectedVariantId
        ? await publishedCatalogueVariant(db, input.selectedVariantId)
        : catalogueResults?.length === 1
          ? catalogueResults[0]
          : undefined;
      if (!selectedResult) {
        results.push({ tool: step.tool, status: "blocked", blocker: "exact_product_selection_required" });
        continue;
      }
      results.push({ tool: step.tool, status: "executed", result: catalogueToolFact(selectedResult) });
      continue;
    }

    if (step.tool === "check_inventory") {
      const inventory = (selectedResult ? [selectedResult] : catalogueResults ?? []).map((item) => ({
        productId: item.product.id,
        variantId: item.variant.id,
        availableForSale: item.availableForSale,
      }));
      if (inventory.length === 0) {
        results.push({ tool: step.tool, status: "blocked", blocker: "published_in_stock_product_required" });
        continue;
      }
      results.push({ tool: step.tool, status: "executed", result: { inventory } });
      continue;
    }

    if (step.tool === "get_seller_reputation") {
      const candidates = selectedResult ? [selectedResult] : catalogueResults ?? [];
      const merchants = uniqueBy(candidates, (item) => item.merchantId);
      if (merchants.length === 0) {
        results.push({ tool: step.tool, status: "blocked", blocker: "published_seller_required" });
        continue;
      }
      const reputation: Array<{ merchantId: string; merchantName: string; verificationStatus: string; reviews: ReviewSummary }> = [];
      for (const item of merchants) {
        reputation.push({
          merchantId: item.merchantId,
          merchantName: item.merchantName,
          verificationStatus: item.merchantVerificationStatus,
          reviews: await reviewSummaryForMerchant(db, item.merchantId),
        });
      }
      results.push({ tool: step.tool, status: "executed", result: { merchants: reputation } });
      continue;
    }

    if (step.tool === "get_delivery_options") {
      results.push({ tool: step.tool, status: "blocked", blocker: "exact_address_and_current_quote_required" });
      continue;
    }

    if (step.tool === "get_buyer_saved_cart") {
      if (!input.actorUserId?.trim() || !input.buyerCheckoutChatSessionId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_buyer_actor_required" });
        continue;
      }
      if (!input.buyerCartId || input.buyerCartReferenceStatus !== "resolved") {
        results.push({ tool: step.tool, status: "blocked", blocker: input.buyerCartReferenceStatus === "stale" ? "buyer_cart_reference_stale" : "buyer_cart_reference_required" });
        continue;
      }
      const cart = await getBuyerCart(db, input.buyerCartId, input.actorUserId);
      if (!cart || cart.buyerId !== input.actorUserId || cart.status !== "active") {
        results.push({ tool: step.tool, status: "blocked", blocker: "buyer_cart_not_active_or_not_owned" });
        continue;
      }
      const items: BuyerSavedCartToolFact["items"] = [];
      for (const item of cart.items) {
        const current = await publishedCatalogueVariant(db, item.productVariantId);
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
        authorization: { kind: "verified_buyer", chatSessionId: input.buyerCheckoutChatSessionId, actorUserId: input.actorUserId, subjectBuyerId: cart.buyerId },
        cartId: cart.id,
        cartVersion: cart.version,
        status: cart.status,
        merchantId: cart.merchantId,
        itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: cart.items.length,
        subtotal: cart.subtotal,
        currency: cart.currency,
        items,
        readyForAddress: items.length > 0 && items.every((item) => item.currentlySellable && item.currentUnitPrice === item.savedUnitPrice),
      };
      buyerSavedCartContext = { cart, fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "get_buyer_pending_checkout") {
      if (!input.actorUserId?.trim() || !input.buyerCheckoutChatSessionId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_buyer_checkout_context_required" });
        continue;
      }
      buyerPendingCheckoutChecked = true;
      const authorization: BuyerReadAuthorization = { kind: "verified_buyer", chatSessionId: input.buyerCheckoutChatSessionId, actorUserId: input.actorUserId, subjectBuyerId: input.actorUserId };
      const action = await latestOpenPendingAction<PendingPlaceOrderPayload>(db, input.buyerCheckoutChatSessionId, "place_order");
      if (!action) {
        results.push({ tool: step.tool, status: "executed", result: { authorization, state: "not_started" } });
        continue;
      }
      if (action.actorUserId !== input.actorUserId || action.payload.buyerId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "pending_checkout_not_owned" });
        continue;
      }
      const cart = action.payload.cartId ? await getBuyerCart(db, action.payload.cartId, input.actorUserId) : undefined;
      const items = action.payload.items?.length ? action.payload.items : [{
        productId: action.payload.productId,
        productVariantId: action.payload.productVariantId,
        productTitle: action.payload.productTitle,
        quantity: action.payload.quantity,
        unitPrice: action.payload.priceVersion.unitPrice,
        variantUpdatedAt: action.payload.priceVersion.variantUpdatedAt,
        availableForSale: action.payload.stockVersion.availableForSale,
      }];
      const quoteCurrent = Date.parse(action.payload.deliveryQuote.expiresAt) > (input.now ?? new Date()).getTime();
      const cartVersionMatches = !action.payload.cartId || Boolean(cart && cart.status === "active" && cart.version === action.payload.cartVersion);
      let itemsCurrent = true;
      for (const item of items) {
        const current = await publishedCatalogueVariant(db, item.productVariantId);
        if (!current
          || current.variant.price !== item.unitPrice
          || current.variant.updatedAt !== item.variantUpdatedAt
          || current.availableForSale < item.quantity) {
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
        deliveryArea: { city: action.payload.stagedAddress.city, state: action.payload.stagedAddress.state, country: action.payload.stagedAddress.country },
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
        readyForConfirmation: action.status === "awaiting_confirmation" && quoteCurrent && cartVersionMatches && itemsCurrent,
      };
      buyerPendingCheckoutContext = { action, fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "list_seller_catalogue" || step.tool === "get_seller_product_draft") {
      if (!input.actorUserId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_actor_required" });
        continue;
      }
      const merchant = await merchantForOwner(db, input.actorUserId);
      if (!merchant || merchant.ownerUserId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_workspace_required" });
        continue;
      }
      const store = await storeForMerchant(db, merchant.id);
      if (!store || store.merchantId !== merchant.id) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_store_required" });
        continue;
      }
      const authorization: SellerProductAuthorization = {
        kind: "verified_seller",
        actorUserId: input.actorUserId,
        merchantOwnerUserId: merchant.ownerUserId,
        merchantId: merchant.id,
      };
      if (step.tool === "list_seller_catalogue") {
        const summary = await catalogueSummaryForStore(db, store.id);
        const catalogue = await sellerCatalogueForStore(db, store.id);
        const fact: SellerCatalogueListToolFact = {
          authorization,
          merchantId: merchant.id,
          store: { id: store.id, name: store.name, status: store.status },
          summary,
          items: catalogue.map((item) => ({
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
        };
        sellerProductContext = { merchant, store, catalogue: fact };
        results.push({ tool: step.tool, status: "executed", result: fact });
        continue;
      }
      if (input.sellerProductReferenceStatus !== "resolved") {
        results.push({ tool: step.tool, status: "blocked", blocker: input.sellerProductReferenceStatus === "stale" ? "seller_product_reference_stale" : "seller_product_reference_missing" });
        continue;
      }
      const checkpoint = input.sellerProductCheckpoint;
      const draft = checkpoint?.productCreation;
      if (!checkpoint || checkpoint.merchantId !== merchant.id || checkpoint.storeId !== store.id || !draft || (draft.step !== "details" && draft.step !== "confirm")) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_product_checkpoint_not_found_or_not_owned" });
        continue;
      }
      if (draft.step === "confirm" && (!draft.title?.trim() || !draft.category?.trim() || !draft.description?.trim() || !Number.isInteger(draft.price) || draft.price! <= 0 || !Number.isInteger(draft.stock) || draft.stock! < 0)) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_product_checkpoint_invalid" });
        continue;
      }
      const fact: SellerProductDraftToolFact = {
        authorization,
        merchantId: merchant.id,
        store: { id: store.id, name: store.name, status: store.status },
        listingState: draft.step === "confirm" ? "ready_for_confirmation" : "collecting_details",
        ...(draft.productId ? { persistedProductId: draft.productId } : {}),
        ...(draft.variantId ? { persistedVariantId: draft.variantId } : {}),
        draft: {
          step: draft.step,
          ...(draft.checkpointId ? { checkpointId: draft.checkpointId } : {}),
          ...(draft.title ? { title: draft.title } : {}),
          ...(draft.category ? { category: draft.category } : {}),
          ...(draft.description ? { description: draft.description } : {}),
          ...(draft.price !== undefined ? { price: draft.price } : {}),
          ...(draft.stock !== undefined ? { stock: draft.stock } : {}),
          ...(draft.imageUrl ? { imageUrl: draft.imageUrl } : {}),
        },
      };
      sellerProductContext = { merchant, store, draft: fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "get_seller_workspace_status") {
      if (!input.actorUserId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_actor_required" });
        continue;
      }
      if (input.sellerWorkspaceReferenceStatus && input.sellerWorkspaceReferenceStatus !== "resolved") {
        results.push({ tool: step.tool, status: "blocked", blocker: input.sellerWorkspaceReferenceStatus === "stale" ? "seller_workspace_reference_stale" : "seller_workspace_reference_missing" });
        continue;
      }
      const merchant = await merchantForOwner(db, input.actorUserId);
      if (!merchant || merchant.ownerUserId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_workspace_required" });
        continue;
      }
      const store = await storeForMerchant(db, merchant.id);
      if (!store || store.merchantId !== merchant.id) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_store_required" });
        continue;
      }
      const workspaceInactive = ["paused", "suspended"].includes(merchant.status) || ["paused", "suspended"].includes(store.status);
      const reason = workspaceInactive
        ? "workspace_inactive" as const
        : merchant.verificationStatus === "verified"
          ? "already_verified" as const
          : merchant.verificationStatus === "pending"
            ? "verification_pending" as const
            : merchant.verificationStatus === "suspended"
              ? "verification_suspended" as const
              : "verification_available" as const;
      const available = !workspaceInactive && !["verified", "suspended"].includes(merchant.verificationStatus);
      const authorization: SellerPayoutAuthorization = { kind: "verified_seller", actorUserId: input.actorUserId, merchantOwnerUserId: merchant.ownerUserId, merchantId: merchant.id };
      const fact: SellerWorkspaceStatusToolFact = {
        authorization,
        merchantId: merchant.id,
        merchantName: merchant.businessName,
        merchantStatus: merchant.status,
        verificationStatus: merchant.verificationStatus,
        storeId: store.id,
        storeName: store.name,
        storeStatus: store.status,
        protectedNextStep: { available, ...(available ? { destination: "/seller/payout-verification" as const } : {}), reason },
      };
      sellerWorkspaceStatusContext = { merchant, store, fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "get_seller_payout_summary") {
      if (!input.actorUserId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_actor_required" });
        continue;
      }
      const merchant = await merchantForOwner(db, input.actorUserId);
      if (!merchant || merchant.ownerUserId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_workspace_required" });
        continue;
      }
      if (input.sellerPayoutReferenceStatus && input.sellerPayoutReferenceStatus !== "resolved") {
        results.push({
          tool: step.tool,
          status: "blocked",
          blocker: input.sellerPayoutReferenceStatus === "stale" ? "seller_payout_reference_stale" : "seller_payout_reference_missing",
        });
        continue;
      }
      if (!input.sellerPayoutReadSummary) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_payout_read_unavailable" });
        continue;
      }
      const authorization: SellerPayoutAuthorization = {
        kind: "verified_seller",
        actorUserId: input.actorUserId,
        merchantOwnerUserId: merchant.ownerUserId,
        merchantId: merchant.id,
      };
      const fact: SellerPayoutSummaryToolFact = {
        authorization,
        ...await input.sellerPayoutReadSummary(merchant),
      };
      sellerPayoutContext = { merchant, summary: fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "list_seller_customers" || step.tool === "get_seller_customer") {
      if (!input.actorUserId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_actor_required" });
        continue;
      }
      const merchant = await merchantForOwner(db, input.actorUserId);
      if (!merchant || merchant.ownerUserId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_workspace_required" });
        continue;
      }
      const authorization: SellerCustomerAuthorization = {
        kind: "verified_seller",
        actorUserId: input.actorUserId,
        merchantOwnerUserId: merchant.ownerUserId,
        merchantId: merchant.id,
      };
      if (step.tool === "list_seller_customers") {
        if (!input.sellerCustomerListItems) {
          results.push({ tool: step.tool, status: "blocked", blocker: "seller_customer_read_unavailable" });
          continue;
        }
        const fact: SellerCustomerListToolFact = { authorization, customers: await input.sellerCustomerListItems(merchant) };
        sellerCustomerContext = { merchant, list: fact };
        results.push({ tool: step.tool, status: "executed", result: fact });
        continue;
      }
      if (input.sellerCustomerReferenceStatus && input.sellerCustomerReferenceStatus !== "resolved") {
        results.push({
          tool: step.tool,
          status: "blocked",
          blocker: input.sellerCustomerReferenceStatus === "stale" ? "seller_customer_reference_stale" : `seller_customer_reference_${input.sellerCustomerReferenceStatus}`,
        });
        continue;
      }
      if (!input.sellerCustomerId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_customer_reference_missing" });
        continue;
      }
      const detail = await input.sellerCustomerReadDetails?.(merchant, input.sellerCustomerId);
      if (!detail) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_customer_not_found_or_not_owned" });
        continue;
      }
      const fact: SellerCustomerDetailToolFact = { authorization, ...detail };
      sellerCustomerContext = { merchant, detail: fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (step.tool === "list_seller_orders" || step.tool === "get_seller_order") {
      if (!input.actorUserId?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_actor_required" });
        continue;
      }
      const merchant = await merchantForOwner(db, input.actorUserId);
      if (!merchant || merchant.ownerUserId !== input.actorUserId) {
        results.push({ tool: step.tool, status: "blocked", blocker: "verified_seller_workspace_required" });
        continue;
      }
      const authorization: SellerOrderAuthorization = {
        kind: "verified_seller",
        actorUserId: input.actorUserId,
        merchantOwnerUserId: merchant.ownerUserId,
        merchantId: merchant.id,
      };
      if (step.tool === "list_seller_orders") {
        const orders = input.sellerOrderListItems
          ? await input.sellerOrderListItems(merchant)
          : (await ordersForMerchant(db, merchant.id)).slice(0, 5).map(sellerOrderSummaryFact);
        const fact: SellerOrderListToolFact = { authorization, orders };
        sellerOrderContext = { merchant, list: fact };
        results.push({ tool: step.tool, status: "executed", result: fact });
        continue;
      }
      if (input.sellerOrderReferenceStatus && input.sellerOrderReferenceStatus !== "resolved") {
        results.push({
          tool: step.tool,
          status: "blocked",
          blocker: input.sellerOrderReferenceStatus === "stale" ? "seller_order_reference_stale" : `seller_order_reference_${input.sellerOrderReferenceStatus}`,
        });
        continue;
      }
      let order: OrderRecord | undefined;
      if (!input.sellerOrderId && !input.sellerOrderReference?.trim()) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_order_reference_missing" });
        continue;
      }
      if (input.sellerOrderId) {
        try {
          const candidate = await getOrder(db, input.sellerOrderId);
          if (candidate.merchantId === merchant.id) order = candidate;
        } catch {
          order = undefined;
        }
      } else if (input.sellerOrderReference?.trim()) {
        order = await getMerchantOrderByNumber(db, merchant.id, input.sellerOrderReference.trim().toUpperCase());
      }
      if (!order) {
        results.push({ tool: step.tool, status: "blocked", blocker: "seller_order_not_found_or_not_owned" });
        continue;
      }
      const detail = input.sellerOrderReadDetails
        ? await input.sellerOrderReadDetails(merchant, order)
        : { ...sellerOrderSummaryFact(order), buyerPhoneNumber: "Unavailable" };
      const fact: SellerOrderDetailToolFact = { authorization, ...detail };
      sellerOrderContext = { merchant, order, detail: fact };
      results.push({ tool: step.tool, status: "executed", result: fact });
      continue;
    }

    if (!input.orderReference?.trim()) {
      results.push({ tool: step.tool, status: "blocked", blocker: "order_reference_required" });
      continue;
    }
    if (!input.actorPhoneNumber?.trim()) {
      results.push({ tool: step.tool, status: "blocked", blocker: "verified_buyer_identity_required" });
      continue;
    }
    if (!input.actorUserId?.trim()) {
      results.push({ tool: step.tool, status: "blocked", blocker: "verified_buyer_actor_required" });
      continue;
    }
    const order = await getOrderByNumber(db, input.orderReference.trim().toUpperCase());
    const buyer = order ? await getUser(db, order.buyerId) : undefined;
    if (!order || !buyer || buyer.id !== input.actorUserId
      || normalizeNigerianWhatsAppPhone(buyer.phoneNumber) !== normalizeNigerianWhatsAppPhone(input.actorPhoneNumber)) {
      results.push({ tool: step.tool, status: "blocked", blocker: "order_not_found_or_not_owned" });
      continue;
    }
    const payment = await paymentForOrder(db, order.id);
    const shipment = await shipmentForOrder(db, order.id);
    const fact: OrderStatusToolFact = {
      authorization: { kind: "verified_buyer", actorUserId: input.actorUserId, subjectBuyerId: order.buyerId },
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
    };
    orderStatusContext = { order, payment, shipment, fact };
    results.push({
      tool: step.tool,
      status: "executed",
      result: fact,
    });
  }

  const executed = results.filter((result) => result.status === "executed").map((result) => result.tool);
  const missing = [...new Set(input.requiredTools)].filter((tool) => !executed.includes(tool));
  return { plan, results, executed, missing, catalogueResults, groupDealResults, orderStatusContext, buyerSavedCartContext, buyerPendingCheckoutContext, buyerPendingCheckoutChecked, sellerOrderContext, sellerPayoutContext, sellerCustomerContext, sellerWorkspaceStatusContext, sellerProductContext };
}

export async function executeRegisteredConversationAction<T>(input: {
  tool: Extract<ConversationToolName, "join_group_deal" | "update_buyer_cart" | "accept_checkout_quote" | "create_order" | "initiate_payment" | "cancel_order" | "request_refund" | "create_review" | "record_privacy_request" | "request_human_support">;
  authorization: RegisteredConversationActionAuthorization;
  execute: () => Promise<T>;
  summarize: (value: T) => ConversationToolResult;
}): Promise<{ value: T; execution: ConversationToolExecution }> {
  const definition = CONVERSATION_TOOL_REGISTRY[input.tool];
  if (definition.kind !== "action") throw new Error(`${input.tool} is not a registered conversation action.`);
  if (definition.authorization !== input.authorization.kind) {
    throw new Error(`${input.tool} requires ${definition.authorization} authorization.`);
  }
  if (!input.authorization.actorUserId.trim() || !input.authorization.idempotencyKey.trim()) {
    throw new Error(`${input.tool} requires an actor and idempotency key.`);
  }
  if (definition.authorization === "verified_identity") {
    if (input.authorization.kind !== "verified_identity"
      || !input.authorization.chatSessionId.trim()
      || input.authorization.actorUserId !== input.authorization.sessionUserId
      || input.authorization.actorUserId !== input.authorization.subjectUserId) {
      throw new Error(`${input.tool} requires the exact verified session subject.`);
    }
    if (input.authorization.idempotencyKey !== `privacy-deletion:${input.authorization.subjectUserId}`) {
      throw new Error(`${input.tool} requires a stable subject idempotency key.`);
    }
  }
  if (definition.authorization === "verified_requester") {
    if (input.authorization.kind !== "verified_requester"
      || !input.authorization.chatSessionId.trim()
      || input.authorization.actorUserId !== input.authorization.sessionUserId
      || input.authorization.actorUserId !== input.authorization.requesterUserId) {
      throw new Error(`${input.tool} requires the exact verified session requester.`);
    }
    if (input.authorization.idempotencyKey !== `support-request:${input.authorization.chatSessionId}:${input.authorization.requesterUserId}`) {
      throw new Error(`${input.tool} requires a stable session requester idempotency key.`);
    }
  }
  if (definition.idempotency === "pending_action") {
    if (input.authorization.kind !== "pending_action"
      || input.authorization.pendingAction.status !== "executing"
      || input.authorization.pendingAction.actorUserId !== input.authorization.actorUserId
      || input.authorization.idempotencyKey !== input.authorization.pendingAction.id
      || !input.authorization.pendingAction.confirmationEventId?.trim()) {
      throw new Error(`${input.tool} requires a claimed pending action and confirmation event.`);
    }
  }
  const value = await input.execute();
  return { value, execution: { tool: input.tool, status: "executed", result: input.summarize(value) } };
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

export function catalogueToolFact(item: CatalogueSearchResult): CatalogueToolFact {
  return {
    productId: item.product.id,
    variantId: item.variant.id,
    storeId: item.storeId,
    title: item.product.title,
    variantName: item.variant.name,
    price: item.variant.price,
    availableForSale: item.availableForSale,
    merchantId: item.merchantId,
    merchantName: item.merchantName,
    merchantVerificationStatus: item.merchantVerificationStatus,
  };
}

export function groupDealToolFact(page: GroupDealPage): GroupDealToolFact {
  return {
    dealId: page.deal.id,
    code: page.deal.code,
    title: page.deal.title,
    regularPrice: page.deal.regularPrice,
    discountedPrice: page.deal.discountedPrice,
    currency: page.deal.currency,
    remainingToSuccess: page.remainingToSuccess,
    deadlineAt: page.deal.deadlineAt,
    status: page.deal.status,
    productId: page.product.id,
    variantId: page.deal.productVariantId,
    availableForSale: page.product.availableForSale,
    storeId: page.store.id,
    storeName: page.store.name,
    merchantId: page.merchant.id,
    merchantName: page.merchant.businessName,
    merchantVerificationStatus: page.merchant.verificationStatus,
  };
}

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

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
