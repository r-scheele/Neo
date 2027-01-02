import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createNativeConversationPlanner, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { PHOTO_LEFT_OUT, PHOTO_QUESTION } from "../../../whatsapp/neo-commerce/src/photo-permission";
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
  async function send(body: string, change: { messageType?: string; mediaId?: string; from?: string; forwarded?: boolean; eventId?: string } = {}) {
    const eventId = change.eventId ?? randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: change.from ?? phone, messageType: change.messageType ?? "text", body, forwarded: change.forwarded, occurredAt: new Date().toISOString(),
      // Meta's callbacks carry the photo's ID twice: as media and as a link.
      media: change.mediaId ? { kind: "image", id: change.mediaId } : undefined, mediaUrl: change.mediaId ? `meta:image:${change.mediaId}` : undefined, channelAddress: { businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } });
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

const UNCLEAR = "Don't find anything like my photo.";

test("a plain refusal, by name or as “it”, clears the photo at once and its real button no longer works", async () => {
  for (const refusal of ["Don't download it.", "No download am.", "Do not copy it.", "Don't process it", "I don't want anyone to see it", "Leave my photo out", "Abeg no take am do search", "Don't zorp my photo", "Don't do anything with that",
    "Do not. That's mine.", "Abeg no use am", "Make you no use that picture"]) {
    const { send, tap, photo, stored, downloads, offered, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    assert.match((await send(refusal)).text, /I left your photo out/, refusal);
    assert.doesNotMatch(await stored(), /shoe-photo/, refusal);
    await tap(similar);
    await send("any cheaper ones?");
    assert.deepEqual([downloads, images(), offered.includes(true)], [[], 0, false], refusal);
  }
});

test("colour choices, Pidgin and ordinary follow-ups use the photo without a question", async () => {
  for (const request of ["Use my photo to find the black one, not the red one in my photo", "Abeg use my photo find black one, no be red one for the photo", "I no fit find the bag for the photo",
    "find shoes like my photo, not red", "any cheaper ones?", "Nobody sells the one in my photo", "No navy please, make it cream", "No, blue instead", "No need to send another picture"]) {
    const { send, photo, downloads, images } = chat();
    await send("Hi Neo");
    await photo();
    assert.equal((await send(request)).text, "Here are some.", request);
    assert.deepEqual([downloads, images()], [["shoe-photo"], 1], request);
  }
});

test("an unclear message holds the photo and asks; nothing but a yes releases it", async () => {
  for (const [reply, released] of [["tap yes", true], ["Yes", true], ["Use my photo", true], ["ok, use it", true], ["Yes please, use my photo", true], ["tap no", false], ["No", false], ["Leave it out", false], ["Don't use it", false],
    ["maybe", false], ["ok", false], ["Use the", false], ["Use my", false], ["Yes the", false], ["Yes, use", false], ["use it for what", false], ["yes or no?", false], ["find black bags", false],
    ["No, use my photo", false], ["Yes, no", false], ["Yes, but don't keep it", false], ["That is not yours to use", false]] as const) {
    const { send, tap, photo, stored, downloads, answered, offered, images } = chat();
    await send("Hi Neo");
    const similar = (await photo()).button("Find similar");
    const question = await send(UNCLEAR);
    assert.equal(question.text, PHOTO_QUESTION);
    assert.deepEqual([downloads, answered, offered], [[], [], []], "no model and no download before the answer");
    await tap(similar);
    assert.deepEqual(downloads, [], "the earlier button does not release it");
    // The stale tap was answered, so a typed answer needs the question to be the latest thing said again.
    const again = await send(UNCLEAR);
    assert.equal(again.text, PHOTO_QUESTION);
    const answer = reply === "tap yes" ? await tap(again.button("Use my photo")) : reply === "tap no" ? await tap(again.button("Leave it out")) : await send(reply);
    assert.deepEqual([downloads, images()], released ? [["shoe-photo"], 1] : [[], 0], reply);
    if (released) assert.ok(answered[0]!.message.startsWith(UNCLEAR), "the message Neo asked about is the one answered");
    if (["tap no", "No", "Leave it out", "Don't use it"].includes(reply)) assert.match(answer.text, /I left your photo out/, reply);
    // Still unclear: Neo asks again and still holds it. Everything after that is as if nothing was answered.
    if (["No, use my photo", "Yes, but don't keep it", "That is not yours to use"].includes(reply)) {
      assert.equal(answer.text, PHOTO_QUESTION, reply);
      await tap(similar);
      await tap(again.button("Use my photo"));
      assert.deepEqual([downloads, answered], [[], []], `${reply}: neither earlier button releases it`);
      continue;
    }
    assert.doesNotMatch(await stored(), /shoe-photo/, reply);
    // Used once: neither button, nor a later yes, brings it back.
    for (const title of ["Use my photo", "Leave it out"]) await tap(again.button(title));
    await send("Yes");
    await send("any cheaper ones?");
    assert.equal(downloads.length, released ? 1 : 0, reply);
  }
});

test("the answer counts only for this person, this number, this photo, in time, and never when forwarded or typed as an ID", async () => {
  const mine = chat(), other = chat();
  await mine.send("Hi Neo");
  await other.send("Hi Neo");
  await mine.photo();
  const first = await mine.send(UNCLEAR), yes = first.button("Use my photo");
  await other.photo("other-photo");
  await other.tap(yes);
  await mine.send(yes, { from: other.phone });
  await mine.tap(yes, { forwarded: true });
  assert.deepEqual([mine.downloads, other.downloads], [[], []]);

  // A new photo has its own question. The first yes is about the old one.
  await mine.photo("second-photo");
  const second = await mine.send(UNCLEAR);
  await mine.tap(yes);
  assert.deepEqual(mine.downloads, []);
  // The same with the photo swapped under an unanswered question.
  const change = (edit: string) => db.execute(`UPDATE chat_sessions SET metadata_json = ${edit} WHERE phone_number = $1`, [mine.phone]);
  await change("jsonb_set(metadata_json::jsonb, '{heldItemPhoto,mediaId}', '\"third-photo\"')::text");
  await mine.tap(second.button("Use my photo"));
  assert.deepEqual(mine.downloads, []);
  await change("jsonb_set(metadata_json::jsonb, '{heldItemPhoto,mediaId}', '\"second-photo\"')::text");

  for (const field of ["routeId", "tenantId", "userId"]) {
    const { phone, send, tap, photo, downloads } = chat();
    await send("Hi Neo");
    await photo();
    const asked = await send(UNCLEAR);
    await db.execute(`UPDATE chat_sessions SET metadata_json = jsonb_set(metadata_json::jsonb, '{heldItemPhoto,${field}}', '"elsewhere"')::text WHERE phone_number = $1`, [phone]);
    await tap(asked.button("Use my photo"));
    assert.deepEqual(downloads, [], field);
  }

  const late = chat();
  await late.send("Hi Neo");
  await late.photo();
  const asked = await late.send(UNCLEAR);
  await db.execute("UPDATE chat_sessions SET metadata_json = jsonb_set(metadata_json::jsonb, '{presentation,choiceOffer,expiresAt}', '\"2020-01-01T00:00:00.000Z\"')::text WHERE phone_number = $1", [late.phone]);
  await late.tap(asked.button("Use my photo"));
  await late.send("Yes");
  assert.deepEqual(late.downloads, []);
});

test("the same callback delivered twice, and a second tap, read the photo once", async () => {
  const { send, tap, photo, downloads, images } = chat();
  await send("Hi Neo");
  await photo();
  const yes = (await send(UNCLEAR)).button("Use my photo"), eventId = randomUUID();
  await tap(yes, { eventId });
  await tap(yes, { eventId });
  await tap(yes);
  assert.deepEqual([downloads, images()], [["shoe-photo"], 1]);
});

test("a caption is read the same way, and during a support hold no button releases a photo", async () => {
  const caption = chat();
  await caption.send("Hi Neo");
  const question = await caption.photo("captioned", UNCLEAR);
  assert.equal(question.text, PHOTO_QUESTION);
  assert.deepEqual(caption.downloads, []);
  await caption.tap(question.button("Use my photo"));
  assert.deepEqual([caption.downloads, caption.images()], [["captioned"], 1]);
  assert.match((await caption.photo("refused", "Don't use this photo")).text, /I left your photo out/);
  assert.deepEqual(caption.downloads, ["captioned"]);

  for (const [title, hold] of [["Find similar", false], ["Use my photo", true]] as const) {
    const held = chat();
    await held.send("Hi Neo");
    let id = (await held.photo()).button("Find similar");
    if (hold) id = (await held.send(UNCLEAR)).button(title);
    await db.execute("UPDATE chat_sessions SET automation_status = 'paused' WHERE phone_number = $1", [held.phone]);
    await held.tap(id);
    await held.send("Yes");
    assert.deepEqual([held.downloads, held.images()], [[], 0], title);
  }
});

test("a cart, a reminder, a listing and STOP keep their own answers, and leave an unclear or refused photo out", async () => {
  const other = async (before: string[], words: string) => {
    const neo = chat();
    await neo.send("Hi Neo");
    await neo.photo();
    for (const step of before) await neo.send(step);
    const reads = neo.downloads.length;
    const reply = await neo.send(words);
    const stored = await neo.stored();
    await neo.send("any cheaper ones?");
    assert.equal(neo.downloads.length, reads, words);
    return { text: reply.text, stored };
  };
  for (const words of ["Please add two to my cart, and my photo is private", "Please add two to my cart but don't use my photo"]) {
    const { text, stored } = await other(["Find shoes like this on Jumia"], words);
    assert.match(text, /Quantity you want: 2\./, words);
    assert.ok(text.includes(PHOTO_LEFT_OUT), words);
    assert.doesNotMatch(stored, /ItemPhoto/, words);
  }
  const reminder = await other([], "Remind me tomorrow at 9am to buy shoes, not the ones in my photo");
  assert.match(reminder.text, /^buy shoes, not the ones in my photo\n.* at 09:00/);
  assert.doesNotMatch(reminder.stored, /ItemPhoto/);
  // The same answer as in a chat with no photo, and the open question ends.
  for (const command of ["STOP", "Show my listings", "My purchases", "Remind me tomorrow at 9am to call Ada"]) {
    const plain = chat(), held = chat();
    await plain.send("Hi Neo");
    await held.send("Hi Neo");
    await held.photo();
    const yes = (await held.send(UNCLEAR)).button("Use my photo");
    assert.equal((await held.send(command)).text, (await plain.send(command)).text, command);
    await held.tap(yes);
    assert.deepEqual([held.downloads, held.images()], [[], 0], command);
  }
});

test("the planner never gets a reference to a photo, also when it is asked about a rental before the photo question", async () => {
  for (const held of [false, true]) for (const words of ["Let’s come back to this apartment search later", "Don't use my photo. Let’s come back to this apartment search later"]) {
    const { send, tap, photo, downloads, planned, offered, images } = chat(true);
    await send("I need a two bedroom apartment in Lugbe");
    await send("two bedroom apartment, 500k per annum");
    const similar = (await photo()).button("Find similar");
    const yes = held ? (await send(UNCLEAR)).button("Use my photo") : undefined;
    const from = planned.length;
    assert.match((await send(words)).text, /come back to it later/, words);
    assert.equal(planned.length, from + 1, "the rental answer asked the planner");
    assert.doesNotMatch(planned.join(), /shoe-photo|ItemPhoto/, words);
    if (held || words.includes("my photo")) assert.equal(offered.at(-1), false, words);
    for (const id of [similar, yes]) if (id) await tap(id);
    await send("Yes");
    assert.deepEqual([downloads, images()], [[], 0], words);
  }
  // A refused caption passes on no link to the photo either.
  const { send, photo, planned, downloads } = chat();
  await send("Hi Neo");
  await photo("refused-photo", "Find black shoes, don't use this photo");
  assert.equal(planned.length, 1);
  assert.doesNotMatch(planned.join(), /refused-photo/);
  assert.deepEqual(downloads, []);
});

/** The smallest value a strict JSON schema accepts, so the stubbed model always gives a valid Native answer. */
function smallest(schema: any, wanted: Record<string, unknown>): any {
  if (schema.anyOf) return smallest(schema.anyOf[0], wanted);
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? (schema.type.includes("null") ? "null" : schema.type[0]) : schema.type;
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, key in wanted ? wanted[key] : smallest(value, wanted)]));
  return { null: null, array: [], string: "", boolean: false, number: 0.9, integer: 0 }[type as string];
}

test("Native routing gets no photo it may not use, in shopping or a rental follow-up, though its model always picks the photo", async (t) => {
  const requests: string[] = [], picked: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(String(init.body));
    const routes: any[] = request.text.format.schema.properties.decision.anyOf;
    const named = (name: string) => routes.find((route) => route.properties.name.enum[0] === name);
    const rental = /apartment/.test(JSON.parse(request.input[1].content).message);
    const route = (rental && named("homes")) || named("shown_photo") || named("conversation");
    picked.push(route.properties.name.enum[0]);
    return Response.json({ output_text: JSON.stringify({ understood: true, decision: smallest(route, { purpose: rental ? "leave_home" : "answer", conversationalAct: "chat", confidence: 0.9 }) }) });
  });
  const native = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  const start = async () => {
    const neo = chat(true, native);
    await neo.send("I need a two bedroom apartment in Lugbe");
    await neo.send("two bedroom apartment, 500k per annum");
    const similar = (await neo.photo()).button("Find similar");
    requests.length = picked.length = 0;
    return { ...neo, similar };
  };
  const allowed = await start();
  await allowed.send("any cheaper ones?");
  assert.deepEqual([picked, allowed.downloads, allowed.images()], [["shown_photo"], ["shoe-photo"], 1], "with no refusal the same model gets the photo used");

  for (const [words, asks] of [["Don't download it.", false], ["No download am.", false], ["Don't use my photo. Let’s come back to this apartment search later", false], [UNCLEAR, true]] as const) {
    const neo = await start();
    const reply = await neo.send(words);
    assert.equal(reply.text === PHOTO_QUESTION, asks, words);
    if (asks) assert.deepEqual(requests, [], "asked before any model");
    await neo.send("Let’s come back to this apartment search later");
    await neo.tap(neo.similar);
    if (asks) await neo.tap(reply.button("Use my photo"));
    await neo.send("any cheaper ones?");
    assert.ok(picked.length, "Native was asked");
    assert.ok(!picked.includes("shown_photo"), words);
    assert.doesNotMatch(requests.join(), /\"shown_photo\"|shoe-photo|ItemPhoto/, words);
    assert.deepEqual([neo.downloads, neo.images()], [[], 0], words);
  }
});

test("words about the item itself never drop a photo: at most Neo asks", async () => {
  for (const words of ["I don't want to rent it", "No need to send more pictures", "No. That's mine."]) {
    const { send, photo, downloads, images } = chat();
    await send("Hi Neo");
    await photo();
    const question = await send(words);
    assert.deepEqual([question.text, downloads], [PHOTO_QUESTION, []], words);
    await send("Yes");
    assert.deepEqual([downloads, images()], [["shoe-photo"], 1], words);
  }
});
