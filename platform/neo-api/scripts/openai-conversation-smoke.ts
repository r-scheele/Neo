import assert from "node:assert/strict";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { envSourceFromDotEnv } from "../src/shared/env";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const env = envSourceFromDotEnv();
const apiKey = env.OPENAI_API_KEY?.trim();
if (!apiKey) throw new Error("OPENAI_API_KEY is required for the live conversation smoke test.");

const planner = createOpenAiConversationPlanner({
  apiKey,
  baseUrl: env.AI_DRAFT_BASE_URL,
  model: env.AI_DRAFT_MODEL,
  requestTimeoutMs: 30_000,
});
const db = openTestDatabase();
let sequence = 0;

async function ingest(phoneNumber: string, body: string) {
  sequence += 1;
  const eventId = `openai-conversation-smoke-${sequence}`;
  const rawBody = JSON.stringify({
    eventId,
    providerMessageId: `${eventId}-message`,
    fromPhoneNumber: phoneNumber,
    messageType: "text",
    body,
  });
  return await ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    conversationPlanner: planner,
    assistantDialoguePolicyEnabled: true,
    assistantGroundedResponseEnabled: true,
  });
}

async function startShopping(phoneNumber: string) {
  const result = await ingest(phoneNumber, "Shop products");
  const interactive = result.outboundMessage?.rawPayload as {
    interactive?: { type?: string; sections?: Array<{ rows?: Array<{ id?: string }> }> };
  } | undefined;
  assert.equal(result.session.state, "buyer_discovery_search");
  assert.equal(interactive?.interactive?.type, "list");
  assert.deepEqual(interactive?.interactive?.sections?.[0]?.rows?.map((row) => row.id), [
    "Fashion",
    "Beauty",
    "Food",
    "Gadgets",
    "Home",
    "Deals",
  ]);
}

try {
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348045555500", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Sound House",
    category: "gadgets",
    whatsappNumber: owner.phoneNumber,
    status: "active",
  });
  const store = await createStore(db, { merchantId: merchant.id, name: "Sound House", slug: "sound-house-smoke", status: "active" });
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Harman Kardon Onyx Studio 8 Speaker",
    category: "speakers",
    basePrice: 185_000_00,
  });
  await createProductVariant(db, { productId: product.id, sku: "ONYX-SMOKE-8", name: "Black", price: 185_000_00, initialStock: 3 });
  await publishProduct(db, product.id);
  for (const [title, price, sku] of [
    ["Budget Air Fryer", 28_000_00, "AIR-SMOKE-28000"],
    ["Compact Air Fryer", 35_000_00, "AIR-SMOKE-35000"],
    ["Premium Air Fryer", 45_000_00, "AIR-SMOKE-45000"],
  ] as const) {
    const airFryer = await createProduct(db, { storeId: store.id, title, category: "home", basePrice: price });
    await createProductVariant(db, { productId: airFryer.id, sku, name: "Default", price, initialStock: 3 });
    await publishProduct(db, airFryer.id);
  }

  await startShopping("+2348025555501");
  const exact = await ingest("+2348025555501", "Onyx speaker");
  assert.equal(exact.session.state, "buyer_discovery_results");
  assert.deepEqual(exact.recommendations?.map((item) => item.title), ["Harman Kardon Onyx Studio 8 Speaker"]);
  assert.doesNotMatch(exact.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);
  console.log("PASS exact product request searches after the shopping prompt");

  await startShopping("+2348025555505");
  const priceRange = await ingest("+2348025555505", "Is there an air fryer between 30k to 40k?");
  assert.equal(priceRange.session.state, "buyer_discovery_results");
  assert.deepEqual(priceRange.recommendations?.map((item) => item.title), ["Compact Air Fryer"]);
  console.log("PASS Nigerian price shorthand reaches catalogue search as an exact naira range");

  await startShopping("+2348025555502");
  const typo = await ingest("+2348025555502", "Oynx speker");
  assert.equal(typo.session.state, "buyer_discovery_results");
  assert.deepEqual(typo.recommendations?.map((item) => item.title), ["Harman Kardon Onyx Studio 8 Speaker"]);
  assert.doesNotMatch(typo.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);
  console.log("PASS obvious spelling mistakes are corrected before catalogue search");

  await startShopping("+2348025555503");
  const uncertain = await ingest("+2348025555503", "I want the speaker, I think it is called Onyx or Onix");
  assert.doesNotMatch(uncertain.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);
  if (uncertain.session.state === "buyer_discovery_clarification") {
    assert.match(uncertain.outboundMessage?.body ?? "", /did you mean.*onyx.*onix/i);
  } else {
    assert.equal(uncertain.session.state, "buyer_discovery_results");
    assert.deepEqual(uncertain.recommendations?.map((item) => item.title), ["Harman Kardon Onyx Studio 8 Speaker"]);
  }
  console.log("PASS uncertain spelling is either grounded to a result or receives one targeted question");

  await startShopping("+2348025555504");
  const unavailable = await ingest("+2348025555504", "Bose SoundLink Max speaker");
  assert.equal(unavailable.session.state, "buyer_discovery_no_results");
  assert.match(unavailable.outboundMessage?.body ?? "", /couldn’t find.*in stock right now/i);
  assert.doesNotMatch(unavailable.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);
  assert.equal(unavailable.outboundMessage?.messageType, "interactive");
  assert.deepEqual((unavailable.outboundMessage?.rawPayload as {
    interactive?: { sections?: Array<{ rows?: Array<{ id?: string }> }> };
  } | undefined)?.interactive?.sections?.[0]?.rows?.map((row) => row.id), ["Fashion", "Beauty", "Food", "Gadgets", "Home", "Deals"]);
  console.log("PASS a complete unavailable-product request receives a truthful no-stock result");

  const literalFollowUp = await ingest("+2348025555504", "Okay, how about Fitbit air?");
  assert.equal(literalFollowUp.session.state, "buyer_discovery_no_results");
  assert.match(literalFollowUp.outboundMessage?.body ?? "", /couldn’t find.*Fitbit Air.*in stock right now/i);
  assert.doesNotMatch(literalFollowUp.outboundMessage?.body ?? "", /air fryer|did you mean/i);
  assert.equal(literalFollowUp.outboundMessage?.messageType, "interactive");
  assert.deepEqual((literalFollowUp.outboundMessage?.rawPayload as {
    interactive?: { sections?: Array<{ rows?: Array<{ id?: string }> }> };
  } | undefined)?.interactive?.sections?.[0]?.rows?.map((row) => row.id), ["Fashion", "Beauty", "Food", "Gadgets", "Home", "Deals"]);
  console.log("PASS a concrete no-results follow-up is searched literally without a cross-category clarification");

  console.log("Live OpenAI full-conversation smoke test passed 6/6 scenarios.");
} finally {
  await db.close();
}
