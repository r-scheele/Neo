import "./support/block-network";
import assert from "node:assert/strict";
import crypto, { createHmac, randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute } from "./neo-demand-receipt-fixture";

async function saleChat(t: TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const replies: WhatsAppOutboundMessage[] = [];
  const downloads: string[] = [];
  const handlers = (privateTurnsEnabled: boolean) => createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push(message);
      return { providerMessageId: randomUUID() };
    }, async downloadMedia(media) {
      downloads.push(media.id);
      return { data: Buffer.from("89504e470d0a1a0a1122", "hex"), contentType: "image/png", fileName: "private.png" };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true, commerceEnabled: true, privateTurnsEnabled,
    ownerEntry: async () => "https://example.test/sell",
    saleImages: { processor: { process: async ({ data }) => ({ data, contentType: "image/png" }) },
      storage: { get: async () => Buffer.alloc(0), put: async () => {}, remove: async () => {} } },
  });
  async function send(body: string, messageType = "text", enabled = true, fromPhoneNumber = "+2348019700052") {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber,
      messageType, body, occurredAt: new Date().toISOString(),
      media: messageType === "image" ? { kind: "image", id: "listing-image" } : undefined,
      channelAddress: { businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    await handlers(enabled).inbox(await getInboxEvent(db, receipt.event.id));
    assert.equal(replies.length, 1);
    const reply = replies[0]!;
    return { interactive: reply.interactive, text: reply.interactive?.body ?? reply.body ?? "", tap(title: string) {
      assert.ok(reply.interactive?.type === "button");
      const button = reply.interactive.buttons.find(b => b.title === title);
      assert.ok(button, title);
      return send(button.id, "interactive");
    } };
  }
  return { db, send, downloads };
}

test("signed sale offers photos before an image arrives and saves only the requested image", async t => {
  const { send, downloads } = await saleChat(t);
  const preview = await send("I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.");
  const draft = await preview.tap("Save private draft");
  const request = await draft.tap("Add photos");
  assert.match(request.text, /Send one photo/);
  assert.deepEqual(downloads, []);
  // A withheld caption: nothing is downloaded, the person gets the notice, and the draft still waits for its photo.
  assert.match((await send("my password canaryU1", "image")).text, /password or PIN/);
  assert.deepEqual(downloads, []);
  assert.match((await send("", "image")).text, /1 photo/);
  assert.deepEqual(downloads, ["listing-image"]);
  const listings = await send("Show me my listings.");
  assert.match(listings.text, /iPhone 13/);
  assert.match(listings.text, /private draft/i);
  assert.ok(listings.interactive?.type === "list");
  const row = listings.interactive.sections[0]!.rows[0]!;
  assert.match((await send(row.id, "interactive")).text, /350,000/);
  assert.match((await send(row.title)).text, /350,000/);
  assert.match((await send(row.id)).text, /out of date/);
  assert.match((await send("listing:broken", "interactive")).text, /out of date/);
  assert.match((await send(row.id, "interactive", false)).text, /out of date/);
  assert.match((await send("Listing 1")).text, /350,000/);

  const second = await send("I want to sell my iPhone 12, 128GB, fairly used, for ₦250,000 around Tanke, Ilorin.");
  const saved = await second.tap("Save private draft");
  await saved.tap("Add photos");
  await send("Show me my listings");
  assert.match((await send("Listing 1")).text, /iPhone 13/);
  await send("", "image");
  assert.deepEqual(downloads, ["listing-image"], "navigation must retire the previous photo prompt");
  await send("Price 330k");
  assert.match((await send("Listing 2")).text, /250,000/);
});

test("a listed private draft changes price only after its owner confirms the current review", async t => {
  const { send, db } = await saleChat(t);
  const start = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
  const change = "Please make the price 370k.";
  await send(start);
  await send("Save private draft");
  assert.match((await send("Show me my listings.")).text, /350,000/);
  const review = await send(change);
  assert.match(review.text, /iPhone 13.*350,000.*370,000/s);
  assert.ok(review.interactive?.type === "button");
  const confirm = review.interactive.buttons.find(b => b.title === "Confirm price")!.id;
  const prices = () => db.query("SELECT COALESCE(web_facts,facts)->>'priceKobo' AS price FROM neo_personal_items WHERE state='draft' ORDER BY price");
  await send(confirm, "interactive", true, "+2348019700053");
  assert.deepEqual(await prices(), [{ price: "35000000" }]);
  assert.match((await review.tap("Confirm price")).text, /370,000/);
  assert.match((await send("My listings")).text, /370,000/);
  await send(start.replace("13", "12"));
  await send("Save private draft");
  await send("My listings");
  assert.match((await send(change)).text, /which listing/i);
  await send("Listing 2");
  await send(change);
  await send(confirm, "interactive");
  assert.deepEqual(await prices(), [{ price: "35000000" }, { price: "37000000" }]);
  await send("Listing 2");
  await send("Please make the price 390k.");
  await send("Confirm price");
  assert.deepEqual(await prices(), [{ price: "37000000" }, { price: "39000000" }]);
});

test("a price button still works when its ID looks like a card number, and only for its owner's current review", async t => {
  const { send, db } = await saleChat(t);
  // Real version 4 IDs whose middle digits read as a card number. Only the review's own ID is fixed, so every run meets them.
  const ids = ["d36abe04-0586-4693-9874-5d910b005fb5", "abcd1234-5678-4321-9876-fbcecdefabcd", "6c2b2013-3717-4008-8fda-07ea5f4547be"] as const;
  const original = crypto.randomUUID, next: string[] = [...ids];
  crypto.randomUUID = ((...args: Parameters<typeof original>) => /neo-commerce\/src\/listing-view\.ts/.test(new Error().stack ?? "") ? next.shift() ?? assert.fail("no fixed ID left") : original(...args)) as typeof original;
  syncBuiltinESMExports();
  t.after(() => { crypto.randomUUID = original; syncBuiltinESMExports(); });
  const price = async () => (await db.query<{ price: string }>("SELECT COALESCE(web_facts,facts)->>'priceKobo' AS price FROM neo_personal_items WHERE state='draft'")).map(row => row.price);
  await send("I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.");
  await send("Save private draft");
  await send("Show me my listings.");
  const ask = async (amount: string) => {
    const review = await send(`Please make the price ${amount}.`);
    assert.ok(review.interactive?.type === "button");
    return { review, ids: review.interactive.buttons.map(button => button.id) };
  };

  const first = await ask("370k");
  assert.deepEqual(first.ids, [`listing:confirm:${ids[0]}`, `listing:keep:${ids[0]}`]);
  // Someone else's tap, and the same ID typed, change nothing.
  await send(first.ids[0]!, "interactive", true, "+2348019700053");
  assert.deepEqual(await price(), ["35000000"]);
  assert.match((await first.review.tap("Keep old price")).text, /Kept the old price/);

  await send("Show me my listings.");
  const second = await ask("380k");
  // The earlier review's button is out of date, and the current one still works after it was tried.
  assert.doesNotMatch((await send(first.ids[0]!, "interactive")).text, /Updated/);
  assert.deepEqual(await price(), ["35000000"]);
  assert.doesNotMatch((await send(second.ids[0]!)).text, /Updated/);
  assert.deepEqual(await price(), ["35000000"]);

  await send("Show me my listings.");
  const third = await ask("390k");
  assert.match((await third.review.tap("Confirm price")).text, /Updated iPhone 13 to ₦390,000/);
  assert.deepEqual(await price(), ["39000000"]);
  assert.doesNotMatch((await send(third.ids[0]!, "interactive")).text, /Updated/);
  assert.deepEqual(await price(), ["39000000"]);
});
