import "../../../platform/neo-api/test/support/block-network";
import { confirmFixtureRentalCosts } from "../../../platform/neo-api/test/homes-rental-cost-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { WITHHELD_MESSAGE, WITHHELD_IDENTITY_MESSAGE } from "../../../platform/neo-api/src/shared/secret-redaction";

import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import type { UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import { processHomesConversation, processHomesSupplyConversation } from "../src/homes-conversation";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent, type WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import type { ChannelRoute } from "../../../platform/neo-api/src/shared/platform/channel-routing";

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
    assert.equal(menu.message.body, "Hi, I’m Neo. I’m still being tested, so I can’t promise what I can do yet. Tell me what you need.");
    assert.equal(menu.message.messageType, "text", "no unconfirmed feature is offered as a button");

    const clarification = await invoke(phone, "entry-clarification", "What can you do?");
    assert.equal(clarification.message.body, menu.message.body);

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
    const ambiguousRent = await turn({ body: "2 years annual" });
    assert.match(ambiguousRent.message.body ?? "", /send the rent with monthly or annual/i);
    const rentRange = await turn({ body: "1.5-2m annual" });
    assert.match(rentRange.message.body ?? "", /₦1,500,000 or ₦2,000,000/);
    await turn({ body: "call 08031234567 asking price is 3.5mil annual" });
    await turn({ body: "1 year upfront" });
    await turn({ body: "Service charge 250,000 annual 1 year included from January 2027 non-refundable" });
    assert.equal((await turn({ body: "Can I add a photo now?" })).writes, 0);
    await turn({ body: "Cleaning fee 20k" });
    await turn({ body: "Cleaning fee 0." });
    assert.equal(await db.queryOne("SELECT id FROM homes_listing_fees WHERE label = 'Cleaning fee'"), undefined);
    const unclearFee = await turn({ body: "Legal fee 2000" });
    assert.match(unclearFee.message.body ?? "", /add ₦ before the exact amount/i);
    assert.equal(unclearFee.writes, 1);
    await turn({ body: "Legal 100000" });
    assert.deepEqual(await db.queryOne("SELECT amount_minor_units FROM homes_listing_fees WHERE label = $1", ["Legal"]), { amount_minor_units: 10_000_000 });
    await turn({ body: "add fee Legal 100000 one-time upfront non-refundable" });
    await turn({ body: "Agency fee unknown" });
    await turn({ body: "Caution deposit ₦50,000, one-time upfront refundable" });
    const blockedFees = await turn({ body: "No more fees.", eventId: "fee-finish-first" });
    assert.match(blockedFees.message.body ?? "", /couldn't read Agency fee/i);
    assert.doesNotMatch(blockedFees.message.body ?? "", /Legal/i);
    assert.match((await turn({ body: "No more fees.", eventId: "fee-finish-first" })).message.body ?? "", /couldn't read Agency fee/i);
    const feesPrompt = await turn({ body: "That's all!" });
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
    assert.match(review.message.body ?? "", /Total package: ₦3,900,000/);
    assert.match(review.message.body ?? "", /Caution fee.*refundable/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listing_fees"))?.count, 3);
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

test("signed Homes WhatsApp entry links the canonical Neo identity Commerce resolves and creates no Commerce records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const route: ChannelRoute = { schemaVersion: "neo-channel-route-v1", routeId: "homes-primary", tenantId: "neo-homes", domain: "homes", channel: "whatsapp",
    provider: "meta", accountId: "homes-account", addressId: "homes-number", environment: "test", enabled: true,
    eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1",
    operationalProfile: { displayAddress: "+2348000074999", credentialProfileId: "homes-local", credentialVersion: "local", featureProfileId: "homes", templateProfileId: "homes", flowProfileId: "homes", evidenceProfileId: "homes" } };
  const invoke = async (phone: string, sourceEventId: string, body: string, signedRoute?: ChannelRoute) => await processHomesConversation(db, {
    tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId, traceId: `trace:${sourceEventId}`,
    event: { eventId: sourceEventId, providerMessageId: sourceEventId, fromPhoneNumber: phone, messageType: "interactive", body, rawPayload: {}, ...(signedRoute ? { channelRoute: signedRoute } : {}) },
    provider: mockWhatsAppProvider, now: "2026-08-11T10:00:00.000Z",
  });
  try {
    const phone = "+2348000074001";
    assert.equal((await invoke(phone, "canonical-list", "List an apartment", route)).outcome, "homes_listing_started");
    assert.equal((await invoke(phone, "canonical-find", "Find an apartment", route)).outcome, "homes_search_started");
    const linked = await db.query<{ id: string; user_id: string | null; phone_number: string; roles_json: string }>(
      "SELECT p.id, p.user_id, u.phone_number, u.roles_json FROM homes_participants p JOIN users u ON u.id = p.user_id WHERE p.canonical_phone = $1", [phone],
    );
    assert.equal(linked.length, 1, "one linked participant for both Homes flows");
    assert.deepEqual([linked[0]!.phone_number, linked[0]!.roles_json], [phone, "[]"]);
    const commerce = await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute({ routeId: "commerce-primary", tenantId: "neo", domain: "commerce" }, "0800 007 4001")!);
    assert.equal(commerce?.userId, linked[0]!.user_id, "Commerce resolves the same canonical user");
    for (const table of ["carts", "orders", "merchants", "chat_sessions"]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count), 0, table);
    }

    // An unsigned event (no route binding) or a route for another tenant stays domain-only.
    await invoke("+2348000074002", "unsigned-list", "List an apartment");
    await invoke("+2348000074003", "foreign-list", "List an apartment", { ...route, tenantId: "other-tenant" });
    assert.deepEqual(await db.query("SELECT canonical_phone, user_id FROM homes_participants WHERE canonical_phone <> $1 ORDER BY canonical_phone", [phone]), [
      { canonical_phone: "+2348000074002", user_id: null }, { canonical_phone: "+2348000074003", user_id: null },
    ]);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count), 1);
  } finally {
    await db.close();
  }
});

test("a template quick reply normalises to interactive and is accepted by the Homes draft-search", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const provider = createMetaWhatsAppProvider({ appSecret: "s", accessToken: "t", phoneNumberId: "p" });
    const rawBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "p" }, messages: [{ id: "wamid.btn", from: "2348000000048", type: "button", button: { payload: "Find an apartment", text: "Find an apartment" } }] } }] }],
    });
    const event = provider.parseInboundWebhook(rawBody);
    assert.equal(event.messageType, "interactive");
    assert.equal(event.body, "Find an apartment");

    const result = await processHomesConversation(db, {
      tenantId: "neo-homes",
      conversationIdentity: "homes-primary:+2348000000048",
      routeId: "homes-primary",
      sourceEventId: "btn",
      traceId: "trace:btn",
      event,
      provider: mockWhatsAppProvider,
      now: "2026-08-11T10:00:00.000Z",
    });
    assert.notEqual(result.outcome, "homes_search_input_unsupported");
  } finally {
    await db.close();
  }
});

test("Homes withheld answers leave the listing, photo request and renter search intact", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  let downloads = 0, saves = 0, sequence = 0;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);
  const owner = "+2348000000052", renter = "+2348000000053";
  const turn = (phone: string, body: string, kind?: "image" | "video" | "location") => {
    const id = "intake-" + ++sequence;
    return processHomesConversation(db, {
      tenantId: "neo-homes", routeId: "homes-primary", conversationIdentity: "homes-primary:" + phone,
      sourceEventId: id, traceId: id, now: "2026-08-03T12:00:00.000Z",
      event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, body, messageType: kind ?? "text",
        location: kind === "location" ? { latitude: 9.08, longitude: 7.48 } : undefined,
        media: kind && kind !== "location" ? { id, kind } : undefined, rawPayload: {} },
      provider: { ...mockWhatsAppProvider, async downloadMedia() {
        downloads++;
        return { data: jpeg, contentType: "image/jpeg", fileName: "inside.jpg" };
      } },
      uploadStorage: { async get() { return jpeg; }, async put() { saves++; }, async remove() {} },
    });
  };
  const snapshot = async () => [
    await db.query("SELECT * FROM homes_listings"),
    await db.query("SELECT * FROM homes_listing_media"),
    await db.query("SELECT * FROM homes_search_subscriptions"),
  ];
  const withheld = async (phone: string, kind?: "image" | "video") => {
    const before = await snapshot();
    for (const marker of [WITHHELD_MESSAGE, WITHHELD_IDENTITY_MESSAGE]) {
      const reply = await turn(phone, marker, kind);
      assert.equal(downloads, 0);
      assert.equal(saves, 0);
      assert.equal(reply.writes, 0);
      assert.match(reply.message.body!, /send.*again.*without/i);
      assert.deepEqual(await snapshot(), before);
    }
  };
  await turn(owner, "I'm moving out");
  await withheld(owner);
  await turn(owner, "Wuse 2, Abuja");
  assert.equal((await snapshot())[0]![0]?.area_label, "Wuse 2, Abuja");
  await turn(owner, "", "location");
  for (const answer of ["Studio", "₦500,000 monthly", "1 month upfront", "No fees"]) await turn(owner, answer);
  assert.match((await turn(owner, "2026-10-01")).message.body!, /interior photo/i);
  await turn(owner, "Add photo");
  await withheld(owner, "image");
  await withheld(owner, "video");
  assert.match((await turn(renter, "Find an apartment")).message.body!, /what type of apartment/i);
  await withheld(renter);
  assert.match((await turn(renter, "Studio")).message.body!, /which area/i);
  await turn(renter, "Gwarinpa, Abuja");
  assert.equal((await snapshot())[2]![0]?.area_label, "Gwarinpa, Abuja");
  assert.match((await turn(owner, "inside", "image")).message.body!, /exterior|surroundings/i);
  assert.equal(downloads, 1);
  assert.equal(saves, 1);
  assert.equal((await snapshot())[1]!.length, 1);
});
