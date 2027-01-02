import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { attributionEventsForOrder, createAffiliateCampaign, createAffiliateLink } from "../src/commerce/affiliates";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createCreatorProfile } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { createGroupDeal, groupDealPageByCode } from "../src/commerce/group-deals";
import { getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { paymentForOrder, processPaymentWebhook } from "../src/shared/payments";
import { creatorPayoutForOrder } from "../src/commerce/payouts";

test("Phase 6 growth loop attributes creator orders, creates commission, and resolves group deals", async () => {
  await withPhase6Db(async (db) => {
    const fixture = await createGrowthFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const referral = await fetch(`${baseUrl}/r/${fixture.linkCode}`, { redirect: "manual" });
      const referralLocation = referral.headers.get("location");

      assert.equal(referral.status, 303);
      assert.equal(referralLocation, `/stores/${fixture.storeSlug}/products/${fixture.productId}?ref=${fixture.linkCode}`);

      const productUrl = new URL(referralLocation, baseUrl);
      const checkout = await fetch(`${baseUrl}${productUrl.pathname}/checkout?${productUrl.searchParams.toString()}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Phase Six Buyer",
          phoneNumber: "+2348096660001",
          line1: "6 Growth Loop Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      assert.equal(checkout.status, 201);

      const attributedOrder = await latestOrder(db);
      const payment = await paymentForOrder(db, attributedOrder.id);
      assert.ok(payment);
      assert.equal(attributedOrder.attributionId, fixture.linkId);
      assert.equal((await attributionEventsForOrder(db, attributedOrder.id)).length, 1);

      await processPaymentWebhook(db, {
        payload: {
          eventId: `phase6-paid-${payment.id}`,
          providerReference: payment.providerReference,
          status: "confirmed",
          confirmedAt: "2026-07-07T10:00:00.000Z",
        },
      });

      const pendingPayout = await creatorPayoutForOrder(db, attributedOrder.id);
      assert.equal(pendingPayout?.recipientId, fixture.creatorId);
      assert.equal(pendingPayout?.amount, 0);
      assert.equal(pendingPayout?.status, "pending");

      for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
        await transitionOrderStatus(db, attributedOrder.id, status, { actorType: "system", actorId: "phase6-e2e" });
      }

      const eligiblePayout = await creatorPayoutForOrder(db, attributedOrder.id);
      assert.equal(eligiblePayout?.id, pendingPayout?.id);
      assert.equal(eligiblePayout?.status, "eligible");
      assert.equal(eligiblePayout?.amount, 2_400_00);

      const groupDeal = await createGroupDeal(db, {
        actor: { actorType: "user", actorId: fixture.ownerId },
        merchantId: fixture.merchantId,
        productVariantId: fixture.variantId,
        threshold: 2,
        discountedPrice: 18_000_00,
        deadlineAt: "2099-07-08T10:00:00.000Z",
        code: "phase6group",
      });
      const groupPage = await fetch(`${baseUrl}/deals/${groupDeal.code}`);
      assert.equal(groupPage.status, 200);
      assert.match(await groupPage.text(), /Share to WhatsApp/);

      const firstJoin = await postGroupJoin(baseUrl, groupDeal.code, "Group Buyer One", "+2348096660002");
      assert.equal(firstJoin.status, 201);
      assert.match(await firstJoin.text(), /1 more buyer is needed/);

      const secondJoin = await postGroupJoin(baseUrl, groupDeal.code, "Group Buyer Two", "+2348096660003");
      assert.equal(secondJoin.status, 201);
      assert.match(await secondJoin.text(), /Group unlocked/);

      const completedGroup = await groupDealPageByCode(db, groupDeal.code);
      assert.ok(completedGroup);
      assert.equal(completedGroup.deal.status, "successful");
      assert.deepEqual(
        completedGroup.orders.map((order) => order.total).sort(),
        [18_000_00, 18_000_00],
      );

      const expiredDeal = await createGroupDeal(db, {
        actor: { actorType: "user", actorId: fixture.ownerId },
        merchantId: fixture.merchantId,
        productVariantId: fixture.variantId,
        threshold: 2,
        discountedPrice: 17_500_00,
        deadlineAt: "2099-07-08T10:00:00.000Z",
        code: "phase6expired",
      });
      await db.execute("UPDATE group_deals SET deadline_at = $1 WHERE id = $2", ["2020-01-01T00:00:00.000Z", expiredDeal.id]);

      const expiredPage = await fetch(`${baseUrl}/deals/${expiredDeal.code}`);
      assert.equal(expiredPage.status, 200);
      assert.match(await expiredPage.text(), /Deal expired/);

      const lateJoin = await postGroupJoin(baseUrl, expiredDeal.code, "Late Group Buyer", "+2348096660004");
      assert.equal(lateJoin.status, 400);
      assert.match(await lateJoin.text(), /no longer accepting buyers/);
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
  AUTH_SESSION_SECRET: "phase6-session-secret",
};

async function createGrowthFixture(db: AppDatabase) {
  const owner = await createUser(db, {
    phoneNumber: "+2348066660000",
    roles: ["merchant_owner"],
    name: "Phase Six Seller",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Phase Six Beauty",
    category: "beauty",
    whatsappNumber: owner.phoneNumber,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: "Phase Six Beauty",
    slug: `phase-six-beauty-${merchant.id.slice(0, 8)}`,
    description: "Creator-led beauty deals with confirmed stock.",
    status: "active",
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Phase Six Glow Kit",
    description: "Beauty kit for creator and group-deal growth tests.",
    category: "beauty",
    images: ["https://cdn.example/phase6-glow-kit.jpg"],
    basePrice: 24_000_00,
  });
  const variant = await createProductVariant(db, {
    productId: product.id,
    sku: `PH6-${product.id.slice(0, 8)}`,
    name: "Default",
    price: 24_000_00,
    initialStock: 8,
  });
  await publishProduct(db, product.id);

  const creatorUser = await createUser(db, {
    phoneNumber: "+2348066660005",
    roles: ["buyer"],
    name: "Phase Six Creator",
  });
  const creator = await createCreatorProfile(db, {
    actor: { actorType: "user", actorId: creatorUser.id },
    displayName: "Phase Six Creator",
    handle: "phase-six-creator",
    userId: creatorUser.id,
  });
  const campaign = await createAffiliateCampaign(db, {
    actor: { actorType: "user", actorId: owner.id },
    merchantId: merchant.id,
    title: "Phase Six Creator Launch",
    productIds: [product.id],
    commissionType: "percentage",
    commissionValue: 1_000,
  });
  const link = await createAffiliateLink(db, {
    actor: { actorType: "user", actorId: owner.id },
    campaignId: campaign.id,
    creatorId: creator.id,
    code: "phase6creator",
  });

  return {
    creatorId: creator.id,
    linkCode: link.code,
    linkId: link.id,
    merchantId: merchant.id,
    ownerId: owner.id,
    productId: product.id,
    storeSlug: store.slug,
    variantId: variant.id,
  };
}

async function latestOrder(db: AppDatabase) {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT 1");
  assert.ok(row);
  return await getOrder(db, row.id);
}

function postGroupJoin(baseUrl: string, code: string, buyerName: string, phoneNumber: string): Promise<Response> {
  return fetch(`${baseUrl}/deals/${code}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      buyerName,
      phoneNumber,
      line1: "6 Group Street",
      city: "Yaba",
      state: "Lagos",
    }),
  });
}

async function withPhase6Db(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase6-e2e-"));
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
