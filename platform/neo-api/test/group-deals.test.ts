import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, getProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { createGroupDeal, groupDealPageByCode, joinGroupDeal } from "../src/commerce/group-deals";

test("group deal thresholds and deadlines stay deterministic", async () => {
  await withGroupDealDb(async (db) => {
    const fixture = await createGroupFixture(db);
    const deal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      productVariantId: fixture.variantId,
      threshold: 3,
      discountedPrice: 13_500_00,
      deadlineAt: "2026-07-08T10:00:00.000Z",
      code: "light3",
      now: new Date("2026-07-07T10:00:00.000Z"),
    });

    const activePage = await groupDealPageByCode(db, "LIGHT3", { now: new Date("2026-07-07T11:00:00.000Z") });
    assert.ok(activePage);
    assert.equal(activePage.deal.status, "active");
    assert.equal(activePage.joinedCount, 0);
    assert.equal(activePage.remainingToSuccess, 3);

    const expiredPage = await groupDealPageByCode(db, deal.code, { now: new Date("2026-07-09T10:00:00.000Z") });
    assert.ok(expiredPage);
    assert.equal(expiredPage.deal.status, "expired");
    assert.equal((await auditLogsForEntity(db, "group_deal", deal.id)).at(-1)?.action, "group_deal.expired");
  });
});

test("group deal completion converts joined buyers to discounted orders", async () => {
  await withGroupDealDb(async (db) => {
    const fixture = await createGroupFixture(db);
    const deal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      productVariantId: fixture.variantId,
      threshold: 2,
      discountedPrice: 13_500_00,
      deadlineAt: "2099-07-08T10:00:00.000Z",
      code: "GROUP2",
    });
    const firstBuyer = await createBuyerAddress(db, "+2348091000001", "First Buyer");
    const secondBuyer = await createBuyerAddress(db, "+2348091000002", "Second Buyer");

    const firstJoin = await joinGroupDeal(db, {
      actor: { actorType: "user", actorId: firstBuyer.buyerId },
      code: deal.code,
      buyerId: firstBuyer.buyerId,
      deliveryAddressId: firstBuyer.addressId,
    });
    assert.equal(firstJoin.page.deal.status, "active");
    assert.equal(firstJoin.page.remainingToSuccess, 1);
    assert.equal(firstJoin.order, undefined);

    const secondJoin = await joinGroupDeal(db, {
      actor: { actorType: "user", actorId: secondBuyer.buyerId },
      code: deal.code,
      buyerId: secondBuyer.buyerId,
      deliveryAddressId: secondBuyer.addressId,
    });
    const completedPage = await groupDealPageByCode(db, deal.code);
    assert.ok(completedPage);

    assert.equal(secondJoin.page.deal.status, "successful");
    assert.equal(secondJoin.order?.total, 13_500_00);
    assert.equal(secondJoin.order?.discount, 4_500_00);
    assert.equal(completedPage.orders.length, 2);
    assert.deepEqual(
      completedPage.orders.map((order) => order.total).sort(),
      [13_500_00, 13_500_00],
    );
    assert.equal(completedPage.participants.every((participant) => participant.status === "converted"), true);
    assert.equal((await getProductVariant(db, fixture.variantId)).availableForSale, 3);
    assert.equal((await auditLogsForEntity(db, "group_deal", deal.id)).at(-1)?.action, "group_deal.completed");
  });
});

test("public group deal route supports share, success, and expiry states", async () => {
  await withGroupDealDb(async (db) => {
    const fixture = await createGroupFixture(db);
    const deal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      productVariantId: fixture.variantId,
      threshold: 2,
      discountedPrice: 13_500_00,
      deadlineAt: "2099-07-08T10:00:00.000Z",
      code: "WEB2",
    });
    const expiredDeal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      productVariantId: fixture.variantId,
      threshold: 2,
      discountedPrice: 12_500_00,
      deadlineAt: "2099-07-08T10:00:00.000Z",
      code: "WEBX",
    });
    await db.execute("UPDATE group_deals SET deadline_at = $1 WHERE id = $2", ["2020-01-01T00:00:00.000Z", expiredDeal.id]);

    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const dealPage = await fetch(`${baseUrl}/deals/${deal.code}`);
      const dealBody = await dealPage.text();

      assert.equal(dealPage.status, 200);
      assert.match(dealBody, /Share to WhatsApp/);
      assert.match(dealBody, /Copy deal link/);
      assert.match(dealBody, /Join group deal/);

      const firstJoin = await postJoin(baseUrl, deal.code, "First Web Buyer", "+2348092000001");
      assert.equal(firstJoin.status, 201);
      assert.match(await firstJoin.text(), /1 more buyer is needed/);

      const secondJoin = await postJoin(baseUrl, deal.code, "Second Web Buyer", "+2348092000002");
      const secondBody = await secondJoin.text();
      assert.equal(secondJoin.status, 201);
      assert.match(secondBody, /Group unlocked/);
      assert.match(secondBody, /was created at the group price/);

      const orderCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders WHERE merchant_id = $1", [fixture.merchantId]))?.count ?? 0;
      assert.equal(orderCount, 2);

      const expiredPage = await fetch(`${baseUrl}/deals/${expiredDeal.code}`);
      assert.equal(expiredPage.status, 200);
      assert.match(await expiredPage.text(), /Deal expired/);

      const expiredJoin = await postJoin(baseUrl, expiredDeal.code, "Late Buyer", "+2348092000003");
      const expiredBody = await expiredJoin.text();
      assert.equal(expiredJoin.status, 400);
      assert.match(expiredBody, /no longer accepting buyers/);
    } finally {
      await close(server);
    }
  });
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: "group-deals-session-secret",
};

async function createGroupFixture(db: AppDatabase) {
  const owner = await createUser(db, {
    phoneNumber: "+2348012345678",
    roles: ["merchant_owner"],
    name: "Ada Seller",
  });
  const pickupAddress = await createAddress(db, {
    userId: owner.id,
    recipientName: "Ada Solar Store",
    phoneNumber: owner.phoneNumber,
    line1: "12 Energy Market Road",
    city: "Ikeja",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Ada Solar Store",
    category: "home goods",
    whatsappNumber: owner.phoneNumber,
    pickupAddressId: pickupAddress.id,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: "Ada Solar Store",
    slug: `ada-solar-store-${merchant.id.slice(0, 8)}`,
    description: "Solar products with confirmed Neo stock.",
    status: "active",
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Solar Flood Light 100W",
    description: "Bright rechargeable flood light for homes and shops.",
    category: "home goods",
    images: ["https://cdn.example/solar-light.jpg"],
    basePrice: 18_000_00,
  });
  const variant = await createProductVariant(db, {
    productId: product.id,
    sku: `SOLAR-${product.id.slice(0, 8)}`,
    name: "Default",
    price: 18_000_00,
    initialStock: 5,
  });
  await publishProduct(db, product.id);

  return {
    ownerId: owner.id,
    merchantId: merchant.id,
    storeId: store.id,
    storeSlug: store.slug,
    productId: product.id,
    variantId: variant.id,
  };
}

async function createBuyerAddress(db: AppDatabase, phoneNumber: string, name: string) {
  const buyer = await createUser(db, {
    phoneNumber,
    roles: ["buyer"],
    name,
  });
  const address = await createAddress(db, {
    userId: buyer.id,
    recipientName: name,
    phoneNumber,
    line1: "4 Buyer Street",
    city: "Yaba",
    state: "Lagos",
  });

  return { buyerId: buyer.id, addressId: address.id };
}

function postJoin(baseUrl: string, code: string, buyerName: string, phoneNumber: string): Promise<Response> {
  return fetch(`${baseUrl}/deals/${code}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      buyerName,
      phoneNumber,
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
    }),
  });
}

async function withGroupDealDb(fn: (db: AppDatabase) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-group-deals-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
