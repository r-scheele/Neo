import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv, stagingPriceDropAlertEvidence, type RuntimeEnv } from "../src/shared/env";
import { notificationRouteBinding, setNotificationPreferences } from "../src/shared/notifications/preferences";
import { sweepPriceDrops } from "../src/shared/price-drop-alerts";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { certifyPropertyRoute, propertyCertificationTarget } from "./property-certification-fixture";
import { composePriceDropDelivery } from "../src/entry/price-drop-delivery";
import { saveBuyerIntent } from "../src/shared/saved-intents";
import { recordProviderMarketingOptOut } from "../src/shared/notifications/preferences";
import { handlePriceWatchTap } from "../../../whatsapp/neo-commerce/src/price-watch";

const db = openTestDatabase();
before(async () => {
  await runMigrations(db);
  await certifyPropertyRoute(db, env, route, "mock", new Date().toISOString());
});
after(async () => { await db.close(); });

const env = readEnv({ APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), MOCK_WHATSAPP_PROVIDER: "true",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "12345", META_WHATSAPP_PHONE_NUMBER_ID: "12346" });
const route = [...whatsappRouteDirectoryFromEnv(env)!.values()][0]!;
async function listed(title: string) {
  const owner = await createUser(db, { phoneNumber: phone(), roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: `${title} Shop`, category: "fashion", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: `${title} Shop`, slug: `watch-${randomUUID()}`, status: "active" });
  const product = await createProduct(db, { storeId: store.id, title, category: "fashion", basePrice: 3_000_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: randomUUID(), name: "42", price: 3_000_000, initialStock: 5 });
  await publishProduct(db, product.id);
  return variant.id;
}
const phone = () => `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const setPrice = (variantId: string, price: number) => db.execute("UPDATE product_variants SET price = $1 WHERE id = $2", [price, variantId]);

// A planner that reads “Find me X” as a search for X.
const planner = { ...mockConversationPlanner, checkReply: async () => ({ verdict: "approve" }) as never,
  plan: async (input: Parameters<typeof mockConversationPlanner.plan>[0]) => {
    const plan = await mockConversationPlanner.plan(input);
    const named = /^Find me (.+)$/.exec(input.body ?? "")?.[1];
    return named ? { ...plan, intent: "buyer_discovery" as const, roleContext: "buyer" as const, conversationalAct: "task" as never,
      confidence: 0.95, needsClarification: false, extractedEntities: { productQuery: named } } : plan;
  } };

async function send(from: string, body: string, messageType: "text" | "interactive" = "text", available = true) {
  const eventId = randomUUID();
  return (await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: from, channelRoute: route, body, messageType, rawPayload: {} },
    provider: mockWhatsAppProvider, conversationPlanner: planner, commerceEnabled: true, privateTurnsEnabled: true, priceAlertsAvailable: available,
  })).outboundMessage as any;
}
const buttons = (message: any) => (message?.rawPayload?.interactive?.buttons ?? []) as { id: string; title: string }[];
const button = (message: any, title: string) => {
  const found = buttons(message).find((item) => item.title === title);
  assert.ok(found, `${title} in ${message?.body}`);
  return found.id;
};
const participant = async (from: string) => (await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1", [from]))!.id;
const count = async (from: string, sql: string) => (await db.queryOne<{ n: number }>(sql, [await participant(from)]))!.n;
const watches = (from: string) => count(from, "SELECT count(*)::int n FROM buyer_saved_intents WHERE buyer_id = $1 AND status = 'active' AND snapshot_json::jsonb ->> 'priceWatch' = 'true'");
const notices = (from: string) => count(from, "SELECT count(*)::int n FROM neo_notification_intents WHERE participant_id = $1");
const openWindow = async (from: string, last = new Date()) => {
  const id = await participant(from);
  await setNotificationPreferences(db, id, { quietFrom: 0, quietTo: 0 });
  await db.execute(`INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)
    ON CONFLICT (participant_id, route_id, route_binding) DO UPDATE SET last_inbound_at = EXCLUDED.last_inbound_at`,
  [id, route.routeId, notificationRouteBinding(route), last.toISOString()]);
};

/** Chat up to a tapped consent for the one item found. */
async function watch(from: string, title: string) {
  await send(from, "Hi Neo");
  await send(from, `Find me ${title}`);
  const offered = await send(from, "Watch the price for me");
  assert.match(offered.body, /Nothing is saved until you tap Watch price/);
  assert.equal(await watches(from), 0);
  const confirmed = await send(from, button(offered, "Watch price"), "interactive");
  assert.match(confirmed.body, /If its Neo price drops below NGN 30,000\.00/);
  return confirmed;
}

type Sent = Parameters<typeof mockWhatsAppProvider.sendMessage>[0];
/** One server lifetime with the price watch composed, on the mock provider. */
async function runServer(sent: Sent[], until: () => boolean) {
  const { createAppServer } = await import("../src/entry/dev-server");
  const server = createAppServer({ db, env, priceDropQualification: { routeId: route.routeId, stillValid: () => true, freeServiceMessage: async () => true },
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      sent.push(message);
      return { providerMessageId: `wamid.${randomUUID()}` };
    } } });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (let n = 0; n < 150 && !until(); n += 1) await delay(100);
    await delay(2_500);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await delay(500);
  }
}
const covered = async () => true;

test("a consented watch sends one free-form notice after a real price drop, also across a restart", async () => {
  const from = phone();
  const variantId = await listed("Okra Runner Sneakers");
  await watch(from, "Okra Runner Sneakers");
  await openWindow(from);
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 0, "no drop, no notice");

  await setPrice(variantId, 2_500_000);
  const sent: Sent[] = [];
  await runServer(sent, () => sent.length > 0);
  await setPrice(variantId, 2_000_000);
  await runServer(sent, () => false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.messageType, "text");
  assert.equal(sent[0]!.toPhoneNumber, from);
  assert.match(sent[0]!.body!, /price of an item you are watching on Neo has dropped/);
  assert.equal(await notices(from), 1);
});

test("a closed window, an uncovered send, a recovered price or a stopped watch publish nothing", async () => {
  const from = phone();
  const variantId = await listed("Yam Court Sneakers");
  const confirmed = await watch(from, "Yam Court Sneakers");
  await setPrice(variantId, 2_500_000);
  const page = () => sweepPriceDrops(db, { route, covered });
  await openWindow(from, new Date(Date.now() - 25 * 3_600_000));
  await page();
  await openWindow(from);
  await sweepPriceDrops(db, { route, covered: async () => false });
  await setPrice(variantId, 3_000_000);
  await page();
  await setPrice(variantId, 2_500_000);
  const other = phone();
  await send(other, "Hi Neo");
  await send(other, button(confirmed, "Stop watching"), "interactive");
  assert.equal(await watches(from), 1, "only the owner's tap stops it");
  assert.match((await send(from, button(confirmed, "Stop watching"), "interactive", false)).body, /^Stopped/);
  await openWindow(from);
  await page();
  assert.equal(await notices(from), 0);
});

test("stop price alerts withdraws consent before anything is published", async () => {
  const from = phone();
  const variantId = await listed("Plantain Sneakers");
  await watch(from, "Plantain Sneakers");
  await send(from, "stop price alerts");
  await openWindow(from);
  await setPrice(variantId, 2_500_000);
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 0);
});

test("one tap watches one item: a stopped watch or an item saved another way is not watched", async () => {
  const from = phone();
  const first = await listed("Garri Sneakers");
  const saved = await listed("Beans Sneakers");
  const second = await listed("Millet Sneakers");
  await watch(from, "Garri Sneakers");
  await send(from, "stop price alerts");
  const buyerId = await participant(from);
  const product = (await db.queryOne<{ product_id: string }>("SELECT product_id FROM product_variants WHERE id = $1", [saved]))!;
  await saveBuyerIntent(db, { buyerId, intentType: "product", productId: product.product_id, productVariantId: saved });
  await watch(from, "Millet Sneakers");
  assert.equal(await watches(from), 1);
  await openWindow(from);
  for (const variantId of [first, saved, second]) await setPrice(variantId, 2_500_000);
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 1);
});

test("after a stop, a tap gives the reason and saves nothing", async () => {
  const from = phone();
  await listed("Fonio Sneakers");
  await watch(from, "Fonio Sneakers");
  const buyerId = await participant(from);
  await recordProviderMarketingOptOut(db, buyerId);
  assert.equal(await watches(from), 0);
  const tap = await handlePriceWatchTap(db, buyerId, "price-watch:start:any", false, String);
  assert.match(tap.body, /WhatsApp has marketing messages from Neo stopped/);
  assert.equal(await watches(from), 0);
});

test("a notice that was never sent does not use up the watch", async () => {
  const from = phone();
  const variantId = await listed("Acha Sneakers");
  await watch(from, "Acha Sneakers");
  await openWindow(from);
  await setPrice(variantId, 2_500_000);
  await sweepPriceDrops(db, { route, covered });
  const buyerId = await participant(from);
  await db.execute("UPDATE neo_notification_intents SET suppressed_reason = 'match_stale' WHERE participant_id = $1", [buyerId]);
  await db.execute("UPDATE neo_notification_deliveries SET state = 'suppressed' WHERE participant_id = $1", [buyerId]);
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 1, "nothing new until the person writes again");
  await delay(20);
  await openWindow(from);
  await sweepPriceDrops(db, { route, covered });
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 2);
});

test("a notice WhatsApp refused is not sent again", async () => {
  const from = phone();
  const variantId = await listed("Ofada Sneakers");
  await watch(from, "Ofada Sneakers");
  await openWindow(from);
  await setPrice(variantId, 2_500_000);
  await sweepPriceDrops(db, { route, covered });
  const buyerId = await participant(from);
  await db.execute("UPDATE neo_notification_deliveries SET state = 'failed', reason_code = 'provider_rejected' WHERE participant_id = $1", [buyerId]);
  await delay(20);
  await openWindow(from);
  await sweepPriceDrops(db, { route, covered });
  assert.equal(await notices(from), 1);
});

test("evidence that runs out stops the send at the last check", async () => {
  const runtime = composePriceDropDelivery(db, env, new Map([[route.routeId, route]]), new Map([[route.routeId, mockWhatsAppProvider]]),
    new Map([[route.routeId, propertyCertificationTarget(env, route, "mock")]]),
    { runtime: { enabled: false } as never, scope: false },
    { routeId: route.routeId, stillValid: (at) => at < "2027-01-02T00:00:00.000Z", freeServiceMessage: async () => true })!.runtime;
  const intents = [{ eventType: "price_drop" }] as never;
  assert.equal(runtime.stillAuthorised!(intents, "2027-01-01T23:59:59.999Z"), true);
  assert.equal(runtime.stillAuthorised!(intents, "2027-01-02T00:00:00.000Z"), false);
});

test("nothing is offered or composed unless it is switched on", async () => {
  const from = phone();
  await listed("Cassava Sneakers");
  await send(from, "Hi Neo");
  await send(from, "Find me Cassava Sneakers");
  const refused = await send(from, "Watch the price for me", "text", false);
  assert.equal(buttons(refused).some((item) => item.title === "Watch price"), false);
  assert.equal(await watches(from), 0);

  const staging = { APP_ENV: "staging", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "12345", META_WHATSAPP_PHONE_NUMBER_ID: "12346" } as RuntimeEnv;
  assert.equal(stagingPriceDropAlertEvidence(staging), undefined);
  const evidence = { routeId: "commerce-primary", accountId: "12345", phoneNumberId: "12346",
    verifiedAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-07T00:00:00Z" };
  assert.ok(stagingPriceDropAlertEvidence({ ...staging, STAGING_PRICE_DROP_ZERO_CHARGE: JSON.stringify(evidence) }));
  for (const wrong of [{ ...evidence, phoneNumberId: "999" }, { ...evidence, expiresAt: "2027-01-09T00:00:00Z" }, { ...evidence, extra: 1 }]) {
    assert.equal(stagingPriceDropAlertEvidence({ ...staging, STAGING_PRICE_DROP_ZERO_CHARGE: JSON.stringify(wrong) }), undefined);
  }
});
