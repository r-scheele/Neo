import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppInteractiveMessage } from "../src/shared/whatsapp-contracts";
import type { RuntimeEnv } from "../src/shared/env";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { privateRouteAllowed } from "../../../whatsapp/neo-commerce/src/private-turn";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => db.close());
const phone = "+2348098000624";
const route = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
const request = "Remind me in 2 minutes to drink water.";
const count = async () => (await db.query("SELECT task_id FROM neo_reminders")).length;
/** Reminders, buttons and exact commands need no planner. `planner` is given where the message needs one. */
async function send(body: string, messageType: "text" | "interactive" | "image" = "text", fromPhoneNumber = phone, eventId = randomUUID(), planner = false) {
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute: route, body, messageType, rawPayload: {} },
    conversationPlanner: planner ? mockConversationPlanner : { ...mockConversationPlanner, plan() { throw new Error("unexpected planner"); } },
    privateTurnsEnabled: true, homesBrowseTenantId: "neo-homes",
    reminderDeliveryAvailable: async (channel, sender, dueAt, tx) => {
      assert.equal(channel.routeId, route.routeId);
      assert.equal(sender, fromPhoneNumber);
      assert.ok(tx && Number.isFinite(Date.parse(dueAt)));
      return Date.parse(dueAt) < Date.now() + 86400000;
    },
  });
  return { body: result.outboundMessage?.body ?? "", duplicate: result.duplicate,
    controls: (result.outboundMessage?.rawPayload as { interactive?: WhatsAppInteractiveMessage })?.interactive };
}

test("private staging turns require both lists unless staging is open", () => {
  const staging = { ...route, environment: "staging" };
  const env = { APP_ENV: "staging", STAGING_PRIVATE_TURNS_ENABLED: true, CLOSED_BETA_PHONE_NUMBERS: [phone],
    STAGING_ALLOWED_RECIPIENT_PHONES: [phone] } as RuntimeEnv;
  assert.ok(privateRouteAllowed(staging, phone, env));
  const open = { ...env, STAGING_OPEN_ACCESS_ENABLED: true, STAGING_ALLOWED_RECIPIENT_PHONES: [], CLOSED_BETA_PHONE_NUMBERS: [] };
  assert.ok(privateRouteAllowed(staging, "+447700900123", open));
  assert.equal(privateRouteAllowed(staging, "invalid", open), false);
  assert.equal(privateRouteAllowed(staging, phone, { ...open, STAGING_PRIVATE_TURNS_ENABLED: false }), false);
  assert.equal(privateRouteAllowed({ ...staging, environment: "production" }, phone, open), false);
  for (const change of [{ STAGING_PRIVATE_TURNS_ENABLED: false },
    { CLOSED_BETA_PHONE_NUMBERS: [] }, { STAGING_ALLOWED_RECIPIENT_PHONES: [] }]) {
    assert.equal(privateRouteAllowed(staging, phone, { ...env, ...change }), false);
  }
  for (const change of [{ enabled: false }, { environment: "production" }, { channel: "sms" }, { domain: "homes" }]) {
    assert.equal(privateRouteAllowed({ ...route, ...change } as ChannelRoute, phone), false);
  }
});

test("a reminder review, one confirmation and the active list stay in the same private conversation", async () => {
  const review = await send(request);
  assert.match(review.body, /drink water/i);
  assert.ok(review.controls?.type === "button", review.body);
  assert.deepEqual(review.controls.buttons.map(b => b.title), ["Confirm reminder", "Change time", "Cancel"]);
  const id = review.controls.buttons[0].id;
  assert.match((await send(id)).body, /no longer available/);
  assert.doesNotMatch(review.body, /delivery is unavailable/);
  await send(id, "interactive", "+2348098000625");
  assert.equal(await count(), 0);
  const event = randomUUID();
  const saved = await send(id, "interactive", phone, event);
  assert.match(saved.body, /Reminder saved/i);
  assert.equal((await send(id, "interactive", phone, event)).duplicate, true);
  await send(id, "interactive");
  assert.equal(await count(), 1);
  const list = await send("Show my reminders.");
  assert.ok(list.controls?.type === "list", list.body);
  const details = await send(list.controls.sections[0].rows[0].id, "interactive");
  assert.ok(details.controls?.type === "list", details.body);
  assert.match(details.body, /drink water/i);
  await send(request);
  assert.match((await send("Cancel")).body, /cancelled/i);
  assert.equal(await count(), 1);
});

test("review and save both explain when delivery is unavailable at the scheduled time", async () => {
  const other = "+2348098000626";
  const review = await send("Remind me in 2 days to call Mum", "text", other);
  assert.match(review.body, /delivery is unavailable/i);
  assert.ok(review.controls?.type === "button");
  const saved = await send(review.controls.buttons[0].id, "interactive", other);
  assert.match(saved.body, /delivery is unavailable/i);
});

test("apartment choices return to the same search and unavailable alerts stay hidden", async () => {
  const other = "+2348098000627";
  const review = await send("I’m looking for an apartment.", "text", other, randomUUID(), true);
  assert.ok(review.controls?.type === "button", review.body);
  assert.deepEqual(review.controls.buttons.map(b => b.title), ["Rent", "Buy", "Short stay"]);
  assert.match((await send(review.controls.buttons[0].id, "interactive", other)).body, /yearly rent/i);
  const results = await send("I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.", "text", other, randomUUID(), true);
  // There are no inbox records here, so Neo cannot tell that nothing came in between, and asks before it saves.
  assert.ok(results.controls?.type === "button", results.body);
  assert.deepEqual(results.controls.buttons.map(b => b.title), ["Yes"]);
  const saved = await send(results.controls.buttons[0].id, "interactive", other);
  assert.ok(saved.controls?.type === "button", saved.body);
  assert.deepEqual(saved.controls.buttons.map(b => b.title), ["Edit search", "Nearby areas"]);
});

test("an uncaptioned image offers chat-bound choices without creating a listing", async () => {
  const sender = "+2348098000628";
  const photo = await send("", "image", sender);
  assert.ok(photo.controls?.type === "button", photo.body);
  assert.deepEqual(photo.controls.buttons.map(b => b.title), ["Buy", "Sell"]);
  const buy = photo.controls.buttons[0].id;
  assert.match(buy, /cpick-/);
  assert.match((await send(buy, "interactive", sender)).body, /item name/i);
  await send("", "image", sender);
  assert.match((await send("Sell", "text", sender)).body, /listing/i);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items"), []);
});

test("staging property writes cannot inherit the default read-only catalogue", async () => {
  const { verifiedPrivateHomesRoute } = await import("../src/shared/provider-runtime");
  const staging = { ...route, environment: "staging" };
  const mapping = { tenantId: route.tenantId, routeId: route.routeId, homesTenantId: "neo-homes",
    provider: "meta", accountId: "account", addressId: "address" };
  Object.assign(staging, mapping);
  assert.equal(verifiedPrivateHomesRoute(mapping, staging), mapping);
  assert.equal(verifiedPrivateHomesRoute(undefined, staging), undefined);
  for (const change of [{ accountId: "rotated" }, { addressId: "rotated" }, { provider: "other" }, { tenantId: "other" }, { routeId: "other" }, { enabled: false }]) {
    assert.equal(verifiedPrivateHomesRoute(mapping, { ...staging, ...change }), undefined);
  }
  const fromPhoneNumber = "+2348098000629";
  const env = { APP_ENV: "staging", STAGING_PRIVATE_TURNS_ENABLED: true, CLOSED_BETA_PHONE_NUMBERS: [fromPhoneNumber],
    STAGING_ALLOWED_RECIPIENT_PHONES: [fromPhoneNumber] } as RuntimeEnv;
  const eventId = randomUUID();
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute: staging,
      body: "I’m looking for an apartment.", messageType: "text", rawPayload: {} },
    privateTurnsEnabled: true, stagingCommerceEnv: env, homesBrowseTenantId: mapping.homesTenantId,
    privateHomesRoute: { ...mapping, routeId: "other" },
  });
  assert.match(result.outboundMessage?.body ?? "", /Nothing was saved/);
  for (const approved of [false, true]) {
    const id = randomUUID();
    const reply = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId: id, providerMessageId: id, fromPhoneNumber: "+447700900123", channelRoute: staging,
        body: "I’m looking for an apartment.", messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true, homesBrowseTenantId: mapping.homesTenantId,
      stagingCommerceEnv: { ...env, STAGING_OPEN_ACCESS_ENABLED: true, CLOSED_BETA_PHONE_NUMBERS: [], STAGING_ALLOWED_RECIPIENT_PHONES: [] },
      privateHomesRoute: approved ? mapping : { ...mapping, addressId: "retired" },
    });
    assert.match(reply.outboundMessage?.body ?? "", approved ? /rent, buy or book a short stay/i : /Nothing was saved/);
  }
});

test("private football questions skip assistant guesses and suggest reminders only when available", async () => {
  const before = await count();
  const sender = "+2348098000688";
  for (const available of [true, false, "error"]) {
    const eventId = randomUUID();
    let checked = false;
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: sender, channelRoute: route,
        body: "When is Arsenal playing?", messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true, assistantToolsEnabled: true,
      conversationPlanner: { ...mockConversationPlanner, plan() { throw new Error("unexpected planner"); },
        async assist() { throw new Error("unexpected assistant"); } },
      reminderDeliveryAvailable: async (channel, phone, at, tx) => {
        checked = channel.routeId === route.routeId && phone === sender && !!tx && Number.isFinite(Date.parse(at));
        if (available === "error") throw new Error("unavailable");
        return available === true;
      },
    });
    const body = result.outboundMessage?.body ?? "";
    assert.match(body, /no approved fixtures source/);
    assert.equal(checked, true);
    assert.equal(/remind/i.test(body), available === true);
  }
  assert.equal(await count(), before);
});

test("a fixture question with a trailing reminder gets the fallback, explicit reminders and video games do not", async () => {
  const before = await count();
  const sender = "+2348098000689";
  const ask = async (body: string) => {
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: sender, channelRoute: route, body, messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true, conversationPlanner: mockConversationPlanner,
      reminderDeliveryAvailable: async () => true,
    });
    return result.outboundMessage?.body ?? "";
  };
  for (const body of ["When is Arsenal's next match? Remind me then", "Can you remind me when Arsenal play next?"]) {
    const reply = await ask(body);
    assert.match(reply, /no approved fixtures source/, body);
    assert.match(reply, /Lagos time unless you’ve saved a different time zone/, body);
  }
  for (const body of ["Cheap football video games today", "Remind me tomorrow at 8pm to watch the Arsenal match",
    "Please remind me when Arsenal play next"]) {
    assert.doesNotMatch(await ask(body), /no approved fixtures source/, body);
  }
  assert.equal(await count(), before);
});

test("a polite reminder with a stated time about a fixture opens a reminder review", async () => {
  const before = await count();
  for (const [sender, body, shown = ""] of [["+2348098000690", "Can you remind me in 2 hours to check Arsenal’s next match?"],
    ["+2348098000691", "Please can you remind me tomorrow at 8pm to check the Arsenal match"],
    ["+2348098000692", "Can you remind me at 8pm about the Arsenal match?", "at 20:00"],
    ["+2348098000693", "Can you remind me at 10pm about the Arsenal match?", "at 22:00"],
    ["+2348098000694", "Can you remind me in an hour about Arsenal’s next match?", "about Arsenal’s next match"]]) {
    const review = await send(body, "text", sender);
    assert.doesNotMatch(review.body, /no approved fixtures source/, body);
    assert.match(review.body, /(?:check (?:Arsenal.s next|the Arsenal)|about (?:the Arsenal|Arsenal.s next)) match/, body);
    assert.ok(review.body.includes(shown), review.body);
    assert.doesNotMatch(review.body, /can you/i, body);
    assert.ok(review.controls?.type === "button", review.body);
    assert.equal(review.controls.buttons[0].title, "Confirm reminder");
  }
  assert.equal(await count(), before);
});
