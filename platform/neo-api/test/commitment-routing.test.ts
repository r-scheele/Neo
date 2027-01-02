import "./support/block-network";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { createOpenAiConversationPlanner, normalizeConversationPlan, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { claimsFollowUp } from "../src/shared/conversation-about-neo";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("only unsupported commitments are withheld from generated replies", () => {
  for (const text of [
    "I'll get back to you once it's available.", "I will be notifying you when it arrives.",
    "Expect a message from me when it drops.", "We'll be in touch when it's available.",
    "Done — you're on the list.", "I've turned your alerts on.", "I'll make sure you hear from me.",
    "I'll also keep you in the loop.", "I will, of course, notify you.", "Reminder created for 9am.",
    "Una go hear from me when e land.", "I am tracking it for you.", "I set a reminder for tomorrow.", "If you want, I’ll monitor it.", "I’ll schedule it for tomorrow.",
    "I'll tell you when it's back.", "I'll be sure to notify you.", "I will definitely let you know.",
    "I'll keep watching and update you.", "I'll send you a message when it drops.", "You'll get a notification when it's available.",
    "I've added you to the alert list.", "Neo go tell you when e land.", "I dey watch am for you.",
    "I can notify you when it drops.", "I’ll gladly notify you.", "I will immediately set up an alert for you.",
    "I have set a price alert.", "Sure, I'll monitor it, okay?", "I'll remind you tomorrow, is that fine?",
    "I'll set up a daily price alert for you.", "Your search is now being monitored.", "I'll let you know what happens.",
    "Consider it scheduled.", "I’ll check every day for new listings.", "I’ll look out for matching flats and get in touch.",
    "She said “I will check back.” I’ll monitor it too.",
  ]) assert.ok(claimsFollowUp(text), text);
  for (const text of [
    "I'll let you know now: there are no listings.", "You will be notified by the seller when it ships.",
    "The courier says you'll be notified.", "Reminders are set from the Tasks menu.",
    "I’ll check the listings now.", "I can search for apartments with daily rates.",
    "Notifications are on Android under Settings.", "We are tracking nothing for you.",
    "I will watch for typos in what you send.", "After you order, you will be notified by the seller.",
    "Your bank will send a code; you will be alerted by SMS.", "I will not set a reminder.",
    "You can schedule it on your calendar.", "I can’t monitor listings.", "Should I remind you?",
    "If you enable notifications, you’ll be notified.", "Try saying 'I’ll remind you tomorrow'.",
    "She wrote: “I’ll notify you.”", 'The example reads "I will monitor it."',
    "I’ll let you know how to set up alerts.", "Alerts on your phone can help.",
  ]) assert.ok(!claimsFollowUp(text), text);
});

test("one planner call supplies a bounded hint and old plans still work", async t => {
  const plan = { intent: "unknown", roleContext: "unknown", replyMode: "text", action: "none" };
  assert.equal(normalizeConversationPlan(plan).purpose, undefined);
  assert.equal(normalizeConversationPlan({ ...plan, purpose: "confirm" }).purpose, undefined);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++;
    const schema = JSON.parse(String(init.body)).text.format.schema;
    assert.ok(schema.required.includes("purpose"));
    assert.deepEqual(schema.properties.purpose.enum, ["answer", "unclear_action", "unproven_payment", "resume_home", "leave_home", "request_home_alert", "request_reminder"]);
    return Response.json({ output_text: JSON.stringify({ ...plan, purpose: "request_home_alert" }) });
  });
  const planner = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  assert.equal(planner.promptVersion, "neo-whatsapp-planner-prompt-v17");
  assert.equal(planner.schemaVersion, "neo-whatsapp-conversation-plan-v5");
  assert.equal((await planner.plan({ messageType: "text", body: "Keep me posted", offered: capabilitiesForTurn({ commerceEnabled: true, privateTurns: true, homes: true }) })).purpose, "request_home_alert");
  assert.equal(calls, 1);
});

test("signed planner hints can open a review but never grant consent", async t => {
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
  let buttons: {id: string; title: string}[] = [];
  let purpose: import("../src/shared/commerce-conversation-contracts").ConversationPlan["purpose"];
  let override: Partial<import("../src/shared/commerce-conversation-contracts").ConversationPlan> = {};
  let failure = false;
  let draft = "General guidance.";
  const generated: string[] = [];
  const parser = createOpenAiConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  let calls = 0;
  let openItems: { id: string; kind: string; label: string; waitingFor?: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++;
    openItems = JSON.parse(JSON.parse(String(init.body)).input[1].content).openItems;
    return Response.json({ output_text: JSON.stringify({
      intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text", action: "none", selectionIndex: 0,
      needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "chat",
      intents: [{ type: "unknown", confidence: 0.9 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [],
      missingInformation: [], requiresConfirmation: false, confirmationProvided: false, responsePlan: "Ask them.",
      semanticDelta: null, conversationalAct: "chat", catalogueOverview: false, purpose, ...override,
    }) });
  });
  const runtime = (assistantToolsEnabled: boolean, privateTurnsEnabled = true, useParser = false) => createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push(message.body ?? "");
      buttons = message.interactive?.type === "button" ? message.interactive.buttons : [];
      return { providerMessageId: randomUUID() };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, assistantToolsEnabled,
    conversationPlanner: { ...mockConversationPlanner,
      async plan(input) {
        if (useParser) return parser.plan(input);
        if (failure) throw new Error("offline");
        return { ...await mockConversationPlanner.plan(input), intent: "unknown", conversationalAct: "chat", purpose, ...override };
      },
      async assist() {
        generated.push("assist");
        return { reply: draft, toolsUsed: [], sourceUrls: [], latencyMs: 1 };
      },
      async checkReply() { return { grounded: true, violations: [] }; },
      async converse() { generated.push("converse"); return draft; },
    },
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled,
    homesBrowseTenantId: "neo-homes", propertyDeliveryAvailable: async (_, phone) => phone !== "+2348019700033",
  });
  let handlers = runtime(true);
  async function send(phone: string, body: string, messageType = "text", replay = false) {
    t.mock.timers.tick(1000);
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone,
      messageType, body, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(route),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    // The direct inbox handler has no worker to mark this signed turn complete.
    await db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE id=$2",
      [new Date().toISOString(), receipt.event.id]);
    if (replay) {
      const count = replies.length;
      await handlers.inbox(await getInboxEvent(db, receipt.event.id));
      assert.equal(replies.length, count);
    }
    return replies.join(" ");
  }
  // An unrelated purpose must leave the existing reply unchanged.
  const claimed: [string, typeof override][] = [
    ["Show me black sneakers", { intent: "buyer_discovery", extractedEntities: { productQuery: "black sneakers" } }],
    ["Where is my order?", { intent: "order_tracking" }],
    ["Can you check it?", { requiredTools: ["search_products"] }],
    ["Can you check it?", { needsClarification: true, clarificationQuestion: "Which product?" }],
    ["What are you?", { conversationalAct: "about_neo" }],
    ["Thanks for today", { conversationalAct: "closing" }],
  ];
  let n = 0;
  const fresh = () => "+23480197100" + String(++n).padStart(2, "0");
  const originals: string[] = [], hinted: string[] = [];
  for (const [words, plan] of claimed) {
    override = plan;
    purpose = undefined;
    originals.push(await send(fresh(), words));
    purpose = "unclear_action";
    hinted.push(await send(fresh(), words));
  }
  override = {};
  handlers = runtime(true, false);
  purpose = undefined;
  const ordinary = await send(fresh(), "Arrange that for later");
  purpose = "request_reminder";
  assert.deepEqual([...hinted, await send(fresh(), "Arrange that for later")], [...originals, ordinary]);
  handlers = runtime(true, true, true);
  generated.length = 0;
  const cases: [NonNullable<typeof override.purpose>, string][] = [
    ["request_home_alert", "Please create an alert for this"], ["request_home_alert", "create an alert for this"],
    ["request_home_alert", "Could you arrange notifications for it please?"], ["request_home_alert", "Keep me posted"],
    ["resume_home", "Back to my accommodation search"], ["resume_home", "Back to that place I asked about"],
    ["request_reminder", "Nudge me about it later"], ["unclear_action", "Sort it out for me"],
    ["unclear_action", "Move that to another day"],
  ];
  const answers = [];
  for (const [hint, words] of cases) {
    purpose = hint;
    answers.push(await send(fresh(), words));
  }
  assert.equal(calls, cases.length);
  assert.deepEqual(generated, []);
  for (const answer of answers) assert.match(answer, /Which home search|Nothing was saved/i);
  for (const enabled of [true, false]) {
    handlers = runtime(true, enabled, true);
    override = enabled ? { needsClarification: true, clarificationQuestion: "Which activity?" } : {};
    purpose = undefined;
    const baseline = await send(fresh(), "Nudge me about it later");
    purpose = "request_reminder";
    assert.equal(await send(fresh(), "Nudge me about it later"), baseline);
  }
  override = {};
  for (const enabled of [true, false]) {
    handlers = runtime(enabled, true, true);
    for (purpose of ["answer", undefined] as const) {
      for (draft of ["I can notify you when it drops.", "I’ll remind you tomorrow, okay?", "Your search is now being monitored.", "I’ll gladly notify you.", "I’ll keep checking for you.", "I’ve saved your search.", "Sure, I will set that up for you.", "I’ll monitor the listings and notify you.", "I’ll check back with you tomorrow."]) {
        generated.length = 0;
        const before = calls;
        const result = await send(fresh(), "Keep me posted");
        assert.match(result, /nothing was scheduled/i);
        assert.doesNotMatch(result, /my activity/i);
        assert.deepEqual(generated, [enabled ? "assist" : "converse"]);
        assert.equal(calls, before + 1);
      }
    }
    for (draft of ["We are tracking nothing for you.", "Reminders are set from the Tasks menu.", "The courier says you’ll be notified.", "You can keep checking the listings.", "You can set a reminder on your phone.", "Would you like to monitor it?", "She said “I’ll check back tomorrow.”"]) {
      assert.equal(await send(fresh(), "What would you suggest?"), draft);
    }
  }
  draft = "General guidance.";
  const question = "I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.";
  const ask = "Could you arrange notifications for it please?";
  const back = "Back to my accommodation search";
  const snapshot = () => db.query("SELECT * FROM homes_search_subscriptions ORDER BY id");
  for (const enabled of [true, false]) {
    handlers = runtime(enabled, true, true);
    const phone = enabled ? "+2348019700081" : "+2348019700082";
    purpose = undefined;
    await send(phone, question);
    const before = await snapshot();
    generated.length = 0;
    purpose = "request_home_alert";
    assert.match(await send(phone, ask, "text", true), /Karsana.*Notify me/is);
    assert.ok(buttons.some(b => b.title === "Notify me"));
    assert.deepEqual(generated, []);
    assert.deepEqual(await snapshot(), before);
    purpose = "answer";
    await send(phone, "How do notification settings work?");
    assert.deepEqual(generated, [enabled ? "assist" : "converse"]);
    generated.length = 0;
    purpose = "request_home_alert";
    assert.doesNotMatch(await send(phone, ask), /Karsana/);
    purpose = "resume_home";
    assert.match(await send(phone, back), /Karsana/);
    purpose = "request_home_alert";
    assert.match(await send(phone, ask), /Karsana.*Notify me/is);
    assert.doesNotMatch(await send("+2348019700089", ask), /Karsana/);
    // A matching phone alone never substitutes for a valid reference.
    for (const change of ["remove", "actorUserId", "routeId", "tenantId", "chatSessionId", "expiresAt"]) {
      const session = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM chat_sessions WHERE phone_number=$1", [phone]);
      const metadata = JSON.parse(session!.metadata_json);
      assert.ok(metadata.commerceState.focus);
      if (change === "remove") delete metadata.commerceState.focus;
      else metadata.commerceState.focus[change] = change === "expiresAt" ? new Date().toISOString() : "different";
      await db.execute("UPDATE chat_sessions SET metadata_json=$1 WHERE phone_number=$2", [JSON.stringify(metadata), phone]);
      assert.match(await send(phone, ask), /which home search/i, change);
      purpose = "resume_home";
      assert.match(await send(phone, back), /Karsana/);
      purpose = "request_home_alert";
    }
    await db.execute("UPDATE homes_search_subscriptions SET version=version+1 WHERE participant_id IN (SELECT id FROM homes_participants WHERE canonical_phone=$1)", [phone]);
    assert.doesNotMatch(await send(phone, ask), /Karsana/);
    for (purpose of ["request_reminder", "unclear_action"] as const)
      assert.match(await send(phone, "Arrange that for later"), /nothing.*saved/i);
    assert.deepEqual(generated, []);
  }
  // “Let’s come back to this apartment search later” leaves the search as it is. The planner reads the meaning, not the words.
  for (const enabled of [true, false]) {
    handlers = runtime(enabled, true, true);
    const leaver = enabled ? "+2348019700071" : "+2348019700072";
    purpose = undefined;
    await send(leaver, question);
    const before = await snapshot();
    generated.length = 0;
    purpose = "leave_home";
    for (const [words, act] of [["Let’s come back to this apartment search later", "chat"], ["Abeg make we leave the house matter for now", "none"],
      ["I’m tired of flats today, another time", "closing"]] as const) {
      override = { conversationalAct: act };
      assert.equal(await send(leaver, words, "text", true), "Okay, we can come back to it later. Your search is still saved: one-bedroom apartment in Karsana, up to ₦3,000,000 a year, preferably an estate. Ask “Any updates on the apartment?” to check again.");
      assert.deepEqual(buttons, []);
    }
    override = {};
    assert.deepEqual(generated, []);
    assert.deepEqual(await snapshot(), before);
    purpose = undefined;
    assert.match(await send(leaver, "Any updates on the apartment?"), /Karsana/);
    // While Neo asks about another home, the saved one may not be the one they mean, and the question stays open.
    assert.match(await send(leaver, "I need an apartment"), /rent, buy/i);
    purpose = "leave_home";
    assert.equal(await send(leaver, "Let’s come back to this later"), "Okay, we can come back to it later. Nothing changed.");
    assert.deepEqual(await snapshot(), before);
    purpose = undefined;
    assert.match(await send(leaver, "Rent"), /area, number of bedrooms and yearly rent.*Karsana search is unchanged/);
    // Someone without a search learns nothing about anyone else’s.
    purpose = "leave_home";
    assert.equal(await send(enabled ? "+2348019700073" : "+2348019700074", "Let’s leave the flat for now"), "Okay, we can come back to it later. Nothing changed.");
  }
  const phone = "+2348019700081";
  purpose = "resume_home";
  assert.match(await send(phone, back), /Karsana/);
  const saved = await db.queryOne<{id:string}>(`SELECT s.id FROM homes_search_subscriptions s
    JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
  assert.ok(saved);
  await db.execute(`INSERT INTO homes_search_subscriptions(id,tenant_id,participant_id,conversation_identity,source_route_id,
    source_event_id,status,apartment_type,area_label,created_at,updated_at,commerce_watch_step)
    SELECT $1,tenant_id,participant_id,conversation_identity,source_route_id,$1,'paused',apartment_type,area_label,created_at,updated_at,'watching'
    FROM homes_search_subscriptions WHERE id=$2`, [randomUUID(), saved.id]);
  purpose = "request_home_alert";
  assert.match(await send(phone, "Please create an alert for this."), /which home search/i);
  assert.match(await send(phone, ask), /which home search/i);
  purpose = "resume_home";
  assert.match(await send(phone, back), /which home search/i);
  assert.deepEqual(await db.query("SELECT id FROM neo_tasks"), []);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR status='active'"), []);
  const unavailable = "+2348019700033";
  const rental = "I’m looking for a one-bedroom apartment in Karsana, preferably in an estate. My budget is ₦3 million per year.";
  await send(unavailable, rental);
  purpose = "request_home_alert";
  assert.match(await send(unavailable, ask), /alerts are unavailable/i);
  assert.equal(buttons.length, 0);
  assert.deepEqual(generated, []);
  // A generic follow-up must not silently cross topics. Return to Homes explicitly first.
  handlers = runtime(true, true, true);
  for (const customer of [unavailable, "+2348019700092", "+2348019700093"]) {
    purpose = undefined;
    if (customer !== unavailable) await send(customer, rental);
    const details = /one-bedroom apartment in Karsana, up to ₦3,000,000 a year, preferably in an estate/i;
    const alert = "Please create an alert for this.";
    if (customer !== "+2348019700093") {
      await send(customer, "My purchases");
      purpose = "request_home_alert";
      assert.match(await send(customer, alert), /which home search/i);
      purpose = "resume_home";
      assert.match(await send(customer, back), details);
    }
    generated.length = 0;
    t.mock.timers.tick((customer === unavailable ? 173 : 307) * 60_000);
    purpose = undefined;
    const checked = await send(customer, "Can you check again?");
    assert.match(checked, details);
    t.diagnostic(checked);
    const result = await send(customer, alert, "text", true);
    t.diagnostic(result);
    assert.deepEqual(generated, []);
    assert.match(result, details);
    assert.match(result, /alerts are off/i);
    if (customer === unavailable) {
      assert.match(result, /unavailable.*manually/i);
      assert.ok(!buttons.some(b => b.title === "Notify me"));
    } else {
      assert.match(result, /move in.*confirm/i);
      assert.ok(buttons.some(b => b.title === "Flexible"));
    }
  }
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR status='active'"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
  handlers = runtime(true);
  failure = true;
  await send("+2348019700083", "How do I change settings?");
  assert.deepEqual(generated, ["assist"]);
  // The same sentence wherever the home search stands. Fixed rules cannot tell it from a request, so the planner is asked first.
  const later = "Let’s come back to this apartment search later";
  const nothing = "Okay, we can come back to it later. Nothing changed.";
  const savedSearch = "Okay, we can come back to it later. Your search is still saved: one-bedroom apartment in Karsana, up to ₦3,000,000 a year, preferably an estate.";
  const tell = async (phone: string, words: string, hint?: typeof purpose) => { purpose = hint; return send(phone, words); };
  handlers = runtime(true, true, true);
  generated.length = 0;
  const asking = "+2348019700061";
  assert.match(await tell(asking, "I need a two bedroom apartment in Lugbe"), /yearly rent limit/);
  for (const hint of [undefined, "answer", "resume_home"] as const) assert.match(await tell(asking, later, hint), /yearly rent limit/, String(hint));
  assert.equal(await tell(asking, later, "leave_home"), nothing);
  assert.match(await tell(asking, "two bedroom apartment, 500k per annum"), /Lugbe, up to ₦500,000/);
  const steps = "+2348019700062";
  let started = calls;
  await tell(steps, question);
  assert.equal(calls, started, "a complete request needs no planner");
  for (const words of ["I need to think about the apartment, let’s come back to it later", "I want to pause looking for an apartment for now", "Let’s leave the apartment I’m looking for till next week"]) {
    const questions = await db.query("SELECT id FROM platform_pending_confirmations");
    started = calls;
    assert.equal(await tell(steps, words, "leave_home"), savedSearch + " Ask “Any updates on the apartment?” to check again.", words);
    assert.equal(calls, started + 1);
    assert.deepEqual(buttons, []);
    assert.deepEqual(await db.query("SELECT id FROM platform_pending_confirmations"), questions);
  }
  assert.match(await tell(steps, "I need an apartment", "answer"), /rent, buy/i);
  t.mock.timers.tick(16 * 60_000);
  override = { intent: "buyer_discovery", extractedEntities: { productQuery: "apartment" } };
  assert.match(await tell(steps, "I need an apartment", "leave_home"), /rent, buy/i);
  override = {};
  t.mock.timers.tick(16 * 60_000);
  for (const words of ["Pause apartment alerts", "Any updates on the apartment?", "Change the apartment area to Jabi"]) {
    started = calls;
    assert.doesNotMatch(await tell(steps, words, "leave_home"), /come back to it later/, words);
    assert.equal(calls, started, words);
  }
  // Neo asked whether another home replaces the saved one. Neither is named, and the question stays open.
  const replacing = "+2348019700063";
  await tell(replacing, question);
  await tell(replacing, "I’m looking for a two bedroom apartment in Lugbe, 2m per year");
  const tap = buttons.find(b => b.title === "Replace search")!.id;
  assert.equal(await tell(replacing, later, "leave_home"), nothing);
  purpose = undefined;
  assert.match(await send(replacing, tap, "interactive"), /Lugbe/);
  // “Any updates on the apartment?” is suggested only where it checks the listings.
  const moving = "+2348019700064";
  await tell(moving, question);
  await tell(moving, "Edit search");
  assert.equal(await tell(moving, later, "leave_home"), savedSearch);
  // The edit question is closed too: a later mention of an apartment is ordinary talk, and the search can still be edited.
  assert.equal(await tell(moving, "I saw a nice apartment near my office", "answer"), draft);
  generated.length = 0;
  assert.match(await tell(moving, "Change the apartment area to Jabi"), /Jabi/);
  const watching = "+2348019700065";
  await tell(watching, question);
  await tell(watching, "Notify me");
  assert.equal(await tell(watching, later, "leave_home"), savedSearch);
  await tell(watching, "Flexible");
  assert.equal(await tell(watching, later, "leave_home"), savedSearch);
  await tell(watching, "Allow alerts");
  const watched = () => db.query("SELECT s.* FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [watching]);
  const active = await watched();
  assert.equal(active[0]!.status, "active");
  assert.equal(await tell(watching, later, "leave_home"), savedSearch + " Alerts are still on. Send “Pause apartment alerts” to stop them. Ask “Any updates on the apartment?” to check again.");
  assert.deepEqual(await watched(), active);
  assert.match(await tell(watching, "Pause apartment alerts"), /paused/i);
  assert.equal(await tell(watching, later, "leave_home"), savedSearch + " Ask “Any updates on the apartment?” to check again.");
  assert.deepEqual(generated, []);
  // A planner that fails leaves the home answer as it was.
  failure = true;
  handlers = runtime(true);
  assert.match(await tell(asking, "I need a two bedroom apartment in Lugbe"), /yearly rent limit/);
  assert.match(await tell(asking, later, "leave_home"), /yearly rent limit/);
  failure = false;
  // The planner is told what this person has open, from their own records, and nothing about anyone else.
  handlers = runtime(true, true, true);
  const opened = async (phone: string) => {
    const before = calls;
    openItems = [{ id: "not read", kind: "", label: "" }];
    await tell(phone, "What would you suggest?", "answer");
    assert.equal(calls, before + 1, "the planner read this message");
    return openItems;
  };
  const karsana = { id: "saved_home", kind: "home_search", label: "saved search: one-bedroom apartment in Karsana, up to ₦3,000,000 a year, alerts off" };
  const open = "+2348019700051";
  assert.deepEqual(await opened(open), []);
  await tell(open, question);
  assert.deepEqual(await opened(open), [karsana]);
  assert.deepEqual(await opened("+2348019700052"), []);
  await tell(open, "I’m looking for a two bedroom apartment in Lugbe, 2m per year");
  const [kept, asked, ...rest] = await opened(open);
  assert.deepEqual([kept, rest], [karsana, []]);
  assert.match(asked!.waitingFor!, /Lugbe/);
  assert.doesNotMatch(JSON.stringify(openItems), /[0-9a-f]{8}-[0-9a-f]{4}|2348019700051/);
  const dated = "+2348019700053";
  await tell(dated, question);
  await tell(dated, "Notify me");
  assert.deepEqual(await opened(dated), [{ ...karsana, waitingFor: "a move-in date, or that it is flexible" }]);
  assert.deepEqual(await opened(watching), [{ ...karsana, label: karsana.label.replace("alerts off", "alerts paused") }]);
  const records = JSON.stringify(await db.query("SELECT * FROM conversation_replay_envelopes"));
  assert.match(records, /plannerInput/);
  assert.doesNotMatch(records, /saved_home|openItems/);
});
