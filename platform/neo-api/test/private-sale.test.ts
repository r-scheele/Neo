import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { addImage, readSubmission } from "../src/commerce/owner-publication";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

test("private photos require an explicit prompt and stay on the chosen draft", async () => {
  const added: string[] = [];
  const send = async (body: string, messageType: "text" | "interactive" | "image" = "text") => {
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348011112777", channelRoute: alertRoute,
        messageType, body, rawPayload: {}, media: messageType === "image" ? { kind: "image", id: eventId } : undefined },
      conversationPlanner: mockConversationPlanner, ownerEntry: async () => "https://example.test/sell", privateTurnsEnabled: true,
      salePhoto: async (tx, { userId, reference, version, media }) => {
        added.push(media.id);
        return addImage(tx, {
          processor: { process: async ({ data }) => ({ data, contentType: "image/png" }) },
          storage: { put: async () => {}, get: async () => Buffer.alloc(0), remove: async () => {} },
        }, { userId, reference, revision: version, file: { contentType: "image/png",
          data: Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from(media.id)]) } },
        async work => { await work(tx); return true; });
      },
    });
    const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload)?.interactive;
    return { body: result.outboundMessage?.body ?? "", tap(title: string) {
      assert.ok(controls?.type === "button", result.outboundMessage?.body ?? "Missing buttons");
      const choice = controls.buttons.find(b => b.title === title);
      assert.ok(choice, title);
      return send(choice.id, "interactive");
    } };
  };
  const first = await send("I want to sell my iPhone 13 for ₦350,000.");
  const corrected = await send("Actually make it ₦330k.");
  await first.tap("Save private draft");
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items"), []);
  let saved = await corrected.tap("Save private draft");
  assert.match(saved.body, /330,000/);
  for (let i = 0; i < 2; i++) {
    const add = await saved.tap("Add photos");
    assert.match(add.body, /Send one photo/);
    saved = await send("", "image");
    assert.match(saved.body, new RegExp((i + 1) + " photo"));
  }
  const [owner] = await db.query<{ user_id: string; reference: string }>("SELECT user_id, reference FROM personal_web_submissions");
  const ids = async () => (await readSubmission(db, owner.user_id, owner.reference)).imageIds;
  const before = await ids();
  await send("Use the second photo as the main picture.");
  assert.deepEqual(await ids(), before.reverse());
  await send("", "image");
  assert.equal(added.length, 2);
  await send("I want to sell my laptop for ₦220,000.");
  assert.equal((await readSubmission(db, owner.user_id, owner.reference)).facts.name, "iPhone 13");
});

function saleChat(phone: string) {
  const send = async (body: string, available = true) => {
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute,
        messageType: "text", body, rawPayload: {} },
      conversationPlanner: mockConversationPlanner, privateTurnsEnabled: true,
      ownerEntry: async () => available ? "https://example.test/sell" : undefined,
    });
    const controls = (result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload)?.interactive;
    return { text: result.outboundMessage?.body ?? "", save: controls?.type === "button" && controls.buttons.some(b => b.title === "Save private draft") };
  };
  return { send, drafts: () => db.query<{ facts: Record<string, unknown> }>(
    "SELECT facts FROM neo_personal_items i JOIN users u ON u.id=i.participant_id WHERE u.phone_number=$1", [phone]) };
}

test("private sale keeps separate faults through consent", async () => {
  const { send, drafts } = saleChat("+2348011112780");
  await send("I want to sell my iPhone 13");
  await send("There’s a small crack at the back.");
  const preview = await send("There’s a dent on the side.");
  assert.match(preview.text, /crack.*dent/);
  await send("Save private draft");
  assert.deepEqual((await drafts())[0].facts.faults, ["a small crack at the back", "a dent on the side"]);
});

test("private sale accepts item details after a generic selling prompt", async () => {
  const { send, drafts } = saleChat("+2348011112781");
  await send("I want to sell my phone");
  const preview = await send("iPhone 13, 128GB, used, ₦350,000");
  assert.ok(preview.save, preview.text);
  assert.deepEqual(await drafts(), []);
  await send("Save private draft");
  assert.deepEqual((await drafts())[0].facts, { name: "iPhone 13", storageGB: 128, condition: "used", priceKobo: 35000000 });
});

test("private sale reports an unsaved draft when sign-in becomes unavailable", async () => {
  const { send, drafts } = saleChat("+2348011112782");
  assert.ok((await send("I want to sell my iPhone 13")).save);
  const failed = await send("Save private draft", false);
  assert.match(failed.text, /not saved|couldn’t save/i);
  assert.doesNotMatch(failed.text, /My listings/i);
  assert.deepEqual(await drafts(), []);
});

test("private sale keeps an unanswered fault question open until it is answered", async () => {
  const { send, drafts } = saleChat("+2348011112783");
  await send("I want to sell my iPhone 13, used, ₦350k around Tanke");
  assert.match((await send("Save private draft")).text, /Any faults to add before review\?.*No faults/);
  assert.equal("faults" in (await drafts())[0].facts, false);
  const answered = (await send("No faults")).text;
  assert.match(answered, /Faults: none/);
  assert.doesNotMatch(answered, /Any faults/);
  assert.deepEqual((await drafts())[0].facts.faults, []);
  assert.doesNotMatch((await send("Price 340k")).text, /Any faults/);
});

test("private sale saves an explicit No faults given before consent", async () => {
  const { send, drafts } = saleChat("+2348011112784");
  await send("I want to sell my iPhone 13");
  assert.match((await send("No faults")).text, /Faults: none/);
  assert.doesNotMatch((await send("Save private draft")).text, /Any faults/);
  assert.deepEqual((await drafts())[0].facts.faults, []);
});
