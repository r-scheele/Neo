import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import {
  adjustInventory,
  applyProductTitlePriceRepairs,
  catalogueCategoryName,
  catalogueOverview,
  createProduct,
  createProductVariant,
  dispatchReservedInventory,
  getProduct,
  getProductVariant,
  getPublicProductPage,
  hideProduct,
  inventoryLedgerForVariant,
  publishProductForStore,
  publishProduct,
  productTitlePriceRepairs,
  releaseReservedInventory,
  reserveInventory,
  searchPublishedProducts,
  sellerCatalogueForStore,
  setVariantStockForStore,
  updateProductForStore,
  updateProductVariantForStore,
} from "../src/commerce/catalog";
import { auditLogsForEntity } from "../src/shared/audit";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

test("creates and publishes a product with initial inventory", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Lagos Glow Wig",
      category: "beauty",
      basePrice: 18_500_00,
      images: ["https://cdn.example/wig.jpg"],
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "WIG-BLK-001",
      name: "Black",
      attributes: { color: "black" },
      price: 18_500_00,
      initialStock: 5,
      actorId: "seller-1",
    });
    const published = await publishProduct(db, product.id);
    const ledger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(product.status, "draft");
    assert.equal(published.status, "published");
    assert.equal(variant.availableForSale, 5);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]?.type, "initial_stock");
    assert.equal(ledger[0]?.quantity_delta, 5);
  });
});

test("blocks publishing without in-stock active variants", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Sold Out Bag",
      category: "fashion",
      basePrice: 12_000_00,
    });
    await createProductVariant(db, {
      productId: product.id,
      sku: "BAG-001",
      name: "Default",
      price: 12_000_00,
      initialStock: 0,
    });

    await assert.rejects(async () => await publishProduct(db, product.id), /in-stock variant/);
  });
});

test("reserves and releases stock only for published products", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Ankara Dress",
      category: "fashion",
      basePrice: 25_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "ANK-S",
      name: "Small",
      price: 25_000_00,
      initialStock: 3,
    });

    await assert.rejects(async () => await reserveInventory(db, variant.id, 1), /published products/);

    await publishProduct(db, product.id);
    const reserved = await reserveInventory(db, variant.id, 2, "order-1");
    const released = await releaseReservedInventory(db, variant.id, 1, "order-1");
    const ledger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(reserved.reservedQuantity, 2);
    assert.equal(reserved.availableForSale, 1);
    assert.equal(released.reservedQuantity, 1);
    assert.equal(released.availableForSale, 2);
    assert.deepEqual(
      ledger.map((entry) => [entry.type, entry.quantity_delta]),
      [
        ["initial_stock", 3],
        ["order_reserved", 2],
        ["order_cancelled", -1],
      ],
    );
  });
});

test("prevents overselling and stock reductions below reserved quantity", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Bluetooth Speaker",
      category: "gadgets",
      basePrice: 35_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "SPK-001",
      name: "Default",
      price: 35_000_00,
      initialStock: 2,
    });

    await publishProduct(db, product.id);
    await reserveInventory(db, variant.id, 2);

    await assert.rejects(async () => await reserveInventory(db, variant.id, 1), /Insufficient stock/);
    await assert.rejects(async () => await adjustInventory(db, variant.id, { quantityDelta: -1, reason: "bad count" }), /reserved quantity/);
  });
});

test("dispatching reserved stock updates variant and product out-of-stock state", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Skincare Set",
      category: "beauty",
      basePrice: 42_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "SKIN-SET-001",
      name: "Default",
      price: 42_000_00,
      initialStock: 1,
    });

    await publishProduct(db, product.id);
    await reserveInventory(db, variant.id, 1, "order-1");
    const dispatched = await dispatchReservedInventory(db, variant.id, 1, "order-1");
    const updatedProduct = await getProduct(db, product.id);
    const updatedVariant = await getProductVariant(db, variant.id);
    const ledger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(dispatched.quantityAvailable, 0);
    assert.equal(dispatched.reservedQuantity, 0);
    assert.equal(updatedVariant.status, "out_of_stock");
    assert.equal(updatedProduct.status, "out_of_stock");
    assert.equal(ledger.at(-1)?.type, "dispatched");
    assert.equal(ledger.at(-1)?.quantity_delta, -1);
  });
});

test("can hide a published product", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Office Chair",
      category: "home",
      basePrice: 55_000_00,
    });
    await createProductVariant(db, {
      productId: product.id,
      sku: "CHAIR-001",
      name: "Default",
      price: 55_000_00,
      initialStock: 4,
    });

    await publishProduct(db, product.id);
    assert.equal((await hideProduct(db, product.id)).status, "hidden");
  });
});

test("searches only published in-stock products", async () => {
  await withCatalogue(async (db, storeId) => {
    await createAndPublish(db, storeId, "Lagos Glow Wig", "beauty", 18_500_00, 5);
    const hidden = await createAndPublish(db, storeId, "Hidden Wig", "beauty", 20_000_00, 4);
    await hideProduct(db, hidden.id);
    const soldOut = await createProduct(db, {
      storeId,
      title: "Sold Out Wig",
      category: "beauty",
      basePrice: 15_000_00,
      status: "published",
    });
    await createProductVariant(db, {
      productId: soldOut.id,
      sku: `SOLD-${soldOut.id.slice(0, 8)}`,
      name: "Default",
      price: 15_000_00,
      initialStock: 0,
    });
    await createAndPublish(db, storeId, "Ankara Dress", "fashion", 25_000_00, 3);

    const results = await searchPublishedProducts(db, "Show me affordable wigs", 3);

    assert.equal(results.length, 1);
    assert.equal(results[0]?.product.title, "Lagos Glow Wig");
    assert.equal(results[0]?.availableForSale, 5);
  });
});

test("the catalogue overview counts only sellable products per category and shows each at its lowest live price", async () => {
  await withCatalogue(async (db, storeId) => {
    assert.deepEqual(await catalogueOverview(db), { productCount: 0, categories: [], highlights: [] });

    await createAndPublish(db, storeId, "Lagos Glow Wig", "beauty", 18_500_00, 5);
    await createAndPublish(db, storeId, "Shea Butter", "Beauty", 4_000_00, 9);
    const dress = await createAndPublish(db, storeId, "Ankara Dress", "fashion", 25_000_00, 3);
    // A cheaper second variant sets the price the overview shows; a sold-out cheaper one does not.
    await createProductVariant(db, { productId: dress.id, sku: `DRESS-S-${dress.id.slice(0, 8)}`, name: "Small", price: 22_000_00, initialStock: 2 });
    await createProductVariant(db, { productId: dress.id, sku: `DRESS-XS-${dress.id.slice(0, 8)}`, name: "Extra small", price: 9_000_00, initialStock: 0 });
    await createAndPublish(db, storeId, "Power Bank", "home_electronics", 12_000_00, 1);
    const hidden = await createAndPublish(db, storeId, "Hidden Wig", "beauty", 20_000_00, 4);
    await hideProduct(db, hidden.id);
    const soldOut = await createProduct(db, { storeId, title: "Sold Out Bag", category: "bags", basePrice: 15_000_00, status: "published" });
    await createProductVariant(db, { productId: soldOut.id, sku: `SOLD-${soldOut.id.slice(0, 8)}`, name: "Default", price: 15_000_00, initialStock: 0 });

    const overview = await catalogueOverview(db, { highlightLimit: 4 });
    assert.equal(overview.productCount, 4);
    // Categories differing only in case or separators are one category; hidden and sold-out products are not counted.
    assert.deepEqual(overview.categories, [
      { name: "Beauty", productCount: 2 },
      { name: "Fashion", productCount: 1 },
      { name: "Home electronics", productCount: 1 },
    ]);
    // Highlights take the cheapest of each category before a second from any one category.
    assert.deepEqual(overview.highlights.map((item) => [item.product.title, catalogueCategoryName(item.product.category), item.variant.price, item.storeName]), [
      ["Shea Butter", "Beauty", 4_000_00, "Ada Store"],
      ["Ankara Dress", "Fashion", 22_000_00, "Ada Store"],
      ["Power Bank", "Home electronics", 12_000_00, "Ada Store"],
      ["Lagos Glow Wig", "Beauty", 18_500_00, "Ada Store"],
    ]);
    // The highlighted dress is its cheapest sellable variant, so selecting it lands on a variant that can be bought.
    assert.equal(overview.highlights[1]?.variant.name, "Small");
    assert.equal((await catalogueOverview(db, { highlightLimit: 2 })).highlights.length, 2);
    assert.equal((await catalogueOverview(db)).highlights.length, 3);
  });
});

test("search and the overview offer the same option as the web page when prices tie", async () => {
  await withCatalogue(async (db, storeId) => {
    const gown = await createProduct(db, { storeId, title: "Ankara Gown", category: "fashion", basePrice: 10_000_00 });
    const options = [];
    for (const size of ["small", "medium"]) options.push(await createProductVariant(db, { productId: gown.id, sku: `GOWN-${size}`, name: size, attributes: { size }, price: 10_000_00, initialStock: 9 }));
    // The option added first has the higher id and the lower stock, so neither can be what picks it.
    const [later, first] = options.sort((a, b) => a.id.localeCompare(b.id));
    await db.execute("UPDATE product_variants SET created_at = '2026-07-01T10:00:00.000Z', quantity_available = 2 WHERE id = $1", [first!.id]);
    await publishProduct(db, gown.id);
    await createAndPublish(db, storeId, "Ankara Skirt", "fashion", 10_000_00, 5);
    const slug = (await db.queryOne<{ slug: string }>("SELECT slug FROM stores WHERE id = $1", [storeId]))!.slug;
    const found = async (query: string) => (await searchPublishedProducts(db, query)).map((result) => [result.product.title, result.variant.name]);

    assert.equal((await getPublicProductPage(db, slug, gown.id))?.selected.variant.id, first!.id);
    // The product keeps its place in the results, which its best-stocked option still decides.
    assert.deepEqual(await found("ankara"), [["Ankara Gown", first!.name], ["Ankara Skirt", "Default"]]);
    assert.equal((await catalogueOverview(db)).highlights.find((item) => item.product.id === gown.id)?.variant.id, first!.id);
    // A size the buyer names, or a lower price, still wins over the option added first.
    assert.deepEqual(await found(`ankara gown size ${later!.name}`), [["Ankara Gown", later!.name]]);
    await db.execute("UPDATE product_variants SET price = 900000 WHERE id = $1", [later!.id]);
    assert.equal((await found("ankara gown"))[0]?.[1], later!.name);
    assert.equal((await catalogueOverview(db)).highlights.find((item) => item.product.id === gown.id)?.variant.id, later!.id);
  });
});

test("catalogue title repair only removes a trailing price that matches the product price", async () => {
  await withCatalogue(async (db, storeId) => {
    const malformed = await createAndPublish(db, storeId, "Round Pillow Case #25,000", "home", 25_000_00, 4);
    await createAndPublish(db, storeId, "Quran 20,000", "books", 20_000_00, 2);
    await createAndPublish(db, storeId, "Golden 5L Vegetable Oil", "groceries", 18_500_00, 3);
    await createAndPublish(db, storeId, "Collector Plate #12", "home", 9_000_00, 2);

    const repairs = await productTitlePriceRepairs(db);
    assert.deepEqual(repairs.map((repair) => ({ current: repair.currentTitle, next: repair.repairedTitle })), [
      { current: "Round Pillow Case #25,000", next: "Round Pillow Case" },
    ]);

    await applyProductTitlePriceRepairs(db, repairs, { actorType: "system", actorId: "test-repair" });
    assert.equal((await getProduct(db, malformed.id)).title, "Round Pillow Case");
    assert.equal((await auditLogsForEntity(db, "product", malformed.id)).at(-1)?.action, "product.title_price_suffix_repaired");
    assert.equal((await productTitlePriceRepairs(db)).length, 0);
  });
});

test("search filters by buyer attributes and ranks delivery/location terms", async () => {
  await withCatalogue(async (db, storeId) => {
    await createAndPublish(db, storeId, "Unverified Black Sneaker", "fashion", 60_000_00, 4, {
      attributes: { color: "black", size: "42" },
      variantName: "Black size 42",
    });

    const owner = await createUser(db, {
      phoneNumber: "+2348099990000",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Verified Kicks",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      verificationStatus: "verified",
    });
    const verifiedStore = await createStore(db, {
      merchantId: merchant.id,
      name: "Verified Kicks",
      slug: `verified-kicks-${Math.random().toString(36).slice(2)}`,
      description: "Lagos delivery available.",
    });

    await createAndPublish(db, verifiedStore.id, "Neo Runner Sneaker", "fashion", 75_000_00, 5, {
      attributes: { color: "black", size: "42" },
      description: "Black leather sneakers with tomorrow delivery in Lagos.",
      variantName: "Black size 42",
    });
    await createAndPublish(db, verifiedStore.id, "Slow Black Sneaker", "fashion", 70_000_00, 5, {
      attributes: { color: "black", size: "42" },
      description: "Black sneakers with standard dispatch.",
      variantName: "Black size 42",
    });
    await createAndPublish(db, verifiedStore.id, "Wrong Size Black Sneaker", "fashion", 65_000_00, 5, {
      attributes: { color: "black", size: "41" },
      variantName: "Black size 41",
    });
    await createAndPublish(db, verifiedStore.id, "Brown Runner Sneaker", "fashion", 65_000_00, 5, {
      attributes: { color: "brown", size: "42" },
      variantName: "Brown size 42",
    });
    await createAndPublish(db, verifiedStore.id, "Premium Black Sneaker", "fashion", 95_000_00, 5, {
      attributes: { color: "black", size: "42" },
      variantName: "Black size 42",
    });

    const strict = await searchPublishedProducts(db, "I need black sneakers size 42 budget around ₦80,000 from a verified seller", 5);
    const delivery = await searchPublishedProducts(db, "I need black sneakers size 42 under ₦80,000 from a verified seller with delivery tomorrow in Lagos", 5);

    assert.deepEqual(
      strict.map((result) => result.product.title),
      ["Slow Black Sneaker", "Neo Runner Sneaker"],
    );
    assert.equal(delivery[0]?.product.title, "Neo Runner Sneaker");
  });
});

test("search accepts a colour stated in a conversational product title", async () => {
  await withCatalogue(async (db, storeId) => {
    await createAndPublish(db, storeId, "Black Leather Penny Loafers", "fashion", 42_500_00, 5);

    const results = await searchPublishedProducts(db, "black loafers under ₦50,000", 3);

    assert.deepEqual(results.map((result) => result.product.title), ["Black Leather Penny Loafers"]);
  });
});

test("search enforces Nigerian minimum and maximum price language", async () => {
  await withCatalogue(async (db, storeId) => {
    await createAndPublish(db, storeId, "Budget Air Fryer", "home", 28_000_00, 5);
    await createAndPublish(db, storeId, "Compact Air Fryer", "home", 35_000_00, 5);
    await createAndPublish(db, storeId, "Digital Air Fryer", "home", 40_000_00, 5);
    await createAndPublish(db, storeId, "Premium Air Fryer", "home", 45_000_00, 5);

    for (const query of [
      "Is there an air fryer between 30k to 40k?",
      "air fryer 30k - 40k",
      "air fryer between 30 and 40k",
      "air fryer 30k reach 40k",
    ]) {
      assert.deepEqual(
        (await searchPublishedProducts(db, query, 5)).map((result) => result.product.title),
        ["Compact Air Fryer", "Digital Air Fryer"],
        query,
      );
    }

    assert.deepEqual(
      (await searchPublishedProducts(db, "air fryer no pass 40k", 5)).map((result) => result.product.title),
      ["Budget Air Fryer", "Compact Air Fryer", "Digital Air Fryer"],
    );
    assert.deepEqual(
      (await searchPublishedProducts(db, "air fryer from 40k", 5)).map((result) => result.product.title),
      ["Digital Air Fryer", "Premium Air Fryer"],
    );
    assert.deepEqual(await searchPublishedProducts(db, "air fryer between 50k and 60k", 5), []);
  });
});

test("search keeps conversational catalogue results relevant across products and budget phrasings", async () => {
  await withCatalogue(async (db, storeId) => {
    await createAndPublish(db, storeId, "Nurture White Newborn Clothing Set", "fashion", 22_000_00, 5);
    await createAndPublish(db, storeId, "Baby Haven White Newborn Clothing Set", "fashion", 23_250_00, 5);
    await createAndPublish(db, storeId, "VoltHub Forest Green Wireless Earbuds", "gadgets", 22_500_00, 5);
    await createAndPublish(db, storeId, "USB-C Phone Charger", "gadgets", 14_500_00, 5);
    await createAndPublish(db, storeId, "Lagos Glow Wig", "beauty", 18_500_00, 5);
    await createAndPublish(db, storeId, "Compact Air Fryer", "home", 35_000_00, 5);
    await createAndPublish(db, storeId, "Red Bean Flour Pack", "food", 12_000_00, 5);
    await createAndPublish(db, storeId, "Black Leather Penny Loafers", "fashion", 42_500_00, 5);

    const cases: { query: string; expectedTitles: string[] }[] = [
      {
        query: "Is there a cloth I can buy on neo for less than 40k?",
        expectedTitles: ["Nurture White Newborn Clothing Set", "Baby Haven White Newborn Clothing Set"],
      },
      {
        query: "Any clothes below 24k?",
        expectedTitles: ["Nurture White Newborn Clothing Set", "Baby Haven White Newborn Clothing Set"],
      },
      {
        query: "Do you have affordable newborn cloth on Neo?",
        expectedTitles: ["Nurture White Newborn Clothing Set", "Baby Haven White Newborn Clothing Set"],
      },
      {
        query: "Please show me fashion products under 30k",
        expectedTitles: ["Nurture White Newborn Clothing Set", "Baby Haven White Newborn Clothing Set"],
      },
      {
        query: "Show me wireless earbuds up to 23k",
        expectedTitles: ["VoltHub Forest Green Wireless Earbuds"],
      },
      {
        query: "Any gadgets below 15k?",
        expectedTitles: ["USB-C Phone Charger"],
      },
      {
        query: "Need food for less than 15k",
        expectedTitles: ["Red Bean Flour Pack"],
      },
      {
        query: "Can I buy a wig with a budget of 20k?",
        expectedTitles: ["Lagos Glow Wig"],
      },
      {
        query: "Air fryer no more than 40k",
        expectedTitles: ["Compact Air Fryer"],
      },
      {
        query: "Black loafers at most 50k",
        expectedTitles: ["Black Leather Penny Loafers"],
      },
      {
        query: "Clothing for delivery tomorrow in Lagos below 30k",
        expectedTitles: ["Nurture White Newborn Clothing Set", "Baby Haven White Newborn Clothing Set"],
      },
      { query: "Tablet under 40k", expectedTitles: [] },
      { query: "Clothes under 20k", expectedTitles: [] },
      { query: "Earbuds less than 20k", expectedTitles: [] },
      { query: "Fitbit air", expectedTitles: [] },
    ];

    for (const { query, expectedTitles } of cases) {
      assert.deepEqual(
        (await searchPublishedProducts(db, query, 5)).map((result) => result.product.title),
        expectedTitles,
        query,
      );
    }
  });
});

test("seller catalogue lists all store products and updates details through ownership guard", async () => {
  await withCatalogueAsync(async (db, storeId) => {
    const product = await createProduct(db, {
      storeId,
      title: "Lagos Glow Wig",
      category: "beauty",
      basePrice: 18_500_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "WIG-BLK-001",
      name: "Black",
      price: 18_500_00,
      initialStock: 2,
      actorId: "seller-1",
    });

    await publishProductForStore(db, storeId, product.id);
    await updateProductForStore(db, storeId, product.id, {
      title: "Lagos Glow Wig 12 inches",
      category: "beauty",
      description: "Soft black wig ready for Lagos dispatch.",
      basePrice: 20_000_00,
      aiGeneratedFields: { provider: "mock", source: "seller_dashboard" },
    });
    await updateProductVariantForStore(db, storeId, variant.id, {
      sku: "WIG-BLK-012",
      name: "12 inches",
      price: 20_000_00,
    });
    const updatedVariant = await setVariantStockForStore(db, storeId, variant.id, {
      quantityAvailable: 5,
      reason: "Seller dashboard stock update",
      actorId: "seller-1",
    });
    const items = await sellerCatalogueForStore(db, storeId);
    const ledger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(items.length, 1);
    assert.equal(items[0]?.product.title, "Lagos Glow Wig 12 inches");
    assert.equal(items[0]?.availableForSale, 5);
    assert.equal(updatedVariant.sku, "WIG-BLK-012");
    assert.equal(ledger.at(-1)?.type, "manual_adjustment");
    assert.equal(ledger.at(-1)?.quantity_delta, 3);
  });
});

test("seller catalogue updates cannot touch another store", async () => {
  await withCatalogue(async (db, storeId) => {
    const product = await createAndPublish(db, storeId, "Lagos Glow Wig", "beauty", 18_500_00, 5);
    const otherOwner = await createUser(db, {
      phoneNumber: "+2348022223333",
      roles: ["merchant_owner"],
    });
    const otherMerchant = await createMerchant(db, {
      ownerUserId: otherOwner.id,
      businessName: "Bola Gadgets",
      category: "gadgets",
      whatsappNumber: otherOwner.phoneNumber,
    });
    const otherStore = await createStore(db, {
      merchantId: otherMerchant.id,
      name: "Bola Gadgets",
      slug: `bola-gadgets-${otherMerchant.id.slice(0, 8)}`,
    });

    await assert.rejects(
      async () =>
        await updateProductForStore(db, otherStore.id, product.id, {
          title: "Stolen listing",
          category: "gadgets",
          basePrice: 99_000_00,
        }),
      /seller store/,
    );
  });
});

async function createAndPublish(
  db: AppDatabase,
  storeId: string,
  title: string,
  category: string,
  price: number,
  stock: number,
  options: { attributes?: Record<string, string>; description?: string; variantName?: string } = {},
) {
  const product = await createProduct(db, {
    storeId,
    title,
    category,
    description: options.description,
    basePrice: price,
  });
  await createProductVariant(db, {
    productId: product.id,
    sku: `${title.toUpperCase().replace(/[^A-Z0-9]+/g, "-")}-${product.id.slice(0, 8)}`,
    name: options.variantName ?? "Default",
    attributes: options.attributes,
    price,
    initialStock: stock,
  });

  return await publishProduct(db, product.id);
}

async function withCatalogue(fn: (db: AppDatabase, storeId: string) => void | Promise<void>): Promise<void> {
  const fixture = await openCatalogueFixture();

  try {
    await fn(fixture.db, fixture.storeId);
  } finally {
    await fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function withCatalogueAsync(fn: (db: AppDatabase, storeId: string) => Promise<void>): Promise<void> {
  const fixture = await openCatalogueFixture();

  try {
    await fn(fixture.db, fixture.storeId);
  } finally {
    await fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function openCatalogueFixture(): Promise<{ db: AppDatabase; dir: string; storeId: string }> {
  const dir = mkdtempSync(join(tmpdir(), "neo-catalogue-"));
  const db = openTestDatabase();
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Ada Store", category: "general", whatsappNumber: owner.phoneNumber });
  const store = await createStore(db, { merchantId: merchant.id, name: "Ada Store", slug: `ada-store-${Math.random().toString(36).slice(2)}` });
  return { db, dir, storeId: store.id };
}
