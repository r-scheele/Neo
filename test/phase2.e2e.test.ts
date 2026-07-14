import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { getProductVariant } from "../src/catalog";
import { findUserByPhoneNumber, merchantForOwner, storeForMerchant } from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { getOrder } from "../src/orders";
import { paymentForOrder } from "../src/payments";
import {
  createMockWhatsAppSignature,
  getChatSession,
  ingestWhatsAppWebhook,
  messageEventsForSession,
  processWhatsAppPaymentWebhook,
  type ChatIntent,
  type ChatRoleContext,
  type ConversationPlanner,
} from "../src/whatsapp";

test("Phase 2 WhatsApp flow provisions a seller from their phone, publishes product, creates order, and notifies both sides after payment", async () => {
  await withPhase2Db(async (db) => {
    const sellerPhone = "+2348011111111";
    const buyerPhone = "+2348022222222";

    const registered = await ingestMockWhatsApp(db, "phase2-seller-1", "I want to start selling", sellerPhone, { intent: "seller_registration", roleContext: "seller" });
    const sellerUser = findUserByPhoneNumber(db, sellerPhone);
    const merchant = sellerUser ? merchantForOwner(db, sellerUser.id) : undefined;
    const store = merchant ? storeForMerchant(db, merchant.id) : undefined;

    assert.ok(sellerUser);
    assert.ok(merchant);
    assert.ok(store);
    assert.equal(registered.session.state, "seller_workspace_ready");
    assert.equal(merchant.whatsappNumber, sellerPhone);
    assert.doesNotMatch(registered.outboundMessage?.body ?? "", /register|nin|bvn/i);

    const drafted = await ingestMockWhatsApp(db, "phase2-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", sellerPhone, { intent: "product_creation", roleContext: "seller" });
    const published = await ingestMockWhatsApp(db, "phase2-product-2", "publish", sellerPhone);

    assert.equal(drafted.session.state, "product_creation_confirm");
    assert.equal(published.product?.status, "published");
    assert.equal(published.variant?.availableForSale, 5);

    const search = await ingestMockWhatsApp(db, "phase2-buyer-1", "Show me affordable wigs", buyerPhone, { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await ingestMockWhatsApp(db, "phase2-buyer-2", "1", buyerPhone);
    const order = getOrder(db, ordered.order?.id ?? "");
    const payment = paymentForOrder(db, order.id);
    const reservedVariant = getProductVariant(db, published.variant?.id ?? "");

    assert.equal(search.session.state, "buyer_discovery_results");
    assert.equal(search.outboundMessage?.body, "I found 1 in-stock option. Tap below to compare and choose.");
    assert.match(JSON.stringify(search.outboundMessage?.rawPayload), /Lagos Glow Wig/);
    assert.equal(ordered.session.state, "buyer_order_payment_pending");
    assert.equal(order.status, "payment_pending");
    assert.ok(payment);
    assert.equal(payment?.status, "pending");
    assert.equal(reservedVariant.availableForSale, 4);
    assert.match(ordered.outboundMessage?.body ?? "", new RegExp(order.orderNumber));
    assert.match(ordered.outboundMessage?.body ?? "", /Pay exactly NGN 18,500\.00/);

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "phase2-payment-confirmed",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-04T12:00:00.000Z",
      },
    });
    const buyerSession = getChatSession(db, ordered.session.id);
    const sellerSession = getChatSession(db, published.session.id);
    const buyerEvents = messageEventsForSession(db, buyerSession.id);
    const sellerEvents = messageEventsForSession(db, sellerSession.id);

    assert.equal(confirmed.duplicate, false);
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal(confirmed.order.status, "paid");
    assert.equal(buyerSession.state, "buyer_order_paid");
    assert.equal(sellerSession.state, "seller_order_paid");
    assert.equal(confirmed.outboundMessage?.chatSessionId, buyerSession.id);
    assert.equal(confirmed.sellerOutboundMessage?.chatSessionId, sellerSession.id);
    assert.match(confirmed.outboundMessage?.body ?? "", /Payment confirmed/);
    assert.match(confirmed.sellerOutboundMessage?.body ?? "", /Prepare the order for dispatch/);
    assert.equal(buyerEvents.at(-1)?.id, confirmed.outboundMessage?.id);
    assert.equal(sellerEvents.at(-1)?.id, confirmed.sellerOutboundMessage?.id);
  });
});

async function ingestMockWhatsApp(db: AppDatabase, eventId: string, body: string, fromPhoneNumber: string, plan: { intent?: ChatIntent; roleContext?: ChatRoleContext } = {}) {
  const rawBody = JSON.stringify({
    eventId,
    providerMessageId: `${eventId}-message`,
    fromPhoneNumber,
    messageType: "text",
    body,
  });

  return ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    conversationPlanner: testConversationPlanner(plan),
  });
}

function testConversationPlanner(plan: { intent?: ChatIntent; roleContext?: ChatRoleContext }): ConversationPlanner | undefined {
  if (!plan.intent && !plan.roleContext) {
    return undefined;
  }

  return {
    name: "test-llm",
    plan() {
      return {
        intent: plan.intent ?? "unknown",
        roleContext: plan.roleContext ?? "unknown",
        confidence: 1,
        replyMode: "text",
        action: "none",
        selectionIndex: 0,
        needsClarification: false,
        clarificationQuestion: "",
        language: "en-NG",
        reason: "phase2 test plan",
      };
    },
  };
}

async function withPhase2Db(fn: (db: AppDatabase) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase2-e2e-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);

  try {
    runMigrations(db);
    await fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
