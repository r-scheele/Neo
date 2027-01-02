import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { createNativeConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("signed Native turns resume the right rental after shopping and review a change without applying it", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T09:50:00Z") });
  const route = defineChannelRoute({
    schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
    accountId: "12345", addressId: "12346", tenantId: "neo", domain: "commerce", environment: "test",
    eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
    operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
      featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
  });
  const replies: string[] = [];

  const planner = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  let purpose = "start_home";
  const decisions: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    const common = { confidence: 0.99, clarificationQuestion: "", language: "en-NG", purpose };
    const decision = purpose === "answer" || purpose === "unclear"
      ? { name: "conversation", args: { ...common, purpose: "answer", conversationalAct: "chat" } }
      : { name: "homes", args: { ...common, openItem: purpose === "start_home" ? "" : "saved_home",
          extractedEntities: { productQuery: "", productId: "", colour: "", size: purpose === "start_home" ? "two bedroom flat" : "", quantity: 0,
            location: purpose === "change_home" ? "Yaba" : purpose === "start_home" ? "Lekki" : "", deliveryTiming: "", minimumPriceNaira: 0,
            maximumPriceNaira: purpose === "start_home" ? 900_000 : 0, orderReference: "", otherWishes: "", saveHome: "", requestedVariants: [] } } };
    if (request.tools) {
      const record = request.tools[0].parameters.properties.record.enum.find((value: string) => value.startsWith("home search: "));
      const [name, args] = purpose === "resume_home" || purpose === "change_home"
        ? ["use_saved_record", { record, words: "", operation: purpose === "resume_home" ? "show" : "revise" }]
        : purpose === "unclear" ? ["ask_which", { question: "Which one?" }] : ["talk", {}];
      return Response.json({ output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] });
    }
    if (decision.name === "homes" && purpose !== "start_home") assert.match(JSON.stringify(request.input), /saved_home/);
    if (purpose === "change_home") assert.match(JSON.parse(request.input[1].content).neoAsked, /say it another way/i);
    decisions.push(purpose);
    return Response.json({ output_text: JSON.stringify({ understood: purpose !== "unclear", decision }) });
  });
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push(message.body ?? message.interactive?.body ?? "");
      return { providerMessageId: randomUUID() };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: planner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled: true,
    homesBrowseTenantId: "neo-homes", assistantToolsEnabled: true,
  });
  const phone = "+2348019700092";
  async function send(body: string) {
    t.mock.timers.tick(1000);
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone,
      messageType: "text", body, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(route),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    await runDurableWorkerOnce(db, { inbox: handlers.inbox, outbox: async () => {} }, { now: new Date().toISOString() });
    assert.ok(await db.queryOne("SELECT 1 FROM inbox_events WHERE id=$1 AND status='completed'", [receipt.event.id]));
    const text = replies.join(" ");
    t.diagnostic(text);
    return text;
  }

  assert.match(await send("I’m looking for a two bedroom flat in Lekki. My budget is 900k per year."), /Lekki/);
  purpose = "answer";
  assert.doesNotMatch(await send("My purchases"), /Lekki/);
  decisions.length = 0;
  purpose = "resume_home";
  assert.match(await send("Back to that place I asked about"), /Lekki.*900,000/);
  purpose = "unclear";
  assert.match(await send("the other thing, sort of"), /say it another way/i);
  purpose = "change_home";
  assert.match(await send("I go to the office three days a week, so Yaba is better"), /Yaba.*Nothing has changed yet/is);
  // A step that waits for an answer takes the full request; the rest is one decision.
  assert.deepEqual(decisions, ["unclear", "change_home"]);
  assert.deepEqual(await db.query("SELECT area_label, notification_consent FROM homes_search_subscriptions"),
    [{ area_label: "Lekki", notification_consent: false }]);
});
