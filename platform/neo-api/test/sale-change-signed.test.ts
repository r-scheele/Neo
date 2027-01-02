import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createNativeConversationPlanner, createOpenAiConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { WHATSAPP_PRESENTATION_LIMITS } from "../src/shared/presentation/limits";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

/** The emptiest answer a strict schema takes. */
function empty(schema: any): any {
  const type = [schema.type].flat();
  return schema.enum ? schema.enum[0] : type.includes("null") ? null : type[0] === "object"
    ? Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => [key, empty(field)])) : { array: [], string: "", boolean: false, number: 0, integer: 0 }[type[0] as string];
}

type Change = { item: string; to: Record<string, unknown> };
/** One seller's chat through signed callbacks and the real request builder and reader of either planner. Only the model's answer is given. */
function chat(native: boolean, phone: string, t: { mock: { method: typeof import("node:test").mock.method } }) {
  const replies: WhatsAppOutboundMessage[] = [], asked: string[] = [];
  let answer: Change | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)), schema = request.text.format.schema;
    asked.push(String(init.body));
    const common = { confidence: 0.99, clarificationQuestion: "", language: "en-NG" };
    const change = answer && { intent: "unknown", purpose: "change_sale", openItem: answer.item,
      saleChange: { name: null, priceNaira: null, area: null, condition: null, storageGB: null, batteryPercent: null, faults: null, ...answer.to } };
    if (!native) return Response.json({ output_text: JSON.stringify({ ...empty(schema), ...common, understood: true, action: "none", intent: "unknown", roleContext: "unknown", replyMode: "text", purpose: "answer",
      conversationalAct: change ? "none" : "chat", ...change }) });
    const name = change ? "sell_item" : "conversation";
    const args = schema.properties.decision.anyOf.find((route: any) => route.properties.name.enum[0] === name).properties.args;
    return Response.json({ output_text: JSON.stringify({ understood: true, decision: { name, args: { ...empty(args), ...common, ...(change ?? { purpose: "answer", conversationalAct: "chat" }) } } }) });
  });
  const conversationPlanner = (native ? createNativeConversationPlanner : createOpenAiConversationPlanner)({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) { replies.push(message); return { providerMessageId: randomUUID() }; } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner, whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    ownerEntry: async () => "https://example.test/sell", automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled: true });
  async function send(body: string, change?: Change, messageType = "text") {
    answer = change;
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType, body, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } });
    const receipt = await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true, channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex") });
    replies.length = 0;
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    const reply = replies.at(-1), controls = reply?.interactive;
    return { type: reply?.messageType, text: controls?.body ?? reply?.body ?? "", buttons: controls?.type === "button" ? controls.buttons : [] };
  }
  const drafts = async () => Object.fromEntries((await db.query<{ name: string; price: string }>(`SELECT COALESCE(i.web_facts,i.facts)->>'name' AS name, COALESCE(i.web_facts,i.facts)->>'priceKobo' AS price
    FROM neo_personal_items i JOIN users u ON u.id=i.participant_id WHERE u.phone_number=$1 AND i.state='draft'`, [phone])).map(row => [row.name, Number(row.price) / 100]));
  return { send, drafts, asked };
}
const sale = (model: number) => `I want to sell my iPhone ${model}, 128GB, used, ₦350,000 around Tanke`;
const NOT_FOUND = /couldn’t find the item you mean.*nothing was changed/s;

for (const native of [false, true]) {
  const name = native ? "Native" : "the standard planner", digit = native ? 1 : 0;

  test(`${name}: an item that is not for sale here changes no other item, whatever is confirmed next`, async t => {
    const { send, drafts, asked } = chat(native, `+23480111192${digit}1`, t);
    await send(sale(13));
    await send("Save private draft");
    // An item not saved yet is open. It must not take the change meant for another one.
    await send(sale(12));
    for (const item of ["sale_draft_999", "not_listed", "iPhone 12"]) {
      const answer = await send("Listing number 999 should be 299 thousand", { item, to: { priceNaira: 299_000 } });
      assert.match(answer.text, NOT_FOUND, item);
      assert.doesNotMatch(answer.text, /299,000/, item);
      assert.ok(!answer.buttons.some(button => /Confirm|Save/.test(button.title)), item);
      await send("yes");
      assert.deepEqual(await drafts(), { "iPhone 13": 350_000 }, item);
    }
    await send(sale(12));
    await send("Save private draft");
    // Now a saved draft is open, with a change of its own waiting for a yes.
    await send("Listing 1");
    const waiting = await send("make am 330", { item: "", to: { priceNaira: 330_000 } });
    assert.match(waiting.text, /iPhone 13.*350,000.*330,000/s);
    assert.match((await send("Listing 999 should be 299 thousand", { item: "sale_draft_999", to: { priceNaira: 299_000 } })).text, NOT_FOUND);
    await send("yes");
    await send(waiting.buttons[0].id, undefined, "interactive");
    assert.deepEqual(await drafts(), { "iPhone 13": 350_000, "iPhone 12": 350_000 });
    assert.ok(asked.some(body => body.includes("set openItem to not_listed")), "the model is told how to say so");
  });

  test(`${name}: an item discarded or listed since is not changed, and neither is the one left`, async t => {
    const { send, drafts } = chat(native, `+23480111192${digit}2`, t);
    await send(sale(13));
    await send("Save private draft");
    await send(sale(12));
    await send("Save private draft");
    await send("Listing 2");
    const waiting = await send("make am 330", { item: "", to: { priceNaira: 330_000 } });
    assert.match(waiting.text, /iPhone 12.*330,000/s);
    await db.execute("UPDATE neo_personal_items SET state='published', web_facts=facts, expires_at=clock_timestamp()+interval '1 day' WHERE COALESCE(web_facts,facts)->>'name'='iPhone 12' AND participant_id=(SELECT id FROM users WHERE phone_number=$1)", [`+23480111192${digit}2`]);
    assert.match((await send(waiting.buttons[0].id, undefined, "interactive")).text, /Nothing was changed/);
    // Only one draft is left, so the second ID names nothing now.
    assert.match((await send("the iPhone 12 should be 299", { item: "sale_draft_2", to: { priceNaira: 299_000 } })).text, NOT_FOUND);
    await send("yes");
    assert.deepEqual(await drafts(), { "iPhone 13": 350_000 });
  });

  test(`${name}: a long list of faults is sent as text that fits, and its choices work typed`, async t => {
    const { send, drafts } = chat(native, `+23480111192${digit}3`, t);
    const faults = Array.from({ length: 10 }, (_, index) => `Mark ${index} ${"a".repeat(70)}`);
    await send(sale(11));
    assert.equal((await send("make am 330", { item: "sale_item", to: { priceNaira: 330_000 } })).buttons.length, 2, "a short one keeps its buttons");
    const long = await send("these are all its faults", { item: "sale_item", to: { faults } });
    assert.equal(long.type, "text");
    assert.ok(long.text.length > WHATSAPP_PRESENTATION_LIMITS.body && long.text.length <= WHATSAPP_PRESENTATION_LIMITS.textBody, String(long.text.length));
    assert.match(long.text, /Mark 9.*Reply “Save private draft” or “Cancel listing”\.$/s);
    assert.deepEqual(await drafts(), {});
    await send("Save private draft");
    assert.deepEqual(await drafts(), { "iPhone 11": 330_000 });
  });
}
