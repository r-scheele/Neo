import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { createMockWhatsAppSignature } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../src/commerce-conversation";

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

async function send(body: string, options: { from?: string; tap?: boolean; route?: string; forwarded?: boolean } = {}): Promise<Result> {
  const eventId = randomUUID();
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: options.from ?? BUYER,
    messageType: options.tap ? "interactive" : "text", body, ...(options.forwarded ? { forwarded: true } : {}) });
  return ingestWhatsAppWebhook(db, {
    rawBody, signature: createMockWhatsAppSignature(rawBody), savedRequestsEnabled: true, identityHashSecret: "saved-request-test-key-0123456789",
    ...(options.route ? { inboxEvent: { id: eventId, conversationKey: options.route, occurredAt: new Date().toISOString(), receiptOrder: ++order } } : {}),
    conversationPlanner: { name: "spy", plan: (input) => { planned.push(input.body ?? ""); return mockConversationPlanner.plan(input); } },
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
  assert.deepEqual(planned, []);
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
