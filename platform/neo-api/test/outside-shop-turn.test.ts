import { presentPrivateReply } from "../../../whatsapp/neo-commerce/src/private-presentation";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { outsideShopIntent, outsideShopTurn, isWatchRequest } from "../../../whatsapp/neo-commerce/src/outside-shop-turn";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import { insertFixtureUser } from "./canonical-participant-fixture";

const ADA = "+2348000000071";
const BOLA = "+2348000000072";
const NOW = "2026-12-31T10:00:00.000Z";

const event = (body: string, change: Partial<WhatsAppInboundWebhookEvent> = {}): WhatsAppInboundWebhookEvent => {
  const id = randomUUID();
  return { eventId: id, providerMessageId: id, fromPhoneNumber: ADA, messageType: "text", body, rawPayload: {}, ...change };
};

async function fixture(t: import("node:test").TestContext) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "ada", ADA);
  await insertFixtureUser(db, "bola", BOLA);
  let minute = 0;
  async function session(id: string, userId: string, phone: string) {
    await db.execute(
      `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status)
       VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'track_order', 'post_purchase', NULL, $4, $4, $5, 1, 1, 'active')`,
      [id, userId, phone, NOW, `whatsapp:${phone}`],
    );
    return async (body: string | null, direction = "inbound", messageType = "text", providerMessageId: string = randomUUID()) => {
      const at = new Date(Date.parse(NOW) - (3600 - minute++) * 1000).toISOString();
      await db.execute(
        `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, created_at)
         VALUES ($1, $2, 'mock', $3, $4, $5, $6, $7)`,
        [randomUUID(), id, direction, providerMessageId, messageType, body, at],
      );
    };
  }
  const ask = (message: WhatsAppInboundWebhookEvent, chatSessionId = "s-ada", userId = "ada") =>
    outsideShopTurn(db, message, { userId, chatSessionId }, NOW);
  return { session: Object.assign(session, { user: (userId: string, phone: string) => insertFixtureUser(db, userId, phone) }), ask };
}

test("routing picks up cart requests, typed sizes and this module's own taps only", () => {
  for (const body of ["Please add two to my cart", "put it in my basket", "size 43"]) assert.equal(outsideShopIntent(event(body)), true, body);
  assert.equal(outsideShopIntent(event("shop:size:abc", { messageType: "interactive" })), true);
  for (const body of ["add it to my Neo cart", "don’t add it to my cart", "what size is it?", "hello"]) assert.equal(outsideShopIntent(event(body)), false, body);
  assert.equal(outsideShopIntent(event("saved-request:abc", { messageType: "interactive" })), false);
  assert.equal(outsideShopIntent(event("add two to my cart", { forwarded: true })), false);
});

test("the sneaker request keeps shop, photo, price limit and quantity, and offers sizes", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada(null, "inbound", "image");
  await ada("Find shoes like this on Jumia under 30k");
  await ada("I found some black shoes. https://www.jumia.com.ng/mens-shoes/", "outbound");

  const request = event("Please add two to my cart");
  const reply = await ask(request);
  assert.ok(reply);
  assert.match(reply.body, /^I can’t add items to a Jumia cart, and nothing has been added to any cart\./);
  assert.match(reply.body, /You asked: “Find shoes like this on Jumia under 30k”\./);
  assert.match(reply.body, /photo you sent/);
  assert.match(reply.body, /a page that lists several items is not one item yet/);
  assert.doesNotMatch(reply.body, /mens-shoes/, "a category page is not handed over as the item");
  assert.equal(reply.choices?.length, 8);
  assert.ok(reply.choices.every(choice => choice.title.length <= 20 && choice.id.length <= 200));

  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(reply.body, "outbound");
  assert.deepEqual(await ask(request), reply, "a replay after the message is stored answers the same");

  const tapped = await ask(event(reply.choices[5].id, { messageType: "interactive" }));
  assert.match(tapped!.body, /^Size 43 noted\. I can’t add items to a Jumia cart/);
  assert.match(tapped!.body, /choose size 43, set the quantity to 2 and add it there/);
  assert.match((await ask(event("size 41")))!.body, /^Size 41 noted\./);

  assert.equal(await ask(event("shop:size:0000", { messageType: "interactive" })), undefined);
  assert.equal(await ask(event(reply.choices[5].id, { messageType: "interactive", fromPhoneNumber: BOLA })), undefined);
});

test("one Jumia item page is handed over, and a newer request retires older size taps", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("black sneakers on jumia");
  await ada("Here is one: https://www.jumia.com.ng/black-sneaker-123.html", "outbound");
  const first = event("add one to my cart");
  const reply = await ask(first);
  assert.match(reply!.body, /Open this item page: https:\/\/www\.jumia\.com\.ng\/black-sneaker-123\.html/);
  await ada(first.body!, "inbound", "text", first.providerMessageId);
  await ada("add three to my cart");
  assert.equal(await ask(event(reply!.choices![0].id, { messageType: "interactive" })), undefined);
});

test("a given size or a non-shoe item gets no size list", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("find me a kettle on Konga, budget is ₦15,000");
  const kettle = await ask(event("add it to my cart"));
  assert.equal(kettle!.choices, undefined);
  assert.match(kettle!.body, /choose your size or option, choose how many and add it there/);
  const sized = await ask(event("add 2 Jumia trainers size 44 to my cart"));
  assert.equal(sized!.choices, undefined);
  assert.match(sized!.body, /choose size 44, set the quantity to 2/);
});

test("it stays out of chats with no other shop and never reads someone else's chat", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("show me black shoes");
  assert.equal(await ask(event("add two to my cart")), undefined);
  assert.equal(await ask(event("size 43")), undefined);
  const bola = await session("s-bola", "bola", BOLA);
  await bola("shoes on Jumia");
  assert.equal(await ask(event("add two to my cart"), "s-bola"), undefined);
  assert.equal(await ask(event("add two to my cart"), "s-ada", "bola"), undefined);
});

test("after the person moves on to another item, the old search is not reused", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("shoes on Jumia under 30k");
  await ada("Here: https://www.jumia.com.ng/old-shoe-1.html", "outbound");
  assert.equal(await ask(event("add the blue shirt to my cart")), undefined, "the request names another item");
  await ada("actually show me a blue shirt instead");
  assert.equal(await ask(event("add the blue shirt to my cart")), undefined);
  assert.equal(await ask(event("add it to my cart")), undefined, "the newer item has no other shop");
});

test("a typed size is taken only while Neo's own size question is the last thing said", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("black shoes on Jumia");
  const request = event("add one to my cart");
  const reply = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(reply!.body, "outbound");
  assert.match((await ask(event("size 43")))!.body, /^Size 43 noted/);
  await ada("show me a shirt");
  await ada("Which size for the shirt?", "outbound");
  assert.equal(await ask(event("size 43")), undefined);
});

test("questions about a cart are not requests to add to it", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("black shoes on Jumia");
  for (const body of ["What did I add to my cart?", "Why did you add two to my cart?", "Can you put together what is in my basket"]) {
    assert.equal(outsideShopIntent(event(body)), false, body);
    assert.equal(await ask(event(body)), undefined, body);
  }
  for (const body of ["Ok, add two to my cart", "abeg put am for my cart and add it to my basket", "Can you add the black shoes to my cart?", "add the sneakers to my cart"]) {
    assert.ok(await ask(event(body)), body);
  }
});

test("ordinary wording and follow-ups about the same item keep the search", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find similar shoes on Jumia under 30k");
  await ada("how long does delivery take?");
  await ada("do you have it in white?");
  await ada("please send it tomorrow");
  for (const body of ["Great please add two to my cart", "So add two to my cart", "Alright add it to my cart",
    "I would like to add two to my cart", "Would you add two to my cart?", "Please add two to my cart"]) {
    assert.match((await ask(event(body)))?.body ?? "", /You asked: “Find similar shoes on Jumia under 30k”/, body);
  }
  assert.equal(await ask(event("Did you go and add two to my cart?")), undefined);
  await ada("blue shirt");
  assert.equal(await ask(event("add it to my cart")), undefined);
});

test("another item ends the search, whatever the wording and whatever Neo answered", async t => {
  const { session, ask } = await fixture(t);
  let n = 0;
  for (const later of ["show me a blue shirt", "blue shirt", "Can you get a blue shirt?", "I would like a blue shirt", "Any blue shirts?",
    "Please help me with a blue shirt", "a blue shirt for my dad please", "Now a blue shirt for my brother", "how much is a blue shirt?",
    "I need a shirt for it",
    "and the shirt, how much is it?", "how much is that one shirt?", "show me shirts, I like them", "I need shirts, show me them",
    "I need shorts, show me them", "and the shorts, how much is it?", "and the tights, how much is it?", "and the cream, how much is it?"]) {
    const phone = `+23480980009${String(n).padStart(2, "0")}`;
    const userId = `u${n++}`;
    await session.user(userId, phone);
    const chat = await session(`s-${userId}`, userId, phone);
    await chat("Find similar shoes on Jumia under 30k");
    await chat("Here are black shoes on Jumia.", "outbound");
    await chat(later);
    const cart = event("add it to my cart", { fromPhoneNumber: phone });
    assert.equal(await ask(cart, `s-${userId}`, userId), undefined, later);
    await chat("Here are blue shirts on Jumia: https://www.jumia.com.ng/blue-shirt-123.html", "outbound");
    assert.equal(await ask(cart, `s-${userId}`, userId), undefined, `${later} (answered)`);
  }
  assert.equal(await ask(event("Ok so did you go and add two to my cart?")), undefined);
});

test("a request to track the price after a Jumia search says nothing is tracked, and the search is kept", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find black sneakers on Jumia under 30k");
  await ada("I found some. https://www.jumia.com.ng/mens-shoes/", "outbound");
  const cart = await ask(event("Please add two to my cart"));
  assert.match(cart!.body, /Quantity you want: 2\./);
  await ada("Please add two to my cart");
  await ada(cart!.body, "outbound");
  for (const body of ["track the price", "Track price", "Please track the price of the black sneakers", "tell me when the price drops",
    "alert me if it gets cheaper", "watch the price and let me know when it is below 25k", "can you monitor the price?"]) {
    assert.equal(outsideShopIntent(event(body)), true, body);
    const reply = await ask(event(body));
    assert.match(reply?.body ?? "", /^I can’t watch prices on Jumia, so nothing is being tracked and I won’t send a price alert\./, body);
    assert.match(reply!.body, /Find black sneakers on Jumia under 30k/, body);
    assert.equal(reply!.choices, undefined, body);
  }
  for (const body of ["track my order", "what is the price?", "stop price alerts", "don’t track the price", "track the price in my Neo alerts",
    "Find black sneakers on Jumia and track the price"]) assert.equal(outsideShopIntent(event(body)), false, body);
  assert.equal(await ask(event("track the price of the blue shirt")), undefined, "another item is not this search");
  await ada("track the price");
  assert.match((await ask(event("add it to my cart")))!.body, /You asked: “Find black sneakers on Jumia under 30k”/);
});

test("quantity is kept however it is said, and tracking asked with the cart is answered too", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("black sneakers on Jumia");
  for (const body of ["add two to my cart", "add the black sneakers quantity 2 to my cart", "put two pairs in my cart"]) {
    assert.match((await ask(event(body)))?.body ?? "", /Quantity you want: 2\./, body);
  }
  for (const body of ["add two to my cart and track the price", "track the price and add two to my cart"]) {
    const reply = await ask(event(body));
    assert.match(reply?.body ?? "", /nothing has been added to any cart\.\n\nI can’t watch prices on Jumia/, body);
    assert.match(reply!.body, /Quantity you want: 2\./, body);
  }
  assert.doesNotMatch((await ask(event("add two to my cart")))!.body, /watch prices/);
});

test("“track the price” after a plain search says no price watch was set", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find me black sneakers under ₦20,000.");
  await ada("I couldn’t find an eligible personal listing for that search. Would you like to save the request?", "outbound");
  for (const body of ["Track the price for me.", "tell me when the price drops"]) {
    const reply = await ask(event(body));
    assert.match(reply?.body ?? "", /^I can’t track the price of a search, so nothing is being tracked and I won’t send a price alert\./, body);
    assert.match(reply!.body, /black sneakers under ₦20,000/, body);
    assert.doesNotMatch(reply!.body, /order/i, body);
  }
  for (const body of ["track the price of my order", "track the price of the blue shirt", "track the price on Jumia",
    "message the seller that the price is under 20k", "monitor my competitor prices daily"]) assert.equal(await ask(event(body)), undefined, body);
  await ada("Show my listings");
  assert.equal(await ask(event("Track the price for me.")), undefined, "the conversation moved on");
});

test("a wristwatch search on Jumia is still a search when its price is tracked", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find a black watch on Jumia");
  assert.match((await ask(event("track the price")))?.body ?? "", /You asked: “Find a black watch on Jumia”/);
});

test("explicit order tracking is never a price watch request", () => {
  for (const body of ["track the price", "Track the price for me.", "tell me when the price drops"]) assert.equal(isWatchRequest(body), true, body);
  for (const body of ["track my order", "track the price of my order", "Track the price on my last order", "track order price",
    "track the order and its price", "watch the price of order #12"]) {
    assert.equal(isWatchRequest(body), false, body);
    assert.equal(outsideShopIntent(event(body)), false, body);
  }
});

test("a price follow-up after “I need” or “show me” says nothing is tracked", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  for (const search of ["I need black sneakers under ₦20,000", "Show me black sneakers"]) {
    await ada(search);
    for (const body of ["track the price", "alert me if the price goes below 300k"]) {
      assert.equal(isWatchRequest(body), true, body);
      assert.match((await ask(event(body)))?.body ?? "", /nothing is being tracked/, `${search}: ${body}`);
    }
  }
  for (const other of ["I need help", "I need a refund", "Show me everything I’m tracking", "Show me my listings"]) {
    await ada(other);
    assert.equal(await ask(event("track the price")), undefined, other);
  }
});

test("delivery and payment prices are not item price watches", () => {
  for (const body of ["track the delivery price", "tell me when the delivery fee price drops", "alert me if the price of delivery goes down",
    "monitor the shipping price", "watch the payment price", "let me know when the price for shipping changes"]) {
    assert.equal(isWatchRequest(body), false, body);
    assert.equal(outsideShopIntent(event(body)), false, body);
  }
  assert.equal(isWatchRequest("tell me when the price drops with free delivery"), true);
});

test("“x2” and “two please” after the cart reply set the quantity, keeping a chosen size", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find black sneakers on Jumia");
  assert.equal(await ask(event("two please")), undefined, "no cart reply yet");
  const request = event("add it to my cart");
  const first = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(first!.body, "outbound");
  for (const body of ["x2", "2x", "two please", "2 pairs please", "make it 2"]) {
    assert.equal(outsideShopIntent(event(body)), true, body);
    const reply = await ask(event(body));
    assert.match(reply?.body ?? "", /Quantity you want: 2\./, body);
    assert.deepEqual(reply!.choices, first!.choices, body);
  }
  await ada("x2");
  await ada((await ask(event("x2")))!.body, "outbound");
  const tap = event(first!.choices![5]!.id, { messageType: "interactive" });
  const sized = await ask(tap);
  assert.match(sized!.body, /^Size 43 noted\..*set the quantity to 2/s);
  await ada(tap.body!, "inbound", "interactive");
  await ada(sized!.body, "outbound");
  assert.match((await ask(event("three please")))!.body, /^Size 43 noted\..*set the quantity to 3/s);
  await ada("Here is something else.", "outbound");
  assert.equal(await ask(event("x2")), undefined, "Neo has moved on");
  for (const body of ["add it to my cart x2", "add it to my cart, two please"]) {
    assert.match((await ask(event(body)))?.body ?? "", /Quantity you want: 2\./, body);
  }
});

test("a size said as “43 please” is a size, not 43 pairs", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find black sneakers on Jumia");
  assert.equal(await ask(event("43 please")), undefined, "no size question yet");
  const request = event("add it to my cart");
  const first = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(first!.body, "outbound");
  for (const body of ["43 please", "size 43 please", "43, pls"]) {
    const reply = await ask(event(body));
    assert.match(reply?.body ?? "", /^Size 43 noted\./, body);
    assert.doesNotMatch(reply!.body, /quantity to 43|Quantity you want/, body);
  }
  await ada("43 please");
  await ada((await ask(event("43 please")))!.body, "outbound");
  assert.match((await ask(event("two please")))!.body, /^Size 43 noted\..*set the quantity to 2/s);
});

test("model names and “the black one please” are not quantities", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find a Poco X6 on Jumia");
  for (const body of ["add the Poco X6 to my cart", "add to my cart the Poco X6"]) {
    assert.doesNotMatch((await ask(event(body)))?.body ?? "Quantity you want", /Quantity you want/, body);
  }
  await ada("Find black sneakers on Jumia");
  assert.doesNotMatch((await ask(event("add the black one please to my cart")))!.body, /Quantity you want/);
  for (const body of ["add it x2 to my cart", "add it to my cart x2", "add it to my cart, two please"]) {
    assert.match((await ask(event(body)))?.body ?? "", /Quantity you want: 2\./, body);
  }
});

test("delivery and payment items, and an item price asked with its delivery fee, are still watched", () => {
  for (const body of ["track the price of the delivery bag", "track the price of the payment terminal", "track the price of the shipping container",
    "track the price and delivery fee", "tell me when the price drops, including shipping cost"]) assert.equal(isWatchRequest(body), true, body);
  for (const body of ["track the price of the delivery fee", "track the price of delivery to Lagos", "track the price of delivery for this", "tell me when the delivery fee drops"]) {
    assert.equal(isWatchRequest(body), false, body);
  }
});

test("the reply to a price watch with a delivery fee still says nothing is tracked", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Find a delivery bag on Jumia");
  for (const body of ["track the price of the delivery bag", "track the price and delivery fee", "tell me when the price drops, including shipping cost"]) {
    assert.match((await ask(event(body)))?.body ?? "", /nothing is being tracked/, body);
  }
});

const pages = [
  "https://www.jumia.com.ng/fashion-mens-black-canvas-sneakers-111.html",
  "https://www.jumia.com.ng/generic-black-running-sneakers-222.html",
];

test("photo, Jumia search, two in the cart, then “The black sneakers?” keeps the item, photo and quantity", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada(null, "inbound", "image");
  await ada("What would you like to do with this photo?", "outbound");
  await ada("Can you help me check for shoes like this on Jumia?");
  await ada("I found black sneakers like the ones in your photo.", "outbound");
  const request = event("Please add two to my cart");
  const first = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(first!.body, "outbound");

  const followUp = event("The black sneakers?");
  assert.equal(outsideShopIntent(followUp), true);
  const reply = await ask(followUp);
  assert.ok(reply);
  assert.match(reply.body, /^I can’t add items to a Jumia cart, and nothing has been added/);
  assert.match(reply.body, /You asked: “Can you help me check for shoes like this on Jumia\?”/);
  assert.match(reply.body, /photo you sent/);
  assert.match(reply.body, /Quantity you want: 2\./);
  assert.match(reply.body, /You described it as “black sneakers”/);
  assert.deepEqual(reply.choices, first!.choices, "the same size taps still work");

  await ada(followUp.body!, "inbound", "text", followUp.providerMessageId);
  await ada(reply.body, "outbound");
  assert.match((await ask(event("make it three")))!.body, /Quantity you want: 3\./);
  assert.match((await ask(event(reply.choices![5].id, { messageType: "interactive" })))!.body, /set the quantity to 2/);
});

test("a follow-up about something else, or after another reply, is left alone", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("find black sneakers on Jumia");
  await ada("I found some black sneakers.", "outbound");
  assert.equal(await ask(event("The black sneakers?")), undefined, "no cart reply yet");
  const request = event("add two to my cart");
  const first = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(first!.body, "outbound");
  for (const body of ["The black bag?", "the price?", "the order", "that is all", "the delivery fee"]) {
    assert.equal(await ask(event(body)), undefined, body);
  }
  assert.equal(await ask(event("The black sneakers?", { fromPhoneNumber: BOLA })), undefined, "another customer");
  assert.equal(outsideShopIntent(event("The black sneakers?", { forwarded: true })), false);
  await ada("Anything else?", "outbound");
  assert.equal(await ask(event("The black sneakers?")), undefined, "the cart reply is no longer the last thing said");
});

test("several item pages are offered as a choice, and the chosen one is kept with the size and quantity", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("find black sneakers on Jumia");
  await ada(`Two options: ${pages[0]} and ${pages[1]}`, "outbound");
  const request = event("Please add two to my cart");
  const first = await ask(request);
  assert.equal(first!.choices?.length, 2);
  // Two choices go out as reply buttons, which carry no description, so the body has to name each item.
  const sent = presentPrivateReply("shopping", first!);
  assert.equal(sent.messageType, "interactive");
  assert.match(sent.body!, /1\. .+\n2\. generic black running sneakers/);
  assert.ok(first!.choices.every(choice => choice.id.startsWith("shop:item:") && choice.title.length <= 20 && (choice.description?.length ?? 0) <= 72));
  assert.match(first!.choices[1].description!, /generic black running sneakers/i);
  assert.equal(outsideShopIntent(event(first!.choices[1].id, { messageType: "interactive" })), true);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(first!.body, "outbound");

  const typed = await ask(event("the second one"));
  assert.ok(typed!.body.includes(pages[1]) && !typed!.body.includes(pages[0]), typed!.body);
  assert.equal(await ask(event(first!.choices[1].id, { messageType: "interactive", fromPhoneNumber: BOLA })), undefined);
  assert.equal(await ask(event("shop:item:0000", { messageType: "interactive" })), undefined);

  const tap = event(first!.choices[1].id, { messageType: "interactive" });
  const chosen = await ask(tap);
  assert.match(chosen!.body, /^Item 2 noted\. I can’t add items to a Jumia cart/);
  assert.ok(chosen!.body.includes(pages[1]) && !chosen!.body.includes(pages[0]));
  assert.match(chosen!.body, /set the quantity to 2|Quantity you want: 2\./);
  assert.equal(chosen!.choices?.length, 8, "shoes still need a size");
  await ada(tap.body!, "inbound", "interactive", tap.providerMessageId);
  await ada(chosen!.body, "outbound");
  const sized = await ask(event(chosen!.choices![5].id, { messageType: "interactive" }));
  assert.match(sized!.body, /^Size 43 noted\./);
  assert.ok(sized!.body.includes(pages[1]) && !sized!.body.includes(pages[0]), sized!.body);
  assert.match(sized!.body, /set the quantity to 2/);
});

test("a photo sent before an unrelated Jumia search is not claimed for it", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada(null, "inbound", "image");
  await ada("That is a blue kettle.", "outbound");
  await ada("find black sneakers on Jumia");
  assert.doesNotMatch((await ask(event("add two to my cart")))!.body, /photo you sent/);
  await ada("find me a blue kettle on Jumia");
  assert.equal((await ask(event("add the sneakers to my cart"))), undefined);
});

for (const later of ["find black bags on Jumia", "find black sneakers on Jumia", "show me black bags"]) {
  test(`old item and size buttons are dead after “${later}”`, async t => {
    const { session, ask } = await fixture(t);
    const ada = await session("s-ada", "ada", ADA);
    await ada("Check for black sneakers on Jumia");
    await ada(`Two options: ${pages[0]} and ${pages[1]}`, "outbound");
    const request = event("Please add two to my cart");
    const list = await ask(request);
    await ada(request.body!, "inbound", "text", request.providerMessageId);
    await ada(list!.body, "outbound");
    const item = event(list!.choices![1].id, { messageType: "interactive" });
    const sizes = await ask(item);
    assert.ok(sizes);
    await ada(item.body!, "inbound", "interactive", item.providerMessageId);
    await ada(sizes!.body, "outbound");
    await ada(later);
    await ada("Here is what I found.", "outbound");
    for (const id of [list!.choices![0].id, sizes!.choices![5].id]) {
      assert.equal(await ask(event(id, { messageType: "interactive" })), undefined, id);
    }
  });
}

test("a button id typed as text chooses no item and no size", async t => {
  const { session, ask } = await fixture(t);
  const ada = await session("s-ada", "ada", ADA);
  await ada("Check for black sneakers on Jumia");
  await ada(`Two options: ${pages[0]} and ${pages[1]}`, "outbound");
  const request = event("Please add two to my cart");
  const list = await ask(request);
  await ada(request.body!, "inbound", "text", request.providerMessageId);
  await ada(list!.body, "outbound");
  await ada(list!.choices![1].id);
  await ada(list!.body, "outbound");
  const again = await ask(event("x3"));
  assert.equal(again!.choices?.length, 2, "the typed id did not pick an item");
  assert.equal(await ask(event(list!.choices![1].id)), undefined);
});
