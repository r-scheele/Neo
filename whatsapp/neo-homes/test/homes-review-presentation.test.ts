import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { processHomesConversation } from "../src/homes-conversation";

const CONTROL_ID = /^[0-9a-f]{32}\.\d+\.[0-9a-f]{12}$/;
type Result = Awaited<ReturnType<typeof processHomesConversation>>;

/** A draft search walked to its activation review, with a clock that advances one minute per turn. */
async function reachReview(db: AppDatabase, phone: string, area = "Gwarinpa, Abuja") {
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  let sequence = 0;
  const turn = async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text", sourceEventId?: string, minutes = 1): Promise<Result> => {
    sequence += 1;
    clock += minutes * 60_000;
    const id = sourceEventId ?? `${phone}-review-${sequence}`;
    return await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: `trace:${id}`,
      event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider, now: new Date(clock).toISOString(),
    });
  };
  await turn("Find an apartment", "interactive");
  await turn("Two-bedroom flat");
  await turn(area);
  await turn("₦4m annual");
  await turn("This month");
  const review = await turn("Notify me");
  assert.equal(review.outcome, "homes_search_review_ready");
  return { turn, review };
}

const buttons = (result: Result) => result.message.interactive?.type === "button" ? result.message.interactive.buttons : [];
const status = async (db: AppDatabase) => (await db.queryOne<{ status: string }>("SELECT status FROM homes_search_subscriptions"))?.status;

test("the review renders engine buttons; a number never confirms; the exact label does", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { turn, review } = await reachReview(db, "+2348000000401");
    assert.deepEqual(buttons(review).map((b) => b.title), ["Activate search", "Not now"]);
    assert.ok(buttons(review).every((b) => CONTROL_ID.test(b.id)));
    const stored = await db.query<{ metadata_json: string }>("SELECT metadata_json FROM homes_search_events WHERE event_type = 'search_offer_rendered' AND metadata_json LIKE '%review-action%'");
    assert.equal(stored.length, 1);
    assert.doesNotMatch(stored[0]!.metadata_json, /Gwarinpa/, "the journal keeps the controls, not the private criteria text");
    const numbered = await turn("1");
    assert.equal(numbered.outcome, "homes_offer_needs_exact_reply");
    assert.equal(numbered.writes, 0);
    assert.equal(await status(db), "draft");
    assert.equal((await turn("activate search")).outcome, "homes_search_active");
    assert.equal(await status(db), "active");
  } finally { await db.close(); }
});

test("expired, foreign and repeated review taps write nothing; a redelivered confirm reports the state", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { turn, review } = await reachReview(db, "+2348000000402");
    const [confirm, keep] = buttons(review);
    const foreign = await turn(`${"a".repeat(32)}.0.${"b".repeat(12)}`, "interactive");
    assert.equal(foreign.writes, 0);
    const late = await turn(confirm!.id, "interactive", undefined, 30);
    assert.equal(late.outcome, "homes_search_offer_rejected");
    assert.equal(late.writes, 0);
    assert.equal(await status(db), "draft");
    assert.equal((await turn(keep!.id, "interactive")).outcome, "homes_search_review_kept", "declining late still changes nothing");

    const fresh = await turn("resume");
    const accept = buttons(fresh)[0] ?? buttons(await turn("Notify me"))[0]!;
    assert.equal((await turn(accept.id, "interactive", "confirm-once")).outcome, "homes_search_active");
    const redelivered = await turn(accept.id, "interactive", "confirm-once");
    assert.equal(redelivered.outcome, "homes_search_active");
    assert.equal(redelivered.writes, 0);
    const again = await turn(accept.id, "interactive");
    assert.equal(again.outcome, "homes_search_offer_rejected");
    assert.equal(again.writes, 0);
  } finally { await db.close(); }
});

test("a review too long for buttons is sent whole as text and the exact label confirms it", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { turn } = await reachReview(db, "+2348000000403");
    await db.execute("UPDATE homes_search_subscriptions SET hard_requirements = $1", [`a lift ${"and steady water ".repeat(70)}END-OF-LIST`]);
    const long = await turn("resume");
    assert.equal(long.outcome, "homes_search_review_ready");
    assert.equal(long.message.interactive, undefined);
    assert.match(long.message.body ?? "", /END-OF-LIST[\s\S]*Confirm this action\?[\s\S]*reply "Activate search"/);
    assert.equal((await turn("Activate search")).outcome, "homes_search_active");
  } finally { await db.close(); }
});

test("a late typed 'not now' on a text review is still answered honestly", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { turn } = await reachReview(db, "+2348000000404");
    await db.execute("UPDATE homes_search_subscriptions SET hard_requirements = $1", [`a lift ${"and steady water ".repeat(70)}`]);
    assert.equal((await turn("resume")).message.interactive, undefined);
    const late = await turn("not now", "text", undefined, 30);
    assert.equal(late.outcome, "homes_search_review_kept");
  } finally { await db.close(); }
});

test("a repeated command opens a fresh review and an answered review never takes a typed confirm", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { turn } = await reachReview(db, "+2348000000405");
    assert.equal((await turn("Activate search")).outcome, "homes_search_active");
    const first = await turn("delete search");
    assert.deepEqual(buttons(first).map((b) => b.title), ["Confirm delete", "Not now"]);
    assert.equal((await turn("delete search")).outcome, "homes_search_review_ready");
    assert.equal((await turn("not now")).outcome, "homes_search_review_kept");
    assert.notEqual((await turn("confirm delete")).outcome, "homes_search_deleted");
    assert.equal((await turn("delete search")).outcome, "homes_search_review_ready");
    assert.equal(await status(db), "active");
    const journal = await db.query<{ metadata_json: string }>("SELECT metadata_json FROM homes_search_events WHERE event_type = 'search_offer_rendered'");
    assert.ok(journal.every((row) => !/confirm:homes:/.test(row.metadata_json)), "no confirmation token is stored");
    assert.equal((await turn("confirm delete")).outcome, "homes_search_deleted");
  } finally { await db.close(); }
});
