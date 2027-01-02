import "../../../platform/neo-api/test/support/block-network";
import { sensitiveCheckoutFields } from "../../../platform/neo-api/src/shared/checkout-address-privacy";
import type { RuntimeEnv } from "../../../platform/neo-api/src/shared/env";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  completeBuyerCheckoutFlowSession,
  createBuyerCheckoutFlowSession,
  getBuyerCheckoutFlowSession,
  processBuyerCheckoutFlowRequest,
  validateBuyerCheckoutFlowCompletion,
  BuyerCheckoutFlowError,
} from "../src/buyer-checkout-flow";
import { createProduct, createProductVariant, publishProduct, updateProductVariantForStore } from "../../../platform/neo-api/src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getUser } from "../../../platform/neo-api/src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { boundReplies } from "../../../platform/neo-api/test/bound-replies";
import { reviewForOrder } from "../../../platform/neo-api/src/commerce/reviews";
import { applySellerOrderAction } from "../../../platform/neo-api/src/commerce/seller-orders";
import { mockLogisticsProvider, processTrackingWebhook } from "../../../platform/neo-api/src/shared/shipments";
import { mockPaymentProvider, type PaymentProvider, type PaymentWebhookEvent } from "../../../platform/neo-api/src/shared/payments";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { ensureWhatsAppShipmentMilestone, ingestWhatsAppWebhook, processWhatsAppPaymentWebhook } from "../src/commerce-conversation";
import { type ConversationPlanner } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { type WhatsAppOutboundMessage, type WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

const TOKEN_SECRET = "buyer-checkout-flow-test-secret";

test("buyer_checkout acknowledges a Meta client-error notification without reading or changing commerce state", async () => {
  const response = await processBuyerCheckoutFlowRequest({} as AppDatabase, {
    request: {
      action: "INIT",
      data: {
        error: "payload-schema-error",
        error_message: "The ADDRESS response did not match the screen schema.",
      },
    },
    tokenSecret: "",
  });

  assert.deepEqual(response, { data: { acknowledged: true } });
});

test("buyer_checkout distinguishes place descriptions from credentials", () => {
  for (const value of [
    "PWD Bus Stop, Ikeja", "14 PWD Estate, Agege Motor Road", "PW Estate, Kubwa", "Phase 3, PW Road, Abuja",
    "PWD Quarters, Ikeja", "PWD Junction, Agege", "PWD Roundabout", "PWD, Agege Motor Road",
    "Opposite PWD, Ikeja", "No 5 PWD Road", "PWD Busstop, Ikeja", "PWD bus stop beside the mosque",
    "Behind Pin Filling Station, Bwari", "OTP Plaza, Wuse 2", "Flat 4, 22 Password Close", "12 Pin Oak Road",
  ]) {
    for (const field of ["line1", "line2", "landmark", "delivery_instructions"]) {
      assert.deepEqual(sensitiveCheckoutFields({ [field]: value }), []);
    }
  }
  for (const value of [
    "PW, Sunshine", "PWD Sunshine, Lagos", "PW Kubwa", "Kubwa PW", "PW, Kubwa", "Phase 3, PW Kubwa, Abuja",
    "Password is sunshine", "pin 4821", "my password is synthetic-only", "pwd: hunter2", "PW 4821, Abuja",
    "PWD is sunshine", "PWD Bus Stop, Ikeja, pin 4821", "PW, Kubwa, my password is synthetic-only",
  ]) {
    for (const field of ["line1", "line2", "landmark", "delivery_instructions"]) {
      assert.deepEqual(sensitiveCheckoutFields({ [field]: value }), [field]);
    }
  }
});

test("buyer_checkout rejects secrets before a quote and accepts corrected numbered addresses", async () => {
  await withCheckoutDb(async (db) => {
    const [fixture] = await createMultiShopFixtures(db, { shopNames: ["Mobile Seller"], productsPerShop: 1 });
    const buyer = await createBuyerSession(db, "Mobile Seller product");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: fixture!.products[0]!.title,
      checkoutItems: [{ productVariantId: fixture!.variants[0]!.id, quantity: 1 }],
      tokenSecret: TOKEN_SECRET,
    });

    const data = { recipient_name: "Ada", line1: "14 PWD Estate, Agege Motor Road", line2: "Phase 3, PW Road, Abuja", city: "Ikeja", state: "Lagos", country: "Nigeria", delivery_window: "morning" };
    let quotes = 0;
    const submit = (address: Record<string, string>) => processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "ADDRESS_ENTRY", flow_token: launch.flowToken, data: address },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: { ...mockLogisticsProvider, quoteShipment(...args) {
        quotes++;
        return mockLogisticsProvider.quoteShipment(...args);
      } },
    });
    for (const field of ["recipient_name", "line1", "line2", "city", "state", "country", "landmark", "delivery_instructions"]) {
      const response = await submit({ ...data, [field]: "My password is synthetic-only" });
      assert.equal(response.screen, "ADDRESS_ENTRY");
      assert.match(String(response.data.checkout_error), /re-enter/i);
      assert.ok(!JSON.stringify(response).includes("synthetic-only"));
    }
    const ambiguous = await submit({ ...data, line1: "PW, Kubwa" });
    assert.equal(ambiguous.screen, "ADDRESS_ENTRY");
    assert.match(String(ambiguous.data.checkout_error), /PWD Estate/);
    assert.equal(quotes, 0);
    const corrected = await submit(data);
    assert.equal(corrected.screen, "DELIVERY");
    assert.equal(corrected.data.line1, data.line1);
    assert.equal(corrected.data.line2, data.line2);
    assert.equal(quotes, 1);
  });
});

test("buyer_checkout keeps the cart and entered delivery address when the seller has not set a private handoff point", async () => {
  await withCheckoutDb(async (db) => {
    const [fixture] = await createMultiShopFixtures(db, { shopNames: ["Mobile Seller"], productsPerShop: 1 });
    await db.execute("UPDATE merchants SET pickup_address_id = NULL WHERE id = $1", [fixture!.merchant.id]);
    const buyer = await createBuyerSession(db, "Mobile Seller product");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: fixture!.products[0]!.title,
      checkoutItems: [{ productVariantId: fixture!.variants[0]!.id, quantity: 1 }],
      tokenSecret: TOKEN_SECRET,
    });

    const response = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0",
        action: "data_exchange",
        screen: "ADDRESS_ENTRY",
        flow_token: launch.flowToken,
        data: { recipient_name: "Seller Buying Too", line1: "63 Berry Street", city: "Abuja", state: "FCT", country: "Nigeria", delivery_window: "earliest_available" },
      },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: mockLogisticsProvider,
    });

    assert.equal(response.screen, "ADDRESS_ENTRY");
    assert.equal(response.data.recipient_name, "Seller Buying Too");
    assert.equal(response.data.line1, "63 Berry Street");
    assert.match(String(response.data.checkout_error), /seller has not confirmed a private courier handoff point/i);
    assert.match(String(response.data.checkout_error), /cart and delivery details are saved/i);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
    assert.equal((await getBuyerCheckoutFlowSession(db, launch.session.id)).currentScreen, "ADDRESS_ENTRY");
  });
});

test("buyer_checkout opens twelve cross-seller offers, compares up to three, shows grounded detail, and locks one seller without commerce writes", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db, {
      shopNames: ["UrbanKicks", "StepHub", "SoleMate"],
      productsPerShop: 4,
      productTitle: (shopIndex, itemIndex) => `Black Sneakers ${shopIndex * 4 + itemIndex + 1}`,
      category: "fashion",
      variantAttributes: { color: "black", size: "42", brand: "Neo Street" },
      verified: true,
    });
    const buyer = await createBuyerSession(db, "black sneakers size 42");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "black sneakers size 42",
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(launch.startScreen, "FILTERS");
    assert.equal(launch.matchCount, 12);
    assert.equal(launch.sellerCount, 3);

    const initial = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(initial.screen, "FILTERS");
    const firstOffers = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "FILTERS", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(firstOffers.screen, "OFFERS");
    let offers = firstOffers.data.offers as Array<{ id: string; description: string }>;
    assert.equal(offers.length, 6);
    assert.equal(offers.at(-1)?.id, "show_more");
    assert.doesNotMatch(offers.map((offer) => offer.description).join(" "), /free delivery|7-day return|tomorrow/i);
    const expanded = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "OFFERS", flow_token: launch.flowToken, data: { offer_ids: ["show_more"] } },
      tokenSecret: TOKEN_SECRET,
    });
    offers = expanded.data.offers as Array<{ id: string; description: string }>;
    assert.equal(offers.length, 11);
    assert.equal(offers.at(-1)?.id, "show_more");
    const filters = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "OFFERS", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(filters.screen, "FILTERS");
    const returnedOffers = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "FILTERS", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(returnedOffers.screen, "OFFERS");
    offers = returnedOffers.data.offers as Array<{ id: string; description: string }>;
    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "data_exchange", screen: "OFFERS", flow_token: launch.flowToken, data: { offer_ids: offers.slice(0, 4).map((offer) => offer.id) } },
        tokenSecret: TOKEN_SECRET,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "invalid_data",
    );

    const comparison = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "OFFERS", flow_token: launch.flowToken, data: { offer_ids: [offers[0]!.id, offers[4]!.id] } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(comparison.screen, "COMPARE");
    assert.match(String(comparison.data.comparison_summary), /Delivery calculated after address/i);
    assert.match(String(comparison.data.comparison_summary), /Return help available/i);

    const detail = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "COMPARE", flow_token: launch.flowToken, data: { offer_id: offers[0]!.id } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(detail.screen, "DETAIL");
    assert.match(String(detail.data.product_title), /Black Sneakers/);
    assert.equal(detail.data.verified_status, "Verified by Neo");
    assert.equal(detail.data.rating_summary, "No published seller reviews yet");
    assert.equal(detail.data.location_summary, "Ikeja, Lagos");
    assert.equal(detail.data.stock_summary, "5 available now");
    assert.equal(detail.data.delivery_status, "Delivery calculated after address");
    assert.equal(detail.data.return_status, "Return help available");
    assert.match(String(detail.data.product_image), /^[A-Za-z0-9+/]+=*$/);

    const reviewedVariant = fixtures.flatMap((fixture) => fixture.variants.map((variant) => ({ fixture, variant })))
      .find(({ variant }) => variant.id === offers[0]!.id)!;
    await updateProductVariantForStore(db, reviewedVariant.fixture.store.id, reviewedVariant.variant.id, {
      sku: reviewedVariant.variant.sku,
      name: reviewedVariant.variant.name,
      attributes: reviewedVariant.variant.attributes,
      price: reviewedVariant.variant.price + 100_000,
    });
    const changed = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DETAIL", flow_token: launch.flowToken, data: { offer_id: offers[0]!.id } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(changed.screen, "DETAIL");
    assert.match(String(changed.data.detail_notice), /Price changed.*Review the current offer/i);
    assert.deepEqual((await getBuyerCheckoutFlowSession(db, launch.session.id)).state.items, []);

    const products = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DETAIL", flow_token: launch.flowToken, data: { offer_id: offers[0]!.id } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(products.screen, "PRODUCTS");
    const session = await getBuyerCheckoutFlowSession(db, launch.session.id);
    assert.equal(session.state.selectedStoreId, fixtures[0]!.store.id);
    assert.deepEqual(session.state.items, [{ productVariantId: offers[0]!.id, quantity: 1 }]);
    assert.equal((products.data.products as Array<{ id: string }>).some((product) => product.id === "continue_to_cart"), true);

    const unrelated = await createProduct(db, { storeId: fixtures[0]!.store.id, title: "Red Sandals", category: "fashion", basePrice: 9_000 * 100 });
    const unrelatedVariant = await createProductVariant(db, { productId: unrelated.id, sku: "FLOW-UNRELATED", name: "Size 39", attributes: { color: "red", size: "39" }, price: unrelated.basePrice, initialStock: 5 });
    await publishProduct(db, unrelated.id);
    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: unrelatedVariant.id, quantity: 1 } },
        tokenSecret: TOKEN_SECRET,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "stale_catalogue",
    );

    const cart = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PRODUCTS", flow_token: launch.flowToken, data: { product_variant_id: "continue_to_cart" } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(cart.screen, "CART");
    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
  });
});

test("buyer_checkout broad discovery applies explicit Flow filters before exposing authoritative offers", async () => {
  await withCheckoutDb(async (db) => {
    await createMultiShopFixtures(db, {
      shopNames: ["UrbanKicks", "StepHub", "SoleMate"],
      productsPerShop: 4,
      productTitle: (shopIndex, itemIndex) => `Black Sneakers ${shopIndex * 4 + itemIndex + 1}`,
      category: "fashion",
      variantAttributes: { color: "black", size: "42", brand: "Neo Street" },
      verified: true,
    });
    const buyer = await createBuyerSession(db, "fashion");
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "fashion",
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(launch.startScreen, "FILTERS");

    const filtered = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0",
        action: "data_exchange",
        screen: "FILTERS",
        flow_token: launch.flowToken,
        data: { maximum_price: "11000", color: "black", size: "42", brand: "Neo Street", verified: ["verified"], sort: "price_low_to_high", delivery_preference: "earliest_available" },
      },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(filtered.screen, "OFFERS");
    assert.equal(filtered.data.result_count, "2");
    assert.deepEqual(
      (filtered.data.offers as Array<{ metadata: string }>).map((offer) => offer.metadata),
      ["₦10,000", "₦11,000"],
    );
    const session = await getBuyerCheckoutFlowSession(db, launch.session.id);
    assert.equal(session.state.filters.maximumPriceNaira, 11_000);
    assert.equal(session.state.filters.verifiedOnly, true);
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "OFFERS", flow_token: launch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    const empty = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "FILTERS", flow_token: launch.flowToken, data: { color: "cobalt", size: "42", sort: "relevance", delivery_preference: "earliest_available" } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(empty.screen, "FILTERS");
    assert.equal(empty.data.selected_color, "cobalt");
    assert.equal((empty.data.colors as Array<{ id: string }>).some((option) => option.id === "cobalt"), true);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 0, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
  });
});

async function startFilteredCart(db: AppDatabase) {
  const [shop] = await createMultiShopFixtures(db, { shopNames: ["Alpha Gadgets"], productsPerShop: 3 });
  const buyer = await createBuyerSession(db, "gadgets");
  const launch = await createBuyerCheckoutFlowSession(db, {
    actorUserId: buyer.session.userId!, chatSessionId: buyer.session.id, query: "gadgets", tokenSecret: TOKEN_SECRET,
  });
  const send = (screen: string, data: Record<string, unknown>) => processBuyerCheckoutFlowRequest(db, {
    request: { version: "3.0", action: "data_exchange", screen, flow_token: launch.flowToken, data },
    tokenSecret: TOKEN_SECRET, logisticsProvider: mockLogisticsProvider,
  });
  const [first, second] = shop!.variants;
  await send("FILTERS", { maximum_price: "12000" });
  await send("OFFERS", { offer_ids: [first!.id] });
  await send("DETAIL", { offer_id: first!.id });
  return { send, firstId: first!.id, secondId: second!.id };
}

test("buyer_checkout rechecks the price filter after saving a product", async () => {
  await withCheckoutDb(async (db) => {
    const { send, secondId } = await startFilteredCart(db);
    const execute = db.execute.bind(db);
    let changed = false;
    db.execute = async (sql, params) => {
      const result = await execute(sql, params);
      if (sql.includes("UPDATE whatsapp_flow_sessions") && params?.[0] === "CART" && result.changes === 1) {
        await execute("UPDATE product_variants SET price = $1 WHERE id = $2", [13_000 * 100, secondId]);
        changed = true;
      }
      return result;
    };
    await assert.rejects(send("PRODUCTS", { product_variant_id: secondId, quantity: "1" }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "stale_catalogue");
    assert.equal(changed, true);
  });
});

test("buyer_checkout reviews two items with one search and a fresh read per selected variant", async () => {
  await withCheckoutDb(async (db) => {
    const { send, firstId, secondId } = await startFilteredCart(db);
    await send("PRODUCTS", { product_variant_id: secondId, quantity: "1" });
    await send("CART", { cart_action: "checkout" });
    const address = { recipient_name: "Ada", line1: "1 Market Street", city: "Yaba", state: "Lagos", payment_method: "bank_transfer" };
    await send("ADDRESS", address);
    await send("DELIVERY", address);

    const query = db.query.bind(db);
    let searches = 0;
    const reads: unknown[] = [];
    db.query = (sql, params) => {
      if (sql.includes("WHERE product_variants.id = $1")) reads.push(params?.[0]);
      else if (sql.includes("FROM products") && sql.includes("JOIN product_variants")) searches++;
      return query(sql, params);
    };
    assert.equal((await send("PAYMENT", address)).screen, "REVIEW");
    assert.equal(searches, 1);
    assert.deepEqual(reads.sort(), [firstId, secondId].sort());
  });
});

test("buyer_checkout Flow chooses a shop before building a multi-item cart and stages no commerce writes", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const buyer = await createBuyerSession(db, "gadgets");
    const discoveryLaunch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "gadgets",
      tokenSecret: TOKEN_SECRET,
    });
    const filters = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: discoveryLaunch.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(filters.screen, "FILTERS");
    assert.equal(filters.data.show_brand_filter, false);
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!,
      chatSessionId: buyer.session.id,
      query: "gadgets",
      tokenSecret: TOKEN_SECRET,
      recoveryItems: fixtures.flatMap((fixture) => fixture.variants.map((variant) => ({ productVariantId: variant.id, quantity: 1 }))),
    });
    assert.equal(launch.startScreen, "SHOP");
    assert.equal((await getBuyerCheckoutFlowSession(db, discoveryLaunch.session.id)).status, "superseded");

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
    assert.equal(address.data.recipient_name, "");
    assert.equal(address.data.delivery_window, "earliest_available");
    assert.match(String(address.data.remembered_checkout_note), /prefill them on your next checkout/i);

    let delivery = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0", action: "data_exchange", screen: "ADDRESS", flow_token: launch.flowToken,
        data: { recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos", country: "Nigeria", delivery_window: "afternoon" },
      },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: mockLogisticsProvider,
    });
    assert.equal(delivery.screen, "DELIVERY");
    const editedAddress = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "DELIVERY", flow_token: launch.flowToken, data: delivery.data },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(editedAddress.screen, "ADDRESS");
    assert.equal(editedAddress.data.recipient_name, "Ada Buyer");
    assert.equal(editedAddress.data.line1, "1 Buyer Street");
    assert.match(String(editedAddress.data.remembered_checkout_note), /fresh quote/i);
    delivery = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "ADDRESS", flow_token: launch.flowToken, data: editedAddress.data },
      tokenSecret: TOKEN_SECRET,
      logisticsProvider: mockLogisticsProvider,
    });
    let payment = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DELIVERY", flow_token: launch.flowToken, data: delivery.data },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(payment.screen, "PAYMENT");
    const reviewedDelivery = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "PAYMENT", flow_token: launch.flowToken, data: payment.data },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(reviewedDelivery.screen, "DELIVERY");
    payment = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DELIVERY", flow_token: launch.flowToken, data: reviewedDelivery.data },
      tokenSecret: TOKEN_SECRET,
    });
    let review = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "PAYMENT", flow_token: launch.flowToken, data: { ...payment.data, payment_method: "bank_transfer" } },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(review.screen, "REVIEW");
    payment = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "REVIEW", flow_token: launch.flowToken, data: review.data },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(payment.screen, "PAYMENT");
    review = await processBuyerCheckoutFlowRequest(db, {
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

    const preRedesign = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!, chatSessionId: buyer.session.id, query: "gadgets", tokenSecret: TOKEN_SECRET,
    });
    const legacyState = JSON.stringify({ query: "gadgets", items: [] });
    await db.execute(
      "UPDATE whatsapp_flow_sessions SET state_redacted_json = $1, state_digest = $2 WHERE id = $3",
      [legacyState, `sha256:${createHash("sha256").update(legacyState).digest("hex")}`, preRedesign.session.id],
    );
    await assert.rejects(
      () => processBuyerCheckoutFlowRequest(db, {
        request: { version: "3.0", action: "INIT", flow_token: preRedesign.flowToken, data: {} }, tokenSecret: TOKEN_SECRET,
      }),
      (error) => error instanceof BuyerCheckoutFlowError && error.code === "not_open" && /updated/i.test(error.message),
    );
    assert.equal((await getBuyerCheckoutFlowSession(db, preRedesign.session.id)).status, "superseded");
  });
});

test("buyer_checkout enforces active screens, warns before shop switching, clears Flow-local items, and expires after 30 minutes", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const buyer = await createBuyerSession(db, "gadgets");
    const launchedAt = "2026-07-20T10:00:00.000Z";
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: buyer.session.userId!, chatSessionId: buyer.session.id, query: "gadgets", tokenSecret: TOKEN_SECRET, now: launchedAt,
      recoveryItems: fixtures.flatMap((fixture) => fixture.variants.map((variant) => ({ productVariantId: variant.id, quantity: 1 }))),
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

test("a valid native cart launches the unified checkout through ADDRESS_ENTRY and Resume Checkout preserves the exact cart", async () => {
  await withCheckoutDb(async (db) => {
    const [fixture] = await createMultiShopFixtures(db, {
      shopNames: ["Native Cart Shop"],
      productsPerShop: 2,
      productTitle: (_shopIndex, itemIndex) => `Native Cart Product ${itemIndex + 1}`,
    });
    assert.ok(fixture);
    const now = new Date().toISOString();
    for (const variant of fixture.variants) {
      await db.execute(
        `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
         VALUES ($1, 'native-unified-catalog', $2, $3, 'synced', $4, $5, $6)`,
        [variant.id, variant.sku, `fingerprint-${variant.sku}`, now, now, now],
      );
    }
    const planner: ConversationPlanner = {
      name: "native-unified-checkout-test",
      plan: () => ({
        intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
        needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test",
      }),
    };
    const phone = "+2348022222570";
    const deliveredMessages: WhatsAppOutboundMessage[] = [];
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      sendMessage(message) {
        deliveredMessages.push(message);
        return mockWhatsAppProvider.sendMessage(message);
      },
    };
    const ingest = async (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        provider,
        conversationPlanner: planner,
        metaCatalogId: "native-unified-catalog",
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
      });
    };
    await ingest({
      eventId: "native-unified-search",
      providerMessageId: "native-unified-search",
      fromPhoneNumber: phone,
      messageType: "text",
      body: "Native Cart Product",
    });
    const cart = await ingest({
      eventId: "native-unified-cart",
      providerMessageId: "native-unified-cart",
      fromPhoneNumber: phone,
      messageType: "order",
      body: "catalog order",
      catalogOrder: {
        catalogId: "native-unified-catalog",
        items: [
          { retailerId: fixture.variants[0]!.sku, quantity: 2 },
          { retailerId: fixture.variants[1]!.sku, quantity: 1 },
        ],
      },
    });
    const flow = cart.outboundMessage?.rawPayload as {
      interactive?: { type?: string; buttonText?: string; flowId?: string; flowToken?: string; screen?: string; flowAction?: string };
    };
    assert.equal(cart.session.state, "buyer_checkout_details_pending");
    assert.equal(flow.interactive?.type, "flow");
    assert.equal(flow.interactive?.buttonText, "Checkout");
    assert.equal(flow.interactive?.flowId, "buyer-checkout-flow-id");
    assert.equal(flow.interactive?.screen, "ADDRESS_ENTRY");
    assert.equal(flow.interactive?.flowAction, "data_exchange");
    assert.match(cart.outboundMessage?.body ?? "", /delivery, payment method, and review in one checkout/i);
    const fallback = deliveredMessages.at(-1)?.deliveryFailureFallback;
    assert.match(fallback?.body ?? "", /Checkout couldn't open/i);
    assert.match(fallback?.body ?? "", /Your cart is saved/i);
    assert.deepEqual(
      fallback?.interactive?.type === "button" ? fallback.interactive.buttons.map((button) => button.title) : [],
      ["Resume Checkout", "Get Help"],
    );
    const initial = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: flow.interactive!.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(initial.screen, "ADDRESS_ENTRY");
    assert.equal(initial.data.recipient_name, "");
    assert.match(String(initial.data.remembered_checkout_note), /prefill them on your next checkout/i);
    const state = await db.queryOne<{ state_redacted_json: string }>(
      "SELECT state_redacted_json FROM whatsapp_flow_sessions WHERE chat_session_id = $1 AND status = 'open'",
      [cart.session.id],
    );
    assert.deepEqual(
      (JSON.parse(state!.state_redacted_json).items as Array<{ productVariantId: string; quantity: number }>)
        .sort((left, right) => left.productVariantId.localeCompare(right.productVariantId)),
      [
        { productVariantId: fixture.variants[0]!.id, quantity: 2 },
        { productVariantId: fixture.variants[1]!.id, quantity: 1 },
      ].sort((left, right) => left.productVariantId.localeCompare(right.productVariantId)),
    );
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });

    const resumed = await ingest({
      eventId: "native-unified-resume",
      providerMessageId: "native-unified-resume",
      fromPhoneNumber: phone,
      messageType: "interactive",
      body: "Resume checkout",
    });
    const resumedFlow = resumed.outboundMessage?.rawPayload as { interactive?: { flowToken?: string; screen?: string; buttonText?: string } };
    assert.equal(resumedFlow.interactive?.screen, "ADDRESS_ENTRY");
    assert.equal(resumedFlow.interactive?.buttonText, "Checkout");
    assert.notEqual(resumedFlow.interactive?.flowToken, flow.interactive?.flowToken);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });

    const unavailableOptions = {
      provider,
      conversationPlanner: planner,
      metaCatalogId: "native-unified-catalog",
      buyerCheckoutFlowEnabled: true,
      addressFlowId: "legacy-address-flow-id",
      identityHashSecret: TOKEN_SECRET,
    };
    const unavailableSearchRawBody = JSON.stringify({
      eventId: "native-unified-unavailable-search",
      providerMessageId: "native-unified-unavailable-search",
      fromPhoneNumber: "+2348022222571",
      messageType: "text",
      body: "Native Cart Product",
    });
    await ingestWhatsAppWebhook(db, {
      rawBody: unavailableSearchRawBody,
      signature: createMockWhatsAppSignature(unavailableSearchRawBody),
      ...unavailableOptions,
    });
    const unavailableRawBody = JSON.stringify({
      eventId: "native-unified-unavailable",
      providerMessageId: "native-unified-unavailable",
      fromPhoneNumber: "+2348022222571",
      messageType: "order",
      body: "catalog order",
      catalogOrder: {
        catalogId: "native-unified-catalog",
        items: [{ retailerId: fixture.variants[0]!.sku, quantity: 1 }],
      },
    });
    const unavailable = await ingestWhatsAppWebhook(db, {
      rawBody: unavailableRawBody,
      signature: createMockWhatsAppSignature(unavailableRawBody),
      ...unavailableOptions,
    });
    const unavailableInteractive = (unavailable.outboundMessage?.rawPayload as {
      interactive?: { type?: string; buttons?: Array<{ title: string }> };
    }).interactive;
    assert.equal(unavailable.session.state, "buyer_checkout_flow_unavailable");
    assert.equal(unavailableInteractive?.type, "button");
    assert.deepEqual(unavailableInteractive?.buttons?.map((button) => button.title), ["Resume Checkout", "Get Help"]);
    assert.doesNotMatch(unavailable.outboundMessage?.body ?? "", /address|delivery form/i);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 2, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
  });
});

test("WhatsApp recommendations show the product list first and open buyer_checkout only for comparison or mixed-cart recovery", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db, {
      productTitle: (shopIndex, itemIndex) => `Black gadgets size 42 ${shopIndex + 1}-${itemIndex + 1}`,
      variantAttributes: { color: "black", size: "42" },
    });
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
      plan: () => ({
        intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
        needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test",
        requiredTools: ["search_products"],
        extractedEntities: {
          productQuery: "gadgets", colour: "black", size: "42", location: "Ikeja, Lagos",
          minimumPriceNaira: 10_000, maximumPriceNaira: 20_000,
        },
      }),
    };
    const phone = "+2348022222568";
    const deliveredMessages: WhatsAppOutboundMessage[] = [];
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      sendMessage(message) {
        deliveredMessages.push(message);
        return mockWhatsAppProvider.sendMessage(message);
      },
    };
    const ingest = async (event: Record<string, unknown>, groundedResponseEnabled = false) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        provider,
        conversationPlanner: planner,
        metaCatalogId: "buyer-flow-catalog",
        assistantGroundedResponseEnabled: groundedResponseEnabled,
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
      });
    };
    const search = await ingest({ eventId: "buyer-flow-search", providerMessageId: "buyer-flow-search", fromPhoneNumber: phone, messageType: "text", body: "gadgets" });
    const searchPayload = search.outboundMessage?.rawPayload as { interactive?: { type?: string; sections?: Array<{ productRetailerIds?: string[] }> } };
    assert.equal(searchPayload.interactive?.type, "product_list");
    assert.equal(searchPayload.interactive?.sections?.[0]?.productRetailerIds?.length, 3);
    assert.match(search.outboundMessage?.body ?? "", /best current matches/i);
    assert.match(search.outboundMessage?.body ?? "", /You’re looking for Gadgets/i);
    assert.equal(deliveredMessages.length, 1);
    const productList = deliveredMessages[0]?.interactive;
    assert.equal(productList?.type, "product_list");
    assert.equal(productList.headerText, "Neo top picks");
    assert.match(productList.body, /Open View items/);
    assert.equal(deliveredMessages[0]?.deliveryFailureFallback, undefined);

    const compare = await ingest({ eventId: "buyer-flow-compare", providerMessageId: "buyer-flow-compare", fromPhoneNumber: phone, messageType: "text", body: "Compare" });
    const comparePayload = compare.outboundMessage?.rawPayload as { interactive?: { type?: string; flowId?: string; flowAction?: string; flowToken?: string } };
    assert.deepEqual(comparePayload.interactive, {
      type: "flow",
      body: "Compare up to three current offers or change the filters before choosing one.",
      buttonText: "View options",
      flowId: "buyer-checkout-flow-id",
      flowToken: comparePayload.interactive?.flowToken,
      screen: "FILTERS",
      flowAction: "data_exchange",
      footerText: "One checkout can contain products from one shop only.",
    });
    const failureFallback = deliveredMessages[1]?.deliveryFailureFallback;
    assert.equal(failureFallback?.interactive?.type, "list");
    assert.deepEqual(
      boundReplies(compare.session, failureFallback?.interactive?.type === "list" ? failureFallback.interactive.sections[0]?.rows.map((row) => row.id) ?? [] : []),
      ["1", "2", "3"],
    );
    const flowState = await db.queryOne<{ state_redacted_json: string }>(
      "SELECT state_redacted_json FROM whatsapp_flow_sessions WHERE chat_session_id = $1 AND status = 'open'",
      [search.session.id],
    );
    assert.ok(flowState);
    assert.deepEqual(JSON.parse(flowState.state_redacted_json).filters, {
      minimumPriceNaira: 10_000,
      maximumPriceNaira: 20_000,
      color: "black",
      size: "42",
      location: "Ikeja, Lagos",
      verifiedOnly: false,
      sort: "relevance",
      deliveryPreference: "earliest_available",
    });

    const groundedSearch = await ingest({
      eventId: "buyer-flow-grounded-search",
      providerMessageId: "buyer-flow-grounded-search",
      fromPhoneNumber: "+2348022222569",
      messageType: "text",
      body: "gadgets",
    }, true);
    const groundedProductList = deliveredMessages.at(-1)?.interactive;
    assert.equal(groundedSearch.session.state, "buyer_discovery_results", groundedSearch.outboundMessage?.body ?? "");
    assert.equal(groundedProductList?.type, "product_list");
    assert.equal(groundedProductList.headerText, "Neo top picks");
    assert.match(groundedProductList.body, /Open the list/);
    assert.equal(groundedProductList.catalogId, productList.catalogId);
    assert.deepEqual(groundedProductList.sections, productList.sections);
    const initial = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: comparePayload.interactive!.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(initial.data.heading, "Refine gadgets");
    assert.equal(initial.data.minimum_price, "10000");
    assert.equal(initial.data.maximum_price, "20000");
    assert.equal(initial.data.selected_color, "black");
    assert.equal(initial.data.selected_size, "42");
    assert.equal(initial.data.selected_location, "Ikeja, Lagos");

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

test("buyer_checkout completion returns a full WhatsApp review and creates one awaiting-payment order only after Pay Now", async () => {
  await withCheckoutDb(async (db) => {
    const fixtures = await createMultiShopFixtures(db);
    const planner: ConversationPlanner = {
      name: "buyer-checkout-completion-test",
      plan: () => ({ intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test" }),
    };
    const phone = "+2348022222569";
    let providerCalls = 0;
    const logisticsProvider = { ...mockLogisticsProvider, quoteShipment(...args: Parameters<typeof mockLogisticsProvider.quoteShipment>) {
      providerCalls += 1;
      return mockLogisticsProvider.quoteShipment(...args);
    } };
    const paymentProvider = { ...mockPaymentProvider, name: "paystack" as const,
      initiatePayment(...args: Parameters<typeof mockPaymentProvider.initiatePayment>) {
        providerCalls += 1;
        return mockPaymentProvider.initiatePayment(...args);
      },
    };
    const ingest = async (event: Record<string, unknown>, stagingCommerceEnv?: RuntimeEnv) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
        logisticsProvider, paymentProvider, stagingCommerceEnv,
        automatedCommerceWritesEnabled: true,
      });
    };
    const target = fixtures[0]!;
    const search = await ingest({ eventId: "buyer-flow-complete-search", providerMessageId: "buyer-flow-complete-search", fromPhoneNumber: phone, messageType: "text", body: target.products[0]!.title });
    assert.equal((search.outboundMessage?.rawPayload as { interactive?: { type?: string } }).interactive?.type, "list");
    const compare = await ingest({ eventId: "buyer-flow-complete-compare", providerMessageId: "buyer-flow-complete-compare", fromPhoneNumber: phone, messageType: "text", body: "Compare" });
    const launchPayload = compare.outboundMessage?.rawPayload as { interactive?: { flowToken?: string } };
    const flowToken = launchPayload.interactive?.flowToken;
    assert.ok(flowToken);
    const initial = await processBuyerCheckoutFlowRequest(db, { request: { version: "3.0", action: "INIT", flow_token: flowToken, data: {} }, tokenSecret: TOKEN_SECRET });
    assert.equal(initial.screen, "FILTERS");
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "FILTERS", flow_token: flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "OFFERS", flow_token: flowToken, data: { offer_ids: [target.variants[0]!.id] } },
      tokenSecret: TOKEN_SECRET,
    });
    await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen: "DETAIL", flow_token: flowToken, data: { offer_id: target.variants[0]!.id } },
      tokenSecret: TOKEN_SECRET,
    });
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
        data: { recipient_name: "Ada Buyer", line1: "14 PWD Estate, Agege Motor Road", line2: "PW Estate, Kubwa", city: "Lekki", state: "Lagos", country: "Nigeria", delivery_window: "earliest_available" },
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
    await assert.rejects(ingest({
      eventId: "buyer-flow-changed", providerMessageId: "buyer-flow-changed", fromPhoneNumber: phone, messageType: "interactive",
      flowResponse: { ...completion, line1: "Different street" },
    }), (error) => error instanceof BuyerCheckoutFlowError && error.code === "tampered");
    const staged = await ingest({
      eventId: "buyer-flow-complete-submit", providerMessageId: "buyer-flow-complete-submit", fromPhoneNumber: phone, messageType: "interactive", body: "flow completed", flowResponse: completion,
    });
    assert.equal(staged.session.state, "buyer_order_confirmation_pending");
    assert.match(staged.outboundMessage?.body ?? "", /Order summary/i);
    assert.match(staged.outboundMessage?.body ?? "", /Delivery[\s\S]*Payment[\s\S]*Total/i);
    assert.doesNotMatch(staged.outboundMessage?.body ?? "", /Total: NGN[^\n]+\sNGN(?:\n|$)/i);
    assert.match(staged.outboundMessage?.body ?? "", /No order, stock reservation, or payment request exists until you tap Pay Now/i);
    const stagedButtons = (staged.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ title: string }> } } | undefined)?.interactive?.buttons ?? [];
    assert.deepEqual(stagedButtons.map((button) => button.title), ["Pay Now", "Edit Checkout", "Cancel"]);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 1, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
    const impatient = await ingest({
      eventId: "buyer-flow-complete-impatient", providerMessageId: "buyer-flow-complete-impatient", fromPhoneNumber: phone, messageType: "text", body: "pay now now abeg",
    });
    const impatientButtons = (impatient.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ title: string }> } } | undefined)?.interactive?.buttons ?? [];
    assert.equal(impatient.session.state, "buyer_order_confirmation_pending");
    assert.match(impatient.outboundMessage?.body ?? "", /free-form reply cannot place an order/i);
    assert.deepEqual(impatientButtons.map((button) => button.title), ["Pay Now", "Edit Checkout", "Cancel"]);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 1, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });
    const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation'");
    assert.ok(action);
    const callsBefore = providerCalls;
    const countsBefore = await commerceWriteCounts(db);
    const awaiting = { body: `confirm_order:${action.id}:${action.payload_digest}`, fromPhoneNumber: phone, messageType: "interactive" };
    const refused = await ingest({ ...awaiting, eventId: "staging-refused-order", providerMessageId: "staging-refused-order" }, {
      APP_ENV: "staging", AUTOMATED_COMMERCE_WRITES_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: false,
      CLOSED_BETA_PHONE_NUMBERS: [phone], STAGING_ALLOWED_RECIPIENT_PHONES: [phone],
    } as RuntimeEnv);
    assert.equal(refused.session.state, "buyer_commerce_writes_paused");
    assert.deepEqual(await commerceWriteCounts(db), countsBefore);
    assert.equal(providerCalls, callsBefore);
    const confirmed = await ingest({
      eventId: "buyer-flow-complete-confirm", providerMessageId: "buyer-flow-complete-confirm", fromPhoneNumber: phone, messageType: "interactive", body: `confirm_order:${action.id}:${action.payload_digest}`,
    });
    assert.ok(confirmed.order);
    assert.ok(confirmed.payment);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger WHERE type = 'order_reserved'"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM shipments"))?.count, 0);

    const remembered = await createBuyerCheckoutFlowSession(db, {
      actorUserId: search.session.userId!,
      chatSessionId: search.session.id,
      query: target.products[0]!.title,
      checkoutItems: [{ productVariantId: target.variants[0]!.id, quantity: 1 }],
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(remembered.startScreen, "ADDRESS_ENTRY");
    const rememberedAddress = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: remembered.flowToken, data: {} },
      tokenSecret: TOKEN_SECRET,
    });
    assert.equal(rememberedAddress.data.recipient_name, "Ada Buyer");
    assert.equal(rememberedAddress.data.line1, "14 PWD Estate, Agege Motor Road");
    assert.equal(rememberedAddress.data.line2, "PW Estate, Kubwa");
    assert.equal(rememberedAddress.data.city, "Lekki");
    assert.equal(rememberedAddress.data.state, "Lagos");
    assert.equal(rememberedAddress.data.delivery_window, "earliest_available");
    assert.match(String(rememberedAddress.data.remembered_checkout_note), /last delivery details are ready/i);

    // Simulate a previous order predating screening. Opening checkout must not echo or edit it.
    const legacyNote = "My password is synthetic-only";
    const priorAddress = "WHERE id = (SELECT delivery_address_id FROM orders WHERE id = $1)";
    await db.execute(`UPDATE addresses SET delivery_instructions = $2 ${priorAddress}`, [confirmed.order.id, legacyNote]);
    const reopened = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "INIT", flow_token: remembered.flowToken, data: {} }, tokenSecret: TOKEN_SECRET,
    });
    assert.match(String(reopened.data.checkout_error), /re-enter/i);
    assert.equal(reopened.data.delivery_instructions, "");
    assert.equal(reopened.data.line1, "");
    assert.ok(await db.queryOne(`SELECT id FROM addresses ${priorAddress} AND delivery_instructions = $2`, [confirmed.order.id, legacyNote]));

    // Bind the pre-screening address and review exactly as an older Flow did.
    const exchange = (screen: string, data: Record<string, unknown>) => processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "data_exchange", screen, flow_token: remembered.flowToken, data },
      tokenSecret: TOKEN_SECRET, logisticsProvider: mockLogisticsProvider,
    });
    const priced = await exchange("ADDRESS_ENTRY", rememberedAddress.data);
    const method = await exchange("DELIVERY", priced.data);
    const reviewed = await exchange("PAYMENT", { ...method.data, payment_method: "bank_transfer" });
    const legacy = { ...reviewed.data, delivery_instructions: legacyNote };
    const hash = (value: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
    const addressDigest = hash({
      recipientName: "Ada Buyer", line1: "14 PWD Estate, Agege Motor Road", line2: "PW Estate, Kubwa", city: "Lekki", state: "Lagos", country: "Nigeria",
      deliveryInstructions: legacyNote, preferredDeliveryWindow: "earliest_available",
    });
    const session = await getBuyerCheckoutFlowSession(db, remembered.session.id);
    const state = { ...session.state, addressDigest };
    const payload = Object.fromEntries(Object.entries(legacy).filter(([k]) => !k.endsWith("_summary") && k !== "result_digest")) as Record<string, string>;
    const reviewFields = Object.fromEntries(Object.entries(payload).filter(([k]) => !["flow_type", "flow_key", "flow_version", "screen", "flow_token"].includes(k)));
    await db.execute("UPDATE whatsapp_flow_sessions SET state_redacted_json = $1, state_digest = $2, result_digest = $3 WHERE id = $4",
      [JSON.stringify(state), hash(state), hash(reviewFields), session.id]);
    const before = await commerceWriteCounts(db);
    const blocked = await ingest({
      eventId: "buyer-flow-private", providerMessageId: "buyer-flow-private", fromPhoneNumber: phone, messageType: "interactive", flowResponse: payload,
    });
    assert.match(blocked.outboundMessage?.body ?? "", /re-enter your delivery details/i);
    assert.deepEqual(await commerceWriteCounts(db), before);
    assert.equal((await getBuyerCheckoutFlowSession(db, session.id)).status, "review_ready");
    const back = await processBuyerCheckoutFlowRequest(db, {
      request: { version: "3.0", action: "BACK", screen: "REVIEW", flow_token: remembered.flowToken, data: payload }, tokenSecret: TOKEN_SECRET,
    });
    assert.equal(back.screen, "ADDRESS");
    assert.match(String(back.data.checkout_error), /re-enter/i);
    assert.equal(back.data.delivery_instructions, "");
    assert.equal((await exchange("ADDRESS", rememberedAddress.data)).screen, "DELIVERY");
  });
});

test("unified checkout continues through payment confirmation, seller fulfilment, tracking, delivery, and review or support", async () => {
  await withCheckoutDb(async (db) => {
    const [target] = await createMultiShopFixtures(db, {
      shopNames: ["Complete Journey Shop"],
      productsPerShop: 1,
      productTitle: () => "Complete Journey Air Fryer",
    });
    assert.ok(target);
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
       VALUES ($1, 'complete-journey-catalog', $2, $3, 'synced', $4, $5, $6)`,
      [target.variants[0]!.id, target.variants[0]!.sku, "complete-journey-fingerprint", now, now, now],
    );
    const planner: ConversationPlanner = {
      name: "complete-unified-checkout-journey",
      plan: (input) => ({
        intent: /^Track order /i.test(input.body ?? "") ? "order_tracking" : "buyer_discovery",
        roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
        needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test",
      }),
    };
    const buyerPhone = "+2348022222580";
    const paymentProvider: PaymentProvider = {
      ...mockPaymentProvider,
      name: "paystack" as const,
      parseWebhook(payload: unknown): PaymentWebhookEvent {
        const event = mockPaymentProvider.parseWebhook(payload);
        if (event.kind === "adjustment") throw new Error("Expected payment confirmation evidence.");
        const evidence = payload as {
          amount?: number; currency?: PaymentWebhookEvent["currency"]; orderId?: string; orderNumber?: string;
        };
        return {
          ...event,
          amount: evidence.amount,
          currency: evidence.currency,
          orderId: evidence.orderId,
          orderNumber: evidence.orderNumber,
        };
      },
    };
    const ingest = async (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        provider: mockWhatsAppProvider,
        conversationPlanner: planner,
        metaCatalogId: "complete-journey-catalog",
        buyerCheckoutFlowEnabled: true,
        buyerCheckoutFlowId: "buyer-checkout-flow-id",
        identityHashSecret: TOKEN_SECRET,
        logisticsProvider: mockLogisticsProvider,
        paymentProvider,
        automatedCommerceWritesEnabled: true,
      });
    };

    await ingest({
      eventId: "complete-journey-search", providerMessageId: "complete-journey-search",
      fromPhoneNumber: buyerPhone, messageType: "text", body: "Complete Journey Air Fryer",
    });
    const cart = await ingest({
      eventId: "complete-journey-cart", providerMessageId: "complete-journey-cart",
      fromPhoneNumber: buyerPhone, messageType: "order", body: "catalog order",
      catalogOrder: { catalogId: "complete-journey-catalog", items: [{ retailerId: target.variants[0]!.sku, quantity: 1 }] },
    });
    const flowToken = (cart.outboundMessage?.rawPayload as { interactive?: { flowToken?: string; screen?: string; buttonText?: string } }).interactive?.flowToken;
    assert.ok(flowToken);
    assert.equal((cart.outboundMessage?.rawPayload as { interactive?: { screen?: string; buttonText?: string } }).interactive?.screen, "ADDRESS_ENTRY");
    assert.equal((cart.outboundMessage?.rawPayload as { interactive?: { buttonText?: string } }).interactive?.buttonText, "Checkout");
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 0, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });

    const delivery = await processBuyerCheckoutFlowRequest(db, {
      request: {
        version: "3.0", action: "data_exchange", screen: "ADDRESS_ENTRY", flow_token: flowToken,
        data: { recipient_name: "Ada Buyer", line1: "63 Berry Street", city: "Lekki", state: "Lagos", country: "Nigeria", delivery_window: "earliest_available" },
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
      eventId: "complete-journey-flow-complete", providerMessageId: "complete-journey-flow-complete",
      fromPhoneNumber: buyerPhone, messageType: "interactive", body: "flow completed", flowResponse: completion,
    });
    const reviewButtons = (staged.outboundMessage?.rawPayload as {
      interactive?: { buttons?: Array<{ id: string; title: string }> };
    }).interactive?.buttons ?? [];
    assert.deepEqual(reviewButtons.map((button) => button.title), ["Pay Now", "Edit Checkout", "Cancel"]);
    assert.match(staged.outboundMessage?.body ?? "", /63 Berry Street/);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 0, payments: 0, pendingActions: 1, shipmentQuotes: 0, shipments: 0, inventoryReservations: 0 });

    const payNow = reviewButtons[0];
    assert.ok(payNow);
    const pendingAction = await db.queryOne<{ id: string; payload_digest: string }>(
      "SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation'",
    );
    assert.ok(pendingAction);
    assert.equal(payNow.id, `confirm_order:${pendingAction.id}:${pendingAction.payload_digest}`);
    const awaitingPayment = await ingest({
      eventId: "complete-journey-pay-now", providerMessageId: "complete-journey-pay-now",
      fromPhoneNumber: buyerPhone, messageType: "interactive", body: payNow.id,
    });
    assert.ok(awaitingPayment.order);
    assert.ok(awaitingPayment.payment);
    assert.ok(["awaiting_payment", "payment_pending"].includes(awaitingPayment.order.status));
    assert.match(awaitingPayment.outboundMessage?.body ?? "", /waiting|pay|transfer/i);
    assert.deepEqual(await commerceWriteCounts(db), { carts: 1, orders: 1, payments: 1, pendingActions: 1, shipmentQuotes: 0, shipments: 0, inventoryReservations: 1 });

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      provider: paymentProvider,
      whatsappProvider: mockWhatsAppProvider,
      payload: {
        eventId: "complete-journey-payment-confirmed",
        providerReference: awaitingPayment.payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-25T12:00:00.000Z",
        amount: awaitingPayment.payment.amount,
        currency: awaitingPayment.payment.currency,
        orderId: awaitingPayment.order.id,
        orderNumber: awaitingPayment.order.orderNumber,
      },
    });
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal(confirmed.order.status, "paid");
    assert.match(confirmed.outboundMessage?.body ?? "", /Payment confirmed/);
    assert.match(confirmed.sellerOutboundMessage?.body ?? "", /Complete Journey Air Fryer.*Prepare it for dispatch/s);

    const seller = await getUser(db, target.merchant.ownerUserId);
    const accepted = await applySellerOrderAction(db, {
      merchant: target.merchant, user: seller, order: confirmed.order, intent: "confirm_stock",
    });
    const preparing = await applySellerOrderAction(db, {
      merchant: target.merchant, user: seller, order: accepted.order, intent: "mark_preparing",
    });
    const ready = await applySellerOrderAction(db, {
      merchant: target.merchant, user: seller, order: preparing.order, intent: "mark_ready",
    });
    const quoted = await applySellerOrderAction(db, {
      merchant: target.merchant, user: seller, order: ready.order, intent: "request_dispatch", logisticsProvider: mockLogisticsProvider,
    });
    assert.ok(quoted.quote);
    const booked = await applySellerOrderAction(db, {
      merchant: target.merchant, user: seller, order: quoted.order, intent: "confirm_dispatch", logisticsProvider: mockLogisticsProvider,
    });
    assert.ok(booked.shipment);
    assert.equal(booked.order.status, "ready_for_dispatch");

    const pickedUp = await processTrackingWebhook(db, {
      provider: mockLogisticsProvider,
      payload: {
        eventId: "complete-journey-picked-up", trackingNumber: booked.shipment.trackingNumber, status: "picked_up",
        description: "Collected from seller", location: "Ikeja, Lagos", occurredAt: "2026-07-25T13:00:00.000Z",
      },
    });
    assert.equal(pickedUp.order.status, "dispatched");
    const onTheWay = await ensureWhatsAppShipmentMilestone(db, {
      order: pickedUp.order, shipmentStatus: pickedUp.shipment.status, provider: mockWhatsAppProvider, now: "2026-07-25T13:00:00.000Z",
    });
    assert.match(onTheWay?.body ?? "", /on the way/i);

    const inTransit = await processTrackingWebhook(db, {
      provider: mockLogisticsProvider,
      payload: {
        eventId: "complete-journey-in-transit", trackingNumber: booked.shipment.trackingNumber, status: "in_transit",
        description: "Reached Lagos hub", location: "Lagos hub", occurredAt: "2026-07-25T14:00:00.000Z",
      },
    });
    assert.equal(inTransit.order.status, "in_transit");
    const tracking = await ingest({
      eventId: "complete-journey-track", providerMessageId: "complete-journey-track",
      fromPhoneNumber: buyerPhone, messageType: "text", body: `Track order ${confirmed.order.orderNumber}`,
    });
    assert.match(tracking.outboundMessage?.body ?? "", new RegExp(booked.shipment.trackingNumber));
    assert.match(tracking.outboundMessage?.body ?? "", /In transit|in transit/i);

    const delivered = await processTrackingWebhook(db, {
      provider: mockLogisticsProvider,
      payload: {
        eventId: "complete-journey-delivered", trackingNumber: booked.shipment.trackingNumber, status: "delivered",
        description: "Delivered to buyer", location: "Lekki, Lagos", occurredAt: "2026-07-25T15:00:00.000Z",
      },
    });
    assert.equal(delivered.order.status, "delivered");
    const deliveredMessage = await ensureWhatsAppShipmentMilestone(db, {
      order: delivered.order, shipmentStatus: delivered.shipment.status, provider: mockWhatsAppProvider, now: "2026-07-25T15:00:00.000Z",
    });
    const deliveredRows = (deliveredMessage?.rawPayload as { interactive?: { sections?: Array<{ rows: Array<{ id: string; title: string }> }> } }).interactive?.sections?.flatMap((section) => section.rows) ?? [];
    assert.deepEqual(deliveredRows.slice(0, 5).map((row) => row.title), ["5 stars", "4 stars", "3 stars", "2 stars", "1 star"]);
    assert.deepEqual(deliveredRows.slice(5).map((row) => row.title), ["Track order", "Get help"]);
    const fiveStars = deliveredRows[0];
    assert.ok(fiveStars);
    const reviewed = await ingest({
      eventId: "complete-journey-review", providerMessageId: "complete-journey-review",
      fromPhoneNumber: buyerPhone, messageType: "interactive", body: fiveStars.id,
    });
    assert.equal((await reviewForOrder(db, confirmed.order.id))?.rating, 5);
    assert.match(reviewed.outboundMessage?.body ?? "", /5-star verified review/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM shipments"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM reviews"))?.count, 1);
  });
});

async function createMultiShopFixtures(db: AppDatabase, options: {
  shopNames?: string[];
  productsPerShop?: number;
  productTitle?: (shopIndex: number, itemIndex: number) => string;
  category?: string;
  variantAttributes?: Record<string, string>;
  verified?: boolean;
} = {}) {
  const fixtures = [];
  const shopNames = options.shopNames ?? ["Alpha Gadgets", "Beta Gadgets"];
  for (const [index, shopName] of shopNames.entries()) {
    const owner = await createUser(db, { phoneNumber: `+23480444445${index}0`, roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: shopName, phoneNumber: owner.phoneNumber, line1: `${index + 1} Warehouse Road`, city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: shopName, category: options.category ?? "gadgets", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active", verificationStatus: options.verified ? "verified" : "unverified" });
    const store = await createStore(db, { merchantId: merchant.id, name: shopName, slug: `checkout-${index}`, status: "active" });
    const products = [];
    const variants = [];
    for (let item = 0; item < (options.productsPerShop ?? 2); item += 1) {
      const title = options.productTitle?.(index, item) ?? `${shopName} Gadget ${item + 1}`;
      const product = await createProduct(db, { storeId: store.id, title, description: `${title} from ${shopName}`, category: options.category ?? "gadgets", basePrice: (10_000 + index * 2_000 + item * 1_000) * 100 });
      const variant = await createProductVariant(db, { productId: product.id, sku: `FLOW-${index}-${item}`, name: "Default", attributes: options.variantAttributes, price: product.basePrice, initialStock: 5 });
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
