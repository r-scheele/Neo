import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;

test("a day somebody mentions never hides a product that is in stock", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348096000100", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Sound Shop", category: "electronics", whatsappNumber: owner.phoneNumber, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Sound Shop", slug: "sound-shop", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Wireless Headphones", category: "electronics", basePrice: 20_000_00 });
  await createProductVariant(db, { productId: product.id, sku: "HP-1", name: "Standard", price: 20_000_00, initialStock: 5 });
  await publishProduct(db, product.id);

  const say = async (fromPhoneNumber: string, body: string, plan: Partial<ConversationPlan>) => {
    const eventId = randomUUID();
    const conversationPlanner: ConversationPlanner = {
      ...mockConversationPlanner,
      plan: async (input: Parameters<ConversationPlanner["plan"]>[0]) =>
        ({ ...await mockConversationPlanner.plan(input), roleContext: "buyer", confidence: 0.95, needsClarification: false, ...plan }) as ConversationPlan,
    };
    return ingestWhatsAppWebhook(db, { verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute, body, messageType: "text", rawPayload: {} }, conversationPlanner, privateTurnsEnabled: true, commerceEnabled: true });
  };
  const found = async (from: string, body: string, entities: ConversationPlan["extractedEntities"]) => {
    const { recommendations } = await say(from, body, { intent: "buyer_discovery", extractedEntities: entities });
    assert.deepEqual(recommendations?.map(({ title }) => title), ["Wireless Headphones"], body);
  };

  // The day belonged to a question about a payment, and the next message starts a search.
  for (const [index, day] of ["yesterday", "Friday", "tomorrow"].entries()) {
    const buyer = `+23480222999${50 + index}`;
    await say(buyer, `What is the reference for the payment I made ${day}?`, { intent: "order_tracking", extractedEntities: { deliveryTiming: day } });
    await found(buyer, "I need headphones", { productQuery: "headphones" });
  }
  // The day is in the search itself.
  for (const [index, day] of ["by Friday", "tomorrow morning", "next week"].entries()) {
    await found(`+23480222999${60 + index}`, `I need headphones ${day}`, { productQuery: "headphones", deliveryTiming: day });
  }
});
