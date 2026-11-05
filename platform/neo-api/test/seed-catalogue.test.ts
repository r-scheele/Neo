import assert from "node:assert/strict";
import test from "node:test";

import { sellerSeedCatalogue } from "../scripts/seed-data/seller-catalogue";

test("seller seed catalogue defines 100 distinct sellers with five distinct products each", () => {
  const products = sellerSeedCatalogue.flatMap((seller) => seller.products);

  assert.equal(sellerSeedCatalogue.length, 100);
  assert.equal(products.length, 500);
  assert.equal(new Set(sellerSeedCatalogue.map((seller) => seller.phoneNumber)).size, 100);
  assert.equal(new Set(products.map((product) => product.title)).size, 500);
  assert.equal(new Set(products.map((product) => product.imagePath)).size, 100);
  assert.ok(products.every((product) => !/Forest Green Bone-Straight|Navy Hydrating Face Cream|Black Vitamin C Face Serum/.test(product.title)));
  assert.ok(products.every((product) => !/Gold-Tone Gold-Tone/.test(product.title)));

  for (const seller of sellerSeedCatalogue) {
    assert.match(seller.phoneNumber, /^\+234\d{10}$/);
    assert.equal(seller.products.length, 5);
    assert.ok(seller.businessName.length > 2);
    assert.ok(seller.pickupArea.includes(","));

    for (const product of seller.products) {
      assert.match(product.caption, /^Add product: .+, ₦[\d,]+, \d+ available\.$/);
      assert.match(product.imageUrlPath, /^\/assets\/seed\/catalogue\/category-\d{2}\/product-\d{2}\.webp$/);
      assert.ok(product.imagePrompt.includes("photorealistic"));
      assert.ok(product.imagePrompt.includes("No people, hands"));
    }
  }
});
