import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import {
  affiliateLinkTargetByCode,
  attributeOrderToAffiliateLink,
  attributionEventsForOrder,
  createAffiliateCampaign,
  createAffiliateLink,
  recordAffiliateClick,
} from "../src/commerce/affiliates";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createCreatorProfile } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { openReturnCase } from "../src/commerce/disputes";
import type { RuntimeEnv } from "../src/shared/env";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { initiatePayment, processPaymentWebhook } from "../src/shared/payments";
import { calculateCreatorCommission, creatorPayoutForOrder, creatorPayoutsForCreator } from "../src/commerce/payouts";
import { createPrivateUploadPath } from "./helpers/private-upload";

test("creates merchant campaigns, links creator codes, and records clicks", async () => {
  await withAffiliateDb(async (db) => {
    const fixture = await createAffiliateFixture(db);
    const campaign = await createAffiliateCampaign(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      title: "Beauty creator launch",
      productIds: [fixture.productId],
      commissionType: "percentage",
      commissionValue: 1_000,
    });
    const link = await createAffiliateLink(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      campaignId: campaign.id,
      creatorId: fixture.creatorId,
      code: "AdaGlow10",
    });
    const target = await affiliateLinkTargetByCode(db, "adaglow10");
    const click = await recordAffiliateClick(db, "adaglow10", { surface: "test" });
    const campaignLogs = await auditLogsForEntity(db, "campaign", campaign.id);
    const linkLogs = await auditLogsForEntity(db, "affiliate_link", link.id);

    assert.equal(campaign.productIds[0], fixture.productId);
    assert.equal(link.code, "adaglow10");
    assert.equal(link.url, "/r/adaglow10");
    assert.equal(target?.productId, fixture.productId);
    assert.equal(target?.storeSlug, fixture.storeSlug);
    assert.equal(click?.eventType, "click");
    assert.equal(campaignLogs.at(-1)?.action, "affiliate_campaign.created");
    assert.equal(linkLogs.at(-1)?.action, "affiliate_link.created");
  });
});

test("validates campaign commission and product ownership rules", async () => {
  await withAffiliateDb(async (db) => {
    const fixture = await createAffiliateFixture(db);
    const other = await createAffiliateFixture(db, "+2348095550000", "Other Store");

    await assert.rejects(
      async () =>
        createAffiliateCampaign(db, {
          actor: { actorType: "user", actorId: fixture.ownerId },
          merchantId: fixture.merchantId,
          title: "Too rich",
          productIds: [fixture.productId],
          commissionType: "percentage",
          commissionValue: 10_001,
        }),
      /10000 basis points/,
    );
    await assert.rejects(
      async () =>
        createAffiliateCampaign(db, {
          actor: { actorType: "user", actorId: fixture.ownerId },
          merchantId: fixture.merchantId,
          title: "Wrong stock",
          productIds: [other.productId],
          commissionType: "fixed",
          commissionValue: 500_00,
        }),
      /belong to the merchant/,
    );
  });
});

test("calculates creator commission from campaign products", () => {
  const order = {
    items: [
      { productId: "campaign-product", priceSnapshot: 10_000_00, quantity: 2 },
      { productId: "other-product", priceSnapshot: 5_000_00, quantity: 1 },
    ],
  };

  assert.equal(
    calculateCreatorCommission({ commissionType: "percentage", commissionValue: 1_250, productIds: ["campaign-product"] }, order),
    2_500_00,
  );
  assert.equal(calculateCreatorCommission({ commissionType: "fixed", commissionValue: 750_00, productIds: ["campaign-product"] }, order), 750_00);
  assert.throws(
    () => calculateCreatorCommission({ commissionType: "percentage", commissionValue: 1_000, productIds: ["missing-product"] }, order),
    /commissionable campaign product/,
  );
});

test("attributes an order only when the order contains a campaign product", async () => {
  await withAffiliateDb(async (db) => {
    const fixture = await createAffiliateFixture(db);
    const other = await createAffiliateFixture(db, "+2348095551111", "Other Store");
    const buyer = await createUser(db, { phoneNumber: "+2348092223333", roles: ["buyer"], name: "Buyer" });
    const campaign = await createAffiliateCampaign(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      title: "Beauty creator launch",
      productIds: [fixture.productId],
      commissionType: "fixed",
      commissionValue: 750_00,
    });
    const link = await createAffiliateLink(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      campaignId: campaign.id,
      creatorId: fixture.creatorId,
      code: "glow-buyer",
    });
    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      productVariantId: fixture.variantId,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const otherOrder = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: other.merchantId,
      storeId: other.storeId,
      productVariantId: other.variantId,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });

    const attributed = await attributeOrderToAffiliateLink(db, {
      actor: { actorType: "user", actorId: buyer.id },
      affiliateLinkId: link.id,
      orderId: order.id,
      buyerId: buyer.id,
    });
    const events = await attributionEventsForOrder(db, order.id);
    const orderLogs = await auditLogsForEntity(db, "order", order.id);

    assert.equal((await getOrder(db, order.id)).attributionId, link.id);
    assert.equal(attributed.event.eventType, "order_created");
    assert.equal(events.length, 1);
    assert.equal(orderLogs.at(-1)?.action, "creator_order_attributed");
    await assert.rejects(
      async () =>
        await attributeOrderToAffiliateLink(db, {
          actor: { actorType: "user", actorId: buyer.id },
          affiliateLinkId: link.id,
          orderId: otherOrder.id,
          buyerId: buyer.id,
        }),
      /does not contain a product/,
    );
  });
});

test("creates creator payout after attributed payment and marks it eligible after completion", async () => {
  await withAffiliateDb(async (db) => {
    const { creatorId, order, payment } = await createAttributedPaidOrder(db);

    const pending = await creatorPayoutForOrder(db, order.id);

    assert.equal(pending?.recipientType, "creator");
    assert.equal(pending?.amount, 0);
    assert.equal(pending?.paymentId, payment.id);
    assert.equal(pending?.status, "pending");
    assert.match(pending?.reason ?? "", /return window/);
    assert.equal((await creatorPayoutsForCreator(db, creatorId)).length, 1);

    for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
      await transitionOrderStatus(db, order.id, status, { actorType: "system", actorId: "creator-payout-test" });
    }

    const eligible = await creatorPayoutForOrder(db, order.id);
    const logs = await auditLogsForEntity(db, "payout", eligible?.id ?? "");

    assert.equal(eligible?.id, pending?.id);
    assert.equal(eligible?.status, "eligible");
    assert.equal(eligible?.amount, 1_850_00);
    assert.match(eligible?.reason ?? "", /creator commission/);
    assert.equal(logs.at(0)?.action, "payout.created");
    assert.equal(logs.at(-1)?.action, "payout.status_changed");
  });
});

test("holds creator payout when an attributed order enters dispute review", async () => {
  await withAffiliateDbAsync(async (db) => {
    const { buyerId, buyerPhoneNumber, order } = await createAttributedPaidOrder(db);
    const pending = await creatorPayoutForOrder(db, order.id);
    const evidencePath = await createPrivateUploadPath(db, testEnv, {
      orderId: order.id,
      ownerUserId: buyerId,
      purpose: "dispute_evidence",
    });

    await openReturnCase(db, {
      orderId: order.id,
      buyerPhoneNumber,
      type: "wrong_item",
      buyerClaim: "The item delivered is different from the listing.",
      evidenceUrls: [evidencePath],
    });

    const held = await creatorPayoutForOrder(db, order.id);

    assert.equal(pending?.status, "pending");
    assert.equal((await getOrder(db, order.id)).status, "disputed");
    assert.equal(held?.id, pending?.id);
    assert.equal(held?.status, "held");
    assert.match(held?.reason ?? "", /dispute or refund review/);
  });
});

async function createAffiliateFixture(db: AppDatabase, phoneNumber = "+2348091112222", storeName = "Ada Beauty Store") {
  const owner = await createUser(db, {
    phoneNumber,
    roles: ["merchant_owner"],
    name: `${storeName} Owner`,
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: storeName,
    category: "beauty",
    whatsappNumber: owner.phoneNumber,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: storeName,
    slug: `${storeName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${merchant.id.slice(0, 8)}`,
    status: "active",
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: `${storeName} Wig`,
    category: "beauty",
    basePrice: 18_500_00,
  });
  const variant = await createProductVariant(db, {
    productId: product.id,
    sku: `SKU-${product.id.slice(0, 8)}`,
    name: "Default",
    price: 18_500_00,
    initialStock: 5,
  });
  await publishProduct(db, product.id);

  const creatorUser = await createUser(db, {
    phoneNumber: `${phoneNumber}9`,
    roles: ["buyer"],
    name: `${storeName} Creator`,
  });
  const creator = await createCreatorProfile(db, {
    actor: { actorType: "user", actorId: creatorUser.id },
    displayName: `${storeName} Creator`,
    handle: `${storeName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-creator`,
    userId: creatorUser.id,
  });

  return {
    ownerId: owner.id,
    merchantId: merchant.id,
    storeId: store.id,
    storeSlug: store.slug,
    productId: product.id,
    variantId: variant.id,
    creatorId: creator.id,
  };
}

async function createAttributedPaidOrder(db: AppDatabase) {
  const fixture = await createAffiliateFixture(db);
  const buyer = await createUser(db, { phoneNumber: "+2348092223333", roles: ["buyer"], name: "Buyer" });
  const campaign = await createAffiliateCampaign(db, {
    actor: { actorType: "user", actorId: fixture.ownerId },
    merchantId: fixture.merchantId,
    title: "Beauty creator launch",
    productIds: [fixture.productId],
    commissionType: "percentage",
    commissionValue: 1_000,
  });
  const link = await createAffiliateLink(db, {
    actor: { actorType: "user", actorId: fixture.ownerId },
    campaignId: campaign.id,
    creatorId: fixture.creatorId,
    code: "paid-creator",
  });
  const order = await createOrderFromVariant(db, {
    buyerId: buyer.id,
    merchantId: fixture.merchantId,
    storeId: fixture.storeId,
    productVariantId: fixture.variantId,
    quantity: 1,
    actor: { actorType: "user", actorId: buyer.id },
  });

  await attributeOrderToAffiliateLink(db, {
    actor: { actorType: "user", actorId: buyer.id },
    affiliateLinkId: link.id,
    orderId: order.id,
    buyerId: buyer.id,
  });

  const payment = await initiatePayment(db, {
    actor: { actorType: "user", actorId: buyer.id },
    orderId: order.id,
  });

  await processPaymentWebhook(db, {
    payload: {
      eventId: `creator-payment-${order.id}`,
      providerReference: payment.providerReference,
      status: "confirmed",
    },
  });

  return {
    buyerId: buyer.id,
    buyerPhoneNumber: buyer.phoneNumber,
    creatorId: fixture.creatorId,
    order: await getOrder(db, order.id),
    payment,
  };
}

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
};

async function withAffiliateDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-affiliates-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withAffiliateDbAsync(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-affiliates-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
