import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  PendingActionError,
  beginPendingActionExecution,
  completePendingAction,
  createPendingCancelOrderAction,
  createPendingPlaceOrderAction,
  createPendingPrivacyDeletionRequestAction,
  getPendingAction,
  parsePendingActionCancellation,
  parsePendingOrderRemedyConfirmation,
  parsePendingPrivacyDeletionCancellation,
  parsePendingPrivacyDeletionConfirmation,
  pendingActionCancellationId,
  pendingOrderRemedyConfirmationId,
  pendingPrivacyDeletionCancellationId,
  pendingPrivacyDeletionConfirmationId,
  type PendingPlaceOrderPayload,
} from "../src/shared/pending-actions";

test("pending actions reject wrong tokens and actors, execute once, and reject replay", async () => {
  await withPendingActionDb(async (db) => {
    const fixture = await pendingActionFixture(db);
    const action = await createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "Order summary" });

    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: "0".repeat(64), confirmationEventId: "wrong-token" }),
      (error) => error instanceof PendingActionError && error.code === "invalid_token",
    );
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.otherUserId, payloadDigest: action.payloadDigest, confirmationEventId: "wrong-actor" }),
      (error) => error instanceof PendingActionError && error.code === "wrong_actor",
    );

    const executing = await beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "confirm-1" });
    assert.equal(executing.status, "executing");
    const completed = await completePendingAction(db, action.id, { orderId: "order-1", paymentId: "payment-1" });
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.resultEntityIds, { orderId: "order-1", paymentId: "payment-1" });
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "replay" }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
  });
});

test("pending actions expire and action type is bound to the confirmation", async () => {
  await withPendingActionDb(async (db) => {
    const fixture = await pendingActionFixture(db);
    const expired = await createPendingPlaceOrderAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: { ...fixture.payload, expiresAt: "2026-07-14T09:00:00.000Z", deliveryQuote: { ...fixture.payload.deliveryQuote, expiresAt: "2026-07-14T09:00:00.000Z" } },
      displayedSummary: "Expired summary",
      now: "2026-07-14T08:00:00.000Z",
    });
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: expired.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: expired.payloadDigest, confirmationEventId: "late", now: "2026-07-14T10:00:00.000Z" }),
      (error) => error instanceof PendingActionError && error.code === "expired",
    );
    assert.equal((await getPendingAction(db, expired.id)).status, "expired");

    const wrongAction = await createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "Wrong action summary" });
    await db.execute("UPDATE pending_actions SET action_type = 'refund' WHERE id = $1", [wrongAction.id]);
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: wrongAction.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: wrongAction.payloadDigest, confirmationEventId: "wrong-action" }),
      (error) => error instanceof PendingActionError && error.code === "wrong_action",
    );
  });
});

test("a newly staged address invalidates the previous address-bound action", async () => {
  await withPendingActionDb(async (db) => {
    const fixture = await pendingActionFixture(db);
    const first = await createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "First address" });
    const second = await createPendingPlaceOrderAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: { ...fixture.payload, stagedAddress: { ...fixture.payload.stagedAddress, line1: "22 New Address" } },
      displayedSummary: "Second address",
    });

    assert.equal((await getPendingAction(db, first.id)).status, "invalidated");
    assert.equal(second.status, "awaiting_confirmation");
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: first.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: first.payloadDigest, confirmationEventId: "old-address" }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
  });
});

test("checkout dismissal and existing-order cancellation use distinct bound command ids", async () => {
  await withPendingActionDb(async (db) => {
    const fixture = await pendingActionFixture(db);
    const checkout = await createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "Checkout" });
    assert.deepEqual(parsePendingActionCancellation(pendingActionCancellationId(checkout)), { actionId: checkout.id });
    assert.equal(parsePendingActionCancellation(`cancel_order:${checkout.id}`), undefined);

    const cancellation = await createPendingCancelOrderAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: {
        buyerId: fixture.buyerId,
        orderId: "order-1",
        orderNumber: "NEO-20260715-ABC123",
        expectedOrderStatus: "awaiting_payment",
        reason: "Buyer changed their mind.",
        expiresAt: "2099-07-14T09:00:00.000Z",
      },
      displayedSummary: "Cancel existing order",
    });
    const confirmationId = pendingOrderRemedyConfirmationId(cancellation);
    assert.deepEqual(parsePendingOrderRemedyConfirmation(confirmationId), {
      actionId: cancellation.id,
      actionType: "cancel_order",
      payloadDigest: cancellation.payloadDigest,
    });
    assert.equal(parsePendingActionCancellation(confirmationId), undefined);
  });
});

test("privacy-deletion confirmation is actor-bound, cancellable, and one-shot", async () => {
  await withPendingActionDb(async (db) => {
    const fixture = await pendingActionFixture(db);
    const action = await createPendingPrivacyDeletionRequestAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: {
        userId: fixture.buyerId,
        scopeVersion: "neo-privacy-deletion-request-v1",
        expiresAt: "2099-07-14T09:00:00.000Z",
      },
      displayedSummary: "Review privacy deletion",
    });
    assert.deepEqual(parsePendingPrivacyDeletionConfirmation(pendingPrivacyDeletionConfirmationId(action)), {
      actionId: action.id,
      payloadDigest: action.payloadDigest,
    });
    assert.deepEqual(parsePendingPrivacyDeletionCancellation(pendingPrivacyDeletionCancellationId(action)), { actionId: action.id });
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "request_privacy_deletion", chatSessionId: fixture.sessionId, actorUserId: fixture.otherUserId, payloadDigest: action.payloadDigest, confirmationEventId: "wrong-actor" }),
      (error) => error instanceof PendingActionError && error.code === "wrong_actor",
    );
    const executing = await beginPendingActionExecution(db, { actionId: action.id, actionType: "request_privacy_deletion", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "privacy-confirm" });
    assert.equal(executing.status, "executing");
    await completePendingAction(db, action.id, { privacyRequestId: "privacy-1" });
    await assert.rejects(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "request_privacy_deletion", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "privacy-replay" }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
  });
});

async function pendingActionFixture(db: AppDatabase) {
  const buyer = await createUser(db, { phoneNumber: "+2348000000001", roles: ["buyer"] });
  const other = await createUser(db, { phoneNumber: "+2348000000002", roles: ["buyer"] });
  const sessionId = "session-pending-action";
  const now = "2026-07-14T08:00:00.000Z";
  await db.execute(`INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'buyer_order_confirmation_pending', NULL, $4, $5)`, [sessionId, buyer.id, buyer.phoneNumber, now, now]);
  const payload: PendingPlaceOrderPayload = {
    buyerId: buyer.id,
    merchantId: "merchant-1",
    storeId: "store-1",
    productId: "product-1",
    productVariantId: "variant-1",
    productTitle: "Test Product",
    quantity: 2,
    stagedAddress: { recipientName: "Ada Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Buyer Street", city: "Ikeja", state: "Lagos", country: "Nigeria" },
    deliveryQuote: { provider: "mock", providerReference: "quote-1", service: "Standard delivery", fee: 250_000, currency: "NGN", promisedDeliveryWindow: "2-4 business days", pickupAddressId: "pickup-1", expiresAt: "2099-07-14T09:00:00.000Z" },
    subtotal: 2_000_000,
    deliveryFee: 250_000,
    serviceFee: 0,
    discount: 0,
    total: 2_250_000,
    currency: "NGN",
    priceVersion: { unitPrice: 1_000_000, variantUpdatedAt: now },
    stockVersion: { availableForSale: 5, variantUpdatedAt: now },
    expiresAt: "2099-07-14T09:00:00.000Z",
  };
  return { buyerId: buyer.id, otherUserId: other.id, sessionId, payload };
}

async function withPendingActionDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-pending-actions-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
