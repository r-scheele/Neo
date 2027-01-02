import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  legacyOrderRemedyChannelAdapter,
  orderRemedyChannelAdapter,
  orderRemedyChannelOutcomeParity,
  validateOrderRemedyChannelOutcome,
  type OrderRemedyChannelAdapter,
} from "../src/shared/order-remedy-channel-adapter";
import type { OrderRecord } from "../src/commerce/orders";
import type { PendingActionRecord, PendingCancelOrderPayload } from "../src/shared/pending-actions";
import type { PaymentRecord } from "../src/shared/payments";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("order-remedy adapter preserves every legacy outcome and declares exact effects", () => {
  const parity = orderRemedyChannelOutcomeParity(
    orderRemedyChannelAdapter,
    legacyOrderRemedyChannelAdapter,
    { action: pendingCancellationFixture(), order: orderFixture(), payment: paymentFixture() },
  );
  assert.equal(parity.length, 7);
  assert.equal(parity.every((result) => result.parity), true);

  const review = orderRemedyChannelAdapter.review(pendingCancellationFixture());
  assert.doesNotThrow(() => validateOrderRemedyChannelOutcome(review));
  assert.deepEqual(review.allowedEffects, ["pending_action"]);
  assert.equal(review.maximumWrites, 1);
  assert.deepEqual(review.actions.map((action) => action.title), ["Confirm cancellation", "Keep order"]);

  const invalidBeforeClaim = orderRemedyChannelAdapter.confirmationInvalid("Rejected.", false);
  assert.deepEqual(invalidBeforeClaim.allowedEffects, []);
  assert.equal(invalidBeforeClaim.maximumWrites, 0);

  const invalidAfterClaim = orderRemedyChannelAdapter.confirmationInvalid("Rejected.", true);
  assert.deepEqual(invalidAfterClaim.allowedEffects, ["pending_action_invalidation"]);
  assert.equal(invalidAfterClaim.maximumWrites, 1);

  const refund = orderRemedyChannelAdapter.refundRequested(
    { ...orderFixture(), status: "refund_requested" },
    paymentFixture(),
  );
  assert.deepEqual(refund.allowedEffects, ["refund_request"]);
  assert.match(refund.body, /no provider refund or money movement has been initiated/i);
});

test("order-remedy route switch preserves reference recovery with zero writes", async () => {
  const current = await executeReferenceRecovery(orderRemedyChannelAdapter);
  const fallback = await executeReferenceRecovery(legacyOrderRemedyChannelAdapter);
  assert.deepEqual(current, fallback);
  assert.equal(current.state, "order_tracking_needs_reference");
  assert.equal(current.pendingActions, 0);
  assert.equal(current.orders, 0);
  assert.match(current.body, /send the Neo order reference/i);
});

async function executeReferenceRecovery(adapter: OrderRemedyChannelAdapter): Promise<{
  state: string;
  body: string;
  pendingActions: number;
  orders: number;
}> {
  return await withDatabase(async (db) => {
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: {
        eventId: `order-remedy-adapter-${adapter.version}`,
        providerMessageId: `order-remedy-adapter-message-${adapter.version}`,
        fromPhoneNumber: "+2348012300003",
        messageType: "text",
        body: "Please cancel my order now",
        rawPayload: { type: "text" },
      },
      identityHashSecret: "order-remedy-channel-adapter-test-key",
      orderRemedyChannelAdapter: adapter,
      conversationPlanner: {
        name: "order-remedy-adapter-test",
        plan() {
          return {
            intent: "order_tracking",
            roleContext: "buyer",
            confidence: 1,
            replyMode: "text",
            action: "none",
            selectionIndex: 0,
            needsClarification: false,
            clarificationQuestion: "",
            language: "en-NG",
            reason: "Exact buyer order-remedy request.",
            requiredTools: [],
          };
        },
      },
    });
    return {
      state: result.session.state,
      body: result.outboundMessage?.body ?? "",
      pendingActions: Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM pending_actions"))?.count),
      orders: Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count),
    };
  });
}

async function withDatabase<T>(action: (db: AppDatabase) => Promise<T>): Promise<T> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    return await action(db);
  } finally {
    await db.close();
  }
}

function orderFixture(): OrderRecord {
  return {
    id: "order-1",
    orderNumber: "NEO-ORDER-1",
    buyerId: "buyer-1",
    merchantId: "merchant-1",
    storeId: "store-1",
    status: "payment_pending",
    subtotal: 10_000,
    deliveryFee: 1_000,
    serviceFee: 0,
    discount: 0,
    total: 11_000,
    currency: "NGN",
    paymentId: "payment-1",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
    items: [],
  };
}

function paymentFixture(): PaymentRecord {
  return {
    id: "payment-1",
    orderId: "order-1",
    provider: "mock",
    method: "bank_transfer",
    status: "confirmed",
    amount: 11_000,
    currency: "NGN",
    providerReference: "provider-payment-1",
    neoReference: "NEO-PAYMENT-1",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };
}

function pendingCancellationFixture(): PendingActionRecord<PendingCancelOrderPayload> {
  return {
    id: "cancel-action-1",
    chatSessionId: "session-1",
    actorUserId: "buyer-1",
    actionType: "cancel_order",
    status: "awaiting_confirmation",
    payload: {
      buyerId: "buyer-1",
      orderId: "order-1",
      orderNumber: "NEO-ORDER-1",
      expectedOrderStatus: "payment_pending",
      expectedPaymentId: "payment-1",
      expectedPaymentStatus: "pending",
      reason: "Buyer requested cancellation.",
      expiresAt: "2026-07-28T00:15:00.000Z",
    },
    payloadDigest: "a".repeat(64),
    displayedSummary: "Cancel order NEO-ORDER-1?",
    expiresAt: "2026-07-28T00:15:00.000Z",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };
}
