// Synthetic values only. Nothing here is a real credential.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "../src/shared/secret-redaction";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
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

test("a later model call never sees that a message was withheld", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const histories: string[] = [];
  const planner: ConversationPlanner = {
    ...mockConversationPlanner,
    name: "scripted",
    plan: (input) => ({ ...(mockConversationPlanner.plan(input) as ConversationPlan), intent: "unknown", conversationalAct: "chat" }),
    async assist(input) { histories.push(JSON.stringify(input.history ?? null)); return { reply: "Bring water.", toolsUsed: [], sourceUrls: [], latencyMs: 1 }; },
  };
  const send = (body: string) => {
    const eventId = randomUUID();
    return ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022277041", body, messageType: "text", rawPayload: { text: { body } } },
      conversationPlanner: planner, assistantToolsEnabled: true,
    } as Parameters<typeof ingestWhatsAppWebhook>[1]);
  };
  // Withheld messages come first, so they would also be the chat's remembered first message.
  for (const [body] of WITHHELD) await send(body);
  await send("Any tips for a long bus trip?");
  await send("And what about food?");
  await send("What music is good for it?");
  assert.ok(histories.length >= 2);
  assert.match(histories.at(-1)!, /"firstMessage":"Any tips for a long bus trip\?"/, "the control: ordinary history still reaches the assistant");
  for (const history of histories) assert.doesNotMatch(history, /REDACTED|canaryU1|482913/);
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
