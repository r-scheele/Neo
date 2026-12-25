import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { getChatSession, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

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

async function withDb(fn: (db: AppDatabase) => void | Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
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
    // Row ids are opaque control ids (offerId.index.digest), never the category name.
    assert.ok(rows.every((row) => !["Fashion", "Beauty", "Food", "Gadgets", "Home", "Deals"].includes(row.id)));
    assert.deepEqual(rows.map((row) => row.title), ["Fashion", "Beauty", "Food", "Gadgets", "Home", "Deals"]);

    const metadata = session.metadata as { presentation?: { categoryBrowseOffer?: { controls: unknown[]; interaction: { choices: unknown[] } } } };
    const offer = metadata.presentation?.categoryBrowseOffer;
    assert.ok(offer, "the category offer is stored in existing session metadata");
    assert.equal(offer.interaction.choices.length, 6);
    assert.equal(offer.controls.length, 6);
  });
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
