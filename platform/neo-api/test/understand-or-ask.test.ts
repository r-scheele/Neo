// Neo asks when it cannot tell what someone means, and does nothing else until it can.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner, normalizeConversationPlan } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner, ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockPaymentProvider } from "../src/shared/payments";
import type { WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
let phones = 0;
const person = () => "+23480111196" + String(phones++).padStart(2, "0");
const SALE = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
const ASK = "Do you want to change your price, or ask what yours is worth?";
const FIXED = "I’m not sure what you mean. Can you say it another way, or tell me what you want me to do?";
// A reading that also fills in a search, to show that none of it is acted on.
const UNCLEAR = { unclear: true, clarificationQuestion: ASK, intent: "buyer_discovery", roleContext: "buyer", extractedEntities: { productQuery: "laptop" } } as Partial<ConversationPlan>;

async function send(phone: string, body: string, options: { plan?: Partial<ConversationPlan>; fails?: boolean; tap?: boolean; seen?: ConversationPlannerInput[]; commerce?: boolean; assist?: ConversationPlanner["assist"] } = {}) {
  const eventId = randomUUID();
  const planner: ConversationPlanner = { ...mockConversationPlanner, ...(options.assist ? { assist: options.assist } : {}), plan: (input) => {
    options.seen?.push(structuredClone(input));
    if (options.fails) throw new Error("planner unavailable");
    return { ...(mockConversationPlanner.plan(input) as ConversationPlan), ...options.plan };
  } };
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, body, rawPayload: {}, messageType: options.tap ? "interactive" : "text" },
    conversationPlanner: planner, assistantToolsEnabled: Boolean(options.assist), commerceEnabled: options.commerce ?? true, privateTurnsEnabled: true, savedRequestsEnabled: true, homesBrowseTenantId: "neo-homes",
    reminderDeliveryAvailable: async () => true, ownerEntry: async () => "https://example.test/sell",
    identityHashSecret: "test-only-replay-key-of-enough-length", paymentProvider: { ...mockPaymentProvider, name: "paystack" },
    logisticsProvider: mockLogisticsProvider, appUrl: "https://example.test",
  });
  const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload | undefined)?.interactive;
  const buttons = controls?.type === "button" ? controls.buttons : [];
  return { text: result.outboundMessage?.body ?? "", state: result.session.state, id: (title: string) => {
    const button = buttons.find((item) => item.title === title);
    assert.ok(button, `${title} in: ${result.outboundMessage?.body}`);
    return button.id;
  } };
}

test("a model that did not understand is marked unclear", () => {
  const output = { intent: "unknown", roleContext: "unknown", replyMode: "text", action: "none" };
  assert.equal(normalizeConversationPlan({ ...output, understood: false }).unclear, true);
  assert.equal(normalizeConversationPlan({ ...output, understood: true }).unclear, undefined);
  assert.equal(normalizeConversationPlan(output).unclear, undefined);
});

test("an unclear message gets the question and nothing is searched or saved", async () => {
  const phone = person();
  assert.equal((await send(phone, "that laptop thing, do the one", { plan: UNCLEAR })).text, ASK);
  const searches = await db.query(`SELECT 1 FROM message_events WHERE direction = 'outbound' AND chat_session_id IN
    (SELECT id FROM chat_sessions WHERE user_id IN (SELECT id FROM users WHERE phone_number = $1))`, [phone]);
  assert.equal(searches.length, 1);
});

test("a question that fails the shape rules is replaced by a fixed one", async () => {
  assert.equal((await send(person(), "the thing", { plan: { ...UNCLEAR, clarificationQuestion: "Laptop? Or phone?" } })).text, FIXED);
});

test("what is already open stays open", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  assert.equal((await send(phone, "Make am the other one", { plan: UNCLEAR })).text, ASK);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, /Private draft · iPhone 13 .*350,000/);
});

test("the next reading is given Neo's question, and only straight after it", async () => {
  const phone = person();
  const seen: ConversationPlannerInput[] = [];
  await send(phone, "do the one", { plan: UNCLEAR, seen });
  await send(phone, "the first", { plan: { intent: "unknown", conversationalAct: "chat", needsClarification: false }, seen });
  await send(phone, "What is a good name for a cat?", { plan: { intent: "unknown", conversationalAct: "chat", needsClarification: false }, seen });
  assert.deepEqual(seen.map((input) => input.neoAsked), [undefined, ASK, undefined]);
});

test("a planner that failed is not reported as a message Neo did not understand", async () => {
  const text = (await send(person(), "do the one", { plan: UNCLEAR, fails: true })).text;
  assert.notEqual(text, FIXED);
  assert.notEqual(text, ASK);
});

test("exact commands do not depend on the reading", async () => {
  const phone = person();
  await send(phone, SALE);
  assert.notEqual((await send(phone, "My listings", { plan: UNCLEAR })).text, ASK);
  assert.notEqual((await send(phone, "STOP", { plan: UNCLEAR })).text, ASK);
});

// Phrases that wording rules inside the turn would otherwise act on.
const LOOSE = ["the second one no be am", "what of the second option matter", "abeg do that one", "my orders thing abeg", "that my cart thing", "go on with that other one", "forget that one abeg", "do the usual"];

test("no wording rule acts on a message that was not understood", async () => {
  const phone = person();
  await send(phone, "I want to sell");
  const before = await db.queryOne<{ state: string; metadata: string }>(
    "SELECT state, metadata_json::text AS metadata FROM chat_sessions WHERE user_id = (SELECT id FROM users WHERE phone_number = $1)", [phone]);
  const seen: ConversationPlannerInput[] = [];
  for (const body of LOOSE) {
    const reply = await send(phone, body, { plan: UNCLEAR, seen });
    assert.equal(reply.text, ASK, body);
    assert.equal(reply.state, before!.state, body);
  }
  const after = await db.queryOne<{ metadata: string }>(
    "SELECT metadata_json::text AS metadata FROM chat_sessions WHERE user_id = (SELECT id FROM users WHERE phone_number = $1)", [phone]);
  assert.equal(JSON.parse(after!.metadata).personalSalePrompt, JSON.parse(before!.metadata).personalSalePrompt);
});

test("a list of products on screen is not picked from by a message that was not understood", async () => {
  const owner = await createUser(db, { phoneNumber: "+2348011119690", roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Serums", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Serums", category: "beauty", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Serums", slug: "unclear-test-serums", status: "active" });
  for (const title of ["Night Serum", "Day Serum"]) {
    const product = await createProduct(db, { storeId: store.id, title, category: "beauty", images: ["https://example.test/serum.webp"], basePrice: 900_000 });
    await createProductVariant(db, { productId: product.id, sku: title.toUpperCase().replace(" ", "-"), name: "30ml", attributes: { size: "30ml" }, price: 900_000, initialStock: 2 });
    await publishProduct(db, product.id);
  }
  const phone = person();
  const shown = await send(phone, "show me serum", { plan: { intent: "buyer_discovery", roleContext: "buyer", extractedEntities: { productQuery: "serum" } } });
  assert.match(shown.text, /serum/i);
  for (const body of ["the second one no be am", "what of the second option matter", "abeg do that one", "my orders thing abeg"]) {
    const reply = await send(phone, body, { plan: UNCLEAR });
    assert.equal(reply.text, ASK, body);
    assert.equal(reply.state, shown.state, body);
  }
  // The list is still there for a message that is understood.
  assert.match((await send(phone, "the first one", { plan: { intent: "buyer_discovery", roleContext: "buyer" } })).text, /Serum/);
});

test("with shopping off, an unclear message still gets the question", async () => {
  assert.equal((await send(person(), "abeg do that one", { plan: UNCLEAR, commerce: false })).text, ASK);
});

test("with assistant tools on, the assistant never reads an unclear message", async () => {
  let asked = 0;
  const assist: ConversationPlanner["assist"] = async () => { asked += 1; throw new Error("not for an unclear message"); };
  assert.equal((await send(person(), "the other one dey better", { plan: UNCLEAR, assist })).text, ASK);
  assert.equal(asked, 0);
});

test("a home rule gives up a message the planner could not read", async () => {
  const LATER = "I need to think about the apartment, let’s come back to it later";
  for (const body of [LATER, "Remember my reply length: brief. " + LATER]) {
    const phone = person();
    await send(phone, "I need a 2 bedroom flat to rent in Yaba under 1,500,000 a year");
    const seen: ConversationPlannerInput[] = [];
    const reply = await send(phone, body, { plan: UNCLEAR, seen });
    assert.equal(seen.length, 1, body);
    assert.doesNotMatch(reply.text, /rent, buy or book/, body);
    assert.match(reply.text, body === LATER ? /change your price/ : /haven’t done the rest/, body);
  }
});

test("a message about a home is not taken by a watch rule", async () => {
  const home = { purpose: "start_home", intent: "unknown", extractedEntities: { size: "2 bedroom flat", maximumPriceNaira: 2_000_000 } } as Partial<ConversationPlan>;
  for (const body of ["Alert me when the price of a two bedroom flat drops", "Notify me when a 2 bedroom flat under 2m is available"])
    assert.match((await send(person(), body, { plan: home })).text, /^So far I have: 2 bedroom flat, up to ₦2,000,000 a year\. What area/, body);
});

test("a word such as bed or home never stops a sale or saved request that the planner could not read", async () => {
  for (const options of [{ fails: true }, { plan: UNCLEAR }]) {
    for (const thing of ["bed frame", "home theatre"]) {
      const sale = await send(person(), `I want to sell my ${thing}, fairly used, for 50k around Yaba`, options);
      assert.match(sale.text, /Save these details as a private draft/, thing);
      const wanted = await send(person(), `Find me a used ${thing} under 50k around Yaba and tell me when you find one`, options);
      const plain = await send(person(), "Find me a used fridge under 50k around Yaba and tell me when you find one", options);
      assert.equal(wanted.text, plain.text.replaceAll("fridge", thing), thing);
    }
  }
});

test("with the planner down, a message for a seller or about a job keeps its fixed answer", async () => {
  assert.match((await send(person(), "Contact the seller of the bed frame", { fails: true })).text, /I haven’t contacted anyone/);
  const phone = person();
  await send(phone, "I need a two bedroom flat", { plan: { purpose: "start_home", intent: "unknown", extractedEntities: { size: "two bedroom flat" } } as Partial<ConversationPlan> });
  assert.match((await send(phone, "I need a job in Lagos", { fails: true })).text, /can’t start a new job search/);
});

test("with the planner down, a word such as house or bed blocks no ordinary answer, and a request for a home is not guessed at", async () => {
  const ordinary = (await send(person(), "How do I clean my car?", { fails: true })).text;
  for (const body of ["How do I clean my house?", "My house is on fire, help", "Do you have bed sheets?", "I have a house party, any ideas?"]) assert.equal((await send(person(), body, { fails: true })).text, ordinary, body);
  for (const body of ["I’m looking for an apartment", "two bedroom flat in Yaba, 2m a year", "Two bedroom flat in Yaba, 2m a year, but don’t save it"]) assert.match((await send(person(), body, { fails: true })).text, /^I couldn’t read that just now, so nothing changed\./, body);
});

test("a message with an identity number, or sent while a person is helping, starts no home search", async () => {
  const seen: ConversationPlannerInput[] = [], home = { purpose: "start_home", intent: "unknown", extractedEntities: { location: "Yaba", size: "two bedroom flat" } } as Partial<ConversationPlan>;
  assert.match((await send(person(), "I need a two bedroom flat in Yaba", { plan: home })).text, /So far I have: two bedroom flat, Yaba/);
  const number = await send(person(), "I need a two bedroom flat in Yaba. My NIN is 12345678901", { plan: home, seen });
  assert.doesNotMatch(number.text, /So far I have/);
  assert.doesNotMatch(JSON.stringify(seen), /12345678901/);
  const phone = person();
  await send(phone, "I want to speak to a human agent");
  // A person took the whole conversation over.
  assert.equal((await db.query("UPDATE support_cases SET automation_scope='conversation' RETURNING id")).length, 1);
  assert.doesNotMatch((await send(phone, "I need a two bedroom flat in Yaba", { plan: home })).text, /So far I have/);
});

test("a bare yes to Neo's question does not answer an earlier sale prompt", async () => {
  const phone = person();
  await send(phone, "I want to sell");
  await send(phone, "abeg do that one", { plan: UNCLEAR });
  const seen: ConversationPlannerInput[] = [];
  const reply = await send(phone, "yes", { plan: { intent: "unknown", conversationalAct: "chat", needsClarification: false }, seen });
  assert.doesNotMatch(reply.text, /Nothing was listed/);
  assert.equal(seen[0]?.neoAsked, ASK);
});
