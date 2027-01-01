import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import type { ChatMetadata } from "../src/shared/commerce-conversation-contracts";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppInteractiveMessage } from "../src/shared/whatsapp-contracts";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("only the sender's explicit photo choice reads the image, then forgets its reference", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
  const downloads: string[] = [];
  const messages: string[] = [];
  const searches: string[] = [];
  let webLookupEnabled = true;
  const sender = "+2348098000630";
  async function send(body: string, messageType: "image" | "interactive" | "text", fromPhoneNumber = sender, forwarded = false) {
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute: route, body, messageType, forwarded, rawPayload: {},
        media: messageType === "image" ? { id: "mock-shoes", kind: "image" } : undefined },
      privateTurnsEnabled: true, assistantToolsEnabled: true,
      webLookupEnabled,
      webLookupProvider: { name: "mock", async lookup(request) {
        assert.deepEqual(Object.keys(request).sort(), ["chatSessionId", "messageEventId", "now", "participantUserId", "query"]);
        searches.push(request.query);
        return { status: "ok", query: request.query, sources: [] };
      } },
      provider: { ...mockWhatsAppProvider, async downloadMedia(media) {
        downloads.push(media.id);
        return { data: Buffer.from("sample"), contentType: "image/jpeg", fileName: "photo.jpg" };
      } },
      conversationPlanner: { ...mockConversationPlanner, async assist(input) {
        messages.push(input.message);
        const search = input.tools.find(tool => tool.name === "web_search");
        assert.equal(!!search, webLookupEnabled && input.message === "Find similar");
        if (search) await search.run("black sneakers");
        return { reply: "Black sneakers", toolsUsed: [], sourceUrls: [], latencyMs: 1 };
      } },
    });
    return { ...result, controls: (result.outboundMessage?.rawPayload as { interactive?: WhatsAppInteractiveMessage })?.interactive };
  }
  const review = await send("", "image");
  assert.ok(review.controls?.type === "button");
  assert.deepEqual(review.controls.buttons.map(b => b.title), ["Find similar", "Sell this", "Identify item"]);
  const id = review.controls.buttons[2].id;
  await send(id, "interactive", "+2348098000631");
  await send(id, "text");
  await send(id, "interactive", sender, true);
  assert.equal(downloads.length, 0);
  assert.equal(messages.length, 0);
  const identified = await send(id, "interactive");
  assert.deepEqual(downloads, ["mock-shoes"]);
  assert.deepEqual(messages, ["Identify item"]);
  assert.match(identified.outboundMessage?.body ?? "", /Black sneakers/);
  assert.ok(!JSON.stringify(identified.session.metadata).includes("mock-shoes"));
  await send(id, "interactive");
  await send("", "image");
  await send("Find similar", "text");
  assert.deepEqual(downloads, ["mock-shoes", "mock-shoes"]);
  assert.deepEqual(messages, ["Identify item", "Find similar"]);
  assert.deepEqual(searches, ["black sneakers"]);
  webLookupEnabled = false;
  const disabled = await send("", "image");
  assert.ok(disabled.controls?.type === "button");
  await send(disabled.controls.buttons[0].id, "interactive");
  assert.deepEqual(messages, ["Identify item", "Find similar", "Find similar"]);
  webLookupEnabled = true;
  await send("", "image");
  await send("Sell this", "text");
  const expired = await send("", "image");
  assert.ok(expired.controls?.type === "button");
  const metadata = expired.session.metadata as ChatMetadata;
  assert.ok(metadata.pendingItemPhoto);
  await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2",
    [JSON.stringify({ ...metadata, pendingItemPhoto: { ...metadata.pendingItemPhoto, expiresAt: 1 } }), expired.session.id]);
  await send(expired.controls.buttons[0].id, "interactive");
  await send(expired.controls.buttons[2].id, "interactive");
  assert.equal(downloads.length, 3);
  assert.deepEqual(searches, ["black sneakers"]);
});

test("a photo Neo could not read is explained on the next turn", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
  let photoOpens = true;
  const told: string[][] = [];
  const send = async (body: string, messageType: "image" | "text") => {
    const eventId = randomUUID();
    return (await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348098000632", channelRoute: route, body, messageType, rawPayload: {},
        media: messageType === "image" ? { id: "mock-shoes", kind: "image" } : undefined },
      privateTurnsEnabled: true, assistantToolsEnabled: true,
      provider: { ...mockWhatsAppProvider, async downloadMedia() {
        if (!photoOpens) throw new Error("gone");
        return { data: Buffer.from("sample"), contentType: "image/jpeg", fileName: "photo.jpg" };
      } },
      conversationPlanner: { ...mockConversationPlanner, plan: async input => ({ ...await mockConversationPlanner.plan(input), intent: "unknown", conversationalAct: "chat" }), async assist(input) {
        if (input.image) { input.onFailure?.("provider_error"); return undefined; }
        told.push(input.history?.recent.flatMap(entry => entry.noAnswer ?? []) ?? []);
        return { reply: "I could not read it.", toolsUsed: [], sourceUrls: [], latencyMs: 1 };
      } },
    })).outboundMessage?.body;
  };
  await send("", "image");
  assert.equal(await send("Identify item", "text"), "I can’t read that photo now. Send it again with your question.");
  await send("Why?", "text");
  photoOpens = false;
  await send("", "image");
  await send("Identify item", "text");
  await send("Why?", "text");
  assert.deepEqual(told, [["the service that writes replies failed"], ["the service that writes replies failed", "the photo could not be opened"]]);
});
