import assert from "node:assert/strict";
import test from "node:test";

import {
  completeBuyerCheckoutFlowSession,
  createBuyerCheckoutFlowSession,
  getBuyerCheckoutFlowSession,
  processBuyerCheckoutFlowRequest,
  validateBuyerCheckoutFlowCompletion,
  BuyerCheckoutFlowError,
} from "../src/buyer-checkout-flow";
import { createProduct, createProductVariant, publishProduct } from "../src/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/db";
import { mockLogisticsProvider } from "../src/shipments";
import { mockPaymentProvider } from "../src/payments";
import { createMockWhatsAppSignature, ingestWhatsAppWebhook, type ConversationPlanner } from "../src/whatsapp";

const TOKEN_SECRET = "buyer-checkout-flow-test-secret";

test("buyer_checkout Flow chooses a shop before building a multi-item cart and stages no commerce writes", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const buyer = await createBuyerSession(db, "gadgets");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "gadgets",
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(launch.startScreen, "SHOP");

    const initial = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(initial.screen, "SHOP");
    const shops = initial.data.shops as Array<{ id: string; title: string }>;
    assert.deepEqual(new Set(shops.map((shop) => shop.id)), new Set(fixtures.map((fixture) => fixture.store.id)));

    const selectedShop = fixtures[0]!;
    const products = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "SHOP", flow_token: launch.flowToken, data: { shop_id: selectedShop.store.id } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(products.screen, "PRODUCTS");
    const choices = products.data.products as Array<{ id: string }>;
    assert.equal(choices.length, 2);
    assert.equal(choices.every((choice) => selectedShop.variants.some((variant) => variant.id === choice.id)), true);

    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: selectedShop.variants[0]!.id, quantity: 6 } },
        tokenSecret: TOKEN_SECRET,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "stale_catalogue",
    );

    const cart = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: selectedShop.variants[0]!.id, quantity: 2 } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(cart.screen, "CART");
    assert.match(String(cart.data.subtotal), /₦/);
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "CART", flow_token: launch.flowToken, data: { cart_action: "add_more" } },
      tokenSecret: TOKEN_SECRET,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: selectedShop.variants[1]!.id, quantity: 1 } },
      tokenSecret: TOKEN_SECRET,
    });
    const address = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "CART", flow_token: launch.flowToken, data: { cart_action: "checkout" } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(address.screen, "ADDRESS");

    const delivery = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0", action: "data_exchange", screen: "ADDRESS", flow_token: launch.flowToken,
        data: { recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos", country: "Nigeria", delivery_window: "afternoon" },
      },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: mockLogisticsProvider,
    });
    assert.equal(delivery.screen, "DELIVERY");
    const payment = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DELIVERY", flow_token: launch.flowToken, data: delivery.data },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(payment.screen, "PAYMENT");
    const review = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PAYMENT", flow_token: launch.flowToken, data: { ...payment.data, payment_method: "bank_transfer" } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(review.screen, "REVIEW");
    assert.match(String(review.data.cart_summary), new RegExp(selectedShop.products[0]!.title));
    assert.match(String(review.data.cart_summary), new RegExp(selectedShop.products[1]!.title));

    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });

    const completion = Object.fromEntries(Object.entries(review.data)
      .filter(([key, value]) => !key.endsWith("_summary") && key !== "result_digest" && typeof value === "string")) as Record<string, string>;
    completion.flow_token = launch.flowToken;
    const validated = await validateBuyerCheckoutFlowCompletion(db, {
      response: completion,
      tokenSecret: TOKEN_SECRET,
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
    });
    assert.equal(validated.response.items.length, 2);
    assert.equal(validated.response.store_id, selectedShop.store.id);

    await assert.rejects(
      () => validateBuyerCheckoutFlowCompletion(db, {
        response: { ...completion, quote_fee: String(Number(completion.quote_fee) + 1) },
        tokenSecret: TOKEN_SECRET,
        actorUserId: buyer.session.userId!,
        chatSessionId: buyer.session.id,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "tampered",
    );
    await assert.rejects(
      () => validateBuyerCheckoutFlowCompletion(db, {
        response: completion,
        tokenSecret: TOKEN_SECRET,
        actorUserId: "wrong-buyer",
        chatSessionId: buyer.session.id,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "tampered",
    );
    const concurrent = await Promise.allSettled([
      completeBuyerCheckoutFlowSession(db, validated.session.id, validated.session.resultDigest!),
      completeBuyerCheckoutFlowSession(db, validated.session.id, validated.session.resultDigest!),
    ]);
    assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(concurrent.filter((result) => result.status === "rejected").length, 1);
  });
});

test("buyer_checkout enforces active screens, warns before shop switching, clears Flow-local items, and expires after 30 minutes", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const buyer = await createBuyerSession(db, "gadgets");
    const launchedAt = "2026-07-20T10:00:00.000Z";
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!, chatSessionId: buyer.session.id, query: "gadgets", tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: {} }, tokenSecret: TOKEN_SECRET, now: launchedAt,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "tampered",
    );
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "SHOP", flow_token: launch.flowToken, data: { shop_id: fixtures[0]!.store.id } }, tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: fixtures[0]!.variants[0]!.id, quantity: 1 } }, tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "CART", flow_token: launch.flowToken, data: {} }, tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    const shop = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "PRODUCTS", flow_token: launch.flowToken, data: {} }, tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    assert.match(String(shop.data.shop_warning), /clears the products/i);
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "SHOP", flow_token: launch.flowToken, data: { shop_id: fixtures[1]!.store.id } }, tokenSecret: TOKEN_SECRET, now: launchedAt,
    });
    const switched = await getBuyerCheckoutFlowSession(db, launch.session.id);
    assert.equal(switched.state.selectedStoreId, fixtures[1]!.store.id);
    assert.deepEqual(switched.state.items, []);
    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "INIT", flow_token: launch.flowToken, data: {} }, tokenSecret: TOKEN_SECRET, now: "2026-07-20T10:31:00.000Z",
      }),
      /expired/i,
    );
    assert.equal((await getBuyerCheckoutFlowSession(db, launch.session.id)).status, "expired");
  });
});

test("mixed native-cart recovery enters buyer_checkout with shop groups and creates nothing", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const buyer = await createBuyerSession(db, "gadgets");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "gadgets",
      tokenSecret: TOKEN_SECRET,
      recoveryItems: fixtures.map((fixture) => ({ productVariantId: fixture.variants[0]!.id, quantity: 1 })),
    });
    const initial = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    const shops = initial.data.shops as Array<{ id: string }>;
    assert.equal(initial.screen, "SHOP");
    assert.deepEqual(new Set(shops.map((shop) => shop.id)), new Set(fixtures.map((fixture) => fixture.store.id)));
    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
  });
});

test("WhatsApp recommendations and old mixed catalogue carts open buyer_checkout instead of a cross-seller product list", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const now = new Date().toISOString();
    for (const fixture of fixtures) {
      for (const variant of fixture.variants) {
        await db.execute(
          `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
           VALUES ($1, 'buyer-flow-catalog', $2, $3, 'synced', $4, $5, $6)`,
          [variant.id, variant.sku, `fingerprint-${variant.sku}`, now, now, now],
        );
      }
    }
    const planner: ConversationPlanner = {
      name: "buyer-checkout-routing-test",
      plan: () => ({ intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test" }),
    };
    const phone = "+2348022222568";
    const ingest = async (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        metaCatalogId: "buyer-flow-catalog",
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
      });
    };
    const search = await ingest({ eventId: "buyer-flow-search", providerMessageId: "buyer-flow-search", fromPhoneNumber: phone, messageType: "text", body: "gadgets" });
    const searchPayload = search.outboundMessage?.rawPayload as { interactive?: { type?: string; flowId?: string; flowAction?: string } };
    assert.deepEqual(searchPayload.interactive, {
      type: "flow",
      body: search.outboundMessage?.body,
      buttonText: "Shop products",
      flowId: "buyer-checkout-flow-id",
      flowToken: (search.outboundMessage?.rawPayload as { interactive: { flowToken: string } }).interactive.flowToken,
      screen: "SHOP",
      flowAction: "data_exchange",
      footerText: "One checkout contains products from one shop only.",
    });

    const mixed = await ingest({
      eventId: "buyer-flow-mixed-cart", providerMessageId: "buyer-flow-mixed-cart", fromPhoneNumber: phone, messageType: "order", body: "catalog order",
      catalogOrder: {
        catalogId: "buyer-flow-catalog",
        items: [
          { retailerId: fixtures[0]!.variants[0]!.sku, quantity: 1 },
          { retailerId: fixtures[1]!.variants[0]!.sku, quantity: 1 },
        ],
      },
    });
    const mixedPayload = mixed.outboundMessage?.rawPayload as { interactive?: { type?: string; flowAction?: string } };
    assert.equal(mixed.session.state, "buyer_catalog_cart_split_required");
    assert.equal(mixedPayload.interactive?.type, "flow");
    assert.equal(mixedPayload.interactive?.flowAction, "data_exchange");
    assert.match(mixed.outboundMessage?.body ?? "", /choose which seller/i);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
  });
});

test("buyer_checkout completion stages confirmation and creates one order and payment only after the bound confirm action", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const planner: ConversationPlanner = {
      name: "buyer-checkout-completion-test",
      plan: () => ({ intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test" }),
    };
    const phone = "+2348022222569";
    const ingest = async (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
        logisticsProvider: mockLogisticsProvider,
        paymentProvider: { ...mockPaymentProvider, name: "paystack" },
        automatedCommerceWritesEnabled: true,
      });
    };
    const target = fixtures[0]!;
    const search = await ingest({ eventId: "buyer-flow-complete-search", providerMessageId: "buyer-flow-complete-search", fromPhoneNumber: phone, messageType: "text", body: target.products[0]!.title });
    const launchPayload = search.outboundMessage?.rawPayload as { interactive?: { flowToken?: string } };
    const flowToken = launchPayload.interactive?.flowToken;
    assert.ok(flowToken);
    const initial = await processBuyerCheckoutFlowRequest(db, { request: { version: "3.0", action: "INIT", flow_token: flowToken, data: {} }, tokenSecret: TOKEN_SECRET });
    assert.equal(initial.screen, "PRODUCTS");
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: flowToken, data: { product_variant_id: target.variants[0]!.id, quantity: 2 } },
      tokenSecret: TOKEN_SECRET,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "CART", flow_token: flowToken, data: { cart_action: "checkout" } },
      tokenSecret: TOKEN_SECRET,
    });
    const delivery = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0", action: "data_exchange", screen: "ADDRESS", flow_token: flowToken,
        data: { recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos", country: "Nigeria", delivery_window: "earliest_available" },
      },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: mockLogisticsProvider,
    });
    const payment = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DELIVERY", flow_token: flowToken, data: delivery.data },
      tokenSecret: TOKEN_SECRET,
    });
    const review = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PAYMENT", flow_token: flowToken, data: { ...payment.data, payment_method: "bank_transfer" } },
      tokenSecret: TOKEN_SECRET,
    });
    const completion = Object.fromEntries(Object.entries(review.data)
      .filter(([key, value]) => !key.endsWith("_summary") && key !== "result_digest" && typeof value === "string")) as Record<string, string>;
    const staged = await ingest({
      eventId: "buyer-flow-complete-submit", providerMessageId: "buyer-flow-complete-submit", fromPhoneNumber: phone, messageType: "interactive", body: "flow completed", flowResponse: completion,
    });
    assert.equal(staged.session.state, "buyer_order_confirmation_pending");
    assert.match(staged.outboundMessage?.body ?? "", /confirm/i);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 1, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
    const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation'");
    assert.ok(action);
    const confirmed = await ingest({
      eventId: "buyer-flow-complete-confirm", providerMessageId: "buyer-flow-complete-confirm", fromPhoneNumber: phone, messageType: "interactive", body: `confirm_order:${action.id}:${action.payload_digest}`,
    });
    assert.ok(confirmed.order);
    assert.ok(confirmed.payment);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger WHERE type = 'order_reserved'"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM shipments"))?.count, 0);
  });
});

async function createMultiShopFixtures(db: AppDatabase) {
  const fixtures = [];
  for (const [index, shopName] of ["Alpha Gadgets", "Beta Gadgets"].entries()) {
    const owner = await createUser(db, { phoneNumber: `+23480444445${index}0`, roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: shopName, phoneNumber: owner.phoneNumber, line1: `${index + 1} Warehouse Road`, city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: shopName, category: "gadgets", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: shopName, slug: `checkout-${index}`, status: "active" });
    const products = [];
    const variants = [];
    for (const item of [0, 1]) {
      const title = `${shopName} Gadget ${item + 1}`;
      const product = await createProduct(db, { storeId: store.id, title, category: "gadgets", basePrice: (10_000 + index * 2_000 + item * 1_000) * 100 });
      const variant = await createProductVariant(db, { productId: product.id, sku: `FLOW-${index}-${item}`, name: "Default", price: product.basePrice, initialStock: 5 });
      await publishProduct(db, product.id);
      products.push(product);
      variants.push(variant);
    }
    fixtures.push({ merchant, products, store, variants });
  }
  return fixtures;
}

async function createBuyerSession(db: AppDatabase, body: string) {
  const planner: ConversationPlanner = {
    name: "buyer-checkout-flow-test",
    plan: () => ({ intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test" }),
  };
  const rawBody = JSON.stringify({ eventId: `flow-buyer-${body}`, providerMessageId: `flow-buyer-${body}`, fromPhoneNumber: "+2348022222567", messageType: "text", body });
  return await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, identityHashSecret: TOKEN_SECRET });
}

async function commerceWriteCounts(db: AppDatabase) {
  const count = async (table: string, where = "") => Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`))?.count ?? 0);
  return {
    carts: await count("carts"),
    orders: await count("orders"),
    payments: await count("payments"),
    pendingActions: await count("pending_actions"),
    shipmentQuotes: await count("shipment_quotes"),
    shipments: await count("shipments"),
    inventoryReservations: await count("inventory_ledger", "WHERE type = 'order_reserved'"),
  };
}

async function withCheckoutDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
  }
}
