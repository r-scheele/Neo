import "./support/block-network";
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
import type { PendingOrderChange, PendingPlaceOrderPayload } from "../src/shared/pending-actions";
import { mockLogisticsProvider, type LogisticsProvider } from "../src/shared/shipments";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { checkoutReviewBody, checkoutReviewChanges } from "../../../whatsapp/neo-commerce/src/checkout-review-message";
import { ingestWhatsAppWebhook, mockConversationPlanner, rankBuyerRecommendations } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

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

test("an option value that is not text is compared by what it holds", () => {
  const attributes = { colours: ["red", "blue"], fit: { b: 1, a: null } } as unknown as Record<string, string>;
  const listed = { ...item, reviewed: { ...item.reviewed, variantAttributes: attributes } };
  assert.deepEqual(reviewedItemChanges(listed, review, changed({}, { attributes: { fit: { a: null, b: 1 }, colours: ["red", "blue"] } as never }), REVIEWED_AT), []);
  assert.deepEqual(reviewedItemChanges(listed, review, changed({}, { attributes: { fit: { a: null, b: 1 }, colours: ["red", "green"] } as never }), REVIEWED_AT), ["option"]);
});

test("every review message fits WhatsApp and names every change, whatever the cart and the names", () => {
  for (const count of [1, 3, 10, 40]) for (const length of [5, 60, 400]) for (const prefixLength of [0, 160, 900]) for (const price of [4_500_000, 99_999_999_00]) {
    const payload = changedPayload(count, length, price);
    const prefix = "p".repeat(prefixLength);
    const name = `${count} items, names of ${length}, prefix of ${prefixLength}, price ${price}`;
    const body = checkoutReviewBody(payload, prefix || undefined);
    assert.ok(body.length <= 1024, `${name}: ${body.length}`);
    // In the words of the change, inside the order lines, or named as not shown.
    for (const [kind, words] of Object.entries({ price: /Old price|\(was |price \(/, total: /Old total|Total by bank transfer: .*\(was / , delivery: /Old delivery fee|delivery[,.]/, option: /Old option|option/, name: /Old name|name/, shop: /Old shop|shop/, description: /New description|description/, picture: /New picture|picture/ })) assert.match(body, words, `${name}: ${kind}`);
    assert.match(body, /tap Pay Now/, name);
    assert.ok(checkoutReviewBody({ ...payload, changes: undefined }, prefix || undefined).length <= 1024, `${name}, first review`);
  }
});

test("a cart says which item each change is about, and the shop once", () => {
  const body = checkoutReviewBody(changedPayload(2, 5, 4_500_000, ["price", "shop"]));
  assert.match(body, /1\. New name 1\nOld price: NGN 45,000\.00\nNew price: NGN 45,010\.00\n2\. /);
  assert.equal(body.match(/Old shop:/g)?.length, 1);
  assert.match(body, /Old total: .*\nNew total: /);
  const three = checkoutReviewBody(changedPayload(3, 45, 4_500_000));
  assert.match(three, /Item 3:\nOld option: /);
  assert.match(three, /not shown here: name \((?:all items|items? [\d-]+)\), shop, description \(all items\), picture \(all items\)\./);
  assert.doesNotMatch(three, /New picture|New description/);
  const crowded = checkoutReviewBody(changedPayload(10, 60, 4_500_000));
  assert.match(crowded, /\n10\. 1 × .*: NGN 45,010\.00 \(was 45,000\.00\)/);
  assert.match(crowded, /\d+ more changes not shown here: .*name \(all items\).*description \(all items\), picture \(all items\)\./);
});

test("old and new never read the same, however late they differ", () => {
  const leather = "Genuine leather with gold zip, two inner pockets, long strap and dust bag. Delivery nationwide, ask for more colours today. ";
  const long = { material: "Genuine Italian leather", colour: "Dark chocolate brown", fit: "Regular width", size: "42" };
  type Shown = { title?: string; name?: string; attributes?: Record<string, unknown>; description?: string; storeName?: string; service?: string; timing?: string };
  const cases: Array<[string, Shown, Shown, RegExp]> = [
    ["size after 80 characters", { attributes: long }, { attributes: { ...long, size: "43" } }, /\nOld option: size: 42\nNew option: size: 43\n/],
    ["only the name of the option", { name: "Black / 42", attributes: { size: "42" } }, { name: "Black / 43", attributes: { size: "42" } }, /\nOld option: Black \/ 42\nNew option: Black \/ 43\n/],
    ["option removed", { attributes: { size: "42", colour: "red" } }, { attributes: { size: "42" } }, /\nOld option: colour: red\nNew option: colour: not given\n/],
    ["option added", { attributes: {} }, { attributes: { colour: "red" } }, /\nOld option: colour: not given\nNew option: colour: red\n/],
    ["attributes cleared while the option keeps its name", { name: "42", attributes: { size: "42" } }, { name: "42", attributes: {} }, /\nOld option: size: 42\nNew option: size: not given\n/],
    ["a second change late in the description", { description: `Soft colour. ${leather}Returns within 7 days.` }, { description: `Soft color. ${leather}No returns.` }, /\nOld description: Soft colour\. .*… \(more changed\)\nNew description: Soft color\. .*… \(more changed\)\n/],
    ["one early change in a long description", { description: `Soft colour. ${leather}` }, { description: `Soft color. ${leather}` }, /\nOld description: Soft colour\. [^(]*…\nNew description: Soft color\. [^(]*…\n/],
    ["five options", { attributes: { a: "1", b: "1", c: "1", d: "1", e: "1" } }, { attributes: { a: "2", b: "2", c: "2", d: "2", e: "2" } }, /\nOld option: a: 1 · b: 1 · and 3 more\nNew option: a: 2 · b: 2 · and 3 more\n/],
    ["options that hold nothing", { attributes: { size: "42" } }, { attributes: null as never }, /\nOld option: size: 42\nNew option: size: not given\n/],
    ["a list that reads like the text", { attributes: { colours: ["red, blue"] } }, { attributes: { colours: ["red", "blue"] } }, /\nThe option changed in a part that is not shown here\.\n/],
    ["description after 120 characters", { description: `${leather}Brand new.` }, { description: `${leather}Used, one broken zip. No returns.` }, /\nOld description: …Brand new\.\nNew description: …Used, one broken zip\. No returns\.\n/],
    ["end of the description removed", { description: `${leather}No returns.` }, { description: leather }, /\nOld description: …today\. No returns\.\nNew description: …today\.\n/],
    ["only spaces in the description", { description: "Soft  leather" }, { description: "Soft leather" }, /\nThe description changed in a part that is not shown here\.\n/],
    ["an invisible character in the name", { title: "Loafer" }, { title: "Loa\u200Bfer" }, /\nThe name changed in a part that is not shown here\.\n/],
    ["name after 80 characters", { title: `${"Ladies office handbag ".repeat(5)}black` }, { title: `${"Ladies office handbag ".repeat(5)}brown` }, /\nOld name: …black\nNew name: …brown\n/],
    ["one long word", { title: `${"漢".repeat(90)}甲` }, { title: `${"漢".repeat(90)}乙` }, /\nOld name: …漢{20}甲\nNew name: …漢{20}乙\n/],
    ["emoji that share their first half", { title: `${"👜".repeat(60)}😀` }, { title: `${"👜".repeat(60)}😁` }, /\nOld name: …(?:👜)+😀\nNew name: …(?:👜)+😁\n/u],
    ["shop name that Neo does not show", { storeName: "WhatsApp Shop 1234" }, { storeName: "WhatsApp Shop 5678" }, /\nThe shop changed in a part that is not shown here\.\n/],
    ["delivery service", { service: `${"Standard ".repeat(9)}by bike` }, { service: `${"Standard ".repeat(9)}by van` }, /\nOld delivery service: …bike\nNew delivery service: …van\n/],
    ["delivery timing", { timing: `${"business days ".repeat(6)}2-4` }, { timing: `${"business days ".repeat(6)}5-9` }, /\nOld delivery timing: …2-4\nNew delivery timing: …5-9\n/],
  ];
  for (const [name, from, to, words] of cases) {
    const body = checkoutReviewBody(replaced([{ from, to }]));
    assert.match(body, words, `${name}\n${body}`);
    assert.ok(body.length <= 1024, name);
    assert.doesNotMatch(body, /\p{Surrogate}/u, name);
  }
});

test("a price says it is for each piece, and what is about the whole order says so in a cart", () => {
  const dearer = { from: {}, to: { price: 4_600_000 } };
  const three = checkoutReviewBody(replaced([{ ...dearer, quantity: 3 }], 300_000));
  assert.match(three, /Old price: NGN 45,000\.00 each\nNew price: NGN 46,000\.00 each\nOld delivery fee/);
  assert.match(three, /3 × Loafer: NGN 138,000\.00/);
  assert.match(checkoutReviewBody(replaced([dearer])), /New price: NGN 46,000\.00\n/);
  assert.match(checkoutReviewBody(replaced([dearer, dearer], 300_000)), /2\. Loafer\nOld price: .*\nNew price: .*\nWhole order:\nOld delivery fee: .*\nNew delivery fee: .*\nOld total: /);
  const wide = { from: { description: "Leather ".repeat(30) }, to: { description: "Plastic ".repeat(30), price: 4_600_000 } };
  assert.match(checkoutReviewBody(replaced([wide, wide], 300_000)), /Item 2:\nOld description: .*\nNew description: .*\nWhole order:\nOld delivery fee: /);
});

test("a shortened review keeps the whole address and the delivery service while they fit", () => {
  const address = `Flat 12, Block C, Harmony Gardens Estate, ${"behind the filling station, ".repeat(16)}second gate`;
  const kept = checkoutReviewBody({ ...replaced([{ from: {}, to: { price: 4_600_000 } }]), stagedAddress: { recipientName: "Oluwaseun Adebayo-Williams", line1: address, city: "Lekki Phase 1", state: "Lagos" } as PendingPlaceOrderPayload["stagedAddress"] });
  assert.match(kept, /^Your checkout changed/);
  assert.ok(kept.includes(`\nTo: Oluwaseun Adebayo-Williams, ${address}, Lekki Phase 1, Lagos\n`), kept);
  assert.match(kept, /\nDelivery: Standard delivery · 2-4 business days, NGN 2,500\.00\n/);
  const cut = checkoutReviewBody({ ...replaced([{ from: {}, to: { price: 4_600_000 } }]), stagedAddress: { recipientName: "Ada", line1: address.repeat(3), city: "Lekki Phase 1", state: "Lagos" } as PendingPlaceOrderPayload["stagedAddress"] });
  assert.match(cut, /\nDelivery: Standard delivery · .*\nTo: Ada, Flat 12, .*…\n/);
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
      ["description", () => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, title: "Canvas Sandal", description: "Plastic" }), /New description: Plastic/],
      ["picture", () => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, title: "Canvas Sandal", description: "Plastic", images: ["https://img.example/two.jpg"] }), /New picture: https:\/\/img\.example\/two\.jpg/],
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
    assert.match(again.outboundMessage?.body ?? "", /Old price: NGN 45,000\.00 each\nNew price: NGN 46,000\.00 each/);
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
    const told = await descriptionChanged.confirm(second);
    assert.equal(told.session.state, "buyer_order_reconfirmation_required");
    assert.match(told.outboundMessage?.body ?? "", /The product details were updated since your last review\./);

    const shopRenamed = await reviewedBuyer(db, shop, "+2348020000024");
    const third = await asOlderServer(db, await shopRenamed.review());
    await db.execute("UPDATE stores SET name = 'Other Shoes', updated_at = $1 WHERE id = $2", [new Date().toISOString(), shop.store.id]);
    assert.equal(await shopRenamed.ready(), false);
    const renamed = await shopRenamed.confirm(third);
    assert.equal(renamed.session.state, "buyer_order_reconfirmation_required");
    assert.match(renamed.outboundMessage?.body ?? "", /The shop details were updated since your last review\./);
    assert.equal(await count(db, "orders"), 1);
  });
});

test("a cart of ten with every detail changed: the message arrives, and no Pay Now button comes without the changes", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db, 40, 10);
    const buyer = await reviewedBuyer(db, shop, "+2348020000051");
    const first = await buyer.review();
    const now = new Date().toISOString();
    await db.execute("UPDATE products SET title = title || ' now with a very long new name for the season', description = 'Plastic, not leather', images_json = '[\"https://img.example/two.jpg\"]', updated_at = $1 WHERE store_id = $2", [now, shop.store.id]);
    await db.execute("UPDATE product_variants SET price = price + 100000, name = 'Brown / 43', attributes_json = '{\"size\":\"43\"}', updated_at = $1 WHERE product_id IN (SELECT id FROM products WHERE store_id = $2)", [now, shop.store.id]);
    await db.execute("UPDATE stores SET name = 'Other Shoes', updated_at = $1 WHERE id = $2", [now, shop.store.id]);
    const told = (body: string, name: string) => {
      assert.ok(body.length <= 1024, `${name}: ${body.length}`);
      assert.match(body, /10\. 2 × .*\(was 90,000\.00\)/, name);
      assert.match(body, /Total by bank transfer: .*\(was /, name);
      for (const word of [/option/i, /name/i, /shop/i, /description/i, /picture/i]) assert.match(body, word, name);
    };
    const again = await buyer.confirm(first);
    assert.equal(again.order, undefined);
    told(again.outboundMessage?.body ?? "", "asked again");

    // WhatsApp refused that message for good: the buyer still has only the old button, or writes.
    for (const [name, reply] of [["old button", await buyer.confirm(first)], ["free text", await buyer.say("yes")]] as const) {
      assert.equal(reply.order, undefined, name);
      assert.match(JSON.stringify(reply.outboundMessage?.rawPayload), /confirm_order:/, name);
      told(reply.outboundMessage?.body ?? "", name);
    }
    assert.equal(await count(db, "orders"), 0);
    const stored = await db.queryOne<{ displayed_summary: string }>("SELECT displayed_summary FROM pending_actions WHERE id = $1", [(await buyer.review()).id]);
    assert.equal(stored?.displayed_summary, again.outboundMessage?.body);
  });
});

test("a shop or seller suspended while the courier answers gets no order, and the buyer is sent elsewhere", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const stops = ["UPDATE stores SET status = 'suspended' WHERE id = $1", "UPDATE merchants SET verification_status = 'suspended' WHERE id = (SELECT merchant_id FROM stores WHERE id = $1)"];
    for (const [index, stop] of stops.entries()) {
      const buyer = await reviewedBuyer(db, shop, `+234802000006${index}`);
      const agreed = await buyer.review();
      const reply = await buyer.confirm(agreed, async () => { await db.execute(stop, [shop.store.id]); });
      assert.equal(reply.order, undefined, stop);
      assert.match(reply.outboundMessage?.body ?? "", /not selling on Neo right now\. Nothing was created\. Please choose a product from another shop\./, stop);
      await db.execute("UPDATE stores SET status = 'active' WHERE id = $1", [shop.store.id]);
      await db.execute("UPDATE merchants SET verification_status = 'unverified' WHERE id = $1", [shop.merchant.id]);
    }
    assert.deepEqual([await count(db, "orders"), (await getProductVariant(db, shop.variant.id)).reservedQuantity], [0, 0]);
  });
});

test("whatever a seller saves while Pay Now is handled is told, or asked again: never only recorded", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const details = { title: "Canvas Loafer", description: "Soft leather", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 };
    const save = (changes: Partial<typeof details>) => updateProductForStore(db, shop.store.id, shop.product.id, { ...details, ...changes });
    const rename = (name: string) => db.execute("UPDATE stores SET name = $1, updated_at = $2 WHERE id = $3", [name, new Date().toISOString(), shop.store.id]);
    const moments: Array<[string, boolean, "courier" | "last check", () => Promise<unknown>, RegExp]> = [
      ["description", false, "last check", () => save({ title: "Canvas Sandal", description: "Plastic, no returns" }), /Old description: Soft leather\nNew description: Plastic, no returns/],
      ["second name", false, "last check", () => save({ title: "Canvas Slipper" }), /Old name: Canvas Loafer\nNew name: Canvas Slipper\n[^]*2 × Canvas Slipper/],
      ["picture", false, "last check", () => save({ title: "Canvas Sandal", images: ["https://img.example/two.jpg"] }), /New picture: https:\/\/img\.example\/two\.jpg/],
      ["shop name", false, "last check", () => rename("Other Shoes"), /Old shop: Review Shoes \(not verified\)\nNew shop: Other Shoes \(not verified\)/],
      ["shop name, older review", true, "last check", () => rename("Other Shoes"), /The shop details were updated since your last review\./],
      ["price", false, "courier", () => updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "S", name: "Black / 42", attributes: { size: "42" }, price: 4_700_000 }), /New price: NGN 47,000\.00 each\n[^]*New total: NGN 96,500\.00[^]*2 × Canvas Sandal: NGN 94,000\.00[^]*Total: NGN 96,500\.00/],
    ];
    for (const [index, [name, older, moment, change, words]] of moments.entries()) {
      const buyer = await reviewedBuyer(db, shop, `+234802000008${index}`);
      const agreed = older ? await asOlderServer(db, await buyer.review()) : await buyer.review();
      await save({ title: "Canvas Sandal" });
      const reply = moment === "courier"
        ? await buyer.confirm(agreed, async () => { await change(); })
        : await buyer.confirm(agreed, async () => { buyer.after(SHOP_READ, change); });
      assert.equal(reply.session.state, "buyer_order_reconfirmation_required", name);
      assert.match(reply.outboundMessage?.body ?? "", words, name);
      const next = await buyer.review();
      const [recorded] = next.payload.items!;
      const current = (await publishedCatalogueVariant(db, shop.variant.id))!;
      assert.deepEqual([recorded!.productTitle, recorded!.unitPrice, recorded!.reviewed?.description, recorded!.reviewed?.storeName], [current.product.title, current.variant.price, current.product.description, current.storeName], name);
      assert.equal(await buyer.ready(), true, name);
      await save({});
      await rename("Review Shoes");
      await updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "S", name: "Black / 42", attributes: { size: "42" }, price: 4_500_000 });
    }
    assert.equal(await count(db, "orders"), 0);
  });
});

test("what a seller saves after the last read is not in the new review, and is asked about next", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const buyer = await reviewedBuyer(db, shop, "+2348020000086");
    const agreed = await buyer.review();
    const soldOut = await reviewedBuyer(db, shop, "+2348020000087");
    const last = await soldOut.review();
    const details = { title: "Canvas Sandal", description: "Soft leather", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 };
    await updateProductForStore(db, shop.store.id, shop.product.id, details);
    const saveMore = async () => {
      await updateProductForStore(db, shop.store.id, shop.product.id, { ...details, description: "Plastic" });
      // Refused where Pay Now holds the price until it is done.
      await db.transaction(async (transaction) => {
        await transaction.execute("SET LOCAL lock_timeout = '200ms'");
        await transaction.execute("UPDATE product_variants SET price = 4700000 WHERE id = $1", [shop.variant.id]);
      }).catch(() => undefined);
    };
    const reply = await buyer.confirm(agreed, async () => { buyer.after(SHOP_READ, () => buyer.after(PRODUCT_READ, saveMore)); });
    const body = reply.outboundMessage?.body ?? "";
    assert.match(body, /Old name: Canvas Loafer\nNew name: Canvas Sandal\n/);
    assert.match(body, /2 × Canvas Sandal: NGN 90,000\.00/);
    assert.doesNotMatch(body, /description|New price|New total/);
    const next = await buyer.review();
    assert.deepEqual([next.payload.items?.[0]?.unitPrice, next.payload.items?.[0]?.reviewed?.description, next.payload.total], [4_500_000, "Soft leather", 9_250_000]);
    assert.match((await buyer.confirm(next)).outboundMessage?.body ?? "", /Old description: Soft leather\nNew description: Plastic/);

    const refused = await soldOut.confirm(last, async () => { await setVariantStockForStore(db, shop.store.id, shop.variant.id, { quantityAvailable: 1, reason: "count" }); });
    assert.match(refused.outboundMessage?.body ?? "", /no longer available\. Nothing was created/);
    assert.equal(await count(db, "orders"), 0);
  });
});

test("a buyer of a suspended shop gets an answer when the courier fails, and is never sent back to that shop", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    const buyer = await reviewedBuyer(db, shop, "+2348020000091");
    const agreed = await buyer.review();
    await db.execute("UPDATE stores SET status = 'suspended' WHERE id = $1", [shop.store.id]);
    const chat = await buyer.say("yes");
    assert.equal(chat.outboundMessage?.body, "That saved checkout was stopped because the shop is not selling on Neo right now. I have not created an order or payment. Please choose a product from another shop.");
    const reply = await buyer.confirm(agreed, async () => { throw new Error("courier down"); });
    assert.match(reply.outboundMessage?.body ?? "", /not selling on Neo right now\. Nothing was created\. Please choose a product from another shop\./);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [agreed.id]))?.status, "invalidated");

    await db.execute("UPDATE stores SET status = 'active' WHERE id = $1", [shop.store.id]);
    const other = await reviewedBuyer(db, shop, "+2348020000092");
    await updateProductVariantForStore(db, shop.store.id, shop.variant.id, { sku: "S", name: "Black / 42", attributes: { size: "42" }, price: 4_600_000 });
    assert.match((await other.say("yes")).outboundMessage?.body ?? "", /no longer current .* Send a current catalogue cart again/);
    assert.equal(await count(db, "orders"), 0);
  });
});

test("an option stored as a list does not ask again for ever", async () => {
  await withDb(async (db) => {
    const shop = await createShop(db);
    await db.execute("UPDATE product_variants SET attributes_json = '{\"size\":\"42\",\"colours\":[\"red\",\"blue\"]}' WHERE id = $1", [shop.variant.id]);
    const buyer = await reviewedBuyer(db, shop, "+2348020000071");
    assert.ok((await buyer.confirm(await buyer.review())).order);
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

const SHOP_READ = "AS stopped";
const PRODUCT_READ = "AS variant_attributes_json";

type Review = { id: string; digest: string; summary: string; payload: PendingPlaceOrderPayload };

async function createShop(db: AppDatabase, stock = 40, items = 1) {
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
  const cart = [variant];
  for (let index = 1; index < items; index += 1) {
    const more = await createProduct(db, { storeId: store.id, title: `Canvas Loafer number ${index + 1} for the office and the weekend`, description: "Soft leather", category: "fashion", images: ["https://img.example/one.jpg"], basePrice: 4_500_000 });
    const size = await createProductVariant(db, { productId: more.id, sku: `REVIEW-42-${index}`, name: "Black / 42", attributes: { size: "42" }, price: 4_500_000, initialStock: stock });
    await publishProduct(db, more.id);
    await db.execute("INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'review-catalog', $2, 'f', 'synced', $3, $3, $3)", [size.id, size.sku, now]);
    cart.push(size);
  }
  return { merchant, store, product, variant, otherSize, cart };
}

/** A buyer who found the product, sent a cart with two of it and gave an address: a review with Pay Now is open. */
async function reviewedBuyer(db: AppDatabase, shop: Awaited<ReturnType<typeof createShop>>, phone: string) {
  let sequence = 0;
  let whileQuoting: (() => Promise<void>) | undefined;
  let next: { read: string; change: () => unknown } | undefined;
  const watched = afterEachRead(db, async (sql) => {
    if (!next || !sql.includes(next.read)) return;
    const { change } = next;
    next = undefined;
    await change();
  });
  const logisticsProvider: LogisticsProvider = { ...mockLogisticsProvider, async quoteShipment(input) { await whileQuoting?.(); return await mockLogisticsProvider.quoteShipment(input); } };
  const send = (event: Record<string, unknown>) => {
    const id = `${phone}-${++sequence}`;
    const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: phone, ...event });
    return ingestWhatsAppWebhook(watched, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, assistantDialoguePolicyEnabled: true, metaCatalogId: "review-catalog", addressFlowId: "review-address-flow", logisticsProvider, identityHashSecret: "checkout-review-test-secret" });
  };
  await send({ messageType: "text", body: "Canvas loafer" });
  if (shop.cart.length > 1) {
    // The chat lists three products at most; other ways to a review allow more.
    const offered = [];
    for (const variant of shop.cart) offered.push(rankBuyerRecommendations([(await publishedCatalogueVariant(db, variant.id))!])[0]);
    const chat = await db.queryOne<{ id: string; metadata_json: string }>("SELECT id, metadata_json FROM chat_sessions WHERE phone_number = $1", [phone]);
    const metadata = JSON.parse(chat!.metadata_json) as { buyerDiscovery: { recommendations: unknown[] } };
    metadata.buyerDiscovery.recommendations = offered;
    await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2", [JSON.stringify(metadata), chat!.id]);
  }
  const cart = await send({ messageType: "order", body: "catalog order", catalogOrder: { catalogId: "review-catalog", items: shop.cart.map((variant) => ({ retailerId: variant.sku, quantity: 2 })) } });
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
    async confirm(review: Review, duringQuote?: () => Promise<void>) {
      whileQuoting = duringQuote;
      try { return await send({ messageType: "interactive", body: `confirm_order:${review.id}:${review.digest}` }); } finally { whileQuoting = undefined; }
    },
    /** Runs once, right after Neo reads that next. */
    after(read: string, change: () => unknown) { next = { read, change }; },
    say: (body: string) => send({ messageType: "text", body }),
    /** What the chat itself believes about the open review. */
    async ready(): Promise<boolean | undefined> {
      const context: CommerceBuyerReadContext = { db, actorUserId: staged.session.userId, buyerCheckoutChatSessionId: staged.session.id, buyerPendingCheckoutChecked: false };
      await COMMERCE_BUYER_READ_RUNTIME.handlers.get_buyer_pending_checkout!({ context } as never);
      const fact = context.buyerPendingCheckoutContext?.fact;
      return fact?.state === "pending" ? fact.readyForConfirmation : undefined;
    },
  };
}

/** The same database, with something happening after a read inside it. */
function afterEachRead(db: AppDatabase, then: (sql: string) => Promise<void>): AppDatabase {
  return new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "transaction") return (run: (transaction: AppDatabase) => Promise<unknown>, ...rest: unknown[]) => value.call(target, (transaction: AppDatabase) => run(afterEachRead(transaction, then)), ...rest);
      if (key === "queryOne") return async (sql: string, ...rest: unknown[]) => { const row: unknown = await value.call(target, sql, ...rest); await then(sql); return row; };
      return value.bind(target);
    },
  });
}

/** A review that replaced one with other details, made the way Pay Now makes it. */
function replaced(items: Array<{ quantity?: number; from: Record<string, unknown>; to: Record<string, unknown> }>, fee = 250_000): PendingPlaceOrderPayload {
  type Shown = { title: string; name: string; attributes: Record<string, string>; description: string; storeName: string; price: number; service: string; timing: string };
  const pairs = items.map(({ quantity = 1, from, to }) => {
    const old = { title: "Loafer", name: "42", attributes: {}, description: "Leather", storeName: "Ada", price: 4_500_000, service: "Standard delivery", timing: "2-4 business days", ...from } as Shown;
    const now = { ...old, ...to } as Shown;
    const before = { ...item, quantity, productTitle: old.title, unitPrice: old.price, reviewed: { ...item.reviewed, variantName: old.name, variantAttributes: old.attributes, description: old.description, storeName: old.storeName } };
    const current = changed({ title: now.title, description: now.description }, { name: now.name, attributes: now.attributes, price: now.price }, { storeName: now.storeName });
    return { old, now, before, current, changes: reviewedItemChanges(before, review, current, REVIEWED_AT) };
  });
  const quote = (shown: Shown, amount: number) => ({ provider: "mock", service: shown.service, fee: amount, currency: "NGN", promisedDeliveryWindow: shown.timing, pickupAddressId: "a", expiresAt: REVIEWED_AT }) as unknown as PendingPlaceOrderPayload["deliveryQuote"];
  const sum = (price: (pair: (typeof pairs)[number]) => number) => pairs.reduce((total, pair) => total + price(pair) * pair.before.quantity, 0);
  const deliveryQuote = quote(pairs[0]!.now, fee);
  const subtotal = sum((pair) => pair.now.price);
  const before = { items: pairs.map((pair) => pair.before), deliveryQuote: quote(pairs[0]!.old, 250_000), total: sum((pair) => pair.old.price) + 250_000 } as unknown as PendingPlaceOrderPayload;
  return {
    ...before, deliveryQuote, deliveryFee: fee, subtotal, total: subtotal + fee, expiresAt: REVIEWED_AT,
    items: pairs.map((pair) => ({ ...pair.before, productTitle: pair.now.title, unitPrice: pair.now.price })),
    changes: checkoutReviewChanges({ before, items: pairs, shopEdited: false, quote: deliveryQuote, total: subtotal + fee, pictureUrl: (stored) => stored }),
    stagedAddress: { recipientName: "Ada Buyer", phoneNumber: "+2348020000001", line1: "1 Buyer Street", city: "Lekki", state: "Lagos", country: "NG" },
  } as unknown as PendingPlaceOrderPayload;
}

/** A review that replaced one where every named detail of every item was different. */
function changedPayload(items: number, nameLength: number, price: number, only?: ReviewedItemChange[]): PendingPlaceOrderPayload {
  const kinds: ReviewedItemChange[] = only ?? ["price", "name", "option", "description", "picture", "shop"];
  const long = (index: number, text: string) => `${text} ${index + 1} ${"wide ".repeat(100)}`.slice(0, Math.max(nameLength, text.length + 3)).trim();
  const quote = { provider: "mock", service: "Standard delivery", fee: 250_000, currency: "NGN", promisedDeliveryWindow: "2-4 business days", pickupAddressId: "a", expiresAt: REVIEWED_AT } as unknown as PendingPlaceOrderPayload["deliveryQuote"];
  const list = Array.from({ length: items }, (_, index) => ({ ...item, quantity: 1, productTitle: long(index, "Name"), unitPrice: price }));
  const before = { items: list, deliveryQuote: quote, total: price * items + 250_000 } as unknown as PendingPlaceOrderPayload;
  const total = (price + 1000) * items + 350_000;
  const current = list.map((_, index) => changed({ title: long(index, "New name"), description: long(index, "Plastic"), images: [`https://img.example/${"x".repeat(100)}.jpg`] }, { price: price + 1000, name: long(index, "43"), attributes: { size: "43" } }, { storeName: long(0, "Bola") }));
  const changes: PendingOrderChange[] = checkoutReviewChanges({ before, items: list.map((entry, index) => ({ before: entry, current: current[index]!, changes: kinds })), shopEdited: false, quote: { ...quote, fee: 350_000 }, total, pictureUrl: (stored) => stored });
  return {
    ...before, deliveryQuote: { ...quote, fee: 350_000 }, deliveryFee: 350_000, subtotal: (price + 1000) * items, total, expiresAt: REVIEWED_AT, changes,
    items: list.map((entry, index) => ({ ...entry, productTitle: current[index]!.product.title, unitPrice: price + 1000 })),
    stagedAddress: { recipientName: long(0, "Ada Buyer"), phoneNumber: "+2348020000001", line1: long(0, "1 Buyer Street"), city: "Lekki", state: "Lagos", country: "NG" },
  } as unknown as PendingPlaceOrderPayload;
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
