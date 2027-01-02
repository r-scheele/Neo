import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import type { ChatIntent, ProductCreationMetadata } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { getChatSession, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

/** A second tap on a confirmation that was already carried out says what is true now and changes nothing. */

type Result = Awaited<ReturnType<typeof ingestWhatsAppWebhook>>;
type Button = { id: string; title: string };

const SELLER = "+2348040000001";
const BUYER = "+2348070000001";
const OUT_OF_DATE = /out of date, so I did not change anything/;

async function withDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
  }
}

async function withShop(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  await withDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: SELLER, roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: "Tote Shop", phoneNumber: SELLER, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Tote Shop", category: "fashion", whatsappNumber: SELLER, pickupAddressId: pickup.id, status: "active" });
    await createStore(db, { merchantId: merchant.id, name: "Tote Shop", slug: "tote-shop", status: "active" });
    await fn(db);
  });
}

async function send(db: AppDatabase, from: string, body: string, options: { tap?: boolean; intent?: ChatIntent } = {}): Promise<Result> {
  const eventId = randomUUID();
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: from, messageType: options.tap ? "interactive" : "text", body });
  const { intent } = options;
  return await ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    identityHashSecret: "second-tap-attestation-key-32-characters",
    ...(intent ? { conversationPlanner: { name: "test-llm", plan: () => ({ intent, roleContext: intent === "product_creation" ? "seller" as const : "buyer" as const, confidence: 1, replyMode: "text" as const, action: "none" as const, selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test plan" }) } } : {}),
  });
}

function button(result: Result, title: string): string {
  const raw = result.outboundMessage?.rawPayload as { interactive?: { buttons?: Button[] } } | undefined;
  const found = raw?.interactive?.buttons?.find((item) => item.title === title);
  assert.ok(found, `no ${title} button: ${result.outboundMessage?.body}`);
  return found.id;
}

const tap = (db: AppDatabase, from: string, id: string) => send(db, from, id, { tap: true });
const said = (result: Result) => result.outboundMessage?.body ?? "";
const addProduct = (db: AppDatabase, body: string) => send(db, SELLER, body, { intent: "product_creation" });
const products = async (db: AppDatabase) => (await db.query<{ title: string }>("SELECT title FROM products ORDER BY created_at, id")).map((row) => row.title);
const privacyRequests = async (db: AppDatabase) => (await db.query<{ confirmation_code: string }>("SELECT confirmation_code FROM privacy_requests")).map((row) => row.confirmation_code);

async function chatState(db: AppDatabase, sessionId: string): Promise<{ state: string; draft?: ProductCreationMetadata }> {
  const session = await getChatSession(db, sessionId);
  return { state: session.state, draft: (session.metadata as { productCreation?: ProductCreationMetadata }).productCreation };
}

/** The publication card of a complete draft. */
async function publicationCard(db: AppDatabase, details = "Blue tote bag, ₦12,000, 2 available"): Promise<{ confirm: string; cancel: string }> {
  await addProduct(db, `Add product: ${details}`);
  const card = await send(db, SELLER, "publish");
  return { confirm: button(card, "Confirm publish"), cancel: button(card, "Cancel") };
}

test("Confirm request tapped again reports the request it submitted and submits no other", async () => {
  await withDb(async (db) => {
    const confirm = button(await send(db, BUYER, "Delete my Neo data", { intent: "privacy_request" }), "Confirm request");
    const first = await tap(db, BUYER, confirm);
    const [reference] = await privacyRequests(db);
    assert.ok(reference);

    const second = await tap(db, BUYER, confirm);
    assert.equal(said(second), said(first));
    assert.match(said(second), new RegExp(`received your deletion request[\\s\\S]*${reference}`));
    assert.equal(button(second, "View status"), button(first, "View status"));
    assert.deepEqual(await privacyRequests(db), [reference]);

    // The request has moved on since: the answer follows it.
    await db.execute("UPDATE privacy_requests SET status = 'in_review'");
    assert.match(said(await tap(db, BUYER, confirm)), new RegExp(`${reference}[\\s\\S]*Review in progress`));
    assert.deepEqual(await privacyRequests(db), [reference]);
  });
});

test("a cancelled, expired, altered or foreign Confirm request still submits nothing and says so", async () => {
  await withDb(async (db) => {
    const refused = /no longer valid\. No deletion request was submitted/;
    const review = () => send(db, BUYER, "Delete my Neo data", { intent: "privacy_request" });

    const cancelled = await review();
    await tap(db, BUYER, button(cancelled, "Cancel"));
    assert.match(said(await tap(db, BUYER, button(cancelled, "Confirm request"))), refused);

    const expired = button(await review(), "Confirm request");
    await db.execute("UPDATE pending_actions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE status = 'awaiting_confirmation'");
    assert.match(said(await tap(db, BUYER, expired)), refused);
    assert.deepEqual(await privacyRequests(db), []);

    const used = button(await review(), "Confirm request");
    await tap(db, BUYER, used);
    const altered = `${used.slice(0, -1)}${used.endsWith("0") ? "1" : "0"}`;
    assert.match(said(await tap(db, BUYER, altered)), refused);
    const [reference] = await privacyRequests(db);
    const foreign = said(await tap(db, "+2348070000002", used));
    assert.match(foreign, refused);
    assert.equal(foreign.includes(reference!), false);
    assert.equal((await privacyRequests(db)).length, 1);
  });
});

test("Confirm publish or its Cancel tapped again says the product is already published and starts no draft", async () => {
  await withShop(async (db) => {
    const card = await publicationCard(db);
    const published = await tap(db, SELLER, card.confirm);
    assert.match(said(published), /^Blue Tote Bag is now published\./);
    const before = await chatState(db, published.session.id);
    assert.equal(before.draft?.step, "completed");

    for (const id of [card.confirm, card.cancel, card.confirm]) {
      assert.match(said(await tap(db, SELLER, id)), /^Blue Tote Bag is already published\. Price: ₦12,000\. Stock: 2\./);
      assert.deepEqual(await chatState(db, published.session.id), before);
      assert.deepEqual(await products(db), ["Blue Tote Bag"]);
    }

    // No longer on sale: nothing claims that it is.
    await db.execute("UPDATE products SET status = 'hidden'");
    assert.match(said(await tap(db, SELLER, card.confirm)), OUT_OF_DATE);
    assert.deepEqual(await chatState(db, published.session.id), before);
  });
});

for (const [name, details] of [["an empty draft", ""], ["a draft with missing details", ": Red scarf"], ["a complete draft", ": Red scarf, ₦7,000, 4 available"]] as const) {
  test(`Confirm publish tapped again leaves ${name} begun since untouched`, async () => {
    await withShop(async (db) => {
      const card = await publicationCard(db);
      const { session } = await tap(db, SELLER, card.confirm);
      await addProduct(db, `Add product${details}`);
      const before = await chatState(db, session.id);
      assert.notEqual(before.draft?.step, "completed");

      for (const id of [card.confirm, card.cancel]) {
        assert.match(said(await tap(db, SELLER, id)), /^Blue Tote Bag is already published\./);
        assert.deepEqual(await chatState(db, session.id), before);
      }
      assert.deepEqual(await products(db), ["Blue Tote Bag"]);
    });
  });
}

test("the next product still publishes, and a card from before it is out of date", async () => {
  await withShop(async (db) => {
    const first = await publicationCard(db);
    await tap(db, SELLER, first.confirm);
    const second = await publicationCard(db, "Red scarf, ₦7,000, 4 available");
    assert.match(said(await tap(db, SELLER, first.confirm)), /^Blue Tote Bag is already published\./);
    const published = await tap(db, SELLER, second.confirm);
    assert.match(said(published), /^Red Scarf is now published\./);

    const before = await chatState(db, published.session.id);
    assert.match(said(await tap(db, SELLER, first.confirm)), OUT_OF_DATE);
    assert.deepEqual(await chatState(db, published.session.id), before);
    assert.deepEqual(await products(db), ["Blue Tote Bag", "Red Scarf"]);
  });
});
