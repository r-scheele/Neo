import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { getProductVariant } from "../src/commerce/catalog";
import { createAddress, findUserByPhoneNumber, merchantForOwner, storeForMerchant } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOrder } from "../src/commerce/orders";
import { paymentForOrder } from "../src/shared/payments";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { getChatSession, ingestWhatsAppWebhook, messageEventsForSession, processWhatsAppPaymentWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ChatIntent, type ChatRoleContext, type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

test("Phase 2 WhatsApp flow provisions a seller from their phone, publishes product, creates order, and notifies both sides after payment", async () => {
  await withPhase2Db(async (db) => {
    const sellerPhone = "+2348011111111";
    const buyerPhone = "+2348022222222";

    const registered = await ingestMockWhatsApp(db, "phase2-seller-1", "I want to start selling", sellerPhone, { intent: "seller_registration", roleContext: "seller" });
    const sellerUser = await findUserByPhoneNumber(db, sellerPhone);
    const merchant = sellerUser ? await merchantForOwner(db, sellerUser.id) : undefined;
    const store = merchant ? await storeForMerchant(db, merchant.id) : undefined;

    assert.ok(sellerUser);
    assert.ok(merchant);
    assert.ok(store);
    assert.equal(registered.session.state, "seller_workspace_ready");
    assert.equal(merchant.whatsappNumber, sellerPhone);
    assert.doesNotMatch(registered.outboundMessage?.body ?? "", /register|nin|bvn/i);

    const drafted = await ingestMockWhatsApp(db, "phase2-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", sellerPhone, { intent: "product_creation", roleContext: "seller" });
    const publicationReview = await ingestMockWhatsApp(db, "phase2-product-2", "publish", sellerPhone);
    const publicationButtons = (publicationReview.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ id: string; title: string }> } } | undefined)?.interactive?.buttons ?? [];
    const publicationConfirmation = publicationButtons.find((button) => button.title === "Confirm publish");
    assert.ok(publicationConfirmation);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 0);
    const published = await ingestMockWhatsApp(db, "phase2-product-2-confirm", publicationConfirmation.id, sellerPhone);

    assert.equal(drafted.session.state, "product_creation_confirm");
    assert.equal(published.product?.status, "published");
    assert.equal(published.variant?.availableForSale, 5);

    const pickup = await createAddress(db, { userId: sellerUser.id, recipientName: "Lagos Glow Wigs", phoneNumber: sellerPhone, line1: "2 Seller Lane", city: "Ikeja", state: "Lagos" });
    await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE id = $2", [pickup.id, merchant.id]);
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'phase2-catalog', $2, 'phase2-fingerprint', 'synced', $3, $4, $5)`,
      [published.variant!.id, published.variant!.sku, now, now, now]);

    const ingestBuyer = (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
        metaCatalogId: "phase2-catalog",
        addressFlowId: "phase2-address-flow",
        logisticsProvider: mockLogisticsProvider,
        identityHashSecret: "phase2-action-replay-test-key",
      });
    };

    const search = await ingestBuyer({ eventId: "phase2-buyer-1", providerMessageId: "phase2-buyer-1", fromPhoneNumber: buyerPhone, messageType: "text", body: "Show me affordable wigs" });
    const cart = await ingestBuyer({ eventId: "phase2-buyer-cart", providerMessageId: "phase2-buyer-cart", fromPhoneNumber: buyerPhone, messageType: "order", body: "catalog order", catalogOrder: { catalogId: "phase2-catalog", items: [{ retailerId: published.variant!.sku, quantity: 1 }] } });
    const addressFlowToken = (cart.outboundMessage?.rawPayload as { interactive?: { flowToken?: string } } | undefined)?.interactive?.flowToken;
    assert.ok(addressFlowToken);
    const staged = await ingestBuyer({ eventId: "phase2-buyer-address", providerMessageId: "phase2-buyer-address", fromPhoneNumber: buyerPhone, messageType: "interactive", body: "flow completed", flowResponse: { flow_type: "address", flow_token: addressFlowToken, recipient_name: "Ada Buyer", line1: "4 Buyer Street", city: "Yaba", state: "Lagos" } });
    assert.equal(staged.order, undefined);
    const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation'");
    assert.ok(action);
    const ordered = await ingestBuyer({ eventId: "phase2-buyer-confirm", providerMessageId: "phase2-buyer-confirm", fromPhoneNumber: buyerPhone, messageType: "interactive", body: `confirm_order:${action.id}:${action.payload_digest}` });
    const order = await getOrder(db, ordered.order?.id ?? "");
    const payment = await paymentForOrder(db, order.id);
    const reservedVariant = await getProductVariant(db, published.variant?.id ?? "");

    assert.equal(search.session.state, "buyer_discovery_results");
    assert.equal(search.outboundMessage?.body, "You’re looking for these products. Here are the best current matches. Open View items to choose a current match.");
    assert.deepEqual(search.recommendations?.map((recommendation) => recommendation.title), ["Lagos Glow Wig"]);
    assert.equal(ordered.session.state, "buyer_order_payment_pending");
    assert.equal(order.status, "payment_pending");
    assert.ok(payment);
    assert.equal(payment?.status, "pending");
    assert.equal(reservedVariant.availableForSale, 4);
    assert.match(ordered.outboundMessage?.body ?? "", new RegExp(order.orderNumber));
    assert.match(ordered.outboundMessage?.body ?? "", /We’re waiting for your payment of NGN 21,000\.00/);

    await db.execute("UPDATE chat_sessions SET conversation_identity = $1 WHERE id = $2", [`whatsapp:commerce-primary:${buyerPhone}`, ordered.session.id]);
    await db.execute("UPDATE chat_sessions SET conversation_identity = $1 WHERE id = $2", [`whatsapp:commerce-primary:${sellerPhone}`, published.session.id]);

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "phase2-payment-confirmed",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-04T12:00:00.000Z",
      },
    });
    const buyerSession = await getChatSession(db, ordered.session.id);
    const sellerSession = await getChatSession(db, published.session.id);
    const buyerEvents = await messageEventsForSession(db, buyerSession.id);
    const sellerEvents = await messageEventsForSession(db, sellerSession.id);

    assert.equal(confirmed.duplicate, false);
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal(confirmed.order.status, "paid");
    assert.equal(buyerSession.state, "buyer_order_paid");
    assert.equal(sellerSession.state, "seller_order_paid");
    assert.equal(sellerSession.currentIntent, "seller_orders");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions WHERE phone_number IN ($1, $2)", [buyerPhone, sellerPhone]))?.count, 2);
    assert.equal(confirmed.outboundMessage?.chatSessionId, buyerSession.id);
    assert.equal(confirmed.sellerOutboundMessage?.chatSessionId, sellerSession.id);
    assert.match(confirmed.outboundMessage?.body ?? "", /Payment confirmed/);
    assert.match(confirmed.sellerOutboundMessage?.body ?? "", /Lagos Glow Wig.*Prepare it for dispatch/s);
    assert.match(confirmed.sellerOutboundMessage?.body ?? "", /Lagos Glow Wig/);
    assert.doesNotMatch(confirmed.sellerOutboundMessage?.body ?? "", new RegExp(order.orderNumber));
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
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
