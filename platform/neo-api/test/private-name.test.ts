import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createUser } from "../src/commerce/commerce";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("a name question without assistant tools reads only the verified sender profile", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
  const phone = "+2348098000641";
  await createUser(db, { phoneNumber: phone, name: "Ada" });
  async function ask(fromPhoneNumber: string, body: string) {
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute, body, messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true,
      conversationPlanner: { ...mockConversationPlanner, plan() { throw new Error("No planner needed"); } },
    });
    assert.equal(result.outboundMessage?.messageType, "text");
    return result.outboundMessage?.body;
  }
  assert.equal(await ask(phone, "What’s my name?"), "Your name is Ada.");
  assert.equal(await ask("+2348098000642", "What is my name?"), "I don’t know your name yet.");
});
