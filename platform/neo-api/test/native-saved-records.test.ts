import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { createNativeConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { loadSavedRecords } from "../../../whatsapp/neo-commerce/src/saved-record-turn";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";

const offered = capabilitiesForTurn({ commerceEnabled: true, privateTurns: true, homes: true });
const records = [
  { id: "record_1", kind: "home_search" as const, label: "2 bedroom in Lekki", state: "saved search, no active alerts" },
  { id: "reminders", kind: "reminder" as const, label: "a reminder" },
];

function fakeModel(t: test.TestContext, decide: (request: any) => [string, unknown?], route: (request: any) => unknown = () => ({})) {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    asked.push(request.tools ? "decision" : request.text.format.name);
    if (!request.tools) return Response.json({ output_text: JSON.stringify(route(request)) });
    const [name, args = {}] = decide(request);
    return Response.json({ output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] });
  });
  return asked;
}
const native = () => createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
const input = { messageType: "text" as const, body: "any luck with the Lekki place", offered, savedRecords: records };
const pick = (record: string, operation: string, words = "") => ["use_saved_record", { record, words, operation }] as [string, unknown];

test("Native picks a saved record in one request and never accepts one it was not shown", async t => {
  const planner = native();
  let call: [string, unknown?] = pick("home search: 2 bedroom in Lekki", "show");
  const asked = fakeModel(t, () => call);
  const plan = await planner.plan(input);
  assert.deepEqual(plan.savedRecord, { operation: "show", kind: "home_search", id: "record_1" });
  assert.equal(plan.intent, "unknown");
  assert.equal(plan.action, "none");
  assert.equal(plan.needsClarification, false);
  assert.equal(plan.confirmationProvided, false);
  assert.equal(plan.plannerTurn?.last, "home search: 2 bedroom in Lekki");
  assert.deepEqual(asked, ["decision"]);

  call = pick("a reminder", "complete", "the medicine");
  assert.deepEqual((await planner.plan(input)).savedRecord, { operation: "complete", kind: "reminder", words: "medicine" });
  call = pick("the one just discussed", "pause");
  assert.deepEqual((await planner.plan({ ...input, lastRecord: "a reminder" })).savedRecord, { operation: "pause", kind: "reminder", focus: true });
  // “That one” is the record the request named, and one no longer listed is not swapped for another.
  assert.deepEqual((await planner.plan({ ...input, lastRecord: "home search: 2 bedroom in Lekki" })).savedRecord,
    { operation: "pause", kind: "home_search", id: "record_1" });
  const renamed = await planner.plan({ ...input, lastRecord: "home search: Ikoyi" });
  assert.equal(renamed.savedRecord, undefined);
  assert.equal(renamed.needsClarification, true);

  for (call of [pick("home search: Ajah", "show"), pick("the one just discussed", "show"), pick("a reminder", "delete"),
    ["track_order"] as [string]]) {
    await assert.rejects(async () => planner.plan({ ...input, offered: offered.filter(id => id !== "orders") }), /Invalid Native choice/);
  }
});

test("Native asks in its own words when it cannot tell which record", async t => {
  let call: [string, unknown?] = pick("not clear which", "show");
  fakeModel(t, () => call);
  for (const next of [call, ["ask_which", { question: "Do you mean the 2 bedroom in Lekki?" }] as [string, unknown]]) {
    call = next;
    const plan = await native().plan(input);
    assert.equal(plan.needsClarification, true);
    assert.equal(plan.clarificationQuestion, "Which one do you mean?");
    assert.equal(plan.savedRecord, undefined);
  }
});

test("Native reads a home change once more for its details, without changing the decision", async t => {
  const common = { confidence: 0.9, language: "en-NG", clarificationQuestion: "", purpose: "stop_home", openItem: "saved_home" };
  let location = "Yaba";
  const asked = fakeModel(t, () => pick("home search: 2 bedroom in Lekki", "revise"), () => ({ understood: false, decision: { name: "homes",
    args: { ...common, extractedEntities: { productQuery: "", productId: "", colour: "", size: "", quantity: 0, location, deliveryTiming: "",
      minimumPriceNaira: 0, maximumPriceNaira: 0, orderReference: "", otherWishes: "", saveHome: "", requestedVariants: [] } } } }));
  const changed = await native().plan(input);
  assert.equal(changed.purpose, "change_home");
  assert.equal(changed.extractedEntities?.location, "Yaba");
  assert.equal(changed.needsClarification, false);
  assert.equal(changed.savedRecord, undefined);
  location = "";
  // With no new detail the card opens instead, and its own buttons ask.
  assert.equal((await native().plan(input)).savedRecord?.id, "record_1");
  assert.deepEqual(asked, ["decision", "neo_native_route", "decision", "neo_native_route"]);
  // The first decision has no tool that starts a home search, so the full request reads a message that may want one.
  asked.length = 0;
  await native().plan({ ...input, body: "I need a flat in Yaba for my sister" });
  await native().plan({ ...input, savedRecords: [], lastRecord: undefined, body: "I need a flat in Yaba" });
  // Any other message goes to the first decision, which refuses a record it was not shown.
  await assert.rejects(async () => native().plan({ ...input, savedRecords: [], lastRecord: undefined, body: "How you dey" }));
  assert.deepEqual(asked.slice(0, 3), ["neo_native_route", "neo_native_route", "decision"]);
});

test("a change the safety rules read differently opens no record", async t => {
  fakeModel(t, () => pick("home search: 2 bedroom in Lekki", "show"));
  for (const body of ["Delete my data"]) {
    const plan = await native().plan({ ...input, body });
    assert.equal(plan.savedRecord, undefined, body);
  }
  const off = await Promise.resolve(native().plan({ ...input, offered: offered.filter(id => id !== "activities") })).catch(() => undefined);
  assert.equal(off?.savedRecord, undefined);
});

test("the two requests add their usage, and a failed second one keeps the decision", async t => {
  let fail = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)), usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
    if (request.tools) return Response.json({ usage, output: [{ type: "function_call", name: "use_saved_record",
      arguments: JSON.stringify({ record: "home search: 2 bedroom in Lekki", words: "", operation: "revise" }) }] });
    if (fail) return new Response("no", { status: 500 });
    return Response.json({ usage, output_text: JSON.stringify({ understood: false, decision: { name: "homes", args: { confidence: 0.9,
      language: "en-NG", clarificationQuestion: "", purpose: "stop_home", openItem: "saved_home", extractedEntities: { productQuery: "",
        productId: "", colour: "", size: "", quantity: 0, location: "Yaba", deliveryTiming: "", minimumPriceNaira: 0,
        maximumPriceNaira: 0, orderReference: "", otherWishes: "", saveHome: "", requestedVariants: [] } } } }) });
  });
  const both = await native().plan(input);
  assert.match(JSON.stringify(both.providerUsage), /220/);
  fail = true;
  const kept = await native().plan(input);
  assert.equal(kept.savedRecord?.id, "record_1");
  assert.match(JSON.stringify(kept.providerUsage), /110/);
});

test("a record read that fails leaves the turn without records", async t => {
  t.mock.method(console, "warn", () => {});
  const broken = () => { throw new Error("database unavailable"); };
  const db = { transaction: broken, query: broken, queryOne: broken, execute: broken } as unknown as AppDatabase;
  assert.equal(await loadSavedRecords(db, { context: {} as never, chatSessionId: "s", now: new Date().toISOString() }, ["reminder"]), undefined);
});

test("signed Native turns open the sender's own records without changing them", async t => {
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
  const planner = createNativeConversationPlanner({ apiKey: "test", baseUrl: "https://model.invalid", maximumAttempts: 1 });
  let want: { kind: string; operation: string; words?: string } | undefined;
  const seen: string[] = [], sessions: string[] = [];
  fakeModel(t, request => {
    const text = request.input[1].content as string;
    seen.push(text);
    const listed: string[] = request.tools[0].name === "use_saved_record" ? request.tools[0].parameters.properties.record.enum : [];
    if (want?.kind === "OVERVIEW") return ["show_saved", { what: want.operation === "show" ? "everything" : "reminders" }];
    const record = want && listed.find(value => value.startsWith(want!.kind));
    sessions.push(JSON.stringify(request));
    return record ? pick(record, want!.operation, want!.words) : ["talk"];
  }, request => ({ understood: true, decision: JSON.stringify(request.input).includes("looking for a two bedroom flat in Lekki")
    ? { name: "homes", args: { confidence: 0.99, clarificationQuestion: "", language: "en-NG", purpose: "start_home", openItem: "", extractedEntities: { productQuery: "",
      productId: "", colour: "", size: "two bedroom flat", quantity: 0, location: "Lekki", deliveryTiming: "", minimumPriceNaira: 0, maximumPriceNaira: 900_000,
      orderReference: "", otherWishes: "", saveHome: "", requestedVariants: [] } } }
    : { name: "conversation", args: { confidence: 0.99, clarificationQuestion: "", language: "en-NG", purpose: "answer", conversationalAct: "chat" } } }));
  const replies: string[] = [];
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push([message.body ?? message.interactive?.body ?? "", JSON.stringify(message.interactive ?? {})].join(" "));
      return { providerMessageId: randomUUID() };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: planner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled: true,
    homesBrowseTenantId: "neo-homes", savedRequestsEnabled: true,
  });
  const phone = "+2348019700093";
  async function send(body: string, from = phone, extra: Record<string, unknown> = {}) {
    t.mock.timers.tick(1000);
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: from,
      messageType: "text", body, ...extra, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(route),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    await runDurableWorkerOnce(db, { inbox: handlers.inbox, outbox: async () => {} }, { now: new Date().toISOString() });
    assert.ok(await db.queryOne("SELECT 1 FROM inbox_events WHERE id=$1 AND status='completed'", [receipt.event.id]));
    t.diagnostic(body + " => " + replies.join(" "));
    return replies.join(" ");
  }
  const states = async () => ({
    homes: await db.query("SELECT status, version, notification_consent FROM homes_search_subscriptions ORDER BY id"),
    requests: await db.query("SELECT state, version FROM neo_demand_requests ORDER BY id"),
    reminders: await [await db.query("SELECT * FROM neo_reminders ORDER BY task_id"), await db.query("SELECT * FROM neo_tasks ORDER BY id")],
  });

  // A first message, before there is any session, can ask what Neo keeps.
  for (const [number, operation, body] of [["+2348019700095", "show", "what are you keeping for me"], ["+2348019700096", "continue", "list my reminders please"]]) {
    want = { kind: "OVERVIEW", operation: operation! };
    assert.match(await send(body!, number), /keeping|for you|reminder|saved/i);
  }
  want = undefined;

  assert.match(await send("I’m looking for a two bedroom flat in Lekki. My budget is 900k per year."), /Lekki/);
  assert.match(await send("Remind me in 30 minutes to take the medicine"), /Confirm reminder/);
  assert.match(await send("Confirm reminder"), /Reminder saved/);
  assert.match(await send("Save request: a blue kettle under ₦20,000"), /kettle/i);
  // An unfinished draft reads typed words as its own details until its prompt lapses.
  t.mock.timers.tick(2 * 60 * 60_000);
  const before = await states();
  assert.equal((before.reminders[0] as unknown[]).length, 1);

  want = { kind: "request to find an item", operation: "show" };
  assert.match(await send("any luck with the kettle"), /kettle.*Status: draft.*Cancel request/is);
  const kept = seen.at(-1)!.split("Neo already keeps:")[1]!.split("\n\n")[0]!;
  assert.match(kept, /- a reminder \(/);
  assert.doesNotMatch(kept, /medicine|[0-9a-f]{8}-[0-9a-f]{4}/);

  want = { kind: "OVERVIEW", operation: "show" };
  assert.match(await send("what are you keeping for me"), /Saved requests \(1\).*kettle/is);
  want = { kind: "OVERVIEW", operation: "continue" };
  assert.match(await send("list my reminders"), /Your reminders.*medicine/is);
  // A word that matches no reminder lists them to choose from.
  want = { kind: "a reminder", operation: "revise", words: "dentist" };
  assert.match(await send("move the dentist one"), /medicine/);

  want = { kind: "a reminder", operation: "complete", words: "medicine" };
  assert.match(await send("I don take the medicine"), /take the medicine.*Done/is);
  assert.match(seen.at(-1)!, /Just discussed: a reminder/);
  assert.match(seen.at(-1)!, /Earlier messages:[\s\S]*- any luck with the kettle \(use_saved_record: show request to find an item: /);

  want = { kind: "home search", operation: "cancel" };
  assert.match(await send("back to that place"), /home search is for a .*Lekki.*Check now/is);
  // “That one” is the record last opened, and an idle spell keeps it.
  t.mock.timers.tick(2 * 60 * 60_000);
  want = undefined;
  await send("which river is the longest in Africa");
  assert.match(seen.at(-1)!, /Just discussed: home search: /);
  assert.deepEqual(await states(), before);

  // A forwarded message is given no records, and neither is anyone else.
  await send("any luck with the kettle", phone, { forwarded: true });
  assert.doesNotMatch(seen.at(-1)!, /blue kettle|a reminder \(|Just discussed|Earlier messages/);
  const other = "+2348019700094";
  await send("hello", other);
  want = { kind: "request to find an item", operation: "show" };
  assert.doesNotMatch(await send("any luck with the kettle", other), /Status: draft/);
  assert.doesNotMatch(seen.at(-1)!, /kettle under|a reminder \(|2 bedroom|Just discussed/);

  // The reminder's own card changes its version, and “that one” still finds it.
  assert.match(await send("Remind me every day at 8pm to call the bank"), /Confirm reminder/);
  want = { kind: "a reminder", operation: "show", words: "bank" };
  assert.match(await send("and the other one"), /isn’t saved yet/);
  assert.match(await send("Confirm reminder"), /Reminder saved/);
  want = { kind: "a reminder", operation: "show", words: "bank" };
  assert.match(await send("the bank one"), /call the bank/i);
  assert.match(await send("Pause reminder"), /call the bank · paused/i);
  want = { kind: "the one just discussed", operation: "show" };
  assert.match(await send("that one again"), /^Your reminders.*call the bank · paused/is);

  // Neo’s own list and choice show a reminder too, so “that one” never opens an earlier one.
  want = { kind: "a reminder", operation: "show", words: "bank" };
  await send("the bank one");
  await send("Show my reminders");
  await send("Reminder 2");
  want = { kind: "the one just discussed", operation: "cancel" };
  assert.match(await send("cancel that one"), /^Your reminders/);

  // Once a reminder is done, “that one” lists reminders instead of opening another.
  want = { kind: "a reminder", operation: "show", words: "medicine" };
  const done = /"id":"([^"]+)","title":"Done"/.exec(await send("the medicine one"))![1]!;
  assert.match(await send("Done", phone, { messageType: "interactive", body: done }), /take the medicine.*(?:done|completed)/is);
  want = { kind: "the one just discussed", operation: "cancel" };
  assert.match(await send("cancel that one"), /^Your reminders/);

  await send("FORWARDED words about a house", phone, { forwarded: true });
  want = undefined;
  await send("hello again");
  assert.doesNotMatch(seen.at(-1)!, /FORWARDED/);
  assert.match(seen.at(-1)!, /Earlier messages:/);

  // The answer to Neo’s question is read by the decision again, so it can open the record.
  want = { kind: "not clear which", operation: "show" };
  assert.match(await send("open that request"), /not sure what you mean|Which one do you mean/);
  want = { kind: "request to find an item", operation: "show" };
  assert.match(await send("the kettle one"), /kettle.*Status: draft/is);

  // A half-written reminder is not replaced by a card.
  assert.match(await send("Remind me to buy bread"), /time|when/i);
  want = { kind: "a reminder", operation: "show", words: "bank" };
  assert.match(await send("the bank one"), /isn’t saved yet/);
  await send("Cancel");

  // A day later the choices are still remembered; after three they are not.
  t.mock.timers.tick(24 * 60 * 60_000);
  want = undefined;
  await send("which river is the longest in Africa", phone);
  assert.match(seen.at(-1)!, /Earlier messages:/);
  t.mock.timers.tick(4 * 24 * 60 * 60_000);
  await send("and the second longest");
  assert.doesNotMatch(seen.at(-1)!, /Earlier messages:|Just discussed/);

  assert.match(JSON.stringify(await db.query("SELECT * FROM chat_sessions")), /turnContinuity/);
  const replay = await db.query<{ row: string }>("SELECT row_to_json(e)::text AS row FROM conversation_replay_envelopes e");
  assert.doesNotMatch(sessions.join(), /turnContinuity|plannerTurns|actorUserId/);
  assert.deepEqual(/.{80}(savedRecords|savedRecord\b|plannerTurn|earlierTurns|turnContinuity|record_1\b).{80}/.exec(replay.map(r => r.row).join())?.[0], undefined);
});
