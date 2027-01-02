import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { createNativeConversationPlanner, createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { claimsSaleChange, SALE_UNCHANGED } from "../../../whatsapp/neo-commerce/src/private-sale";
import type { ConversationPlan, ConversationPlanner, ConversationPlannerInput, SaleChange } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

/** The planner's answer is given by the test, so a wording proves nothing here: only what code does with the answer. */
function chat(phone: string, reply?: string) {
  const seen: ConversationPlannerInput[] = [];
  async function send(body: string, plan?: Partial<ConversationPlan>, options: { from?: string; messageType?: "text" | "interactive" } = {}) {
    const eventId = randomUUID();
    const planner: ConversationPlanner = { ...mockConversationPlanner,
      plan: async input => {
        seen.push(input);
        const base = await mockConversationPlanner.plan(input);
        return plan ? { ...base, intent: "unknown", roleContext: "unknown", action: "none", selectionIndex: 0, intents: [{ type: "unknown", confidence: 1 }],
          requiredTools: [], proposedStateChanges: [], semanticDelta: undefined, needsClarification: false, clarificationQuestion: "", conversationalAct: "none", ...plan } : base;
      },
      ...(reply ? { assist: async () => ({ reply, sourceUrls: [], toolsUsed: [], latencyMs: 1 }) } : {}) } as ConversationPlanner;
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: options.from ?? phone, channelRoute: alertRoute, messageType: options.messageType ?? "text", body, rawPayload: {} },
      conversationPlanner: planner, privateTurnsEnabled: true, ownerEntry: async () => "https://example.test/sell",
      ...(reply ? { assistantToolsEnabled: true } : {}),
    });
    const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload)?.interactive;
    return { text: result.outboundMessage?.body ?? "", result, buttons: controls?.type === "button" ? controls.buttons : [] };
  }
  const change = (saleChange?: SaleChange, openItem?: string, options = {}) => send("abeg run am the way I talk", { purpose: "change_sale", saleChange, openItem }, options);
  const drafts = async () => (await db.query<{ facts: Record<string, unknown> }>(`SELECT COALESCE(i.web_facts,i.facts) AS facts FROM neo_personal_items i JOIN users u ON u.id=i.participant_id
    WHERE u.phone_number=$1 AND i.state='draft' ORDER BY COALESCE(i.web_facts,i.facts)->>'name' DESC`, [phone])).map(row => row.facts);
  return { send, change, drafts, seen };
}
const START = "I want to sell my iPhone 13, 128GB, used, ₦350,000 around Tanke";

test("a change to an item not saved yet is shown beside the old details and saved only with the owner's yes", async () => {
  const { send, change, drafts, seen } = chat("+2348011119001");
  await send(START);
  await send("There’s a small crack at the back.");
  const shown = await change({ priceNaira: 330_000, batteryPercent: 88, faults: ["a small crack at the back", "weak speaker"] }, "sale_item");
  assert.match(seen.at(-1)?.openItems?.find(item => item.id === "sale_item")?.label ?? "", /iPhone 13.*350,000/);
  assert.match(shown.text, /Price: ₦350,000\.00 to ₦330,000\.00/);
  assert.match(shown.text, /Battery: not set to 88%/);
  assert.match(shown.text, /Faults: a small crack at the back to a small crack at the back, weak speaker/);
  assert.match(shown.text, /Nothing is saved yet/);
  assert.deepEqual(await drafts(), []);
  // Words code reads itself are added to what the planner read.
  assert.match((await send("Around Basin")).text, /330,000.*Basin.*88%/s);
  await send("Save private draft");
  const [saved] = await drafts();
  assert.equal(saved.priceKobo, 33_000_000);
  assert.equal(saved.batteryHealthPercent, 88);
  assert.deepEqual(saved.faults, ["a small crack at the back", "weak speaker"]);
});

test("a saved draft changes only after its owner confirms what the planner read", async () => {
  const { send, change, drafts } = chat("+2348011119002");
  await send(START);
  await send("Save private draft");
  const review = await change({ priceNaira: 330_000 }, "sale_draft_1");
  assert.match(review.text, /iPhone 13.*350,000.*330,000/s);
  assert.deepEqual(review.buttons.map(button => button.title), ["Confirm price", "Keep old price"]);
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
  assert.match((await send("No")).text, /Nothing was changed/);
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
  // A yes long after the question is not its answer.
  await send("yes");
  assert.equal((await drafts())[0].priceKobo, 35_000_000);

  const mixed = await change({ priceNaira: 340_000, storageGB: 256, condition: "refurbished" }, "sale_draft_1");
  assert.match(mixed.text, /Price: ₦350,000\.00 to ₦340,000\.00\nCondition: used to refurbished\nStorage: 128GB to 256GB/);
  assert.deepEqual(mixed.buttons.map(button => button.title), ["Confirm change", "Keep old details"]);
  const confirm = mixed.buttons[0].id;
  await send(confirm, undefined, { from: "+2348011119003", messageType: "interactive" });
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
  assert.match((await send("yes")).text, /Updated your private draft.*256GB.*340,000/s);
  const [saved] = await drafts();
  assert.deepEqual([saved.priceKobo, saved.storageGB, saved.condition], [34_000_000, 256, "refurbished"]);
  // The same tap again writes nothing, and this chat still holds the draft's current version.
  await send(confirm, undefined, { messageType: "interactive" });
  assert.equal((await drafts())[0].priceKobo, 34_000_000);
  assert.match((await change({ area: "Basin" }, "sale_draft_1")).text, /Area: Tanke to Basin/);
});

test("with several drafts the owner opens one first, and a change for another one is not made", async () => {
  const { send, change, drafts, seen } = chat("+2348011119004");
  await send(START);
  await send("Save private draft");
  await send(START.replace("13", "12"));
  await send("Save private draft");
  await send("hello");
  await send("Listing 1");
  const labels = await change({ priceNaira: 300_000 }).then(() => seen.at(-1)!.openItems!);
  const twelve = labels.find(item => item.label.includes("iPhone 12"))!.id, thirteen = labels.find(item => item.label.includes("iPhone 13"))!.id;
  await send("Listing 1");
  const other = await change({ priceNaira: 300_000 }, twelve);
  assert.match(other.text, /haven’t changed anything.*iPhone 13.*Open the other one first.*iPhone 12/s);
  // Nothing is open now, so the one they name is opened first too.
  await send("yes");
  assert.match((await change({ priceNaira: 300_000 }, thirteen)).text, /Which one\? Open it first.*iPhone 13.*iPhone 12/s);
  await send("Listing 1");
  const review = await change({ priceNaira: 300_000 }, thirteen);
  assert.match(review.text, /iPhone 13.*350,000.*300,000/s);
  await send("Confirm price");
  assert.deepEqual((await drafts()).map(facts => facts.priceKobo), [30_000_000, 35_000_000]);
});

test("nothing is written or claimed when there is no new value, a value cannot be used, or the draft moved on", async t => {
  const { send, change, drafts } = chat("+2348011119005");
  await send(START);
  for (const value of [undefined, { priceNaira: 350_000 }, { priceNaira: -5 }, { batteryPercent: 400 }]) {
    const answer = await change(value, "sale_item");
    assert.match(answer.text, /haven’t changed anything.*iPhone 13.*350,000/s);
  }
  await send("Save private draft");
  for (const value of [undefined, { priceNaira: 350_000 }, { priceNaira: -5 }, { name: "call 08031234567" }]) {
    assert.match((await change(value, "sale_draft_1")).text, /haven’t changed anything.*iPhone 13.*350,000/s);
  }
  // Part of it can be used: that part is shown, and the other is named.
  assert.match((await change({ priceNaira: 340_000, batteryPercent: 400 }, "sale_draft_1")).text, /350,000.*340,000.*couldn’t use the new battery/s);
  await db.execute("UPDATE personal_web_submissions SET revision=revision+1 WHERE user_id=(SELECT id FROM users WHERE phone_number=$1)", ["+2348011119005"]);
  assert.match((await send("yes")).text, /open My listings again\. Nothing was changed/);
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
  // A review answered after it ran out.
  assert.match((await change({ priceNaira: 340_000 }, "sale_draft_1")).text, /350,000.*340,000/s);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 });
  assert.match((await send("Confirm price")).text, /open My listings again\. Nothing was changed/);
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
});

test("values nobody confirmed stay out of the replay record and the planner's session", async () => {
  const { send, change, seen } = chat("+2348011119006");
  await send(START);
  const { result } = await change({ area: "Zangwell" }, "sale_item");
  const [kept] = await db.query<{ envelope_json: string }>("SELECT envelope_json FROM conversation_replay_envelopes WHERE message_event_id=(SELECT id FROM message_events WHERE chat_session_id=$1 AND direction='inbound' ORDER BY created_at DESC LIMIT 1)", [result.session.id]);
  const envelope = JSON.parse(kept.envelope_json);
  // Every place that holds it, by name. Only the reply they were sent may.
  const places: string[] = [];
  const look = (value: unknown, path: string) => {
    if (typeof value === "string" && value.includes("Zangwell")) places.push(path);
    else if (value && typeof value === "object") for (const [key, part] of Object.entries(value)) look(part, path + "." + key);
  };
  look(envelope, "");
  assert.equal(envelope.planner.proposedOutput.purpose, "change_sale");
  assert.ok(places.length && places.every(place => place.startsWith(".response")), places.join());
  await send("what is the weather like", { conversationalAct: "chat" });
  assert.doesNotMatch(JSON.stringify(seen.at(-1)?.session), /Zangwell/);
  assert.match(JSON.stringify(seen.at(-1)?.openItems), /Zangwell/);
});

test("a written reply never says an item was changed", async () => {
  for (const claim of ["Done! Your iPhone is now ₦330,000.", "I’ve updated the price to ₦330,000.", "I have changed your iPhone 13's price.", "I don change am to ₦330,000.", "Your listing has been updated.",
    "All set, your iPhone goes for 330.", "The price is now ₦330,000.", "No wahala. I've just lowered the asking price, don't worry.", "Sorted! The price is 330k."]) assert.ok(claimsSaleChange(claim, ["iPhone 13"], false), claim);
  for (const answer of ["Keep the software updated and lower the brightness. If the battery is old, get it replaced.", "Try ₦100,000 for needs, ₦60,000 for wants and ₦40,000 in savings.", "Each person pays ₦15,000.",
    "The area is now very busy.", "Your battery is now 5 years old, so it drains fast.", "I haven’t changed the price.", "Your price has not been changed.", "Once I’ve updated the price, I’ll tell you.", "Done! Your budget is ₦200,000.",
    "The price of fuel is now ₦1,000.", "Your iPhone is a good phone. Prices have changed this year.", "To change the price, send “Price 330k”."]) assert.ok(!claimsSaleChange(answer, ["iPhone 13"], false), answer);
  assert.ok(!claimsSaleChange("The price is now ₦1,200,000 on Jumia.", ["iPhone 13"], true), "an answer that looked something up may quote a price");
  assert.ok(claimsSaleChange("I’ve updated your listing.", ["iPhone 13"], true));
  const { send, drafts } = chat("+2348011119007", "Done! I’ve updated the price of your iPhone to ₦330,000.");
  await send(START);
  await send("Save private draft");
  assert.equal((await send("make am 330", { conversationalAct: "chat" })).text, SALE_UNCHANGED);
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
});

test("the planner is offered a sale change only while an item is for sale, and its answer is read by type", async t => {
  const sent: any[] = [];
  const answer = { intent: "unknown", roleContext: "unknown", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "",
    language: "en-NG", reason: "", intents: [{ type: "unknown", confidence: 1 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [], missingInformation: [], requiresConfirmation: true,
    confirmationProvided: false, responsePlan: "", semanticDelta: null, conversationalAct: "none", purpose: "change_sale", openItem: "sale_item", catalogueOverview: false,
    saleChange: { name: null, priceNaira: 330_000, condition: " ", storageGB: "256", batteryPercent: null, faults: [], area: null } };
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ id: "r", output_text: JSON.stringify(answer) });
  });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const input = { body: "make am 330", messageType: "text", offered: ["sell_item"] } as unknown as ConversationPlannerInput;
  const plan = await planner.plan({ ...input, openItems: [{ id: "sale_item", kind: "item_for_sale", label: "iPhone 13" }] });
  assert.deepEqual(plan.saleChange, { priceNaira: 330_000, faults: [] });
  await planner.plan({ ...input, openItems: [{ id: "saved_home", kind: "home_search", label: "a flat" }] });
  const [shown, hidden] = sent.map(body => body.text.format.schema);
  assert.ok(shown.required.includes("saleChange") && shown.properties.purpose.enum.includes("change_sale"));
  assert.deepEqual(Object.keys(shown.properties).sort(), [...shown.required].sort());
  assert.ok(!hidden.properties.saleChange && !hidden.properties.purpose.enum.includes("change_sale"));
});

test("Native routing can change a sale only while one is open, and can still start another", async t => {
  const details = { name: null, priceNaira: 330_000, condition: null, storageGB: null, batteryPercent: null, faults: null, area: null };
  let answer: Record<string, unknown> = {}, understood = true;
  const sell = (body: any) => body.text.format.schema.properties.decision.anyOf[1].properties.args;
  // The emptiest answer the strict schema takes.
  const empty = (schema: any): any => { const type = [schema.type].flat(); return schema.enum ? schema.enum[0] : type.includes("null") ? null
    : type[0] === "object" ? Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => [key, empty(field)])) : { array: [], string: "", boolean: false, number: 0, integer: 0 }[type[0] as string]; };
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    const args = { ...empty(sell(sent.at(-1))), confidence: 1, language: "en-NG", clarificationQuestion: understood ? "" : "What should change?", ...answer };
    return Response.json({ output_text: JSON.stringify({ understood, decision: { name: "sell_item", args } }) });
  });
  const planner = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const input = { body: "make am 330", messageType: "text", offered: ["conversation", "sell_item"] } as unknown as ConversationPlannerInput;
  const open = { ...input, openItems: [{ id: "sale_item", kind: "item_for_sale", label: "iPhone 13" }] } as ConversationPlannerInput;
  answer = { intent: "unknown", purpose: "change_sale", openItem: "sale_item", saleChange: details };
  const plan = await planner.plan(open);
  assert.deepEqual([plan.purpose, plan.openItem, plan.saleChange], ["change_sale", "sale_item", { priceNaira: 330_000 }]);
  // Not understood: the value it filled in is dropped.
  understood = false;
  const unclear = await planner.plan(open);
  assert.deepEqual([unclear.unclear, unclear.purpose, unclear.saleChange], [true, undefined, undefined]);
  understood = true;
  await assert.rejects(async () => planner.plan(input), /Invalid Native/);
  answer = { intent: "product_creation", purpose: "answer", openItem: "", saleChange: null };
  const another = await planner.plan(open);
  assert.deepEqual([another.intent, another.purpose, another.saleChange], ["product_creation", "answer", undefined]);
  answer = { intent: "product_creation" };
  assert.equal((await planner.plan(input)).intent, "product_creation");
  const [shown, hidden] = [sent[0], sent.at(-1)].map(body => sell(body).properties);
  assert.ok(shown.saleChange && !hidden.saleChange && !hidden.purpose);
});

test("a message Neo did not understand changes nothing, even with a new value filled in", async () => {
  const { send, drafts } = chat("+2348011119009");
  await send(START);
  await send("Save private draft");
  const answer = await send("make am 330", { unclear: true, purpose: "change_sale", openItem: "sale_draft_1", saleChange: { priceNaira: 330_000 }, needsClarification: true, clarificationQuestion: "What should be 330?" });
  assert.doesNotMatch(answer.text, /330,000|Confirm/);
  assert.deepEqual(answer.buttons, []);
  await send("yes");
  assert.equal((await drafts())[0].priceKobo, 35_000_000);
});

test("a plan about something that is not open changes nothing", async () => {
  const { send, change, drafts } = chat("+2348011119008");
  assert.doesNotMatch((await change({ priceNaira: 330_000 }, "sale_item")).text, /330,000|changed|updated/i);
  assert.deepEqual(await drafts(), []);
  await send(START);
  await send("Save private draft");
  // An item for sale is not a home, so there is no home to stop or change.
  assert.doesNotMatch((await send("forget that one", { purpose: "stop_home" })).text, /stop looking|which home|home search|Confirm change/i);
  assert.doesNotMatch((await send("make am 330", { purpose: "change_home", extractedEntities: { location: "Basin" } })).text, /which home|Look for this|Confirm change/i);
  assert.equal((await drafts())[0].area, "Tanke");
});
