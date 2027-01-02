import "./support/block-network";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { adminDashboardPage, adminDisputeCentrePage, adminPaymentReconciliationPage, adminRiskPage, adminVerificationQueuePage } from "../src/commerce/admin";
import { adminSessionContext, adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { affiliateLinkTargetByCode, attributeOrderToAffiliateLink, attributionEventsForOrder, createAffiliateCampaign, createAffiliateLink, recordAffiliateClick } from "../src/commerce/affiliates";
import { buyerOrderSessionContext, buyerOrderSessionCookie, createBuyerOrderAuthChallenge, hasRecentBuyerOrderAuthChallenge, verifyBuyerOrderAuthChallenge } from "../src/commerce/buyer-auth";
import { applyProductTitlePriceRepairs, catalogueSummaryForStore, createProduct, createProductVariant, getProduct, getProductVariant, getPublicProductPage, getPublicStorefront, productTitlePriceRepairs, publishProduct, publishedCatalogueVariant, searchPublishedProducts, sellerCatalogueForStore } from "../src/commerce/catalog";
import { addUserRole, createAddress, createMerchant, createStore, createUser, findUserByPhoneNumber, getMerchant, getStore, getUser, merchantForOwner, storeForMerchant, updateMerchantStatus, updateMerchantVerificationStatus } from "../src/commerce/commerce";
import { createCreatorProfile } from "../src/commerce/creators";
import { copySqliteToPostgres } from "../src/shared/database-copy";
import { openDatabase, openMigrationSourceDatabase, openTestDatabase, testPostgresDatabaseUrl, runMigrations, type AppDatabase } from "../src/shared/db";
import { getReturnCase, latestReturnCaseForOrder, openReturnCase, resolveReturnCase } from "../src/commerce/disputes";
import { AmbiguousProviderError, claimNextInboxEvent, claimNextOutboxCommand, completeInboxEvent, completeOutboxCommand, enqueueOutboxCommand, failOutboxCommand, getInboxEvent, getOutboxCommand, queueSnapshot, receiveInboxEvent, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createGroupDeal, groupDealPageByCode, joinGroupDeal } from "../src/commerce/group-deals";
import { activePayoutAccountForMerchant, confirmMerchantPayoutAccount, decryptMerchantPayoutAccountNumber, mockIdentityProvider, payoutAccountsForMerchant, submitMerchantPayoutAccount } from "../src/shared/identity";
import { ACTIVE_SETTLEMENT_POLICY_VERSION } from "../src/shared/finance/settlement-policy";
import { metaCatalogItemForVariant, productVariantIdForRetailerId, syncedMetaCatalogItems, syncMetaCommerceCatalog, type MetaCatalogProvider, type MetaCatalogSyncItem } from "../src/commerce/meta-commerce";
import { cancelUnpaidOrderByBuyer, createOrderFromVariant, getMerchantOrderByNumber, getOrder, getOrderByNumber, ordersForMerchant, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { getPayment, initiatePayment, mockPaymentProvider, paymentForOrder, processPaymentWebhook, submitPaymentReceipt } from "../src/shared/payments";
import { creatorPayoutForOrder, creatorPayoutsForCreator, getPayout, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { PendingActionError, beginPendingActionExecution, cancelPendingAction, completePendingAction, createPendingCancelOrderAction, createPendingPlaceOrderAction, getPendingAction, invalidatePendingAction, latestOpenPendingAction, validatePendingActionConfirmation, type PendingPlaceOrderPayload } from "../src/shared/pending-actions";
import { createPrivacyDeletionRequest, getPrivacyRequest, privacyDeletionRequestForPhone, privacyRequestsForReview, reviewPrivacyRequest } from "../src/shared/privacy";
import { createRuntimeWorkerHandlers, deliverWhatsAppOutboxCommand, receiveWhatsAppCallback, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { consumeRateLimit } from "../src/shared/rate-limit";
import { createOrderReview, getReview, publicReviewsForMerchant, publicReviewsForProduct, reviewForOrder, reviewSummaryForMerchant, reviewSummaryForProduct } from "../src/commerce/reviews";
import { createSellerAuthChallenge, sellerSessionContext, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { confirmShipmentQuote, getShipment, getShipmentQuote, mockLogisticsProvider, processTrackingWebhook, requestShipmentQuote, shipmentForOrder, trackingEventsForShipment } from "../src/shared/shipments";
import { createPrivateUpload, findPrivateUpload, getPrivateUpload, privateUploadPath, removePrivateUpload, requirePrivateUpload, type UploadStorage } from "../src/shared/uploads";
import { findWaitlistLeadByPhone, getWaitlistLead, joinSellerWaitlist } from "../src/commerce/waitlist";
import { assignSupportCase, openSupportCase, resumeSupportCase, supportCaseEvents } from "../src/shared/support";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const postgresUrl = testPostgresDatabaseUrl();

test("async database contract uses canonical numbered parameters on PostgreSQL", async () => {
  const db = openTestDatabase();
  try {
    for (const method of ["prepare", "exec", "legacyTransaction", "runInTransaction"]) {
      assert.equal(method in db, false);
    }
    await db.execute("CREATE TABLE runtime_probe (id TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    await db.execute("INSERT INTO runtime_probe (id, value) VALUES ($1, $2)", ["probe", 1]);
    await db.transaction(async (transaction) => {
      await transaction.execute("UPDATE runtime_probe SET value = value + $1 WHERE id = $2", [2, "probe"]);
    });
    assert.equal((await db.queryOne<{ value: number }>("SELECT value FROM runtime_probe WHERE id = $1", ["probe"]))?.value, 3);
  } finally {
    await db.close();
  }
});

test("pending-action state transitions use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000111", roles: ["buyer"] });
    const sessionId = "async-pending-action-session";
    const now = "2026-07-14T08:00:00.000Z";
    await asyncOnly.execute(
      `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at)
       VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'buyer_order_confirmation_pending', NULL, $4, $5)`,
      [sessionId, buyer.id, buyer.phoneNumber, now, now],
    );
    const payload: PendingPlaceOrderPayload = {
      buyerId: buyer.id,
      merchantId: "async-pending-merchant",
      storeId: "async-pending-store",
      productId: "async-pending-product",
      productVariantId: "async-pending-variant",
      productTitle: "Async Pending Product",
      quantity: 1,
      stagedAddress: { recipientName: "Async Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Async Road", city: "Ikeja", state: "Lagos", country: "Nigeria" },
      deliveryQuote: { provider: "mock", providerReference: "async-quote", service: "Standard delivery", fee: 2_500, currency: "NGN", promisedDeliveryWindow: "2-4 business days", pickupAddressId: "async-pickup", expiresAt: "2099-07-14T09:00:00.000Z" },
      subtotal: 10_000,
      deliveryFee: 2_500,
      serviceFee: 0,
      discount: 0,
      total: 12_500,
      currency: "NGN",
      priceVersion: { unitPrice: 10_000, variantUpdatedAt: now },
      stockVersion: { availableForSale: 5, variantUpdatedAt: now },
      expiresAt: "2099-07-14T09:00:00.000Z",
    };

    const replaced = await createPendingPlaceOrderAction(asyncOnly, { chatSessionId: sessionId, actorUserId: buyer.id, payload, displayedSummary: "First summary", now });
    const action = await createPendingPlaceOrderAction(asyncOnly, { chatSessionId: sessionId, actorUserId: buyer.id, payload: { ...payload, quantity: 2 }, displayedSummary: "Replacement summary", now });
    assert.equal((await getPendingAction(asyncOnly, replaced.id)).status, "invalidated");
    assert.equal((await latestOpenPendingAction(asyncOnly, sessionId, "place_order"))?.id, action.id);
    await assert.rejects(
      () => validatePendingActionConfirmation(asyncOnly, { actionId: action.id, actionType: "place_order", chatSessionId: sessionId, actorUserId: buyer.id, payloadDigest: "0".repeat(64), now }),
      (error) => error instanceof PendingActionError && error.code === "invalid_token",
    );
    const executing = await beginPendingActionExecution(asyncOnly, { actionId: action.id, actionType: "place_order", chatSessionId: sessionId, actorUserId: buyer.id, payloadDigest: action.payloadDigest, confirmationEventId: "async-confirm", now });
    assert.equal(executing.status, "executing");
    assert.equal((await completePendingAction(asyncOnly, action.id, { orderId: "async-order" }, now)).status, "completed");
    await assert.rejects(
      () => beginPendingActionExecution(asyncOnly, { actionId: action.id, actionType: "place_order", chatSessionId: sessionId, actorUserId: buyer.id, payloadDigest: action.payloadDigest, confirmationEventId: "async-replay", now }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );

    const cancellable = await createPendingPlaceOrderAction(asyncOnly, { chatSessionId: sessionId, actorUserId: buyer.id, payload, displayedSummary: "Cancellation summary", now });
    assert.equal((await cancelPendingAction(asyncOnly, { actionId: cancellable.id, chatSessionId: sessionId, actorUserId: buyer.id, now })).status, "cancelled");
    const invalidatable = await createPendingPlaceOrderAction(asyncOnly, { chatSessionId: sessionId, actorUserId: buyer.id, payload, displayedSummary: "Invalidation summary", now });
    assert.equal((await invalidatePendingAction(asyncOnly, invalidatable.id, "Async invalidation", now)).status, "invalidated");

    const expiredPayload = { ...payload, expiresAt: "2026-07-14T08:30:00.000Z", deliveryQuote: { ...payload.deliveryQuote, expiresAt: "2026-07-14T08:30:00.000Z" } };
    const expired = await createPendingPlaceOrderAction(asyncOnly, { chatSessionId: sessionId, actorUserId: buyer.id, payload: expiredPayload, displayedSummary: "Expired summary", now });
    await assert.rejects(
      () => beginPendingActionExecution(asyncOnly, { actionId: expired.id, actionType: "place_order", chatSessionId: sessionId, actorUserId: buyer.id, payloadDigest: expired.payloadDigest, confirmationEventId: "async-expired", now: "2026-07-14T09:00:00.000Z" }),
      (error) => error instanceof PendingActionError && error.code === "expired",
    );
    assert.equal((await getPendingAction(asyncOnly, expired.id)).status, "expired");
    assert.equal(await latestOpenPendingAction(asyncOnly, sessionId, "place_order"), undefined);

    const orderCancellation = await createPendingCancelOrderAction(asyncOnly, {
      chatSessionId: sessionId,
      actorUserId: buyer.id,
      payload: { buyerId: buyer.id, orderId: "async-order", orderNumber: "NEO-20260715-ASYNC1", expectedOrderStatus: "awaiting_payment", reason: "Async cancellation", expiresAt: "2099-07-14T09:00:00.000Z" },
      displayedSummary: "Async cancellation summary",
      now,
    });
    assert.equal((await latestOpenPendingAction(asyncOnly, sessionId, "cancel_order"))?.id, orderCancellation.id);
  } finally {
    await db.close();
  }
});

test("buyer cancellation and refund-request commands use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000441", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000442", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Remedy Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Remedy Store", slug: `remedy-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Remedy Item", category: "retail", basePrice: 10_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `REMEDY-${product.id}`, name: "Default", price: 10_000, initialStock: 3 });
    await publishProduct(asyncOnly, product.id);

    const cancellationOrder = await createOrderFromVariant(asyncOnly, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const cancelled = await cancelUnpaidOrderByBuyer(asyncOnly, { orderId: cancellationOrder.id, buyerId: buyer.id, expectedOrderStatus: "awaiting_payment", reason: "Async cancellation" });
    assert.equal(cancelled.order.status, "cancelled");

    const refundOrder = await createOrderFromVariant(asyncOnly, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const payment = await initiatePayment(asyncOnly, { orderId: refundOrder.id, actor: { actorType: "user", actorId: buyer.id } });
    await processPaymentWebhook(asyncOnly, { payload: { eventId: `async-remedy-${payment.id}`, providerReference: payment.providerReference, status: "confirmed" } });
    const requested = await requestOrderRefundByBuyer(asyncOnly, { orderId: refundOrder.id, buyerId: buyer.id, expectedOrderStatus: "paid", expectedPaymentId: payment.id, expectedPaymentStatus: "confirmed", reason: "Async refund request" });
    assert.equal(requested.order.status, "refund_requested");
    assert.equal(requested.providerRefund, "not_initiated");
    assert.equal((await getPayment(asyncOnly, payment.id)).status, "confirmed");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type LIKE '%refund%'"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("support handoff lifecycle uses the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000421", roles: ["buyer"] });
    const admin = await createUser(asyncOnly, { phoneNumber: "+2348000000422", roles: ["support_admin"] });
    const now = "2026-07-15T11:00:00.000Z";
    await asyncOnly.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ('async-support-session', 'whatsapp', $1, $2, 'buyer', 'order_tracking', 'order_tracking_needs_reference', '{}', $3, $4, $5, 1, 1, 'active')`,
      [buyer.id, buyer.phoneNumber, now, now, `whatsapp:${buyer.phoneNumber}`],
    );
    await asyncOnly.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body, media_url,
        parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ('async-support-message', 'async-support-session', 'mock', 'inbound', 'async-support-provider-message', 'text', 'I need a human', NULL, 'unknown', NULL, '{}', $1)`,
      [now],
    );
    const opened = await openSupportCase(asyncOnly, {
      chatSessionId: "async-support-session",
      requesterUserId: buyer.id,
      reason: "User requested a human support agent",
      messageEventId: "async-support-message",
      now,
    });
    await assignSupportCase(asyncOnly, {
      supportCaseId: opened.supportCase.id,
      adminUserId: admin.id,
      actor: { actorType: "admin", actorId: admin.id },
      now: "2026-07-15T11:01:00.000Z",
    });
    const resumed = await resumeSupportCase(asyncOnly, {
      supportCaseId: opened.supportCase.id,
      adminUserId: admin.id,
      actor: { actorType: "admin", actorId: admin.id },
      notes: "Conversation reviewed and safe to resume.",
      now: "2026-07-15T11:02:00.000Z",
    });
    assert.equal(resumed.status, "closed");
    assert.deepEqual((await supportCaseEvents(asyncOnly, resumed.id)).map((event) => event.eventType), ["opened", "assigned", "resumed"]);
    assert.equal((await asyncOnly.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = 'async-support-session'"))?.automation_status, "active");
  } finally {
    await db.close();
  }
});

test("buyer order-auth challenges and sessions use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000121", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000122", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Auth Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Auth Store", slug: `async-auth-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Async Auth Product", category: "retail", basePrice: 10_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `ASYNC-AUTH-${product.id}`, name: "Default", price: 10_000, initialStock: 2 });
    await publishProduct(asyncOnly, product.id);
    const order = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });

    await assert.rejects(
      () => createBuyerOrderAuthChallenge(asyncOnly, order.orderNumber, "+2348000000999"),
      /does not match this order/,
    );
    const challenge = await createBuyerOrderAuthChallenge(asyncOnly, order.orderNumber, buyer.phoneNumber);
    assert.equal(await hasRecentBuyerOrderAuthChallenge(asyncOnly, order.orderNumber, buyer.phoneNumber), true);
    await assert.rejects(() => verifyBuyerOrderAuthChallenge(asyncOnly, "wrong-token"), /invalid or expired/);

    const session = await verifyBuyerOrderAuthChallenge(asyncOnly, challenge.token);
    assert.equal(session.userId, buyer.id);
    assert.equal(session.orderId, order.id);
    await assert.rejects(() => verifyBuyerOrderAuthChallenge(asyncOnly, challenge.token), /invalid or expired/);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_sessions WHERE order_id = $1", [order.id]))?.count, 1);

    const secret = "async-buyer-order-session-secret";
    const cookie = buyerOrderSessionCookie(session, secret).split(";")[0];
    assert.equal((await buyerOrderSessionContext(asyncOnly, cookie, secret, order.orderNumber))?.order.id, order.id);
    assert.equal(await buyerOrderSessionContext(asyncOnly, cookie, secret, "NEO-WRONG-ORDER"), undefined);
    await asyncOnly.execute("UPDATE buyer_order_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), session.id]);
    assert.equal(await buyerOrderSessionContext(asyncOnly, cookie, secret, order.orderNumber), undefined);

    const expired = await createBuyerOrderAuthChallenge(asyncOnly, order.orderNumber, buyer.phoneNumber);
    await asyncOnly.execute("UPDATE buyer_order_auth_challenges SET expires_at = $1 WHERE id = $2", ["2000-01-01T00:00:00.000Z", expired.id]);
    await assert.rejects(() => verifyBuyerOrderAuthChallenge(asyncOnly, expired.token), /invalid or expired/);
  } finally {
    await db.close();
  }
});

test("seller-auth challenges and sessions use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000131", roles: ["merchant_owner"] });
    const unrelated = await createUser(asyncOnly, { phoneNumber: "+2348000000132", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Seller Auth", category: "retail", whatsappNumber: owner.phoneNumber });

    await assert.rejects(() => createSellerAuthChallenge(asyncOnly, unrelated.phoneNumber), /No seller merchant is linked/);
    const challenge = await createSellerAuthChallenge(asyncOnly, owner.phoneNumber);
    assert.equal(challenge.userId, owner.id);
    assert.equal(challenge.merchantId, merchant.id);
    await assert.rejects(() => verifySellerAuthChallenge(asyncOnly, "wrong-token"), /invalid or expired/);

    const session = await verifySellerAuthChallenge(asyncOnly, challenge.token);
    assert.equal(session.userId, owner.id);
    assert.equal(session.merchantId, merchant.id);
    await assert.rejects(() => verifySellerAuthChallenge(asyncOnly, challenge.token), /invalid or expired/);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM seller_sessions WHERE merchant_id = $1", [merchant.id]))?.count, 1);

    const secret = "async-seller-session-secret";
    const cookie = sellerSessionCookie(session, secret).split(";")[0];
    assert.equal((await sellerSessionContext(asyncOnly, cookie, secret))?.merchant.id, merchant.id);
    assert.equal(await sellerSessionContext(asyncOnly, cookie, "wrong-secret"), undefined);
    await asyncOnly.execute("UPDATE seller_sessions SET user_id = $1 WHERE id = $2", [unrelated.id, session.id]);
    assert.equal(await sellerSessionContext(asyncOnly, cookie, secret), undefined);

    const revokedSession = await verifySellerAuthChallenge(asyncOnly, (await createSellerAuthChallenge(asyncOnly, owner.phoneNumber)).token);
    const revokedCookie = sellerSessionCookie(revokedSession, secret).split(";")[0];
    await asyncOnly.execute("UPDATE seller_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), revokedSession.id]);
    assert.equal(await sellerSessionContext(asyncOnly, revokedCookie, secret), undefined);

    const expired = await createSellerAuthChallenge(asyncOnly, owner.phoneNumber);
    await asyncOnly.execute("UPDATE seller_auth_challenges SET expires_at = $1 WHERE id = $2", ["2000-01-01T00:00:00.000Z", expired.id]);
    await assert.rejects(() => verifySellerAuthChallenge(asyncOnly, expired.token), /invalid or expired/);
  } finally {
    await db.close();
  }
});

test("admin-auth challenges and sessions use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const admin = await createUser(asyncOnly, { phoneNumber: "+2348000000141", roles: ["ops_admin"] });
    const unrelated = await createUser(asyncOnly, { phoneNumber: "+2348000000142", roles: ["buyer"] });

    await assert.rejects(() => createAdminAuthChallenge(asyncOnly, unrelated.phoneNumber), /No admin user is linked/);
    const challenge = await createAdminAuthChallenge(asyncOnly, admin.phoneNumber);
    assert.equal(challenge.userId, admin.id);
    assert.notEqual(
      (await asyncOnly.queryOne<{ token_hash: string }>("SELECT token_hash FROM admin_auth_challenges WHERE id = $1", [challenge.id]))?.token_hash,
      challenge.token,
    );
    await assert.rejects(() => verifyAdminAuthChallenge(asyncOnly, "wrong-token"), /invalid or expired/);

    await asyncOnly.execute("UPDATE users SET roles_json = $1 WHERE id = $2", [JSON.stringify(["buyer"]), admin.id]);
    await assert.rejects(() => verifyAdminAuthChallenge(asyncOnly, challenge.token), /no longer has admin access/);
    assert.equal((await asyncOnly.queryOne<{ consumed_at: string | null }>("SELECT consumed_at FROM admin_auth_challenges WHERE id = $1", [challenge.id]))?.consumed_at, null);
    await asyncOnly.execute("UPDATE users SET roles_json = $1 WHERE id = $2", [JSON.stringify(["ops_admin"]), admin.id]);

    const session = await verifyAdminAuthChallenge(asyncOnly, challenge.token);
    assert.equal(session.userId, admin.id);
    assert.equal(session.role, "ops_admin");
    assert.equal(session.stepUpAt, session.createdAt);
    await assert.rejects(() => verifyAdminAuthChallenge(asyncOnly, challenge.token), /invalid or expired/);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM admin_sessions WHERE user_id = $1", [admin.id]))?.count, 1);

    const secret = "async-admin-session-secret";
    const cookie = adminSessionCookie(session, secret).split(";")[0];
    assert.equal((await adminSessionContext(asyncOnly, cookie, secret))?.role, "ops_admin");
    assert.equal(await adminSessionContext(asyncOnly, cookie, "wrong-secret"), undefined);
    await asyncOnly.execute("UPDATE users SET roles_json = $1 WHERE id = $2", [JSON.stringify(["support_admin"]), admin.id]);
    const downgraded = await adminSessionContext(asyncOnly, cookie, secret);
    assert.equal(downgraded?.role, "support_admin");
    assert.equal(downgraded?.session.role, "ops_admin");
    await asyncOnly.execute("UPDATE users SET roles_json = $1 WHERE id = $2", [JSON.stringify(["buyer"]), admin.id]);
    assert.equal(await adminSessionContext(asyncOnly, cookie, secret), undefined);

    await asyncOnly.execute("UPDATE users SET roles_json = $1 WHERE id = $2", [JSON.stringify(["ops_admin"]), admin.id]);
    const revokedSession = await verifyAdminAuthChallenge(asyncOnly, (await createAdminAuthChallenge(asyncOnly, admin.phoneNumber)).token);
    const revokedCookie = adminSessionCookie(revokedSession, secret).split(";")[0];
    await asyncOnly.execute("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2", [new Date().toISOString(), revokedSession.id]);
    assert.equal(await adminSessionContext(asyncOnly, revokedCookie, secret), undefined);

    const expired = await createAdminAuthChallenge(asyncOnly, admin.phoneNumber);
    await asyncOnly.execute("UPDATE admin_auth_challenges SET expires_at = $1 WHERE id = $2", ["2000-01-01T00:00:00.000Z", expired.id]);
    await assert.rejects(() => verifyAdminAuthChallenge(asyncOnly, expired.token), /invalid or expired/);
  } finally {
    await db.close();
  }
});

test("admin operations pages and risk aggregation use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000151", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000152", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Admin Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Admin Store", slug: `async-admin-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Admin Queue Product", category: "retail", basePrice: 15_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `ADMIN-${product.id}`, name: "Default", price: 15_000, initialStock: 2 });
    await publishProduct(asyncOnly, product.id);
    const order = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await transitionOrderStatus(asyncOnly, order.id, "payment_pending", { actorType: "system", actorId: "async-admin-test" });
    const payment = await initiatePayment(asyncOnly, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });

    await asyncOnly.execute(
      `INSERT INTO payment_receipts
       (id, payment_id, order_id, buyer_id, receipt_url, status, reviewed_by_user_id, review_note, submitted_at, reviewed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'confirmed', NULL, $6, $7, NULL, $8)`,
      ["receipt-older", payment.id, order.id, buyer.id, "/uploads/older", "Older receipt", "2026-07-14T08:00:00.000Z", "2026-07-14T08:00:00.000Z"],
    );
    await asyncOnly.execute(
      `INSERT INTO payment_receipts
       (id, payment_id, order_id, buyer_id, receipt_url, status, reviewed_by_user_id, review_note, submitted_at, reviewed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending_review', NULL, NULL, $6, NULL, $7)`,
      ["receipt-latest", payment.id, order.id, buyer.id, "/uploads/latest", "2026-07-14T09:00:00.000Z", "2026-07-14T09:00:00.000Z"],
    );
    await asyncOnly.execute(
      `INSERT INTO return_cases
       (id, order_id, buyer_id, merchant_id, type, status, buyer_claim, merchant_response, evidence_urls_json, resolution, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'not_delivered', 'opened', $5, NULL, $6, NULL, $7, $8)`,
      ["case-async-admin", order.id, buyer.id, merchant.id, "Package did not arrive", JSON.stringify(["/uploads/evidence-one"]), "2026-07-14T10:00:00.000Z", "2026-07-14T10:00:00.000Z"],
    );

    const dashboard = await adminDashboardPage(asyncOnly, "Async Admin Store");
    assert.equal(dashboard.query, "Async Admin Store");
    assert.equal(dashboard.merchants[0]?.id, merchant.id);
    assert.equal(dashboard.orders[0]?.orderNumber, order.orderNumber);
    assert.equal(dashboard.payments[0]?.neoReference, payment.neoReference);
    assert.ok(dashboard.counts.auditLogs > 0);

    const verification = await adminVerificationQueuePage(asyncOnly);
    assert.equal(verification.counts.reviewQueue, 1);
    assert.equal(verification.merchants[0]?.id, merchant.id);

    const reconciliation = await adminPaymentReconciliationPage(asyncOnly);
    assert.equal(reconciliation.counts.reviewQueue, 1);
    assert.equal(reconciliation.payments[0]?.receipt?.id, "receipt-latest");

    const disputes = await adminDisputeCentrePage(asyncOnly);
    assert.equal(disputes.counts.opened, 1);
    assert.deepEqual(disputes.disputes[0]?.evidenceUrls, ["/uploads/evidence-one"]);

    const risk = await adminRiskPage(asyncOnly);
    assert.equal(risk.counts.flagged, 1);
    assert.equal(risk.merchants[0]?.id, merchant.id);
    assert.ok(risk.merchants[0]?.flags.some((flag) => flag.code === "merchant_not_verified"));
  } finally {
    await db.close();
  }
});

test("reviews and public catalogue surfaces use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000161", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000162", roles: ["buyer"] });
    const secondBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000163", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Review Store", category: "retail", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Review Store", slug: `async-review-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Async Review Product", category: "retail", basePrice: 20_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `REVIEW-${product.id}`, name: "Default", price: 20_000, initialStock: 5 });
    await publishProduct(asyncOnly, product.id);

    const deliveredOrder = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await assert.rejects(() => createOrderReview(asyncOnly, { buyerId: secondBuyer.id, orderId: deliveredOrder.id, rating: 5 }), /Only the buyer/);
    await assert.rejects(() => createOrderReview(asyncOnly, { buyerId: buyer.id, orderId: deliveredOrder.id, rating: 5, comment: "x".repeat(501) }), /500 characters or fewer/);
    await assert.rejects(() => createOrderReview(asyncOnly, { buyerId: buyer.id, orderId: deliveredOrder.id, rating: 5 }), /Only delivered orders/);
    for (const status of ["paid", "accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered"] as const) {
      await transitionOrderStatus(asyncOnly, deliveredOrder.id, status, { actorType: "system", actorId: "async-review-test" });
    }

    const firstReview = await createOrderReview(asyncOnly, {
      buyerId: buyer.id,
      orderId: deliveredOrder.id,
      rating: 5,
      comment: "  Verified delivery review.  ",
    });
    assert.deepEqual(await getReview(asyncOnly, firstReview.id), firstReview);
    assert.deepEqual(await reviewForOrder(asyncOnly, deliveredOrder.id), firstReview);
    assert.equal(firstReview.comment, "Verified delivery review.");
    await assert.rejects(() => createOrderReview(asyncOnly, { buyerId: buyer.id, orderId: deliveredOrder.id, rating: 4 }), /already has a review/);

    const completedOrder = await createOrderFromVariant(asyncOnly, {
      buyerId: secondBuyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: secondBuyer.id },
    });
    for (const status of ["paid", "accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
      await transitionOrderStatus(asyncOnly, completedOrder.id, status, { actorType: "system", actorId: "async-review-test" });
    }
    const secondReview = await createOrderReview(asyncOnly, {
      buyerId: secondBuyer.id,
      orderId: completedOrder.id,
      rating: 4,
      comment: "Newest tied review.",
    });

    const hiddenOrder = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const tiedAt = "2026-07-14T12:00:00.000Z";
    await asyncOnly.execute("UPDATE reviews SET created_at = $1, updated_at = $1 WHERE id IN ($2, $3)", [tiedAt, firstReview.id, secondReview.id]);
    await asyncOnly.execute(
      `INSERT INTO reviews (id, order_id, product_id, merchant_id, buyer_id, rating, comment, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, $6, 'hidden', $7, $8)`,
      ["async-hidden-review", hiddenOrder.id, product.id, merchant.id, buyer.id, "Hidden moderation review.", "2099-07-14T12:00:00.000Z", "2099-07-14T12:00:00.000Z"],
    );

    assert.deepEqual(await reviewSummaryForMerchant(asyncOnly, merchant.id), { count: 2, averageRating: 4.5 });
    assert.deepEqual(await reviewSummaryForProduct(asyncOnly, product.id), { count: 2, averageRating: 4.5 });
    assert.deepEqual(await publicReviewsForMerchant(asyncOnly, merchant.id, 1), [{ rating: 4, comment: "Newest tied review.", createdAt: tiedAt }]);
    assert.deepEqual(await publicReviewsForProduct(asyncOnly, product.id, 1), [{ rating: 4, comment: "Newest tied review.", createdAt: tiedAt }]);

    const storefront = await getPublicStorefront(asyncOnly, store.slug);
    const productPage = await getPublicProductPage(asyncOnly, store.slug, product.id);
    assert.equal(storefront?.products[0]?.product.id, product.id);
    assert.equal(storefront?.reviewSummary.count, 2);
    assert.deepEqual(storefront?.recentReviews.map((review) => review.comment), ["Newest tied review.", "Verified delivery review."]);
    assert.equal(productPage?.selected.product.id, product.id);
    assert.equal(productPage?.productReviewSummary.averageRating, 4.5);
    assert.deepEqual(productPage?.productRecentReviews.map((review) => review.comment), ["Newest tied review.", "Verified delivery review."]);

    const audit = await asyncOnly.queryOne<{ action: string; before_snapshot: string | null; after_snapshot: string }>(
      "SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE entity_type = 'review' AND entity_id = $1",
      [firstReview.id],
    );
    assert.equal(audit?.action, "review.created");
    assert.equal(audit?.before_snapshot, null);
    assert.equal((JSON.parse(audit?.after_snapshot ?? "{}") as { id?: string; rating?: number }).id, firstReview.id);
    assert.equal((JSON.parse(audit?.after_snapshot ?? "{}") as { id?: string; rating?: number }).rating, 5);
  } finally {
    await db.close();
  }
});

test("catalogue discovery and title maintenance use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000171", roles: ["merchant_owner"] });
    const merchant = await createMerchant(asyncOnly, {
      ownerUserId: owner.id,
      businessName: "Async Discovery Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      verificationStatus: "verified",
      status: "active",
    });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Discovery Store", slug: `async-discovery-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Async Black Sneaker ₦75,000",
      description: "Black leather sneakers available in Lagos.",
      category: "fashion",
      basePrice: 7_500_000,
    });
    const expensiveVariant = await createProductVariant(asyncOnly, {
      productId: product.id,
      sku: `ASYNC-DISCOVERY-A-${product.id}`,
      name: "Black size 42 standard",
      attributes: { color: "black", size: "42" },
      price: 7_500_000,
      initialStock: 5,
    });
    const cheaperVariant = await createProductVariant(asyncOnly, {
      productId: product.id,
      sku: `ASYNC-DISCOVERY-B-${product.id}`,
      name: "Black size 42 sale",
      attributes: { color: "black", size: "42" },
      price: 7_000_000,
      initialStock: 2,
    });
    await publishProduct(asyncOnly, product.id);

    const competing = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Async Premium Black Sneaker ₦79,000",
      category: "fashion",
      basePrice: 7_900_000,
    });
    await createProductVariant(asyncOnly, {
      productId: competing.id,
      sku: `ASYNC-DISCOVERY-C-${competing.id}`,
      name: "Black size 42",
      attributes: { color: "black", size: "42" },
      price: 7_900_000,
      initialStock: 3,
    });
    await publishProduct(asyncOnly, competing.id);

    const draft = await createProduct(asyncOnly, { storeId: store.id, title: "Async Draft Black Sneaker", category: "fashion", basePrice: 6_000_000 });
    await createProductVariant(asyncOnly, {
      productId: draft.id,
      sku: `ASYNC-DISCOVERY-D-${draft.id}`,
      name: "Black size 42",
      attributes: { color: "black", size: "42" },
      price: 6_000_000,
      initialStock: 4,
    });
    const soldOut = await createProduct(asyncOnly, { storeId: store.id, title: "Async Sold Out Black Sneaker", category: "fashion", basePrice: 5_000_000, status: "published" });
    await createProductVariant(asyncOnly, {
      productId: soldOut.id,
      sku: `ASYNC-DISCOVERY-E-${soldOut.id}`,
      name: "Black size 42",
      attributes: { color: "black", size: "42" },
      price: 5_000_000,
      initialStock: 0,
    });

    await asyncOnly.execute("UPDATE products SET created_at = $1 WHERE id = $2", ["2026-07-14T09:00:00.000Z", product.id]);
    await asyncOnly.execute("UPDATE products SET created_at = $1 WHERE id = $2", ["2026-07-14T10:00:00.000Z", competing.id]);

    const results = await searchPublishedProducts(asyncOnly, "black sneakers size 42 under ₦80,000 from a verified seller", 1);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.product.id, product.id);
    assert.equal(results[0]?.variant.id, cheaperVariant.id);
    assert.notEqual(results[0]?.variant.id, expensiveVariant.id);
    assert.equal(results[0]?.availableForSale, 2);

    const repairs = await productTitlePriceRepairs(asyncOnly);
    assert.deepEqual(repairs.map((repair) => repair.productId), [product.id, competing.id]);
    await asyncOnly.transaction(async (transaction) => {
      await applyProductTitlePriceRepairs(transaction, repairs, { actorType: "system", actorId: "async-catalogue-repair" });
    });
    assert.equal((await getProduct(asyncOnly, product.id)).title, "Async Black Sneaker");
    assert.equal((await getProduct(asyncOnly, competing.id)).title, "Async Premium Black Sneaker");
    assert.deepEqual(await productTitlePriceRepairs(asyncOnly), []);

    const audits = await asyncOnly.query<{ entity_id: string; before_snapshot: string; after_snapshot: string }>(
      "SELECT entity_id, before_snapshot, after_snapshot FROM audit_logs WHERE action = 'product.title_price_suffix_repaired' ORDER BY entity_id ASC",
    );
    assert.equal(audits.length, 2);
    const productAudit = audits.find((audit) => audit.entity_id === product.id);
    assert.deepEqual(JSON.parse(productAudit?.before_snapshot ?? "{}"), { title: "Async Black Sneaker ₦75,000" });
    assert.deepEqual(JSON.parse(productAudit?.after_snapshot ?? "{}"), { title: "Async Black Sneaker" });
  } finally {
    await db.close();
  }
});

test("private uploads and return cases use the async-only database contract", async () => {
  const db = openTestDatabase();
  const objects = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async get(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`Missing test upload: ${key}`);
      return value;
    },
    async put(key, file) {
      objects.set(key, Buffer.from(file.data));
    },
    async remove(key) {
      objects.delete(key);
    },
  };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000181", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000182", roles: ["buyer"] });
    const otherBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000183", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Dispute Store", category: "retail", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Dispute Store", slug: `async-dispute-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Async Return Product", category: "retail", basePrice: 30_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `ASYNC-RETURN-${product.id}`, name: "Default", price: 30_000, initialStock: 5 });
    await publishProduct(asyncOnly, product.id);
    const disputedOrder = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await transitionOrderStatus(asyncOnly, disputedOrder.id, "paid", { actorType: "system", actorId: "async-dispute-test" });

    const evidence = await createPrivateUpload(asyncOnly, storage, {
      file: { contentType: "image/png", data: png, fileName: "damage.png" },
      orderId: disputedOrder.id,
      ownerUserId: buyer.id,
      purpose: "dispute_evidence",
    });
    const evidencePath = privateUploadPath(evidence);
    assert.deepEqual(await findPrivateUpload(asyncOnly, evidence.id), evidence);
    assert.deepEqual(await getPrivateUpload(asyncOnly, evidence.id), evidence);
    assert.deepEqual(
      await requirePrivateUpload(asyncOnly, evidencePath, { label: "Evidence file", orderId: disputedOrder.id, ownerUserId: buyer.id, purpose: "dispute_evidence" }),
      evidence,
    );
    await assert.rejects(
      () => requirePrivateUpload(asyncOnly, evidencePath, { label: "Evidence file", orderId: disputedOrder.id, ownerUserId: otherBuyer.id, purpose: "dispute_evidence" }),
      /must be uploaded through Neo private storage/,
    );
    await assert.rejects(
      () => requirePrivateUpload(asyncOnly, evidencePath, { label: "Receipt proof", orderId: disputedOrder.id, ownerUserId: buyer.id, purpose: "payment_receipt" }),
      /must be uploaded through Neo private storage/,
    );

    const storedBeforeFailedMetadata = objects.size;
    await assert.rejects(
      () => createPrivateUpload(asyncOnly, storage, {
        file: { contentType: "image/png", data: png, fileName: "orphan.png" },
        orderId: disputedOrder.id,
        ownerUserId: "missing-upload-owner",
        purpose: "dispute_evidence",
      }),
      /foreign key constraint/,
    );
    assert.equal(objects.size, storedBeforeFailedMetadata);

    await assert.rejects(
      () => openReturnCase(asyncOnly, {
        orderId: disputedOrder.id,
        buyerPhoneNumber: otherBuyer.phoneNumber,
        type: "damaged",
        buyerClaim: "This buyer does not own the order.",
        evidenceUrls: [evidencePath],
      }),
      /does not match the buyer/,
    );
    const returnCase = await openReturnCase(asyncOnly, {
      orderId: disputedOrder.id,
      buyerPhoneNumber: buyer.phoneNumber,
      type: "damaged",
      buyerClaim: "  The item arrived damaged.  ",
      evidenceUrls: [evidencePath],
    });
    assert.equal(returnCase.buyerClaim, "The item arrived damaged.");
    assert.deepEqual(await getReturnCase(asyncOnly, returnCase.id), returnCase);
    assert.equal((await getOrder(asyncOnly, disputedOrder.id)).status, "disputed");

    const resolved = await resolveReturnCase(asyncOnly, {
      actor: { actorType: "admin", actorId: "async-dispute-admin" },
      merchantResponse: "  Seller confirmed the damage.  ",
      nextStatus: "approved",
      resolution: "  Approve a replacement.  ",
      returnCaseId: returnCase.id,
    });
    assert.equal(resolved.merchantResponse, "Seller confirmed the damage.");
    assert.equal(resolved.resolution, "Approve a replacement.");
    await assert.rejects(
      () => resolveReturnCase(asyncOnly, {
        actor: { actorType: "admin", actorId: "async-dispute-admin" },
        nextStatus: "rejected",
        resolution: "Invalid reversal.",
        returnCaseId: returnCase.id,
      }),
      /Cannot move case from approved to rejected/,
    );

    const tiedAt = "2026-07-14T12:00:00.000Z";
    await asyncOnly.execute("UPDATE return_cases SET created_at = $1 WHERE id = $2", [tiedAt, returnCase.id]);
    await asyncOnly.execute(
      `INSERT INTO return_cases (
        id, order_id, buyer_id, merchant_id, type, status, buyer_claim, merchant_response,
        evidence_urls_json, resolution, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'damaged', 'opened', $5, NULL, $6, NULL, $7, $8)`,
      ["zzzz-async-return-case", disputedOrder.id, buyer.id, merchant.id, "Later deterministic case", JSON.stringify([evidencePath]), tiedAt, tiedAt],
    );
    assert.equal((await latestReturnCaseForOrder(asyncOnly, disputedOrder.id))?.id, "zzzz-async-return-case");

    const paymentOrder = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const payment = await initiatePayment(asyncOnly, { orderId: paymentOrder.id, actor: { actorType: "user", actorId: buyer.id } });
    const receiptUpload = await createPrivateUpload(asyncOnly, storage, {
      file: { contentType: "image/png", data: png, fileName: "receipt.png" },
      orderId: paymentOrder.id,
      ownerUserId: buyer.id,
      purpose: "payment_receipt",
    });
    const receipt = await submitPaymentReceipt(asyncOnly, { buyerId: buyer.id, paymentId: payment.id, receiptUrl: privateUploadPath(receiptUpload) });
    assert.equal(receipt.receiptUrl, privateUploadPath(receiptUpload));

    const removable = await createPrivateUpload(asyncOnly, storage, {
      file: { contentType: "image/png", data: png, fileName: "temporary.png" },
      orderId: paymentOrder.id,
      ownerUserId: buyer.id,
      purpose: "dispute_evidence",
    });
    await removePrivateUpload(asyncOnly, storage, removable.id);
    assert.equal(await findPrivateUpload(asyncOnly, removable.id), undefined);
    assert.equal(objects.has(removable.storageKey), false);
    await removePrivateUpload(asyncOnly, storage, removable.id);

    const audits = await asyncOnly.query<{ action: string; before_snapshot: string | null; after_snapshot: string }>(
      "SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE entity_type = 'return_case' AND entity_id = $1 ORDER BY created_at ASC, id ASC",
      [returnCase.id],
    );
    assert.deepEqual(new Set(audits.map((audit) => audit.action)), new Set(["return_case.opened", "return_case.status_changed"]));
    const openedAudit = audits.find((audit) => audit.action === "return_case.opened");
    const changedAudit = audits.find((audit) => audit.action === "return_case.status_changed");
    assert.equal(openedAudit?.before_snapshot, null);
    assert.equal((JSON.parse(openedAudit?.after_snapshot ?? "{}") as { status?: string }).status, "opened");
    assert.equal((JSON.parse(changedAudit?.before_snapshot ?? "{}") as { status?: string }).status, "opened");
    assert.equal((JSON.parse(changedAudit?.after_snapshot ?? "{}") as { status?: string }).status, "approved");
  } finally {
    await db.close();
  }
});

test("merchant and creator payout ledgers use the async-only database contract", async () => {
  const db = openTestDatabase();
  const objects = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async get(key) {
      const value = objects.get(key);
      if (!value) throw new Error(`Missing test upload: ${key}`);
      return value;
    },
    async put(key, file) {
      objects.set(key, Buffer.from(file.data));
    },
    async remove(key) {
      objects.delete(key);
    },
  };

  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000191", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000192", roles: ["buyer"] });
    const creatorUser = await createUser(asyncOnly, { phoneNumber: "+2348000000193", roles: ["creator"] });
    const merchant = await createMerchant(asyncOnly, {
      ownerUserId: owner.id,
      businessName: "Async Payout Store",
      category: "retail",
      whatsappNumber: owner.phoneNumber,
      status: "active",
      verificationStatus: "verified",
    });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Payout Store", slug: `async-payout-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Async Commission Product", category: "retail", basePrice: 40_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `ASYNC-PAYOUT-${product.id}`, name: "Default", price: 40_000, initialStock: 5 });
    await publishProduct(asyncOnly, product.id);
    const creator = await createCreatorProfile(asyncOnly, {
      actor: { actorType: "user", actorId: creatorUser.id },
      displayName: "Async Payout Creator",
      handle: "async-payout-creator",
      userId: creatorUser.id,
    });
    const campaign = await createAffiliateCampaign(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      merchantId: merchant.id,
      title: "Async payout campaign",
      productIds: [product.id],
      commissionType: "percentage",
      commissionValue: 1_000,
    });
    const link = await createAffiliateLink(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      campaignId: campaign.id,
      creatorId: creator.id,
      code: "async-payout-creator",
    });
    const order = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await attributeOrderToAffiliateLink(asyncOnly, {
      actor: { actorType: "user", actorId: buyer.id },
      affiliateLinkId: link.id,
      orderId: order.id,
      buyerId: buyer.id,
    });
    const payment = await initiatePayment(asyncOnly, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
    await processPaymentWebhook(asyncOnly, {
      payload: { eventId: `async-payout-${payment.id}`, providerReference: payment.providerReference, status: "confirmed" },
    });

    const [firstMerchantLedger, repeatedMerchantLedger] = await Promise.all([
      payoutLedgerForMerchant(asyncOnly, merchant.id),
      payoutLedgerForMerchant(asyncOnly, merchant.id),
    ]);
    const [firstCreatorPayout, repeatedCreatorPayout] = await Promise.all([
      creatorPayoutForOrder(asyncOnly, order.id),
      creatorPayoutForOrder(asyncOnly, order.id),
    ]);
    const merchantPayout = firstMerchantLedger.items[0]?.payout;
    assert.ok(merchantPayout);
    assert.ok(firstCreatorPayout);
    assert.equal(repeatedMerchantLedger.items[0]?.payout.id, merchantPayout.id);
    assert.equal(repeatedCreatorPayout?.id, firstCreatorPayout.id);
    assert.equal(merchantPayout.status, "pending");
    assert.equal(firstCreatorPayout.status, "pending");
    assert.equal(merchantPayout.amount, 0);
    assert.equal(firstCreatorPayout.amount, 0);
    assert.equal(merchantPayout.currency, payment.currency);
    assert.equal(merchantPayout.paymentId, payment.id);
    assert.deepEqual(await getPayout(asyncOnly, merchantPayout.id), merchantPayout);
    assert.equal((await creatorPayoutsForCreator(asyncOnly, creator.id))[0]?.id, firstCreatorPayout.id);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payouts WHERE order_id = $1", [order.id]))?.count, 2);

    for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered"] as const) {
      await transitionOrderStatus(asyncOnly, order.id, status, { actorType: "system", actorId: "async-payout-test" });
    }
    const deliveredMerchantPayout = (await payoutLedgerForMerchant(asyncOnly, merchant.id)).items[0]?.payout;
    assert.equal(deliveredMerchantPayout?.id, merchantPayout.id);
    assert.equal(deliveredMerchantPayout?.status, "pending");
    assert.equal((await creatorPayoutForOrder(asyncOnly, order.id))?.status, "pending");

    const evidence = await createPrivateUpload(asyncOnly, storage, {
      file: { contentType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), fileName: "payout-dispute.png" },
      orderId: order.id,
      ownerUserId: buyer.id,
      purpose: "dispute_evidence",
    });
    await openReturnCase(asyncOnly, {
      orderId: order.id,
      buyerPhoneNumber: buyer.phoneNumber,
      type: "damaged",
      buyerClaim: "The delivered item is damaged.",
      evidenceUrls: [privateUploadPath(evidence)],
    });
    const heldMerchantPayout = (await payoutLedgerForMerchant(asyncOnly, merchant.id)).items[0]?.payout;
    const heldCreatorPayout = await creatorPayoutForOrder(asyncOnly, order.id);
    assert.equal(heldMerchantPayout?.id, merchantPayout.id);
    assert.equal(heldCreatorPayout?.id, firstCreatorPayout.id);
    assert.equal(heldMerchantPayout?.status, "held");
    assert.equal(heldCreatorPayout?.status, "held");
    assert.match(heldMerchantPayout?.reason ?? "", /dispute or refund review/);
    assert.equal((await payoutLedgerForMerchant(asyncOnly, merchant.id)).totals.held, 0);

    const merchantAudits = await asyncOnly.query<{ action: string; before_snapshot: string | null; after_snapshot: string }>(
      "SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE entity_type = 'payout' AND entity_id = $1",
      [merchantPayout.id],
    );
    assert.equal(merchantAudits.filter((audit) => audit.action === "payout.created").length, 1);
    const createdSnapshot = JSON.parse(merchantAudits.find((audit) => audit.action === "payout.created")?.after_snapshot ?? "{}") as {
      amount?: number;
      settlementPolicy?: { policyVersion?: string; capturedOwners?: { merchant?: number; creator?: number } };
    };
    assert.equal(createdSnapshot.amount, 0);
    assert.equal(createdSnapshot.settlementPolicy?.policyVersion, ACTIVE_SETTLEMENT_POLICY_VERSION);
    assert.deepEqual(createdSnapshot.settlementPolicy?.capturedOwners, {
      merchant: 36_000,
      creator: 4_000,
      courier: 0,
      neo: 0,
    });
    const merchantTransitions = merchantAudits
      .filter((audit) => audit.action === "payout.status_changed")
      .map((audit) => ({
        before: (JSON.parse(audit.before_snapshot ?? "{}") as { status?: string }).status,
        after: (JSON.parse(audit.after_snapshot) as { status?: string }).status,
      }));
    assert.deepEqual(new Set(merchantTransitions.map((transition) => `${transition.before}->${transition.after}`)), new Set(["pending->held"]));

    const auditsBeforeTerminalRead = merchantAudits.length;
    await asyncOnly.execute(
      "UPDATE payouts SET status = 'paid', reason = 'Provider settlement recorded.', paid_at = $1, updated_at = $2 WHERE id = $3",
      ["2026-07-15T08:00:00.000Z", "2026-07-15T08:00:00.000Z", merchantPayout.id],
    );
    const terminalPayout = (await payoutLedgerForMerchant(asyncOnly, merchant.id)).items.find((item) => item.order.id === order.id)?.payout;
    assert.equal(terminalPayout?.status, "paid");
    assert.equal(terminalPayout?.reason, "Provider settlement recorded.");
    assert.equal(
      (await asyncOnly.query<{ id: string }>("SELECT id FROM audit_logs WHERE entity_type = 'payout' AND entity_id = $1", [merchantPayout.id])).length,
      auditsBeforeTerminalRead,
    );
    await assert.rejects(() => getPayout(asyncOnly, "missing-payout"), /Payout not found/);
  } finally {
    await db.close();
  }
});

test("Meta Commerce catalogue sync and native mapping reads use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000211", roles: ["merchant_owner"] });
    const merchant = await createMerchant(asyncOnly, {
      ownerUserId: owner.id,
      businessName: "Async Meta Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Meta Store", slug: `async-meta-${merchant.id}`, status: "active" });
    const product = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Structured Handbag",
      description: "Dark brown leather handbag",
      category: "fashion",
      images: ["/assets/structured-handbag.webp"],
      basePrice: 4_800_000,
    });
    const variant = await createProductVariant(asyncOnly, {
      productId: product.id,
      sku: `ASYNC-META-${product.id}`,
      name: "Dark brown",
      attributes: { color: "brown", size: "large" },
      price: 4_800_000,
      initialStock: 6,
    });
    await publishProduct(asyncOnly, product.id);
    await asyncOnly.execute("UPDATE product_variants SET reserved_quantity = 2 WHERE id = $1", [variant.id]);

    const outOfStockProduct = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Archived Tote",
      category: "fashion",
      images: ["https://cdn.example.test/archived-tote.webp"],
      basePrice: 3_200_000,
    });
    const outOfStockVariant = await createProductVariant(asyncOnly, {
      productId: outOfStockProduct.id,
      sku: `ASYNC-META-OOS-${outOfStockProduct.id}`,
      name: "Default",
      price: 3_200_000,
      initialStock: 1,
    });
    await publishProduct(asyncOnly, outOfStockProduct.id);
    await asyncOnly.execute("UPDATE products SET status = 'out_of_stock' WHERE id = $1", [outOfStockProduct.id]);
    await asyncOnly.execute("UPDATE product_variants SET status = 'out_of_stock', quantity_available = 0 WHERE id = $1", [outOfStockVariant.id]);

    const invalidImageProduct = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Insecure Image Product",
      category: "fashion",
      images: ["http://cdn.example.test/insecure.webp"],
      basePrice: 2_000_000,
    });
    const invalidImageVariant = await createProductVariant(asyncOnly, {
      productId: invalidImageProduct.id,
      sku: `ASYNC-META-HTTP-${invalidImageProduct.id}`,
      name: "Default",
      price: 2_000_000,
      initialStock: 3,
    });
    await publishProduct(asyncOnly, invalidImageProduct.id);

    const draftProduct = await createProduct(asyncOnly, {
      storeId: store.id,
      title: "Draft Meta Product",
      category: "fashion",
      images: ["https://cdn.example.test/draft.webp"],
      basePrice: 1_000_000,
    });
    await createProductVariant(asyncOnly, {
      productId: draftProduct.id,
      sku: `ASYNC-META-DRAFT-${draftProduct.id}`,
      name: "Default",
      price: 1_000_000,
      initialStock: 2,
    });

    const tiedAt = "2026-07-15T11:00:00.000Z";
    await asyncOnly.execute("UPDATE products SET updated_at = $1 WHERE id IN ($2, $3)", [tiedAt, product.id, outOfStockProduct.id]);
    await asyncOnly.execute("UPDATE product_variants SET updated_at = $1 WHERE id IN ($2, $3)", [tiedAt, variant.id, outOfStockVariant.id]);

    const calls: MetaCatalogSyncItem[][] = [];
    let failProvider = false;
    const provider: MetaCatalogProvider = {
      name: "mock",
      async upsert(items) {
        calls.push(items.map((item) => ({ ...item })));
        for (const item of items) {
          assert.equal((await metaCatalogItemForVariant(asyncOnly, item.productVariantId, "async-meta-catalog"))?.syncStatus, "pending");
        }
        if (failProvider) throw new Error("Meta catalogue unavailable");
        return { handles: [`async-meta-batch-${calls.length}`] };
      },
    };

    const first = await syncMetaCommerceCatalog(asyncOnly, {
      catalogId: "async-meta-catalog",
      appUrl: "https://shop.withneo.app",
      provider,
    });
    assert.deepEqual(first, { attempted: 2, synced: 2, failed: 0 });
    assert.deepEqual(calls[0]?.map((item) => item.productVariantId), [product.id, outOfStockProduct.id].sort().map((id) => id === product.id ? variant.id : outOfStockVariant.id));
    const projected = calls[0]?.find((item) => item.productVariantId === variant.id);
    assert.deepEqual(projected, {
      productVariantId: variant.id,
      productRetailerId: variant.sku,
      name: "Structured Handbag — Dark brown · brown, large",
      description: "Sold by Async Meta Store · Dark brown leather handbag",
      availability: "in stock",
      condition: "new",
      price: "48000.00 NGN",
      link: `https://shop.withneo.app/stores/${store.slug}`,
      imageUrl: "https://shop.withneo.app/assets/structured-handbag.webp",
      brand: store.name,
      inventory: 4,
    });
    assert.equal(calls[0]?.find((item) => item.productVariantId === outOfStockVariant.id)?.availability, "out of stock");
    assert.equal(await metaCatalogItemForVariant(asyncOnly, invalidImageVariant.id, "async-meta-catalog"), undefined);
    assert.equal((await metaCatalogItemForVariant(asyncOnly, variant.id))?.catalogId, "async-meta-catalog");
    assert.equal(await metaCatalogItemForVariant(asyncOnly, variant.id, "other-catalog"), undefined);
    assert.deepEqual(
      (await syncedMetaCatalogItems(asyncOnly, [outOfStockVariant.id, variant.id, variant.id, invalidImageVariant.id], "async-meta-catalog")).map((mapping) => mapping.productVariantId),
      [outOfStockVariant.id, variant.id, variant.id],
    );
    assert.equal(await productVariantIdForRetailerId(asyncOnly, "async-meta-catalog", variant.sku), variant.id);
    assert.equal(await productVariantIdForRetailerId(asyncOnly, "other-catalog", variant.sku), undefined);

    assert.deepEqual(
      await syncMetaCommerceCatalog(asyncOnly, { catalogId: "async-meta-catalog", appUrl: "https://shop.withneo.app", provider }),
      { attempted: 0, synced: 0, failed: 0 },
    );
    assert.equal(calls.length, 1);

    await asyncOnly.execute("UPDATE product_variants SET price = $1, updated_at = $2 WHERE id = $3", [4_900_000, "2026-07-15T11:05:00.000Z", variant.id]);
    failProvider = true;
    assert.deepEqual(
      await syncMetaCommerceCatalog(asyncOnly, { catalogId: "async-meta-catalog", appUrl: "https://shop.withneo.app", provider }),
      { attempted: 1, synced: 0, failed: 1 },
    );
    const failed = await metaCatalogItemForVariant(asyncOnly, variant.id, "async-meta-catalog");
    assert.equal(failed?.syncStatus, "failed");
    assert.equal(failed?.lastError, "Meta catalogue unavailable");
    assert.equal(failed?.lastSyncedAt, undefined);
    assert.equal(await productVariantIdForRetailerId(asyncOnly, "async-meta-catalog", variant.sku), undefined);
    assert.deepEqual((await syncedMetaCatalogItems(asyncOnly, [variant.id, outOfStockVariant.id], "async-meta-catalog")).map((mapping) => mapping.productVariantId), [outOfStockVariant.id]);

    failProvider = false;
    assert.deepEqual(
      await syncMetaCommerceCatalog(asyncOnly, { catalogId: "async-meta-catalog", appUrl: "https://shop.withneo.app", provider }),
      { attempted: 1, synced: 1, failed: 0 },
    );
    assert.equal((await metaCatalogItemForVariant(asyncOnly, variant.id, "async-meta-catalog"))?.lastError, undefined);
    assert.equal(await productVariantIdForRetailerId(asyncOnly, "async-meta-catalog", variant.sku), variant.id);
    assert.equal(calls.length, 3);
  } finally {
    await db.close();
  }
});

test("seller waitlist intake and lookup use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);

    await assert.rejects(
      () => joinSellerWaitlist(asyncOnly, { phoneNumber: "0801 234 5678", consent: false }),
      /Consent is required/,
    );
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM waitlist_leads"))?.count, 0);

    const concurrent = await Promise.all([
      joinSellerWaitlist(asyncOnly, {
        phoneNumber: "0801 234 5678",
        consent: true,
        source: "   ",
        consentText: "   ",
      }),
      joinSellerWaitlist(asyncOnly, {
        phoneNumber: "+234 801 234 5678",
        consent: true,
        source: "partner_referral",
        consentText: "Partner waitlist consent.",
      }),
    ]);
    assert.deepEqual(concurrent.map((result) => result.duplicate).sort(), [false, true]);
    assert.equal(concurrent[0]?.lead.id, concurrent[1]?.lead.id);
    const created = concurrent.find((result) => !result.duplicate)?.lead;
    assert.ok(created);
    assert.equal(created.phoneNumber, "+2348012345678");
    // Either request can acquire the lock first. Promise.all keeps the input order.
    assert.equal(concurrent[0].lead.source, "seller_waitlist");
    assert.equal(concurrent[0].lead.consentText, "Seller requested early access and consented to WhatsApp updates.");
    assert.equal(concurrent[1].lead.source, "partner_referral");
    assert.equal(concurrent[1].lead.consentText, "Partner waitlist consent.");

    const originalCreatedAt = "2026-07-15T08:00:00.000Z";
    await asyncOnly.execute(
      "UPDATE waitlist_leads SET status = 'contacted', created_at = $1 WHERE id = $2",
      [originalCreatedAt, created.id],
    );
    const refreshed = await joinSellerWaitlist(asyncOnly, {
      phoneNumber: "  +234 801 234 5678  ",
      consent: true,
      source: "  community_event  ",
      consentText: "  Buyer requested launch updates.  ",
    });
    assert.equal(refreshed.duplicate, true);
    assert.equal(refreshed.lead.id, created.id);
    assert.equal(refreshed.lead.rawPhoneNumber, "  +234 801 234 5678  ");
    assert.equal(refreshed.lead.source, "community_event");
    assert.equal(refreshed.lead.consentText, "Buyer requested launch updates.");
    assert.equal(refreshed.lead.status, "contacted");
    assert.equal(refreshed.lead.createdAt, originalCreatedAt);

    assert.equal((await findWaitlistLeadByPhone(asyncOnly, "0801 234 5678"))?.id, created.id);
    assert.equal((await getWaitlistLead(asyncOnly, created.id)).source, "community_event");
    assert.equal(await findWaitlistLeadByPhone(asyncOnly, "0809 999 9999"), undefined);
    await assert.rejects(() => getWaitlistLead(asyncOnly, "missing-waitlist-lead"), /Waitlist lead not found/);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM waitlist_leads"))?.count, 1);
  } finally {
    await db.close();
  }
});

test("privacy request intake and admin review use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000201", roles: ["buyer"] });
    const otherBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000202", roles: ["buyer"] });
    const thirdBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000203", roles: ["buyer"] });

    await assert.rejects(
      () => createPrivacyDeletionRequest(asyncOnly, { userId: buyer.id, phoneNumber: otherBuyer.phoneNumber }),
      /verified WhatsApp phone/,
    );

    const [first, duplicate] = await Promise.all([
      createPrivacyDeletionRequest(asyncOnly, { userId: buyer.id, phoneNumber: "08000000201" }),
      createPrivacyDeletionRequest(asyncOnly, { userId: buyer.id, phoneNumber: buyer.phoneNumber }),
    ]);
    const opened = first.duplicate ? duplicate : first;
    const repeated = first.duplicate ? first : duplicate;
    assert.equal(opened.duplicate, false);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.request.id, opened.request.id);
    assert.equal(opened.request.phoneNumber, buyer.phoneNumber);
    assert.match(opened.request.confirmationCode, /^NEO-PRIV-[A-F0-9]{16}$/);
    assert.deepEqual(await getPrivacyRequest(asyncOnly, opened.request.id), opened.request);
    assert.equal((await privacyDeletionRequestForPhone(asyncOnly, "08000000201"))?.id, opened.request.id);
    assert.equal(
      (await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM privacy_requests WHERE phone_number = $1 AND status IN ('pending', 'in_review')", [buyer.phoneNumber]))?.count,
      1,
    );
    assert.equal(
      (await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'privacy_request' AND entity_id = $1 AND action = 'privacy_request.opened'", [opened.request.id]))?.count,
      1,
    );
    await assert.rejects(
      () => asyncOnly.execute(
        `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
         VALUES ('duplicate-open-request', $1, $2, 'deletion', 'pending', 'NEO-PRIV-DUPLICATE', $3)`,
        [buyer.id, buyer.phoneNumber, "2026-07-15T09:00:00.000Z"],
      ),
      /duplicate key value violates unique constraint/,
    );

    await assert.rejects(
      () => reviewPrivacyRequest(asyncOnly, {
        actor: { actorType: "user", actorId: buyer.id },
        requestId: opened.request.id,
        status: "in_review",
        notes: "User actors cannot review requests.",
      }),
      /Only admins/,
    );
    await assert.rejects(
      () => reviewPrivacyRequest(asyncOnly, {
        actor: { actorType: "admin", actorId: "async-privacy-admin" },
        requestId: opened.request.id,
        status: "in_review",
        notes: "   ",
      }),
      /Review notes are required/,
    );
    const inReview = await reviewPrivacyRequest(asyncOnly, {
      actor: { actorType: "admin", actorId: "async-privacy-admin" },
      requestId: opened.request.id,
      status: "in_review",
      notes: "  Identity verification started.  ",
    });
    assert.equal(inReview.status, "in_review");
    assert.equal(inReview.resolutionNotes, "Identity verification started.");
    assert.equal(inReview.resolvedAt, undefined);
    await assert.rejects(
      () => reviewPrivacyRequest(asyncOnly, {
        actor: { actorType: "admin", actorId: "async-privacy-admin" },
        requestId: opened.request.id,
        status: "in_review",
        notes: "Duplicate review state.",
      }),
      /Cannot move privacy request from in_review to in_review/,
    );
    const [blocked, replayed] = await Promise.all([
      reviewPrivacyRequest(asyncOnly, {
        actor: { actorType: "admin", actorId: "async-privacy-admin" },
        requestId: opened.request.id,
        status: "completed",
        notes: "  Eligible profile data deleted; required audit records retained.  ",
      }),
      reviewPrivacyRequest(asyncOnly, {
        actor: { actorType: "admin", actorId: "async-privacy-admin" },
        requestId: opened.request.id,
        status: "completed",
        notes: "Concurrent replay must not create another assessment.",
      }),
    ]);
    assert.equal(blocked.status, "fulfilment_blocked");
    assert.match(blocked.resolutionNotes ?? "", /full deletion and anonymisation postconditions are not yet proved/i);
    assert.equal(blocked.resolvedAt, undefined);
    assert.equal(blocked.fulfilmentAssessment?.outcome, "blocked");
    assert.equal(blocked.fulfilmentAssessment?.categoryResults.find((result) => result.category === "retention_preferences")?.outcome, "fulfilled");
    assert.equal(replayed.fulfilmentAssessment?.id, blocked.fulfilmentAssessment?.id);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM privacy_fulfilment_assessments WHERE privacy_request_id = $1", [opened.request.id]))?.count, 1);
    const assessmentEvidence = (await asyncOnly.queryOne<{ category_results_json: string }>("SELECT category_results_json FROM privacy_fulfilment_assessments WHERE privacy_request_id = $1", [opened.request.id]))?.category_results_json ?? "";
    assert.doesNotMatch(assessmentEvidence, new RegExp(buyer.phoneNumber.replace("+", "\\+")));
    assert.doesNotMatch(assessmentEvidence, new RegExp(buyer.id));
    await assert.rejects(
      asyncOnly.execute("UPDATE privacy_fulfilment_assessments SET outcome = 'complete' WHERE privacy_request_id = $1", [opened.request.id]),
      /append-only/i,
    );
    await assert.rejects(
      asyncOnly.execute("DELETE FROM privacy_fulfilment_assessments WHERE privacy_request_id = $1", [opened.request.id]),
      /append-only/i,
    );
    await assert.rejects(reviewPrivacyRequest(asyncOnly, {
      actor: { actorType: "admin", actorId: "async-privacy-admin" },
      requestId: opened.request.id,
      status: "rejected",
      notes: "Synthetic attempt to reject after fulfilment started.",
    }), /Erasure has already started/);
    assert.equal((await getPrivacyRequest(asyncOnly, opened.request.id)).status, "fulfilment_blocked");

    const fourthBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000204", roles: ["buyer"] });
    const neverStarted = await createPrivacyDeletionRequest(asyncOnly, { userId: fourthBuyer.id, phoneNumber: fourthBuyer.phoneNumber });
    const rejected = await reviewPrivacyRequest(asyncOnly, {
      actor: { actorType: "admin", actorId: "async-privacy-admin" },
      requestId: neverStarted.request.id,
      status: "rejected",
      notes: "Synthetic rejection before fulfilment.",
    });
    assert.equal(rejected.status, "rejected");
    assert.ok(rejected.resolvedAt);

    const reopened = await createPrivacyDeletionRequest(asyncOnly, { userId: fourthBuyer.id, phoneNumber: fourthBuyer.phoneNumber });
    const other = await createPrivacyDeletionRequest(asyncOnly, { userId: otherBuyer.id, phoneNumber: otherBuyer.phoneNumber });
    const third = await createPrivacyDeletionRequest(asyncOnly, { userId: thirdBuyer.id, phoneNumber: thirdBuyer.phoneNumber });
    assert.equal(reopened.duplicate, false);
    assert.notEqual(reopened.request.id, neverStarted.request.id);
    await reviewPrivacyRequest(asyncOnly, {
      actor: { actorType: "admin", actorId: "async-privacy-admin" },
      requestId: other.request.id,
      status: "in_review",
      notes: "Second requester verification underway.",
    });
    const tiedAt = "2026-07-15T10:00:00.000Z";
    await asyncOnly.execute("UPDATE privacy_requests SET requested_at = $1 WHERE id IN ($2, $3)", [tiedAt, reopened.request.id, third.request.id]);
    const queue = await privacyRequestsForReview(asyncOnly);
    const tiedPendingIds = queue.filter((request) => request.status === "pending" && [reopened.request.id, third.request.id].includes(request.id)).map((request) => request.id);
    assert.deepEqual(tiedPendingIds, [...tiedPendingIds].sort());
    assert.deepEqual(queue.map((request) => request.status), ["pending", "pending", "in_review", "fulfilment_blocked", "rejected"]);

    const audits = await asyncOnly.query<{ action: string; before_snapshot: string | null; after_snapshot: string }>(
      "SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE entity_type = 'privacy_request' AND entity_id = $1",
      [opened.request.id],
    );
    assert.deepEqual(new Set(audits.map((audit) => audit.action)), new Set(["privacy_request.opened", "privacy_request.in_review", "privacy_request.fulfilment_blocked"]));
    const openedAudit = audits.find((audit) => audit.action === "privacy_request.opened");
    const reviewAudit = audits.find((audit) => audit.action === "privacy_request.in_review");
    const blockedAudit = audits.find((audit) => audit.action === "privacy_request.fulfilment_blocked");
    assert.equal(openedAudit?.before_snapshot, null);
    assert.equal((JSON.parse(openedAudit?.after_snapshot ?? "{}") as { status?: string }).status, "pending");
    assert.equal((JSON.parse(reviewAudit?.before_snapshot ?? "{}") as { status?: string }).status, "pending");
    assert.equal((JSON.parse(reviewAudit?.after_snapshot ?? "{}") as { status?: string }).status, "in_review");
    assert.equal((JSON.parse(blockedAudit?.before_snapshot ?? "{}") as { status?: string }).status, "in_review");
    assert.equal((JSON.parse(blockedAudit?.after_snapshot ?? "{}") as { status?: string }).status, "fulfilment_blocked");
    await assert.rejects(() => getPrivacyRequest(asyncOnly, "missing-privacy-request"), /Privacy request not found/);
  } finally {
    await db.close();
  }
});

test("ported commerce, queue, provider runtime, catalogue, order, affiliate, group-deal, payment, shipment, and audit paths use the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const owner = await createUser(asyncOnly, { phoneNumber: "+2348000000101", roles: ["merchant_owner"] });
    const buyer = await createUser(asyncOnly, { phoneNumber: "+2348000000102", roles: ["buyer"] });
    const groupBuyer = await createUser(asyncOnly, { phoneNumber: "+2348000000103", roles: ["buyer"] });
    const merchant = await createMerchant(asyncOnly, { ownerUserId: owner.id, businessName: "Async Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = await createStore(asyncOnly, { merchantId: merchant.id, name: "Async Store", slug: `async-${merchant.id}`, status: "active" });
    const pickup = await createAddress(asyncOnly, { userId: owner.id, recipientName: "Async Store", phoneNumber: owner.phoneNumber, line1: "1 Store Road", city: "Yaba", state: "Lagos" });
    const delivery = await createAddress(asyncOnly, { userId: buyer.id, recipientName: "Async Buyer", phoneNumber: buyer.phoneNumber, line1: "2 Buyer Road", city: "Yaba", state: "Lagos" });
    const groupDelivery = await createAddress(asyncOnly, { userId: groupBuyer.id, recipientName: "Async Group Buyer", phoneNumber: groupBuyer.phoneNumber, line1: "3 Buyer Road", city: "Yaba", state: "Lagos" });
    const product = await createProduct(asyncOnly, { storeId: store.id, title: "Async Product", category: "retail", basePrice: 10_000 });
    const variant = await createProductVariant(asyncOnly, { productId: product.id, sku: `ASYNC-${product.id}`, name: "Default", price: 10_000, initialStock: 5 });
    await publishProduct(asyncOnly, product.id);
    const order = await createOrderFromVariant(asyncOnly, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const paymentPendingOrder = await transitionOrderStatus(asyncOnly, order.id, "payment_pending", { actorType: "system", actorId: "async-test" });
    const payment = await initiatePayment(asyncOnly, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
    const confirmed = await processPaymentWebhook(asyncOnly, {
      payload: { eventId: `async-payment-${payment.id}`, providerReference: payment.providerReference, status: "confirmed" },
    });
    const quote = await requestShipmentQuote(asyncOnly, {
      orderId: order.id,
      pickupAddressId: pickup.id,
      deliveryAddressId: delivery.id,
      actor: { actorType: "user", actorId: owner.id },
    });
    const shipment = await confirmShipmentQuote(asyncOnly, {
      quoteId: quote.id,
      orderId: order.id,
      actor: { actorType: "user", actorId: owner.id },
    });
    const tracked = await processTrackingWebhook(asyncOnly, {
      payload: {
        eventId: `async-tracking-${shipment.id}`,
        trackingNumber: shipment.trackingNumber,
        status: "in_transit",
        description: "Async shipment in transit",
      },
    });

    assert.equal((await storeForMerchant(asyncOnly, merchant.id))?.id, store.id);
    assert.deepEqual(await getStore(asyncOnly, store.id), store);
    assert.equal((await merchantForOwner(asyncOnly, owner.id))?.id, merchant.id);
    assert.equal((await findUserByPhoneNumber(asyncOnly, buyer.phoneNumber))?.id, buyer.id);
    assert.deepEqual(await getUser(asyncOnly, buyer.id), buyer);
    assert.deepEqual(await getMerchant(asyncOnly, merchant.id), merchant);
    assert.deepEqual((await addUserRole(asyncOnly, owner.id, "buyer")).roles, ["merchant_owner", "buyer"]);
    assert.equal((await updateMerchantVerificationStatus(asyncOnly, merchant.id, "pending", { actorType: "admin", actorId: "async-test" })).verificationStatus, "pending");
    assert.equal((await updateMerchantStatus(asyncOnly, merchant.id, "active", { actorType: "admin", actorId: "async-test" })).status, "active");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = $1 AND entity_id = $2", ["merchant", merchant.id]))?.count, 2);
    const payoutActor = { actorType: "user" as const, actorId: owner.id };
    const declinedPayout = await submitMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, bankCode: "044", accountNumber: "1111111111", encryptionSecret: "async-secret", provider: mockIdentityProvider, actor: payoutActor });
    assert.equal((await confirmMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, payoutAccountId: declinedPayout.id, confirm: false, actor: payoutActor })).status, "declined");
    const firstPayout = await submitMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "async-secret", provider: mockIdentityProvider, actor: payoutActor });
    assert.equal(await decryptMerchantPayoutAccountNumber(asyncOnly, merchant.id, firstPayout.id, "async-secret"), "0123456789");
    await confirmMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, payoutAccountId: firstPayout.id, confirm: true, actor: payoutActor });
    const replacementPayout = await submitMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, bankCode: "044", accountNumber: "2222222222", encryptionSecret: "async-secret", provider: mockIdentityProvider, actor: payoutActor });
    await confirmMerchantPayoutAccount(asyncOnly, { merchantId: merchant.id, payoutAccountId: replacementPayout.id, confirm: true, actor: payoutActor });
    assert.equal((await activePayoutAccountForMerchant(asyncOnly, merchant.id))?.id, replacementPayout.id);
    assert.deepEqual((await payoutAccountsForMerchant(asyncOnly, merchant.id)).map((account) => account.status), ["confirmed", "replaced", "declined"]);
    assert.equal((await getMerchant(asyncOnly, merchant.id)).kycLevel, "bank_verified");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'merchant_payout_account'", []))?.count, 7);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE before_snapshot LIKE $1 OR after_snapshot LIKE $1", ["%0123456789%"]))?.count, 0);
    assert.equal((await getProduct(asyncOnly, product.id)).status, "published");
    assert.equal((await getProductVariant(asyncOnly, variant.id)).reservedQuantity, 1);
    assert.equal((await getOrder(asyncOnly, order.id)).status, "in_transit");
    assert.equal(paymentPendingOrder.status, "payment_pending");
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal((await getPayment(asyncOnly, payment.id)).status, "confirmed");
    assert.equal((await paymentForOrder(asyncOnly, order.id))?.id, payment.id);
    assert.equal((await getShipmentQuote(asyncOnly, quote.id)).status, "accepted");
    assert.equal((await getShipment(asyncOnly, shipment.id)).status, "in_transit");
    assert.equal((await shipmentForOrder(asyncOnly, order.id))?.id, shipment.id);
    assert.equal((await trackingEventsForShipment(asyncOnly, shipment.id)).length, 1);
    assert.equal(tracked.order.status, "in_transit");
    assert.ok(((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = $1 AND entity_id = $2", ["order", order.id]))?.count ?? 0) >= 5);
    assert.equal((await publishedCatalogueVariant(asyncOnly, variant.id))?.variant.id, variant.id);
    assert.equal((await catalogueSummaryForStore(asyncOnly, store.id)).totalProducts, 1);
    assert.equal((await sellerCatalogueForStore(asyncOnly, store.id))[0]?.product.id, product.id);
    assert.equal((await getMerchantOrderByNumber(asyncOnly, merchant.id, order.orderNumber))?.id, order.id);
    assert.equal((await getOrderByNumber(asyncOnly, order.orderNumber))?.id, order.id);
    assert.deepEqual((await ordersForMerchant(asyncOnly, merchant.id)).map((record) => record.id), [order.id]);

    const creator = await createCreatorProfile(asyncOnly, {
      actor: { actorType: "user", actorId: groupBuyer.id },
      displayName: "Async Creator",
      handle: "async-creator",
      userId: groupBuyer.id,
    });
    const campaign = await createAffiliateCampaign(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      merchantId: merchant.id,
      title: "Async Creator Campaign",
      productIds: [product.id],
      commissionType: "percentage",
      commissionValue: 1_000,
    });
    const affiliateLink = await createAffiliateLink(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      campaignId: campaign.id,
      creatorId: creator.id,
      code: "async-referral",
    });
    assert.equal((await affiliateLinkTargetByCode(asyncOnly, affiliateLink.code))?.productId, product.id);
    assert.equal(await affiliateLinkTargetByCode(asyncOnly, "x"), undefined);
    assert.equal((await recordAffiliateClick(asyncOnly, affiliateLink.code, { surface: "async-only" }))?.eventType, "click");
    const attributed = await attributeOrderToAffiliateLink(asyncOnly, {
      actor: { actorType: "user", actorId: buyer.id },
      affiliateLinkId: affiliateLink.id,
      orderId: order.id,
      buyerId: buyer.id,
    });
    assert.equal(attributed.event.eventType, "order_created");
    assert.equal((await getOrder(asyncOnly, order.id)).attributionId, affiliateLink.id);
    assert.equal((await attributionEventsForOrder(asyncOnly, order.id)).length, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'campaign' AND entity_id = $1", [campaign.id]))?.count, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'affiliate_link' AND entity_id = $1", [affiliateLink.id]))?.count, 1);

    const groupDeal = await createGroupDeal(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      merchantId: merchant.id,
      productVariantId: variant.id,
      threshold: 2,
      discountedPrice: 9_000,
      deadlineAt: "2099-07-15T00:00:00.000Z",
      code: "ASYNC2",
    });
    const firstJoin = await joinGroupDeal(asyncOnly, {
      actor: { actorType: "user", actorId: buyer.id },
      code: groupDeal.code,
      buyerId: buyer.id,
      deliveryAddressId: delivery.id,
    });
    assert.equal(firstJoin.page.deal.status, "active");
    const secondJoin = await joinGroupDeal(asyncOnly, {
      actor: { actorType: "user", actorId: groupBuyer.id },
      code: groupDeal.code,
      buyerId: groupBuyer.id,
      deliveryAddressId: groupDelivery.id,
    });
    assert.equal(secondJoin.page.deal.status, "successful");
    assert.equal(secondJoin.page.orders.length, 2);
    assert.equal((await groupDealPageByCode(asyncOnly, groupDeal.code))?.deal.status, "successful");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'group_deal' AND entity_id = $1", [groupDeal.id]))?.count, 4);

    const expiringDeal = await createGroupDeal(asyncOnly, {
      actor: { actorType: "user", actorId: owner.id },
      merchantId: merchant.id,
      productVariantId: variant.id,
      threshold: 2,
      discountedPrice: 8_500,
      deadlineAt: "2099-07-15T00:00:00.000Z",
      code: "ASYNCX",
    });
    assert.equal((await groupDealPageByCode(asyncOnly, expiringDeal.code, { now: new Date("2100-07-15T00:00:00.000Z") }))?.deal.status, "expired");

    const rawBody = JSON.stringify({
      eventId: `async-inbox-${order.id}`,
      providerMessageId: `wamid-${order.id}`,
      fromPhoneNumber: buyer.phoneNumber,
      messageType: "text",
      body: "track order",
    });
    const receipt = await receiveWhatsAppCallback(asyncOnly, {
      provider: mockWhatsAppProvider,
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
    });
    assert.equal(receipt.duplicate, false);
    assert.equal((await receiveWhatsAppCallback(asyncOnly, {
      provider: mockWhatsAppProvider,
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
    })).duplicate, true);
    const claimedInbox = await claimNextInboxEvent(asyncOnly, "async-worker");
    assert.equal(claimedInbox?.id, receipt.event.id);
    await completeInboxEvent(asyncOnly, receipt.event.id, { accepted: true });
    assert.equal((await getInboxEvent(asyncOnly, receipt.event.id)).status, "completed");

    const queuedDelivery = (await enqueueOutboxCommand<WhatsAppSendCommandPayload>(asyncOnly, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: buyer.phoneNumber,
      payload: { message: { toPhoneNumber: buyer.phoneNumber, messageType: "text", body: "Async delivery" } },
      idempotencyKey: `${receipt.event.id}:async_delivery:0`,
      orderingSequence: 0,
      provider: mockWhatsAppProvider.name,
    })).command;
    const claimedDelivery = await claimNextOutboxCommand(asyncOnly, "async-worker");
    assert.equal(claimedDelivery?.id, queuedDelivery.id);
    const deliveredResult = await deliverWhatsAppOutboxCommand(asyncOnly, await getOutboxCommand<WhatsAppSendCommandPayload>(asyncOnly, claimedDelivery!.id), mockWhatsAppProvider);
    await completeOutboxCommand(asyncOnly, claimedDelivery!.id, deliveredResult);
    assert.equal((await getOutboxCommand(asyncOnly, claimedDelivery!.id)).status, "completed");

    const ambiguous = (await enqueueOutboxCommand(asyncOnly, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: `${buyer.phoneNumber}:reconciliation`,
      payload: { message: { toPhoneNumber: buyer.phoneNumber, messageType: "text", body: "Needs reconciliation" } },
      idempotencyKey: `${receipt.event.id}:reconciliation:0`,
      orderingSequence: 0,
      provider: mockWhatsAppProvider.name,
    })).command;
    const claimedAmbiguous = await claimNextOutboxCommand(asyncOnly, "async-worker");
    assert.equal(claimedAmbiguous?.id, ambiguous.id);
    await failOutboxCommand(asyncOnly, claimedAmbiguous!, new AmbiguousProviderError("Unknown provider result"));
    const reconciled = await resolveOutboxReconciliation(asyncOnly, ambiguous.id, {
      outcome: "failed",
      actor: { actorType: "admin", actorId: "async-test" },
      note: "Provider confirmed no delivery",
    });
    assert.equal(reconciled.status, "dead_letter");
    assert.equal((await replayOutboxCommand(asyncOnly, ambiguous.id, { actorType: "admin", actorId: "async-test" })).status, "pending");
    assert.equal((await queueSnapshot(asyncOnly)).inbox.completed, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = $1", [ambiguous.id]))?.count, 2);
  } finally {
    await db.close();
  }
});

test("WhatsApp worker persists conversation state through the async-only database contract", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const phoneNumber = "+2348000000199";
    const asyncOnly = requireAsyncOnlyDatabase(db);
    const rawBody = JSON.stringify({
      eventId: "async-conversation-event",
      providerMessageId: "async-conversation-message",
      fromPhoneNumber: phoneNumber,
      messageType: "text",
      body: "hello",
    });
    const receipt = await receiveWhatsAppCallback(asyncOnly, {
      provider: mockWhatsAppProvider,
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
    });
    const handlers = createRuntimeWorkerHandlers(asyncOnly, {
      whatsappProvider: mockWhatsAppProvider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "direct",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: false,
    });

    const processed = await runDurableWorkerOnce(asyncOnly, handlers, { workerId: "async-conversation-worker" });

    assert.equal(processed.inbox?.outcome, "processed");
    assert.equal((await getInboxEvent(asyncOnly, receipt.event.id)).status, "completed");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 2);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM whatsapp_webhook_events"))?.count, 1);
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_decisions"))?.count, 1);
  } finally {
    await db.close();
  }
});

test("Postgres creates one support case under concurrent escalation", async () => {
  const schema = `neo_support_race_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await runMigrations(first);
  const second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
  try {
    const buyer = await createUser(first, { phoneNumber: "+2348000000431", roles: ["buyer"] });
    const now = "2026-07-15T12:00:00.000Z";
    await first.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ('postgres-support-session', 'whatsapp', $1, $2, 'buyer', 'buyer_discovery', 'buyer_discovery_search', '{}', $3, $4, $5, 0, 1, 'active')`,
      [buyer.id, buyer.phoneNumber, now, now, `whatsapp:${buyer.phoneNumber}`],
    );
    const [left, right] = await Promise.all([
      openSupportCase(first, { chatSessionId: "postgres-support-session", requesterUserId: buyer.id, reason: "User requested support", now }),
      openSupportCase(second, { chatSessionId: "postgres-support-session", requesterUserId: buyer.id, reason: "User requested support", now }),
    ]);
    assert.equal(left.supportCase.id, right.supportCase.id);
    assert.deepEqual([left.duplicate, right.duplicate].sort(), [false, true]);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'support_case' AND action = 'support_case.opened'"))?.count, 1);
    assert.equal((await first.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = 'postgres-support-session'"))?.automation_status, "paused");
  } finally {
    await first.close();
    await second.close();
  }
});

test("Postgres serializes conversations, skips locked claims, shares rate limits, and claims auth tokens once", async () => {
  const schema = `neo_phase2_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await runMigrations(first);
  const second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
  try {
    const receivedAt = "2026-07-14T10:00:00.000Z";
    await receiveInboxEvent(first, { provider: "meta", eventType: "whatsapp_message", providerEventId: "one", conversationKey: "+2348000000001", occurredAt: receivedAt, payload: { value: 1 }, now: receivedAt });
    await receiveInboxEvent(second, { provider: "meta", eventType: "whatsapp_message", providerEventId: "two", conversationKey: "+2348000000001", occurredAt: "2026-07-14T10:00:01.000Z", payload: { value: 2 }, now: receivedAt });
    await receiveInboxEvent(second, { provider: "meta", eventType: "whatsapp_message", providerEventId: "three", conversationKey: "+2348000000002", occurredAt: receivedAt, payload: { value: 3 }, now: receivedAt });
    const claimOne = await claimNextInboxEvent(first, "worker-one", { now: receivedAt });
    const claimTwo = await claimNextInboxEvent(second, "worker-two", { now: receivedAt });
    assert.equal(claimOne?.providerEventId, "one");
    assert.equal(claimTwo?.providerEventId, "three");
    await completeInboxEvent(first, claimOne!.id, {}, receivedAt);
    await completeInboxEvent(second, claimTwo!.id, {}, receivedAt);
    assert.equal((await claimNextInboxEvent(second, "worker-two", { now: receivedAt }))?.providerEventId, "two");

    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const locked = first.withAdvisoryLock("same-phone", async () => { order.push("first"); entered(); await gate; });
    await enteredPromise;
    const waiting = second.withAdvisoryLock("same-phone", () => { order.push("second"); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["first"]);
    release();
    await Promise.all([locked, waiting]);
    assert.deepEqual(order, ["first", "second"]);

    let finalAllowed = true;
    for (let index = 0; index < 11; index += 1) {
      const db = index % 2 ? first : second;
      finalAllowed = (await consumeRateLimit(db, "auth:shared-client", { name: "auth", max: 10, windowMs: 60_000 }, new Date(receivedAt))).allowed;
    }
    assert.equal(finalAllowed, false);

    const owner = await createUser(first, { phoneNumber: "+2348000000050", roles: ["merchant_owner"] });
    const merchant = await createMerchant(first, { ownerUserId: owner.id, businessName: "Concurrency Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = await createStore(first, { merchantId: merchant.id, name: "Concurrency Store", slug: `concurrency-${merchant.id}`, status: "active" });
    const product = await createProduct(first, { storeId: store.id, title: "One Item", category: "retail", basePrice: 10_000 });
    const variant = await createProductVariant(first, { productId: product.id, sku: `ONE-${product.id}`, name: "Default", price: 10_000, initialStock: 1 });
    await publishProduct(first, product.id);
    const reservationSql = `UPDATE product_variants SET reserved_quantity = reserved_quantity + $1
      WHERE id = $2 AND status = 'active' AND quantity_available - reserved_quantity >= $1`;
    const reservations = await Promise.all([first.execute(reservationSql, [1, variant.id]), second.execute(reservationSql, [1, variant.id])]);
    assert.equal(reservations.reduce((sum, result) => sum + result.changes, 0), 1);
    assert.equal((await getProductVariant(first, variant.id)).reservedQuantity, 1);

    const buyer = await createUser(first, { phoneNumber: "+2348000000051", roles: ["buyer"] });
    const remedyProduct = await createProduct(first, { storeId: store.id, title: "Remedy Race Item", category: "retail", basePrice: 11_000 });
    const remedyVariant = await createProductVariant(first, { productId: remedyProduct.id, sku: `REMEDY-RACE-${remedyProduct.id}`, name: "Default", price: 11_000, initialStock: 1 });
    await publishProduct(first, remedyProduct.id);
    const remedyOrder = await createOrderFromVariant(first, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: remedyVariant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const remedyResults = await Promise.all([
      cancelUnpaidOrderByBuyer(first, { orderId: remedyOrder.id, buyerId: buyer.id, expectedOrderStatus: "awaiting_payment", reason: "Concurrent cancellation" }),
      cancelUnpaidOrderByBuyer(second, { orderId: remedyOrder.id, buyerId: buyer.id, expectedOrderStatus: "awaiting_payment", reason: "Concurrent cancellation" }),
    ]);
    assert.deepEqual(remedyResults.map((result) => result.alreadyApplied).sort(), [false, true]);
    assert.equal((await getProductVariant(first, remedyVariant.id)).reservedQuantity, 0);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger WHERE product_variant_id = $1 AND type = 'order_cancelled'", [remedyVariant.id]))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1 AND action = 'order.cancelled_by_buyer'", [remedyOrder.id]))?.count, 1);

    const authProduct = await createProduct(first, { storeId: store.id, title: "Auth Item", category: "retail", basePrice: 12_000 });
    const authVariant = await createProductVariant(first, { productId: authProduct.id, sku: `AUTH-${authProduct.id}`, name: "Default", price: 12_000, initialStock: 1 });
    await publishProduct(first, authProduct.id);
    const authOrder = await createOrderFromVariant(first, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: authVariant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const challenge = await createBuyerOrderAuthChallenge(first, authOrder.orderNumber, buyer.phoneNumber);
    const claims = await Promise.allSettled([
      verifyBuyerOrderAuthChallenge(first, challenge.token),
      verifyBuyerOrderAuthChallenge(second, challenge.token),
    ]);
    assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
    assert.equal(claims.filter((claim) => claim.status === "rejected").length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_sessions WHERE order_id = $1", [authOrder.id]))?.count, 1);

    const payout = await submitMerchantPayoutAccount(first, { merchantId: merchant.id, bankCode: "058", accountNumber: "0123456789", encryptionSecret: "concurrency-secret", provider: mockIdentityProvider, actor: { actorType: "user", actorId: owner.id } });
    const payoutClaims = await Promise.allSettled([
      confirmMerchantPayoutAccount(first, { merchantId: merchant.id, payoutAccountId: payout.id, confirm: true, actor: { actorType: "user", actorId: owner.id } }),
      confirmMerchantPayoutAccount(second, { merchantId: merchant.id, payoutAccountId: payout.id, confirm: true, actor: { actorType: "user", actorId: owner.id } }),
    ]);
    assert.equal(payoutClaims.filter((claim) => claim.status === "fulfilled").length, 1);
    assert.equal(payoutClaims.filter((claim) => claim.status === "rejected").length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_payout_accounts WHERE merchant_id = $1 AND status = 'confirmed'", [merchant.id]))?.count, 1);

    const sellerChallenge = await createSellerAuthChallenge(first, owner.phoneNumber);
    const sellerClaims = await Promise.allSettled([
      verifySellerAuthChallenge(first, sellerChallenge.token),
      verifySellerAuthChallenge(second, sellerChallenge.token),
    ]);
    assert.equal(sellerClaims.filter((claim) => claim.status === "fulfilled").length, 1);
    assert.equal(sellerClaims.filter((claim) => claim.status === "rejected").length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM seller_sessions WHERE merchant_id = $1", [merchant.id]))?.count, 1);

    const admin = await createUser(first, { phoneNumber: "+2348000000052", roles: ["ops_admin"] });
    const adminChallenge = await createAdminAuthChallenge(first, admin.phoneNumber);
    const adminClaims = await Promise.allSettled([
      verifyAdminAuthChallenge(first, adminChallenge.token),
      verifyAdminAuthChallenge(second, adminChallenge.token),
    ]);
    assert.equal(adminClaims.filter((claim) => claim.status === "fulfilled").length, 1);
    assert.equal(adminClaims.filter((claim) => claim.status === "rejected").length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM admin_sessions WHERE user_id = $1", [admin.id]))?.count, 1);
  } finally {
    await first.close();
    await second.close();
  }
});

test("two web and two worker database instances drain an ordered inbox without loss", async () => {
  const schema = `neo_soak_${crypto.randomUUID().replaceAll("-", "")}`;
  const webOne = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await runMigrations(webOne);
  const webTwo = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  const workerOne = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  const workerTwo = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
  const databases = [webOne, webTwo, workerOne, workerTwo];
  try {
    const now = "2026-07-14T12:00:00.000Z";
    for (let index = 0; index < 100; index += 1) {
      await receiveInboxEvent(index % 2 ? webOne : webTwo, {
        provider: "meta",
        eventType: "whatsapp_message",
        providerEventId: `load-${index}`,
        conversationKey: `phone-${index % 20}`,
        occurredAt: new Date(Date.parse(now) + index).toISOString(),
        payload: { index },
        now,
      });
    }
    let completed = 0;
    for (let iteration = 0; iteration < 100; iteration += 1) {
      for (const [workerId, database] of [["worker-one", workerOne], ["worker-two", workerTwo]] as const) {
        const event = await claimNextInboxEvent(database, workerId, { now });
        if (event) { await completeInboxEvent(database, event.id, { ok: true }, now); completed += 1; }
      }
      if (completed === 100) break;
    }
    assert.equal(completed, 100);
    assert.equal((await webOne.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events WHERE status = 'completed'"))?.count, 100);
    assert.equal((await webTwo.queryOne<{ count: number }>("SELECT COUNT(DISTINCT provider_event_id) AS count FROM inbox_events"))?.count, 100);
  } finally {
    for (const database of databases) await database.close();
  }
});

test("SQLite to Postgres copy verifies rows, checksums, foreign keys, money, and inventory", async () => {
  const directory = mkdtempSync(join(tmpdir(), "neo-copy-"));
  const sqliteUrl = `file:${join(directory, "source.sqlite")}`;
  const schema = `neo_copy_${crypto.randomUUID().replaceAll("-", "")}`;
  const source = openMigrationSourceDatabase(sqliteUrl);
  try {
    // Legacy imports predate the PostgreSQL-only mobile inspection schema.
    const legacyMigrations = join(directory, "legacy-migrations");
    mkdirSync(legacyMigrations);
    const migrationSource = new URL("../db/migrations/", import.meta.url);
    for (const name of readdirSync(migrationSource).filter(name => name.endsWith(".sql") && Number.parseInt(name, 10) < 96)) {
      copyFileSync(new URL(name, migrationSource), join(legacyMigrations, name));
    }
    await runMigrations(source, legacyMigrations);
    await createUser(source, { phoneNumber: "+2348000000099", roles: ["buyer"] });
  } finally {
    await source.close();
  }
  try {
    const dryRun = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl, postgresSchema: schema });
    assert.equal(dryRun.mode, "dry-run");
    assert.equal(dryRun.sourceForeignKeyViolations, 0);
    const applied = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl, postgresSchema: schema, apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(applied.targetForeignKeyViolations, 0);
    assert.ok(applied.tables.every((table) => table.sourceRows === table.targetRows && table.sourceChecksum === table.targetChecksum));
    const target = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
    try { assert.equal((await target.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1); }
    finally { await target.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite to Postgres copy verifies copied source columns and ignores only target-only additive columns", async () => {
  const directory = mkdtempSync(join(tmpdir(), "neo-copy-columns-"));
  const sqliteUrl = `file:${join(directory, "source.sqlite")}`;
  const source = openMigrationSourceDatabase(sqliteUrl);
  try {
    const legacyMigrations = join(directory, "legacy-migrations");
    mkdirSync(legacyMigrations);
    const migrationSource = new URL("../db/migrations/", import.meta.url);
    for (const name of readdirSync(migrationSource).filter(name => name.endsWith(".sql") && Number.parseInt(name, 10) < 96)) {
      copyFileSync(new URL(name, migrationSource), join(legacyMigrations, name));
    }
    await runMigrations(source, legacyMigrations);
    await createUser(source, { phoneNumber: "+2348000000098", roles: ["buyer"] });
  } finally {
    await source.close();
  }
  const copyWithTrigger = async (triggerBody: string) => {
    const schema = `neo_copy_${crypto.randomUUID().replaceAll("-", "")}`;
    const prepared = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
    try {
      await runMigrations(prepared);
      await prepared.execute(`CREATE FUNCTION copy_probe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${triggerBody} RETURN NEW; END $$`);
      await prepared.execute("CREATE TRIGGER copy_probe BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION copy_probe()");
    } finally {
      await prepared.close();
    }
    try {
      return await copySqliteToPostgres({ sqliteUrl, postgresUrl, postgresSchema: schema, apply: true });
    } finally {
      await openDatabase(postgresUrl, { schema, dropSchemaOnClose: true }).close();
    }
  };
  try {
    const targetOnly = await copyWithTrigger("NEW.identity_state := 'suspended';");
    assert.ok(targetOnly.tables.every((table) => table.sourceChecksum === table.targetChecksum));
    await assert.rejects(copyWithTrigger("NEW.phone_number := '+2348000000097';"), /Copy verification failed for users\./);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function requireAsyncOnlyDatabase(db: AppDatabase): AppDatabase {
  for (const method of ["prepare", "exec", "legacyTransaction", "runInTransaction"]) {
    assert.equal(method in db, false);
  }
  return db;
}
