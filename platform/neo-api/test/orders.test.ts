import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, getProductVariant, inventoryLedgerForVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { buyerOrderCancellationEligibility, buyerOrderRefundEligibility, calculateOrderTotals, cancelUnpaidOrderByBuyer, createCart, createOrderFromCart, createOrderFromVariant, getBuyerCart, getCart, getOrder, replaceActiveBuyerCart, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";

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
    const auditLogs = await auditLogsForEntity(db, "order", order.id);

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

test("persists every same-merchant cart item idempotently and enforces buyer ownership", async () => {
  await withOrderFixture(async (db, fixture) => {
    const secondProduct = await createProduct(db, {
      storeId: fixture.storeId,
      title: "Ankara Bag",
      category: "fashion",
      basePrice: 10_000_00,
    });
    const secondVariant = await createProductVariant(db, {
      productId: secondProduct.id,
      sku: `ANK-BAG-${Math.random().toString(36).slice(2)}`,
      name: "Default",
      price: 10_000_00,
      initialStock: 4,
    });
    await publishProduct(db, secondProduct.id);

    const created = await replaceActiveBuyerCart(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      items: [
        { productVariantId: fixture.variantId, quantity: 2 },
        { productVariantId: secondVariant.id, quantity: 1 },
      ],
    });
    const replay = await replaceActiveBuyerCart(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      items: [
        { productVariantId: secondVariant.id, quantity: 1 },
        { productVariantId: fixture.variantId, quantity: 2 },
      ],
    });
    const updated = await replaceActiveBuyerCart(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      items: [{ productVariantId: fixture.variantId, quantity: 1 }],
    });

    assert.equal(created.items.length, 2);
    assert.equal(created.subtotal, 60_000_00);
    assert.equal(created.version, 1);
    assert.equal(replay.id, created.id);
    assert.equal(replay.version, 1);
    assert.equal(updated.id, created.id);
    assert.equal(updated.version, 2);
    assert.equal(updated.subtotal, 25_000_00);
    assert.equal((await getBuyerCart(db, created.id, fixture.buyerId))?.items.length, 1);
    assert.equal(await getBuyerCart(db, created.id, fixture.merchantOwnerId), undefined);
    assert.equal((await auditLogsForEntity(db, "cart", created.id)).length, 2);
  });
});

test("multi-item order creation rolls back every reservation when one cart item is unavailable", async () => {
  await withOrderFixture(async (db, fixture) => {
    const secondProduct = await createProduct(db, { storeId: fixture.storeId, title: "Ankara Bag", category: "fashion", basePrice: 10_000_00 });
    const secondVariant = await createProductVariant(db, { productId: secondProduct.id, sku: `ROLLBACK-${Math.random().toString(36).slice(2)}`, name: "Default", price: 10_000_00, initialStock: 1 });
    await publishProduct(db, secondProduct.id);
    const cart = await replaceActiveBuyerCart(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      items: [
        { productVariantId: fixture.variantId, quantity: 2 },
        { productVariantId: secondVariant.id, quantity: 1 },
      ],
    });
    await db.execute("UPDATE product_variants SET quantity_available = 0 WHERE id = $1", [secondVariant.id]);

    await assert.rejects(
      createOrderFromCart(db, {
        buyerId: fixture.buyerId,
        cartId: cart.id,
        expectedCartVersion: cart.version,
        actor: { actorType: "user", actorId: fixture.buyerId },
      }),
      /Insufficient stock/,
    );

    assert.equal((await getProductVariant(db, fixture.variantId)).reservedQuantity, 0);
    assert.equal((await getCart(db, cart.id)).status, "active");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM order_items"))?.count, 0);
  });
});

test("rejects cart items that do not belong to the selected merchant", async () => {
  await withOrderFixture(async (db, fixture) => {
    await assert.rejects(
      replaceActiveBuyerCart(db, {
        buyerId: fixture.buyerId,
        merchantId: "different-merchant",
        items: [{ productVariantId: fixture.variantId, quantity: 1 }],
      }),
      /selected merchant/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM carts"))?.count, 0);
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

    const orderCount = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders");
    assert.ok(orderCount);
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
    const auditLogs = await auditLogsForEntity(db, "order", order.id);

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

test("buyer cancellation revalidates ownership and state under a lock and compensates inventory once", async () => {
  await withOrderFixture(async (db, fixture) => {
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 2,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    assert.equal((await buyerOrderCancellationEligibility(db, order.id, fixture.buyerId)).eligible, true);
    await assert.rejects(() => buyerOrderCancellationEligibility(db, order.id, fixture.merchantOwnerId), /not found for this buyer/i);

    const first = await cancelUnpaidOrderByBuyer(db, {
      orderId: order.id,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "awaiting_payment",
      reason: "Changed my mind",
    });
    const replay = await cancelUnpaidOrderByBuyer(db, {
      orderId: order.id,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "awaiting_payment",
      reason: "Changed my mind",
    });
    const ledger = await inventoryLedgerForVariant(db, fixture.variantId);
    const audit = await auditLogsForEntity(db, "order", order.id);
    assert.equal(first.order.status, "cancelled");
    assert.equal(first.inventoryCompensated, true);
    assert.equal(replay.alreadyApplied, true);
    assert.equal(ledger.filter((entry) => entry.type === "order_cancelled").length, 1);
    assert.equal(audit.filter((entry) => entry.action === "order.cancelled_by_buyer").length, 1);

    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO payments (id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference, confirmed_at, created_at, updated_at)
       VALUES ('late-captured-payment', $1, 'mock', 'payment_link', 'confirmed', $2, 'NGN', 'late-provider-reference', $3, $4, $5, $6)`,
      [order.id, order.total, order.orderNumber, now, now, now],
    );
    await assert.rejects(() => cancelUnpaidOrderByBuyer(db, {
      orderId: order.id,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "awaiting_payment",
      reason: "Replay after late capture",
    }), /requires reconciliation/i);
  });
});

test("refund request records a payout-holding order state without mutating the captured payment", async () => {
  await withOrderFixture(async (db, fixture) => {
    const order = await createOrderFromVariant(db, {
      buyerId: fixture.buyerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 1,
      actor: { actorType: "user", actorId: fixture.buyerId },
    });
    const paymentId = "payment-refund-foundation";
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO payments (id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference, confirmed_at, created_at, updated_at)
       VALUES ($1, $2, 'mock', 'payment_link', 'confirmed', $3, 'NGN', $4, $5, $6, $7, $8)`,
      [paymentId, order.id, order.total, "provider-refund-foundation", order.orderNumber, now, now, now],
    );
    await db.execute("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3", [paymentId, now, order.id]);
    assert.equal((await buyerOrderRefundEligibility(db, order.id, fixture.buyerId)).eligible, true);
    assert.equal((await buyerOrderCancellationEligibility(db, order.id, fixture.buyerId)).eligible, false);

    const result = await requestOrderRefundByBuyer(db, {
      orderId: order.id,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "paid",
      expectedPaymentId: paymentId,
      expectedPaymentStatus: "confirmed",
      reason: "Item no longer needed",
    });
    const payment = await db.queryOne<{ status: string }>("SELECT status FROM payments WHERE id = $1", [paymentId]);
    const payoutLedger = await payoutLedgerForMerchant(db, fixture.merchantId);
    const audit = await auditLogsForEntity(db, "order", order.id);
    assert.equal(result.order.status, "refund_requested");
    assert.equal(result.providerRefund, "not_initiated");
    assert.equal(payment?.status, "confirmed");
    assert.equal(payoutLedger.items[0]?.payout.status, "held");
    assert.match(audit.find((entry) => entry.action === "order.refund_requested_by_buyer")?.after_snapshot ?? "", /not_initiated/);
    await db.execute("UPDATE payments SET status = 'refunded', updated_at = $1 WHERE id = $2", [new Date().toISOString(), paymentId]);
    await assert.rejects(() => requestOrderRefundByBuyer(db, {
      orderId: order.id,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "paid",
      expectedPaymentId: paymentId,
      expectedPaymentStatus: "confirmed",
      reason: "Replay after provider state changed",
    }), /no longer matches the confirmed payment snapshot/i);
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
  const db = openTestDatabase();

  try {
    await runMigrations(db);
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
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
