import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createProduct, createProductVariant, getProductVariant, hideProduct, publishedCatalogueVariant, publishProduct, setVariantStockForStore, updateProductForStore, updateProductVariantForStore, type CatalogueSearchResult } from "../src/commerce/catalog";
import { reviewedItemChanges, type ReviewedItemChange } from "../src/commerce/checkout-review";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { COMMERCE_BUYER_READ_RUNTIME, type CommerceBuyerReadContext } from "../src/commerce/commerce-conversation-buyer-reads";
import { createOrderFromVariant } from "../src/commerce/orders";
import type { ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { PendingPlaceOrderPayload } from "../src/shared/pending-actions";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const REVIEWED_AT = "2026-12-01T00:00:00.000Z";
const LATER = "2026-12-01T00:01:00.000Z";

const shownItem: CatalogueSearchResult = {
  product: { id: "p", storeId: "s", title: "Loafer", description: "Leather", category: "fashion", images: ["/one.jpg"], basePrice: 100, currency: "NGN", status: "published", createdAt: REVIEWED_AT, updatedAt: REVIEWED_AT },
  variant: { id: "v", productId: "p", sku: "SKU", name: "42", attributes: { color: "black", size: "42" }, price: 100, quantityAvailable: 40, reservedQuantity: 0, availableForSale: 40, status: "active", createdAt: REVIEWED_AT, updatedAt: REVIEWED_AT },
  storeId: "s", merchantId: "m", storeName: "Ada", merchantName: "Ada Ltd", merchantVerificationStatus: "verified", availableForSale: 40,
};
const review = { storeId: "s", merchantId: "m", currency: "NGN" as const };
const legacyItem = { productId: "p", productVariantId: "v", productTitle: "Loafer", quantity: 1, unitPrice: 100, variantUpdatedAt: REVIEWED_AT, availableForSale: 40 };
const item = { ...legacyItem, reviewed: { variantName: "42", variantAttributes: { size: "42", color: "black" }, description: "Leather", imageUrl: "/one.jpg", storeName: "Ada", sellerVerified: true } };
const changed = (product: Partial<CatalogueSearchResult["product"]>, variant: Partial<CatalogueSearchResult["variant"]> = {}, rest: Partial<CatalogueSearchResult> = {}): CatalogueSearchResult =>
  ({ ...shownItem, ...rest, product: { ...shownItem.product, updatedAt: LATER, ...product }, variant: { ...shownItem.variant, updatedAt: LATER, ...variant } });

test("a review holds when only something changed that does not affect the buyer", () => {
  const unaffected: Record<string, CatalogueSearchResult> = {
    "nothing but the timestamps": changed({}),
    "stock from 40 to 39": changed({}, { quantityAvailable: 39, availableForSale: 39 }, { availableForSale: 39 }),
    "more stock, some of it held": changed({}, { quantityAvailable: 60, reservedQuantity: 5, availableForSale: 55 }, { availableForSale: 55 }),
    SKU: changed({}, { sku: "OTHER" }),
    weight: changed({}, { weightKg: 3 }),
    "product base price, category, moderation and internal fields": changed({ basePrice: 1, category: "shoes", moderationStatus: "approved", aiGeneratedFields: { score: 1 } }),
    "a second picture": changed({ images: ["/one.jpg", "/two.jpg"] }),
    "shop description and registered name": changed({}, {}, { storeDescription: "New", merchantName: "Ada Limited", merchantDescription: "New" }),
  };
  for (const [name, current] of Object.entries(unaffected)) assert.deepEqual(reviewedItemChanges(item, review, current, REVIEWED_AT), [], name);
});

test("a review is asked again when anything the buyer saw or pays changed", () => {
  const affected: Array<[string, CatalogueSearchResult, ReviewedItemChange]> = [
    ["price", changed({}, { price: 101 }), "price"],
    ["lower price", changed({}, { price: 99 }), "price"],
    ["currency", changed({ currency: "USD" as "NGN" }), "other"],
    ["name", changed({ title: "Sandal" }), "name"],
    ["size name", changed({}, { name: "43" }), "option"],
    ["size attribute", changed({}, { attributes: { color: "black", size: "43" } }), "option"],
    ["attribute removed", changed({}, { attributes: { size: "42" } }), "option"],
    ["description", changed({ description: "Plastic" }), "description"],
    ["description removed", changed({ description: undefined }), "description"],
    ["picture", changed({ images: ["/two.jpg", "/one.jpg"] }), "picture"],
    ["picture removed", changed({ images: [] }), "picture"],
    ["shop name", changed({}, {}, { storeName: "Bola" }), "shop"],
    ["verified badge lost", changed({}, {}, { merchantVerificationStatus: "suspended" }), "shop"],
    ["seller", changed({}, {}, { merchantId: "other" }), "other"],
    ["shop", changed({}, {}, { storeId: "other" }), "other"],
    ["product", changed({ id: "other" }), "other"],
  ];
  for (const [name, current, change] of affected) assert.deepEqual(reviewedItemChanges(item, review, current, REVIEWED_AT), [change], name);
});

test("a review without the shown details is asked again after any change, and holds when nothing changed", () => {
  assert.deepEqual(reviewedItemChanges(legacyItem, review, shownItem, REVIEWED_AT), []);
  assert.deepEqual(reviewedItemChanges(legacyItem, review, { ...shownItem, availableForSale: 39 }, REVIEWED_AT), ["stock"]);
  assert.deepEqual(reviewedItemChanges(legacyItem, review, { ...shownItem, variant: { ...shownItem.variant, updatedAt: LATER } }, REVIEWED_AT), ["other"]);
  assert.deepEqual(reviewedItemChanges(legacyItem, review, { ...shownItem, product: { ...shownItem.product, description: "Plastic", updatedAt: LATER } }, REVIEWED_AT), ["other"]);
});

test("a WhatsApp buyer pays after stock changes that do not affect them, for exactly what they reviewed", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const buyer = await reviewedBuyer(db, shop, "+2348020000001");
    const agreed = await buyer.review();
    assert.deepEqual(agreed.payload.items?.[0]?.reviewed, { variantName: "Black / 42", variantAttributes: { size: "42" }, description: "Soft leather", imageUrl: "https://img.example/one.jpg", storeName: "Review Shoes", sellerVerified: false });
    // A server from before this change decides on these two.
    assert.deepEqual([agreed.payload.items?.[0]?.availableForSale, agreed.payload.items?.[0]?.variantUpdatedAt], [40, (await getProductVariant(db, shop.variant.id)).updatedAt]);

    await setVariantStockForStore(db, shop.store.id, shop.otherSize.id, { quantityAvailable: 3, reason: "count" });
    await setVariantStockForStore(db, shop.store.id, shop.variant.id, { quantityAvailable: 39, reason: "count" });
    await updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "NEW-SKU", name: "Black / 42", attributes: { size: "42" }, price: 4_500_000 });
    assert.equal(await buyer.ready(), true);

    const paid = await buyer.confirm(agreed);
    assert.equal(paid.session.state, "buyer_order_payment_pending");
    assert.equal(paid.order?.total, agreed.payload.total);
    assert.deepEqual(paid.order?.items.map((line) => [line.titleSnapshot, line.priceSnapshot, line.quantity]), [["Canvas Loafer", 4_500_000, 2]]);
    assert.equal((await getProductVariant(db, shop.variant.id)).reservedQuantity, 2);
    const stored = await db.queryOne<{ status: string; canonical_payload_json: string; payload_digest: string; confirmation_digest: string; displayed_summary: string }>("SELECT * FROM pending_actions WHERE id = $1", [agreed.id]);
    assert.deepEqual([stored?.status, stored?.confirmation_digest, stored?.displayed_summary], ["completed", agreed.digest, agreed.summary]);
    assert.deepEqual(JSON.parse(stored!.canonical_payload_json), agreed.payload);
    assert.equal(sha256(stored!.canonical_payload_json), agreed.digest);
  });
});

test("a WhatsApp buyer reviews again after each change to what they saw, with the old and new value", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const buyer = await reviewedBuyer(db, shop, "+2348020000002");
    const details = { title: "Canvas Loafer", description: "Soft leather", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 };
    const steps: Array<[string, () => Promise<unknown>, RegExp]> = [
      ["size", () => updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "S", name: "Black / 43", attributes: { size: "43" }, price: 4_500_000 }), /Old option: Black \/ 42 · size: 42\nNew option: Black \/ 43 · size: 43/],
      ["name", () => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, title: "Canvas Sandal" }), /Old name: Canvas Loafer\nNew name: Canvas Sandal/],
      ["description", () => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, title: "Canvas Sandal", description: "Plastic" }), /New description of Canvas Sandal: Plastic/],
      ["picture", () => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, title: "Canvas Sandal", description: "Plastic", images: ["https://img.example/two.jpg"] }), /Canvas Sandal has a new picture: https:\/\/img\.example\/two\.jpg/],
      ["shop name", () => db.execute("UPDATE stores SET name = 'Other Shoes' WHERE id = $1", [shop.store.id]), /Old shop: Review Shoes \(not verified\)\nNew shop: Other Shoes \(not verified\)/],
    ];
    for (const [name, change, words] of steps) {
      const before = await buyer.review();
      await change();
      assert.equal(await buyer.ready(), false, name);
      const again = await buyer.confirm(before);
      assert.equal(again.session.state, "buyer_order_reconfirmation_required", name);
      assert.equal(again.order, undefined, name);
      const body = again.outboundMessage?.body ?? "";
      assert.match(body, words, name);
      assert.doesNotMatch(body, /stock:/i, name);
      assert.ok(body.length <= 1024, `${name}: WhatsApp refuses ${body.length} characters`);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [before.id]))?.status, "invalidated", name);
      assert.equal(await buyer.ready(), true, name);
    }
    assert.equal(await count(db, "orders"), 0);
    const last = await buyer.review();
    const paid = await buyer.confirm(last);
    assert.equal(paid.order?.total, last.payload.total);
    assert.deepEqual(paid.order?.items.map((line) => [line.titleSnapshot, line.priceSnapshot]), [["Canvas Sandal", 4_500_000]]);
  });
});

test("a WhatsApp buyer reviews again when the price changed", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const priced = await reviewedBuyer(db, shop, "+2348020000003");
    const cheaper = await priced.review();
    await updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "S", name: "Black / 42", attributes: { size: "42" }, price: 4_600_000 });
    assert.equal(await priced.ready(), false);
    const again = await priced.confirm(cheaper);
    assert.equal(again.session.state, "buyer_order_reconfirmation_required");
    assert.equal(again.order, undefined);
    assert.match(again.outboundMessage?.body ?? "", /Old price: NGN 45,000\.00\nNew price: NGN 46,000\.00/);
    assert.equal((await priced.review()).payload.items?.[0]?.unitPrice, 4_600_000);
  });
});

test("nothing is created when the item is withdrawn, too few are left, or the shop or seller is suspended", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const stops: Array<[string, () => Promise<unknown>, () => Promise<unknown>, RegExp]> = [
      ["withdrawn", () => hideProduct(db, shop.product.id), () => publishProduct(db, shop.product.id), /no longer available/],
      ["one left, two wanted", () => setVariantStockForStore(db, shop.store.id, shop.variant.id, { quantityAvailable: 1, reason: "count" }), () => setVariantStockForStore(db, shop.store.id, shop.variant.id, { quantityAvailable: 40, reason: "count" }), /no longer available/],
      ["shop suspended", () => db.execute("UPDATE stores SET status = 'suspended' WHERE id = $1", [shop.store.id]), () => db.execute("UPDATE stores SET status = 'active' WHERE id = $1", [shop.store.id]), /shop is not selling on Neo right now/],
      ["seller paused", () => db.execute("UPDATE merchants SET status = 'paused' WHERE id = $1", [shop.merchant.id]), () => db.execute("UPDATE merchants SET status = 'active' WHERE id = $1", [shop.merchant.id]), /shop is not selling on Neo right now/],
      ["seller suspended by staff", () => db.execute("UPDATE merchants SET verification_status = 'suspended' WHERE id = $1", [shop.merchant.id]), () => db.execute("UPDATE merchants SET verification_status = 'unverified' WHERE id = $1", [shop.merchant.id]), /shop is not selling on Neo right now/],
    ];
    for (const [index, [name, stop, undo, words]] of stops.entries()) {
      const buyer = await reviewedBuyer(db, shop, `+234802000001${index}`);
      const agreed = await buyer.review();
      await stop();
      assert.equal(await buyer.ready(), false, name);
      const refused = await buyer.confirm(agreed);
      assert.match(refused.outboundMessage?.body ?? "", words, name);
      assert.equal(refused.order, undefined, name);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [agreed.id]))?.status, "invalidated", name);
      await undo();
    }
    assert.deepEqual([await count(db, "orders"), await count(db, "payments"), (await getProductVariant(db, shop.variant.id)).reservedQuantity], [0, 0, 0]);
  });
});

test("a review written by an older server still works, or is asked again after any change", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const untouched = await reviewedBuyer(db, shop, "+2348020000021");
    assert.ok((await untouched.confirm(await asOlderServer(db, await untouched.review()))).order);

    const stockChanged = await reviewedBuyer(db, shop, "+2348020000022");
    const first = await asOlderServer(db, await stockChanged.review());
    await setVariantStockForStore(db, shop.store.id, shop.variant.id, { quantityAvailable: 39, reason: "count" });
    const asked = await stockChanged.confirm(first);
    assert.equal(asked.session.state, "buyer_order_reconfirmation_required");
    assert.match(asked.outboundMessage?.body ?? "", /Old stock: 38\nNew stock: 37/);

    // The older rule did not notice this one.
    const descriptionChanged = await reviewedBuyer(db, shop, "+2348020000023");
    const second = await asOlderServer(db, await descriptionChanged.review());
    await updateProductForStore(db, shop.store.id, shop.product.id, { title: "Canvas Loafer", description: "Plastic", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 });
    assert.equal((await descriptionChanged.confirm(second)).session.state, "buyer_order_reconfirmation_required");
    assert.equal(await count(db, "orders"), 1);
  });
});

test("two buyers with a review of the last item: one order", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db, 2);
    const buyers = [await reviewedBuyer(db, shop, "+2348020000031"), await reviewedBuyer(db, shop, "+2348020000032")];
    const reviews = await Promise.all(buyers.map((buyer) => buyer.review()));
    // The loser gets a reply, or an error that undoes everything when both pass the check at the same moment.
    const results = await Promise.allSettled(buyers.map((buyer, index) => buyer.confirm(reviews[index]!)));
    assert.equal(results.filter((result) => result.status === "fulfilled" && result.value.order).length, 1);
    const variant = await getProductVariant(db, shop.variant.id);
    assert.deepEqual([await count(db, "orders"), variant.reservedQuantity, variant.availableForSale], [1, 2, 0]);
  });
});

test("another buyer's order of the same size does not make a review stale", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const buyer = await reviewedBuyer(db, shop, "+2348020000041");
    const agreed = await buyer.review();
    const other = await createUser(db, { phoneNumber: "+2348020000042", roles: ["buyer"] });
    await createOrderFromVariant(db, { buyerId: other.id, merchantId: shop.merchant.id, storeId: shop.store.id, productVariantId: shop.variant.id, quantity: 1, actor: { actorType: "user", actorId: other.id } });
    assert.equal((await publishedCatalogueVariant(db, shop.variant.id))?.availableForSale, 39);
    assert.ok((await buyer.confirm(agreed)).order);
  });
});

// The wording is not under test: every message here is a buyer shopping.
const planner: ConversationPlanner = { name: "buyer", plan: async (input) => ({ ...await mockConversationPlanner.plan(input), intent: "buyer_discovery", roleContext: "buyer" }) };

type Review = { id: string; digest: string; summary: string; payload: PendingPlaceOrderPayload };

async function createShop(db: AppDatabase, stock = 40) {
  const owner = await createUser(db, { phoneNumber: "+2348040000009", roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Review Shoes", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Review Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Review Shoes", slug: "review-shoes", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Canvas Loafer", description: "Soft leather", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "REVIEW-42", name: "Black / 42", attributes: { size: "42" }, price: 4_500_000, initialStock: stock });
  // Dearer, so the chat offers the other one.
  const otherSize = await createProductVariant(db, { productId: product.id, sku: "REVIEW-43", name: "Black / 43", attributes: { size: "43" }, price: 4_700_000, initialStock: 40 });
  await publishProduct(db, product.id);
  const now = new Date().toISOString();
  await db.execute("INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'review-catalog', $2, 'f', 'synced', $3, $3, $3)", [variant.id, variant.sku, now]);
  return { merchant, store, product, variant, otherSize };
}

/** A buyer who found the product, sent a cart with two of it and gave an address: a review with Pay Now is open. */
async function reviewedBuyer(db: AppDatabase, shop: Awaited<ReturnType<typeof createShop>>, phone: string) {
  let sequence = 0;
  const send = (event: Record<string, unknown>) => {
    const id = `${phone}-${++sequence}`;
    const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: phone, ...event });
    return ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, assistantDialoguePolicyEnabled: true, metaCatalogId: "review-catalog", addressFlowId: "review-address-flow", logisticsProvider: mockLogisticsProvider, identityHashSecret: "checkout-review-test-secret" });
  };
  await send({ messageType: "text", body: "Canvas loafer" });
  const cart = await send({ messageType: "order", body: "catalog order", catalogOrder: { catalogId: "review-catalog", items: [{ retailerId: shop.variant.sku, quantity: 2 }] } });
  const flowToken = (cart.outboundMessage?.rawPayload as { interactive?: { flowToken?: string } } | undefined)?.interactive?.flowToken;
  assert.ok(flowToken, `no address step: ${cart.outboundMessage?.body}`);
  const staged = await send({ messageType: "interactive", body: "flow completed", flowResponse: { flow_type: "address", flow_token: flowToken, recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos" } });
  assert.equal(staged.session.state, "buyer_order_confirmation_pending");
  return {
    async review(): Promise<Review> {
      const row = await db.queryOne<{ id: string; payload_digest: string; displayed_summary: string; canonical_payload_json: string }>("SELECT * FROM pending_actions WHERE chat_session_id = $1 AND status = 'awaiting_confirmation'", [staged.session.id]);
      assert.ok(row);
      return { id: row.id, digest: row.payload_digest, summary: row.displayed_summary, payload: JSON.parse(row.canonical_payload_json) as PendingPlaceOrderPayload };
    },
    confirm: (review: Review) => send({ messageType: "interactive", body: `confirm_order:${review.id}:${review.digest}` }),
    /** What the chat itself believes about the open review. */
    async ready(): Promise<boolean | undefined> {
      const context: CommerceBuyerReadContext = { db, actorUserId: staged.session.userId, buyerCheckoutChatSessionId: staged.session.id, buyerPendingCheckoutChecked: false };
      await COMMERCE_BUYER_READ_RUNTIME.handlers.get_buyer_pending_checkout!({ context } as never);
      const fact = context.buyerPendingCheckoutContext?.fact;
      return fact?.state === "pending" ? fact.readyForConfirmation : undefined;
    },
  };
}

/** Rewrites an open review to what a server from before this change stores. */
async function asOlderServer(db: AppDatabase, review: Review): Promise<Review> {
  const payload = { ...review.payload, items: review.payload.items?.map(({ reviewed: _reviewed, ...rest }) => rest) };
  const json = JSON.stringify(payload);
  await db.execute("UPDATE pending_actions SET canonical_payload_json = $1, payload_digest = $2 WHERE id = $3", [json, sha256(json), review.id]);
  return { ...review, payload, digest: sha256(json) };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function count(db: AppDatabase, table: "orders" | "payments"): Promise<number> {
  return Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count);
}

async function withDb(run: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await run(db);
  } finally {
    await db.close();
  }
}
