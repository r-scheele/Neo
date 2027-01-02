import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { createMockWhatsAppSignature } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook, mockConversationPlanner, withSaveRequest } from "../src/commerce-conversation";

/** #976A through signed webhooks and the whole conversation handler, with a planner that counts its calls. */

type Result = Awaited<ReturnType<typeof ingestWhatsAppWebhook>>;
type Choice = { id: string; title: string };

const BUYER = "+2348097600001";
const OTHER = "+2348097600002";
const SAVE = "Save request: iPhone 13, 128GB, used, within 5km of Tanke, under ₦370,000";
let db: AppDatabase;
let planned: string[] = [];
let order = 0;

before(async () => { db = openTestDatabase(); await runMigrations(db); });
after(async () => { await db?.close(); });
beforeEach(async () => { planned = []; await db.execute("TRUNCATE neo_item_matches, neo_demand_reviews, neo_demand_requests, neo_demand_request_sources"); });

async function send(body: string, options: { from?: string; tap?: boolean; route?: string; forwarded?: boolean; off?: boolean; product?: string } = {}): Promise<Result> {
  const eventId = randomUUID();
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: options.from ?? BUYER,
    messageType: options.tap ? "interactive" : "text", body, ...(options.forwarded ? { forwarded: true } : {}) });
  return ingestWhatsAppWebhook(db, {
    rawBody, signature: createMockWhatsAppSignature(rawBody), savedRequestsEnabled: !options.off, identityHashSecret: "saved-request-test-key-0123456789",
    ...(options.route ? { inboxEvent: { id: eventId, conversationKey: options.route, occurredAt: new Date().toISOString(), receiptOrder: ++order } } : {}),
    conversationPlanner: options.product ? { name: "product search", async plan(input) {
      return { ...await mockConversationPlanner.plan(input), intent: "buyer_discovery", roleContext: "buyer", confidence: 1,
        extractedEntities: { productQuery: options.product }, requiredTools: ["search_products"] };
    } } : { name: "spy", plan: (input) => { planned.push(input.body ?? ""); return mockConversationPlanner.plan(input); } },
  });
}

const text = (result: Result) => result.outboundMessage?.body ?? "";
function choices(result: Result): Choice[] {
  const interactive = (result.outboundMessage?.rawPayload as { interactive?: { buttons?: Choice[]; sections?: Array<{ rows: Choice[] }> } } | undefined)?.interactive;
  return interactive?.buttons ?? interactive?.sections?.flatMap((section) => section.rows) ?? [];
}
function control(result: Result, title: string): string {
  const found = choices(result).find((item) => item.title === title);
  assert.ok(found, `no “${title}” in ${JSON.stringify(choices(result))}: ${text(result)}`);
  return found.id;
}
const tap = (result: Result, title: string, options: { from?: string; route?: string } = {}) => send(control(result, title), { ...options, tap: true });
const rows = () => db.query<{ id: string; state: string; version: number }>("SELECT id, state, version FROM neo_demand_requests ORDER BY created_at, id");
const states = async () => (await rows()).map((row) => row.state);

test("only a current tap from the same chat, owner and route acts", async () => {
  const review = await send(SAVE);
  const confirm = control(review, "Confirm");
  assert.match(confirm, /^cpick-/);
  const [draft] = await rows();
  const raw = `saved-request:cancel:${draft!.id}:${draft!.version}`;

  // A typed button word is not a tap, even straight after the message that offered it.
  assert.match(text(await send("Confirm")), /Use the buttons above/);
  assert.match(text(await send(raw)), /Use the buttons above/);
  assert.match(text(await send(raw, { forwarded: true })), /Use the buttons above/);
  assert.match(text(await send(raw, { tap: true })), /Use the buttons above/);
  assert.match(text(await send(confirm, { tap: true, route: "other-route" })), /out of date/);
  assert.match(text(await send(confirm, { tap: true, from: OTHER })), /out of date/);
  assert.match(text(await send(confirm.replace(/\.\d+\./, ".7."), { tap: true })), /out of date/);
  assert.deepEqual(await states(), ["draft"]);

  const fresh = await send("my requests");
  assert.match(text(await send(confirm, { tap: true })), /out of date/);
  const shown = await send(SAVE);
  assert.match(text(await tap(fresh, "Cancel request")), /out of date/);
  assert.match(text(await tap(shown, "Confirm")), /^Saved privately/);
  await tap(shown, "Confirm");
  assert.deepEqual((await rows()).map((row) => [row.state, row.version]), [["active", 2]]);
  assert.deepEqual(planned, []);
});

test("an expired proposal cannot be confirmed", async () => {
  const review = await send(SAVE);
  await db.execute("UPDATE neo_demand_reviews SET expires_at = now() - interval '1 second'");
  assert.match(text(await tap(review, "Confirm")), /out of date/);
  assert.deepEqual(await states(), ["draft"]);
  assert.deepEqual(planned, []);
});

test("typed cancel is shown first, and follow-ups to an open prompt stay private", async () => {
  await tap(await send(SAVE), "Confirm");
  // Typed straight after a list whose button reads “Cancel request”, it is still the typed command.
  await send("my requests");
  const ask = await send("cancel request");
  assert.match(text(ask), /^Cancel this request\?/);
  assert.deepEqual(await states(), ["active"]);
  await tap(ask, "Keep");

  const editing = await tap(await send("my requests"), "Edit");
  const change = await send("under ₦400,000");
  assert.match(text(change), /Nothing changes until you confirm/);
  const refused = await send("battery above 85%");
  assert.match(text(refused), /can’t save these conditions yet: battery above 85%/);
  assert.match(text(await tap(change, "Confirm")), /out of date/);
  assert.match(text(await send("and it should have a good camera")), /can’t save these conditions yet/);
  await db.execute("UPDATE neo_demand_reviews SET expires_at = now() - interval '1 second'");
  assert.match(text(await send("face unlock working")), /prompt has closed/);
  // Neo reads each answer before the open prompt takes it. The commands are not read.
  assert.deepEqual(planned, ["under ₦400,000", "battery above 85%", "and it should have a good camera", "face unlock working"]);
  assert.ok(editing);
});

test("STOP, support and checkout keep their own meaning while a prompt is open", async () => {
  for (const [index, body] of ["STOP", "I want to talk to a human", "checkout"].entries()) {
    const from = `+23480976001${index}0`;
    await send(SAVE, { from });
    const answer = text(await send(body, { from }));
    assert.doesNotMatch(answer, /can’t save these conditions|prompt has closed|not saved yet/, body);
  }
  assert.deepEqual(await states(), ["draft", "draft", "draft"]);
});

test("a typed button word leaves the buttons above usable", async () => {
  const review = await send(SAVE);
  assert.match(text(await send("Confirm")), /Use the buttons above/);
  assert.match(text(await tap(review, "Confirm")), /^Saved privately/);
  assert.deepEqual(planned, []);
});

test("a forwarded tap of a current button changes nothing, and the real tap still works", async () => {
  const review = await send(SAVE);
  const answer = await send(control(review, "Confirm"), { tap: true, forwarded: true });
  assert.match(text(answer), /out of date|Use the buttons/);
  assert.deepEqual(await states(), ["draft"]);
  assert.match(text(await tap(review, "Confirm")), /^Saved privately/);
  const listed = await send("my requests");
  await send(control(listed, "Pause"), { tap: true, forwarded: true });
  assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM neo_demand_reviews WHERE status = 'pending'"))!.count, 0);
  assert.deepEqual(await states(), ["active"]);
  assert.deepEqual(planned, []);
});

test("a search offer is private to its chat, never forwarded and absent when the feature is off", async () => {
  const search = "Find me an iPhone 13, 128GB, below ₦370k around Tanke.";
  assert.ok(!choices(await send(search, { off: true })).some((item) => item.title === "Save request"));
  const offer = await send(search);
  const save = control(offer, "Save request");
  assert.match(save, /^cpick-/);
  await send(save, { tap: true, forwarded: true });
  await send(save, { tap: true, from: OTHER });
  await send(save, { tap: true, off: true });
  assert.deepEqual(await rows(), []);
});

test("a full category menu keeps Deals and stays within ten rows", () => {
  const row = (title: string) => ({ id: title, title });
  const full = [...Array.from({ length: 9 }, (_, index) => row(`Category ${index + 1}`)), row("Deals")];
  const menu = withSaveRequest({ messageType: "interactive", body: "Nothing yet",
    interactive: { type: "list", body: "Nothing yet", buttonText: "Browse categories", sections: [{ title: "Shop by category", rows: full }] } }, "offer");
  const sections = (menu as { interactive: { sections: Array<{ rows: Choice[] }> } }).interactive.sections;
  assert.deepEqual(sections.flatMap((section) => section.rows).map((item) => item.title),
    [...full.slice(0, 8).map((item) => item.title), "Deals", "Save request"]);
});

test("the handler keeps limits on refinements and drops them on a new product without a planner switch", async () => {
  const from = "+2348097600042";
  const product = "running shoes";
  const initial = await send("Find running shoes at most ₦50,000", { from, product });
  assert.match(text(initial), /running shoes at most ₦50,000/i);
  const refinement = await send("only in blue", { from, product });
  assert.match(text(refinement), /running shoes at most ₦50,000/i);
  const changed = await send("Find a laptop", { from, product: "laptop" });
  assert.match(text(changed), /laptop/i);
  assert.doesNotMatch(text(changed), /50,000|under|at most/i);
  const home = await send("I need a 2 bedroom apartment in Tanke", { from });
  assert.match(text(home), /home search/i);
  assert.deepEqual(planned, ["I need a 2 bedroom apartment in Tanke"]);
  assert.deepEqual(await rows(), []);
  const appliance = await send("Find home appliances", { from, product: "home appliances" });
  assert.match(text(appliance), /home appliances/i);
  assert.doesNotMatch(text(appliance), /Neo Homes/);
});

test("storage refinement needs no budget and an unrelated ceiling replaces a previous floor", async () => {
  const from = "+2348097600043";
  await send("Find me an iPhone 13 128GB", { from, product: "iPhone 13 128GB" });
  const storage = await send("only 256GB", { from, product: "only 256GB" });
  assert.match(text(storage), /iPhone 13 256GB/i);
  assert.doesNotMatch(text(storage), /128GB|₦/);
  const floor = await send("Find a laptop from ₦300,000", { from, product: "laptop" });
  assert.match(text(floor), /from ₦300,000/);
  const flats = await send("show me flats under ₦20,000", { from, product: "flats" });
  assert.match(text(flats), /flats under ₦20,000/i);
  assert.doesNotMatch(text(flats), /300,000|Neo Homes/);
});

test("a new product after this gets a fresh request without the previous budget", async () => {
  const from = "+2348097600044";
  await send("Find running shoes at most ₦50,000", { from, product: "running shoes" });
  const laptop = await send("How about this laptop instead?", { from, product: "laptop" });
  assert.doesNotMatch(text(laptop), /₦|running shoes/);
  await tap(laptop, "Save request", { from });
  const draft = await db.queryOne<{ requirements: unknown }>("SELECT requirements FROM neo_demand_requests WHERE state='draft'");
  assert.deepEqual(draft?.requirements, { product: "laptop", notify: "none" });
});

test("explicit housing saves stay outside shopping while flats can still be shoes", async () => {
  const from = "+2348097600045";
  for (const body of ["Save a request for an apartment in Tanke", "Save request: apartment, Tanke only, under ₦500k"]) {
    assert.equal(text(await send(body, { from })), "I can’t check rentals around Tanke here yet. I haven’t saved this home search.");
  }
  assert.deepEqual(planned, []);
  assert.deepEqual(await rows(), []);
  await send("Save this request for flats, Tanke only, under ₦20k", { from });
  assert.deepEqual(await states(), ["draft"]);
});

test("the Tanke sentence works through the signed webhook, and alerts are not promised", async () => {
  const asked = await send("I’m looking for a fairly used iPhone 13, 128GB, under ₦370k around Tanke, Ilorin. Let me know when you find one.");
  assert.match(text(asked), /iPhone 13, 128GB, used, below ₦370,000/);
  const done = await tap(await send("Tanke only"), "Confirm");
  assert.match(text(done), /^Saved privately/);
  assert.match(text(done), /not open yet/);
  assert.match(text(await send("Pause my alerts.")), /not on/);
  assert.match(text(await send("Show me what you're monitoring.")), /Status: active/);
  // A wish written as a sentence is read first; so is the answer to the prompt it opens.
  assert.deepEqual(planned, ["I’m looking for a fairly used iPhone 13, 128GB, under ₦370k around Tanke, Ilorin. Let me know when you find one.", "Tanke only"]);
});
