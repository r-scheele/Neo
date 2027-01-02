import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute } from "./neo-demand-receipt-fixture";

test("signed unknown text gets one clarification without assuming an activity", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const replies: string[] = [];
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push(message.body ?? message.interactive?.body ?? "");
      return { providerMessageId: randomUUID() };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
    conversationPlanner: { ...mockConversationPlanner, async plan(input) {
      const plan = await mockConversationPlanner.plan(input);
      return input.body === "Show my customers"
        ? { ...plan, intent: "seller_customers", roleContext: "seller", action: "none", needsClarification: false, clarificationQuestion: "" }
        : plan;
    } },
    whatsappDeliveryMode: "direct",
    paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true, commerceEnabled: true, privateTurnsEnabled: true,
  });
  async function send(phone: string, body: string) {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone,
      messageType: "text", body, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    const event = await getInboxEvent(db, receipt.event.id);
    const before = replies.length;
    await handlers.inbox(event);
    await handlers.inbox(event);
    await db.execute("UPDATE inbox_events SET status='completed', completed_at=clock_timestamp() WHERE id=$1", [receipt.event.id]);
    return replies.slice(before);
  }
  const first = "+2348019700251";
  const second = "+2348019700252";
  const answers = [await send(first, "abeg check am"), await send(second, "any update?")];
  const clarification = "What would you like me to check? Please tell me a little more.";
  for (const phone of [first, second]) {
    const refusal = await send(phone, "Show my customers");
    assert.equal(refusal.length, 1);
    assert.match(refusal[0], /can’t access a customer list/);
  }
  answers.push(await send(first, "ok thanks"), await send(second, "Which customer pleaden"));
  assert.deepEqual(answers, [[clarification], [clarification], ["You’re welcome!"],
    ["Sorry, I misunderstood. Which activity did you want me to check?"]]);
  assert.deepEqual(await db.query("SELECT id FROM merchants"), []);
  const help = await send(first, "Help");
  assert.equal(help.length, 1);
  assert.notEqual(help[0], clarification);
  await db.execute("UPDATE chat_sessions SET automation_status='paused' WHERE phone_number=$1", [second]);
  assert.deepEqual(await send(second, "any update?"), []);
});
