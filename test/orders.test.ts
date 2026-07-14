import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { createProduct, createProductVariant, getProductVariant, inventoryLedgerForVariant, publishProduct } from "../src/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { calculateOrderTotals, createCart, createOrderFromVariant, getCart, getOrder, transitionOrderStatus } from "../src/orders";

test("calculates order totals", () => {
  assert.deepEqual(
    calculateOrderTotals({
      items: [
        { price: 10_000_00, quantity: 2 },
        { price: 5_000_00, quantity: 1 },
      ],
      deliveryFee: 1_500_00,
      serviceFee: 500_00,
      discount: 1_000_00,
    }),
    {
      subtotal: 25_000_00,
      deliveryFee: 1_500_00,
      serviceFee: 500_00,
      discount: 1_000_00,
      total: 26_000_00,
    },
  );
});

test("rejects invalid totals", () => {
  assert.throws(() => calculateOrderTotals({ items: [] }), /at least one item/);
  assert.throws(() => calculateOrderTotals({ items: [{ price: 1000, quantity: 1 }], discount: 1001 }), /Discount cannot exceed/);
});

test("creates an order from a published variant and reserves stock", async () => {
  await withOrderFixture(async (db, fixture) => {
    const cart = await createCart(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      sourceChannel: "whatsapp",
    });
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 2,
      cartId: cart.id,
      deliveryFee: 1_500_00,
      serviceFee: 500_00,
      discount: 1_000_00,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const variant = await getProductVariant(db, fixture.variantId);
    const convertedCart = await getCart(db, cart.id);
    const auditLogs = auditLogsForEntity(db, "order", order.id);

    assert.match(order.orderNumber, /^NEO-\d{8}-[A-Z0-9]{6,8}$/);
    assert.equal(order.status, "awaiting_payment");
    assert.equal(order.subtotal, 50_000_00);
    assert.equal(order.total, 51_000_00);
    assert.equal(order.items.length, 1);
    assert.equal(order.items[0]?.titleSnapshot, "Ankara Dress");
    assert.equal(order.items[0]?.priceSnapshot, 25_000_00);
    assert.equal(order.items[0]?.quantity, 2);
    assert.equal(variant.reservedQuantity, 2);
    assert.equal(variant.availableForSale, 3);
    assert.equal(convertedCart.status, "converted");
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0]?.action, "order.created");
  });
});

test("blocks orders for unpublished products without leaving rows behind", async () => {
  await withOrderFixture(async (db, fixture) => {
    const draftProduct = await createProduct(db, {
      storeId: fixture.storeId,
      title: "Draft Bag",
      category: "fashion",
      basePrice: 12_000_00,
    });
    const draftVariant = await createProductVariant(db, {
      productId: draftProduct.id,
      sku: `DRAFT-${Math.random().toString(36).slice(2)}`,
      name: "Default",
      price: 12_000_00,
      initialStock: 2,
    });

    await assert.rejects(
      async () =>
        await createOrderFromVariant(db, {
          buyerId: fixture.buyerId,
          merchantId: fixture.merchantId,
          storeId: fixture.storeId,
          productVariantId: draftVariant.id,
          quantity: 1,
          actor: { actorType: "user", actorId: fixture.buyerId },
        }),
      /published products/,
    );

    const orderCount = db.prepare("SELECT COUNT(*) AS count FROM orders").get() as { count: number };
    assert.equal(orderCount.count, 0);
  });
});

test("blocks invalid order status jumps and audits valid transitions", async () => {
  await withOrderFixture(async (db, fixture) => {
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 1,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });

    await assert.rejects(async () => await transitionOrderStatus(db, order.id, "dispatched", { actorType: "admin", actorId: "ops-1" }), /Cannot move order/);

    await transitionOrderStatus(db, order.id, "payment_pending", { actorType: "system", actorId: "mock-payment" });
    await transitionOrderStatus(db, order.id, "paid", { actorType: "system", actorId: "mock-payment" });
    const accepted = await transitionOrderStatus(db, order.id, "accepted", { actorType: "user", actorId: fixture.merchantOwnerId });
    const auditLogs = auditLogsForEntity(db, "order", order.id);

    assert.equal(accepted.status, "accepted");
    assert.equal(auditLogs.length, 4);
    assert.deepEqual(
      auditLogs.map((log) => log.action),
      ["order.created", "order.status_changed", "order.status_changed", "order.status_changed"],
    );
    assert.match(auditLogs.at(-1)?.before_snapshot ?? "", /"status":"paid"/);
    assert.match(auditLogs.at(-1)?.after_snapshot ?? "", /"status":"accepted"/);
  });
});

test("cancelling an unpaid order releases reserved stock", async () => {
  await withOrderFixture(async (db, fixture) => {
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 3,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });

    const cancelled = await transitionOrderStatus(db, order.id, "cancelled", { actorType: "user", actorId: fixture.buyerId });
    const variant = await getProductVariant(db, fixture.variantId);
    const ledger = await inventoryLedgerForVariant(db, fixture.variantId);

    assert.equal(cancelled.status, "cancelled");
    assert.equal(variant.reservedQuantity, 0);
    assert.equal(variant.availableForSale, 5);
    assert.deepEqual(
      ledger.map((entry) => [entry.type, entry.quantity_delta]),
      [
        ["initial_stock", 5],
        ["order_reserved", 3],
        ["order_cancelled", -3],
      ],
    );
  });
});

test("reads orders with item snapshots", async () => {
  await withOrderFixture(async (db, fixture) => {
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 1,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const readBack = await getOrder(db, order.id);

    assert.equal(readBack.items.length, 1);
    assert.equal(readBack.items[0]?.imageSnapshot, "https://cdn.example/ankara.jpg");
    assert.equal(readBack.items[0]?.returnEligible, true);
  });
});

async function withOrderFixture(
  fn: (
    db: AppDatabase,
    fixture: {
      buyerId: string;
      merchantOwnerId: string;
      merchantId: string;
      storeId: string;
      variantId: string;
    },
  ) => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-orders-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`);

  try {
    runMigrations(db);
    const buyer = await createUser(db, {
      phoneNumber: "+2348011111111",
      roles: ["buyer"],
    });
    const owner = await createUser(db, {
      phoneNumber: "+2348022222222",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Ada Store",
      slug: `ada-store-${Math.random().toString(36).slice(2)}`,
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Ankara Dress",
      category: "fashion",
      basePrice: 25_000_00,
      images: ["https://cdn.example/ankara.jpg"],
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: `ANK-${Math.random().toString(36).slice(2)}`,
      name: "Small",
      price: 25_000_00,
      initialStock: 5,
    });
    await publishProduct(db, product.id);

    await fn(db, {
      buyerId: buyer.id,
      merchantOwnerId: owner.id,
      merchantId: merchant.id,
      storeId: store.id,
      variantId: variant.id,
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
