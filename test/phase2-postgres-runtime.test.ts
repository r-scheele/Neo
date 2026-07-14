import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { adminDashboardPage, adminDisputeCentrePage, adminPaymentReconciliationPage, adminRiskPage, adminVerificationQueuePage } from "../src/admin";
import { adminSessionContext, adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/admin-auth";
import { affiliateLinkTargetByCode, attributeOrderToAffiliateLink, attributionEventsForOrder, createAffiliateCampaign, createAffiliateLink, recordAffiliateClick } from "../src/affiliates";
import { buyerOrderSessionContext, buyerOrderSessionCookie, createBuyerOrderAuthChallenge, hasRecentBuyerOrderAuthChallenge, verifyBuyerOrderAuthChallenge } from "../src/buyer-auth";
import { catalogueSummaryForStore, createProduct, createProductVariant, getProduct, getProductVariant, publishProduct, publishedCatalogueVariant, sellerCatalogueForStore } from "../src/catalog";
import { addUserRole, createAddress, createMerchant, createStore, createUser, findUserByPhoneNumber, getMerchant, getStore, getUser, merchantForOwner, storeForMerchant, updateMerchantStatus, updateMerchantVerificationStatus } from "../src/commerce";
import { createCreatorProfile } from "../src/creators";
import { copySqliteToPostgres } from "../src/database-copy";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { AmbiguousProviderError, claimNextInboxEvent, claimNextOutboxCommand, completeInboxEvent, completeOutboxCommand, enqueueOutboxCommand, failOutboxCommand, getInboxEvent, getOutboxCommand, queueSnapshot, receiveInboxEvent, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/durable-queue";
import { createGroupDeal, groupDealPageByCode, joinGroupDeal } from "../src/group-deals";
import { activePayoutAccountForMerchant, confirmMerchantPayoutAccount, decryptMerchantPayoutAccountNumber, mockIdentityProvider, payoutAccountsForMerchant, submitMerchantPayoutAccount } from "../src/identity";
import { createOrderFromVariant, getMerchantOrderByNumber, getOrder, getOrderByNumber, ordersForMerchant, transitionOrderStatus } from "../src/orders";
import { getPayment, initiatePayment, mockPaymentProvider, paymentForOrder, processPaymentWebhook } from "../src/payments";
import { PendingActionError, beginPendingActionExecution, cancelPendingAction, completePendingAction, createPendingPlaceOrderAction, getPendingAction, invalidatePendingAction, latestOpenPendingAction, validatePendingActionConfirmation, type PendingPlaceOrderPayload } from "../src/pending-actions";
import { createRuntimeWorkerHandlers, deliverWhatsAppOutboxCommand, receiveWhatsAppCallback, type WhatsAppSendCommandPayload } from "../src/provider-runtime";
import { consumeRateLimit } from "../src/rate-limit";
import { createSellerAuthChallenge, sellerSessionContext, sellerSessionCookie, verifySellerAuthChallenge } from "../src/seller-auth";
import { confirmShipmentQuote, getShipment, getShipmentQuote, mockLogisticsProvider, processTrackingWebhook, requestShipmentQuote, shipmentForOrder, trackingEventsForShipment } from "../src/shipments";
import { createMockWhatsAppSignature, mockConversationPlanner, mockWhatsAppProvider } from "../src/whatsapp";

const postgresUrl = process.env.NEO_TEST_POSTGRES_URL;

test("async database contract uses canonical numbered parameters on SQLite", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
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

test("pending-action state transitions do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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
  } finally {
    await db.close();
  }
});

test("buyer order-auth challenges and sessions do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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

test("seller-auth challenges and sessions do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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

test("admin-auth challenges and sessions do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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

test("admin operations pages and risk aggregation do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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

test("ported commerce, queue, provider runtime, catalogue, order, affiliate, group-deal, payment, shipment, and audit paths do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const asyncOnly = withoutLegacyStatements(db);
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

test("WhatsApp worker persists conversation state without the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const phoneNumber = "+2348000000199";
    const asyncOnly = withoutLegacyStatements(db);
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

test("Postgres serializes conversations, skips locked claims, shares rate limits, and claims auth tokens once", { skip: !postgresUrl }, async () => {
  const schema = `neo_phase2_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  runMigrations(first);
  const second = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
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

test("two web and two worker database instances drain an ordered inbox without loss", { skip: !postgresUrl }, async () => {
  const schema = `neo_soak_${crypto.randomUUID().replaceAll("-", "")}`;
  const webOne = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  runMigrations(webOne);
  const webTwo = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  const workerOne = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  const workerTwo = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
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

test("SQLite to Postgres copy verifies rows, checksums, foreign keys, money, and inventory", { skip: !postgresUrl }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "neo-copy-"));
  const sqliteUrl = `file:${join(directory, "source.sqlite")}`;
  const schema = `neo_copy_${crypto.randomUUID().replaceAll("-", "")}`;
  const source = openDatabase(sqliteUrl, { useTestPostgresOverride: false });
  try {
    runMigrations(source);
    await createUser(source, { phoneNumber: "+2348000000099", roles: ["buyer"] });
  } finally {
    await source.close();
  }
  try {
    const dryRun = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl!, postgresSchema: schema });
    assert.equal(dryRun.mode, "dry-run");
    assert.equal(dryRun.sourceForeignKeyViolations, 0);
    const applied = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl!, postgresSchema: schema, apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(applied.targetForeignKeyViolations, 0);
    assert.ok(applied.tables.every((table) => table.sourceRows === table.targetRows && table.sourceChecksum === table.targetChecksum));
    const target = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
    try { assert.equal((await target.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1); }
    finally { await target.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function withoutLegacyStatements(db: AppDatabase): AppDatabase {
  let proxy: AppDatabase;
  proxy = new Proxy(db, {
    get(target, property, receiver) {
      if (property === "prepare" || property === "exec" || property === "legacyTransaction") {
        return () => { throw new Error(`Legacy database method ${String(property)} was called.`); };
      }
      if (property === "transaction") {
        return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(proxy));
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return proxy;
}
