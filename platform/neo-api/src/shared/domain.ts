import { randomBytes, randomUUID } from "node:crypto";

export const USER_ROLES = ["buyer", "merchant_owner", "merchant_staff", "creator", "support_admin", "ops_admin", "super_admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const CREATOR_VERIFICATION_STATUSES = ["unverified", "pending", "verified", "rejected", "suspended"] as const;
export type CreatorVerificationStatus = (typeof CREATOR_VERIFICATION_STATUSES)[number];

export const CREATOR_PAYOUT_ACCOUNT_STATUSES = ["unsubmitted", "pending", "verified", "rejected"] as const;
export type CreatorPayoutAccountStatus = (typeof CREATOR_PAYOUT_ACCOUNT_STATUSES)[number];

export const CAMPAIGN_STATUSES = ["draft", "active", "paused", "ended"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_COMMISSION_TYPES = ["percentage", "fixed"] as const;
export type CampaignCommissionType = (typeof CAMPAIGN_COMMISSION_TYPES)[number];

export const AFFILIATE_LINK_STATUSES = ["active", "paused", "disabled"] as const;
export type AffiliateLinkStatus = (typeof AFFILIATE_LINK_STATUSES)[number];

export const ATTRIBUTION_EVENT_TYPES = ["click", "whatsapp_open", "cart_created", "order_created", "order_paid"] as const;
export type AttributionEventType = (typeof ATTRIBUTION_EVENT_TYPES)[number];

export const GROUP_DEAL_STATUSES = ["active", "successful", "expired", "cancelled"] as const;
export type GroupDealStatus = (typeof GROUP_DEAL_STATUSES)[number];

export const GROUP_DEAL_PARTICIPANT_STATUSES = ["joined", "converted"] as const;
export type GroupDealParticipantStatus = (typeof GROUP_DEAL_PARTICIPANT_STATUSES)[number];

export const MERCHANT_VERIFICATION_STATUSES = ["unverified", "pending", "verified", "rejected", "suspended"] as const;
export type MerchantVerificationStatus = (typeof MERCHANT_VERIFICATION_STATUSES)[number];

export const KYC_LEVELS = ["none", "basic", "bank_verified", "identity_verified", "business_verified"] as const;
export type KycLevel = (typeof KYC_LEVELS)[number];

export const MERCHANT_STATUSES = ["draft", "active", "paused", "suspended"] as const;
export type MerchantStatus = (typeof MERCHANT_STATUSES)[number];

export const STORE_STATUSES = ["draft", "active", "paused", "suspended"] as const;
export type StoreStatus = (typeof STORE_STATUSES)[number];

export const PRODUCT_STATUSES = ["draft", "published", "hidden", "out_of_stock"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const PRODUCT_VARIANT_STATUSES = ["active", "inactive", "out_of_stock"] as const;
export type ProductVariantStatus = (typeof PRODUCT_VARIANT_STATUSES)[number];

export const INVENTORY_LEDGER_TYPES = ["initial_stock", "manual_adjustment", "order_reserved", "order_cancelled", "dispatched", "returned"] as const;
export type InventoryLedgerType = (typeof INVENTORY_LEDGER_TYPES)[number];

export const CART_STATUSES = ["active", "converted", "abandoned", "expired"] as const;
export type CartStatus = (typeof CART_STATUSES)[number];

export const SOURCE_CHANNELS = ["whatsapp", "web", "affiliate"] as const;
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export const ORDER_STATUSES = [
  "draft",
  "awaiting_stock_confirmation",
  "awaiting_payment",
  "payment_pending",
  "paid",
  "accepted",
  "preparing",
  "ready_for_dispatch",
  "dispatched",
  "in_transit",
  "delivered",
  "completed",
  "cancelled",
  "refund_requested",
  "refunded",
  "disputed",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ["initiated", "pending", "confirmed", "failed", "expired", "refunded", "partially_refunded"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYOUT_RECIPIENT_TYPES = ["merchant", "creator"] as const;
export type PayoutRecipientType = (typeof PAYOUT_RECIPIENT_TYPES)[number];

export const PAYOUT_STATUSES = ["pending", "eligible", "processing", "paid", "failed", "held"] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const PAYMENT_PROVIDERS = ["paystack", "flutterwave", "manual", "mock"] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_METHODS = ["bank_transfer", "card", "ussd", "payment_link", "virtual_account"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const LOGISTICS_PROVIDERS = ["sendbox", "kwik", "manual", "mock"] as const;
export type LogisticsProviderName = (typeof LOGISTICS_PROVIDERS)[number];

export const SHIPMENT_STATUSES = [
  "quote_requested",
  "quoted",
  "booked",
  "pickup_scheduled",
  "picked_up",
  "in_transit",
  "delivered",
  "failed",
  "returned",
] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

export const DISPUTE_STATUSES = [
  "opened",
  "evidence_requested",
  "under_review",
  "merchant_response_requested",
  "approved",
  "rejected",
  "refunded",
  "replacement_pending",
  "escalated",
  "closed",
] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

export const DISPUTE_TYPES = ["wrong_item", "damaged", "not_delivered", "late_delivery", "fake_product", "missing_item", "other"] as const;
export type DisputeType = (typeof DISPUTE_TYPES)[number];

export const REVIEW_STATUSES = ["published", "hidden"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const DEFAULT_CURRENCY = "NGN";
export const SUPPORTED_CURRENCIES = [DEFAULT_CURRENCY] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

export const AUDIT_ACTOR_TYPES = ["system", "user", "admin", "provider"] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

/** Privacy erasure replaces a phone number with "deleted:<id>". The digits in it are not a phone number. */
export function isErasedPhone(value: string): boolean {
  return value.trim().startsWith("deleted:");
}

export function isUserRole(value: string): value is UserRole {
  return includes(USER_ROLES, value);
}

export function isCreatorVerificationStatus(value: string): value is CreatorVerificationStatus {
  return includes(CREATOR_VERIFICATION_STATUSES, value);
}

export function isCreatorPayoutAccountStatus(value: string): value is CreatorPayoutAccountStatus {
  return includes(CREATOR_PAYOUT_ACCOUNT_STATUSES, value);
}

export function isCampaignStatus(value: string): value is CampaignStatus {
  return includes(CAMPAIGN_STATUSES, value);
}

export function isCampaignCommissionType(value: string): value is CampaignCommissionType {
  return includes(CAMPAIGN_COMMISSION_TYPES, value);
}

export function isAffiliateLinkStatus(value: string): value is AffiliateLinkStatus {
  return includes(AFFILIATE_LINK_STATUSES, value);
}

export function isAttributionEventType(value: string): value is AttributionEventType {
  return includes(ATTRIBUTION_EVENT_TYPES, value);
}

export function isGroupDealStatus(value: string): value is GroupDealStatus {
  return includes(GROUP_DEAL_STATUSES, value);
}

export function isGroupDealParticipantStatus(value: string): value is GroupDealParticipantStatus {
  return includes(GROUP_DEAL_PARTICIPANT_STATUSES, value);
}

export function isMerchantVerificationStatus(value: string): value is MerchantVerificationStatus {
  return includes(MERCHANT_VERIFICATION_STATUSES, value);
}

export function isKycLevel(value: string): value is KycLevel {
  return includes(KYC_LEVELS, value);
}

export function isMerchantStatus(value: string): value is MerchantStatus {
  return includes(MERCHANT_STATUSES, value);
}

export function isStoreStatus(value: string): value is StoreStatus {
  return includes(STORE_STATUSES, value);
}

export function isProductStatus(value: string): value is ProductStatus {
  return includes(PRODUCT_STATUSES, value);
}

export function isProductVariantStatus(value: string): value is ProductVariantStatus {
  return includes(PRODUCT_VARIANT_STATUSES, value);
}

export function isInventoryLedgerType(value: string): value is InventoryLedgerType {
  return includes(INVENTORY_LEDGER_TYPES, value);
}

export function isCartStatus(value: string): value is CartStatus {
  return includes(CART_STATUSES, value);
}

export function isSourceChannel(value: string): value is SourceChannel {
  return includes(SOURCE_CHANNELS, value);
}

export function isOrderStatus(value: string): value is OrderStatus {
  return includes(ORDER_STATUSES, value);
}

export function isPaymentStatus(value: string): value is PaymentStatus {
  return includes(PAYMENT_STATUSES, value);
}

export function isPayoutRecipientType(value: string): value is PayoutRecipientType {
  return includes(PAYOUT_RECIPIENT_TYPES, value);
}

export function isPayoutStatus(value: string): value is PayoutStatus {
  return includes(PAYOUT_STATUSES, value);
}

export function isPaymentProviderName(value: string): value is PaymentProviderName {
  return includes(PAYMENT_PROVIDERS, value);
}

export function isPaymentMethod(value: string): value is PaymentMethod {
  return includes(PAYMENT_METHODS, value);
}

export function isLogisticsProviderName(value: string): value is LogisticsProviderName {
  return includes(LOGISTICS_PROVIDERS, value);
}

export function isShipmentStatus(value: string): value is ShipmentStatus {
  return includes(SHIPMENT_STATUSES, value);
}

export function isDisputeStatus(value: string): value is DisputeStatus {
  return includes(DISPUTE_STATUSES, value);
}

export function isDisputeType(value: string): value is DisputeType {
  return includes(DISPUTE_TYPES, value);
}

export function isReviewStatus(value: string): value is ReviewStatus {
  return includes(REVIEW_STATUSES, value);
}

export function isCurrency(value: string): value is Currency {
  return includes(SUPPORTED_CURRENCIES, value);
}

export function formatMoney(amountMinor: number, currency: string = DEFAULT_CURRENCY): string {
  assertMinorUnits(amountMinor);
  assertCurrency(currency);

  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100);
}

export function createOrderReference(date: Date = new Date(), randomSuffix: () => string = defaultOrderSuffix): string {
  const createdAt = toIsoTimestamp(date);
  const day = createdAt.slice(0, 10).replaceAll("-", "");
  const suffix = randomSuffix().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);

  if (suffix.length < 6) {
    throw new Error("Order reference suffix must contain at least 6 letters or numbers.");
  }

  return `NEO-${day}-${suffix}`;
}

export function toIsoTimestamp(date: Date = new Date()): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid date.");
  }

  return date.toISOString();
}

export function createAuditStamp(actorType: AuditActorType, actorId: string, date: Date = new Date()) {
  if (!includes(AUDIT_ACTOR_TYPES, actorType)) {
    throw new Error(`Unknown audit actor type: ${actorType}`);
  }

  const trimmedActorId = actorId.trim();

  if (!trimmedActorId) {
    throw new Error("Audit actor id is required.");
  }

  return {
    actorType,
    actorId: trimmedActorId,
    createdAt: toIsoTimestamp(date),
  };
}

let lastSortableIdTimestamp = 0;
let sortableIdSequence = 0;

export function createSortableId(date: Date = new Date()): string {
  let timestamp = Math.max(date.getTime(), lastSortableIdTimestamp);
  if (timestamp === lastSortableIdTimestamp) {
    sortableIdSequence += 1;
    if (sortableIdSequence > 0xfff) {
      timestamp += 1;
      sortableIdSequence = 0;
    }
  } else {
    sortableIdSequence = 0;
  }
  lastSortableIdTimestamp = timestamp;

  const bytes = randomBytes(16);
  let remainingTimestamp = timestamp;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = remainingTimestamp & 0xff;
    remainingTimestamp = Math.floor(remainingTimestamp / 256);
  }
  bytes[6] = 0x70 | ((sortableIdSequence >> 8) & 0x0f);
  bytes[7] = sortableIdSequence & 0xff;
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function assertCurrency(currency: string): asserts currency is Currency {
  if (!isCurrency(currency)) {
    throw new Error(`Unsupported currency: ${currency}`);
  }
}

function assertMinorUnits(amountMinor: number): void {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new Error("Money amount must be an integer minor-unit value.");
  }
}

function defaultOrderSuffix(): string {
  return randomUUID().replaceAll("-", "").slice(0, 8);
}

function includes<const T extends readonly string[]>(values: T, value: string): value is T[number] {
  return values.includes(value);
}
