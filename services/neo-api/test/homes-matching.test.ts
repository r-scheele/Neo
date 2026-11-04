import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, claimNextOutboxCommand, failOutboxCommand, getOutboxCommand } from "../src/shared/durable-queue";
import type { UploadStorage } from "../src/shared/uploads";
import {
  withdrawHomesInterest,
  confirmHomesInterest,
  confirmHomesListerConsent,
  deliverHomesDomainNotification,
  deliverHomesMatchAlert,
  evaluateHomesListingMatches,
  evaluateHomesSearchMatches,
  homesMetrics,
  queueHomesMatchMediaNotifications,
  stageHomesInterest,
  stageHomesListerConsent,
  type HomesMatchAlertCommandPayload,
  type HomesDomainNotificationCommandPayload,
} from "../src/homes/homes-matching";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  stageHomesListingPublication, updateHomesListingDetails, replaceHomesListingFee, type HomesListing, type HomesListingFee,
} from "../src/homes/homes-listings";
import {
  confirmHomesSearchAction, createOrResumeHomesSearchDraft, stageHomesSearchAction, updateHomesSearch,
} from "../src/homes/homes-searches";
import { mockWhatsAppProvider, type WhatsAppOutboundMessage, type WhatsAppProvider } from "../src/shared/whatsapp";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { confirmHomesAccessGrant, createHomesAccessProduct, stageHomesAccessGrant } from "../src/homes/homes-access";
import { processHomesConversation } from "../src/homes/homes-conversation";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

test("MV-05 matching queues only relevant consented alerts and rechecks eligibility before exact-route delivery", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const delivered: WhatsAppOutboundMessage[] = [];
  const provider: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage(message) { delivered.push(message); return { providerMessageId: "wamid.homes-match", rawPayload: { accepted: true } }; } };
  try {
    const listing = await seedListing(db, "+2348000000071", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const relevant = await seedSearch(db, "+2348000000072", "Gwarinpa, Abuja", 4_000_000_00, true);
    const irrelevant = await seedSearch(db, "+2348000000073", "Wuse 2, Abuja", 1_000_000_00, true);
    await seedSearch(db, "+2348000000074", "Gwarinpa, Abuja", 4_000_000_00, false);
    await seedSearch(db, "+2348000000078", "Gwarinpa, Lagos", 4_000_000_00, true);
    const evaluated = await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "listing-published", traceId: "trace-match", now: "2026-08-03T13:00:00.000Z" });
    assert.equal(evaluated.eligible.length, 1);
    assert.equal(evaluated.eligible[0]?.subscriptionId, relevant.id);
    assert.equal(evaluated.queuedAlerts, 1);
    const product = await createHomesAccessProduct(db, { tenantId: "neo-homes", code: "instant-24h", version: 1, durationHours: 24, benefits: ["instant_alerts", "early_access"], status: "active", now: "2026-08-03T13:00:10.000Z" });
    const access = await stageHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", participantId: irrelevant.participantId, actorId: "+2348000000073", conversationIdentity: "homes-primary:+2348000000073", productId: product.id, source: "promotion", sourceEventId: "access-review", traceId: "trace-access", expiresAt: "2026-08-03T13:20:00.000Z", now: "2026-08-03T13:00:20.000Z" });
    await confirmHomesAccessGrant(db, { enabled: true, tenantId: "neo-homes", grantId: access.grant.id, participantId: irrelevant.participantId, actorId: "+2348000000073", conversationIdentity: "homes-primary:+2348000000073", token: access.token, confirmationEventId: "access-confirm", traceId: "trace-access-confirm", now: "2026-08-03T13:00:30.000Z" });
    const afterAccess = await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "listing-published-retry", traceId: "trace-match-retry", now: "2026-08-03T13:01:00.000Z" });
    assert.equal(afterAccess.queuedAlerts, 0);
    assert.equal(afterAccess.eligible.length, 1);
    assert.equal(afterAccess.eligible[0]?.subscriptionId, relevant.id);

    const alert = await db.queryOne<{ id: string; outbox_command_id: string }>("SELECT id, outbox_command_id FROM homes_match_alerts");
    assert.ok(alert);
    const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert.outbox_command_id);
    // Free matching waits the standard 30 minutes before the alert may go out.
    context.mock.timers.setTime(Date.parse(command.nextAttemptAt));
    await deliverHomesMatchAlert(db, command, provider);
    assert.equal(delivered.length, 1);
    assert.ok((delivered[0]?.body ?? "").length <= 1024);
    assert.equal(delivered[0]?.channelAddress?.routeId, "homes-primary");
    assert.equal(delivered[0]?.channelAddress?.phoneNumberId, "phone-homes");
    assert.doesNotMatch(delivered[0]?.body ?? "", /9\.0765|7\.3986|2348000000071/);
    assert.match(delivered[0]?.body ?? "", /Two-bedroom flat/i);
    assert.match(delivered[0]?.body ?? "", /Gwarinpa, Abuja/i);
    assert.match(delivered[0]?.body ?? "", /₦3,500,000 annual/i);
    assert.match(delivered[0]?.body ?? "", /2026-09-01/i);
    assert.match(delivered[0]?.body ?? "", /straight-line|area/i);
    assert.match(delivered[0]?.body ?? "", /never guaranteed/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_match_alerts"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_matches"))?.count, 1);
  } finally { await db.close(); }
});

test("MV-05 a newly active search evaluates already-published listings without re-evaluating other searches", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000075", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const relevant = await seedSearch(db, "+2348000000076", "Gwarinpa", 4_000_000_00, true);
    const other = await seedSearch(db, "+2348000000077", "Gwarinpa, Abuja", 4_000_000_00, true);

    const evaluated = await evaluateHomesSearchMatches(db, {
      tenantId: "neo-homes", subscriptionId: relevant.id, routeId: "homes-primary",
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
      sourceEventId: "search-activated", traceId: "trace-search-activated", now: "2026-08-03T13:00:00.000Z",
    });

    assert.deepEqual(evaluated.eligible.map((match) => match.subscriptionId), [relevant.id]);
    assert.equal(evaluated.queuedAlerts, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_matches WHERE subscription_id = $1", [other.id]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_match_alerts"))?.count, 1);
    assert.equal((await db.queryOne<{ listing_id: string }>("SELECT listing_id FROM homes_matches"))?.listing_id, listing.id);
  } finally { await db.close(); }
});

test("MV-03 a published listing can be withdrawn through its Homes conversation and is excluded from later searches", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000000078";
    const listing = await seedListing(db, phone, "Gwarinpa, Abuja", 9.0765, 7.3986);
    const withdrawn = await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: "withdraw-published", traceId: "trace-withdraw-published",
      event: { eventId: "withdraw-published", providerMessageId: "withdraw-published", fromPhoneNumber: phone, messageType: "text", body: "withdraw listing", rawPayload: {} },
      provider: mockWhatsAppProvider, now: "2026-08-03T13:00:00.000Z",
    });
    assert.equal(withdrawn.outcome, "homes_listing_withdrawn");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_listings WHERE id = $1", [listing.id]))?.status, "withdrawn");

    const seeker = await seedSearch(db, "+2348000000079", "Gwarinpa, Abuja", 4_000_000_00, true);
    const evaluated = await evaluateHomesSearchMatches(db, {
      tenantId: "neo-homes", subscriptionId: seeker.id, routeId: "homes-primary",
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
      sourceEventId: "search-after-withdrawal", traceId: "trace-search-after-withdrawal", now: "2026-08-03T13:01:00.000Z",
    });
    assert.deepEqual(evaluated, { eligible: [], queuedAlerts: 0 });
  } finally { await db.close(); }
});

test("MV-05 interest and introduction require current seeker and lister consent and end after one idempotent introduction", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000081", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000082", "Gwarinpa, Abuja", 4_000_000_00, true);
    const match = (await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "pub-intro", traceId: "trace-intro", now: "2026-08-03T14:00:00.000Z" })).eligible[0]!;
    const interest = await stageHomesInterest(db, { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: search.participantId, actorId: "+2348000000082", conversationIdentity: "homes-primary:+2348000000082", sourceEventId: "interest-review", traceId: "trace-interest", expiresAt: "2026-08-03T14:20:00.000Z", now: "2026-08-03T14:01:00.000Z" });
    assert.equal((await stageHomesInterest(db, { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: search.participantId, actorId: "+2348000000082", conversationIdentity: "homes-primary:+2348000000082", sourceEventId: "interest-review-retry", traceId: "trace-interest", expiresAt: "2026-08-03T14:20:00.000Z", now: "2026-08-03T14:02:00.000Z" })).token, interest.token);
    await assert.rejects(() => confirmHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId, actorId: "+2348000000099", conversationIdentity: "homes-primary:+2348000000082", token: interest.token, confirmationEventId: "wrong-seeker", traceId: "trace-wrong", now: "2026-08-03T14:03:00.000Z" }), /does not match/);
    const expressed = await confirmHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId, actorId: "+2348000000082", conversationIdentity: "homes-primary:+2348000000082", token: interest.token, confirmationEventId: "interest-confirm", traceId: "trace-interest-confirm", now: "2026-08-03T14:04:00.000Z" });
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
    const consent = await stageHomesListerConsent(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: expressed.listerParticipantId, actorId: "+2348000000081", conversationIdentity: "homes-primary:+2348000000081", expiresAt: "2026-08-03T14:30:00.000Z", now: "2026-08-03T14:05:00.000Z" });
    assert.doesNotMatch(consent.summary, /2348000000081|2348000000082/);
    const introduced = await confirmHomesListerConsent(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: expressed.listerParticipantId, actorId: "+2348000000081", conversationIdentity: "homes-primary:+2348000000081", token: consent.token, confirmationEventId: "lister-consent", traceId: "trace-consent", now: "2026-08-03T14:06:00.000Z" });
    assert.equal(introduced.seekerPhone, "+2348000000082");
    assert.equal(introduced.listerPhone, "+2348000000081");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introduction_consents WHERE status = 'consented'"))?.count, 2);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_matches WHERE id = $1", [match.id]))?.status, "introduced");
    await assert.rejects(() => confirmHomesListerConsent(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: expressed.listerParticipantId, actorId: "+2348000000081", conversationIdentity: "homes-primary:+2348000000081", token: consent.token, confirmationEventId: "lister-consent-retry", traceId: "trace-consent" }), /no longer open/);
    await assert.rejects(() => withdrawHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId, sourceEventId: "withdraw-after-introduction", traceId: "withdraw-after-introduction" }), /cannot be withdrawn/);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_matches WHERE id = $1", [match.id]))?.status, "introduced");
    const metrics = await homesMetrics(db, "neo-homes");
    assert.equal(metrics.introductions, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-07 privacy deletion clears Homes subscriptions and suppresses derived matching state", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000091", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000092", "Gwarinpa, Abuja", 4_000_000_00, true);
    await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "privacy-match", traceId: "trace-privacy-match", now: "2026-08-03T15:00:00.000Z" });
    const result = await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId: search.participantId, actorId: "privacy-fulfilment", sourceEventId: "privacy-delete", traceId: "trace-privacy-delete", now: "2026-08-03T15:01:00.000Z" });
    assert.equal(result.searchesDeleted, 1);
    assert.equal(result.alertsSuppressed, 1);
    assert.deepEqual(await db.queryOne("SELECT status, area_label, reference_latitude, max_upfront_minor_units, unresolved_budget_minor_units, notification_consent FROM homes_search_subscriptions WHERE id = $1", [search.id]), { status: "deleted", area_label: null, reference_latitude: null, max_upfront_minor_units: null, unresolved_budget_minor_units: null, notification_consent: false });
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts"))?.status, "suppressed");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_matches"))?.status, "stale");
    assert.match((await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1", [search.participantId]))!.canonical_phone, /^deleted:[a-f0-9]{64}$/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  } finally { await db.close(); }
});

test("MV-07 an ambiguous Homes alert stays pending while its exact command enters reconciliation", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000093", "Gwarinpa, Abuja", 9.0765, 7.3986);
    await seedSearch(db, "+2348000000094", "Gwarinpa, Abuja", 4_000_000_00, true);
    await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "ambiguous-match", traceId: "trace-ambiguous", now: "2026-08-03T16:00:00.000Z" });
    const claimed = await claimNextOutboxCommand(db, "homes-ambiguous-worker", { now: "2099-08-03T16:01:00.000Z" });
    assert.ok(claimed);
    const provider: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage() { throw new AmbiguousProviderError("Meta may have accepted this Homes alert."); } };
    let failure: unknown;
    context.mock.timers.setTime(Date.parse(claimed.nextAttemptAt));
    try { await deliverHomesMatchAlert(db, claimed as typeof claimed & { payload: HomesMatchAlertCommandPayload }, provider); } catch (error) { failure = error; }
    assert.ok(failure instanceof AmbiguousProviderError);
    const reconciliating = await failOutboxCommand(db, claimed, failure, "2099-08-03T16:01:01.000Z");
    assert.equal(reconciliating.status, "reconciling");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts"))?.status, "pending");
  } finally { await db.close(); }
});

test("MV-05 the interest and mutual-consent introduction loop completes through Homes WhatsApp actions", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const sent: WhatsAppOutboundMessage[] = [];
  const uploaded: Array<{ contentType: string; fileName: string; byteSize: number }> = [];
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    uploadMedia(file) { uploaded.push({ contentType: file.contentType, fileName: file.fileName, byteSize: file.data.byteLength }); return { mediaId: `homes-media-${uploaded.length}` }; },
    sendMessage(message) { sent.push(message); return { providerMessageId: `wamid.connection-${sent.length}`, rawPayload: { accepted: true } }; },
  };
  const channelAddress = { businessAccountId: "waba-homes", phoneNumberId: "phone-homes", routeId: "homes-primary" };
  const turn = async (phone: string, body: string, sequence: number) => await processHomesConversation(db, {
    tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: `connection-${sequence}`,
    traceId: `trace-connection-${sequence}`, event: { eventId: `connection-${sequence}`, providerMessageId: `connection-${sequence}`, fromPhoneNumber: phone,
      messageType: "interactive", body, rawPayload: {}, channelAddress }, provider, now: new Date(Date.UTC(2026, 7, 3, 17, sequence)).toISOString(),
  });
  try {
    const listing = await seedListing(db, "+2348000000095", "Gwarinpa, Abuja", 9.0765, 7.3986);
    await seedSearch(db, "+2348000000096", "Gwarinpa, Abuja", 4_000_000_00, true);
    await db.execute("UPDATE homes_listings SET matched_media_permission=TRUE WHERE id=$1", [listing.id]);
    const match = (await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress, sourceEventId: "connection-match", traceId: "trace-connection-match", now: "2026-08-03T17:00:00.000Z" })).eligible[0]!;
    const interestReview = await turn("+2348000000096", `homes:interest:${match.id}`, 1);
    const interestToken = interestReview.message.interactive?.type === "button" ? interestReview.message.interactive.buttons[0]?.id : undefined;
    assert.ok(interestToken);
    const expressed = await turn("+2348000000096", interestToken, 2);
    assert.equal(expressed.outcome, "homes_interest_expressed");
    const mediaCommands = await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-match-media:%' ORDER BY id");
    assert.equal(mediaCommands.length, 1);
    for (const command of mediaCommands) await deliverHomesDomainNotification(db, await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, command.id), provider, storage, { baseUrl: "https://homes.test", secret: "test-homes-native-secret" });
    assert.equal(uploaded.length, 0, "original private bytes are never uploaded directly");
    const photo = sent.at(-1)!;
    assert.equal(photo.messageType, "image");
    assert.match(photo.mediaUrl ?? "", /^https:\/\/homes.test\/homes\/photos\//);
    assert.match(photo.body ?? "", /Here's a two-bedroom flat/);
    assert.equal(photo.interactive?.type, "button");
    assert.equal(photo.interactive?.type === "button" && photo.interactive.buttons.some(button => button.title === "View costs"), true);
    assert.doesNotMatch(photo.body ?? "", /9\.0765|7\.3986|2348000000095/);
    const mediaCommand = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, mediaCommands[0]!.id);
    const before = sent.length;
    const queueInput = { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: match.seekerParticipantId, routeId: "homes-primary", channelAddress, traceId: "media-preferences" };
    await db.execute("INSERT INTO homes_media_preference (tenant_id,participant_id,mode,updated_at) VALUES ($1,$2,'data_light',$3)", ["neo-homes", match.seekerParticipantId, new Date().toISOString()]);
    assert.deepEqual(await queueHomesMatchMediaNotifications(db, queueInput), []);
    await deliverHomesDomainNotification(db, mediaCommand, provider, storage, { baseUrl: "https://homes.test", secret: "test-homes-native-secret" });
    assert.equal(sent.length, before, "a changed media preference suppresses a queued cover photo");
    await db.execute("DELETE FROM homes_media_preference WHERE tenant_id=$1 AND participant_id=$2", ["neo-homes", match.seekerParticipantId]);
    await db.execute("UPDATE homes_listings SET matched_media_permission=FALSE WHERE id=$1", [listing.id]);
    assert.deepEqual(await queueHomesMatchMediaNotifications(db, queueInput), []);
    await deliverHomesDomainNotification(db, mediaCommand, provider, storage, { baseUrl: "https://homes.test", secret: "test-homes-native-secret" });
    assert.equal(sent.length, before, "supplier revocation suppresses already queued media");
    await db.execute("UPDATE homes_listings SET matched_media_permission=TRUE, matched_video_permission=TRUE WHERE id=$1", [listing.id]);
    assert.equal(mediaCommand.payload.kind, "match_media");
    if (mediaCommand.payload.kind === "match_media") {
      await db.execute("UPDATE homes_listing_media SET media_type='video',content_type='video/mp4' WHERE id=$1", [mediaCommand.payload.mediaId]);
      await deliverHomesDomainNotification(db, mediaCommand, provider, storage, { baseUrl: "https://homes.test", secret: "test-homes-native-secret" });
      assert.equal(sent.length, before, "legacy queued videos stay request-only even with supplier permission");
      assert.equal(uploaded.length, 0);
    }
    const consentCommandRow = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-lister-consent:%'");
    assert.ok(consentCommandRow);
    await deliverHomesDomainNotification(db, await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, consentCommandRow.id), provider);
    const consentMessage = sent.at(-1);
    const consentButton = consentMessage?.interactive?.type === "button" ? consentMessage.interactive.buttons[0]?.id : undefined;
    assert.ok(consentButton);
    const consentReview = await turn("+2348000000095", consentButton, 3);
    const consentToken = consentReview.message.interactive?.type === "button" ? consentReview.message.interactive.buttons[0]?.id : undefined;
    assert.ok(consentToken);
    const kept = await turn("+2348000000095", "homes:connection:not-now", 4);
    assert.equal(kept.outcome, "homes_connection_review_kept");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
    const introduced = await turn("+2348000000095", consentToken, 5);
    assert.equal(introduced.outcome, "homes_introduction_created");
    const introCommands = await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-introduction:%' ORDER BY id");
    assert.equal(introCommands.length, 2);
    for (const command of introCommands) await deliverHomesDomainNotification(db, await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, command.id), provider);
    assert.equal(sent.slice(-2).every((message) => /terminal MVP outcome/.test(message.body ?? "")), true);
    assert.deepEqual(new Set(sent.slice(-2).map((message) => message.channelAddress?.phoneNumberId)), new Set(["phone-homes"]));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
  } finally { await db.close(); }
});

async function seedListing(db: AppDatabase, phone: string, area: string, latitude: number, longitude: number, details: Partial<Pick<HomesListing, "apartmentType" | "rentMinorUnits" | "rentPeriod" | "rentPeriodsDueUpfront">> = {}, fees: Pick<HomesListingFee, "label" | "amountMinorUnits" | "cadence" | "dueTiming" | "refundable" | "periodsDueUpfront">[] = []) {
  const created = await createOrResumeHomesListingDraft(db, { tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-08-03T10:00:00.000Z" });
  const scope = { tenantId: "neo-homes", actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude, longitude, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, ...details, feesConfirmed: fees.length === 0, availabilityDate: "2026-09-01", areaLabel: area, sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  for (const fee of fees) listing = await replaceHomesListingFee(db, { ...scope, expectedVersion: listing.version, ...fee, sourceEventId: `fee:${phone}:${fee.label}`, traceId: `fee:${phone}`, now: "2026-08-03T10:02:10.000Z" });
  if (fees.length) listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, feesConfirmed: true, sourceEventId: `fees-complete:${phone}`, traceId: `fees-complete:${phone}`, now: "2026-08-03T10:02:20.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-08-03T10:06:00.000Z" });
}

async function seedSearch(db: AppDatabase, phone: string, area: string, maximum: number, consent: boolean, budget: "legacy" | "upfront" | "monthly" = "legacy", apartmentType = "Two-bedroom flat") {
  const created = await createOrResumeHomesSearchDraft(db, { tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `search:${phone}`, traceId: `trace:search:${phone}`, now: "2026-08-03T11:00:00.000Z" });
  const scope = { tenantId: "neo-homes", actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  const search = await updateHomesSearch(db, { ...scope, expectedVersion: 1, apartmentType, areaLabel: area, ...(budget === "upfront" ? { maxUpfrontMinorUnits: maximum } : { maxRentMinorUnits: maximum, maxRentPeriod: budget === "monthly" ? "monthly" as const : "annual" as const, ...(budget === "legacy" ? { feeTreatment: "rent_plus_disclosed_fees" as const } : {}) }), moveInStart: "2026-09-01", moveInEnd: "2026-09-30", mobilityPreferenceConfirmed: true, notificationPreference: "standard", notificationConsent: consent, expiresAt: "2026-10-01T00:00:00.000Z", sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-08-03T11:01:00.000Z" });
  if (!consent) return { ...search, participantId: created.participant.id };
  const review = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: `search-review:${phone}`, traceId: `trace:search-review:${phone}`, expiresAt: "2026-08-03T11:30:00.000Z", now: "2026-08-03T11:02:00.000Z" });
  const active = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${phone}`, traceId: `trace:search-activate:${phone}`, now: "2026-08-03T11:03:00.000Z" });
  return { ...active, participantId: created.participant.id };
}

test("Homes matching enforces upfront cash separately from rent and preserves legacy fee limits", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const cases = [
    { label: "total only fits", maximum: 400_000_000, budget: "upfront" as const, details: {}, fees: [], expected: 1 },
    { label: "two years exceeds cash", maximum: 400_000_000, budget: "upfront" as const, details: { rentPeriodsDueUpfront: 2 }, fees: [], expected: 0 },
    { label: "unknown rent due", maximum: 400_000_000, budget: "upfront" as const, details: { rentPeriodsDueUpfront: 0 }, fees: [], expected: 0 },
    { label: "unknown fee timing", maximum: 400_000_000, budget: "upfront" as const, details: {}, fees: [{ label: "Service", amountMinorUnits: 10_000_000, cadence: "annual" as const, dueTiming: "unknown" as const }], expected: 0 },
    { label: "unknown recurring upfront quantity", maximum: 400_000_000, budget: "upfront" as const, details: {}, fees: [{ label: "Service", amountMinorUnits: 10_000_000, cadence: "monthly" as const, dueTiming: "upfront" as const }], expected: 0 },
    { label: "multiple recurring upfront periods exceed cap", maximum: 400_000_000, budget: "upfront" as const, details: {}, fees: [{ label: "Service", amountMinorUnits: 20_000_000, cadence: "monthly" as const, dueTiming: "upfront" as const, periodsDueUpfront: 3 }], expected: 0 },
    { label: "refundable cash exceeds cap", maximum: 360_000_000, budget: "upfront" as const, details: {}, fees: [{ label: "Deposit", amountMinorUnits: 20_000_000, cadence: "one_time" as const, dueTiming: "upfront" as const, refundable: true }], expected: 0 },
    { label: "annual rent within monthly cap", maximum: 30_000_000, budget: "monthly" as const, details: {}, fees: [], expected: 1 },
    { label: "monthly rent within annual cap", maximum: 400_000_000, budget: "legacy" as const, details: { rentMinorUnits: 30_000_000, rentPeriod: "monthly" as const, rentPeriodsDueUpfront: 12 }, fees: [], expected: 1 },
    { label: "legacy combined fees exceed cap", maximum: 360_000_000, budget: "legacy" as const, details: {}, fees: [{ label: "Service", amountMinorUnits: 20_000_000, cadence: "annual" as const, dueTiming: "upfront" as const }], expected: 0 },
  ];
  for (const entry of cases) {
    const db = openTestDatabase();
    await runMigrations(db);
    try {
      const listing = await seedListing(db, "+2348000000083", "Gwarinpa", 9.0765, 7.3986, entry.details, entry.fees);
      await seedSearch(db, "+2348000000084", "Gwarinpa", entry.maximum, true, entry.budget);
      const input = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "cost-match", traceId: "cost-match", now: "2026-08-03T13:00:00.000Z" };
      const result = await evaluateHomesListingMatches(db, input);
      assert.equal(result.eligible.length, entry.expected, entry.label);
      assert.equal((await evaluateHomesListingMatches(db, input)).queuedAlerts, 0, `${entry.label}: retry`);
      if (entry.expected) {
        const alert = await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts");
        const sent: WhatsAppOutboundMessage[] = [];
        const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert!.outbox_command_id);
        context.mock.timers.setTime(Date.parse(command.nextAttemptAt));
        await deliverHomesMatchAlert(db, command, { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: "cost-card", rawPayload: {} }; } });
        assert.match(sent[0]!.body ?? "", /Upfront:.*total \(supplier-reported\)/, entry.label);
      }
    } finally { await db.close(); }
  }
});


test("matching connects word and numeric bedrooms without matching unrelated apartment types", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000501", "Jabi, Abuja near FMC", 9.0646, 7.421, { apartmentType: "one-bedroom flat", rentMinorUnits: 200_000_000 });
    const studio = await seedListing(db, "+2348000000502", "Jabi, Abuja", 9.065, 7.422, { apartmentType: "studio apartment", rentMinorUnits: 200_000_000 });
    for (const [index, apartmentType, expected] of [[3, "1 bedroom flat", listing.id], [4, "11 bedroom flat", undefined], [5, "self-contained", undefined], [6, "studio apartment", studio.id]] as const) {
      const search = await seedSearch(db, `+234800000050${index}`, "Jabi", 200_000_000, true, "legacy", apartmentType);
      const result = await evaluateHomesSearchMatches(db, { tenantId: "neo-homes", subscriptionId: search.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: `type-match-${index}`, traceId: `type-match-${index}`, now: "2026-08-03T12:00:00.000Z" });
      assert.deepEqual(result.eligible.map(match => match.listingId), expected ? [expected] : [], apartmentType);
    }
  } finally { await db.close(); }
});
