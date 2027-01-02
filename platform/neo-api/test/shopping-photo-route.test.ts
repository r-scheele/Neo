import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createOpenAiConversationPlanner, ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createOpenAiAssistant } from "../src/shared/assistant-turn";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { photoPermission } from "../../../whatsapp/neo-commerce/src/photo-permission";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
const seen: { body: string; image: boolean }[] = [];
let pagesReply = false;
let privateTurnsEnabled = true;
let aboutPhoto = false;
const offered: boolean[] = [];
const downloads: string[] = [];
const planner: ConversationPlanner = {
  ...mockConversationPlanner,
  plan: async (input: Parameters<ConversationPlanner["plan"]>[0]) => (offered.push(Boolean(input.offered?.includes("shown_photo"))), { ...await mockConversationPlanner.plan(input), ...(aboutPhoto ? { aboutPhoto } : {}), intent: "buyer_discovery" as const, roleContext: "buyer" as const, conversationalAct: "task" as const, confidence: 0.9, extractedEntities: {} }) as unknown as ConversationPlan,
  checkReply: async () => ({ verdict: "approve" }) as never,
  converse: async () => "Here is a chat answer.",
  assist: async (input: any) => { seen.push({ body: input.message, image: Boolean(input.image) }); if (pagesReply) return { reply: "Two: https://www.jumia.com.ng/shoe-111.html and https://www.jumia.com.ng/shoe-222.html", toolsUsed: ["web_search" as const], sourceUrls: [], latencyMs: 1 }; return { reply: "I found black sneakers: https://www.jumia.com.ng/black-sneakers-111.html", toolsUsed: ["web_search" as const], sourceUrls: [], latencyMs: 1 }; },
};
const provider = Object.assign({}, mockWhatsAppProvider, { downloadMedia: async (media: { id: string }) => { downloads.push(media.id); return { contentType: "image/jpeg", data: Buffer.from("x") }; } });

async function send(body: string | undefined, phone: string, messageType: "text" | "image" | "interactive" = "text", change: Partial<Parameters<typeof ingestWhatsAppWebhook>[1]> = {}) {
  const eventId = randomUUID();
  return (await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute, body, messageType, rawPayload: {},
      ...(messageType === "image" ? { media: { id: "media-1", kind: "image" as const } } : {}) },
    provider, conversationPlanner: planner, privateTurnsEnabled, commerceEnabled: true, assistantToolsEnabled: true, savedRequestsEnabled: true, ...change,
  })).outboundMessage;
}

test("photo, Jumia search, two, the black sneakers", async () => {
  const phone = "+2348022299960";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  await send("Can you help me check for shoes like this on Jumia?", phone);
  assert.equal(seen.at(-1)?.image, true, JSON.stringify(seen));
  assert.match((await send("Please add two to my cart", phone))?.body ?? "", /Quantity you want: 2\./);
  const reply = (await send("The black sneakers?", phone))?.body ?? "";
  assert.match(reply, /nothing has been added/);
  assert.match(reply, /Quantity you want: 2\./);
  assert.match(reply, /photo you sent/);
  await send("find shoes like this on Jumia", "+2348022299961");
  assert.equal(seen.at(-1)?.image, false);
});

for (const [index, between] of ["I want to sell my old phone", "cancel", "what is the time", "find black bags on Jumia", "stop", "The black bag?",
  "show my listings", "Listing 1. Old phone", "Find shoes like this, ignore my photo", "Find a laptop like this one https://example.org/dell"].entries()) {
  test(`“${between}” forgets the photo`, async () => {
    const phone = `+23480222998${10 + index}`;
    await send("Hi Neo", phone);
    await send(undefined, phone, "image");
    const before = seen.length;
    await send(between, phone);
    // The turn in between never carries the photo itself, and neither does a later request.
    assert.equal(seen.slice(before).some(call => call.image), false);
    const calls = seen.length;
    await send("find shoes like this on Jumia", phone);
    assert.equal(seen.slice(calls).some(call => call.image), false);
    assert.doesNotMatch(JSON.stringify((await db.query("SELECT metadata_json FROM chat_sessions WHERE phone_number = $1", [phone]))), /media-1/);
  });
}

test("a tapped item survives the size tap through the router, and a new search kills both", async () => {
  const phone = "+2348022299970";
  await send("Find black sneakers on Jumia", phone);
  pagesReply = true;
  await send("Find black sneakers on Jumia", phone);
  pagesReply = false;
  const list = (await send("Please add two to my cart", phone)) as any;
  const ids = (message: any): string[] => message.rawPayload.interactive.buttons?.map((b: any) => b.id ?? b.reply.id)
    ?? message.rawPayload.interactive.sections[0].rows.map((row: any) => row.id);
  assert.ok(list.rawPayload.interactive, list.body);
  const itemId = ids(list)[1];
  const sizes = (await send(itemId, phone, "interactive")) as any;
  const sized = await send(ids(sizes)[5], phone, "interactive");
  assert.match(sized?.body ?? "", /^Size 43 noted/);
  assert.match(sized!.body!, /set the quantity to 2 and add it there/);
  assert.match(sized!.body!, /nothing has been added to any cart/);
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM orders"))!.count, 0);
  assert.match(sized!.body!, /shoe-222\.html/);
  assert.doesNotMatch(sized!.body!, /shoe-111/);
  await send("find black bags on Jumia", phone);
  for (const id of [itemId, ids(sizes)[5]]) assert.equal((await send(id, phone, "interactive"))?.body, "That option is no longer available. Please ask again.");
});

test("tapping “Sell this” uses the photo up", async () => {
  const phone = "+2348022299980";
  await send("Hi Neo", phone);
  const asked = (await send(undefined, phone, "image")) as any;
  const sell = asked.rawPayload.interactive.buttons?.[1] ?? asked.rawPayload.interactive.action.buttons[1];
  await send(sell.id ?? sell.reply.id, phone, "interactive");
  const calls = seen.length;
  await send("find shoes like this on Jumia", phone);
  assert.equal(seen.slice(calls).some(call => call.image), false);
});

test("a photo saved before private turns were switched off is neither read nor attached", async t => {
  const phone = "+2348022299990";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  privateTurnsEnabled = false;
  t.after(() => { privateTurnsEnabled = true; });
  const [calls, reads] = [seen.length, downloads.length];
  await send("Find shoes like this on Jumia", phone);
  assert.deepEqual(downloads.slice(reads), []);
  assert.deepEqual(seen.slice(calls).map(call => call.image), [false]);
  privateTurnsEnabled = true;
  await send("Find shoes like this on Jumia", phone);
  assert.deepEqual(downloads.slice(reads), [], "the switched-off turn forgot it");
});

test("each typed search that points at the photo gets it again, until another topic", async () => {
  const phone = "+2348022299991";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  const [calls, reads] = [seen.length, downloads.length];
  await send("Find shoes like this on Jumia", phone);
  await send("Find similar ones on Konga", phone);
  assert.deepEqual(seen.slice(calls).map(call => call.image), [true, true]);
  assert.deepEqual(downloads.slice(reads), ["media-1", "media-1"]);
  await send("Find a laptop like this one https://example.org/dell", phone);
  await send("Find similar ones on Konga", phone);
  assert.deepEqual(downloads.slice(reads), ["media-1", "media-1"]);
  assert.equal(seen.at(-1)?.image, false);
});

for (const [index, other] of ["Add a laptop on Jumia to my cart", "Please add two Jumia laptops to my cart",
  "track the price of a laptop on Jumia"].entries()) {
  test(`“${other}” ends the shoe photo`, async () => {
    const phone = `+23480222999${60 + index}`;
    await send("Hi Neo", phone);
    await send(undefined, phone, "image");
    const [calls, reads] = [seen.length, downloads.length];
    await send("Find shoes like this on Jumia", phone);
    await send(other, phone);
    await send("Find similar ones on Konga", phone);
    assert.deepEqual(downloads.slice(reads), ["media-1"]);
    assert.equal(seen.slice(calls).at(-1)?.image, false);
  });
}

test("cart follow-ups about the photo search keep the photo", async () => {
  const phone = "+2348022299975";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  const reads = downloads.length;
  await send("Find shoes like this on Jumia", phone);
  await send("Please add two to my cart", phone);
  await send("The black sneakers?", phone);
  await send("size 43", phone);
  await send("x3", phone);
  await send("Find similar ones on Konga", phone);
  await send("Please add two to my cart", phone);
  await send("Find similar ones on Jumia", phone);
  assert.deepEqual(downloads.slice(reads), ["media-1", "media-1", "media-1"]);
  assert.equal(seen.at(-1)?.image, true);
});

test("similar and cheaper follow-ups look at the photo again for as long as the planner says they are about it", async (t) => {
  t.after(() => { aboutPhoto = false; });
  const phone = "+2348022299990";
  const asked = async (body: string, about: boolean) => { aboutPhoto = about; const from = seen.length; await send(body, phone); return seen.slice(from).map((call) => call.image); };
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  assert.deepEqual(await asked("Can you find similar black sneakers?", true), [true]);
  assert.equal(offered.at(-1), true);
  assert.deepEqual(await asked("Can you find cheaper ones?", true), [true]);
  assert.deepEqual(await asked("do they have it in red", true), [true]);
  // Another item ends it, and a later claim cannot bring the photo back.
  assert.deepEqual(await asked("find black bags on Jumia", false), [false]);
  assert.deepEqual(await asked("any cheaper ones on Jumia", true), [false]);
  assert.equal(offered.at(-1), false);
  // Someone else never gets it.
  aboutPhoto = true;
  const from = seen.length;
  await send("Can you find cheaper ones on Jumia?", "+2348022299991");
  assert.deepEqual(seen.slice(from).map((call) => call.image), [false]);
});

test("the photo is offered only when the turn could look at it, and a failed download answers the words alone", async (t) => {
  t.after(() => { aboutPhoto = false; });
  let number = 70;
  const after = async (change: Parameters<typeof send>[3], body = "Can you find cheaper ones on Jumia?") => {
    const phone = `+23480222999${number++}`;
    await send("Hi Neo", phone);
    await send(undefined, phone, "image");
    aboutPhoto = true;
    const from = seen.length, plans = offered.length;
    await send(body, phone, "text", change);
    aboutPhoto = false;
    assert.equal(offered.length, plans + 1, "the planner was asked");
    return { offered: offered.at(-1), images: seen.slice(from).map((call) => call.image) };
  };
  assert.deepEqual(await after({}), { offered: true, images: [true] });
  assert.deepEqual(await after({ provider: { ...provider, downloadMedia: undefined } }), { offered: false, images: [false] });
  assert.deepEqual(await after({ conversationPlanner: { ...planner, assist: undefined } }), { offered: false, images: [] });
  assert.equal((await after({ assistantToolsEnabled: false })).offered, false);
  assert.equal((await after({ lateEvent: true })).offered, false);
  assert.deepEqual(await after({}, "What do you offer?"), { offered: false, images: [] });
  assert.deepEqual(await after({}, "Can you search the internet?"), { offered: false, images: [] });
  // Code answers this one whatever the planner says.
  assert.deepEqual(await after({}, "Check my deletion status"), { offered: false, images: [] });
  assert.deepEqual(await after({ provider: { ...provider, downloadMedia: async () => { throw new Error("gone"); } } }), { offered: true, images: [false] });
});

test("when planning fails, words that plainly point at the photo still get it", async () => {
  const conversationPlanner = { ...planner, plan: async () => { throw new Error("planner down"); } } as ConversationPlanner;
  // “track shoes” is not an order to track.
  for (const [index, body] of ["Find track shoes like this on Jumia", "Find shoes like this on Jumia"].entries()) {
    const phone = `+23480222999${40 + index}`;
    await send("Hi Neo", phone);
    await send(undefined, phone, "image");
    const [calls, reads] = [seen.length, downloads.length];
    await send(body, phone, "text", { conversationPlanner });
    assert.deepEqual(seen.slice(calls).map((call) => call.image), [true], body);
    assert.deepEqual(downloads.slice(reads), ["media-1"], body);
  }
});

test("the request sent to the assistant's model holds the photo for a follow-up, and not after a refusal", async (t) => {
  const phone = "+2348022299945", url = `data:image/jpeg;base64,${Buffer.from("x").toString("base64")}`;
  const answered: any[] = [], planned: any[] = [];
  const real = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    planned.push(JSON.parse(String(init.body)));
    return Response.json({ output_text: JSON.stringify({ intent: "buyer_discovery", roleContext: "buyer", confidence: 0.9, replyMode: "text", action: "none", selectionIndex: 0,
      needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "shopping", intents: [{ type: "search_products", confidence: 0.9 }], extractedEntities: {},
      proposedStateChanges: [], requiredTools: [], missingInformation: [], requiresConfirmation: false, confirmationProvided: false, responsePlan: "Search.", semanticDelta: null,
      conversationalAct: "none", catalogueOverview: false, purpose: "answer", openItem: "", aboutPhoto: true }) });
  });
  const assist = createOpenAiAssistant({ apiKey: "test", model: "test", baseUrl: "https://model.invalid", fetch: (async (_url: string, init: RequestInit) => {
    answered.push(JSON.parse(String(init.body)));
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Here are some." }] }] });
  }) as unknown as typeof fetch });
  const conversationPlanner = { ...planner, plan: real.plan, assist } as ConversationPlanner;
  const photos = (from: number) => answered.slice(from).flatMap((request) => request.input).flatMap((item: any) => Array.isArray(item.content) ? item.content : []).filter((part: any) => part.type === "input_image");
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  const reads = downloads.length;
  for (const body of ["Can you find similar black sneakers?", "Can you find cheaper ones?"]) {
    const from = answered.length;
    await send(body, phone, "text", { conversationPlanner });
    assert.ok(planned.at(-1).text.format.schema.required.includes("aboutPhoto"), "the planner is asked about the photo");
    assert.deepEqual(photos(from), [{ type: "input_image", image_url: url }], body);
  }
  assert.deepEqual(downloads.slice(reads), ["media-1", "media-1"]);
  // The planner still says it is about the photo. The refusal wins, and the next follow-up has no photo to send.
  const from = answered.length;
  await send("Find cheaper ones on Jumia, but leave my photo out", phone, "text", { conversationPlanner });
  assert.ok(!planned.at(-1).text.format.schema.required.includes("aboutPhoto"), "the planner is not asked about a refused photo");
  assert.ok(answered.length > from, "the words were still answered");
  const next = answered.length;
  await send("Can you find cheaper ones on Jumia?", phone, "text", { conversationPlanner });
  assert.ok(answered.length > next, "the follow-up was answered");
  assert.deepEqual(photos(from), []);
  assert.doesNotMatch(JSON.stringify(answered.slice(from)), /base64/);
  assert.deepEqual(downloads.slice(reads), ["media-1", "media-1"], "a refused photo is not downloaded");
});

test("a refused photo is not offered, downloaded or sent, then or on the next follow-up, when the planner wrongly says it is meant", async (t) => {
  t.after(() => { aboutPhoto = false; });
  for (const [index, refusal] of ["leave my photo out", "Find cheaper ones on Jumia, but leave my photo out", "Find similar shoes on Jumia, don’t use the one I sent",
    "abeg no use my picture, find black sneakers on Jumia", "Search again without the image", "Don't send my pic to anyone",
    "Find cheaper ones on Jumia, but please do not take my photo into account.", "Abeg, make you no use am.", "Please search by text instead of using my photo",
    "Don't use, share or save my photo.", "You are not allowed to open, view, or use my picture",
    "I can't let you download my photo.", "I can't let you copy my photo.", "I no see why you should download my photo.", "You are not authorized to download my picture.",
    "Don't display the logo in my photo.", "Don't crop my photo, or use it.", "Don't edit my photo, or share it.", "Don't show me my photo again.",
    "Abeg no zorp my picture", "I don't want results from my photo",
    // Typed text that looks like an old control is answered on a route of its own.
    "listing: leave my photo out"].entries()) {
    const phone = `+23480222995${10 + index}`;
    await send("Hi Neo", phone);
    // The button as WhatsApp sends it back, with the ID this chat was given.
    const button = buttonId(await send(undefined, phone, "image"), "Find similar");
    aboutPhoto = true;
    await send("Can you find similar black sneakers?", phone);
    assert.equal(seen.at(-1)?.image, true, "the photo is in use before the refusal");
    const [calls, reads] = [seen.length, downloads.length];
    const reply = (await send(refusal, phone))?.body ?? "";
    // Either it was plain, and Neo says so once, or Neo asks and has shown the planner nothing.
    const asks = photoPermission(refusal) === "unclear" && !refusal.startsWith("listing:");
    assert.equal(reply.split("I left your photo out. If you want me to use it, send it again.").length, asks ? 1 : 2, `said once: ${reply}`);
    assert.equal(/Should I use your photo for this\?/.test(reply), asks, `${refusal}: ${reply}`);
    if (!asks && !refusal.startsWith("listing:")) assert.equal(offered.at(-1), false, refusal);
    const stored = JSON.stringify(await db.query("SELECT metadata_json FROM chat_sessions WHERE phone_number = $1", [phone]));
    assert.doesNotMatch(stored, /pendingItemPhoto/, refusal);
    if (!asks) assert.doesNotMatch(stored, /media-1/, refusal);
    // The button comes first: once anything else is answered it would be out of date anyway.
    await send(button, phone, "interactive");
    for (const next of ["Can you find cheaper ones?", "find shoes like this on Jumia"]) assert.doesNotMatch((await send(next, phone))?.body ?? "", /left your photo out/);
    assert.deepEqual(seen.slice(calls).filter((call) => call.image), [], refusal);
    assert.deepEqual(downloads.slice(reads), [], refusal);
    aboutPhoto = false;
  }
});

function buttonId(message: Awaited<ReturnType<typeof send>>, title: string): string {
  const interactive = (message?.rawPayload as { interactive?: { buttons?: { id: string; title: string }[] } } | undefined)?.interactive;
  const id = interactive?.buttons?.find((button) => button.title === title)?.id;
  assert.ok(id, `${title}: ${JSON.stringify(interactive)}`);
  return id;
}

test("the photo button works until the photo is refused, and a refusal is kept while shopping is off", async () => {
  const phone = "+2348022299740";
  await send("Hi Neo", phone);
  let reads = downloads.length;
  await send(buttonId(await send(undefined, phone, "image"), "Find similar"), phone, "interactive");
  assert.equal(downloads.length, reads + 1, "without a refusal this very button downloads the photo");
  await send(undefined, phone, "image");
  reads = downloads.length;
  assert.match((await send("Leave my photo out", phone, "text", { commerceEnabled: false }))?.body ?? "", /I left your photo out/);
  assert.doesNotMatch(JSON.stringify(await db.query("SELECT metadata_json FROM chat_sessions WHERE phone_number = $1", [phone])), /media-1/);
  // Asking for it in the negative is still asking for it.
  const other = "+2348022299741";
  await send("Hi Neo", other);
  await send(undefined, other, "image");
  await send("Don't ignore my photo, find shoes like this on Jumia", other, "text", { conversationPlanner: { ...planner, plan: async (input) => ({ ...await planner.plan(input), aboutPhoto: true }) } });
  assert.equal(downloads.length, reads + 1);
});

test("a question about the thing in the photo keeps the photo, and a refusal Neo doesn't answer still forgets it", async (t) => {
  t.after(() => { aboutPhoto = false; });
  aboutPhoto = true;
  for (const [index, body] of ["I no fit find the bag for the photo", "I no know the name of the dress in the picture", "I no see the price for my picture"].entries()) {
    const phone = `+23480222997${50 + index}`;
    await send("Hi Neo", phone);
    await send(undefined, phone, "image");
    for (const message of [body, "Can you find cheaper ones?"]) {
      const reads = downloads.length;
      assert.doesNotMatch((await send(message, phone))?.body ?? "", /left your photo out/, body);
      assert.equal(downloads.length, reads + 1, `${body}: ${message}`);
    }
  }
  const phone = "+2348022299760";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  const reads = downloads.length;
  // An old control that arrives late gets no answer, so there is nothing to add the notice to.
  assert.equal(await send("listing: leave my photo out", phone, "text", { lateEvent: true }), undefined);
  assert.doesNotMatch(JSON.stringify(await db.query("SELECT metadata_json FROM chat_sessions WHERE phone_number = $1", [phone])), /media-1/);
  assert.doesNotMatch((await send("Can you find cheaper ones?", phone))?.body ?? "", /left your photo out/);
  assert.equal(downloads.length, reads);
});

test("a cart reply that refuses the photo forgets it, and a photo captioned with a refusal is not downloaded", async (t) => {
  t.after(() => { aboutPhoto = false; });
  const phone = "+2348022299730";
  await send("Hi Neo", phone);
  await send(undefined, phone, "image");
  await send("Can you help me check for shoes like this on Jumia?", phone);
  const reads = downloads.length;
  assert.match((await send("Please add two to my cart but don't use my photo", phone))?.body ?? "", /I left your photo out/);
  aboutPhoto = true;
  await send("Can you find cheaper ones?", phone);
  assert.match((await send("Don't use this photo", phone, "image"))?.body ?? "", /I left your photo out/);
  await send("Can you find cheaper ones?", phone);
  assert.deepEqual(downloads.slice(reads), []);
  // The same when it is the first thing they ever send.
  assert.match((await send("Don't use this photo", "+2348022299732", "image"))?.body ?? "", /I left your photo out/);
  assert.deepEqual(downloads.slice(reads), []);
  // With no photo to leave out there is nothing to say about one.
  assert.doesNotMatch((await send("find black sneakers, leave my photo out", "+2348022299731"))?.body ?? "", /left your photo out/);
});
