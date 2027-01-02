import "./support/block-network";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getMerchant } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import { createSellerAuthChallenge, sellerVerifyPath } from "../src/commerce/seller-auth";
import { issueSellerHandoffPath } from "../src/commerce/seller-handoff-link";
import { createAppServer } from "../src/entry/dev-server";
import { renderSellerHandoffUnusablePage } from "../src/entry/web";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { initiatePayment } from "../src/shared/payments";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook, processWhatsAppPaymentWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://unused",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "test-session-secret",
};
const APP_URL = "https://app.example.test";
const SELLER = "+2348011111111";
const OTHER_SELLER = "+2348033333333";
const ADDRESS = { recipientName: "Warehouse Lead", phoneNumber: SELLER, line1: "22 Rider Collection Road", city: "Ikeja", state: "Lagos" };

async function say(db: AppDatabase, eventId: string, body: string) {
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: SELLER, messageType: "text", body });
  return await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), appUrl: APP_URL });
}

async function seedShop(db: AppDatabase, phone: string, slug: string) {
  const owner = await createUser(db, { phoneNumber: phone, roles: ["merchant_owner"], name: "Ada Seller" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: `${slug} shop`, category: "beauty", whatsappNumber: phone, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: `${slug} shop`, slug, status: "active" });
  return { owner, merchant, store };
}

/** A paid order for a shop that has no courier handoff point yet, reached through the WhatsApp conversation. */
async function fixture(db: AppDatabase) {
  const shop = await seedShop(db, SELLER, "glow");
  const product = await createProduct(db, { storeId: shop.store.id, title: "Glow Wig", category: "beauty", basePrice: 1_850_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "GLOW-1", name: "Black", price: 1_850_000, initialStock: 5 });
  await publishProduct(db, product.id);
  const buyer = await createUser(db, { phoneNumber: "+2348022222222", roles: ["buyer"], name: "Ada Buyer" });
  const delivery = await createAddress(db, { userId: buyer.id, recipientName: "Ada Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Test Street", city: "Ikeja", state: "Lagos" });
  const order = await createOrderFromVariant(db, {
    buyerId: buyer.id, merchantId: shop.merchant.id, storeId: shop.store.id, productVariantId: variant.id, quantity: 1,
    deliveryAddressId: delivery.id, actor: { actorType: "user", actorId: buyer.id },
  });
  const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
  await processWhatsAppPaymentWebhook(db, { payload: { eventId: "pay-handoff", providerReference: payment.providerReference, status: "confirmed", payerName: "Ada Buyer", confirmedAt: new Date().toISOString() } });
  assert.equal((await getOrder(db, order.id)).status, "paid");
  return { ...shop, order };
}

/** Drives the seller to "Accept order", which is blocked on the handoff point, and returns the link sent. */
async function requestLink(db: AppDatabase, prefix = "handoff") {
  await say(db, `${prefix}-1`, "View orders");
  await say(db, `${prefix}-2`, "1");
  const blocked = await say(db, `${prefix}-3`, "Accept order");
  assert.equal(blocked.session.state, "seller_order_handoff_required");
  const url = (blocked.outboundMessage?.rawPayload as { interactive?: { url?: string } }).interactive?.url;
  assert.ok(url);
  return new URL(url);
}

async function cookieFor(db: AppDatabase, base: string, phone: string) {
  const challenge = await createSellerAuthChallenge(db, phone);
  const response = await fetch(`${base}${sellerVerifyPath(challenge)}`, { redirect: "manual" });
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

async function open(base: string, path: string, cookie?: string) {
  const response = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  return { status: response.status, html: await response.text() };
}

async function submit(base: string, path: string, cookie: string | undefined, csrfToken: string, fields: Record<string, string> = ADDRESS) {
  const response = await fetch(`${base}${path}`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams({ csrfToken, ...fields }),
  });
  return { status: response.status, location: response.headers.get("location"), html: await response.text() };
}

const USED = /This handoff link has already been used/;

const csrfOf = (html: string) => {
  const token = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  assert.ok(token);
  return token;
};

/** Every record a handoff load or submit could change. */
async function records(db: AppDatabase) {
  const tables = ["addresses", "merchants", "orders", "platform_pending_confirmations", "audit_logs"];
  return JSON.stringify(await Promise.all(tables.map((table) => db.query(`SELECT * FROM ${table} ORDER BY id`))));
}

async function withShop(action: (context: {
  db: AppDatabase; base: string; shop: Awaited<ReturnType<typeof fixture>>; cookie: string;
}) => Promise<void>) {
  const db = openTestDatabase();
  let server: Server | undefined;
  try {
    await runMigrations(db);
    const shop = await fixture(db);
    server = createAppServer({ db, env });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    await action({ db, base, shop, cookie: await cookieFor(db, base, SELLER) });
  } finally {
    if (server) await new Promise((resolve) => server!.close(resolve));
    await db.close();
  }
}

test("the WhatsApp link opens the order's handoff page and one save leaves the order unaccepted", async () => {
  await withShop(async ({ db, base, shop }) => {
    const link = await requestLink(db);
    const path = link.searchParams.get("returnTo")!;
    assert.match(path, /^\/seller\/handoff\/[A-Za-z0-9_-]{43}$/);
    for (const secret of [shop.order.id, shop.order.orderNumber, shop.merchant.id, SELLER.slice(1)]) {
      assert.doesNotMatch(link.toString(), new RegExp(secret));
    }
    const stored = await db.queryOne<{ row: string }>("SELECT row_to_json(c)::text AS row FROM platform_pending_confirmations c WHERE domain = 'web-handoff'");
    assert.ok(stored && !stored.row.includes(path.split("/").at(-1)!), "only the token's digest is stored");

    const verified = await fetch(`${base}${link.pathname}${link.search}`, { redirect: "manual" });
    assert.equal(verified.headers.get("location"), path);
    const cookie = verified.headers.get("set-cookie")!.split(";")[0]!;
    const page = await open(base, path, cookie);
    assert.equal(page.status, 200);
    assert.ok(page.html.includes(`For order ${shop.order.orderNumber}. Saving this point does not accept the order.`));
    assert.ok(page.html.includes(`action="${path}"`));

    const saved = await submit(base, path, cookie, csrfOf(page.html));
    assert.equal(saved.status, 303);
    assert.equal(saved.location, "/seller/handoff?saved=order", "a refresh after saving must not repeat the save");
    const after = await open(base, saved.location!, cookie);
    assert.equal(after.status, 200);
    assert.match(after.html, /Private courier handoff point saved\. Saving does not accept an order/);
    assert.ok((await getMerchant(db, shop.merchant.id)).pickupAddressId);
    assert.equal((await getOrder(db, shop.order.id)).status, "paid");

    const resumed = await say(db, "handoff-4", "Accept order");
    assert.equal(resumed.session.state, "seller_order_acceptance_confirmation", "the same goal resumes at its own review");

    const before = await records(db);
    const again = await submit(base, path, cookie, csrfOf(page.html));
    const replayed = await open(base, path, cookie);
    for (const used of [again, replayed]) {
      assert.equal(used.status, 410);
      assert.match(used.html, USED);
      assert.doesNotMatch(used.html, /Nothing was saved/);
    }
    assert.doesNotMatch(replayed.html, new RegExp(shop.order.orderNumber));
    assert.equal(await records(db), before);
  });
});

test("foreign, signed-out, forged and tampered handoff requests write nothing", async () => {
  await withShop(async ({ db, base, cookie }) => {
    const path = (await requestLink(db)).searchParams.get("returnTo")!;
    const csrf = csrfOf((await open(base, path, cookie)).html);
    await seedShop(db, OTHER_SELLER, "other");
    const foreign = await cookieFor(db, base, OTHER_SELLER);
    const foreignCsrf = csrfOf((await open(base, "/seller/handoff", foreign)).html);
    const before = await records(db);

    assert.equal((await open(base, path, foreign)).status, 410);
    assert.equal((await submit(base, path, foreign, foreignCsrf)).status, 410);
    assert.doesNotMatch((await open(base, path)).html, /For order/);
    assert.equal((await submit(base, path, undefined, csrf)).status, 403);
    assert.equal((await submit(base, path, cookie, "forged")).status, 403);
    const altered = `${path.slice(0, -2)}${path.endsWith("AA") ? "BB" : "AA"}`;
    assert.equal((await open(base, altered, cookie)).status, 410);
    assert.equal((await submit(base, altered, cookie, csrf)).status, 410);
    assert.equal(await records(db), before);

    await db.execute("UPDATE platform_pending_confirmations SET canonical_payload_json = replace(canonical_payload_json, 'whatsapp.commerce', 'whatsapp.other') WHERE domain = 'web-handoff'");
    const tampered = await records(db);
    assert.equal((await open(base, path, cookie)).status, 410);
    assert.equal((await submit(base, path, cookie, csrf)).status, 410);
    assert.equal(await records(db), tampered);
  });
});

test("expired, replaced and out-of-date handoff links write nothing", async () => {
  await withShop(async ({ db, base, shop, cookie }) => {
    const issue = (minutesAgo: number) => issueSellerHandoffPath(db, {
      merchantId: shop.merchant.id, orderId: shop.order.id, now: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    });
    const csrf = csrfOf((await open(base, "/seller/handoff", cookie)).html);
    const rejected = async (path: string) => {
      const before = await records(db);
      assert.equal((await open(base, path, cookie)).status, 410);
      assert.equal((await submit(base, path, cookie, csrf)).status, 410);
      assert.equal(await records(db), before);
    };

    await rejected(await issue(31));
    const replaced = await issue(1);
    const current = await issue(0);
    await rejected(replaced);
    assert.equal((await open(base, current, cookie)).status, 200);

    await db.execute("UPDATE orders SET updated_at = $1 WHERE id = $2", [new Date(Date.now() + 1_000).toISOString(), shop.order.id]);
    await rejected(current);
    await db.execute("UPDATE orders SET status = 'cancelled' WHERE id = $1", [shop.order.id]);
    assert.equal(await issue(0), "/seller/handoff", "an order that no longer waits gets no bound link");
  });
});

test("the reply suggested on an unusable link reaches the order again with a new link", async () => {
  await withShop(async ({ db }) => {
    const first = (await requestLink(db)).searchParams.get("returnTo");
    const suggested = renderSellerHandoffUnusablePage().match(/send “([^”]+)”/)?.[1];
    assert.ok(suggested, "the page says what to send");
    const list = await say(db, "again-0", suggested);
    assert.equal(list.session.state, "seller_orders_list");
    await say(db, "again-1", "1");
    const blocked = await say(db, "again-2", "Accept order");
    const url = (blocked.outboundMessage?.rawPayload as { interactive?: { url?: string } }).interactive?.url ?? "";
    const second = new URL(url).searchParams.get("returnTo") ?? "";
    assert.match(second, /^\/seller\/handoff\/[A-Za-z0-9_-]{43}$/);
    assert.notEqual(second, first);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM platform_pending_confirmations WHERE domain = 'web-handoff' AND status = 'awaiting_confirmation'"))?.count, 1);
  });
});

test("a failed save keeps the link and concurrent saves write once", async () => {
  await withShop(async ({ db, base, shop, cookie }) => {
    const path = (await requestLink(db)).searchParams.get("returnTo")!;
    const csrf = csrfOf((await open(base, path, cookie)).html);

    const before = await records(db);
    const invalid = await submit(base, path, cookie, csrf, { ...ADDRESS, line1: "" });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.html.includes(`action="${path}"`));
    assert.equal(await records(db), before);

    const results = await Promise.all([submit(base, path, cookie, csrf), submit(base, path, cookie, csrf)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [303, 410]);
    assert.match(results.find((result) => result.status === 410)!.html, USED);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM addresses WHERE user_id = $1", [shop.owner.id]))?.count, 1);
  });
});

async function tap(base: string, target: string, cookie?: string) {
  const response = await fetch(`${base}${target}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  return {
    status: response.status, location: response.headers.get("location"),
    cookie: response.headers.get("set-cookie")?.split(";")[0], html: await response.text(),
  };
}

/** A used or expired sign-in link either sends a signed-in browser on, or offers a way back in. Neither signs anyone in. */
async function spentTaps(base: string, path: string) {
  return {
    sentOn: async (target: string, cookie: string) => {
      const response = await tap(base, target, cookie);
      assert.deepEqual([response.status, response.location, response.cookie], [303, path, undefined]);
    },
    recovery: async (target: string, cookie?: string) => {
      const response = await tap(base, target, cookie);
      assert.deepEqual([response.status, response.location, response.cookie], [400, null, undefined]);
      assert.match(response.html, /already been used or has expired/);
      assert.match(response.html, /View orders/);
    },
  };
}

const sessionCount = async (db: AppDatabase) => (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM seller_sessions"))?.count;

test("tapping the WhatsApp button again works only in a browser already signed in to that shop", async () => {
  await withShop(async ({ db, base }) => {
    const link = await requestLink(db);
    const button = `${link.pathname}${link.search}`;
    const { sentOn, recovery } = await spentTaps(base, link.searchParams.get("returnTo")!);
    const first = await tap(base, button);
    assert.equal(first.status, 303);
    const own = first.cookie!;
    await seedShop(db, OTHER_SELLER, "other");
    const foreign = await cookieFor(db, base, OTHER_SELLER);
    const before = await sessionCount(db);

    await sentOn(button, own);
    await recovery(button);
    await recovery(button, foreign);
    const unknown = new URL(link);
    unknown.searchParams.set("token", "a".repeat(43));
    await recovery(`${unknown.pathname}${unknown.search}`, own);
    assert.equal(await sessionCount(db), before);
  });
});

test("an expired sign-in link behaves the same, and other destinations still refuse a used one", async () => {
  await withShop(async ({ db, base, cookie }) => {
    const path = (await requestLink(db)).searchParams.get("returnTo") as `/seller/handoff/${string}`;
    const { sentOn, recovery } = await spentTaps(base, path);
    const stale = await createSellerAuthChallenge(db, SELLER);
    await db.execute("UPDATE seller_auth_challenges SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1_000).toISOString(), stale.id]);
    const before = await sessionCount(db);
    await sentOn(sellerVerifyPath(stale, { returnTo: path }), cookie);
    await recovery(sellerVerifyPath(stale, { returnTo: path }));
    assert.equal(await sessionCount(db), before);

    const dashboard = await createSellerAuthChallenge(db, SELLER);
    assert.equal((await tap(base, sellerVerifyPath(dashboard))).status, 303);
    assert.equal((await tap(base, sellerVerifyPath(dashboard), cookie)).status, 400);
  });
});

test("a cancellation in progress holds the save and then refuses it", async () => {
  await withShop(async ({ db, base, shop, cookie }) => {
    const path = (await requestLink(db)).searchParams.get("returnTo")!;
    const csrf = csrfOf((await open(base, path, cookie)).html);
    let pending: ReturnType<typeof submit> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute("UPDATE orders SET status = 'cancelled', updated_at = $1 WHERE id = $2", [new Date(Date.now() + 1_000).toISOString(), shop.order.id]);
      pending = submit(base, path, cookie, csrf);
      await new Promise((resolve) => setTimeout(resolve, 750));
    });

    assert.equal((await pending!).status, 410);
    assert.equal((await getMerchant(db, shop.merchant.id)).pickupAddressId, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM addresses WHERE user_id = $1", [shop.owner.id]))?.count, 0);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE domain = 'web-handoff'"))?.status, "awaiting_confirmation");
  });
});
