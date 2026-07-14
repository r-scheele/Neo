import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import {
  PendingActionError,
  beginPendingActionExecution,
  completePendingAction,
  createPendingPlaceOrderAction,
  getPendingAction,
  type PendingPlaceOrderPayload,
} from "../src/pending-actions";

test("pending actions reject wrong tokens and actors, execute once, and reject replay", () => {
  withPendingActionDb((db) => {
    const fixture = pendingActionFixture(db);
    const action = createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "Order summary" });

    assert.throws(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: "0".repeat(64), confirmationEventId: "wrong-token" }),
      (error) => error instanceof PendingActionError && error.code === "invalid_token",
    );
    assert.throws(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.otherUserId, payloadDigest: action.payloadDigest, confirmationEventId: "wrong-actor" }),
      (error) => error instanceof PendingActionError && error.code === "wrong_actor",
    );

    const executing = beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "confirm-1" });
    assert.equal(executing.status, "executing");
    const completed = completePendingAction(db, action.id, { orderId: "order-1", paymentId: "payment-1" });
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.resultEntityIds, { orderId: "order-1", paymentId: "payment-1" });
    assert.throws(
      () => beginPendingActionExecution(db, { actionId: action.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: action.payloadDigest, confirmationEventId: "replay" }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
  });
});

test("pending actions expire and action type is bound to the confirmation", () => {
  withPendingActionDb((db) => {
    const fixture = pendingActionFixture(db);
    const expired = createPendingPlaceOrderAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: { ...fixture.payload, expiresAt: "2026-07-14T09:00:00.000Z", deliveryQuote: { ...fixture.payload.deliveryQuote, expiresAt: "2026-07-14T09:00:00.000Z" } },
      displayedSummary: "Expired summary",
      now: "2026-07-14T08:00:00.000Z",
    });
    assert.throws(
      () => beginPendingActionExecution(db, { actionId: expired.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: expired.payloadDigest, confirmationEventId: "late", now: "2026-07-14T10:00:00.000Z" }),
      (error) => error instanceof PendingActionError && error.code === "expired",
    );
    assert.equal(getPendingAction(db, expired.id).status, "expired");

    const wrongAction = createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "Wrong action summary" });
    db.prepare("UPDATE pending_actions SET action_type = 'refund' WHERE id = ?").run(wrongAction.id);
    assert.throws(
      () => beginPendingActionExecution(db, { actionId: wrongAction.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: wrongAction.payloadDigest, confirmationEventId: "wrong-action" }),
      (error) => error instanceof PendingActionError && error.code === "wrong_action",
    );
  });
});

test("a newly staged address invalidates the previous address-bound action", () => {
  withPendingActionDb((db) => {
    const fixture = pendingActionFixture(db);
    const first = createPendingPlaceOrderAction(db, { chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payload: fixture.payload, displayedSummary: "First address" });
    const second = createPendingPlaceOrderAction(db, {
      chatSessionId: fixture.sessionId,
      actorUserId: fixture.buyerId,
      payload: { ...fixture.payload, stagedAddress: { ...fixture.payload.stagedAddress, line1: "22 New Address" } },
      displayedSummary: "Second address",
    });

    assert.equal(getPendingAction(db, first.id).status, "invalidated");
    assert.equal(second.status, "awaiting_confirmation");
    assert.throws(
      () => beginPendingActionExecution(db, { actionId: first.id, actionType: "place_order", chatSessionId: fixture.sessionId, actorUserId: fixture.buyerId, payloadDigest: first.payloadDigest, confirmationEventId: "old-address" }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
  });
});

function pendingActionFixture(db: AppDatabase) {
  const buyer = createUser(db, { phoneNumber: "+2348000000001", roles: ["buyer"] });
  const other = createUser(db, { phoneNumber: "+2348000000002", roles: ["buyer"] });
  const sessionId = "session-pending-action";
  const now = "2026-07-14T08:00:00.000Z";
  db.prepare(`INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at) VALUES (?, 'whatsapp', ?, ?, 'buyer', 'buyer_discovery', 'buyer_order_confirmation_pending', NULL, ?, ?)`).run(sessionId, buyer.id, buyer.phoneNumber, now, now);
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

function withPendingActionDb(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "neo-pending-actions-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);
  try {
    runMigrations(db);
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
