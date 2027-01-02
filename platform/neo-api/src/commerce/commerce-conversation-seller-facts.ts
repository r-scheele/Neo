import type { MerchantRecord, StoreRecord } from "./commerce";
import type {
  MerchantStatus,
  MerchantVerificationStatus,
  ProductStatus,
  ProductVariantStatus,
  StoreStatus,
} from "../shared/domain";
import type { OrderRecord } from "./orders";

export type SellerReadAuthorization = {
  kind: "verified_seller";
  actorUserId: string;
  merchantOwnerUserId: string;
  merchantId: string;
};

export type SellerProviderFactSource = {
  providerId: string;
  externalAccountId: string;
  externalEntityId: string;
  observedAt: string;
  freshUntil: string;
};

export type SellerOrderAuthorization = SellerReadAuthorization;
export type SellerPayoutAuthorization = SellerReadAuthorization;
export type SellerCustomerAuthorization = SellerReadAuthorization;
export type SellerProductAuthorization = SellerReadAuthorization;

export type SellerCatalogueItemToolFact = {
  productId: string;
  title: string;
  status: ProductStatus;
  basePrice: number;
  currency: string;
  availableForSale: number;
  providerSource?: SellerProviderFactSource;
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
  providerGrounded?: true;
};

export type SellerProductDraftCheckpointInput = {
  merchantId?: string;
  storeId?: string;
  productCreation?: {
    step: "details" | "confirm" | "completed";
    checkpointId?: string;
    publishConfirmationFor?: string;
    title?: string;
    category?: string;
    description?: string;
    price?: number;
    stock?: number;
    imageUrl?: string;
    pendingImageUrl?: string;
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
    publishConfirmationFor?: string;
    title?: string;
    category?: string;
    description?: string;
    price?: number;
    stock?: number;
    imageUrl?: string;
    pendingImageUrl?: string;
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
  latestOrder?: { orderId: string; orderNumber: string; orderStatus: string };
};

export type SellerPayoutSummaryToolFact = {
  authorization: SellerPayoutAuthorization;
  currency: "NGN";
  itemCount: number;
  totals: Partial<Record<"pending" | "eligible" | "held" | "processing" | "paid" | "failed", number>>;
  heldBalance: number;
  availableBalance: number;
  waitingReason?: string;
  eligibilityStatus: "not_started" | "ineligible" | "pending_review" | "cooling" | "eligible" | "rejected" | "revoked";
  eligibilityReason: string;
  coolingUntil?: string;
  latestTransfer?: {
    attemptId: string;
    amount: number;
    status: "submitted" | "checking" | "paid" | "failed" | "reversed";
    updatedAt: string;
  };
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
  paymentStatus?: string;
  providerSource?: SellerProviderFactSource;
};

export type SellerOrderListToolFact = {
  authorization: SellerOrderAuthorization;
  orders: SellerOrderSummaryToolFact[];
  providerGrounded?: true;
  salesSummary?: {
    orderCount: number;
    itemCount: number;
    gross: number;
    currency: string;
    from: string;
    to: string;
    providerSource: SellerProviderFactSource;
  };
};

export type SellerOrderDetailToolFact = SellerOrderSummaryToolFact & {
  authorization: SellerOrderAuthorization;
  buyerPhoneNumber: string;
  paymentStatus?: string;
  shipmentId?: string;
  shipmentStatus?: string;
  shipmentTrackingNumber?: string;
  deliveryQuote?: { fee: number; currency: string; promisedDeliveryWindow: string; expiresAt: string };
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

export type ConversationSellerWorkspaceStatusContext = {
  merchant: MerchantRecord;
  store: StoreRecord;
  fact: SellerWorkspaceStatusToolFact;
};

export type ConversationSellerProductContext = {
  merchant: MerchantRecord;
  store: StoreRecord;
  catalogue?: SellerCatalogueListToolFact;
  draft?: SellerProductDraftToolFact;
};

export type CommerceSellerReadFact =
  | SellerCatalogueListToolFact
  | SellerProductDraftToolFact
  | SellerWorkspaceStatusToolFact
  | SellerPayoutSummaryToolFact
  | SellerCustomerListToolFact
  | SellerCustomerDetailToolFact
  | SellerOrderListToolFact
  | SellerOrderDetailToolFact;
