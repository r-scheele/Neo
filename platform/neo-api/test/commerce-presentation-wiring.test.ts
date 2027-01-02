import "./support/block-network";
import { seedExistingSeller } from "./support/existing-seller";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { createOutboxWhatsAppProvider, deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { getOutboxCommand } from "../src/shared/durable-queue";
import { openSupportCase } from "../src/shared/support";
import { getChatSession, ingestWhatsAppWebhook, messageEventsForSession, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

/**
 * #624 Commerce wiring slice: the category-browse list is rendered through the shared presentation
 * engine and its offer is stored in existing session metadata. These tests lock in the round trip —
 * render, tap, typed number/ordinal/exact-label resolution, free-text fall-through, and offer retirement.
 */

type ListRow = { id: string; title: string; description?: string };
type InteractivePayload = { type?: string; sections?: Array<{ rows?: ListRow[] }>; buttons?: Array<{ id: string; title: string }> };

function rawPayloadRows(message: { rawPayload?: unknown } | undefined): ListRow[] {
  const interactive = (message?.rawPayload as { interactive?: InteractivePayload } | undefined)?.interactive;
  return interactive?.sections?.flatMap((section) => section.rows ?? []) ?? [];
}

function outboundBody(message: { body?: string | null } | undefined): string {
  return message?.body ?? "";
}

/** Lists one sellable product per category so the live category menu offers all five categories plus Deals. */
async function seedBrowseCatalogue(db: AppDatabase): Promise<void> {
  const owner = await createUser(db, { phoneNumber: "+2348079999999", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Browse Wiring Store", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Browse Wiring Store", slug: `browse-wiring-${randomUUID().slice(0, 8)}`, status: "active" });
  for (const [title, category, price] of [
    ["Glow Serum", "beauty", 8_500_00],
    ["Ankara Dress", "fashion", 15_000_00],
    ["Jollof Spice Pack", "food", 4_500_00],
    ["Wireless Earbuds", "gadgets", 22_000_00],
    ["Steel Kettle", "home", 12_000_00],
  ] as const) {
    const product = await createProduct(db, { storeId: store.id, title, category, basePrice: price });
    await createProductVariant(db, { productId: product.id, sku: `${category.toUpperCase()}-${product.id.slice(0, 8)}`, name: "Default", price, initialStock: 5 });
    await publishProduct(db, product.id);
  }
}

async function withDb(fn: (db: AppDatabase) => void | Promise<void>, options: { seedCatalogue?: boolean } = {}): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    if (options.seedCatalogue !== false) await seedBrowseCatalogue(db);
    await fn(db);
  } finally {
    await db.close();
  }
}

/** Drives one inbound message through the real webhook entry point using the deterministic mock planner. */
async function ingest(
  db: AppDatabase,
  eventId: string,
  body: string,
  phoneNumber = "+2348070000001",
  messageType: "text" | "interactive" = "text",
) {
  const rawBody = JSON.stringify({
    eventId,
    providerMessageId: `${eventId}-message`,
    fromPhoneNumber: phoneNumber,
    messageType,
    body,
  });
  return ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody) });
}

test("category browse renders through the presentation engine and stores a serializable offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-browse-1", "show me categories");
    const session = await getChatSession(db, first.session.id);

    assert.equal(session.state, "buyer_discovery_search");
    const rows = rawPayloadRows(first.outboundMessage);
    assert.equal(rows.length, 6, "the six categories render as list rows");
    // Row ids are opaque control ids (offerId.index.digest), never the raw category id or name.
    assert.ok(rows.every((row) => !row.id.startsWith("category:") && !["Fashion", "Beauty", "Food", "Gadgets", "Home", "Deals"].includes(row.id)));
    assert.deepEqual(rows.map((row) => row.title), ["Beauty", "Fashion", "Food", "Gadgets", "Home", "Deals"]);

    const metadata = session.metadata as { presentation?: { categoryBrowseOffer?: { controls: unknown[]; interaction: { choices: unknown[] } } } };
    const offer = metadata.presentation?.categoryBrowseOffer;
    assert.ok(offer, "the category offer is stored in existing session metadata");
    assert.equal(offer.interaction.choices.length, 6);
    assert.equal(offer.controls.length, 6);
  });
});

test("with nothing listed, browsing categories sends the plain empty-catalogue notice and stores no offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-empty-1", "show me categories");
    assert.equal(first.outboundMessage?.messageType, "text");
    assert.equal(rawPayloadRows(first.outboundMessage).length, 0);
    assert.match(outboundBody(first.outboundMessage), /^Nothing is listed for sale on Neo right now/);
    assert.equal(await storedOfferId(db, first.session.id), undefined);
  }, { seedCatalogue: false });
});

test("tapping a category resolves through the offer and retires it without a model call", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-tap-1", "show me categories");
    const rows = rawPayloadRows(first.outboundMessage);
    const foodRow = rows.find((row) => row.title === "Food");
    assert.ok(foodRow, "Food row is present");

    const tapped = await ingest(db, "cat-tap-2", foodRow.id, undefined, "interactive");
    const session = await getChatSession(db, tapped.session.id);
    const metadata = session.metadata as { presentation?: { categoryBrowseOffer?: unknown } };
    assert.equal(metadata.presentation?.categoryBrowseOffer, undefined, "the offer is retired after a tap is consumed");
    assert.notEqual(session.state, "buyer_discovery_search");
  });
});

test("typed number, ordinal, and exact label resolve the category list without trapping free text", async () => {
  await withDb(async (db) => {
    // Each reply gets a fresh category offer (fresh phone), then resolves it and retires the offer.
    const cases: Array<{ reply: string; phone: string }> = [
      { reply: "2", phone: "+2348070000101" },            // -> Beauty
      { reply: "the first one", phone: "+2348070000102" }, // -> Fashion
      { reply: "food", phone: "+2348070000103" },          // exact label -> Food
    ];
    for (const { reply, phone } of cases) {
      await ingest(db, `cat-typed-browse-${reply.replace(/\W+/g, "-")}`, "browse categories", phone);
      const turn = await ingest(db, `cat-typed-reply-${reply.replace(/\W+/g, "-")}`, reply, phone);
      const session = await getChatSession(db, turn.session.id);
      const metadata = session.metadata as { presentation?: { categoryBrowseOffer?: unknown } };
      assert.equal(metadata.presentation?.categoryBrowseOffer, undefined, `reply ${JSON.stringify(reply)} retires the offer`);
      assert.notEqual(session.state, "buyer_discovery_search", `reply ${JSON.stringify(reply)} leaves the category-browse state`);
    }
  });
});

test("free text 'rice' is not trapped by the category list and the offer is retired", async () => {
  await withDb(async (db) => {
    await ingest(db, "cat-rice-1", "show me categories");
    const rice = await ingest(db, "cat-rice-2", "rice");
    const session = await getChatSession(db, rice.session.id);
    const metadata = session.metadata as { presentation?: { categoryBrowseOffer?: unknown } };
    assert.equal(metadata.presentation?.categoryBrowseOffer, undefined, "a free-text search retires the category offer");
    // A follow-up "2" must not resolve to a stale category.
    const after = await ingest(db, "cat-rice-3", "2");
    const afterMetadata = (await getChatSession(db, after.session.id)).metadata as { presentation?: { categoryBrowseOffer?: unknown } };
    assert.equal(afterMetadata.presentation?.categoryBrowseOffer, undefined);
  });
});

test("a greeting after the category list produces a greeting, not a menu, and retires the offer", async () => {
  await withDb(async (db) => {
    await ingest(db, "cat-greet-1", "show me categories");
    const greeted = await ingest(db, "cat-greet-2", "hi");
    const metadata = (await getChatSession(db, greeted.session.id)).metadata as { presentation?: { categoryBrowseOffer?: unknown } };
    assert.equal(metadata.presentation?.categoryBrowseOffer, undefined);
    assert.match(outboundBody(greeted.outboundMessage), /hi|hello|hey/i);
    assert.notEqual(outboundBody(greeted.outboundMessage), "What would you like to buy? Choose a category or type a product.");
  });
});

type StoredOfferMetadata = { presentation?: { categoryBrowseOffer?: { offerId: string } } };

async function storedOfferId(db: AppDatabase, sessionId: string): Promise<string | undefined> {
  return ((await getChatSession(db, sessionId)).metadata as StoredOfferMetadata).presentation?.categoryBrowseOffer?.offerId;
}

test("asking for the categories again keeps the new offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-again-1", "show me categories");
    const firstOfferId = await storedOfferId(db, first.session.id);
    const second = await ingest(db, "cat-again-2", "show me categories");
    const secondOfferId = await storedOfferId(db, second.session.id);
    assert.ok(secondOfferId, "the freshly rendered list has a stored offer");
    assert.notEqual(secondOfferId, firstOfferId);
  });
});

test("a replayed or superseded list tap gets an honest reply and changes nothing", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-stale-1", "show me categories");
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food");
    assert.ok(foodRow);
    await ingest(db, "cat-stale-2", "show me categories");
    const before = await getChatSession(db, first.session.id);

    const stale = await ingest(db, "cat-stale-3", foodRow.id, undefined, "interactive");
    const after = await getChatSession(db, first.session.id);
    assert.match(outboundBody(stale.outboundMessage), /out of date/i);
    assert.equal(after.stateVersion, before.stateVersion);
    assert.equal(after.state, before.state);
    assert.deepEqual(after.metadata, before.metadata);

    const redelivered = await ingest(db, "cat-stale-3", foodRow.id, undefined, "interactive");
    assert.equal(redelivered.duplicate, true);
  });
});

test("another participant's category control id changes nothing", async () => {
  await withDb(async (db) => {
    const theirs = await ingest(db, "cat-theirs-1", "show me categories", "+2348070000201");
    const theirRow = rawPayloadRows(theirs.outboundMessage)[2]!;
    const mine = await ingest(db, "cat-mine-1", "show me categories", "+2348070000202");
    const before = await getChatSession(db, mine.session.id);
    const tapped = await ingest(db, "cat-mine-2", theirRow.id, "+2348070000202", "interactive");
    const after = await getChatSession(db, mine.session.id);
    assert.match(outboundBody(tapped.outboundMessage), /out of date/i);
    assert.equal(after.stateVersion, before.stateVersion);
    assert.deepEqual(after.metadata, before.metadata);
  });
});

test("a non-text turn retires the category offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-image-1", "show me categories");
    const rawBody = JSON.stringify({ eventId: "cat-image-2", providerMessageId: "cat-image-2-message", fromPhoneNumber: "+2348070000001", messageType: "location", body: "location shared" });
    await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody) });
    assert.equal(await storedOfferId(db, first.session.id), undefined);
  });
});

/** Starts a seller step; the deterministic mock planner does not open one from these phrases. */
async function ingestAsSeller(db: AppDatabase, eventId: string, body: string, intent: "seller_registration" | "product_creation") {
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: "+2348070000001", messageType: "text", body });
  return ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    conversationPlanner: {
      name: "seller-step-planner",
      plan: () => ({ intent, roleContext: "seller", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test plan" }),
    },
  });
}

async function inboundBodies(db: AppDatabase, sessionId: string): Promise<string[]> {
  return (await messageEventsForSession(db, sessionId)).filter((message) => message.direction === "inbound").map((message) => message.body ?? "");
}

test("browsing categories during a seller step stores no offer, so a later number is not rewritten", async () => {
  await withDb(async (db) => {
    await seedExistingSeller(db, "+2348070000001");
    await ingestAsSeller(db, "cat-seller-1", "Add product", "product_creation");
    const drafting = await ingest(db, "cat-seller-2", "Elim table water 50cl");
    assert.ok((drafting.session.metadata as { productCreation?: { title?: string } }).productCreation?.title, "a product draft is waiting on an answer");
    const browse = await ingest(db, "cat-seller-3", "browse categories");
    assert.deepEqual(rawPayloadRows(browse.outboundMessage).map((row) => row.id), ["category:Beauty", "category:Fashion", "category:Food", "category:Gadgets", "category:Home", "Deals"]);
    assert.equal(await storedOfferId(db, browse.session.id), undefined);
    const answer = await ingest(db, "cat-seller-4", "2");
    assert.equal(answer.message.body, "2");
  });
});

test("an offer is not resolved once the conversation has moved off category browsing", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-moved-1", "show me categories");
    await db.execute("UPDATE chat_sessions SET state = 'buyer_order_paid' WHERE id = $1", [first.session.id]);
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food")!;
    const tapped = await ingest(db, "cat-moved-2", foodRow.id, undefined, "interactive");
    assert.match(outboundBody(tapped.outboundMessage), /out of date/i);
  });
});

test("a newer outbound prompt retires the offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-prompt-1", "show me categories");
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food")!;
    await sendWhatsAppMessage(db, { toPhoneNumber: "+2348070000001", messageType: "text", body: "How many do you want?" });
    const typed = await ingest(db, "cat-prompt-2", "2");
    assert.ok((await inboundBodies(db, typed.session.id)).includes("2"));
    assert.equal(typed.message.body, "2");
    const tapped = await ingest(db, "cat-prompt-3", foodRow.id, undefined, "interactive");
    assert.match(outboundBody(tapped.outboundMessage), /out of date/i);
  });
});

test("the late-event notice retires the offer", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-late-1", "show me categories");
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food")!;
    const rawBody = JSON.stringify({ eventId: "cat-late-2", providerMessageId: "cat-late-2-message", fromPhoneNumber: "+2348070000001", messageType: "text", body: "hello" });
    await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), lateEvent: true });
    const tapped = await ingest(db, "cat-late-3", foodRow.id, undefined, "interactive");
    assert.match(outboundBody(tapped.outboundMessage), /out of date/i);
  });
});

test("the inbound record keeps what the buyer typed", async () => {
  await withDb(async (db) => {
    await ingest(db, "cat-raw-1", "show me categories");
    const typed = await ingest(db, "cat-raw-2", "the first one");
    assert.equal(typed.message.body, "the first one");
  });
});

test("concurrent copies of a stale tap produce one reply and no error", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-race-1", "show me categories");
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food")!;
    await ingest(db, "cat-race-2", "show me categories");
    const copies = await Promise.all([1, 2, 3, 4].map(() => ingest(db, "cat-race-3", foodRow.id, undefined, "interactive")));
    assert.equal(copies.filter((copy) => !copy.duplicate).length, 1);
  });
});

test("a prompt sent between reading the offer and handling the reply forces a retry", async () => {
  await withDb(async (db) => {
    await ingest(db, "cat-window-1", "show me categories");
    let raced = false;
    const racingDb = new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "transaction") return typeof value === "function" ? value.bind(target) : value;
        return async (work: (transaction: AppDatabase) => Promise<unknown>) => {
          if (!raced) {
            raced = true;
            await sendWhatsAppMessage(db, { toPhoneNumber: "+2348070000001", messageType: "text", body: "How many do you want?" });
          }
          return target.transaction(work);
        };
      },
    });
    await assert.rejects(ingest(racingDb, "cat-window-2", "2"), /state conflict/i);
    const retried = await ingest(db, "cat-window-2", "2");
    assert.equal(retried.message.body, "2");
  });
});

test("under outbox delivery the out-of-date reply is sent, not dropped as superseded", async () => {
  await withDb(async (db) => {
    const phone = "+2348070000001";
    let receiptOrder = 0;
    const viaOutbox = (eventId: string, body: string, messageType: "text" | "interactive" = "text") => {
      const inboxId = `inbox-${eventId}`;
      const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: phone, messageType, body });
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        provider: createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: inboxId, aggregateId: phone, traceId: inboxId }),
        inboxEvent: { id: inboxId, occurredAt: new Date().toISOString(), receiptOrder: ++receiptOrder },
      });
    };
    const commandFor = async (message: { providerMessageId?: string } | undefined) =>
      getOutboxCommand<WhatsAppSendCommandPayload>(db, message!.providerMessageId!.replace(/^outbox:/, ""));

    const first = await viaOutbox("cat-outbox-1", "show me categories");
    const sent = (await commandFor(first.outboundMessage)).payload.message.interactive as { sections: Array<{ rows: ListRow[] }> };
    await viaOutbox("cat-outbox-2", "show me categories");
    const stale = await viaOutbox("cat-outbox-3", sent.sections[0]!.rows[0]!.id, "interactive");

    const delivered = await deliverWhatsAppOutboxCommand(db, await commandFor(stale.outboundMessage), mockWhatsAppProvider);
    assert.doesNotMatch(delivered.providerReference, /^superseded:/);
  });
});

test("a stale tap during a support hold follows the paused path instead of replying about the list", async () => {
  await withDb(async (db) => {
    const first = await ingest(db, "cat-hold-1", "show me categories");
    const foodRow = rawPayloadRows(first.outboundMessage).find((row) => row.title === "Food")!;
    await ingest(db, "cat-hold-2", "show me categories");
    await openSupportCase(db, { chatSessionId: first.session.id, requesterUserId: first.session.userId!, reason: "Mandatory risk review", source: "system", automationScope: "conversation" });
    const rawBody = JSON.stringify({ eventId: "cat-hold-3", providerMessageId: "cat-hold-3-message", fromPhoneNumber: "+2348070000001", messageType: "interactive", body: foodRow.id });
    const tapped = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), identityHashSecret: "commerce-presentation-test-key-0123456789" });
    assert.doesNotMatch(outboundBody(tapped.outboundMessage), /out of date/i);
    assert.equal(tapped.session.automationStatus, "paused");
  });
});
