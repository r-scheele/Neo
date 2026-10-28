import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, dispatchReservedInventory, getProductVariant, inventoryLedgerForVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { initiatePayment, processPaymentWebhook } from "../src/shared/payments";
import { createShipment, processTrackingWebhook, trackingEventsForShipment } from "../src/shared/shipments";

test("Phase 1 backend flow completes buyer order through payment, shipment, tracking, and completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase1-e2e-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);

    const buyer = await createUser(db, {
      phoneNumber: "+2348011111111",
      roles: ["buyer"],
      name: "Ada Buyer",
    });
    const owner = await createUser(db, {
      phoneNumber: "+2348022222222",
      roles: ["merchant_owner"],
      name: "Tola Seller",
    });
    const pickupAddress = await createAddress(db, {
      userId: owner.id,
      recipientName: "Tola Store",
      phoneNumber: owner.phoneNumber,
      line1: "12 Market Road",
      city: "Ikeja",
      state: "Lagos",
    });
    const deliveryAddress = await createAddress(db, {
      userId: buyer.id,
      recipientName: buyer.name ?? "Ada Buyer",
      phoneNumber: buyer.phoneNumber,
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Tola Fashion",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      pickupAddressId: pickupAddress.id,
      verificationStatus: "verified",
      kycLevel: "basic",
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Tola Fashion",
      slug: `tola-fashion-${Math.random().toString(36).slice(2)}`,
      status: "active",
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Ankara Dress",
      category: "fashion",
      images: ["https://cdn.example/ankara.jpg"],
      basePrice: 25_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: `ANK-${Math.random().toString(36).slice(2)}`,
      name: "Medium",
      price: 25_000_00,
      initialStock: 2,
      weightKg: 0.8,
    });

    await publishProduct(db, product.id);

    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      deliveryFee: 2_500_00,
      actor: { actorType: "user", actorId: buyer.id },
    });
    assert.equal(order.status, "awaiting_payment");
    assert.equal((await getProductVariant(db, variant.id)).reservedQuantity, 1);

    const payment = await initiatePayment(db, {
      orderId: order.id,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const paid = await processPaymentWebhook(db, {
      payload: {
        eventId: "phase1-payment-confirmed",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: buyer.name,
      },
    });
    assert.equal(paid.payment.status, "confirmed");
    assert.equal(paid.order.status, "paid");

    const shipment = await createShipment(db, {
      orderId: order.id,
      pickupAddressId: pickupAddress.id,
      deliveryAddressId: deliveryAddress.id,
      actor: { actorType: "user", actorId: owner.id },
    });
    assert.equal(shipment.status, "booked");
    assert.equal((await getOrder(db, order.id)).status, "accepted");

    await dispatchReservedInventory(db, variant.id, 1, order.id);
    await processTrackingWebhook(db, {
      payload: {
        eventId: "phase1-picked-up",
        trackingNumber: shipment.trackingNumber,
        status: "picked_up",
        description: "Courier picked up the package",
        location: "Ikeja",
      },
    });
    await processTrackingWebhook(db, {
      payload: {
        eventId: "phase1-in-transit",
        trackingNumber: shipment.trackingNumber,
        status: "in_transit",
        description: "Package is moving through Lagos",
        location: "Lagos",
      },
    });
    const delivered = await processTrackingWebhook(db, {
      payload: {
        eventId: "phase1-delivered",
        trackingNumber: shipment.trackingNumber,
        status: "delivered",
        description: "Delivered to buyer",
        location: "Yaba",
      },
    });
    assert.equal(delivered.shipment.status, "delivered");
    assert.equal(delivered.order.status, "delivered");

    const completed = await transitionOrderStatus(db, order.id, "completed", {
      actorType: "system",
      actorId: "phase1-e2e",
    });
    const finalVariant = await getProductVariant(db, variant.id);
    const orderLogs = await auditLogsForEntity(db, "order", order.id);
    const shipmentLogs = await auditLogsForEntity(db, "shipment", shipment.id);
    const trackingEvents = await trackingEventsForShipment(db, shipment.id);
    const inventoryLedger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(completed.status, "completed");
    assert.equal(finalVariant.quantityAvailable, 1);
    assert.equal(finalVariant.reservedQuantity, 0);
    assert.deepEqual(
      trackingEvents.map((event) => event.status),
      ["picked_up", "in_transit", "delivered"],
    );
    assert.deepEqual(
      inventoryLedger.map((entry) => [entry.type, entry.quantity_delta]),
      [
        ["initial_stock", 2],
        ["order_reserved", 1],
        ["dispatched", -1],
      ],
    );
    assert.equal(orderLogs.at(0)?.action, "order.created");
    assert.match(orderLogs.at(-1)?.after_snapshot ?? "", /"status":"completed"/);
    assert.deepEqual(
      shipmentLogs.map((log) => log.action),
      ["shipment.created", "shipment.status_changed", "shipment.status_changed", "shipment.status_changed"],
    );
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
