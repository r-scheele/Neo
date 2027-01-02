import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { capabilitiesForTurn, offeredVocabulary, plannerInstructions, TURN_CAPABILITIES, TURN_CAPABILITY_IDS, withinCapabilities } from "../src/shared/turn-capabilities";
import type { ConversationPlan, ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { seedExistingSeller } from "./support/existing-seller";

const SHOP_INTENTS = ["seller_orders", "seller_payouts", "seller_customers"] as const;
const shopper = capabilitiesForTurn({ commerceEnabled: true, privateTurns: true, homes: true });
const owner = capabilitiesForTurn({ commerceEnabled: true, ownsShop: true, privateTurns: true, homes: true });

const plan = (change: Partial<ConversationPlan> = {}): ConversationPlan => ({
  intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text", action: "none", selectionIndex: 0,
  needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test", ...change,
}) as ConversationPlan;

type SentRequest = { input: { role: string; content: string }[]; text: { format: { schema: { properties: any } } } };

/** One planner call with a model that answers what the test says; returns the plan and what was sent. */
async function planned(t: test.TestContext, output: Partial<ConversationPlan>, input: Partial<ConversationPlannerInput>) {
  let sent: SentRequest | undefined;
  const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as SentRequest;
    return Response.json({ output_text: JSON.stringify(plan(output)) });
  });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const result = await planner.plan({ messageType: "text", ...input });
  mock.mock.restore();
  assert.ok(sent);
  return { result, prompt: sent.input[0]!.content, user: JSON.parse(sent.input[1]!.content), schema: sent.text.format.schema.properties };
}

test("shop work is offered only to someone who owns a shop, and commerce does not make it the default", () => {
  assert.ok(!shopper.includes("shop"));
  assert.ok(owner.includes("shop"));
  for (const offered of [shopper, owner]) {
    const text = plannerInstructions(offered);
    assert.match(text, /^You are the planner for Neo, one everyday assistant/);
    assert.match(text, /No capability is the default/);
    assert.doesNotMatch(text, /planner for buying and selling/);
  }
  const text = plannerInstructions(shopper);
  for (const intent of SHOP_INTENTS) assert.doesNotMatch(text, new RegExp(intent));
  assert.match(plannerInstructions(owner), /they are also an ordinary customer/);
});

test("turning commerce off leaves everything else and keeps the plain refusal", () => {
  const offered = capabilitiesForTurn({ commerceEnabled: false, ownsShop: true, privateTurns: true, homes: true });
  for (const id of ["conversation", "human_support", "privacy", "homes", "reminders", "activities", "shopping_closed"] as const) assert.ok(offered.includes(id), id);
  for (const id of ["shopping", "orders", "sell_item", "shop"] as const) assert.ok(!offered.includes(id), id);
  assert.match(plannerInstructions(offered), /Commerce .* is currently disabled/);
});

test("the model's answer format has no shop reads for someone without a shop", async (t) => {
  const { schema, prompt, user } = await planned(t, {}, { body: "How far", offered: shopper });
  for (const intent of SHOP_INTENTS) assert.ok(!schema.intent.enum.includes(intent), intent);
  assert.ok(!schema.intents.items.properties.type.enum.includes("seller_action"));
  assert.ok(!schema.requiredTools.items.enum.includes("list_seller_customers"));
  assert.ok(!schema.semanticDelta.properties.goal.properties.type.enum.some((goal: string) => goal.startsWith("seller_")));
  assert.doesNotMatch(JSON.stringify([prompt, user]), /seller_customers|seller_payouts|seller_orders/);
  const shop = await planned(t, {}, { body: "How far", offered: owner });
  for (const intent of SHOP_INTENTS) assert.ok(shop.schema.intent.enum.includes(intent), intent);
});

test("a planner that picks something not offered changes no role and reads nothing", () => {
  const wrong = withinCapabilities(plan({
    intent: "seller_customers", roleContext: "seller", requiredTools: ["list_seller_customers"],
    proposedStateChanges: [{ operation: "set", path: "currentGoal", value: "customers" }] as never,
  }), shopper);
  assert.equal(wrong.intent, "unknown");
  assert.equal(wrong.roleContext, "unknown");
  assert.deepEqual(wrong.requiredTools, []);
  assert.deepEqual(wrong.proposedStateChanges, []);
  assert.equal(wrong.semanticDelta, undefined);
  assert.equal(wrong.conversationalAct, "chat");
  const right = plan({ intent: "seller_customers", roleContext: "seller", requiredTools: ["list_seller_customers"] });
  assert.deepEqual(withinCapabilities(right, owner), { ...right, semanticDelta: undefined });
});

test("words about customers, orders, money or a business are not turned into shop work", async (t) => {
  // The model reads each as ordinary conversation. Nothing in the code may overrule it, even for an owner.
  for (const offered of [shopper, owner]) for (const body of [
    "Remind me to message a customer tomorrow by 9", "I own a small bakery business, any advice for rainy season?",
    "add 5k to what I told you is left for data", "who bought Twitter?", "show my payout options for a pension",
    "list the orders a doctor can deliver over the phone", "abeg no ask plenty question", "sort this out for me",
    "[redacted] asked me to remind his customers", "my customers keep calling me",
  ]) {
    const { result } = await planned(t, { intent: "unknown", conversationalAct: "chat" }, {
      body, offered, session: { roleContext: "seller", currentIntent: "unknown", state: "identified" },
    });
    assert.equal(result.intent, "unknown", body);
    assert.notEqual(result.roleContext, "seller", body);
  }
});

test("switched-off actions and private purposes are not in the answer format, and older replies lose them", async (t) => {
  const plain = capabilitiesForTurn({ commerceEnabled: true });
  const closed = await planned(t, {
    intents: [{ type: "seller_action", confidence: 0.9 }, { type: "general_conversation", confidence: 0.5 }], purpose: "request_reminder",
  }, { body: "How far", offered: plain });
  for (const tool of ["create_order", "initiate_payment", "create_reorder_cart", "save_buyer_intent"]) assert.ok(!closed.schema.requiredTools.items.enum.includes(tool), tool);
  assert.deepEqual(closed.schema.purpose.enum, ["answer", "unclear_action", "unproven_payment"]);
  assert.deepEqual(closed.schema.action.enum, ["none", "share_group_deal"]);
  assert.ok(!closed.schema.intents.items.properties.type.enum.includes("start_checkout"));
  const paid = await planned(t, { intent: "buyer_discovery", roleContext: "buyer", action: "payment_mark_paid", extractedEntities: { productQuery: "nice weather" } } as never, { body: "nice weather", offered: plain });
  assert.equal(paid.result.action, "none");
  const waiting = capabilitiesForTurn({ commerceEnabled: true, paymentPending: true });
  assert.ok(offeredVocabulary(waiting).actions.includes("payment_mark_paid"));
  assert.ok(!offeredVocabulary(owner).tools.includes("get_seller_attention_summary"));
  assert.ok(offeredVocabulary(capabilitiesForTurn({ commerceEnabled: true, ownsShop: true, shopAttention: true })).tools.includes("get_seller_attention_summary"));
  assert.deepEqual(closed.result.intents, [{ type: "general_conversation", confidence: 0.5 }]);
  assert.equal(closed.result.purpose, "answer");
  const open = capabilitiesForTurn({ commerceEnabled: true, canCheckout: true, canReorder: true, savedItems: true, privateTurns: true, homes: true });
  const full = await planned(t, {}, { body: "How far", offered: open });
  assert.ok(full.schema.intents.items.properties.type.enum.includes("start_checkout"));
  for (const tool of ["create_order", "initiate_payment", "create_reorder_cart", "save_buyer_intent"]) assert.ok(full.schema.requiredTools.items.enum.includes(tool), tool);
  assert.ok(full.schema.purpose.enum.includes("request_reminder"));
});

test("changing an item for sale is in the request only while there is one to change", async (t) => {
  const without = await planned(t, { purpose: "change_sale", saleChange: { field: "price", value: "370k" } }, { body: "370k", offered: shopper });
  assert.ok(!("saleChange" in without.schema) && !without.schema.purpose.enum.includes("change_sale"));
  assert.equal(without.result.purpose, "unclear_action", "a change to an item they do not have is never left to a writer");
  const open = capabilitiesForTurn({ commerceEnabled: true, openSale: true });
  const offered = await planned(t, { purpose: "change_sale", saleChange: { field: "price", value: "370k", item: "my phone" } }, { body: "370k", offered: open });
  assert.ok(offered.schema.purpose.enum.includes("change_sale"));
  assert.deepEqual(offered.schema.saleChange.required, ["field", "value", "item"]);
  assert.deepEqual([offered.result.purpose, offered.result.saleChange], ["change_sale", { field: "price", value: "370k", item: "my phone" }]);
  assert.ok(!capabilitiesForTurn({ commerceEnabled: false, openSale: true }).includes("open_sale"));
});

test("every capability states its contract and the document lists the same ones", () => {
  const page = readFileSync(join(import.meta.dirname, "../../../docs/turn-capabilities.md"), "utf8");
  const rows = [...page.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(rows, [...TURN_CAPABILITY_IDS]);
  for (const id of TURN_CAPABILITY_IDS) {
    const capability = TURN_CAPABILITIES[id];
    for (const field of ["does", "permission", "confirmation", "returns", "recovery", "cost", "controls"] as const) assert.ok(capability[field].trim(), `${id}.${field}`);
    assert.ok(page.includes(capability.permission), `${id} permission`);
    assert.ok(page.includes(capability.confirmation), `${id} confirmation`);
  }
  assert.ok(offeredVocabulary(shopper).intents.includes("unknown"));
});

test("a wrong shop guess leaves no seller state behind, and an existing chat left as a seller recovers", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const seen: ConversationPlannerInput[] = [];
  const send = (phone: string, body: string, output: Partial<ConversationPlan>, extra: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: phone, messageType: "text", body, ...extra });
    return ingestWhatsAppWebhook(db, {
      ...options, rawBody, signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: { name: "wrong guess", plan: (input) => { seen.push(input); return plan(output); } },
    });
  };
  const roles = async (phone: string) => JSON.parse((await db.queryOne<{ roles_json: string }>("SELECT roles_json FROM users WHERE phone_number = $1", [phone]))!.roles_json);
  const shops = async () => Number((await db.queryOne<{ total: string }>("SELECT count(*) AS total FROM merchants"))!.total);
  const customer = "+2348091117001";

  // Talking to Neo gives nobody a role, whatever the planner guessed.
  const guess = { intent: "seller_customers", roleContext: "seller", requiredTools: ["list_seller_customers"] } as Partial<ConversationPlan>;
  const first = await send(customer, "Please help me plan my cousin's birthday", guess);
  assert.ok(first.outboundMessage?.body);
  assert.equal(first.session.roleContext, "unknown");
  assert.deepEqual(await roles(customer), []);
  assert.ok(!seen.at(-1)!.offered!.includes("shop"));

  // A chat an older release left as a seller keeps its history and stops being one.
  const leaveAsSeller = () => db.execute(`UPDATE chat_sessions SET role_context = 'seller', current_intent = 'seller_customers', state = 'seller_customers_list',
    metadata_json = $1 WHERE id = $2`, [JSON.stringify({ sellerCustomers: { step: "list" } }), first.session.id]);
  await leaveAsSeller();
  const next = await send(customer, "Any advice on a good venue?", guess);
  assert.equal(next.session.id, first.session.id);
  assert.equal(next.session.roleContext, "unknown");
  assert.doesNotMatch(next.session.currentIntent ?? "", /seller/);
  assert.doesNotMatch(JSON.stringify(next.session.metadata), /sellerCustomers/);
  assert.equal(seen.at(-1)!.session?.roleContext, "unknown");
  assert.doesNotMatch(next.outboundMessage?.body ?? "", /shop|customer/i);
  assert.equal(await shops(), 0);
  // The same is true when that next message is a photo.
  await leaveAsSeller();
  const photo = await send(customer, "", { intent: "unknown" }, { messageType: "image", mediaUrl: "https://example.test/photo.jpg" });
  assert.doesNotMatch(`${photo.session.roleContext} ${photo.session.currentIntent} ${photo.session.state} ${JSON.stringify(photo.session.metadata)}`, /seller/i);

  // A role label on ordinary talk is not shopping.
  const chatter = "+2348091117003";
  await send(chatter, "Can you suggest a birthday venue?", { intent: "unknown", conversationalAct: "chat", roleContext: "buyer" });
  assert.deepEqual(await roles(chatter), []);

  // A shop command by name is refused without a model call, and without offering the shop to the planner.
  const calls = seen.length;
  const refused = await send(chatter, "Show my customers", { intent: "unknown", conversationalAct: "chat" });
  assert.equal(seen.length, calls);
  assert.equal(refused.session.state, "seller_customers_access_denied");
  assert.notEqual(refused.session.roleContext, "seller");
  assert.ok(seen.every((input) => !input.offered!.includes("shop")));

  // Someone who does own a shop still gets their own records.
  const seller = "+2348091117002";
  await seedExistingSeller(db, seller);
  const served = await send(seller, "Show my customers", guess);
  assert.equal(served.session.currentIntent, "seller_customers");
  assert.equal(await shops(), 1);

  // Owning a shop is not asking about it: a wrong guess, or the words "business status", does not open its records.
  const other = "+2348091117004";
  await seedExistingSeller(db, other);
  for (const [body, output] of [
    ["Can you suggest a birthday venue?", guess],
    ["Can you suggest a birthday venue?", { intent: "seller_orders", roleContext: "seller" }],
    ["What music do my customers listen to at weddings?", guess],
    ["How do I write a business status report?", { intent: "unknown", conversationalAct: "chat" }],
    ["How do I write a business status report?", { intent: "unknown", conversationalAct: "none" }],
    ["How do I verify a business before I pay them?", { intent: "unknown", conversationalAct: "none" }],
    ["What products are listed on the stock exchange?", { intent: "unknown", conversationalAct: "none" }],
    ["What should I do today?", { intent: "unknown", conversationalAct: "none" }],
  ] as [string, Partial<ConversationPlan>][]) {
    const reply = await send(other, body, output, {}, { retentionSellerAttentionEnabled: true });
    assert.ok(seen.at(-1)!.offered!.includes("shop"));
    assert.ok(reply.outboundMessage?.body, body);
    assert.doesNotMatch(`${reply.session.currentIntent} ${reply.session.state}`, /seller/, body);
    assert.doesNotMatch(reply.outboundMessage?.body ?? "", /customers|your shop|verif|attention/i, body);
  }

  // The wording does not decide it either. The same intent opens the list once the plan says the list is what was asked for.
  const meant = { intent: "seller_customers", roleContext: "seller", intents: [{ type: "read_seller_customers", confidence: 0.9 }], requiredTools: ["list_seller_customers"] } as Partial<ConversationPlan>;
  assert.equal((await send(other, "Who shops with me the most?", meant)).session.currentIntent, "seller_customers");
});

test("a search that finds nothing gives no buyer role, and a numbered order is looked up or refused", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const send = (phone: string, body: string, output: Partial<ConversationPlan>) => {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: phone, messageType: "text", body });
    return ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: { name: "scripted", plan: () => plan(output) } });
  };
  const roles = async (phone: string) => JSON.parse((await db.queryOne<{ roles_json: string }>("SELECT roles_json FROM users WHERE phone_number = $1", [phone]))!.roles_json);
  const phone = "+2348091117011";
  const wrong = { intent: "buyer_discovery", roleContext: "buyer", extractedEntities: { productQuery: "birthday venue" } } as Partial<ConversationPlan>;
  // A new contact, then the same person once Neo knows them.
  for (const body of ["Can you suggest a birthday venue?", "Any nice birthday venue?"]) {
    const searched = await send(phone, body, wrong);
    assert.equal(searched.session.roleContext, "unknown", body);
    assert.deepEqual(await roles(phone), [], body);
  }
  const shopKeeper = "+2348091117012";
  await seedExistingSeller(db, shopKeeper);
  for (const sender of [phone, shopKeeper]) for (const output of [{ intent: "unknown", conversationalAct: "chat" }, { intent: "seller_orders", roleContext: "seller" }] as Partial<ConversationPlan>[]) {
    const order = await send(sender, "Show me order NEO-20260710-ABCD", output);
    assert.match(order.outboundMessage?.body ?? "", /order/i);
    assert.doesNotMatch(order.outboundMessage?.body ?? "", /can’t answer that one/i);
  }
  assert.deepEqual(await roles(phone), []);
});

/** An owner's chat, a way to send a planned message, and a check that a message opened none of the shop's records. */
async function ownerChat(t: { after(close: () => Promise<void>): void }, owner: string) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await seedExistingSeller(db, owner);
  let task = "unknown identified";
  const send = async (body: string, output: Partial<ConversationPlan>) => {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: owner, messageType: "text", body });
    const reply = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: { name: "scripted", plan: () => plan(output) } });
    return { reply, before: task, task: task = `${reply.session.currentIntent} ${reply.session.state}` };
  };
  // Nothing is read and no shop task is opened. What was open before stays open, or is cleared when its list was empty.
  const closed = async (body: string, output: Partial<ConversationPlan>) => {
    const { reply, before, task: after } = await send(body, output);
    assert.ok(reply.outboundMessage?.body, body);
    assert.doesNotMatch(reply.outboundMessage?.body ?? "", /payout|customers|orders|your shop|verif|Demo/i, body);
    assert.ok(after === before || !/seller|product/.test(after), `${body}: ${before} became ${after}`);
  };
  return { db, send, closed };
}

test("one label never opens payouts, customers or orders, not even right after the same read", async (t) => {
  const { send, closed } = await ownerChat(t, "+2348091117021");
  for (const [command, intent] of [["Show my payouts", "seller_payouts"], ["Show my customers", "seller_customers"], ["View orders", "seller_orders"]] as const) {
    assert.match((await send(command, {})).task, new RegExp(intent), command);
    await closed("Can you suggest a birthday venue?", { intent, roleContext: "seller" });
  }
});

test("shop status and the product list need as much evidence as orders, payouts and customers", async (t) => {
  const owner = "+2348091117022";
  const { db, send, closed } = await ownerChat(t, owner);
  for (const [intent, decision, tool] of [
    ["seller_registration", "read_seller_workspace_status", "get_seller_workspace_status"],
    ["product_creation", "read_seller_products", "list_seller_catalogue"],
  ] as const) {
    const label = { intent, roleContext: "seller", intents: [{ type: decision, confidence: 0.9 }] } as Partial<ConversationPlan>;
    await closed("Can you suggest a birthday cake?", label);
    assert.match((await send("Where do things stand now?", { ...label, requiredTools: [tool] })).task, /seller|product/, `${decision} with its tool`);
    await db.execute("UPDATE chat_sessions SET current_intent = 'unknown', state = 'identified', metadata_json = '{}' WHERE phone_number = $1", [owner]);
  }
  // Setup shows an owner their shop's status, so the bare setup label opens nothing either. Naming the action still starts it.
  const setup = { intent: "seller_registration", roleContext: "seller" } as Partial<ConversationPlan>;
  await closed("Can you suggest a birthday cake?", setup);
  await closed("Can you suggest a birthday cake?", { ...setup, intents: [{ type: "seller_action", confidence: 0.9 }] });
  assert.match((await send("I want to get my shop verified", { ...setup, intents: [{ type: "seller_protected_handoff_action", confidence: 0.9 }] })).task, /seller/);
});

test("an order number is looked up or refused even when the plan calls it shopping", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const keeper = "+2348091117032";
  await seedExistingSeller(db, keeper);
  const wrong = { intent: "buyer_discovery", roleContext: "buyer", intents: [{ type: "search_products", confidence: 0.9 }], requiredTools: ["search_products"],
    extractedEntities: { productQuery: "party decorations" } } as Partial<ConversationPlan>;
  for (const phone of ["+2348091117031", keeper]) {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: phone, messageType: "text", body: "Can you find order NEO-20261230-ABC for me?" });
    const reply = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: { name: "scripted", plan: () => plan(wrong) } });
    assert.match(reply.outboundMessage?.body ?? "", /order/i);
    assert.doesNotMatch(reply.outboundMessage?.body ?? "", /party decorations|in stock/i);
    assert.doesNotMatch(JSON.stringify(reply.session.metadata), /party decorations/);
  }
});
