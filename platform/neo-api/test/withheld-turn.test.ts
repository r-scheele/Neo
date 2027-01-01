// Synthetic values only. Nothing here is a real credential.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createOpenAiAssistant } from "../src/shared/assistant-turn";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { createOpenAiConversationQualityReviewer, gradeConversationDecisions } from "../src/shared/conversation-review";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "../src/shared/secret-redaction";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const CANARY = "canaryU1";
const WITHHELD = [
  ["find me shoes, my opay password canaryU1", WITHHELD_MESSAGE],
  ["my OTP is 482913 and my opay password canaryU1", WITHHELD_IDENTITY_MESSAGE],
] as const;
const NOTICE = { [WITHHELD_MESSAGE]: /^I removed that message because it may have had a password or PIN/, [WITHHELD_IDENTITY_MESSAGE]: /^I removed the identity number from this chat/ };

/** Every stored row in this test's schema that still holds the value. */
async function storedCopies(db: AppDatabase, value: string): Promise<string[]> {
  const tables = await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
  const found: string[] = [];
  for (const { name } of tables) {
    const row = await db.queryOne<{ total: string }>(`SELECT count(*) AS total FROM "${name}" AS item WHERE item::text LIKE $1`, [`%${value}%`]);
    if (Number(row?.total)) found.push(name);
  }
  assert.ok(tables.length > 50, "the scan must see the real schema");
  return found;
}

test("a withheld message reaches no model and its secret is stored nowhere, on first delivery, redelivery and replay", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    return Response.json({ output_text: JSON.stringify({ intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text", action: "none",
      needsClarification: false, language: "en-NG", reason: "chat", conversationalAct: "chat", reply: "Okay.", violations: [], grounded: true }) });
  });
  const real = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  let assisted = 0;
  const planner: ConversationPlanner = { ...real, async assist() { assisted += 1; return { reply: "Okay.", toolsUsed: [], sourceUrls: [], latencyMs: 1 }; } };
  const send = (body: string, extra: Record<string, unknown> = {}, eventId: string = randomUUID()) => ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277011", body, messageType: "text", rawPayload: { text: { body } }, ...extra },
    conversationPlanner: planner, assistantToolsEnabled: true,
  } as Parameters<typeof ingestWhatsAppWebhook>[1]);

  // The control proves the counters see a real call.
  await send("Any tips for a long bus trip?");
  assert.ok(requests > 0 && assisted > 0, `each hook runs: ${JSON.stringify({ requests, assisted })}`);

  for (const [body, marker] of WITHHELD) {
    requests = assisted = 0;
    const eventId = randomUUID();
    const first = await send(body, {}, eventId);
    assert.equal(first.message.body, marker);
    assert.match(first.outboundMessage?.body ?? "", NOTICE[marker]);
    assert.equal((await send(body, {}, eventId)).duplicate, true);
    await send(body, { messageType: "image", media: { id: `media-${eventId}`, kind: "image", mimeType: "image/jpeg" } });
    // Offline replay re-plans the stored body through the same planner.
    await real.capturePlan!({ body: first.message.body, messageType: "text" });
    assert.deepEqual({ requests, assisted }, { requests: 0, assisted: 0 }, marker);
    assert.deepEqual(await storedCopies(db, CANARY), [], marker);
  }
  assert.deepEqual(await storedCopies(db, "482913"), []);
});

test("a photo with a withheld caption is never downloaded or shown to a model, and a normal photo is", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const downloads: string[] = [];
  const assisted: { body?: string; image: boolean }[] = [];
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests += 1; return Response.json({}); });
  const provider = Object.assign({}, mockWhatsAppProvider, {
    downloadMedia: async (media: { id: string }) => {
      downloads.push(media.id);
      return { contentType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]), fileName: "photo.jpg" };
    },
  }) as unknown as WhatsAppProvider;
  let plans = 0;
  const planner: ConversationPlanner = {
    ...mockConversationPlanner,
    name: "scripted",
    plan: (input) => { plans += 1; return { ...(mockConversationPlanner.plan(input) as ConversationPlan), intent: "unknown", conversationalAct: "chat" }; },
    async assist(input) { assisted.push({ body: input.message, image: Boolean(input.image) }); return { reply: "A nice photo.", toolsUsed: [], sourceUrls: [], latencyMs: 1 }; },
  };
  const send = async (phone: string, caption: string) => {
    const eventId = randomUUID();
    return ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, body: caption, messageType: "image",
        media: { id: `media-${eventId}`, kind: "image", mimeType: "image/jpeg" }, rawPayload: { image: { caption } } },
      conversationPlanner: planner, assistantToolsEnabled: true, provider,
    } as Parameters<typeof ingestWhatsAppWebhook>[1]);
  };

  // The control: the same sender setup with a harmless caption is downloaded once and reaches the assistant with the image.
  const normal = await send("+2348022277021", "What kind of flower is this?");
  assert.equal(normal.outboundMessage?.body, "A nice photo.");
  assert.deepEqual({ downloads: downloads.length, plans, assisted: assisted.map(({ image }) => image) }, { downloads: 1, plans: 1, assisted: [true] });

  for (const [index, [caption, marker]] of WITHHELD.entries()) {
    downloads.length = assisted.length = plans = requests = 0;
    const withheld = await send(`+234802227703${index}`, caption);
    assert.equal(withheld.message.body, marker);
    assert.match(withheld.outboundMessage?.body ?? "", NOTICE[marker]);
    assert.deepEqual({ downloads: downloads.length, plans, assisted: assisted.length, requests }, { downloads: 0, plans: 0, assisted: 0, requests: 0 }, marker);
    assert.deepEqual(await storedCopies(db, CANARY), [], marker);
  }
});

test("an order waiting for a payment receipt downloads nothing from a withheld message", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  let downloads = 0;
  const provider = Object.assign({}, mockWhatsAppProvider, {
    downloadMedia: async () => { downloads += 1; return { contentType: "image/png", data: Buffer.from("89504e470d0a1a0a1122", "hex"), fileName: "photo.png" }; },
  }) as unknown as WhatsAppProvider;
  const uploadStorage = { get: async () => Buffer.alloc(0), put: async () => {}, remove: async () => {} };
  const send = (phone: string, body: string) => {
    const eventId = randomUUID();
    return ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, body, messageType: "image",
        media: { id: `media-${eventId}`, kind: "image", mimeType: "image/png" }, rawPayload: { image: { caption: body } } },
      provider, uploadStorage, conversationPlanner: mockConversationPlanner,
    } as unknown as Parameters<typeof ingestWhatsAppWebhook>[1]);
  };
  const purchase = { step: "ordered", query: "shoes", orderId: "order-1", paymentId: "payment-1" };
  for (const [index, [caption, marker]] of WITHHELD.entries()) {
    const phone = `+23480222771${index}0`;
    const { session } = await send(phone, caption);
    const wait = () => db.execute("UPDATE chat_sessions SET state = 'buyer_order_payment_pending', current_intent = 'buyer_discovery', metadata_json = $2 WHERE id = $1",
      [session.id, JSON.stringify({ buyerDiscovery: purchase })]);
    await wait();
    downloads = 0;
    const withheld = await send(phone, caption);
    assert.equal(downloads, 0, marker);
    assert.deepEqual((withheld.session.metadata as Record<string, unknown>).buyerDiscovery, purchase, marker);
    if (marker === WITHHELD_MESSAGE) assert.equal(withheld.session.state, "buyer_order_payment_pending");
    // The control: the same step does fetch an ordinary photo. The order is a stand-in, so storing that photo then fails.
    await wait();
    await assert.rejects(send(phone, ""), /private_uploads_order_id_fkey/);
    assert.equal(downloads, 1, "ordinary photo");
  }
});

test("a signed Homes photo with a withheld caption is not fetched or saved, and the listing question stays open", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = defineChannelRoute({ ...alertRoute, routeId: "homes-test", accountId: "homes-business", addressId: "homes-number", tenantId: "neo-homes", domain: "homes",
    eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1" });
  const meta = createMetaWhatsAppProvider({ accessToken: "test", appSecret: "test-secret", phoneNumberId: route.addressId });
  let downloads = 0, saves = 0;
  const replies: string[] = [];
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider,
      async sendMessage(message) { replies.push(message.interactive?.body ?? message.body ?? ""); return { providerMessageId: randomUUID(), rawPayload: {} }; },
      async downloadMedia() { downloads += 1; return { data: Buffer.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg", fileName: "inside.jpg" }; } },
    uploadStorage: { async get() { return Buffer.alloc(0); }, async put() { saves += 1; }, async remove() {} },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
    homesEnabled: true, homesSupplyEnabled: true, homesDemandEnabled: true, homesMatchingEnabled: true, appUrl: "http://127.0.0.1:3290",
  });
  const send = async (message: Record<string, unknown>) => {
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: route.addressId },
      messages: [{ id: `wamid.${randomUUID()}`, from: "2348022277061", timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
    const receipt = await receiveWhatsAppCallback(db, { provider: meta, rawBody, environment: "test", channelRoutes: createChannelRouteDirectory(route),
      signature: `sha256=${createHmac("sha256", "test-secret").update(rawBody).digest("hex")}` });
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    return replies.at(-1) ?? "";
  };
  const text = (body: string) => send({ type: "text", text: { body } });
  const photo = (caption: string) => send({ type: "image", image: { id: "photo-1", mime_type: "image/jpeg", caption } });
  const listings = () => db.query<{ area_label: string | null }>("SELECT * FROM homes_listings");

  await text("I'm moving out");
  const before = await listings();
  assert.equal(before.length, 1);
  for (const [caption] of WITHHELD) assert.match(await photo(caption), /again without passwords, PINs or verification codes\. Nothing was saved/);
  assert.deepEqual({ downloads, saves }, { downloads: 0, saves: 0 });
  assert.deepEqual(await listings(), before);
  assert.deepEqual(await storedCopies(db, CANARY), []);
  // The controls: the same question takes the next answer, and an ordinary photo is fetched and saved.
  await text("Wuse 2, Abuja");
  assert.equal((await listings())[0]?.area_label, "Wuse 2, Abuja");
  await photo("inside");
  assert.deepEqual({ downloads, saves }, { downloads: 1, saves: 1 });
});

test("no later model request mentions a withheld message or Neo's reply to it", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  // The real planner, assistant and reply writer, so this reads exactly what would be sent.
  const sent: { assistant: boolean; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    const assistant = Array.isArray(JSON.parse(init.body).tools);
    sent.push({ assistant, text: JSON.stringify(JSON.parse(init.body).input) });
    return Response.json(assistant
      ? { output: [{ type: "message", content: [{ type: "output_text", text: "Bring water." }] }] }
      : { output_text: JSON.stringify({ intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text", action: "none",
        needsClarification: false, language: "en-NG", reason: "chat", conversationalAct: "chat", reply: "Pack light.", violations: [], grounded: true }) });
  });
  const config = { apiKey: "test", model: "test", baseUrl: "https://model.invalid" };
  const planner: ConversationPlanner = { ...createOpenAiConversationPlanner({ ...config, maximumAttempts: 1 }), assist: createOpenAiAssistant(config) };
  const send = (body: string, assistantToolsEnabled = true) => {
    const eventId = randomUUID();
    return ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277041", body, messageType: "text", rawPayload: { text: { body } } },
      conversationPlanner: planner, assistantToolsEnabled,
    } as Parameters<typeof ingestWhatsAppWebhook>[1]);
  };
  // Withheld messages come first, so they would also be the chat's remembered first message.
  for (const [body, marker] of WITHHELD) assert.match((await send(body)).outboundMessage?.body ?? "", NOTICE[marker]);
  assert.equal(sent.length, 0);
  const ordinary = await send("Any tips for a long bus trip?");
  // All three turns in one millisecond: each reply must still be told apart by the message it answers.
  await db.execute("UPDATE message_events SET created_at = $2 WHERE chat_session_id = $1", [ordinary.session.id, ordinary.message.createdAt]);
  await send("And what about food?");
  await send("What music is good for it?");
  const assistant = sent.filter((request) => request.assistant).at(-1)?.text ?? "";
  sent.length = 0;
  await send("What should I wear?", false);
  const writer = sent.find((request) => !request.assistant && /long bus trip/.test(request.text))?.text ?? "";
  for (const request of [assistant, writer]) {
    // The control: both sides of the ordinary chat are still there.
    assert.match(request, /Any tips for a long bus trip/);
    assert.ok(request.includes(JSON.stringify(JSON.stringify(ordinary.outboundMessage!.body!).slice(1, -1)).slice(1, -1)), "the reply in the shared millisecond");
    assert.match(request, /Bring water/);
    assert.doesNotMatch(request, /REDACTED|canaryU1|482913|I removed|password or PIN|identity number/);
  }
});

test("quality grading sends ordinary turns to its model and never a withheld one", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => { sent.push(init.body); return Response.json({}, { status: 500 }); });
  const send = (body: string) => {
    const eventId = randomUUID();
    return ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277081", body, messageType: "text", rawPayload: { text: { body } } },
      conversationPlanner: mockConversationPlanner,
    } as Parameters<typeof ingestWhatsAppWebhook>[1]);
  };
  // Jobs queued before withheld turns were left out: first in line, one not tried yet and one failed.
  for (const [index, [body]] of WITHHELD.entries()) {
    const { message } = await send(body);
    await db.execute(`INSERT INTO conversation_grading_jobs (id, decision_id, rubric_version, selection_reasons_json, risk_tier, status, attempt_count, provider_calls, estimated_cost_usd, created_at, updated_at)
      SELECT $1, id, 'old', '[]', 'high', $2, 0, 0, 0, '2020-01-01', '2020-01-01' FROM conversation_decisions WHERE message_event_id = $3`, [randomUUID(), index ? "failed" : "queued", message.id]);
  }
  assert.equal((await db.query("SELECT id FROM conversation_grading_jobs")).length, WITHHELD.length);
  await send("Any tips for a long bus trip?");
  const reviewer = createOpenAiConversationQualityReviewer({ apiKey: "test", baseUrl: "https://model.invalid" });
  await gradeConversationDecisions(db, reviewer, { policy: { ordinarySampleBasisPoints: 10_000 }, budget: { maximumProviderCalls: 1, maximumEstimatedCostUsd: 1, estimatedCostUsdPerReview: 0.01, maximumAttemptsPerDecision: 1 } });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /long bus trip/);
  assert.doesNotMatch(sent[0]!, /REDACTED SECRET: message|canaryU1|482913/);
});

test("a secret in a tapped title, file name or place name is not stored in the inbox", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const provider = createMetaWhatsAppProvider({ accessToken: "test", appSecret: "test-secret", phoneNumberId: alertRoute.addressId } as Parameters<typeof createMetaWhatsAppProvider>[0]);
  const receive = async (message: Record<string, unknown>) => {
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: alertRoute.accountId, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: alertRoute.addressId },
      messages: [{ id: `wamid.${randomUUID()}`, from: "2348022277051", timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
    const receipt = await receiveWhatsAppCallback(db, { provider, rawBody, environment: "test", channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: `sha256=${createHmac("sha256", "test-secret").update(rawBody).digest("hex")}` });
    return JSON.stringify(receipt.event.payload);
  };
  const title = `my password ${CANARY}`;
  assert.match(await receive({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "help", title: "Show help" } } }), /"buttonText":"Show help"/);
  for (const message of [
    { type: "interactive", interactive: { type: "button_reply", button_reply: { title } } },
    { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "help", title } } },
    { type: "button", button: { payload: "help", text: title } },
    { type: "document", document: { id: "doc-1", mime_type: "application/pdf", filename: `${title}.pdf` } },
    { type: "location", location: { latitude: 8.5, longitude: 4.5, name: "Home", address: title } },
  ]) assert.doesNotMatch(await receive(message), new RegExp(CANARY), message.type);
  assert.deepEqual(await storedCopies(db, CANARY), []);
});

test("a genuine tap keeps its card-shaped id while a secret or button id in its label is removed", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const provider = createMetaWhatsAppProvider({ accessToken: "test", appSecret: "test-secret", phoneNumberId: alertRoute.addressId });
  const id = "confirm_acceptance:6c2b2013-3717-4008-8fda-07ea5f4547be", other = "confirm_dispatch:d36abe04-0586-4693-9874-5d910b005fb5";
  const stored = async (reply: Record<string, string>) => {
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: alertRoute.accountId, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: alertRoute.addressId },
      messages: [{ id: `wamid.${randomUUID()}`, from: "2348022277071", timestamp: String(Math.floor(Date.now() / 1000)), type: "interactive",
        interactive: { type: "button_reply", button_reply: reply } }] } }] }] });
    const receipt = await receiveWhatsAppCallback(db, { provider, rawBody, environment: "test", channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: `sha256=${createHmac("sha256", "test-secret").update(rawBody).digest("hex")}` });
    return receipt.event.payload as { body?: string; buttonText?: string };
  };
  const ordinary = await stored({ id, title: "Confirm" });
  assert.deepEqual([ordinary.body, ordinary.buttonText], [id, "Confirm"]);
  // This id ends in a version and an expiry time, which would otherwise be removed as long numbers.
  const alerts = "homes:search:alerts:6c2b2013-3717-4008-8fda-07ea5f4547be:12:1798824000";
  assert.equal((await stored({ id: alerts, title: "Turn on alerts" })).body, alerts);
  assert.deepEqual(await stored({ title: alerts }).then(({ body, buttonText }) => [body, buttonText]), [undefined, "[BUTTON CODE REMOVED]"]);
  const secret = await stored({ id, title: `my password ${CANARY}` });
  assert.deepEqual([secret.body, secret.buttonText], [id, WITHHELD_MESSAGE]);
  // An id in the label neither becomes the choice nor is stored.
  const labelled = await stored({ id, title: other });
  assert.deepEqual([labelled.body, labelled.buttonText], [id, "[BUTTON CODE REMOVED]"]);
  const unbound = await stored({ title: other });
  assert.deepEqual([unbound.body, unbound.buttonText], [undefined, "[BUTTON CODE REMOVED]"]);
  const upper = await stored({ title: other.toUpperCase() });
  assert.deepEqual([upper.body, upper.buttonText], [undefined, "[BUTTON CODE REMOVED]"]);
  for (const value of [CANARY, other, other.toUpperCase(), "0586-4693-9874"]) assert.deepEqual(await storedCopies(db, value), [], value);
});
