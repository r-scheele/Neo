// A change to an item for sale, in any wording, reaches that item through the planner's choice and is confirmed before it is saved.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, mock, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { claimsSaleChange, findSaleChange, SALE_UNCHANGED } from "../../../whatsapp/neo-commerce/src/private-sale";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { mockWhatsAppProvider, redactSensitiveIdentityEvent } from "../src/shared/whatsapp-provider";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
let phones = 0;
const person = () => "+23480111196" + String(phones++).padStart(2, "0");
const SALE = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
const OUT_OF_DATE = /out of date/;
const UNCHANGED = /I haven’t changed anything/;
/** What a writer that got the turn would say. It must never be the answer to a change request. */
const CLAIM = "Done! The price is now ₦370,000.";

type Change = NonNullable<ConversationPlan["saleChange"]>;
const chat = { intent: "unknown", conversationalAct: "chat", needsClarification: false } as Partial<ConversationPlan>;
const revise = (field: Change["field"], value: string, item = "") => ({ ...chat, purpose: "change_sale", saleChange: { field, value, item } }) as Partial<ConversationPlan>;

async function send(phone: string, body: string, options: { tap?: boolean; plan?: Partial<ConversationPlan> | Error; later?: number; signIn?: boolean } = {}) {
  const eventId = randomUUID();
  const offered: boolean[] = [];
  const planner: ConversationPlanner = { ...mockConversationPlanner, plan: input => {
    offered.push(Boolean(input.offered?.includes("open_sale")));
    if (options.plan instanceof Error) throw options.plan;
    return { ...(mockConversationPlanner.plan(input) as ConversationPlan), ...options.plan };
  }, assist: async () => ({ reply: CLAIM, toolsUsed: [], sourceUrls: [], latencyMs: 1 }) };
  if (options.later) mock.timers.enable({ apis: ["Date"], now: Date.now() + options.later });
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, body, rawPayload: {}, messageType: options.tap ? "interactive" : "text" },
    conversationPlanner: planner, assistantToolsEnabled: true, privateTurnsEnabled: true, savedRequestsEnabled: true, homesBrowseTenantId: "neo-homes",
    provider: mockWhatsAppProvider, reminderDeliveryAvailable: async () => true, ownerEntry: async () => options.signIn === false ? undefined : "https://example.test/sell",
    identityHashSecret: "test-only-replay-key-of-enough-length", appUrl: "https://example.test",
  }).finally(() => mock.timers.reset());
  const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload)?.interactive;
  const buttons = controls?.type === "button" ? controls.buttons : [];
  // About one random id in 260 holds digits that look like a card number. Such a button must still work.
  for (const button of buttons) {
    const id = button.id.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "055024d9-9152-4285-9364-06d65adb7ca1");
    assert.equal(redactSensitiveIdentityEvent({ eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: "interactive", body: id, rawPayload: {} }).body, id, button.title);
  }
  return { session: result.session, offered: offered.at(-1), text: result.outboundMessage?.body ?? "", titles: buttons.map(b => b.title), id(title: string) {
    const button = buttons.find(b => b.title === title);
    assert.ok(button, `${title} in: ${result.outboundMessage?.body}`);
    return button.id;
  } };
}
const drafts = (phone: string) => db.query<{ price: number; state: string }>(
  `SELECT (i.facts->>'priceKobo')::int AS price, i.state FROM neo_personal_items i
   JOIN personal_web_submissions s ON s.reference = i.reference JOIN users u ON u.id = s.user_id WHERE u.phone_number = $1 ORDER BY s.created_at`, [phone]);
const MINUTE = 60_000;

for (const [body, value] of [["please make the price 370k", "370k"], ["abeg let us do 370,000 instead", "370,000"], ["my guy I don change mind, na ₦370k I want collect", "₦370k"],
  ["on second thoughts I'd want 370000 naira for it", "370000 naira"]] as const) test(`a new price is previewed and saved only on confirmation: “${body}”`, async () => {
  const phone = person();
  const first = await send(phone, SALE);
  const shown = await send(phone, body, { plan: revise("price", value) });
  assert.equal(shown.offered, true);
  assert.match(shown.text, /Price: ₦350,000\.00 to ₦370,000\.00\niPhone 13 .*₦370,000\.00.*\nNothing is saved yet/);
  assert.deepEqual(await drafts(phone), []);
  assert.match((await send(phone, first.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  await send(phone, shown.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 37000000, state: "draft" }]);
});

test("a later change keeps an earlier one, whoever read it", async () => {
  const phone = person();
  await send(phone, SALE);
  await send(phone, "we can go as low as 340k", { plan: revise("price", "340k") });
  await send(phone, "It’s 256GB");
  const last = await send(phone, "the thing get small scratch for the side o", { plan: revise("fault", "small scratch for the side") });
  assert.match(last.text, /Faults: not set to small scratch for the side\niPhone 13 · 256GB · used · ₦340,000\.00/);
  assert.match((await send(phone, last.id("Save private draft"), { tap: true })).text, /256GB · used · ₦340,000\.00 .*Faults: small scratch for the side/);
  // “No face unlock” is a fault, not “no faults”.
  await send(phone, (await send(phone, "e no get am o, no face unlock", { plan: revise("fault", "no face unlock") })).id("Make this change"), { tap: true });
  assert.match((await send(phone, "the amount na 335k", { plan: revise("price", "335k") })).text, /Faults: small scratch for the side, no face unlock/);
});

test("opening “My listings” does not lose the draft", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  assert.match((await send(phone, "Show me my listings")).text, /iPhone 13/);
  const asked = await send(phone, "Please make the price 370k", { plan: revise("price", "370k") });
  assert.match(asked.text, /₦350,000\.00 to ₦370,000\.00/);
  await send(phone, asked.id("Make this change"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 37000000, state: "draft" }]);
});

test("the change reaches the item after unrelated turns", async () => {
  const phone = person();
  await send(phone, SALE);
  await send(phone, "Find me a laptop under 300k", { plan: { intent: "buyer_discovery", roleContext: "buyer", extractedEntities: { productQuery: "laptop" } } });
  await send(phone, "Remind me in 2 hours to call Mum");
  assert.match((await send(phone, "the phone price should be 330k", { plan: revise("price", "330k") })).text, /₦350,000\.00 to ₦330,000\.00/);
});

test("after the buttons expire a change brings a fresh preview, for a day", async () => {
  const phone = person();
  const first = await send(phone, SALE);
  await send(phone, "Hello", { later: 31 * MINUTE });
  const again = await send(phone, "put it at 330k", { plan: revise("price", "330k"), later: 50 * MINUTE });
  assert.match(again.text, /₦350,000\.00 to ₦330,000\.00/);
  assert.match((await send(phone, first.id("Save private draft"), { tap: true, later: 51 * MINUTE })).text, OUT_OF_DATE);
  await send(phone, again.id("Save private draft"), { tap: true, later: 52 * MINUTE });
  assert.deepEqual(await drafts(phone), [{ price: 33000000, state: "draft" }]);

  const other = person();
  await send(other, SALE);
  const late = await send(other, "put it at 330k", { plan: revise("price", "330k"), later: 25 * 60 * MINUTE });
  assert.equal(late.offered, false);
  assert.doesNotMatch(late.text, /iPhone/);
});

test("a saved draft changes only after the person agrees", async () => {
  for (const agree of ["tap", "yes", "label"] as const) {
    const phone = person();
    await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
    const asked = await send(phone, "bring the amount to 330k", { plan: revise("price", "330k") });
    assert.match(asked.text, /Price: ₦350,000\.00 to ₦330,000\.00\nNothing has changed yet\. Make this change\?/);
    assert.deepEqual(asked.titles, ["Make this change", "Keep draft", "Cancel listing"]);
    assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
    const done = agree === "tap" ? await send(phone, asked.id("Make this change"), { tap: true }) : await send(phone, agree === "yes" ? "Yes" : "make this change");
    assert.match(done.text, /Private draft · iPhone 13 .*₦330,000\.00/);
    assert.deepEqual(await drafts(phone), [{ price: 33000000, state: "draft" }]);
    assert.match((await send(phone, asked.id("Make this change"), { tap: true })).text, OUT_OF_DATE);
  }
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  const asked = await send(phone, "bring the amount to 330k", { plan: revise("price", "330k") });
  assert.match((await send(phone, asked.id("Keep draft"), { tap: true })).text, /₦350,000\.00/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a draft saved days ago is found, and with two Neo asks which", async () => {
  const phone = person();
  const DAY = 24 * 60 * MINUTE;
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  const found = await send(phone, "bring the amount to 330k", { plan: revise("price", "330k"), later: 3 * DAY });
  assert.match(found.text, /₦350,000\.00 to ₦330,000\.00/);
  await send(phone, found.id("Make this change"), { tap: true, later: 3 * DAY + MINUTE });
  assert.deepEqual(await drafts(phone), [{ price: 33000000, state: "draft" }]);

  await send(phone, (await send(phone, "I want to sell my HP laptop, used, for ₦200,000 around Tanke, Ilorin.")).id("Save private draft"), { tap: true });
  const which = await send(phone, "bring the amount to 180k", { plan: revise("price", "180k"), later: 3 * DAY });
  assert.match(which.text, UNCHANGED);
  assert.match(which.text, /HP laptop, iPhone 13/);
  assert.deepEqual((await drafts(phone)).map(item => item.price), [33000000, 20000000]);
});

test("without an exact new value Neo shows the item, says nothing changed and asks", async () => {
  for (const [body, plan] of [["abeg remove 15k from am", revise("price", "")], ["reduce the price small", revise("price", "330k")],
    ["make the price 370k", revise("price", "370")], ["I want to edit the phone", { ...chat, purpose: "change_sale" }]] as [string, Partial<ConversationPlan>][]) {
    const phone = person();
    await send(phone, SALE);
    const turn = await send(phone, body, { plan });
    assert.match(turn.text, UNCHANGED, body);
    assert.match(turn.text, /iPhone 13 .*₦350,000\.00/, body);
    // The same details can still be saved from the newest message.
    await send(phone, turn.id("Save private draft"), { tap: true });
    assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }], body);
  }
});

test("someone without a shop who is read as adding a product still reaches the open item", async () => {
  const phone = person();
  await send(phone, SALE);
  for (const plan of [{ intent: "product_creation", roleContext: "seller", saleChange: { field: "price", value: "330k" } }, { intent: "seller_registration", roleContext: "seller", saleChange: { field: "price", value: "330k" } }] as Partial<ConversationPlan>[]) {
    assert.match((await send(phone, "the iphone should go for 330k", { plan })).text, /₦330,000\.00/);
  }
  assert.match((await send(phone, "the iphone should go for 320k", { plan: { intent: "product_creation", roleContext: "seller" } })).text, UNCHANGED);
  // Asking to open a shop is not about the item.
  assert.doesNotMatch((await send(phone, "I wan open shop", { plan: { intent: "seller_registration", roleContext: "seller" } })).text, /iPhone/);
});

test("nobody reaches another person’s item, and without one the change is not offered", async () => {
  const owner = person(), other = person();
  await send(owner, (await send(owner, SALE)).id("Save private draft"), { tap: true });
  await send(other, "Hello");
  const turn = await send(other, "make the iphone 1k", { plan: revise("price", "1k") });
  assert.equal(turn.offered, false);
  assert.doesNotMatch(turn.text, /iPhone 13/);
  assert.deepEqual(await drafts(owner), [{ price: 35000000, state: "draft" }]);
});

test("while a payment or the offers form waits, the words are not taken as a change to the item", async () => {
  for (const state of ["buyer_order_payment_pending", "buyer_checkout_discovery_flow_pending", "buyer_order_address_pending"]) {
    const phone = person();
    const first = await send(phone, SALE);
    await db.execute("UPDATE chat_sessions SET state=$1 WHERE id=$2", [state, first.session.id]);
    const turn = await send(phone, "put it at 330k", { plan: revise("price", "330k") });
    assert.notEqual(turn.offered, true, state);
    assert.doesNotMatch(turn.text, /330,000/, state);
  }
});

test("when sign-in is unavailable Neo says nothing changed and the item stays open", async () => {
  const phone = person();
  const first = await send(phone, SALE);
  assert.match((await send(phone, "put it at 330k", { plan: revise("price", "330k"), signIn: false })).text, UNCHANGED);
  await send(phone, first.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a request to change something Neo cannot place gets a plain answer, never a written one", async () => {
  for (const extra of [{}, { requiresConfirmation: true, confirmationProvided: true }, { missingInformation: ["date"] }, { needsClarification: true, clarificationQuestion: "Shall I set it to Friday?" }] as Partial<ConversationPlan>[]) {
    const phone = person();
    await send(phone, "Hello");
    const turn = await send(phone, "shift am go Friday", { plan: { ...chat, purpose: "unclear_action", ...extra } });
    assert.equal(turn.text, "Nothing was saved or changed. Which one do you mean, and what should I change?");
  }
});

test("only a whole value found in the message counts", () => {
  const found = (body: string, field: Change["field"], value: string) => {
    const change = findSaleChange(body, { field, value });
    return change && body.slice(change.start, change.end);
  };
  assert.equal(found("Make it 370K", "price", "370k"), "370K");
  assert.equal(found("now ₦1,370,000", "price", "370,000"), undefined);
  assert.equal(found("370 thousand", "price", "370"), undefined);
  assert.equal(found("370.5k", "price", "370"), undefined);
  assert.equal(found("370k", "price", "380k"), undefined);
  assert.equal(found("it is brand new", "condition", "brand new"), "brand new");
  assert.equal(found("it is okay", "condition", "okay"), undefined);
  assert.equal(found("health na 88 percent", "battery", "88 percent"), "88 percent");
  assert.equal(found("call me on 08030000000", "name", "08030000000"), undefined);
  assert.equal(findSaleChange("370k", undefined), undefined);
});

test("a short change to a saved draft is asked about like any other, and filling in an empty detail is not", async () => {
  const phone = person();
  await send(phone, (await send(phone, "I want to sell my iPhone 13, used, for ₦350,000")).id("Save private draft"), { tap: true });
  assert.match((await send(phone, "Around Tanke")).text, /^Private draft · iPhone 13 .*Tanke\n(?!Nothing has changed)/, "Neo asked for the area");
  for (const [body, changed] of [["Price 370k", "Price: ₦350,000.00 to ₦370,000.00"], ["make it 360k", "Price: ₦350,000.00 to ₦360,000.00"], ["Around Ilorin", "Area: Tanke to Ilorin"]] as const) {
    const asked = await send(phone, body);
    assert.ok(asked.text.includes(`${changed}\nNothing has changed yet. Make this change?`), asked.text);
    assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }], body);
  }
  const asked = await send(phone, "Price 370k");
  assert.match((await send(phone, asked.id("Make this change"), { tap: true })).text, /₦370,000\.00 · Ilorin/, "every change asked for is saved together");
  assert.deepEqual(await drafts(phone), [{ price: 37000000, state: "draft" }]);
});

test("a value in another currency, a value they refuse, part of a figure or one of two prices is never proposed", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  for (const [body, field, value] of [["Please make the price €370", "price", "370"], ["make it 370 dollars", "price", "370"], ["Please don't set the price to 370k", "price", "370k"],
    ["I no be say make am 370k", "price", "370k"], ["the price is 1 370 000", "price", "370"], ["the price is 1 370 000", "price", "1"], ["Change it from 350k to 370k", "price", "350k"],
    ["between 360k and 370k", "price", "370k"],
    ["Set the asking price to 370,000 CFA", "price", "370,000"], ["370,000 KES is fine", "price", "370,000"], ["370000 in rupees", "price", "370000"], ["Set the asking price to -370k", "price", "370k"],
    ["Please avoid setting it to 370k", "price", "370k"], ["Please reduce it by 20k", "price", "20k"], ["add 20k to it", "price", "20k"], ["make it 20k cheaper", "price", "20k"],
    ["Please set it to either 350k or 370k", "price", "370k"], ["Please set it to either 350k or 370k", "price", "350k"], ["350k or maybe 370k", "price", "370k"], ["Set it to 500 naira or 700 naira", "price", "700 naira"],
    ["put 340-370k", "price", "370k"], ["rather than 370k, leave it", "price", "370k"], ["make the storage 128 or 256GB", "storage", "256GB"], ["it has 90GB", "battery", "90GB"], ["it has 90 GB", "battery", "90"], ["it is 1 TB", "storage", "1"], ["battery na 88%", "storage", "88"]] as const) {
    const asked = await send(phone, body, { plan: revise(field, value) });
    assert.match(asked.text, UNCHANGED, `${body} [${value}]`);
    assert.ok(!asked.titles.includes("Make this change"), body);
  }
  // Other ways to say the same kinds of thing. What follows and touches the figure decides, not a list of every wording.
  for (const [body, value] of [["I will collect 345000 cfa francs", "345000"], ["345000 C.F.A is my price", "345000"], ["CFA 345000 last", "345000"], ["chf 345000", "345000"], ["345000 kenyan shillings", "345000"],
    ["345k (francs)", "345k"], ["Asking price is:−345k", "345k"], ["price = – ₦345k", "345k"], ["+345k", "345k"], ["Lower the asking amount by roughly 198k", "198k"], ["by something like 200k reduce am", "200k"], ["Drop am 200k", "200k"],
    ["increase the price with an additional 190k", "190k"], ["345k downwards", "345k"], ["345k monthly", "345k"], ["you fit remove 180k", "180k"]] as const) {
    const asked = await send(phone, body, { plan: revise("price", value) });
    assert.match(asked.text, UNCHANGED, `${body} [${value}]`);
    assert.ok(!asked.titles.includes("Make this change"), body);
  }
  // A figure far from the price now is asked about, however it was worded. Sending it on its own confirms the reading.
  for (const body of ["Comot 18k from the matter", "18k make e dey less", "let it be 18k", "shave it, 18k", "make it 1.8m"]) {
    const value = body.includes("1.8m") ? "1.8m" : "18k";
    assert.match((await send(phone, body, { plan: revise("price", value) })).text, body.includes("less") || body.startsWith("Comot") || body.startsWith("shave") ? UNCHANGED
      : body.startsWith("make it") ? /to ₦1,800,000\.00\nNothing has changed yet/ : /I read ₦18,000\.00, and the price now is ₦350,000\.00\. .*send “Price 18000”/, body);
  }
  const meant = await send(phone, "Price 18000", { plan: revise("price", "18000") });
  assert.match(meant.text, /₦350,000\.00 to ₦18,000\.00\nNothing has changed yet/);
  await send(phone, meant.id("Keep draft"), { tap: true });
  // A refusal of one thing does not refuse the other, and plain wordings still work.
  for (const [body, value] of [["Don't touch the battery, but ask 345k", "345k"], ["New price is 345k, not 350k", "345k"], ["345k last, abeg", "345k"], ["I go collect ₦345,000 o", "₦345,000"], ["Price-345k", "345k"], ["345k 🙏🏽", "345k"], ["Lower it to 345k", "345k"],
    ["make we put am for 345k. No change the area", "345k"]] as const) {
    assert.match((await send(phone, body, { plan: revise("price", value) })).text, /to ₦345,000\.00\nNothing has changed yet/, body);
  }
  // The price being replaced may be named beside the new one.
  assert.match((await send(phone, "Change it from 350k to 370k", { plan: revise("price", "370k") })).text, /Price: ₦350,000\.00 to ₦370,000\.00/);
  assert.match((await send(phone, "Don’t change the area. Set the price to 365k", { plan: revise("price", "365k") })).text, /Price: ₦350,000\.00 to ₦365,000\.00/, "a refusal about something else");
  assert.match((await send(phone, "Price for iPhone 13 - 370k", { plan: revise("price", "370k") })).text, /to ₦370,000\.00/);
  assert.match((await send(phone, "battery na 88 percent", { plan: revise("battery", "88") })).text, /Battery: not set to 88%/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a change that names another item is not put on the open one", async () => {
  const phone = person();
  const open = await send(phone, SALE);
  for (const saved of [false, true]) {
    if (saved) await send(phone, open.id("Save private draft"), { tap: true }).then(async reply => { if (OUT_OF_DATE.test(reply.text)) await send(phone, "Save private draft"); });
    for (const item of ["HP laptop", "iPhone 12", "Samsung phone", "laptop", "iPhonecase", "OnePlus"]) {
      const asked = await send(phone, `Set the ${item} price to 370k`, { plan: revise("price", "370k", item) });
      assert.match(asked.text, /^I haven’t changed anything\. The item open here is iPhone 13\. /, item);
      assert.ok(!asked.titles.includes("Make this change"), item);
    }
    // The planner copied only part of the name, or none of it.
    for (const [body, item] of [["Ask 345k for the iPhone 13 Pro", "iPhone 13"], ["iPhone 13 mini should be 345k", "iPhone 13"], ["345k for the iPhone 13 charger", "iPhone 13"], ["345k for my iPhone 13 Pro Max", ""], ["my iPhone 14, 345k", "iPhone"]] as const) {
      const asked = await send(phone, body, { plan: revise("price", "345k", item) });
      assert.match(asked.text, /^I haven’t changed anything\. The item open here is iPhone 13\. /, body);
    }
    for (const body of ["iPhone 13 to 345k", "For the iPhone 13, 345k", "iPhone 13 na 345k", "Put the iPhone 13 at 345k"]) assert.match((await send(phone, body, { plan: revise("price", "345k", "iPhone 13") })).text, /to ₦345,000\.00/, body);
    for (const item of ["iPhone", "iphone 13", "the phone", "iPhones", "my item"]) assert.match((await send(phone, `Set the ${item} price to 370k`, { plan: revise("price", "370k", item) })).text, /to ₦370,000\.00/, item);
  }
});

test("words that belong to the new value do not make it another item", async () => {
  const phone = person();
  await send(phone, SALE);
  assert.match((await send(phone, "Make the iPhone 13 256GB", { plan: revise("storage", "256GB", "iPhone 13") })).text, /Storage: 128GB to 256GB/);
  assert.match((await send(phone, "the iPhone 13 is really an iPhone 13 Pro", { plan: revise("name", "iPhone 13 Pro", "iPhone 13") })).text, /Name: iPhone 13 to iPhone 13 Pro/);
  assert.match((await send(phone, "iPhone 13 Pro to 345k", { plan: revise("price", "345k", "iPhone 13 Pro") })).text, /to ₦345,000\.00/);
});

test("with nothing for sale, a change request is told nothing changed and no writer answers it", async () => {
  const phone = person();
  await send(phone, "Hi");
  const asked = await send(phone, "change my listing price to 370k", { plan: revise("price", "370k") });
  assert.equal(asked.offered, false);
  assert.equal(asked.text, "Nothing was saved or changed. Which one do you mean, and what should I change?");
});

test("changes sent one after another are confirmed together, and keeping the draft forgets them", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  await send(phone, "Price 330k");
  await send(phone, "Hello");
  await send(phone, "e get small crack for back", { plan: revise("fault", "small crack for back") });
  const asked = await send(phone, "Price 320k");
  assert.match(asked.text, /Faults: not set to small crack for back\nPrice: ₦350,000\.00 to ₦320,000\.00\nNothing has changed yet/);
  await send(phone, asked.id("Keep draft"), { tap: true });
  const next = await send(phone, "It’s 256GB");
  assert.match(next.text, /\nStorage: 128GB to 256GB\nNothing has changed yet/);
  assert.doesNotMatch(next.text, /320,000|crack/);
  assert.match((await send(phone, next.id("Make this change"), { tap: true })).text, /256GB · used · ₦350,000\.00/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a request Neo cannot act on keeps the changes that wait for an answer", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  const first = await send(phone, "Price 330k");
  for (const [body, plan] of [["Change the HP laptop to 370k", revise("price", "370k", "HP laptop")], ["make it cheaper", revise("price", "")]] as const) {
    const refused = await send(phone, body, { plan });
    assert.match(refused.text, UNCHANGED, body);
    assert.match(refused.text, /Still waiting for your answer:\nPrice: ₦350,000\.00 to ₦330,000\.00\nMake this change\?$/, body);
    assert.deepEqual(refused.titles, ["Make this change", "Keep draft", "Cancel listing"]);
  }
  assert.match((await send(phone, first.id("Make this change"), { tap: true })).text, OUT_OF_DATE);
  const last = await send(phone, "It is 256GB");
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
  assert.match((await send(phone, last.id("Make this change"), { tap: true })).text, /256GB · used · ₦330,000\.00/);
});

test("a long run of changes loses none, and a fault said twice is saved once", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  await send(phone, "Price 330k");
  await send(phone, "Fault: small scratch");
  await send(phone, "Fault: Small scratch");
  for (let turn = 0; turn < 12; turn += 1) await send(phone, turn % 2 ? "Around Ikeja" : "Around Surulere");
  const asked = await send(phone, "It is 256GB");
  assert.match(asked.text, /Price: ₦350,000\.00 to ₦330,000\.00\nFaults: not set to Small scratch\nArea: Tanke Ilorin to Ikeja\nStorage: 128GB to 256GB\nNothing has changed yet/);
  const pending = (asked.session.metadata as { saleCancel: { draft: { pending: unknown[] } } }).saleCancel.draft.pending;
  assert.equal(pending.length, 4, "only what still counts is kept");
  await send(phone, asked.id("Make this change"), { tap: true });
  const [saved] = await db.query<{ faults: string[] }>(`SELECT i.facts->'faults' AS faults FROM neo_personal_items i JOIN personal_web_submissions s ON s.reference = i.reference
    JOIN users u ON u.id = s.user_id WHERE u.phone_number = $1`, [phone]);
  assert.deepEqual(saved.faults, ["Small scratch"]);
  assert.deepEqual(await drafts(phone), [{ price: 33000000, state: "draft" }]);
});

test("what is saved is exactly what was shown, also when a fault is said again in other letters", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  await send(phone, "Price 338k");
  for (const fault of ["Loose hinge", "corner dent", "loose hinge"]) await send(phone, `Fault: ${fault}`);
  const asked = await send(phone, "Fault: Corner Dent");
  const list = /Faults: not set to (.+)/.exec(asked.text)![1];
  const saved = await send(phone, asked.id("Make this change"), { tap: true });
  assert.ok(saved.text.includes(`Faults: ${list}\n`) || saved.text.includes(`Faults: ${list}`), `${list} | ${saved.text}`);
  const [row] = await db.query<{ faults: string[] }>(`SELECT i.facts->'faults' AS faults FROM neo_personal_items i JOIN personal_web_submissions s ON s.reference = i.reference
    JOIN users u ON u.id = s.user_id WHERE u.phone_number = $1`, [phone]);
  assert.equal(row.faults.join(", "), list);
});

test("a correction that reads like a description is still a change to the open item", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  await send(phone, "the asking price is 346k", { plan: revise("price", "346k") });
  assert.match((await send(phone, "New price is 345k, not 350k", { plan: revise("price", "345k") })).text, /₦350,000\.00 to ₦345,000\.00\nNothing has changed yet/);
  // When the planner does not read it as a change, it is answered as before and no writer sees it.
  const other = await send(phone, "Samsung S21, used, 200k", { plan: chat });
  assert.doesNotMatch(other.text, /Done!|Make this change\?$/);
});

test("a reply that says an item was changed is never sent when the planner missed the request", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  const missed = await send(phone, "I would now let my phone go for 365k", { plan: { ...chat, purpose: "answer" } });
  assert.equal(missed.text, SALE_UNCHANGED);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
  // Someone with nothing for sale is not told about an item.
  assert.equal((await send(person(), "I would now let my phone go for 365k", { plan: { ...chat, purpose: "answer" } })).text, CLAIM);
  for (const [reply, message, lookedUp] of [["The price is now ₦370,000.", "365k abeg", false], ["Okay, ₦365,000 it is!", "365k abeg", false], ["Sorted. Your phone shows 256GB.", "it has 256", false], ["I've updated the condition.", "it is used", false],
    ["Your listing has been changed.", "used", true], ["Done, it is ₦365,000.", "365k", true]] as const) assert.ok(claimsSaleChange(reply, message, lookedUp), reply);
  for (const [reply, message, lookedUp] of [["I haven't changed the price.", "365k abeg", false], ["Phones like that go for ₦300,000 to ₦380,000.", "How much should I sell for?", false], ["Bitcoin is now ₦150,000,000 (source).", "bitcoin 2027", true],
    ["Arsenal have changed their coach.", "football", false], ["A used phone should be wiped before you sell it.", "tips", false]] as const) assert.ok(!claimsSaleChange(reply, message, lookedUp), reply);
});

test("only the detail Neo asked for is saved at once", async () => {
  const phone = person();
  const saved = await send(phone, (await send(phone, "I want to sell my iPhone 13, used, for ₦350,000")).id("Save private draft"), { tap: true });
  assert.match(saved.text, /Which area\?/);
  const asked = await send(phone, "Battery health 89%");
  assert.match(asked.text, /Battery: not set to 89%\nNothing has changed yet/);
  await send(phone, asked.id("Keep draft"), { tap: true });
  assert.doesNotMatch((await send(phone, "Around Tanke")).text, /89%|Nothing has changed yet/);
});

test("a change that would break the item’s own limits is not offered", async () => {
  const phone = person();
  await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  let last = await send(phone, "Fault: mark 1");
  for (let index = 2; index <= 20; index += 1) last = await send(phone, `Fault: mark ${index}`);
  const over = await send(phone, "the hinge don worn", { plan: revise("fault", "hinge don worn") });
  assert.match(over.text, UNCHANGED);
  assert.match(over.text, /Still waiting for your answer:[\s\S]*mark 20\n/);
  assert.match((await send(phone, over.id("Make this change"), { tap: true })).text, /mark 20/);
  assert.ok(last);
});
