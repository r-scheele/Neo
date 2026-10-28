import assert from "node:assert/strict";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { executeConversationReadPlan } from "../src/shared/conversation-plan";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("public Commerce reads keep exact catalogue facts, dependency order, and delivery blocker", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348010000201", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Platform Public Reads Store",
      category: "electronics",
      whatsappNumber: owner.phoneNumber,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Platform Public Reads Store",
      slug: "platform-public-reads-store",
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Platform Test Speaker",
      category: "electronics",
      basePrice: 45_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "PLATFORM-SPEAKER-1",
      name: "Black",
      price: 45_000_00,
      initialStock: 4,
    });
    await publishProduct(db, product.id);

    const completed = await executeConversationReadPlan(db, {
      requiredTools: ["search_products", "get_product_details", "check_inventory", "get_seller_reputation", "get_delivery_options"],
      searchQuery: "Platform Test Speaker",
      selectedVariantId: variant.id,
    });

    assert.deepEqual(completed.results.map((result) => [result.tool, result.status, result.blocker]), [
      ["search_products", "executed", undefined],
      ["get_product_details", "executed", undefined],
      ["check_inventory", "executed", undefined],
      ["get_seller_reputation", "executed", undefined],
      ["get_delivery_options", "blocked", "exact_address_and_current_quote_required"],
    ]);
    assert.equal(completed.catalogueResults?.[0]?.variant.id, variant.id);
    assert.deepEqual(completed.executed, ["search_products", "get_product_details", "check_inventory", "get_seller_reputation"]);
    assert.deepEqual(completed.missing, ["get_delivery_options"]);
  } finally {
    await db.close();
  }
});

test("public Commerce handlers preserve missing-input and dependency blockers", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const completed = await executeConversationReadPlan(db, {
      requiredTools: ["search_products", "get_delivery_options", "search_active_group_deals"],
    });
    assert.deepEqual(completed.results.map((result) => [result.tool, result.status, result.blocker]), [
      ["search_products", "blocked", "product_query_required"],
      ["get_product_details", "blocked", "exact_product_selection_required"],
      ["check_inventory", "blocked", "published_in_stock_product_required"],
      ["get_delivery_options", "blocked", "dependency_failed:get_product_details"],
      ["search_active_group_deals", "blocked", "group_deal_query_required"],
    ]);
  } finally {
    await db.close();
  }
});
