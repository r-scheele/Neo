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
import { homesOperationsQueue, proposeHomesSelfVisit, requestHomesSelfVisit, updateHomesOperation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import { confirmFixtureRentalCosts } from "../../../platform/neo-api/test/homes-rental-cost-fixture";
import { processHomesConversation } from "../src/homes-conversation";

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
function chats(db: AppDatabase, clock: { set(value: number): void }) {
  let sequence = 0;
  return async (phone: string, body: string, features?: Features): Promise<Result> => {
    sequence += 1;
    const id = `decline-${sequence}`;
    const at = Date.parse(NOW) + sequence * 1_000;
    clock.set(at);
    const event: WhatsAppInboundWebhookEvent = {
      eventId: id, providerMessageId: id, fromPhoneNumber: phone, body, rawPayload: {},
      messageType: /^(?:[0-9a-f]{32}\.|confirm:|cancel:|homes:)/.test(body) ? "interactive" : "text",
      channelAddress: { businessAccountId: "waba", phoneNumberId: "homes" },
    };
    return await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: phone === LISTER ? "homes:supplier" : "homes:renter", routeId: "homes-primary",
      sourceEventId: id, traceId: id, event, provider: mockWhatsAppProvider, now: new Date(at).toISOString(), ...(features ? { features } : {}),
    });
  };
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

async function world(context: test.TestContext, run: (db: AppDatabase, turn: ReturnType<typeof chats>) => Promise<void>) {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await run(db, chats(db, { set: (value) => context.mock.timers.setTime(value) }));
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
