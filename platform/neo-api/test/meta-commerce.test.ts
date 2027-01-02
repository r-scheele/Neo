import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { buyerFacingStoreName } from "../src/commerce/buyer-facing-store";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import {
  createMetaCatalogProviderFromEnv,
  metaCatalogItemForVariant,
  syncMetaCommerceCatalog,
  syncMetaCommerceCatalogCanaryItem,
  type MetaCatalogProvider,
  type MetaCatalogSyncItem,
} from "../src/commerce/meta-commerce";

test("Meta catalog provider declares PRODUCT_ITEM for batch upserts", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> | undefined;
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    if (init?.method === "POST") {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ handles: ["batch-1"] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: [{ handle: "batch-1", status: "finished", errors_total_count: 0, errors: [], ids_of_invalid_requests: [] }] }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const provider = createMetaCatalogProviderFromEnv({
      META_WHATSAPP_ACCESS_TOKEN: "test-token",
      META_COMMERCE_CATALOG_ID: "catalog-1",
      META_GRAPH_API_VERSION: "v25.0",
    } as RuntimeEnv);
    await provider.upsert([{
      productVariantId: "variant-1",
      productRetailerId: "SKU-1",
      name: "Structured Handbag",
      description: "Dark brown leather handbag",
      availability: "in stock",
      condition: "new",
      price: "48000.00 NGN",
      link: "https://shop.withneo.app/stores/abeni-bags",
      imageUrl: "https://shop.withneo.app/assets/landing/seller-entry.png",
      brand: "Abeni Bags",
      inventory: 6,
    }]);

    assert.equal(requestBody?.item_type, "PRODUCT_ITEM");
    const request = (requestBody?.requests as Array<{ data: Record<string, unknown> }>)[0];
    assert.equal(request.data.id, "SKU-1");
    assert.equal(request.data.title, "Structured Handbag");
    assert.equal(request.data.image_link, "https://shop.withneo.app/assets/landing/seller-entry.png");
    assert.equal(request.data.link, "https://shop.withneo.app/stores/abeni-bags");
    assert.equal("name" in request.data, false);
    assert.equal("image_url" in request.data, false);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("buyer-facing store names hide generated WhatsApp placeholders", () => {
  assert.equal(buyerFacingStoreName("Abeni Bags"), "Abeni Bags");
  assert.equal(buyerFacingStoreName("WhatsApp Shop 5678"), "Seller on Neo");
});

test("Meta catalog provider rejects HTTP-200 validation errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ validation_status: [{ errors: [{ message: "Can not find required field id" }] }] }), { status: 200 });
  try {
    const provider = createMetaCatalogProviderFromEnv({
      META_WHATSAPP_ACCESS_TOKEN: "test-token",
      META_COMMERCE_CATALOG_ID: "catalog-1",
    } as RuntimeEnv);
    await assert.rejects(() => provider.upsert([catalogItem()]), /Can not find required field id/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta catalog provider rejects a finished batch with item errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => init?.method === "POST"
    ? new Response(JSON.stringify({ handles: ["batch-1"] }), { status: 200 })
    : new Response(JSON.stringify({ data: [{ status: "finished", errors_total_count: 1, errors: [{ message: "Invalid product" }], ids_of_invalid_requests: ["SKU-1"] }] }), { status: 200 });
  try {
    const provider = createMetaCatalogProviderFromEnv({
      META_WHATSAPP_ACCESS_TOKEN: "test-token",
      META_COMMERCE_CATALOG_ID: "catalog-1",
    } as RuntimeEnv);
    await assert.rejects(() => provider.upsert([catalogItem()]), /Invalid product/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function catalogItem(): MetaCatalogSyncItem {
  return {
    productVariantId: "variant-1",
    productRetailerId: "SKU-1",
    name: "Structured Handbag",
    description: "Dark brown leather handbag",
    availability: "in stock",
    condition: "new",
    price: "48000.00 NGN",
    link: "https://shop.withneo.app/stores/abeni-bags",
    imageUrl: "https://shop.withneo.app/assets/landing/seller-entry.png",
    brand: "Abeni Bags",
    inventory: 6,
  };
}

test("Meta catalog sync uses Neo SKUs and skips unchanged items", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Abeni Bags", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Abeni Bags", slug: "abeni-bags", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Structured Handbag", category: "fashion", description: "Dark brown leather handbag", images: ["https://shop.withneo.app/assets/landing/seller-entry.png"], basePrice: 4_800_000 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "ABENI-BROWN-001", name: "Dark brown", price: 4_800_000, initialStock: 6 });
    await publishProduct(db, product.id);
    const calls: MetaCatalogSyncItem[][] = [];
    const provider: MetaCatalogProvider = { name: "mock", async upsert(items) { calls.push(items); return { handles: ["batch-1"] }; } };

    const first = await syncMetaCommerceCatalog(db, { catalogId: "catalog-1", appUrl: "https://shop.withneo.app", provider });
    const second = await syncMetaCommerceCatalog(db, { catalogId: "catalog-1", appUrl: "https://shop.withneo.app", provider });

    assert.deepEqual(first, { attempted: 1, synced: 1, failed: 0 });
    assert.deepEqual(second, { attempted: 0, synced: 0, failed: 0 });
    assert.equal(calls[0]?.[0]?.productRetailerId, "ABENI-BROWN-001");
    assert.equal(calls[0]?.[0]?.price, "48000.00 NGN");
    assert.equal(calls[0]?.[0]?.inventory, 6);
    assert.equal(calls[0]?.[0]?.description, "Sold by Abeni Bags · Dark brown leather handbag");
    assert.equal(calls[0]?.[0]?.brand, "Abeni Bags");
    assert.equal((await metaCatalogItemForVariant(db, variant.id, "catalog-1"))?.syncStatus, "synced");
  } finally { await db.close(); }
});

test("Meta catalogue canary updates only one exact existing item and preserves its mapping on provider failure", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Abeni Bags", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Abeni Bags", slug: "abeni-bags", status: "active" });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Structured Handbag",
      category: "fashion",
      description: "Original description",
      images: ["https://shop.withneo.app/assets/landing/seller-entry.png"],
      basePrice: 4_800_000,
    });
    const variant = await createProductVariant(db, { productId: product.id, sku: "ABENI-BROWN-001", name: "Dark brown", price: 4_800_000, initialStock: 6 });
    await publishProduct(db, product.id);
    const initialProvider: MetaCatalogProvider = { name: "mock", async upsert() { return { handles: ["initial"] }; } };
    await syncMetaCommerceCatalog(db, { catalogId: "catalog-1", appUrl: "https://shop.withneo.app", provider: initialProvider });
    const initialMapping = await metaCatalogItemForVariant(db, variant.id, "catalog-1");

    await db.execute("UPDATE products SET description = $1 WHERE id = $2", ["Updated card description", product.id]);
    const projected: MetaCatalogSyncItem[][] = [];
    const canaryProvider: MetaCatalogProvider = {
      name: "mock",
      async upsert(items) {
        projected.push(items);
        return { handles: ["canary"] };
      },
    };
    const result = await syncMetaCommerceCatalogCanaryItem(db, {
      catalogId: "catalog-1",
      appUrl: "https://shop.withneo.app",
      productRetailerId: variant.sku,
      expectedSeller: "Abeni Bags",
      provider: canaryProvider,
    });

    assert.equal(projected.length, 1);
    assert.equal(projected[0]?.length, 1);
    assert.equal(result.item.productRetailerId, variant.sku);
    assert.equal(result.item.description, "Sold by Abeni Bags · Updated card description");
    assert.deepEqual(result.handles, ["canary"]);
    assert.notEqual((await metaCatalogItemForVariant(db, variant.id, "catalog-1"))?.fingerprint, initialMapping?.fingerprint);

    const stableMapping = await metaCatalogItemForVariant(db, variant.id, "catalog-1");
    await assert.rejects(
      () => syncMetaCommerceCatalogCanaryItem(db, {
        catalogId: "catalog-1",
        appUrl: "https://shop.withneo.app",
        productRetailerId: variant.sku,
        expectedSeller: "Abeni Bags",
        provider: { name: "mock", async upsert() { throw new Error("provider failed"); } },
      }),
      /provider failed/,
    );
    assert.deepEqual(await metaCatalogItemForVariant(db, variant.id, "catalog-1"), stableMapping);
    await assert.rejects(
      () => syncMetaCommerceCatalogCanaryItem(db, {
        catalogId: "catalog-1",
        appUrl: "https://shop.withneo.app",
        productRetailerId: variant.sku,
        expectedSeller: "Different Seller",
        provider: canaryProvider,
      }),
      /projected seller does not match/,
    );
    await assert.rejects(
      () => syncMetaCommerceCatalogCanaryItem(db, {
        catalogId: "catalog-1",
        appUrl: "https://shop.withneo.app",
        productRetailerId: "OTHER-SKU",
        expectedSeller: "Abeni Bags",
        provider: canaryProvider,
      }),
      /exact synced Meta catalogue item was not found/,
    );
    assert.equal(projected.length, 1);
  } finally {
    await db.close();
  }
});
