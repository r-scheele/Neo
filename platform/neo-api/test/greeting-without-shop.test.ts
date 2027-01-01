// "Hello" opens the seller workspace only for someone who has a shop. Everyone else gets a plain greeting.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMerchant, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";
import { seedExistingSeller } from "./support/existing-seller";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

const WRITTEN = "Hey there! What do you need?";

async function send(phone: string, body: string, messageType: "text" | "interactive" = "text", on = db) {
  const eventId = randomUUID();
  const result = await ingestWhatsAppWebhook(on, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, messageType, body, rawPayload: {} },
    conversationPlanner: { ...mockConversationPlanner, greet: async () => WRITTEN },
    privateTurnsEnabled: true, ownerEntry: async () => "https://example.test/sell",
  });
  const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload)?.interactive;
  return { text: result.outboundMessage?.body ?? "", buttons: controls?.type === "button" ? controls.buttons : [] };
}
const role = async (phone: string) => (await db.query<{ role_context: string }>(
  "SELECT role_context FROM chat_sessions WHERE phone_number = $1 ORDER BY last_message_at DESC LIMIT 1", [phone]))[0]?.role_context;
// Which writer the record of the latest turn names: "model" for the configured one, nothing for a shop summary.
const source = async (phone: string) => JSON.parse((await db.query<{ trace: string }>(
  `SELECT d.tool_results_json AS trace FROM conversation_decisions d JOIN chat_sessions s ON s.id = d.chat_session_id
   WHERE s.phone_number = $1 ORDER BY d.created_at DESC LIMIT 1`, [phone]))[0].trace).greeting?.source;

function plainGreeting(reply: Awaited<ReturnType<typeof send>>) {
  assert.equal(reply.text, WRITTEN);
  assert.deepEqual(reply.buttons, []);
}

test("hello is a plain greeting for an account that carries a seller role but has no shop", async () => {
  for (const [phone, held] of [["+2348011119001", "merchant_owner"], ["+2348011119002", "merchant_staff"]] as const) {
    await createUser(db, { phoneNumber: phone, roles: [held] });
    plainGreeting(await send(phone, "Hello"));
    // An earlier turn may also have left the conversation itself marked as a seller's.
    await db.query("UPDATE chat_sessions SET role_context = 'seller' WHERE phone_number = $1", [phone]);
    plainGreeting(await send(phone, "Hello"));
    assert.equal(await role(phone), "unknown");
  }
  const buyer = "+2348011119006";
  await createUser(db, { phoneNumber: buyer, roles: ["buyer", "merchant_owner"] });
  plainGreeting(await send(buyer, "Hello"));
  assert.equal(await role(buyer), "buyer");
});

test("hello is a plain greeting for a business record that never got a store", async () => {
  const phone = "+2348011119003";
  const owner = await createUser(db, { phoneNumber: phone, roles: ["merchant_owner"] });
  await createMerchant(db, { ownerUserId: owner.id, businessName: "Unfinished", businessType: "whatsapp_progressive", category: "general", whatsappNumber: phone });
  plainGreeting(await send(phone, "Hello"));
  await db.query("UPDATE chat_sessions SET role_context = 'seller' WHERE phone_number = $1", [phone]);
  plainGreeting(await send(phone, "Hello"));
  assert.equal(await role(phone), "unknown");
  assert.equal(await source(phone), "model");
});

test("hello still opens the workspace of someone who has a shop", async () => {
  const phone = "+2348011119004";
  await seedExistingSeller(db, phone);
  for (let turn = 0; turn < 2; turn++) {
    const reply = await send(phone, "Hello");
    assert.match(reply.text, /^Welcome back to WhatsApp Shop 9004\./);
    assert.equal(await role(phone), "seller");
    assert.equal(await source(phone), undefined);
  }
});

test("the shop summary shows a change saved while the greeting was being prepared", async () => {
  const phone = "+2348011119007";
  await seedExistingSeller(db, phone);
  await send(phone, "Hello");
  let renamed = false;
  // Another page saves right after the chat's first look at the shop, before the chat's own transaction.
  const busy = new Proxy(db, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => {
      const found = await value.apply(target, args);
      if (!renamed && /FROM stores/i.test(String(args[0]))) {
        renamed = true;
        await db.execute("UPDATE stores SET name = 'Ada Phones' WHERE slug = 'shop-' || merchant_id AND name = 'WhatsApp Shop 9007'");
      }
      return found;
    };
  } });
  assert.match((await send(phone, "Hello", "text", busy)).text, /^Welcome back to Ada Phones\./);
  assert.ok(renamed);
});

test("a private seller can change the price and save, and hello does not send them to a shop", async () => {
  const phone = "+2348011119005";
  await createUser(db, { phoneNumber: phone, roles: ["merchant_owner"] });
  const first = await send(phone, "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.");
  assert.match(first.text, /350,000/);
  const revised = await send(phone, "Actually make it ₦330k.");
  assert.match(revised.text, /330,000/);
  assert.doesNotMatch(revised.text, /350,000/);
  const save = revised.buttons.find(b => b.title === "Save private draft");
  assert.ok(save, revised.text);
  assert.match((await send(phone, save.id, "interactive")).text, /330,000/);
  plainGreeting(await send(phone, "Hello"));
  const items = await db.query<{ facts: { name: string; priceKobo: number } }>("SELECT facts FROM neo_personal_items");
  assert.deepEqual(items.map(i => [i.facts.name, i.facts.priceKobo]), [["iPhone 13", 33000000]]);
});
