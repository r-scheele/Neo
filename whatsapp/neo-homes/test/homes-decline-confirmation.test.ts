import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createUser } from "../../../platform/neo-api/src/commerce/commerce";
import { adminSessionContext, adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../../../platform/neo-api/src/commerce/admin-auth";
import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  stageHomesListingPublication, updateHomesListingDetails,
} from "../../../platform/neo-api/src/homes/homes-listings";
import { confirmHomesSearchAction, createOrResumeHomesSearchDraft, stageHomesSearchAction, updateHomesSearch } from "../../../platform/neo-api/src/homes/homes-searches";
import { evaluateHomesSearchMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import { homesOperationsQueue, proposeHomesSelfVisit, requestHomesOperation, requestHomesSelfVisit, updateHomesOperation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import { confirmFixtureRentalCosts } from "../../../platform/neo-api/test/homes-rental-cost-fixture";
import { listActivityHistory } from "../../../platform/neo-api/src/homes/mobile-staff-operations/activity";
import { processHomesConversation } from "../src/homes-conversation";
import { retireShownHomesOffer } from "../src/homes-offers";

const RENTER = "+2348000000931";
const LISTER = "+2348000000930";
const NOW = "2026-10-07T12:00:00.000Z";
const jpeg = await readFile(new URL("../../../landing/assets/neo-homes-conversation-v2-800.jpg", import.meta.url));
const storage = { async get() { return jpeg; }, async put() {}, async remove() {} };

type Result = Awaited<ReturnType<typeof processHomesConversation>>;
type Features = { supply: boolean; demand: boolean; matching: boolean };

const buttons = (result: Result) => result.message.interactive?.type === "button" ? result.message.interactive.buttons : [];
const button = (result: Result, title: string) => {
  const found = buttons(result).find((item) => item.title === title);
  assert.ok(found, `no "${title}" button in ${result.outcome}: ${result.message.body}`);
  return found.id;
};

/** A clock that advances one second per turn, and one chat per phone. */
function chats(db: AppDatabase, clock: { set(value: number): void; skipped: number }) {
  let sequence = 0;
  const delivered: (() => Promise<Result>)[] = [];
  const send = async (phone: string, body: string, features?: Features): Promise<Result> => {
    sequence += 1;
    const id = `decline-${sequence}`;
    const at = Date.parse(NOW) + sequence * 1_000 + clock.skipped;
    clock.set(at);
    const event: WhatsAppInboundWebhookEvent = {
      eventId: id, providerMessageId: id, fromPhoneNumber: phone, body, rawPayload: {},
      messageType: /^(?:[0-9a-f]{32}\.|confirm:|cancel:|homes:)/.test(body) ? "interactive" : "text",
      channelAddress: { businessAccountId: "waba", phoneNumberId: "homes" },
    };
    const deliver = async () => await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: phone === LISTER ? "homes:supplier" : "homes:renter", routeId: "homes-primary",
      sourceEventId: id, traceId: id, event, provider: mockWhatsAppProvider, now: new Date(at).toISOString(), ...(features ? { features } : {}),
    });
    delivered.push(deliver);
    return await deliver();
  };
  /** The worker delivering an earlier event again: same id, same receipt time. */
  return Object.assign(send, { last: () => delivered.at(-1)! });
}

async function completeListing(db: AppDatabase, phone: string, conversationIdentity: string) {
  const created = await createOrResumeHomesListingDraft(db, { tenantId: "neo-homes", phoneNumber: phone, actorId: phone, conversationIdentity, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: "listing", now: NOW });
  const scope = { tenantId: "neo-homes", ownerParticipantId: created.participant.id, actorId: phone, listingId: created.listing.id, conversationIdentity };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude: 9.1, longitude: 7.1, source: "whatsapp_shared_location", sourceEventId: `loc:${phone}`, traceId: "loc", now: NOW });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 300_000_000, rentPeriod: "annual", rentPeriodsDueUpfront: 1, feesConfirmed: true, areaLabel: "Gwarinpa", availabilityDate: "2026-10-08", sourceEventId: `details:${phone}`, traceId: "details", now: NOW });
  for (const classification of ["interior", "exterior"] as const) {
    listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification, provider: "mock", providerMediaId: `${classification}:${phone}`, providerMessageId: `${classification}:${phone}`, sourceEventId: `${classification}:${phone}`, traceId: classification, file: { contentType: "image/jpeg", fileName: "mock.jpg", data: jpeg }, now: NOW })).listing;
  }
  listing = await confirmFixtureRentalCosts(db, scope, NOW);
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: "review", expiresAt: "2026-10-07T12:15:00.000Z", now: NOW });
  return { scope, listing, review };
}

/** A published listing, an active search that matches it, and one staff member. */
async function setup(db: AppDatabase) {
  const supplier = await completeListing(db, LISTER, "homes:supplier");
  const listing = await publishHomesListing(db, { ...supplier.scope, token: supplier.review.token, confirmationEventId: "publish", traceId: "publish", now: NOW });
  const draft = await createOrResumeHomesSearchDraft(db, { tenantId: "neo-homes", phoneNumber: RENTER, actorId: RENTER, conversationIdentity: "homes:renter", sourceRouteId: "homes-primary", sourceEventId: "search", traceId: "search", now: NOW });
  const scope = { tenantId: "neo-homes", participantId: draft.participant.id, actorId: RENTER, subscriptionId: draft.subscription.id, conversationIdentity: "homes:renter" };
  let search = await updateHomesSearch(db, { ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa", maxUpfrontMinorUnits: 400_000_000, moveInStart: "2026-10-08", notificationConsent: true, notificationPreference: "standard", expiresAt: "2026-11-01T12:00:00.000Z", sourceEventId: "criteria", traceId: "criteria", now: NOW });
  const activation = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: "activation", traceId: "activation", expiresAt: "2026-10-07T12:15:00.000Z", now: NOW });
  search = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: activation.token, confirmationEventId: "activate", traceId: "activate", now: NOW });
  const matched = await evaluateHomesSearchMatches(db, { tenantId: "neo-homes", subscriptionId: search.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba", phoneNumberId: "homes" }, sourceEventId: "matches", traceId: "matches", now: NOW });
  return { listing, search, match: matched.eligible[0]!, participantId: draft.participant.id };
}

const open = async (db: AppDatabase, actionType: string) => Number((await db.queryOne<{ count: number }>(
  "SELECT COUNT(*) AS count FROM platform_pending_confirmations WHERE action_type = $1 AND status = 'awaiting_confirmation'", [actionType]))?.count);

async function world(context: test.TestContext, run: (db: AppDatabase, turn: ReturnType<typeof chats>, skip: (ms: number) => void) => Promise<void>) {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const clock = { set: (value: number) => context.mock.timers.setTime(value), skipped: 0 };
    await run(db, chats(db, clock), (ms) => { clock.skipped += ms; });
  } finally { await db.close(); }
}

test("'Not now' on a search action review cancels it: the older button and a typed confirm do nothing", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const status = async () => (await db.queryOne<{ status: string }>("SELECT status FROM homes_search_subscriptions WHERE id = $1", [x.search.id]))?.status;

    const review = await turn(RENTER, "pause search");
    const confirm = button(review, "Confirm pause");
    assert.equal((await turn(RENTER, button(review, "Not now"))).outcome, "homes_search_review_kept");
    assert.equal(await open(db, "pause_search"), 0, "declining cancels the pending confirmation");
    const tapped = await turn(RENTER, confirm);
    assert.equal(tapped.outcome, "homes_search_confirmation_rejected");
    assert.match(tapped.message.body ?? "", /Nothing changed/);
    const typed = await turn(RENTER, "Confirm pause");
    assert.equal(typed.outcome, "homes_confirmation_closed");
    assert.match(typed.message.body ?? "", /no longer open\. Nothing was changed/);
    assert.equal(await status(), "active");

    // Typed "not now" declines too, and a fresh review still works afterwards.
    const second = button(await turn(RENTER, "pause search"), "Confirm pause");
    assert.equal((await turn(RENTER, "not now")).outcome, "homes_search_review_kept");
    assert.equal((await turn(RENTER, second)).outcome, "homes_search_confirmation_rejected");
    assert.equal(await status(), "active");
    const fresh = await turn(RENTER, "pause search");
    assert.equal((await turn(RENTER, button(fresh, "Confirm pause"))).outcome, "homes_search_paused");
    assert.equal(await status(), "paused");
  });
});

test("'Not now' on an interest or contact-sharing review cancels it, and it can be reviewed again", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const interests = async () => (await db.query<{ status: string }>("SELECT status FROM homes_interests")).map((row) => row.status);

    const review = await turn(RENTER, `homes:interest:${x.match.id}`);
    const confirm = button(review, "Confirm interest");
    assert.equal((await turn(RENTER, button(review, "Not now"))).outcome, "homes_connection_review_kept");
    assert.equal(await open(db, "express_interest"), 0);
    const tapped = await turn(RENTER, confirm);
    assert.equal(tapped.outcome, "homes_interest_confirmation_rejected");
    assert.match(tapped.message.body ?? "", /Nothing changed/);
    assert.equal((await turn(RENTER, "confirm interest")).outcome, "homes_confirmation_closed");
    assert.deepEqual(await interests(), ["review"]);

    const again = await turn(RENTER, `homes:interest:${x.match.id}`);
    assert.equal(again.outcome, "homes_interest_review_ready", "declining never blocks a new review");
    assert.equal((await turn(RENTER, button(again, "Confirm interest"))).outcome, "homes_interest_expressed");
    const afterwards = await turn(RENTER, button(again, "Not now"));
    assert.match(afterwards.message.body ?? "", /already confirmed/, "a late decline never claims nothing was shared");

    const interest = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests");
    const consent = `homes:lister-consent:${x.match.id}:${interest!.id}`;
    const share = await turn(LISTER, consent);
    const shareConfirm = button(share, "Confirm sharing");
    assert.equal((await turn(LISTER, button(share, "Not now"))).outcome, "homes_connection_review_kept");
    assert.equal(await open(db, "consent_introduction"), 0);
    const shareTapped = await turn(LISTER, shareConfirm);
    assert.equal(shareTapped.outcome, "homes_introduction_confirmation_rejected");
    assert.match(shareTapped.message.body ?? "", /Nothing changed/);
    assert.equal((await turn(LISTER, "Confirm sharing")).outcome, "homes_confirmation_closed");
    assert.deepEqual(await db.query("SELECT id FROM homes_introductions"), []);

    const shareAgain = await turn(LISTER, consent);
    assert.equal((await turn(LISTER, button(shareAgain, "Confirm sharing"))).outcome, "homes_introduction_created");
  });
});

test("'Not now' on a photo or video permission cancels only the owner's confirmation", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const permissions = async () => await db.queryOne<{ matched_media_permission: boolean; matched_video_permission: boolean }>(
      "SELECT matched_media_permission, matched_video_permission FROM homes_listings WHERE id = $1", [x.listing.id]);
    for (const [command, action, features] of [
      ["share listing photos with matched renters", "permit_matched_media", undefined],
      ["share listing videos with matched renters", "permit_matched_videos", { supply: true, demand: true, matching: false }],
    ] as const) {
      const review = await turn(LISTER, command, features);
      const confirm = button(review, "Confirm permission");
      const decline = button(review, "Not now");
      await turn(RENTER, decline, features);
      assert.equal(await open(db, action), 1, "another chat cannot cancel the owner's confirmation");
      assert.equal((await turn(LISTER, decline, features)).outcome, "homes_connection_review_kept");
      assert.equal(await open(db, action), 0);
      const tapped = await turn(LISTER, confirm, features);
      assert.match(tapped.message.body ?? "", /No permission changed/);
      assert.deepEqual(await permissions(), { matched_media_permission: false, matched_video_permission: false });
    }
    const again = await turn(LISTER, "share listing photos with matched renters");
    await turn(LISTER, button(again, "Confirm permission"));
    assert.equal((await permissions())?.matched_media_permission, true);
  });
});

test("'Keep private' cancels publication, even when a newer search draft is open in the same chat", async (context) => {
  await world(context, async (db, turn) => {
    for (const [phone, newerSearch] of [["+2348000000932", false], ["+2348000000933", true]] as const) {
      const supplier = await completeListing(db, phone, "homes:renter");
      if (newerSearch) {
        await createOrResumeHomesSearchDraft(db, { tenantId: "neo-homes", phoneNumber: phone, actorId: phone, conversationIdentity: "homes:renter", sourceRouteId: "homes-primary", sourceEventId: `newer:${phone}`, traceId: "newer", now: "2026-10-07T12:00:01.000Z" });
      }
      assert.equal((await turn(phone, `cancel:${supplier.review.token}`)).outcome, "homes_listing_review_cancelled");
      const late = await turn(phone, supplier.review.token);
      assert.equal(late.outcome, "homes_listing_confirmation_rejected");
      assert.match(late.message.body ?? "", /Nothing was published/);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_listings WHERE id = $1", [supplier.listing.id]))?.status, "draft");
    }
  });
});

test("'Not interested' on the match message leaves an older interest review with nothing to do", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const review = await turn(RENTER, `homes:interest:${x.match.id}`);
    const confirm = button(review, "Confirm interest");
    assert.equal((await turn(RENTER, `homes:decline:${x.match.id}`)).outcome, "homes_match_declined");
    const tapped = await turn(RENTER, confirm);
    assert.equal(tapped.outcome, "homes_interest_confirmation_rejected");
    assert.deepEqual(await db.query("SELECT id FROM homes_interests WHERE status = 'expressed'"), []);
  });
});

test("'Cancel visit' or 'Change slot' leaves the older slot acceptance with nothing to do", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const scope = { tenantId: "neo-homes", participantId: x.participantId };
    const user = await createUser(db, { phoneNumber: "+2348000000999", name: "Test staff", roles: ["ops_admin"] });
    const challenge = await createAdminAuthChallenge(db, user.phoneNumber);
    const session = await verifyAdminAuthChallenge(db, challenge.token);
    const staff = (await adminSessionContext(db, adminSessionCookie(session, "test-secret"), "test-secret"))!;
    for (const [round, decline] of ["Cancel visit", "Change slot"].entries()) {
      const visit = await requestHomesSelfVisit(db, scope, x.match.id, `visit-${round}`);
      const task = (await homesOperationsQueue(db, scope.tenantId, staff)).find((item) => item.kind === "visit" && item.status !== "resolved" && item.status !== "cancelled")!;
      if (task.status !== "claimed") await updateHomesOperation(db, scope.tenantId, staff, { id: task.id, version: task.version, action: "claim", sourceEventId: `claim-${round}` });
      await proposeHomesSelfVisit(db, scope.tenantId, staff, { id: visit.id, version: visit.version, slotAt: "2026-10-09T12:00:00Z", accessEvidence: "Supplier confirmed access by phone", sourceEventId: `proposal-${round}` });
      const review = await turn(RENTER, `homes:visitstatus:${visit.id}`);
      const confirm = button(review, "Accept exact slot");
      await turn(RENTER, button(review, decline));
      assert.equal((await turn(RENTER, confirm)).outcome, "homes_visit_confirmation_rejected", decline);
    }
    assert.deepEqual(await db.query("SELECT id FROM homes_self_visits WHERE status = 'confirmed'"), []);
  });
});

test("declining match alerts closes that question: the older accept button and its label do nothing", async (context) => {
  await world(context, async (db, turn) => {
    const consented = async () => (await db.queryOne<{ notification_consent: boolean }>("SELECT notification_consent FROM homes_search_subscriptions"))?.notification_consent;
    await turn(RENTER, "Find an apartment");
    await turn(RENTER, "Two-bedroom flat");
    await turn(RENTER, "Gwarinpa, Abuja");
    await turn(RENTER, "₦4m annual");
    const question = await turn(RENTER, "This month");
    const accept = button(question, "Enable match alerts");
    assert.equal((await turn(RENTER, button(question, "No alerts"))).outcome, "homes_search_saved_private");

    const tapped = await turn(RENTER, accept);
    assert.equal(tapped.outcome, "homes_search_offer_rejected");
    assert.match(tapped.message.body ?? "", /turned that down\. Nothing was changed/);
    const typed = await turn(RENTER, "Enable match alerts");
    assert.equal(typed.outcome, "homes_search_offer_rejected");
    assert.equal(await consented(), false);

    // Asking again reopens the question, and a typed decline closes it the same way.
    const reopened = await turn(RENTER, "resume");
    const secondAccept = button(reopened, "Enable match alerts");
    assert.equal((await turn(RENTER, "no thanks")).outcome, "homes_search_saved_private");
    assert.equal((await turn(RENTER, secondAccept)).outcome, "homes_search_offer_rejected");
    assert.equal(await consented(), false);

    const last = await turn(RENTER, "resume");
    assert.equal((await turn(RENTER, button(last, "Enable match alerts"))).outcome, "homes_search_review_ready");
    assert.equal(await consented(), true);
  });
});

async function staffMember(db: AppDatabase) {
  const user = await createUser(db, { phoneNumber: "+2348000000999", name: "Test staff", roles: ["ops_admin"] });
  const challenge = await createAdminAuthChallenge(db, user.phoneNumber);
  const session = await verifyAdminAuthChallenge(db, challenge.token);
  return (await adminSessionContext(db, adminSessionCookie(session, "test-secret"), "test-secret"))!;
}

/** Staff claim a support request, which hands them the person's conversation. */
async function staffOwns(db: AppDatabase, staff: Awaited<ReturnType<typeof staffMember>>, phone: string) {
  const participant = (await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]))!;
  await requestHomesOperation(db, { tenantId: "neo-homes", participantId: participant.id }, { kind: "support", question: "Please help.", sourceEventId: `support:${phone}` });
  const task = (await homesOperationsQueue(db, "neo-homes", staff)).find((item) => item.kind === "support" && item.status !== "claimed")!;
  await updateHomesOperation(db, "neo-homes", staff, { id: task.id, version: task.version, action: "claim", sourceEventId: `claim:${phone}` });
}

async function alertsQuestion(turn: ReturnType<typeof chats>) {
  await turn(RENTER, "Find an apartment");
  await turn(RENTER, "Two-bedroom flat");
  await turn(RENTER, "Gwarinpa, Abuja");
  await turn(RENTER, "₦4m annual");
  return await turn(RENTER, "This month");
}

const consented = async (db: AppDatabase) => (await db.queryOne<{ notification_consent: boolean }>("SELECT notification_consent FROM homes_search_subscriptions"))?.notification_consent;

test("a typed refusal declines the review on screen", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    for (const refusal of ["no", "No thanks", "cancel", "No, thanks!..!"]) {
      const confirm = button(await turn(RENTER, "pause search"), "Confirm pause");
      assert.equal((await turn(RENTER, refusal)).outcome, "homes_search_review_kept", refusal);
      assert.equal(await open(db, "pause_search"), 0, refusal);
      assert.equal((await turn(RENTER, confirm)).outcome, "homes_search_confirmation_rejected", refusal);
    }

    const interest = button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest");
    assert.equal((await turn(RENTER, "no")).outcome, "homes_connection_review_kept");
    assert.equal((await turn(RENTER, interest)).outcome, "homes_interest_confirmation_rejected");

    await turn(RENTER, button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest"));
    const row = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests");
    const share = button(await turn(LISTER, `homes:lister-consent:${x.match.id}:${row!.id}`), "Confirm sharing");
    assert.equal((await turn(LISTER, "Don't share!")).outcome, "homes_connection_review_kept");
    assert.equal((await turn(LISTER, share)).outcome, "homes_introduction_confirmation_rejected");
    assert.deepEqual(await db.query("SELECT id FROM homes_introductions"), []);
  });
});

const PHOTOS = "share listing photos with matched renters";
const VIDEOS = "share listing videos with matched renters";

test("a typed refusal cancels the photo or video permission on screen", async (context) => {
  await world(context, async (db, turn) => {
    await setup(db);
    for (const [command, action, refusal] of [[PHOTOS, "permit_matched_media", "no"], [VIDEOS, "permit_matched_videos", "cancel"]] as const) {
      const confirm = button(await turn(LISTER, command), "Confirm permission");
      await turn(RENTER, refusal);
      assert.equal(await open(db, action), 1, "another chat cannot answer it");
      const kept = await turn(LISTER, refusal);
      assert.match(kept.message.body ?? "", /No new permission was given/);
      assert.equal(await open(db, action), 0, action);
      assert.match((await turn(LISTER, confirm)).message.body ?? "", /No permission changed/);
    }
  });
});

test("a typed refusal cancels the publication review on screen", async (context) => {
  await world(context, async (db, turn) => {
    await turn(LISTER, "hi");
    const supplier = await completeListing(db, LISTER, "homes:supplier");
    const review = await turn(LISTER, "resume");
    assert.equal(review.outcome, "homes_listing_review_ready");
    assert.equal((await turn(LISTER, "no")).outcome, "homes_listing_review_cancelled");
    assert.equal(await open(db, "publish_listing"), 0);
    assert.equal((await turn(LISTER, supplier.review.token)).outcome, "homes_listing_confirmation_rejected");
  });
});

async function proposedVisit(db: AppDatabase, x: Awaited<ReturnType<typeof setup>>) {
  const scope = { tenantId: "neo-homes", participantId: x.participantId };
  const staff = await staffMember(db);
  const visit = await requestHomesSelfVisit(db, scope, x.match.id, "visit");
  const task = (await homesOperationsQueue(db, scope.tenantId, staff)).find((item) => item.kind === "visit")!;
  await updateHomesOperation(db, scope.tenantId, staff, { id: task.id, version: task.version, action: "claim", sourceEventId: "claim" });
  await proposeHomesSelfVisit(db, scope.tenantId, staff, { id: visit.id, version: visit.version, slotAt: "2026-10-09T12:00:00Z", accessEvidence: "Supplier confirmed access by phone", sourceEventId: "proposal" });
  return visit;
}

test("a typed refusal declines the visit time on screen, and nothing older", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    await turn(RENTER, `homes:interest:${x.match.id}`);
    const visit = await proposedVisit(db, x);
    const accept = button(await turn(RENTER, `homes:visitstatus:${visit.id}`), "Accept exact slot");
    const kept = await turn(RENTER, "cancel");
    assert.match(kept.message.body ?? "", /not accepted that visit time\. Your visit is unchanged/);
    assert.equal(await open(db, "accept_self_visit"), 0);
    assert.equal(await open(db, "express_interest"), 1);
    assert.equal((await turn(RENTER, accept)).outcome, "homes_visit_confirmation_rejected");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_self_visits WHERE id = $1", [visit.id]))?.status, "proposed");
    await turn(RENTER, "no");
    assert.equal(await open(db, "express_interest"), 1, "the older review never comes back on screen");
  });
});

test("a later turn or notification retires a review prompt; asking again shows it again", async (context) => {
  await world(context, async (db, turn) => {
    await setup(db);
    await turn(LISTER, PHOTOS);
    await turn(LISTER, "support status");
    await turn(LISTER, "no");
    assert.equal(await open(db, "permit_matched_media"), 1);

    await turn(LISTER, PHOTOS);
    await turn(LISTER, "no");
    assert.equal(await open(db, "permit_matched_media"), 0, "the repeated question is on screen again");

    await turn(LISTER, VIDEOS);
    await retireShownHomesOffer(db, { tenantId: "neo-homes", phoneNumber: LISTER, sourceEventId: "notice", traceId: "notice" });
    await turn(LISTER, "no");
    assert.equal(await open(db, "permit_matched_videos"), 1);
  });
});

test("a newer contact review wins over an older permission review", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    await turn(RENTER, button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest"));
    const interest = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests");
    await turn(LISTER, PHOTOS);
    await turn(LISTER, `homes:lister-consent:${x.match.id}:${interest!.id}`);
    await turn(LISTER, "no");
    assert.equal(await open(db, "consent_introduction"), 0);
    await turn(LISTER, "no");
    assert.equal(await open(db, "permit_matched_media"), 1);
  });
});

test("a redelivered 'no' cancels no review sent after it", async (context) => {
  await world(context, async (db, turn) => {
    await setup(db);
    await turn(LISTER, PHOTOS);
    await turn(LISTER, "no");
    const redeliver = turn.last();
    await turn(LISTER, VIDEOS);
    await redeliver();
    assert.equal(await open(db, "permit_matched_videos"), 1);
    assert.equal(await open(db, "permit_matched_media"), 0);
  });
});

// The queue runs turns in the order they were sent, so a turn can carry an earlier receipt time
// than the prompt already on screen (late webhook, requeued dead letter).
test("a late-received turn cannot answer a newer review, but still moves on from it", async (context) => {
  await world(context, async (db, turn, skip) => {
    await setup(db);
    for (const late of ["support status", "no"]) {
      await turn(LISTER, PHOTOS);
      skip(-60_000);
      await turn(LISTER, late);
      skip(60_000);
      await turn(LISTER, "no");
      assert.equal(await open(db, "permit_matched_media"), 1, late);
    }
  });
});

test("a late-received contact-sharing review is the one a 'no' answers", async (context) => {
  await world(context, async (db, turn, skip) => {
    const x = await setup(db);
    await turn(RENTER, button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest"));
    const interest = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests");
    await turn(LISTER, PHOTOS);
    skip(-60_000);
    await turn(LISTER, `homes:lister-consent:${x.match.id}:${interest!.id}`);
    skip(60_000);
    await turn(LISTER, "no");
    assert.equal(await open(db, "permit_matched_media"), 1, "the older review is left alone");
    assert.equal(await open(db, "consent_introduction"), 0);
  });
});

test("a late-received turn also moves on from the alerts question", async (context) => {
  await world(context, async (db, turn, skip) => {
    await alertsQuestion(turn);
    skip(-60_000);
    await turn(RENTER, "support status");
    skip(60_000);
    // "no" itself still reaches the search flow, which records it while alerts are the next question.
    await turn(RENTER, "nope");
    assert.equal(await declines(db), 0);
  });
});

test("after declining alerts, a bare 'yes' is told what to reply instead", async (context) => {
  await world(context, async (db, turn) => {
    await alertsQuestion(turn);
    assert.doesNotMatch((await turn(RENTER, "maybe")).message.body ?? "", /notify me/);
    await turn(RENTER, "no");
    const reply = await turn(RENTER, "yes");
    assert.match(reply.message.body ?? "", /To turn alerts on, reply "notify me"\./);
    assert.equal(await consented(db), false);
    await turn(RENTER, "notify me");
    assert.equal(await consented(db), true);
  });
});

test("prompt bookkeeping stays out of staff activity history", async (context) => {
  await world(context, async (db, turn) => {
    await turn(LISTER, "hi");
    await completeListing(db, LISTER, "homes:supplier");
    await turn(LISTER, "resume");
    await turn(LISTER, "support status");
    await alertsQuestion(turn);
    await turn(RENTER, "support status");
    assert.ok(await db.queryOne("SELECT id FROM homes_search_events WHERE event_type = 'search_offer_passed'"), "a passed marker was written");
    const entries = await listActivityHistory(db, { userId: "staff-1", role: "ops_admin", tenantId: "neo-homes", phoneNumber: "+2348000000001", sessionId: "staff-session" }, { limit: 200 });
    assert.ok(entries.length > 0);
    assert.deepEqual(entries.map((entry) => entry.eventType).filter((type) => /^(?:search_offer_|review_prompt_)/.test(type)), []);
  });
});

test("a 'no' that answers a newer question leaves an older permission review alone", async (context) => {
  await world(context, async (db, turn) => {
    await setup(db);
    await turn(LISTER, "share listing photos with matched renters");
    await turn(LISTER, "Find an apartment");
    await turn(LISTER, "Two-bedroom flat");
    await turn(LISTER, "Gwarinpa, Abuja");
    await turn(LISTER, "₦4m annual");
    await turn(LISTER, "This month");
    assert.equal((await turn(LISTER, "no")).outcome, "homes_search_saved_private");
    assert.equal(await open(db, "permit_matched_media"), 1);
  });
});

test("a late 'Not now' after a confirmed pause or delete says what really happened", async (context) => {
  await world(context, async (db, turn) => {
    await setup(db);
    for (const [command, label, state] of [["pause search", "Confirm pause", "paused"], ["delete search", "Confirm delete", "deleted"]] as const) {
      const review = await turn(RENTER, command);
      assert.equal((await turn(RENTER, button(review, label))).outcome, `homes_search_${state}`);
      const late = await turn(RENTER, button(review, "Not now"));
      assert.match(late.message.body ?? "", /already confirmed/, command);
      assert.match(late.message.body ?? "", new RegExp(`search is ${state}`), command);
      assert.doesNotMatch(late.message.body ?? "", /No change was made/, command);
    }
  });
});

for (const refusal of ["no", "not now", "No alerts..."]) {
  test(`typed '${refusal}' to the match alerts question is remembered as a decline`, async (context) => {
    await world(context, async (db, turn) => {
      const accept = button(await alertsQuestion(turn), "Enable match alerts");
      assert.equal((await turn(RENTER, refusal)).outcome, "homes_search_saved_private");
      const tapped = await turn(RENTER, accept);
      assert.match(tapped.message.body ?? "", /turned that down\. Nothing was changed/);
      assert.equal((await turn(RENTER, "Enable match alerts")).outcome, "homes_search_offer_rejected");
      assert.equal(await consented(db), false);
    });
  });
}

test("after declining match alerts a bare yes does not consent; 'notify me' does", async (context) => {
  await world(context, async (db, turn) => {
    const question = await alertsQuestion(turn);
    await turn(RENTER, button(question, "No alerts"));
    await turn(RENTER, "yes");
    assert.equal(await consented(db), false, "straight after the decline");
    await turn(RENTER, "resume");
    await turn(RENTER, "yes");
    assert.equal(await consented(db), false, "after the question is asked again");
    await turn(RENTER, "i agree");
    assert.equal(await consented(db), false);
    await turn(RENTER, "notify me");
    assert.equal(await consented(db), true);
  });
});

test("declines are honoured while staff own the conversation", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    const staff = await staffMember(db);
    const search = await turn(RENTER, "pause search");
    await staffOwns(db, staff, RENTER);
    assert.equal((await turn(RENTER, button(search, "Not now"))).outcome, "homes_search_review_kept");
    assert.equal(await open(db, "pause_search"), 0);
    assert.equal((await turn(RENTER, button(search, "Confirm pause"))).outcome, "homes_staff_owned", "accepting stays with staff");

    const permission = await turn(LISTER, "share listing photos with matched renters");
    const video = await turn(LISTER, "share listing videos with matched renters");
    await staffOwns(db, staff, LISTER);
    assert.equal((await turn(LISTER, button(permission, "Not now"))).outcome, "homes_connection_review_kept");
    assert.equal((await turn(LISTER, button(video, "Not now"))).outcome, "homes_connection_review_kept");
    assert.equal(await open(db, "permit_matched_media"), 0);
    assert.equal(await open(db, "permit_matched_videos"), 0);
    assert.equal((await turn(RENTER, `homes:decline:${x.match.id}`)).outcome, "homes_match_declined");
  });
});

for (const [name, decline] of [["tapped", undefined], ["typed", "no thanks"]] as const) {
  test(`a ${name} connection decline is honoured while staff own the conversation`, async (context) => {
    await world(context, async (db, turn) => {
      const x = await setup(db);
      const review = await turn(RENTER, `homes:interest:${x.match.id}`);
      await staffOwns(db, await staffMember(db), RENTER);
      assert.equal((await turn(RENTER, decline ?? button(review, "Not now"))).outcome, "homes_connection_review_kept");
      assert.equal(await open(db, "express_interest"), 0);
    });
  });
}

test("a match alerts decline is honoured while staff own the conversation", async (context) => {
  await world(context, async (db, turn) => {
    const accept = button(await alertsQuestion(turn), "Enable match alerts");
    await staffOwns(db, await staffMember(db), RENTER);
    assert.equal((await turn(RENTER, "no")).outcome, "homes_search_saved_private");
    assert.notEqual((await turn(RENTER, accept)).outcome, "homes_search_review_ready");
    assert.equal(await consented(db), false);
  });
});

test("an expired interest or contact-sharing review is replaced by a live one", async (context) => {
  await world(context, async (db, turn, skip) => {
    const x = await setup(db);
    const stale = button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest");
    skip(16 * 60_000);
    const fresh = button(await turn(RENTER, `homes:interest:${x.match.id}`), "Confirm interest");
    assert.equal((await turn(RENTER, stale)).outcome === "homes_interest_expressed", false);
    assert.equal((await turn(RENTER, fresh)).outcome, "homes_interest_expressed");

    const row = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests");
    const consent = `homes:lister-consent:${x.match.id}:${row!.id}`;
    await turn(LISTER, consent);
    skip(16 * 60_000);
    assert.equal((await turn(LISTER, button(await turn(LISTER, consent), "Confirm sharing"))).outcome, "homes_introduction_created");
  });
});

const declines = async (db: AppDatabase) => Number((await db.queryOne<{ count: number }>(
  "SELECT COUNT(*) AS count FROM homes_search_events WHERE event_type = 'search_alerts_declined'"))?.count);

test("a staff hold: 'no' declines alerts only while that question is on screen, and gets no results", async (context) => {
  await world(context, async (db, turn) => {
    await alertsQuestion(turn);
    await turn(RENTER, "support status");
    await staffOwns(db, await staffMember(db), RENTER);
    for (const reply of ["no", "cancel", "not now", "no thanks"]) {
      assert.equal((await turn(RENTER, reply)).outcome, "homes_staff_owned", reply);
    }
    assert.equal(await declines(db), 0);
  });
});

for (const [name, typed] of [["typed", "no"], ["tapped", undefined]] as const) {
  test(`a ${name} alerts decline under a staff hold is only acknowledged`, async (context) => {
    await world(context, async (db, turn) => {
      const question = await alertsQuestion(turn);
      await staffOwns(db, await staffMember(db), RENTER);
      const reply = await turn(RENTER, typed ?? button(question, "No alerts"));
      assert.match(reply.message.body ?? "", /^Match alerts stay off\. A staff member owns your support request\.$/);
      assert.equal(await declines(db), 1);
      assert.equal(await consented(db), false);
    });
  });
}

test("a refusal stops answering a question once a later turn has moved on", async (context) => {
  await world(context, async (db, turn) => {
    await alertsQuestion(turn);
    await turn(RENTER, "support status");
    await turn(RENTER, "cancel");
    assert.equal(await declines(db), 0);
  });
});

test("alerts wording declines only the alerts question, and 'don't share' only a contact review", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    for (const reply of ["No alerts", "don't notify me", "don't share", "No alerts!", "Don’t share.", "No... wait"]) {
      await turn(RENTER, "pause search");
      await turn(RENTER, reply);
      assert.equal(await open(db, "pause_search"), 1, reply);
    }
    for (const reply of ["No alerts", "do not notify me"]) {
      await turn(RENTER, `homes:interest:${x.match.id}`);
      await turn(RENTER, reply);
      assert.equal(await open(db, "express_interest"), 1, reply);
    }
  });
});

test("a redelivered 'no' cancels nothing that was sent after it", async (context) => {
  await world(context, async (db, turn) => {
    const x = await setup(db);
    await turn(RENTER, "pause search");
    await turn(RENTER, "no");
    const redeliver = turn.last();
    await turn(RENTER, `homes:interest:${x.match.id}`);
    await redeliver();
    assert.equal(await open(db, "express_interest"), 1);
    assert.equal(await open(db, "pause_search"), 0);
  });
});

test("an expired publication review is replaced by a live one", async (context) => {
  await world(context, async (db, turn, skip) => {
    await turn(LISTER, "hi");
    const supplier = await completeListing(db, LISTER, "homes:supplier");
    skip(16 * 60_000);
    const review = await turn(LISTER, "resume");
    const publish = buttons(review).find((item) => item.id.startsWith("confirm:homes:publish_listing:"));
    assert.ok(publish, `no publish button in ${review.outcome}: ${review.message.body}`);
    assert.notEqual(publish.id, supplier.review.token);
    assert.equal((await turn(LISTER, publish.id)).outcome, "homes_listing_published");
  });
});
