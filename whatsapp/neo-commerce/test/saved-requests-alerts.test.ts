import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { createUser } from "../../../platform/neo-api/src/commerce/commerce";
import { changeDemandRequest, listDemandRequests } from "../../../platform/neo-api/src/neo-core/demand-requests";
import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import {
  applyNotificationCommand, getNotificationPermission, getNotificationPreferences, parseNotificationCommand, setNotificationPurposeConsent,
} from "../../../platform/neo-api/src/shared/notifications/preferences";
import { buyerWant, handleSavedRequestTurn, savedRequestIntent, type SavedRequestReply } from "../src/saved-requests";

/** #959/#976/#515: what a buyer can say in chat to be told about a match, and to stop. */

const TANKE = "I'm looking for a fairly used iPhone 13, 128GB, under ₦370k around Tanke, Ilorin. Let me know when you find one.";
let db: AppDatabase;
let buyer: string;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  buyer = (await createUser(db, { phoneNumber: "+2348097600111", roles: ["buyer"] })).id;
});
after(async () => { await db?.close(); });
beforeEach(async () => {
  await db.execute("TRUNCATE neo_item_matches, neo_demand_reviews, neo_demand_requests, neo_demand_request_sources");
  for (const table of ["neo_notification_preferences", "neo_notification_permissions"]) {
    await db.execute(`DELETE FROM ${table} WHERE participant_id = $1`, [buyer]);
  }
});

type Extra = { controlId?: string; prompt?: string; alertsAvailable?: boolean; offer?: { id: string; query: string; words?: string } };
const say = async (body: string, extra: Extra = {}) => db.transaction((tx) => handleSavedRequestTurn(tx, {
  participantId: buyer, tenantId: "neo", routeBinding: "route", inboundEventId: randomUUID(), body,
  alertsAvailable: true, ...extra,
}));
async function said(body: string, extra: Extra = {}): Promise<SavedRequestReply> {
  const result = await say(body, extra);
  assert.ok(result, `not handled: ${body}`);
  return result;
}
function id(reply: SavedRequestReply, title: string) {
  const found = reply.controls.find((item) => item.title === title);
  assert.ok(found, `no “${title}” in ${JSON.stringify(reply)}`);
  return found.id;
}
const tap = (reply: SavedRequestReply, title: string, extra: Extra = {}) => said(id(reply, title), { ...extra, controlId: id(reply, title) });
const only = async () => (await listDemandRequests(db, buyer))[0]!;
const consent = async () => (await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))?.granted ?? false;

async function saved() {
  const asked = await said(TANKE);
  const review = await said("Tanke only", { prompt: asked.prompt });
  return tap(review, "Confirm");
}
async function on() {
  return tap(await tap(await saved(), "Tell me at once"), "Turn on alerts");
}

test("the Tanke sentence becomes a private draft with its own words, and asks for what it cannot assume", async () => {
  const reply = await said(TANKE);
  assert.match(reply.replyText, /iPhone 13, 128GB, used, below ₦370,000/);
  assert.match(reply.replyText, /not saved yet/);
  assert.match(reply.replyText, /Still needed: area/);
  assert.match(reply.replyText, /around Tanke, Ilorin/);
  assert.equal((await only()).state, "draft");
  assert.equal(await consent(), false);
});

test("only a request to be told is claimed; plain searches stay with discovery", () => {
  for (const body of [TANKE, "Looking for a PS5 under ₦400k, notify me when you see one",
    "Please I need a Samsung A14. Alert me if one is listed!", "i am looking for a generator, tell me when you find it"]) {
    assert.equal(savedRequestIntent({ body }), "save", body);
  }
  for (const body of ["I'm looking for an iPhone 13", "find me a PS5 around Tanke", "let me know", "tell me about iPhone 13",
    "I need to know when my order arrives, let me know"]) {
    assert.equal(savedRequestIntent({ body }), undefined, body);
  }
});

test("saving turns nothing on; alerts need their own disclosure and tap", async () => {
  const done = await saved();
  assert.match(done.replyText, /Saved privately/);
  assert.match(done.replyText, /off until you turn them on/);
  assert.equal(await consent(), false);
  const disclosure = await tap(done, "Tell me at once");
  assert.match(disclosure.replyText, /WhatsApp/);
  assert.match(disclosure.replyText, /STOP/);
  assert.equal(await consent(), false);
  assert.equal((await only()).requirements.notify ?? "none", "none");
  const result = await tap(disclosure, "Turn on alerts");
  assert.match(result.replyText, /Alerts: each match/);
  assert.equal(await consent(), true);
  assert.equal((await only()).requirements.notify, "each_match");
});

test("without a working alert path nothing is offered or promised", async () => {
  const asked = await said(TANKE, { alertsAvailable: false });
  const review = await said("Tanke only", { prompt: asked.prompt, alertsAvailable: false });
  const done = await tap(review, "Confirm", { alertsAvailable: false });
  assert.match(done.replyText, /not open yet/);
  assert.deepEqual(done.controls, []);
  assert.match((await said("let me know immediately", { alertsAvailable: false })).replyText, /not open yet/);
});

for (const stop of ["STOP", "stop item alerts", "stop promotions"]) {
  test(`${stop} after the disclosure makes its button dead`, async () => {
    const disclosure = await tap(await saved(), "Tell me at once");
    await applyNotificationCommand(db, buyer, parseNotificationCommand(stop)!, new Date().toISOString());
    const late = await tap(disclosure, "Turn on alerts");
    assert.match(late.replyText, /out of date/);
    assert.equal(await consent(), false);
    assert.equal((await only()).requirements.notify ?? "none", "none");
  });
}

test("an opted-out buyer is told how to come back and is not opted in by a tap", async () => {
  const done = await saved();
  await applyNotificationCommand(db, buyer, parseNotificationCommand("STOP")!, new Date().toISOString());
  const reply = await tap(done, "Tell me at once");
  assert.match(reply.replyText, /start alerts/);
  assert.deepEqual(reply.controls, []);
  assert.equal(await consent(), false);
});

test("a daily summary can be asked for in words", async () => {
  await saved();
  const result = await tap(await said("Send me a daily summary."), "Turn on alerts");
  assert.match(result.replyText, /Alerts: daily summary/);
});

test("a tap on alerts for a changed request does nothing", async () => {
  const done = await saved();
  await said("Change my budget to ₦400k").then((change) => tap(change, "Confirm"));
  assert.match((await tap(done, "Tell me at once")).replyText, /out of date/);
  assert.equal(await consent(), false);
});

test("pause, resume and quiet hours change only what was said", async () => {
  await on();
  assert.match((await said("Pause my alerts.")).replyText, /paused/i);
  assert.ok((await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))!.pausedUntil);
  assert.match((await said("resume my alerts")).replyText, /back on/);
  assert.equal((await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))!.pausedUntil ?? null, null);
  assert.match((await said("Don't message me after 8pm.")).replyText, /20:00/);
  assert.equal((await getNotificationPreferences(db, buyer)).quietFrom, 20 * 60);
  assert.match((await said("don’t message me after 9:30 pm")).replyText, /21:30/);
  assert.equal((await getNotificationPreferences(db, buyer)).quietFrom, 21 * 60 + 30);
});

test("resume does not turn alerts on for someone who never agreed", async () => {
  await saved();
  assert.match((await said("resume my alerts")).replyText, /not on/);
  assert.equal(await consent(), false);
});

test("weekends only is stored, explained without a delivery promise, and can be undone", async () => {
  await on();
  const reply = await said("Only notify me on weekends.");
  assert.match(reply.replyText, /Saturdays and Sundays \(Nigeria time\)/);
  assert.doesNotMatch(reply.replyText, /\bwill (?:send|message|notify)\b|guarantee/i);
  assert.equal((await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))!.weekendsOnly, true);
  assert.match((await said("my requests")).replyText, /weekends only/i);
  assert.match((await said("Notify me any day")).replyText, /any day/i);
  assert.equal((await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))!.weekendsOnly, false);
});

test("a weekend choice before alerts are on is kept and says they are off", async () => {
  await saved();
  const reply = await said("Only notify me on weekends.", { alertsAvailable: false });
  assert.match(reply.replyText, /off/);
  assert.match(reply.replyText, /not open yet/);
  assert.equal(await consent(), false);
  const disclosure = await tap(await said("Let me know immediately."), "Turn on alerts");
  assert.match(disclosure.replyText, /weekends only/i);
});

test("a paused choice is never described as active when choosing or changing frequency", async () => {
  await on();
  await said("Pause my alerts");
  await said("Change my budget to ₦400k").then((change) => tap(change, "Confirm"));
  const disclosure = await said("Send me a daily summary");
  assert.match(disclosure.replyText, /paused/i);
  assert.match(disclosure.replyText, /resume my alerts/);
  const chosen = await tap(disclosure, "Turn on alerts");
  assert.doesNotMatch(chosen.replyText, /Alerts are on/);
  assert.match(chosen.replyText, /paused/i);
  assert.ok((await getNotificationPermission(db, buyer, "purpose", "item_match_alerts"))!.pausedUntil);
  assert.match((await said("my requests")).replyText, /paused/i);
});

test("show, change budget and stop looking work in the buyer's words", async () => {
  await on();
  assert.match((await said("Show me what you're monitoring.")).replyText, /iPhone 13.*\n?.*Status: active/);
  const change = await said("Change my budget to ₦400k.");
  assert.match(change.replyText, /at most ₦400,000/);
  assert.match(change.replyText, /Alerts will be off/);
  await tap(change, "Confirm");
  assert.equal((await only()).requirements.priceCeiling!.amountMinor, 40_000_000);
  const cancel = await said("Stop looking for this.");
  assert.match(cancel.replyText, /^Cancel this request\?/);
  await tap(cancel, "Confirm");
  assert.equal((await only()).state, "cancelled");
});

test("consent given elsewhere still needs the request's own tap", async () => {
  await setNotificationPurposeConsent(db, buyer, "item_match_alerts", true);
  await saved();
  assert.equal((await only()).requirements.notify ?? "none", "none");
});

test("the exact sentence and the plain one give the same clean details, with or without “Save request:”", async () => {
  const details = { product: "iPhone 13", storageGb: 128, condition: "used",
    priceCeiling: { amountMinor: 37_000_000, currency: "NGN", boundary: "below" } };
  const want = buyerWant(TANKE.replace("'", "’"))!;
  assert.deepEqual(want.requirements, details);
  assert.deepEqual([want.around, want.notify, want.unsupported], ["Tanke, Ilorin", true, []]);
  const plain = buyerWant("Find me an iPhone 13, 128GB, below ₦370k around Tanke.")!;
  assert.deepEqual([plain.requirements.product, plain.around, plain.notify], ["iPhone 13", "Tanke", false]);
  assert.equal(buyerWant("How much is delivery?"), undefined);
  for (const body of [`Save request: ${TANKE}`, `Save request ${"for"} ${TANKE}`]) {
    await db.execute("TRUNCATE neo_item_matches, neo_demand_reviews, neo_demand_requests, neo_demand_request_sources");
    const asked = await said(body);
    await tap(await said("Tanke only", { prompt: asked.prompt }), "Confirm");
    assert.deepEqual((await only()).requirements,
      { ...details, location: { area: "Tanke", flexibility: "this_area" }, notify: "none" }, body);
  }
});

test("a condition written after the ask is never dropped", () => {
  assert.equal(savedRequestIntent({ body: "I'm looking for an iPhone 13. Let me know when you find one with a good battery." }), undefined);
});

test("“Tell me when you find one” after a search keeps that search, and asks when there is none", async () => {
  const offer = { id: randomUUID(), query: "iPhone 13 128GB under ₦370,000", words: "find me an iPhone 13, 128GB, under ₦370k" };
  const body = "Tell me when you find one.";
  const result = await say(body, { offer });
  assert.match(result!.replyText, /iPhone 13, 128GB, below ₦370,000/);
  assert.match((await said(body)).replyText, /What should I look for/);
});

test("jobs, scholarships and support asks are not saved as items, and “after 8am” is not a quiet hour", () => {
  for (const body of ["I'm looking for a job, let me know when you find one", "I need a refund, let me know",
    "I need my money back. Tell me when it is available", "Looking for a scholarship, notify me",
    "Don't message me after 8am"]) {
    assert.equal(savedRequestIntent({ body }), undefined, body);
  }
  assert.equal(buyerWant("I want to buy a PS5 around Tanke. Let me know")!.requirements.product, "PS5");
});

for (const stop of ["Stop request alerts", "tap", "pause my alerts"]) {
  test(`“${stop}” makes an already shown Turn on alerts button dead`, async () => {
    if (stop === "tap") await on();
    const done = stop === "tap" ? undefined : await saved();
    if (stop === "tap") await said("Change my budget to ₦400k").then((change) => tap(change, "Confirm"));
    const disclosure = done ? await tap(done, "Tell me at once") : await said("Send me a daily summary");
    const { id: requestId, version } = await only();
    const alertsOff = `saved-request:silence:${requestId}:${version}`;
    await (stop === "tap" ? said(alertsOff, { controlId: alertsOff }) : said(stop));
    assert.match((await tap(disclosure, "Turn on alerts")).replyText, /out of date/);
    assert.equal((await only()).requirements.notify ?? "none", "none");
  });
}

test("a paused buyer is never told alerts are on", async () => {
  await on();
  await said("Pause my alerts");
  await said("Change my budget to ₦400k").then((change) => tap(change, "Confirm"));
  const disclosure = await said("Send me a daily summary");
  assert.match(disclosure.replyText, /paused/i);
  const chosen = await tap(disclosure, "Turn on alerts");
  assert.doesNotMatch(chosen.replyText, /Alerts are on/);
  assert.match(chosen.replyText, /paused/i);
  assert.match((await said("my requests")).replyText, /paused until|alerts are paused/i);
  assert.match((await said("Save request: iPhone 13, 128GB, used, Tanke only, under ₦400,000")).replyText, /alerts are paused/i);
  await said("Save request: PS5, used, Tanke only, under ₦400,000").then((review) => tap(review, "Confirm"));
  const list = (await said("my requests")).replyText;
  assert.doesNotMatch(list, /alerts on/);
  assert.match(list, /alerts are paused/i);
});

test("a turn-on that cannot be applied records no consent", async () => {
  const disclosure = await tap(await saved(), "Tell me at once");
  await db.execute("UPDATE neo_demand_requests SET expires_at = now() - interval '1 minute'");
  assert.match((await tap(disclosure, "Turn on alerts")).replyText, /out of date/);
  assert.equal(await consent(), false);
});

test("order, delivery and payment questions are not saved as items", () => {
  for (const body of ["I'm looking for an update on my order. Let me know when you find it",
    "I'm looking for an update on my order, tell me when you get it", "I'm looking for the status of order 1234. Let me know when you find it",
    "I am looking for my parcel. Alert me when you find it", "I'm looking for a payment confirmation. Tell me when you find one",
    "I need a delivery update, notify me when you have one", "I'm looking for my order. Tell me when it arrives",
    "I need a payment receipt. Notify me"]) {
    assert.equal(savedRequestIntent({ body }), undefined, body);
  }
  for (const [body, product] of [["I need a receipt printer, notify me when you find one", "receipt printer"],
    ["I'm looking for a delivery bag. Let me know when you find one", "delivery bag"]]) {
    assert.equal(buyerWant(body!)!.requirements.product, product);
  }
});

async function two() {
  await saved();
  await said("Save request: PS5, used, Tanke only, under ₦400,000").then((review) => tap(review, "Confirm"));
  const [first, second] = await listDemandRequests(db, buyer);
  return { phone: [first!, second!].find((r) => r.requirements.product === "iPhone 13")!,
    console: [first!, second!].find((r) => r.requirements.product === "PS5")! };
}
const ceilings = async () => (await listDemandRequests(db, buyer))
  .map((r) => `${r.requirements.product}:${r.requirements.priceCeiling!.amountMinor}:${r.state}`).sort();
const pick = (reply: SavedRequestReply, product: string) => {
  const line = reply.replyText.split("\n").find((l) => l.includes(product))!;
  return id(reply, `Change ${line.split(".")[0]}`);
};
const press = (controlId: string) => said(controlId, { controlId });

test("with several requests the new budget is kept through an explicit choice and a confirmation", async () => {
  await two();
  const before = await ceilings();
  const list = await said("Change my budget to ₦450k");
  assert.match(list.replyText, /₦450,000/);
  const review = await press(pick(list, "PS5"));
  assert.match(review.replyText, /PS5.*at most ₦450,000/);
  assert.doesNotMatch(review.replyText, /iPhone/);
  assert.deepEqual(await ceilings(), before);
  await tap(review, "Confirm");
  assert.deepEqual(await ceilings(), ["PS5:45000000:active", "iPhone 13:37000000:active"]);
});

test("discarding, a stale choice, a cancelled request and another buyer change nothing", async () => {
  const { phone } = await two();
  const list = await said("Change my budget to ₦450k");
  await tap(await press(pick(list, "PS5")), "Discard");
  assert.deepEqual(await ceilings(), ["PS5:40000000:active", "iPhone 13:37000000:active"]);
  const other = (await createUser(db, { phoneNumber: "+2348097600222", roles: ["buyer"] })).id;
  const choice = pick(list, "iPhone 13");
  const foreign = await db.transaction((tx) => handleSavedRequestTurn(tx, { participantId: other, tenantId: "neo",
    routeBinding: "route", inboundEventId: randomUUID(), body: choice, controlId: choice }));
  assert.match(foreign!.replyText, /out of date/);
  assert.equal(savedRequestIntent({ body: choice }), "untrusted");
  assert.equal(savedRequestIntent({ body: choice, controlId: choice, forwarded: true }), "untrusted");
  await changeDemandRequest(db, buyer, phone.id, "cancel", phone.version);
  assert.match((await press(choice)).replyText, /out of date/);
  assert.deepEqual(await ceilings(), ["PS5:40000000:active", "iPhone 13:37000000:cancelled"]);
});

test("the amount survives the second page of a long list", async () => {
  await saved();
  for (let i = 1; i <= 9; i += 1) await said(`Save request: Lamp ${i}, used, Tanke only, under ₦10,000`).then((r) => tap(r, "Confirm"));
  const second = await tap(await said("Change my budget to ₦450k"), "More");
  assert.match(second.replyText, /₦450,000/);
  const choice = second.controls.find((c) => c.title.startsWith("Change "))!;
  assert.match((await press(choice.id)).replyText, /at most ₦450,000/);
});
