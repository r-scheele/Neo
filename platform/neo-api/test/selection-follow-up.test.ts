import "./support/block-network";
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

async function shop(t: TestContext, kind: "hosted" | "rule", stored = true) {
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
  // Every catalogue search reads the sellable rows, so counting those reads shows whether a turn searched at all.
  let searches = 0;
  const counted = (target: typeof db): typeof db => new Proxy(target, { get(object, key) {
    const value = Reflect.get(object, key) as unknown;
    if (key === "query") return (sql: string, params?: unknown[]) => {
      if (/FROM products\s+INNER JOIN product_variants[\s\S]+merchant_system_connections/.test(sql)) searches += 1;
      return object.query(sql, params);
    };
    if (key === "transaction") return (action: (inner: typeof db) => Promise<unknown>, options?: { requireTopLevel?: boolean }) => object.transaction((inner) => action(counted(inner)), options);
    return typeof value === "function" ? value.bind(object) : value;
  } });
  let reply: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async () => reply
    ? Response.json({ id: "r", output_text: JSON.stringify(reply), output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(reply) }] }] })
    : new Response("{}", { status: 500 }));
  const hosted = createOpenAiConversationPlanner({ apiKey: "offline", baseUrl: "http://model.invalid/v1" });
  let sessionId = "";
  /** `plan` is what the model answers; null is an outage. By default it plans shopping and names nothing. */
  const say = async (body: string, plan: Record<string, unknown> | null = {}, options: { buyerCheckoutFlowEnabled?: boolean } = {}) => {
    reply = plan ? { intent: "buyer_discovery", roleContext: "buyer", confidence: 0.99, replyMode: "text", action: "none", selectionIndex: 0,
      needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "scripted", ...plan } : undefined;
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-m`, fromPhoneNumber: "+2348070000001", messageType: "text", body });
    searches = 0;
    const result = await ingestWhatsAppWebhook(counted(db), { rawBody, signature: createMockWhatsAppSignature(rawBody),
      ...options, buyerCheckoutFlowId: "checkout-flow", identityHashSecret: "offline-flow-secret",
      conversationPlanner: kind === "hosted" || !sessionId ? hosted : mockConversationPlanner });
    sessionId = result.session.id;
    return result.outboundMessage?.body ?? "";
  };
  const picked = async () => {
    const { buyerDiscovery: found } = (await getChatSession(db, sessionId)).metadata as {
      buyerDiscovery?: { selectedVariantId?: string; recommendations?: Array<{ variantId: string; title: string }> } };
    return { selected: found?.recommendations?.find((item) => item.variantId === found.selectedVariantId)?.title, shown: found?.recommendations?.map((item) => item.title) ?? [] };
  };
  // A plan that uses the search tool, as live plans do, also stores the result list that "the first one" is looked up in.
  await say("show me serum", { ...named("serum"), ...(stored ? {} : { requiredTools: [] }) });
  const lists = await db.queryOne<{ n: string }>("SELECT count(*) AS n FROM conversation_outcomes WHERE outcome_type = 'results'");
  assert.equal(Number(lists!.n), stored ? 1 : 0);
  const [first, second] = (await picked()).shown;
  assert.ok(first && second, "two serums are listed");
  await say("2", { selectionIndex: 2 });
  assert.equal((await picked()).selected, second);
  return { db, say, picked, first, second, searches: () => searches };
}
const named = (productQuery: string) => ({ extractedEntities: { productQuery }, intents: [{ type: "search_products", confidence: 0.99 }], requiredTools: ["search_products"] });

// The path people are on: the hosted planner calls it shopping and names nothing.
for (const kind of ["hosted", "rule"] as const) {
  test(`${kind} planner: an acknowledgement that matches stock keeps the product picked before it`, async (t) => {
    const { db, say, picked, second, searches } = await shop(t, kind);
    const thanks = await say("ok thanks");
    assert.doesNotMatch(thanks, /Mug|couldn.t find/i);
    assert.equal((await picked()).selected, second);
    assert.equal(searches(), 0, "nothing is searched");
    // Typed words do not fill a cart: Neo explains how to add the product it still holds.
    assert.match(await say("add it to my cart"), new RegExp(second));
    assert.equal(searches(), 0);
    // The next real step is checkout, and it opens with that exact variant.
    await say("continue checkout", {}, { buyerCheckoutFlowEnabled: true });
    const flows = await db.query<{ state_redacted_json: string }>("SELECT state_redacted_json FROM whatsapp_flow_sessions");
    assert.equal(flows.length, 1);
    const variant = await db.queryOne<{ id: string }>("SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.title = $1", [second]);
    assert.deepEqual((JSON.parse(flows[0]!.state_redacted_json) as { recoveryItems: unknown }).recoveryItems, [{ productVariantId: variant!.id, quantity: 1 }]);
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

test("hosted planner: a position the shopper did not give never switches the pick", async (t) => {
  const { say, picked, first, second, searches } = await shop(t, "hosted");
  for (const body of ["ok thanks", "lovely", "does that one come in blue glass", "was mine the third one sold today?"]) {
    await say(body, { selectionIndex: 1, requiredTools: ["search_products"] });
    assert.equal((await picked()).selected, second, body);
    // "That one" is the pick, looked up again so its price and stock are current. Nothing else reads the catalogue.
    if (!body.includes("that one")) assert.equal(searches(), 0, body);
  }
  // The shopper's own number wins over the planner's, and their own words for a position still switch.
  assert.match(await say("2", { selectionIndex: 1 }), new RegExp(second));
  assert.equal((await picked()).selected, second);
  await say("The first one, please.", { selectionIndex: 2 });
  assert.equal((await picked()).selected, first);
  // A wrong position does not take over a question about group deals either.
  for (const body of ["is there a group deal?", "any group deals?"]) assert.match(await say(body, { selectionIndex: 2 }), /active group deal/i, body);
});

// Talking about an option is not choosing it, even when the plan reads the same position.
for (const stored of [true, false]) {
  test(`hosted planner: a position inside a sentence keeps the pick and says how to switch (${stored ? "stored" : "no stored"} result list)`, async (t) => {
    const { say, picked, first, second, searches } = await shop(t, "hosted", stored);
    for (const body of ["Was the first one I bought refunded?", "The first one is not what I want.", "Was the first one made locally?", "How much is the first one?", "The first one looks good. How do I pay?"]) {
      const reply = await say(body, { selectionIndex: 1 });
      assert.equal((await picked()).selected, second, body);
      assert.match(reply, new RegExp(`${second} is still your choice`), body);
      assert.match(reply, new RegExp(`${first}, reply 1`), body);
      assert.equal(searches(), 0, body);
    }
    // The number it offers does switch.
    assert.match(await say("1"), new RegExp(first));
    assert.equal((await picked()).selected, first);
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
