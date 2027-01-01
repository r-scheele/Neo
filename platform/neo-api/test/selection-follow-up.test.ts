import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { createOpenAiConversationPlanner, getChatSession, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

/**
 * After someone picks a product, only a turn that names something new may replace it. "OK Thanks Mug" is in stock on
 * purpose: an acknowledgement that happens to match an item is still an acknowledgement. No live model is called; the
 * hosted planner runs against a scripted response, so this says nothing about how often a real model plans this way.
 */
const SELLER = "+2348040000000";

async function shop(t: TestContext, kind: "hosted" | "rule") {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: SELLER, roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Pick Store", phoneNumber: SELLER, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Pick Store", category: "beauty", whatsappNumber: SELLER, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Pick Store", slug: "pick-store", status: "active" });
  for (const title of ["Glow Serum", "Night Serum", "Black shoes", "OK Thanks Mug"]) {
    const product = await createProduct(db, { storeId: store.id, title, category: "beauty", basePrice: 8_500_00 });
    await createProductVariant(db, { productId: product.id, sku: `SKU-${product.id}`, name: "Default", price: 8_500_00, initialStock: 5 });
    await publishProduct(db, product.id);
  }
  let reply: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async () => reply
    ? Response.json({ id: "r", output_text: JSON.stringify(reply), output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(reply) }] }] })
    : new Response("{}", { status: 500 }));
  const hosted = createOpenAiConversationPlanner({ apiKey: "offline", baseUrl: "http://model.invalid/v1" });
  let sessionId = "";
  /** `plan` is what the model answers; null is an outage. By default it plans shopping and names nothing. */
  const say = async (body: string, plan: Record<string, unknown> | null = {}) => {
    reply = plan ? { intent: "buyer_discovery", roleContext: "buyer", confidence: 0.99, replyMode: "text", action: "none", selectionIndex: 0,
      needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "scripted", ...plan } : undefined;
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-m`, fromPhoneNumber: "+2348070000001", messageType: "text", body });
    const result = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: kind === "hosted" || !sessionId ? hosted : mockConversationPlanner });
    sessionId = result.session.id;
    return result.outboundMessage?.body ?? "";
  };
  const picked = async () => {
    const { buyerDiscovery: found } = (await getChatSession(db, sessionId)).metadata as {
      buyerDiscovery?: { selectedVariantId?: string; recommendations?: Array<{ variantId: string; title: string }> } };
    return { selected: found?.recommendations?.find((item) => item.variantId === found.selectedVariantId)?.title, shown: found?.recommendations?.map((item) => item.title) ?? [] };
  };
  await say("show me serum", named("serum"));
  const [first, second] = (await picked()).shown;
  assert.ok(first && second, "two serums are listed");
  await say("2", { selectionIndex: 2 });
  assert.equal((await picked()).selected, second);
  return { say, picked, first, second };
}
const named = (productQuery: string) => ({ extractedEntities: { productQuery } });

// The path people are on: the hosted planner calls it shopping and names nothing.
for (const kind of ["hosted", "rule"] as const) {
  test(`${kind} planner: an acknowledgement that matches stock keeps the product picked before it`, async (t) => {
    const { say, picked, second } = await shop(t, kind);
    const thanks = await say("ok thanks");
    assert.doesNotMatch(thanks, /Mug|couldn.t find/i);
    assert.equal((await picked()).selected, second);
    assert.match(await say("add it to my cart"), new RegExp(second));
    assert.equal((await picked()).selected, second);
  });

  test(`${kind} planner: a repeated number picks from the same list`, async (t) => {
    const { say, picked, first, second } = await shop(t, kind);
    assert.match(await say("2"), new RegExp(second));
    assert.equal((await picked()).selected, second);
    assert.match(await say("1"), new RegExp(first));
    assert.equal((await picked()).selected, first);
    await say("does that one come in a bigger bottle for my mum");
    assert.equal((await picked()).selected, first);
  });

  test(`${kind} planner: an explicit new search replaces the pick`, async (t) => {
    const { say, picked } = await shop(t, kind);
    await say("find black shoes", named("black shoes"));
    assert.deepEqual(await picked(), { selected: undefined, shown: ["Black shoes"] });
  });
}

test("hosted planner: a bare product it names is a new search, and an honest no-result when there is none", async (t) => {
  const { say, picked } = await shop(t, "hosted");
  await say("black shoes", named("black shoes"));
  assert.deepEqual((await picked()).shown, ["Black shoes"]);
  assert.match(await say("purple kettle", named("purple kettle")), /couldn.t find .*purple kettle/i);
});

test("rule planner: a bare product after a pick gets a clear question and keeps the pick", async (t) => {
  const { say, picked, second } = await shop(t, "rule");
  const reply = await say("black shoes");
  assert.match(reply, new RegExp(second));
  assert.match(reply, /\?/);
  assert.equal((await picked()).selected, second);
});

test("a model outage after a pick changes nothing", async (t) => {
  const { say, picked, second } = await shop(t, "hosted");
  await say("ok thanks", null);
  assert.equal((await picked()).selected, second);
});
