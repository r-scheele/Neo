import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
const planner: ConversationPlanner = {
  ...mockConversationPlanner,
  plan: async (input: Parameters<ConversationPlanner["plan"]>[0]) => ({ ...await mockConversationPlanner.plan(input), intent: "buyer_discovery" as const, roleContext: "buyer" as const, conversationalAct: "task" as const, confidence: 0.9,
    extractedEntities: /black shoes/.test(input.body ?? "") ? { productQuery: "black shoes" } : {} }) as unknown as ConversationPlan,
  checkReply: async () => ({ verdict: "approve" }) as never,
  converse: async () => "Here is a chat answer.",
  assist: async () => ({ reply: "I found black shoes: https://www.jumia.com.ng/mens-shoes/", toolsUsed: ["web_search" as const], sourceUrls: [], latencyMs: 1 }),
};

async function send(body: string, fromPhoneNumber: string, messageType: "text" | "interactive" = "text", privateTurnsEnabled = true) {
  const eventId = randomUUID();
  return (await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute, body, messageType, rawPayload: {} },
    conversationPlanner: planner, privateTurnsEnabled, commerceEnabled: true, assistantToolsEnabled: true, savedRequestsEnabled: true,
  })).outboundMessage;
}

test("adding another shop's item to a cart is answered from the chat, with tappable sizes", async () => {
  const phone = "+2348022299941";
  await send("Find similar black shoes on Jumia under 30k", phone);
  const reply = await send("Please add two to my cart", phone);
  assert.match(reply?.body ?? "", /can’t add items to a Jumia cart, and nothing has been added/);
  assert.match(reply!.body!, /“Find similar black shoes on Jumia under 30k”/);
  const rows = (reply as unknown as { rawPayload: { interactive?: { sections: { rows: { id: string }[] }[] } } }).rawPayload.interactive?.sections[0].rows;
  assert.ok(rows, JSON.stringify(reply));
  const foreign = await send(rows[5].id, "+2348022299942", "interactive");
  const tapped = await send(rows[5].id, phone, "interactive");
  assert.match(tapped?.body ?? "", /^Size 43 noted/);
  assert.match((await send("size 41", phone))?.body ?? "", /^Size 41 noted/);
  await send("Add three to my cart", phone);
  const stale = await send(rows[5].id, phone, "interactive");
  const expired = "That option is no longer available. Please ask again.";
  assert.deepEqual([foreign?.body, stale?.body], [expired, expired]);
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM orders"))!.count, 0);
});

test("disabled private shopping expires a previous size tap without searching or handling cart text", async () => {
  const phone = "+2348022299943";
  const request = "Please add two to my cart";
  await send("Find similar black shoes on Jumia under 30k", phone);
  const active = await send(request, phone);
  const rows = (active?.rawPayload as { interactive: { sections: { rows: { id: string }[] }[] } }).interactive.sections[0].rows;
  assert.match(rows[5].id, /^shop:size:/);
  const tap = await send(rows[5].id, phone, "interactive", false);
  assert.equal(tap?.body, "That option is no longer available. Please ask again.");
  const reply = await send(request, phone, "text", false);
  assert.doesNotMatch(reply?.body ?? "", /size 43 noted|nothing has been added|shop:|that option is no longer available/i);
  for (const answer of [tap, reply]) {
    assert.doesNotMatch(JSON.stringify((answer?.rawPayload as { interactive?: unknown })?.interactive ?? {}), /shop:/);
  }
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM orders"))!.count, 0);
});

test("an old size tap cannot answer a pending buyer selection, even from another sender", async () => {
  const owner = "+2348022299944";
  const other = "+2348022299945";
  await send("Find similar black shoes on Jumia under 30k", owner);
  const active = await send("Please add two to my cart", owner);
  const id = (active?.rawPayload as { interactive: { sections: { rows: { id: string }[] }[] } }).interactive.sections[0].rows[5].id;
  assert.match(id, /^shop:size:/);
  await send("Find similar black shoes on Jumia under 30k", other);
  for (const phone of [owner, other]) {
    await db.execute("UPDATE chat_sessions SET state = 'buyer_selection_required' WHERE phone_number = $1", [phone]);
    const snapshot = () => db.queryOne("SELECT state, metadata_json, state_version, latest_processed_event_id FROM chat_sessions WHERE phone_number = $1", [phone]);
    const before = await snapshot();
    assert.ok(before);
    const tap = await send(id, phone, "interactive");
    assert.equal(tap, undefined);
    assert.deepEqual(await snapshot(), before);
  }
});

test("black sneakers on Jumia: two are remembered and price tracking is declined, not read as order tracking", async () => {
  const phone = "+2348022299946";
  await send("Find black sneakers on Jumia under 30k", phone);
  assert.match((await send("Please add two to my cart", phone))?.body ?? "", /Quantity you want: 2\./);
  for (const body of ["track the price", "tell me when the price drops"]) {
    const reply = await send(body, phone);
    assert.match(reply?.body ?? "", /can’t watch prices on Jumia, so nothing is being tracked/, body);
  }
  assert.doesNotMatch((await send("track the price", "+2348022299947"))?.body ?? "", /Jumia/);
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM orders"))!.count, 0);
});

test("track the price after a search with no result is not answered from order history", async () => {
  const phone = "+2348022299948";
  await send("Hi Neo.", phone);
  await send("Let me know when you find one.", phone);
  await send("Find me black sneakers under ₦20,000.", phone);
  const reply = (await send("Track the price for me.", phone))?.body ?? "";
  assert.match(reply, /nothing is being tracked/);
  assert.doesNotMatch(reply, /orders purchased/);
});
