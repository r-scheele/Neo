import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createNativeConversationPlanner, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

let number = 0;
/** One person's chat through signed callbacks. The planner always claims the message is about the photo, so only code can keep it back. */
function chat(homes = false, native?: ConversationPlanner) {
  const phone = `+23480330${String(10_000 + number++)}`;
  const downloads: string[] = [], answered: { message: string; image: boolean }[] = [], offered: boolean[] = [], planned: string[] = [], replies: WhatsAppOutboundMessage[] = [];
  const conversationPlanner: ConversationPlanner = { ...mockConversationPlanner,
    ...(native ? { usesRecentHistory: native.usesRecentHistory } : {}),
    plan: async (input) => {
      offered.push(Boolean(input.offered?.includes("shown_photo")));
      planned.push(JSON.stringify(input));
      if (native) return native.plan(input);
      if (homes) return { ...await mockConversationPlanner.plan(input), intent: "unknown", conversationalAct: "chat", purpose: "leave_home" } as ConversationPlan;
      return { ...await mockConversationPlanner.plan(input), intent: "buyer_discovery", roleContext: "buyer", action: "none", selectionIndex: 0, needsClarification: false, aboutPhoto: true } as ConversationPlan;
    },
    checkReply: async () => ({ verdict: "approve" }) as never,
    assist: async (input) => { answered.push({ message: input.message, image: Boolean(input.image) }); return { reply: "Here are some.", toolsUsed: [], sourceUrls: [], latencyMs: 1 }; } };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) { replies.push(message); return { providerMessageId: randomUUID() }; },
      async downloadMedia(media) { downloads.push(media.id); return { data: Buffer.from("x"), contentType: "image/jpeg", fileName: "photo.jpg" }; } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner, whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true, commerceEnabled: true, privateTurnsEnabled: true, assistantToolsEnabled: true, ...(homes ? { homesBrowseTenantId: "neo-homes" } : {}) });
  async function send(body: string, change: { messageType?: string; mediaId?: string; kind?: string; from?: string; forwarded?: boolean; eventId?: string } = {}) {
    const eventId = change.eventId ?? randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: change.from ?? phone, messageType: change.messageType ?? "text", body, forwarded: change.forwarded, occurredAt: new Date().toISOString(),
      // Meta's callbacks carry the photo's ID twice: as media and as a link.
      media: change.mediaId ? { kind: change.kind ?? "image", id: change.mediaId } : undefined, mediaUrl: change.mediaId ? `meta:image:${change.mediaId}` : undefined, channelAddress: { businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } });
    const receipt = await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true, channelRoutes: createChannelRouteDirectory(alertRoute),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex") });
    replies.length = 0;
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    const reply = replies.at(-1);
    return { text: reply?.interactive?.body ?? reply?.body ?? "", button: (title: string) => {
      const id = reply?.interactive?.type === "button" ? reply.interactive.buttons.find((item) => item.title === title)?.id : undefined;
      assert.ok(id, `${title}: ${JSON.stringify(reply)}`);
      return id;
    } };
  }
  const tap = (id: string, change = {}) => send(id, { messageType: "interactive", ...change });
  const photo = (mediaId = "shoe-photo", caption = "") => send(caption, { messageType: "image", mediaId });
  const stored = async () => JSON.stringify(await db.query("SELECT metadata_json FROM chat_sessions WHERE phone_number = $1", [phone]));
  return { phone, send, tap, photo, stored, downloads, answered, offered, planned, images: () => answered.filter((call) => call.image).length };
}

// Each of these is said right after a photo. The first two are from review 7 of #1121, which read them with word rules and used the photo.
const SAID = ["I do not want that used", "Use my photo? No, use my description", "No. Use the words I sent.", "Don't use my photo", "No download am", "Leave my photo out of it",
  "That picture was a mistake", "Use my photo but don't share it", "Find shoes like this on Jumia, but don't use my photo", "Find similar ones, not my photo", "Should you use my photo?", "Delete my photo",
  // From review 1 of #1133: refusals shaped like a request, a listing command, and a button's label typed instead of tapped.
  "Never find shoes like this", "Avoid shoes like this on Jumia", "Skip shoes like this on Konga", "Find nothing like this on Jumia", "Buy different from my photo", "Show me anything except shoes like this", "I want this kind deleted",
  "listing: please leave my picture out", "Listing: please leave my picture out", "Identify item"];

test("after a refusal, a mixed message or any other words, nothing reads the photo and its real button is dead", async () => {
  // A plain follow-up loses the photo too: that is the cost of not guessing.
  for (const words of [...SAID, "any cheaper ones?", "do they have it in red", "use my photo"]) {
    const { send, tap, photo, stored, downloads, offered, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    await send(words);
    assert.doesNotMatch(await stored(), /shoe-photo/, words);
    await tap(similar);
    await send("Find shoes like this on Jumia");
    assert.deepEqual([downloads, images(), offered.includes(true)], [[], 0, false], words);
  }
});

test("a caption that gets a quick “out of date” reply ends the earlier photo too, whatever it is sent on", async () => {
  for (const kind of ["image", "video", "document"]) for (const caption of ["listing: leave my earlier photo out", "sale: leave my earlier photo out", "listing: red bag 20k", "sale: red bag 20k"]) for (const next of ["typed", "tap"]) {
    const { send, tap, photo, stored, downloads, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    const words = `${kind} ${caption} ${next}`;
    assert.match((await send(caption, { messageType: kind, mediaId: "second-file", kind })).text, /out of date/, words);
    assert.doesNotMatch(await stored(), /shoe-photo/, words);
    await (next === "tap" ? tap(similar) : send("Find a bag like this on Jumia"));
    assert.deepEqual([downloads, images()], [[], 0], words);
  }
});

test("a cart request in a caption ends the earlier photo, whatever it is sent on", async () => {
  for (const kind of ["image", "video", "document"]) for (const caption of ["Add two to my cart. Leave my earlier photo out", "Please add two to my cart"]) for (const next of ["typed", "tap"]) {
    const { send, tap, photo, stored, downloads, answered } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    await send("Find shoes like this on Jumia");
    assert.deepEqual(downloads, ["shoe-photo"]);
    const from = answered.length, words = `${kind} ${caption} ${next}`;
    const reply = await send(caption, { messageType: kind, mediaId: "second-file", kind });
    assert.match(reply.text, /nothing has been added to any cart/, words);
    assert.doesNotMatch(reply.text, /photo you sent/, words);
    assert.doesNotMatch(await stored(), /shoe-photo/, words);
    await (next === "tap" ? tap(similar) : send("Find a bag like this on Jumia"));
    assert.deepEqual([downloads.filter((id) => id === "shoe-photo").length, answered.slice(from).some((call) => call.image)], [1, false], words);
  }
});

test("the photo button and a whole short request still use the photo", async () => {
  for (const ask of ["tap", "Find shoes like this on Jumia", "How much is this?", "abeg find similar ones", "find the shoe in my photo", "Find similar", "red leather shoes like this on Konga"]) {
    const { send, tap, photo, downloads, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    assert.equal((await (ask === "tap" ? tap(similar) : send(ask))).text, "Here are some.", ask);
    assert.deepEqual([downloads, images()], [["shoe-photo"], 1], ask);
  }
});

test("after the photo was used once, a refusal still ends it", async () => {
  for (const words of SAID) {
    const { send, tap, photo, stored, downloads, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    await send("Find shoes like this on Jumia");
    await send(words);
    assert.doesNotMatch(await stored(), /shoe-photo/, words);
    await tap(similar);
    await send("Find similar ones on Konga");
    assert.deepEqual([downloads, images()], [["shoe-photo"], 1], words);
  }
});

test("a cart reply keeps the photo only when all of it is about the cart", async () => {
  for (const [words, kept] of [["Please add two to my cart", true], ["Please add two to my cart. How much is delivery?", false], ["Please add two to my cart now, delivery today", false], ["Please add two to my cart but don't use my photo", false],
    ["Please add two to my cart, and my photo is private", false], ["Please add two to my cart and leave my picture out", false], ["Please add two to my cart, ignore the image", false]] as const) {
    const { send, tap, photo, stored, downloads } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    await send("Find shoes like this on Jumia");
    const reply = (await send(words)).text;
    assert.match(reply, /Quantity you want: 2\./, words);
    // Neo says it has the photo only while it does.
    assert.deepEqual([/photo you sent/.test(reply), /shoe-photo/.test(await stored())], [kept, kept], words);
    if (!kept) await tap(similar);
    await send("Find similar ones on Konga");
    assert.equal(downloads.length, kept ? 2 : 1, words);
  }
});

test("replies that run outside the usual turn end the photo too: a reminder, a listing, STOP, a support hold and a rental follow-up", async () => {
  for (const words of ["Remind me tomorrow at 9am to call Ada, and don't use my photo", "Show my listings", "STOP", "My purchases"]) {
    const { send, tap, photo, stored, downloads, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    await send(words);
    assert.doesNotMatch(await stored(), /shoe-photo/, words);
    await tap(similar);
    assert.deepEqual([downloads, images()], [[], 0], words);
  }
  const held = chat();
  await held.send("Hi Neo");
  const button = (await held.photo()).button("Find similar");
  const status = (value: string) => db.execute("UPDATE chat_sessions SET automation_status = $2 WHERE phone_number = $1", [held.phone, value]);
  await status("paused");
  await held.send("Don't use my photo");
  assert.doesNotMatch(await held.stored(), /shoe-photo/);
  await status("active");
  await held.tap(button);
  assert.deepEqual([held.downloads, held.images()], [[], 0]);

  const words = "Don't use my photo. Let’s come back to this apartment search later";
  const { send, tap, photo, stored, downloads, planned, images } = chat(true);
  await send("I need a two bedroom apartment in Lugbe");
  await send("two bedroom apartment, 500k per annum");
  const similar = (await photo()).button("Find similar");
  const from = planned.length;
  assert.match((await send(words)).text, /come back to it later/);
  assert.equal(planned.length, from + 1, "the rental answer asked the planner");
  assert.doesNotMatch(await stored(), /shoe-photo/);
  await tap(similar);
  assert.deepEqual([downloads, images()], [[], 0]);
});

test("no planner input holds a photo's ID or link: a caption, a follow-up, or a rental answered early", async () => {
  const { send, photo, planned } = chat(true);
  await send("I need a two bedroom apartment in Lugbe");
  await photo("first-photo", "Find black shoes");
  await photo("second-photo");
  await send("any cheaper ones?");
  await photo("third-photo");
  await send("Let’s come back to this apartment search later");
  for (const words of ["Find black shoes", "any cheaper ones?", "apartment search later"]) assert.ok(planned.some((input) => input.includes(words)), words);
  assert.doesNotMatch(planned.join(), /(?:first|second|third)-photo|ItemPhoto|meta:image/);
});

/** The smallest value a strict JSON schema accepts, so the stubbed model always gives a valid Native answer. */
function smallest(schema: any, wanted: Record<string, unknown>): any {
  if (schema.anyOf) return smallest(schema.anyOf[0], wanted);
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? (schema.type.includes("null") ? "null" : schema.type[0]) : schema.type;
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, key in wanted ? wanted[key] : smallest(value, wanted)]));
  return { null: null, array: [], string: "", boolean: false, number: 0.9, integer: 0 }[type as string];
}

test("Native routing is never offered the photo or its ID, in shopping or a rental follow-up, though its model picks the photo whenever it can", async (t) => {
  const requests: string[] = [], picked: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(String(init.body));
    // The first decision is a tool call, and has no tool for a photo.
    if (request.tools) {
      assert.ok(request.tools.every((tool: any) => !/photo/i.test(tool.name)));
      picked.push("decision");
      return Response.json({ output: [{ type: "function_call", name: "talk", arguments: "{}" }] });
    }
    const routes: any[] = request.text.format.schema.properties.decision.anyOf;
    const named = (name: string) => routes.find((route) => route.properties.name.enum[0] === name);
    const rental = /apartment/.test(JSON.parse(request.input[1].content).message);
    const route = (rental && named("homes")) || named("shown_photo") || named("conversation");
    picked.push(route.properties.name.enum[0]);
    return Response.json({ output_text: JSON.stringify({ understood: true, decision: smallest(route, { purpose: rental ? "leave_home" : "answer", conversationalAct: "chat", confidence: 0.9 }) }) });
  });
  const native = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  for (const words of ["I do not want that used", "Use my photo? No, use my description", "any cheaper ones?", "Don't use my photo. Let’s come back to this apartment search later", "Let’s come back to this apartment search later"]) {
    const neo = chat(true, native);
    await neo.send("I need a two bedroom apartment in Lugbe");
    await neo.send("two bedroom apartment, 500k per annum");
    const similar = (await neo.photo("shoe-photo", "")).button("Find similar");
    await neo.send(words);
    assert.ok(picked.length, "Native was asked");
    await neo.tap(similar);
    assert.deepEqual([neo.downloads, neo.images()], [[], 0], words);
  }
  assert.ok(!picked.includes("shown_photo"));
  assert.doesNotMatch(requests.join(), /\"shown_photo\"|shoe-photo|ItemPhoto|meta:image/);
});
