import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockCatalogueAiProvider } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { photoPermission } from "../../../whatsapp/neo-commerce/src/photo-permission";
import { createProduct, createProductVariant, publishProduct, searchPublishedProducts } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { extractHomesFollowUpDemandCriteria, isHomesSupplyIntent, type HomesDemandContext } from "../src/homes/homes-language";
import { asksAboutWebAccess, redactedConversationHistory } from "../src/shared/conversation-about-neo";
import { redactConversationText } from "../src/shared/conversation-shadow";
import { buyerSearchQuery, emptyCommerceSessionState } from "../src/shared/conversation-state";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createMockWhatsAppSignature, redactSensitiveIdentityEvent } from "../src/shared/whatsapp-provider";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";
import { inOrder, inOrderOnOneLine } from "../src/shared/words-in-order";

const now = "2026-12-26T10:00:00.000Z";
const gap = " ".repeat(30);
const answering: HomesDemandContext = { allowBareBudget: true, pendingBudget: { minorUnits: 200_000_000 } };
const homes = (body: string, context?: HomesDemandContext) => extractHomesFollowUpDemandCriteria(body, now, context).criteria;
const product = (body: string) => buyerSearchQuery(body, emptyCommerceSessionState(now));

test("long runs of the same character do not change what a message means", () => {
  const letters = "a".repeat(500);
  assert.equal(redactConversationText(`${letters} me.you+x@mail.co.uk, a@b ${letters}@neo.ng code${gap}:${gap}abc123`),
    `${letters} [redacted-email], a@b [redacted-email] [redacted-secret]`);

  assert.deepEqual(homes(`yes${gap}a year${gap}please${gap}!${gap}`, answering), homes("yes a year please!", answering));
  assert.equal(homes("yes a year please!", answering).maxRentMinorUnits, 200_000_000);

  assert.equal(homes(`2 bedroom flat in Yaba${gap}budget 2m yearly`).areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after landlord has approved").areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after approval").areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after rain and approved").areaLabel, "Yaba after rain and approved");
  assert.equal(homes("flat in Yaba after approved5").areaLabel, "Yaba after approved5");

  assert.equal(product("I asked for red  shoes, not bags"), "red  shoes");
  assert.equal(product(`I asked for a gown${gap}but you're showing shoes`), "gown");
  assert.equal(product("asked for bags\nI asked for shoes."), "shoes");
  const unnamed = `I asked for${gap}but you're showing shoes\nasked for bags.`;
  assert.equal(product(unnamed), unnamed);

  assert.equal(homes("flat in Yaba after landlord’s agent approved").areaLabel, "Yaba");
  const { maxRentMinorUnits, maxRentPeriod } = homes("flat 300k, monthly 200k");
  assert.deepEqual([maxRentMinorUnits, maxRentPeriod], [20_000_000, "monthly"]);
  const blank = "I asked for a  , ok\nasked for bags.";
  assert.equal(product(blank), blank);

  const event = { eventId: "1", providerMessageId: "1", fromPhoneNumber: "+2348011111111", messageType: "text", rawPayload: {}, body: "provider token is ab12xy" } as const;
  assert.equal(redactSensitiveIdentityEvent(event).body, "provider token is [REDACTED SECRET]");
  assert.equal(redactedConversationHistory({ recent: [{ from: "person", text: "see a..b.co/x" }] }).recent[0]?.text, "see a..[link]");

  assert.equal(asksAboutWebAccess("Neo, can you search the web?!.."), true);
  assert.equal(asksAboutWebAccess("Neo, I like the web..."), false);
});

test("shop messages go to the same place as before", async (t) => {
  let intent = "order_tracking";
  t.mock.method(globalThis, "fetch", async () => Response.json({ output_text: JSON.stringify({
    intent, roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
    needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test",
  }) }));
  const planner = createOpenAiConversationPlanner({ apiKey: "test-key", model: "test-model", baseUrl: "https://api.openai.test/v1" });
  const planned = async (body: string, ownsShop = false) => (await planner.plan({
    offered: capabilitiesForTurn({ commerceEnabled: true, ownsShop }),
    body, messageType: "text", session: { roleContext: "buyer", currentIntent: "unknown", state: "identified" }, capabilities: [],
  })).intent;
  // "confirm" and "payment" stand in different sentences, so this is no request to change a payment.
  assert.equal(await planned("Please confirm. My payment is late, I want a refund"), "order_tracking");
  assert.equal(await planned("Please confirm my payment, I want a refund"), "unknown");
  assert.equal(await planned("my shop needs verification"), "order_tracking");
  assert.equal(await planned("verify my shop", true), "seller_registration");

  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348044444499", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Bag Shop", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Bag Shop", slug: "bag-shop", status: "active" });
    const bag = await createProduct(db, { storeId: store.id, title: "Leather Bag", category: "fashion", basePrice: 1_000_000 });
    await createProductVariant(db, { productId: bag.id, sku: "BAG", name: "Default", price: 1_000_000, initialStock: 5 });
    await publishProduct(db, bag.id);
    // The bag names no place, so it is found only when both words are read as a place.
    assert.deepEqual((await searchPublishedProducts(db, "bags in Yaba, Lagos")).map((found) => found.product.title), ["Leather Bag"]);

    const send = async (fromPhoneNumber: string, plan: string, body: string) => {
      intent = plan;
      const rawBody = JSON.stringify({ eventId: body, providerMessageId: `${body}-message`, fromPhoneNumber, messageType: "text", body });
      const { session } = await ingestWhatsAppWebhook(db, {
        rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, identityHashSecret: "test-key",
      });
      return { state: session.state, results: (session.metadata as { buyerDiscovery?: unknown }).buyerDiscovery };
    };
    assert.equal((await send(owner.phoneNumber, "unknown", "Check my shop status")).state, "seller_workspace_status_unverified");
    const buyer = "+2348022222222";
    assert.ok((await send(buyer, "buyer_discovery", "show me a leather bag")).results);
    // Leaving the shopping chat for privacy also puts the search results away.
    const asked = await send(buyer, "privacy_request", "delete all my data");
    assert.equal(asked.state, "privacy_request_confirmation_pending");
    assert.equal(asked.results, undefined);
  } finally {
    await db.close();
  }
});

test("a labelled product name ends before its price", async () => {
  const draft = await mockCatalogueAiProvider.generateProductDraft({
    body: "name: red shoe price 5k stock 3", messageType: "text", merchant: { category: "fashion" },
  } as Parameters<typeof mockCatalogueAiProvider.generateProductDraft>[0]);
  assert.equal(draft.title, "Red Shoe");
});

test("words in order are found across lines, or only within one line", () => {
  const show = /\b(?:show|list)\b/i, shop = /\bshop\b/i, status = /\bstatus\b/i;
  for (const [text, across, within] of [
    ["show my shop status", true, true], ["show my\nshop status", true, false], ["status of my shop, show", false, false],
    ["shop show shop\nstatus list shop status", true, true], ["show shop", false, false], ["", false, false],
  ] as const) {
    assert.equal(inOrder(text, show, shop, status), across, text);
    assert.equal(inOrderOnOneLine(text, show, shop, status), within, text);
  }
});

test("the work to read a message grows in step with its length", () => {
  const repeat = (part: string) => (length: number) => part.repeat(Math.ceil(length / part.length)).slice(0, length);
  const spaces = (start: string, end: string) => (length: number) => start + " ".repeat(length) + end;
  const readings: [name: string, read: (message: string) => unknown, message: (length: number) => string][] = [
    ["one unbroken run of letters", redactConversationText, repeat("a")],
    ["spaces after a code word", redactConversationText, spaces("code", "ab")],
    ["spaces in a budget answer", (message) => homes(message, answering), spaces("yes", "x")],
    ["spaces inside a budget answer", (message) => homes(message, answering), spaces("x", "x")],
    ["spaces in a new budget", (message) => homes(message, { allowBareBudget: true, replacingBudget: true }), spaces("yes", "x")],
    ["spaces after an area", homes, spaces("flat in Yaba", "x")],
    ["conditions that are never approved", homes, repeat("in after ")],
    ["spaces between amounts", homes, spaces("under 5k, ", "x 6k")],
    // Shorter, because a mistake here costs the cube of the length: minutes instead of seconds.
    ["no product named", product, (length) => spaces("I asked for", "x")(length / 8)],
    // Longer, because a mistake here costs little for each character.
    ["products named again and again", product, (length) => repeat("I asked for shoes ")(length * 4)],
    ["dots inside a question", asksAboutWebAccess, (length) => `a${".".repeat(length)}b`],
    ["words that start a request", isHomesSupplyIntent, repeat("list ")],
    ["words that could refuse a photo", photoPermission, repeat("stop avoid never ")],
    ["a photo named again and again", photoPermission, repeat("use my photo and it ")],
    ["things that cannot be found", photoPermission, repeat("i can't find the one ")],
  ];
  // CPU time of this thread, not time on the clock, so a busy machine does not count. Some machines count it in steps of a millisecond or
  // more, so both sides read the same number of characters: one long message, or sixteen short ones. The best of a few runs leaves out one-off work.
  const cost = (read: (message: string) => unknown, message: string, times: number) => Math.min(...Array.from({ length: 5 }, () => {
    const before = process.threadCpuUsage();
    for (let time = 0; time < times; time++) read(message);
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  }));
  for (const [name, read, message] of readings) {
    const short = cost(read, message(1_024), 16), long = cost(read, message(16_384), 1);
    // The same work when it grows in step with the length. Starting again from every character makes the long one sixteen times as much.
    assert.ok(long < Math.max(short, 3_000) * 3, `${name}: ${short} µs for sixteen short messages, ${long} µs for one that is sixteen times as long`);
  }
});
