import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { createUser } from "../../../platform/neo-api/src/commerce/commerce";
import { changeDemandRequest, createDemandRequest, listDemandRequests } from "../../../platform/neo-api/src/neo-core/demand-requests";
import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { handleSavedRequestTurn, parseNaira, parseRequestDetails, searchDetails, savedRequestIntent } from "../src/saved-requests";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const SAVE = "Save request: iPhone 13, 128GB, used, within 5km of Tanke, under ₦370,000";
let db: AppDatabase;
let phones = 0;

before(async () => { db = openTestDatabase(); await runMigrations(db); });
after(async () => { await db?.close(); });
beforeEach(async () => { await db.execute("TRUNCATE neo_item_matches, neo_demand_reviews, neo_demand_requests, neo_demand_request_sources"); });

const person = async () => (await createUser(db, { phoneNumber: `+23480976${String(++phones).padStart(5, "0")}`, roles: ["buyer"], name: "Wanting" })).id;
const send = (participantId: string, turn: { body?: string; controlId?: string; prompt?: string; inboundEventId?: string; routeBinding?: string }) =>
  db.transaction((tx) => handleSavedRequestTurn(tx, { participantId, tenantId: "neo", routeBinding: "route-a", inboundEventId: randomUUID(), now: NOW, ...turn }));
const press = (participantId: string, sent: { controls: { id: string; title: string }[] } | undefined, title: string) => {
  const found = sent?.controls.find((item) => item.title === title);
  assert.ok(found, `no “${title}” control`);
  return send(participantId, { controlId: found.id });
};

test("only explicit commands, scoped controls and open prompts belong to saved requests", () => {
  assert.equal(savedRequestIntent({ body: SAVE }), "save");
  assert.equal(savedRequestIntent({ body: "my requests" }), "list");
  assert.equal(savedRequestIntent({ body: "cancel my request" }), "cancel");
  assert.equal(savedRequestIntent({ body: "stop request alerts" }), "silence");
  for (const body of ["I want an iPhone 13", "stop", "1", "cancel", "save this product"]) assert.equal(savedRequestIntent({ body }), undefined, body);
  for (const forwarded of [false, true]) {
    assert.equal(savedRequestIntent({ body: "saved-request:confirm:0c9d7f1e-3b2a-4c5d-8e6f-1a2b3c4d5e6f", forwarded }), "untrusted");
  }
  assert.equal(savedRequestIntent({ body: SAVE, forwarded: true }), undefined);
  assert.equal(savedRequestIntent({ body: "used", controlId: "Browse categories", prompt: "review-1" }), undefined);
  assert.equal(savedRequestIntent({ body: "used" }), undefined);
  assert.equal(savedRequestIntent({ body: "battery above 85%", prompt: "review-1" }), "details");
});

test("amounts need a unit, boundaries stay distinct and unread conditions are reported", () => {
  assert.deepEqual(["₦370,000", "370k", "1.5m", "NGN 2500.50", "370000 naira"].map(parseNaira), [37_000_000, 37_000_000, 150_000_000, 250_050, 37_000_000]);
  for (const text of ["370", "370000", "₦370,00", "$500", "about 370k"]) assert.equal(parseNaira(text), undefined, text);
  assert.equal(parseRequestDetails("maximum ₦5,000", "detail").requirements.priceCeiling?.boundary, "at_most");
  assert.equal(parseRequestDetails("under ₦5,000", "detail").requirements.priceCeiling?.boundary, "below");
  const parsed = parseRequestDetails("iPhone 13, used, Tanke only, battery above 85%, under 370", "product");
  assert.deepEqual(parsed.unsupported, ["battery above 85%", "under 370"]);
  assert.equal(parsed.requirements.priceCeiling, undefined);
});

test("a want is shown back, saved only on confirmation and listed without any alert", async () => {
  const owner = await person();
  const asked = await send(owner, { body: SAVE, inboundEventId: "inbound-1" });
  assert.match(asked!.replyText, /not saved yet.*\niPhone 13, 128GB, used, within 5km of Tanke, below ₦370,000/);
  assert.match(asked!.replyText, /Alerts: off/);
  assert.equal((await listDemandRequests(db, owner, NOW))[0]!.state, "draft");
  const saved = await press(owner, asked, "Confirm");
  assert.match(saved!.replyText, /^Saved privately\./);
  const [request] = await listDemandRequests(db, owner, NOW);
  assert.deepEqual([request!.state, request!.requirements.notify], ["active", "none"]);
  assert.match((await press(owner, asked, "Confirm"))!.replyText, /out of date/);
  assert.match((await send(owner, { body: SAVE }))!.replyText, /already have this request/);
  for (const table of ["neo_notification_permissions", "neo_notification_intents", "buyer_saved_intents"]) {
    assert.equal((await db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count, 0, table);
  }
});

test("missing details are asked for, never assumed", async () => {
  const owner = await person();
  const first = await send(owner, { body: "Save request: PlayStation 5" });
  assert.match(first!.replyText, /Still needed: condition.*area.*price/s);
  assert.deepEqual(first!.controls.map((item) => item.title), ["Discard"]);
  const full = await send(owner, { body: "any condition; anywhere; no limit", prompt: first!.prompt });
  assert.match(full!.replyText, /PlayStation 5, any condition, anywhere, no price limit/);
  assert.match((await press(owner, full, "Confirm"))!.replyText, /Status: active/);
});

test("an unsupported condition saves no broader request", async () => {
  const owner = await person();
  const refused = await send(owner, { body: `${SAVE}, battery above 85%` });
  assert.match(refused!.replyText, /can’t save these conditions yet: battery above 85%/);
  assert.deepEqual(await listDemandRequests(db, owner, NOW), []);
});

test("edit, pause, resume and cancel act on the shown version and only for the owner on the same route", async () => {
  const owner = await person();
  const saved = await press(owner, await send(owner, { body: SAVE }), "Confirm");
  assert.ok(saved);
  const listed = await send(owner, { body: "my requests" });
  const editing = await send(owner, { body: "my requests" });
  const asked = await press(owner, editing, "Edit");
  const change = await send(owner, { body: "under ₦400,000", prompt: asked!.prompt });
  assert.match(change!.replyText, /Nothing changes until you confirm/);
  const confirmId = change!.controls[0]!.id;
  assert.match((await send(await person(), { controlId: confirmId }))!.replyText, /out of date/);
  assert.match((await send(owner, { controlId: confirmId, routeBinding: "route-b" }))!.replyText, /out of date/);
  assert.match((await press(owner, change, "Confirm"))!.replyText, /below ₦400,000/);
  assert.match((await press(owner, listed, "Pause"))!.replyText, /out of date/);
  const askPause = await press(owner, await send(owner, { body: "my requests" }), "Pause");
  assert.match(askPause!.replyText, /^Pause this request\?\niPhone 13/);
  assert.equal((await listDemandRequests(db, owner, NOW))[0]!.state, "active");
  const paused = await press(owner, askPause, "Confirm");
  const askResume = await press(owner, paused, "Resume");
  assert.match(askResume!.replyText, /^Resume this request\?\niPhone 13/);
  assert.equal((await listDemandRequests(db, owner, NOW))[0]!.state, "paused");
  const resumed = await press(owner, askResume, "Confirm");
  assert.match(resumed!.replyText, /Status: active\. Alerts: off/);
  const ask = await send(owner, { body: "cancel request" });
  assert.match(ask!.replyText, /^Cancel this request\?/);
  assert.equal((await listDemandRequests(db, owner, NOW))[0]!.state, "active");
  assert.match((await press(owner, ask, "Confirm"))!.replyText, /^Cancelled\./);
  assert.match((await send(owner, { body: "my requests" }))!.replyText, /no open saved requests/);
});

test("with two requests, a typed cancel asks which one", async () => {
  const owner = await person();
  await press(owner, await send(owner, { body: SAVE }), "Confirm");
  await press(owner, await send(owner, { body: "Save request: Galaxy S23, used, anywhere, no limit" }), "Confirm");
  const which = await send(owner, { body: "cancel request" });
  assert.match(which!.replyText, /^Which request/);
  assert.equal((await listDemandRequests(db, owner, NOW)).filter((item) => item.state === "active").length, 2);
  await press(owner, await press(owner, which, "Cancel 1"), "Confirm");
  assert.equal((await listDemandRequests(db, owner, NOW)).filter((item) => item.state === "active").length, 1);
});

const states = async (owner: string) => (await listDemandRequests(db, owner, NOW)).map((item) => item.state).sort();

test("marking found and cancelling wait for confirmation, and keeping changes nothing", async () => {
  const owner = await person();
  const saved = await press(owner, await send(owner, { body: SAVE }), "Confirm");
  assert.ok(saved);
  const listed = await send(owner, { body: "my requests" });
  const found = await press(owner, listed, "Mark found");
  assert.match(found!.replyText, /^Mark this request as found\?/);
  assert.match((await press(owner, found, "Keep"))!.replyText, /unchanged/);
  assert.deepEqual(await states(owner), ["active"]);
  assert.match((await press(owner, await press(owner, listed, "Mark found"), "Confirm"))!.replyText, /^Marked found\./);
  assert.deepEqual(await states(owner), ["fulfilled"]);
});

test("a discarded draft frees its slot, so a changed budget saves; Edit then discard keeps the saved request", async () => {
  const owner = await person();
  const first = await send(owner, { body: SAVE });
  assert.match((await press(owner, first, "Discard"))!.replyText, /unsaved draft is gone/);
  assert.match((await send(owner, { body: "my requests" }))!.replyText, /no open saved requests/);

  const again = await send(owner, { body: SAVE.replace("370,000", "400,000") });
  assert.match(again!.replyText, /below ₦400,000/);
  // The same want with another budget, before confirming, updates the draft it shows.
  const changed = await send(owner, { body: SAVE.replace("370,000", "420,000") });
  assert.match(changed!.replyText, /below ₦420,000/);
  assert.match((await press(owner, again, "Confirm"))!.replyText, /out of date/);
  await press(owner, changed, "Confirm");
  assert.match((await send(owner, { body: SAVE }))!.replyText, /already have this request.*₦420,000/s);

  const asked = await press(owner, await send(owner, { body: "my requests" }), "Edit");
  assert.match((await press(owner, asked, "Discard"))!.replyText, /unchanged/);
  const [kept] = (await listDemandRequests(db, owner, NOW)).filter((item) => item.state === "active");
  assert.equal(kept!.requirements.priceCeiling?.amountMinor, 42_000_000);
});

test("an unsupported change withdraws the confirmation and never reaches another review", async () => {
  const owner = await person();
  const saved = await press(owner, await send(owner, { body: SAVE }), "Confirm");
  assert.ok(saved);
  const asked = await press(owner, await send(owner, { body: "my requests" }), "Edit");
  const change = await send(owner, { body: "under ₦400,000", prompt: asked!.prompt });
  const refused = await send(owner, { body: "battery above 85%", prompt: change!.prompt });
  assert.match(refused!.replyText, /can’t save these conditions yet: battery above 85%/);
  assert.deepEqual(refused!.controls.map((item) => item.title), ["Discard"]);
  assert.match((await press(owner, change, "Confirm"))!.replyText, /out of date/);
  // The withdrawn prompt is closed, although a newer review is open on this route.
  assert.match((await send(owner, { body: "used", prompt: change!.prompt }))!.replyText, /prompt has closed/);
  const fixed = await send(owner, { body: "under ₦450,000", prompt: refused!.prompt });
  assert.match((await press(owner, fixed, "Confirm"))!.replyText, /below ₦450,000/);
});

test("all twenty requests are reachable and cancellable without touching newer ones", async () => {
  const owner = await person();
  for (let index = 1; index <= 20; index += 1) {
    await createDemandRequest(db, owner, { requirements: { product: `Item ${index}` }, sourceKey: `item-${index}` }, NOW + index);
  }
  let page = await send(owner, { body: "cancel request" });
  const seen: string[] = [];
  for (const expected of [10, 10, 3]) {
    assert.equal(page!.controls.length, expected);
    seen.push(...page!.controls.filter((item) => item.title.startsWith("Cancel ")).map((item) => item.title));
    if (seen.length < 20) page = await press(owner, page, "More");
  }
  assert.equal(seen.length, 20);
  await press(owner, await press(owner, page, "Cancel 20"), "Confirm");
  const after = await listDemandRequests(db, owner, NOW + 30);
  assert.deepEqual(after.filter((item) => item.state === "cancelled").map((item) => item.requirements.product), ["Item 1"]);
  assert.equal(after.filter((item) => item.state === "draft").length, 19);
  const listed = await send(owner, { body: "my requests" });
  assert.match(listed!.replyText, /page 1 of 3/);
});

test("an older alert choice is shown as it is, and stopping one leaves the others", async () => {
  const owner = await person();
  for (const [product, notify] of [["iPhone 13", "each_match"], ["Galaxy S23", "daily_digest"]] as const) {
    const { request } = await createDemandRequest(db, owner, { requirements: { product, condition: "used", location: { area: "Tanke", flexibility: "this_area" }, priceCeiling: null }, sourceKey: product }, NOW);
    await changeDemandRequest(db, owner, request.id, "confirm", request.version, NOW);
    // Rows saved before alerts were held back can still carry a choice.
    await db.execute("UPDATE neo_demand_requests SET requirements = jsonb_set(requirements, '{notify}', to_jsonb($2::text)) WHERE id = $1", [request.id, notify]);
  }
  const listed = await send(owner, { body: "my requests" });
  assert.match(listed!.replyText, /alerts on/);
  const each = await Promise.all(listed!.controls.map((item) => send(owner, { controlId: item.id })));
  const phone = each.find((item) => item!.replyText.startsWith("iPhone 13"))!;
  assert.match(phone.replyText, /Alerts: each match\./);
  assert.match((await press(owner, phone, "Alerts off"))!.replyText, /Alerts: off\./);
  const prefs = Object.fromEntries((await listDemandRequests(db, owner, NOW)).map((item) => [item.requirements.product, item.requirements.notify]));
  assert.deepEqual(prefs, { "iPhone 13": "none", "Galaxy S23": "daily_digest" });
});

/** A row as it could be before alerts were held back. */
const legacyAlerts = (id: string) => db.execute(`UPDATE neo_demand_requests
  SET requirements = jsonb_set(requirements, '{notify}', '"each_match"') WHERE id = $1`, [id]);
const only = async (owner: string) => (await listDemandRequests(db, owner, NOW))[0]!;

test("confirming an older draft, shown again by Edit or a repeat, saves it silent in one write", async () => {
  for (const again of ["Edit", "repeat"] as const) {
    const owner = await person();
    await send(owner, { body: SAVE });
    await legacyAlerts((await only(owner)).id);
    const before = (await only(owner)).version;
    const shown = again === "repeat" ? await send(owner, { body: SAVE })
      : await press(owner, await send(owner, { body: "my requests" }), "Edit");
    assert.match(shown!.replyText, /Alerts: off\. Confirming turns off its earlier alert choice\./);
    const draft = await only(owner);
    // A repeat of the same words changes nothing before confirmation.
    assert.deepEqual([draft.state, draft.requirements.notify, draft.version], ["draft", "each_match", before], again);
    assert.match((await press(owner, shown, "Confirm"))!.replyText, /Status: active\. Alerts: off\./);
    const saved = await only(owner);
    assert.deepEqual([saved.state, saved.requirements.notify, saved.version], ["active", "none", before + 1], again);
  }
});

test("a repeat of an active want leaves it and its older choice alone", async () => {
  const owner = await person();
  await press(owner, await send(owner, { body: SAVE }), "Confirm");
  await legacyAlerts((await only(owner)).id);
  const before = await only(owner);
  assert.match((await send(owner, { body: SAVE }))!.replyText, /already have this request.*Alerts: each match\./s);
  assert.deepEqual(await only(owner), before);
});

test("pause and resume wait for a named confirmation, which clears alerts; Keep and stale buttons change nothing", async () => {
  const owner = await person();
  await press(owner, await send(owner, { body: SAVE }), "Confirm");
  for (const [action, from, to] of [["Pause", "active", "paused"], ["Resume", "paused", "active"]] as const) {
    await legacyAlerts((await only(owner)).id);
    const listed = await send(owner, { body: "my requests" });
    const kept = await press(owner, listed, action);
    assert.match(kept!.replyText, /Alerts will be off after this change/);
    await press(owner, kept, "Keep");
    assert.deepEqual([(await only(owner)).state, (await only(owner)).requirements.notify], [from, "each_match"], action);
    assert.match((await press(owner, kept, "Confirm"))!.replyText, /out of date/);
    const replaced = await press(owner, listed, action);
    const fresh = await press(owner, listed, action);
    assert.match((await press(owner, replaced, "Confirm"))!.replyText, /out of date/);
    const version = (await only(owner)).version;
    assert.match((await press(owner, fresh, "Confirm"))!.replyText, new RegExp(`^${action}d\\.`));
    const after = await only(owner);
    assert.deepEqual([after.state, after.requirements.notify, after.version], [to, "none", version + 1], action);
    assert.match((await press(owner, fresh, "Confirm"))!.replyText, /out of date/);
    assert.match((await press(owner, listed, action))!.replyText, /out of date/);
  }
});

test("a search that found nothing keeps every word it cannot store, and a strict budget", () => {
  const ceiling = (amount: number, boundary: "below" | "at_most") => ({ amountMinor: amount * 100, currency: "NGN" as const, boundary });
  assert.deepEqual(searchDetails("an iPhone 13 128GB below ₦370k around Tanke under ₦370,000"),
    { requirements: { product: "iPhone 13", storageGb: 128, priceCeiling: ceiling(370_000, "below") }, unsupported: [], around: "Tanke" });
  assert.deepEqual(searchDetails("a used laptop in black with charger maximum ₦300k").requirements,
    { product: "laptop in black with charger", condition: "used", priceCeiling: ceiling(300_000, "at_most") });
  // The search drops the comma of a grouped amount.
  assert.deepEqual(searchDetails("a PlayStation 5 under ₦200 000 under ₦200,000").requirements,
    { product: "PlayStation 5", priceCeiling: ceiling(200_000, "below") });
  assert.deepEqual(searchDetails("a sofa below 1 200 000").requirements, { product: "sofa", priceCeiling: ceiling(1_200_000, "below") });
  assert.deepEqual(searchDetails("iPhone 13 128GB").requirements, { product: "iPhone 13", storageGb: 128 });
  // The buyer's words outrank the cap the search formatted for itself.
  assert.deepEqual(searchDetails("a PlayStation 5 at most ₦400 000 under ₦400,000", "Find me a PlayStation 5, at most ₦400,000").requirements,
    { product: "PlayStation 5", priceCeiling: ceiling(400_000, "at_most") });
  assert.deepEqual(searchDetails("an iPhone 13 128GB below ₦370k around Tanke under ₦370,000", "Find me an iPhone 13, 128GB, below ₦370k around Tanke."),
    { requirements: { product: "iPhone 13", storageGb: 128, priceCeiling: ceiling(370_000, "below") }, unsupported: [], around: "Tanke" });
  assert.deepEqual(searchDetails("PlayStation 5 under ₦300,000", "make it under 300k").requirements,
    { product: "PlayStation 5", priceCeiling: ceiling(300_000, "below") });
  // Mixed limits keep the strictest one.
  for (const query of ["iPhone 13 up to ₦380k below ₦370k", "iPhone 13 below ₦370k up to ₦380k", "iPhone 13 maximum ₦370k under ₦370,000"]) {
    assert.deepEqual(searchDetails(query).requirements.priceCeiling, ceiling(370_000, "below"), query);
  }
  assert.deepEqual(searchDetails("iPhone 13 up to ₦370k below ₦380k").requirements.priceCeiling, ceiling(370_000, "at_most"));
  // "Max" stays in the name, and the limit stays exclusive.
  for (const query of ["iPhone 15 Pro Max below ₦900k", "iPhone 15 Pro Max ₦900k under ₦900,000", "iPhone 15 Pro Max under ₦900k under ₦900,000"]) {
    assert.deepEqual(searchDetails(query).requirements, { product: "iPhone 15 Pro Max", priceCeiling: ceiling(900_000, "below") }, query);
  }
  // Two sizes are not guessed between, and "new" alone may be part of a name.
  assert.deepEqual(searchDetails("New Balance shoes").requirements, { product: "New Balance shoes" });
  assert.deepEqual(searchDetails("a phone 8GB 128GB").requirements, { product: "phone 8GB 128GB" });
  assert.deepEqual(searchDetails("a fridge between ₦100k and ₦200k").unsupported, ["a minimum price"]);
});
