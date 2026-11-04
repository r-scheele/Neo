import assert from "node:assert/strict";
import test from "node:test";

import {
  createAuditStamp,
  createOrderReference,
  createSortableId,
  formatMoney,
  isCreatorPayoutAccountStatus,
  isCreatorVerificationStatus,
  isAffiliateLinkStatus,
  isAttributionEventType,
  isCampaignCommissionType,
  isCampaignStatus,
  isCurrency,
  isCartStatus,
  isDisputeStatus,
  isKycLevel,
  isMerchantStatus,
  isMerchantVerificationStatus,
  isOrderStatus,
  isPaymentMethod,
  isPayoutRecipientType,
  isPayoutStatus,
  isPaymentProviderName,
  isPaymentStatus,
  isProductStatus,
  isProductVariantStatus,
  isShipmentStatus,
  isSourceChannel,
  isStoreStatus,
  isUserRole,
  isInventoryLedgerType,
  isLogisticsProviderName,
  ORDER_STATUSES,
} from "../src/shared/domain";

test("validates shared role and status values", () => {
  assert.equal(isUserRole("merchant_owner"), true);
  assert.equal(isUserRole("admin"), false);
  assert.equal(isCreatorVerificationStatus("verified"), true);
  assert.equal(isCreatorVerificationStatus("approved"), false);
  assert.equal(isCreatorPayoutAccountStatus("unsubmitted"), true);
  assert.equal(isCreatorPayoutAccountStatus("active"), false);
  assert.equal(isCampaignStatus("active"), true);
  assert.equal(isCampaignStatus("published"), false);
  assert.equal(isCampaignCommissionType("percentage"), true);
  assert.equal(isCampaignCommissionType("commission"), false);
  assert.equal(isAffiliateLinkStatus("paused"), true);
  assert.equal(isAffiliateLinkStatus("expired"), false);
  assert.equal(isAttributionEventType("order_created"), true);
  assert.equal(isAttributionEventType("purchase"), false);
  assert.equal(isMerchantVerificationStatus("verified"), true);
  assert.equal(isMerchantVerificationStatus("approved"), false);
  assert.equal(isKycLevel("bank_verified"), true);
  assert.equal(isKycLevel("bank"), false);
  assert.equal(isMerchantStatus("active"), true);
  assert.equal(isMerchantStatus("published"), false);
  assert.equal(isStoreStatus("paused"), true);
  assert.equal(isStoreStatus("hidden"), false);
  assert.equal(isProductStatus("published"), true);
  assert.equal(isProductStatus("active"), false);
  assert.equal(isProductVariantStatus("out_of_stock"), true);
  assert.equal(isProductVariantStatus("published"), false);
  assert.equal(isInventoryLedgerType("order_reserved"), true);
  assert.equal(isInventoryLedgerType("reserved"), false);
  assert.equal(isCartStatus("converted"), true);
  assert.equal(isCartStatus("paid"), false);
  assert.equal(isSourceChannel("whatsapp"), true);
  assert.equal(isSourceChannel("mobile"), false);
  assert.equal(isOrderStatus("ready_for_dispatch"), true);
  assert.equal(isOrderStatus("ready"), false);
  assert.equal(isPaymentStatus("confirmed"), true);
  assert.equal(isPaymentStatus("paid"), false);
  assert.equal(isPayoutRecipientType("merchant"), true);
  assert.equal(isPayoutRecipientType("buyer"), false);
  assert.equal(isPayoutStatus("eligible"), true);
  assert.equal(isPayoutStatus("released"), false);
  assert.equal(isPaymentProviderName("mock"), true);
  assert.equal(isPaymentProviderName("stripe"), false);
  assert.equal(isPaymentMethod("bank_transfer"), true);
  assert.equal(isPaymentMethod("cash"), false);
  assert.equal(isLogisticsProviderName("mock"), true);
  assert.equal(isLogisticsProviderName("dhl"), false);
  assert.equal(isShipmentStatus("pickup_scheduled"), true);
  assert.equal(isShipmentStatus("out_for_delivery"), false);
  assert.equal(isDisputeStatus("merchant_response_requested"), true);
  assert.equal(isDisputeStatus("waiting"), false);
});

test("keeps documented order status order", () => {
  assert.deepEqual(ORDER_STATUSES.slice(0, 4), ["draft", "awaiting_stock_confirmation", "awaiting_payment", "payment_pending"]);
  assert.deepEqual(ORDER_STATUSES.slice(-4), ["cancelled", "refund_requested", "refunded", "disputed"]);
});

test("formats NGN minor units", () => {
  assert.equal(isCurrency("NGN"), true);
  assert.match(formatMoney(1_850_000), /18,500\.00/);
  assert.match(formatMoney(0), /0\.00/);
});

test("rejects unsupported currencies and non-integer money", () => {
  assert.throws(() => formatMoney(1_000, "USD"), /Unsupported currency/);
  assert.throws(() => formatMoney(10.5), /integer minor-unit/);
});

test("creates deterministic order references for tests", () => {
  const reference = createOrderReference(new Date("2026-07-04T10:20:30.000Z"), () => "ab-123456-extra");

  assert.equal(reference, "NEO-20260704-AB123456");
});

test("rejects weak order reference suffixes", () => {
  assert.throws(() => createOrderReference(new Date("2026-07-04T10:20:30.000Z"), () => "x"), /at least 6/);
});

test("creates audit stamps with ISO timestamps", () => {
  assert.deepEqual(createAuditStamp("system", " phase-runner ", new Date("2026-07-04T10:20:30.000Z")), {
    actorType: "system",
    actorId: "phase-runner",
    createdAt: "2026-07-04T10:20:30.000Z",
  });
});

test("creates sortable UUIDs for records that share a timestamp", () => {
  const timestamp = new Date("2026-07-15T10:20:30.000Z");
  const first = createSortableId(timestamp);
  const second = createSortableId(timestamp);

  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(first < second, true);
});
