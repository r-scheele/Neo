import { confirmFixtureRentalCosts } from "../../../platform/neo-api/test/homes-rental-cost-fixture";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import type { UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import { processHomesConversation, processHomesSupplyConversation } from "../src/homes-conversation";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent, type WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

test("Homes entry gives seekers, movers, and agents one plain-language starting point", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const invoke = async (phone: string, sourceEventId: string, body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => await processHomesConversation(db, {
    tenantId: "neo-homes",
    conversationIdentity: `homes-primary:${phone}`,
    routeId: "homes-primary",
    sourceEventId,
    traceId: `trace:${sourceEventId}`,
    event: { eventId: sourceEventId, providerMessageId: sourceEventId, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
    provider: mockWhatsAppProvider,
    now: "2026-08-11T10:00:00.000Z",
  });
  try {
    const phone = "+2348000000048";
    const menu = await invoke(phone, "entry-help", "help", "interactive");
    assert.equal(menu.outcome, "homes_entry_menu");
    assert.equal(menu.message.body, "Hi, I’m Neo. Tell me what you need, or choose an option below.");
    assert.equal(menu.message.messageType, "interactive");
    assert.deepEqual(menu.message.interactive?.type === "button" ? menu.message.interactive.buttons.map((button) => button.title) : [], ["Find an apartment", "List an apartment", "Help"]);

    const clarification = await invoke(phone, "entry-clarification", "What can you do?");
    assert.equal(clarification.message.body, "I’m Neo. I can help you find an apartment or list one you are moving out of or represent. Tap a choice or tell me what you need.");

    const agent = await invoke(phone, "entry-list", "List an apartment", "interactive");
    assert.equal(agent.outcome, "homes_listing_started");
    assert.match(agent.message.body ?? "", /location/i);

    const seeker = await invoke(phone, "entry-find", "Find an apartment", "interactive");
    assert.equal(seeker.outcome, "homes_search_started");
    assert.match(seeker.message.body ?? "", /type of apartment/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_participants"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-03 WhatsApp supply resumes one private draft and publishes only the reviewed version", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const objects = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async get(key) { const value = objects.get(key); if (!value) throw new Error("missing"); return value; },
    async put(key, file) { objects.set(key, file.data); },
    async remove(key) { objects.delete(key); },
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypisom00000000")]);
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    async downloadMedia(media) {
      return media.kind === "video"
        ? { data: mp4, contentType: "video/mp4", fileName: "walkthrough.mp4" }
        : { data: jpeg, contentType: "image/jpeg", fileName: "home.jpg" };
    },
  };
  let sequence = 0;
  const turn = async (event: Partial<WhatsAppInboundWebhookEvent>) => {
    sequence += 1;
    const full: WhatsAppInboundWebhookEvent = {
      eventId: `event-${sequence}`,
      providerMessageId: `wamid-${sequence}`,
      fromPhoneNumber: "+2348000000051",
      messageType: "text",
      rawPayload: {},
      ...event,
    };
    return await processHomesSupplyConversation(db, {
      tenantId: "neo-homes",
      conversationIdentity: "homes-primary:+2348000000051",
      routeId: "homes-primary",
      sourceEventId: full.eventId,
      traceId: `trace-${sequence}`,
      event: full,
      provider,
      uploadStorage: storage,
      now: new Date(Date.UTC(2026, 7, 3, 10, sequence)).toISOString(),
    });
  };

  try {
    assert.match((await turn({ body: "I'm moving out of my apartment" })).message.body ?? "", /location/i);
    assert.equal((await turn({ body: "Gwarinpa, Abuja" })).outcome, "homes_listing_progress");
    const resumed = await turn({ body: "hello" });
    assert.equal(resumed.outcome, "homes_listing_progress");
    assert.match(resumed.message.body ?? "", /location/i);
    assert.equal((await turn({ messageType: "location", location: { latitude: 9.0765, longitude: 7.3986 } })).outcome, "homes_listing_progress");
    await turn({ body: "Two-bedroom flat" });
    await turn({ body: "₦3.5m annual" });
    await turn({ body: "1 year upfront" });
    await turn({ body: "Service charge annual 1 year upfront ₦250,000 non-refundable" });
    await turn({ body: "Caution deposit ₦50,000 one-time upfront refundable" });
    const feesPrompt = await turn({ body: "No more fees" });
    assert.match(feesPrompt.message.body ?? "", /available/i);
    await turn({ body: "2026-09-01" });
    const interior = await turn({ messageType: "video", body: "walkthrough", media: { id: "media-walkthrough", kind: "video", mimeType: "video/mp4" } });
    assert.match(interior.message.body ?? "", /exterior|surroundings/i);
    const costsPrompt = await turn({ messageType: "image", body: "outside", media: { id: "media-exterior", kind: "image", mimeType: "image/jpeg" } });
    assert.match(costsPrompt.message.body ?? "", /itemised Total package/);
    const captured = await db.queryOne<{ id: string; owner_participant_id: string; conversation_identity: string }>("SELECT id,owner_participant_id,conversation_identity FROM homes_listings WHERE source_route_id='homes-primary'");
    await confirmFixtureRentalCosts(db, { tenantId: "neo-homes", actorId: "+2348000000051", ownerParticipantId: captured!.owner_participant_id, listingId: captured!.id, conversationIdentity: captured!.conversation_identity }, "2026-08-03T10:14:30.000Z");
    const review = await turn({ body: "resume" });
    assert.equal(review.outcome, "homes_listing_review_ready");
    assert.equal(review.message.messageType, "interactive");
    assert.ok((review.message.body ?? "").length <= 1024);
    assert.match(review.message.body ?? "", /Total package: ₦3,800,000/);
    assert.match(review.message.body ?? "", /Caution fee.*refundable/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_fees"))?.count, 2);
    assert.deepEqual(await db.queryOne("SELECT label, amount_minor_units, upfront_periods FROM homes_listing_fees WHERE label = $1", ["Service charge"]), { label: "Service charge", amount_minor_units: 25_000_000, upfront_periods: 1 });
    assert.doesNotMatch(review.message.body ?? "", /9\.0765|7\.3986|media-walkthrough|homes\//);
    const publishToken = review.message.interactive?.type === "button" ? review.message.interactive.buttons[0]?.id : undefined;
    assert.ok(publishToken);

    const stale = `${publishToken!.slice(0, -1)}${publishToken!.endsWith("0") ? "1" : "0"}`;
    assert.equal((await turn({ messageType: "interactive", body: stale })).outcome, "homes_listing_confirmation_rejected");
    const published = await turn({ messageType: "interactive", body: publishToken });
    assert.equal(published.outcome, "homes_listing_published");
    assert.match(published.message.body ?? "", /published on Neo for free/);
    assert.equal((await turn({ messageType: "interactive", body: publishToken })).outcome, "homes_entry_clarification");

    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listings"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_media"))?.count, 2);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_events WHERE event_type = 'listing_published'"))?.count, 1);
    assert.equal(objects.size, 2);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("MV-03 private media retries are idempotent and never bind across owners", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);
  const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    async downloadMedia() { return { data: jpeg, contentType: "image/jpeg", fileName: "inside.jpg" }; },
  };
  const invoke = async (phone: string, sourceEventId: string, event: Partial<WhatsAppInboundWebhookEvent>) => await processHomesSupplyConversation(db, {
    tenantId: "neo-homes",
    conversationIdentity: `homes-primary:${phone}`,
    routeId: "homes-primary",
    sourceEventId,
    traceId: `trace:${sourceEventId}`,
    event: { eventId: sourceEventId, providerMessageId: sourceEventId, fromPhoneNumber: phone, messageType: "text", rawPayload: {}, ...event },
    provider,
    uploadStorage: storage,
    now: "2026-08-03T12:00:00.000Z",
  });
  try {
    const owner = "+2348000000052";
    await invoke(owner, "owner-start", { body: "I'm moving out" });
    await invoke(owner, "owner-area", { body: "Wuse 2, Abuja" });
    await invoke(owner, "owner-location", { messageType: "location", location: { latitude: 9.08, longitude: 7.48 } });
    await invoke(owner, "owner-type", { body: "Studio" });
    await invoke(owner, "owner-rent", { body: "₦500,000 monthly" });
    await invoke(owner, "owner-upfront", { body: "1 month upfront" });
    await invoke(owner, "owner-fees", { body: "No fees" });
    await invoke(owner, "owner-date", { body: "2026-10-01" });
    const mediaEvent = { messageType: "image" as const, media: { id: "shared-media-id", kind: "image" as const }, body: "inside" };
    await invoke(owner, "owner-media", mediaEvent);
    await invoke(owner, "owner-media", mediaEvent);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_media"))?.count, 1);

    const other = "+2348000000053";
    await invoke(other, "other-start", { body: "I'm moving out" });
    await invoke(other, "other-area", { body: "Wuse, Abuja" });
    await invoke(other, "other-location", { messageType: "location", location: { latitude: 9.09, longitude: 7.49 } });
    await invoke(other, "other-type", { body: "Studio" });
    await invoke(other, "other-rent", { body: "₦500,000 monthly" });
    await invoke(other, "other-upfront", { body: "unknown" });
    await invoke(other, "other-fees", { body: "No fees" });
    await invoke(other, "other-date", { body: "2026-10-01" });
    assert.equal((await invoke(other, "other-media", mediaEvent)).outcome, "homes_listing_input_rejected");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_media"))?.count, 1);
  } finally {
    await db.close();
  }
});
