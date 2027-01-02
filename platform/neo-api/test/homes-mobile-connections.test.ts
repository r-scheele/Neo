import "./support/block-network";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import {
  addHomesListingMedia,
  createOrResumeHomesListingDraft,
  publicHomesAreaLabel,
  publishHomesListing,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
  type HomesListing,
} from "../src/homes/homes-listings";
import { confirmHomesSearchAction, createOrResumeHomesSearchDraft, stageHomesSearchAction, updateHomesSearch } from "../src/homes/homes-searches";
import { confirmHomesListerConsent, stageHomesListerConsent, stageHomesInterest, withdrawHomesInterest, evaluateHomesListingMatches } from "../src/homes/homes-matching";
import { processHomesConnectionConversation } from "../../../whatsapp/neo-homes/src/homes-connection-conversation";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import {
  confirmHomesMobileInterest,
  confirmHomesMobileListerConsent,
  declineHomesMobileIntroduction,
  listInterestedPeople,
  listIntroducedConnections,
  readHomesConnectionContact,
  listSeekerInterestRequests,
  stageHomesMobileInterest,
  stageHomesMobileListerConsent,
  withdrawHomesMobileInterest,
} from "../src/homes/mobile-connections/index";
import { handleHomesMobileConnectionsRoute } from "../src/homes/mobile-connections/routes";
import { HomesConnectionsError, type HomesConnectionsScope } from "../src/homes/mobile-connections/types";
import { randomUUID } from "node:crypto";
import { deleteHomesParticipantData, releaseExpiredHomesErasureHolds } from "../src/homes/homes-privacy";
import { listHomesProperties } from "../src/homes/homes-renter-journey";
import { inspectionListingContext } from "../src/homes/mobile-inspection-trust/arrangements";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

const TENANT = "neo-homes";
const LISTER_PHONE = "+2348000000411";
const SEEKER_PHONE = "+2348000000412";
const NOW = "2026-09-01T10:00:00.000Z";

test("MC-01 a seeker reviews an apartment and sends interest, and the lister sees the same request", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, match } = await seedMatch(db);
    const seeker = await seekerScope(db);

    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    assert.equal(review.status, "awaiting_confirmation");
    assert.match(review.summary!, /person who listed this apartment/);
    assert.doesNotMatch(review.summary!, /person moving out/);
    assert.ok(review.token);
    assert.equal(review.idempotent, false);
    const staged = await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [review.interestId]);
    assert.equal(staged?.status, "review");

    const confirmed = await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-1", now: NOW });
    assert.equal(confirmed.status, "awaiting_approval");
    assert.equal(confirmed.listerConsent, "pending");

    const requests = await listSeekerInterestRequests(db, seeker, NOW);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.status, "awaiting_approval");
    assert.equal(requests[0]?.listing.apartmentType, "Two-bedroom flat");
    assert.equal(requests[0]?.listing.areaLabel, "Gwarinpa, Abuja");
    assert.ok((requests[0]?.listing.reasons ?? []).length > 0);

    const people = await listInterestedPeople(db, await listerScope(db), NOW);
    assert.equal(people.length, 1);
    assert.equal(people[0]?.status, "awaiting_approval");
    assert.match(people[0]?.seeker.label ?? "", /^Searcher [0-9A-F]{4}$/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
  } finally { await db.close(); }
});

test("MC-02 no contact detail or exact location reaches a party before both people agreed", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-2", now: NOW });

    const people = await listInterestedPeople(db, lister, NOW);
    assert.equal(people.length, 1);
    const peopleJson = JSON.stringify(people);
    assert.doesNotMatch(peopleJson, new RegExp(SEEKER_PHONE.slice(3)));
    assert.doesNotMatch(peopleJson, /9\.0765|7\.3986|latitude|longitude/);

    const seekerRequests = await listSeekerInterestRequests(db, seeker, NOW);
    assert.doesNotMatch(JSON.stringify(seekerRequests), new RegExp(LISTER_PHONE.slice(3)));
    assert.doesNotMatch(JSON.stringify(seekerRequests), /9\.0765|7\.3986|latitude|longitude/);

    assert.equal((await listIntroducedConnections(db, lister)).length, 0);
    assert.equal((await listIntroducedConnections(db, seeker)).length, 0);
  } finally { await db.close(); }
});

test("MC-03 a lister approves and both sides see the shared contact details", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-3", now: NOW });

    const consentReview = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    assert.equal(consentReview.status, "awaiting_approval");
    assert.ok(consentReview.token);

    const approved = await confirmHomesMobileListerConsent(db, lister, { token: consentReview.token!, requestId: "mobile-approve-1", now: NOW });
    assert.equal(approved.status, "introduced");
    assert.ok(approved.introductionId);
    assert.equal(approved.sharedContact?.phone, SEEKER_PHONE);

    const listerConnections = await listIntroducedConnections(db, lister);
    assert.equal(listerConnections.length, 1);
    assert.equal(listerConnections[0]?.otherPartyPhone, SEEKER_PHONE);
    const seekerConnections = await listIntroducedConnections(db, seeker);
    assert.equal(seekerConnections.length, 1);
    assert.equal(seekerConnections[0]?.otherPartyPhone, LISTER_PHONE);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introduction_consents WHERE status = 'consented'"))?.count, 2);
  } finally { await db.close(); }
});

test("MC-04 a lister can decline and nothing is shared", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-4", now: NOW });

    const declined = await declineHomesMobileIntroduction(db, lister, { interestId: review.interestId, requestId: "mobile-decline-1", now: NOW });
    assert.equal(declined.status, "declined");
    assert.equal(declined.listerConsent, "declined");
    assert.equal(declined.sharedContact, null);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
    assert.equal((await listIntroducedConnections(db, seeker)).length, 0);
    const requests = await listSeekerInterestRequests(db, seeker, NOW);
    assert.equal(requests[0]?.status, "declined");
    assert.equal(requests[0]?.listerConsent, "declined");
  } finally { await db.close(); }
});

test("MC-05 a seeker can withdraw before the introduction but not after it", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-5", now: NOW });

    const withdrawn = await withdrawHomesMobileInterest(db, seeker, { interestId: review.interestId, requestId: "mobile-withdraw-1", now: NOW });
    assert.equal(withdrawn.status, "withdrawn");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_matches WHERE id = $1", [match.id]))?.status, "declined");

    const closed = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    assert.equal(closed.status, "withdrawn");
    assert.equal(closed.token, null);
    assert.equal(closed.sharedContact, null);
  } finally { await db.close(); }
});

test("MC-06 an introduction cannot be withdrawn once contact details were shared", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-6", now: NOW });
    const consentReview = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    await confirmHomesMobileListerConsent(db, lister, { token: consentReview.token!, requestId: "mobile-approve-6", now: NOW });

    await assert.rejects(
      () => withdrawHomesMobileInterest(db, seeker, { interestId: review.interestId, requestId: "mobile-withdraw-6", now: NOW }),
      (error: unknown) => error instanceof HomesConnectionsError && error.code === "already_introduced",
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
  } finally { await db.close(); }
});

test("MC-07 repeated requests and repeated confirmations write one record", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);

    const first = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    const second = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    assert.equal(second.interestId, first.interestId);
    assert.equal(second.token, first.token);
    assert.equal(second.idempotent, true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_interests"))?.count, 1);

    const confirmed = await confirmHomesMobileInterest(db, seeker, { token: first.token!, requestId: "mobile-confirm-7", now: NOW });
    assert.equal(confirmed.idempotent, false);
    const repeated = await confirmHomesMobileInterest(db, seeker, { token: first.token!, requestId: "mobile-confirm-7", now: NOW });
    assert.equal(repeated.idempotent, true);
    assert.equal(repeated.interestId, confirmed.interestId);
    assert.equal(repeated.status, "awaiting_approval");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_interests WHERE status = 'expressed'"))?.count, 1);

    const consentReview = await stageHomesMobileListerConsent(db, lister, { interestId: first.interestId, now: NOW });
    const approved = await confirmHomesMobileListerConsent(db, lister, { token: consentReview.token!, requestId: "mobile-approve-7", now: NOW });
    assert.equal(approved.status, "introduced");
    const approvedAgain = await confirmHomesMobileListerConsent(db, lister, { token: consentReview.token!, requestId: "mobile-approve-7", now: NOW });
    assert.equal(approvedAgain.idempotent, true);
    assert.equal(approvedAgain.introductionId, approved.introductionId);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
  } finally { await db.close(); }
});

test("MC-07b withdrawing the same request twice writes one withdrawal", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-7b", now: NOW });

    const withdrawn = await withdrawHomesMobileInterest(db, seeker, { interestId: review.interestId, requestId: "mobile-withdraw-7b", now: NOW });
    assert.equal(withdrawn.status, "withdrawn");
    assert.equal(withdrawn.idempotent, false);
    const withdrawnAgain = await withdrawHomesMobileInterest(db, seeker, { interestId: review.interestId, requestId: "mobile-withdraw-7b", now: NOW });
    assert.equal(withdrawnAgain.idempotent, true);
    assert.equal(withdrawnAgain.status, "withdrawn");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_interests WHERE status = 'withdrawn'"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_connection_events WHERE event_type = 'interest_withdrawn'"))?.count, 1);
  } finally { await db.close(); }
});

test("MC-08 another person cannot read or act on a request that is not theirs", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-8", now: NOW });

    const stranger = await strangerScope(db);
    await assert.rejects(
      () => stageHomesMobileInterest(db, stranger, { matchId: match.id, now: NOW }),
      (error: unknown) => error instanceof HomesConnectionsError && error.code === "forbidden",
    );
    await assert.rejects(
      () => withdrawHomesMobileInterest(db, stranger, { interestId: review.interestId, requestId: "mobile-withdraw-8", now: NOW }),
      (error: unknown) => error instanceof HomesConnectionsError && error.code === "forbidden",
    );
    await assert.rejects(
      () => stageHomesMobileListerConsent(db, stranger, { interestId: review.interestId, now: NOW }),
      (error: unknown) => error instanceof HomesConnectionsError && error.code === "forbidden",
    );
    assert.equal((await listSeekerInterestRequests(db, stranger, NOW)).length, 0);
    assert.equal((await listInterestedPeople(db, stranger, NOW)).length, 0);
  } finally { await db.close(); }
});

test("MC-09 a review that expired cannot be confirmed", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await assert.rejects(
      () => confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-9", now: "2026-09-01T11:00:00.000Z" }),
      (error: unknown) => error instanceof HomesConnectionsError && error.code === "expired",
    );
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [review.interestId]))?.status, "review");
  } finally { await db.close(); }
});

test("MC-10 approving and withdrawing at the same time only lets one side win", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-10", now: NOW });
    const consentReview = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });

    const [approved, withdrawn] = await Promise.allSettled([
      confirmHomesMobileListerConsent(db, lister, { token: consentReview.token!, requestId: "mobile-approve-10", now: NOW }),
      withdrawHomesMobileInterest(db, seeker, { interestId: review.interestId, requestId: "mobile-withdraw-10", now: NOW }),
    ]);
    const wins = [approved, withdrawn].filter((result) => result.status === "fulfilled");
    assert.equal(wins.length, 1);
    const introductions = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count ?? 0;
    if (approved.status === "fulfilled") {
      assert.equal(introductions, 1);
      assert.equal(withdrawn.status, "rejected");
      assert.equal((await listIntroducedConnections(db, lister))[0]?.otherPartyPhone, SEEKER_PHONE);
    } else {
      assert.equal(introductions, 0);
      assert.equal((await listIntroducedConnections(db, lister)).length, 0);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [review.interestId]))?.status, "withdrawn");
    }
  } finally { await db.close(); }
});

test("MC-11 the WhatsApp channel and the app read and write the same records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);

    const staged = await processHomesConnectionConversation(db, {
      tenantId: TENANT,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      routeId: "homes-primary",
      sourceEventId: "wa-stage-11",
      traceId: "trace-wa-stage-11",
      event: { eventId: "wa-stage-11", providerMessageId: "wa-stage-11", fromPhoneNumber: SEEKER_PHONE, messageType: "text", body: `homes:interest:${match.id}`, rawPayload: {} },
      now: NOW,
    });
    const interactive = staged?.message?.interactive;
    const token = interactive && interactive.type === "button" ? (interactive.buttons[0]?.id ?? "") : "";
    assert.match(token, /^[0-9a-f]{32}\.0\.[0-9a-f]{12}$/);

    const confirmed = await processHomesConversation(db, {
      provider: mockWhatsAppProvider,
      tenantId: TENANT,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      routeId: "homes-primary",
      sourceEventId: "wa-confirm-11",
      traceId: "trace-wa-confirm-11",
      event: { eventId: "wa-confirm-11", providerMessageId: "wa-confirm-11", fromPhoneNumber: SEEKER_PHONE, messageType: "interactive", body: token, rawPayload: {} },
      now: NOW,
    });
    assert.equal(confirmed?.outcome, "homes_interest_expressed");

    const mobileRequests = await listSeekerInterestRequests(db, seeker, NOW);
    assert.equal(mobileRequests.length, 1);
    assert.equal(mobileRequests[0]?.status, "awaiting_approval");
    assert.equal(mobileRequests[0]?.listing.listingId, (await db.queryOne<{ listing_id: string }>("SELECT listing_id FROM homes_matches WHERE id = $1", [match.id]))?.listing_id);

    const mobileReview = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    assert.equal(mobileReview.status, "awaiting_approval");
    assert.equal(mobileReview.token, null);
    assert.equal(mobileReview.idempotent, true);

    const withdrawnOnWhatsApp = await processHomesConnectionConversation(db, {
      tenantId: TENANT,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      routeId: "homes-primary",
      sourceEventId: "wa-withdraw-11",
      traceId: "trace-wa-withdraw-11",
      event: { eventId: "wa-withdraw-11", providerMessageId: "wa-withdraw-11", fromPhoneNumber: SEEKER_PHONE, messageType: "text", body: "withdraw interest", rawPayload: {} },
      now: NOW,
    });
    assert.equal(withdrawnOnWhatsApp?.outcome, "homes_interest_withdrawn");
    const afterWithdrawal = await listSeekerInterestRequests(db, seeker, NOW);
    assert.equal(afterWithdrawal[0]?.status, "withdrawn");
  } finally { await db.close(); }
});

test("MC-12 the mobile handler needs a session, checks ownership and maps failures to status codes", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-confirm-12", now: NOW });

    const unauthorized = await runHandler(db, { pathname: "/api/homes/connections/interests" });
    assert.equal(unauthorized.status, 401);

    const other = await runHandler(db, { pathname: "/api/homes/connections/interests", session: await strangerScope(db) });
    assert.equal(other.status, 200);
    assert.deepEqual((other.body as { requests: unknown[] }).requests, []);

    const mine = await runHandler(db, { pathname: "/api/homes/connections/interests", session: seeker });
    assert.equal(mine.status, 200);
    assert.equal((mine.body as { requests: unknown[] }).requests.length, 1);

    const people = await runHandler(db, { pathname: "/api/homes/connections/requests", session: lister });
    assert.equal(people.status, 200);
    assert.equal((people.body as { people: unknown[] }).people.length, 1);
    assert.doesNotMatch(JSON.stringify(people.body), new RegExp(SEEKER_PHONE.slice(3)));

    const pathname = "/api/homes/connections/overview";
    assert.equal((await runHandler(db, { pathname })).status, 401);
    const foreign = await runHandler(db, { pathname, session: { ...lister, tenantId: "another-tenant" } });
    assert.deepEqual(foreign.body, { requests: [], people: [], connections: [] });
    const overview = await runHandler(db, { pathname, session: lister });
    const [person] = (people.body as { people: Awaited<ReturnType<typeof listInterestedPeople>> }).people;
    assert.deepEqual(overview.body, {
      requests: [], connections: [],
      people: [{
        interestId: person.interestId, status: person.status, seeker: person.seeker,
        listing: { apartmentType: person.listing.apartmentType, areaLabel: person.listing.areaLabel },
      }],
    });

    const forbidden = await runHandler(db, { pathname: "/api/homes/connections/consents/decline", session: seeker, body: { interestId: review.interestId } });
    assert.equal(forbidden.status, 403);

    const missing = await runHandler(db, { pathname: "/api/homes/connections/interests/withdraw", session: seeker, body: { interestId: "00000000-0000-4000-8000-000000000000" } });
    assert.equal(missing.status, 404);

    const notMine = await runHandler(db, { pathname: "/api/homes/connections/interests/review", session: await strangerScope(db), body: { matchId: match.id } });
    assert.equal(notMine.status, 403);

    const unknown = await runHandler(db, { pathname: "/api/homes/listings", session: seeker });
    assert.equal(unknown.handled, false);
  } finally { await db.close(); }
});

test("MC-13 concurrent review requests reuse one token and expired reviews can be renewed", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const [first, duplicate] = await Promise.all([
      stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW }),
      stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW }),
    ]);
    assert.equal(first.interestId, duplicate.interestId);
    assert.equal(first.token, duplicate.token);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_interests"))?.count, 1);
    const later = "2026-09-01T10:16:00.000Z";
    assert.equal((await listSeekerInterestRequests(db, seeker, later))[0]?.status, "expired");
    const renewed = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: later });
    assert.equal(renewed.interestId, first.interestId);
    assert.notEqual(renewed.token, first.token);
    await assert.rejects(() => confirmHomesMobileInterest(db, seeker, { token: first.token!, requestId: "old-review", now: later }));
    assert.equal((await confirmHomesMobileInterest(db, seeker, { token: renewed.token!, requestId: "renewed", now: later })).status, "awaiting_approval");
    const lister = await listerScope(db);
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: first.interestId, now: later });
    const renewedConsent = await stageHomesMobileListerConsent(db, lister, { interestId: first.interestId, now: "2026-09-01T10:32:00.000Z" });
    assert.notEqual(consent.token, renewedConsent.token);
    assert.equal((await confirmHomesMobileListerConsent(db, lister, { token: renewedConsent.token!, requestId: "renewed-consent", now: "2026-09-01T10:32:00.000Z" })).status, "introduced");
  } finally { await db.close(); }
});

test("MC-14 changed listings and searches close reviews before any consent", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match, listing } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [listing.id]);
    await assert.rejects(() => stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW }), (e: unknown) => e instanceof HomesConnectionsError && e.code === "conflict");
    assert.equal((await listSeekerInterestRequests(db, seeker, NOW))[0]?.status, "expired");
    await assert.rejects(() => confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "stale", now: NOW }));
    await db.execute("UPDATE homes_listings SET version = version - 1 WHERE id = $1", [listing.id]);
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "current", now: NOW });
    await db.execute("UPDATE homes_search_subscriptions SET version = version + 1 WHERE participant_id = $1", [seeker.participantId]);
    assert.equal((await listSeekerInterestRequests(db, seeker, NOW))[0]?.status, "expired");
    const lister = await listerScope(db);
    await assert.rejects(() => stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW }));
  } finally { await db.close(); }
});

test("MC-15 completed reviews reject forged digests and wrong channel tokens", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "complete", now: NOW });
    const forged = review.token!.slice(0, -64) + "0".repeat(64);
    await assert.rejects(() => confirmHomesMobileInterest(db, seeker, { token: forged, requestId: "forged", now: NOW }), (e: unknown) => e instanceof HomesConnectionsError && e.code === "forbidden");
    await assert.rejects(() => confirmHomesMobileInterest(db, { ...seeker, tenantId: "other-tenant" }, { token: review.token!, requestId: "tenant", now: NOW }));
    const lister = await listerScope(db);
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    await confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId: "approve", now: NOW });
    await assert.rejects(() => confirmHomesMobileListerConsent(db, lister, { token: consent.token!.slice(0, -64) + "0".repeat(64), requestId: "forged-consent", now: NOW }), (e: unknown) => e instanceof HomesConnectionsError && e.code === "forbidden");
  } finally { await db.close(); }
});

test("MC-16 malformed bodies are rejected without exposing internal errors", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    for (const body of [null, [], { matchId: {} }, { matchId: match.id, requestId: 42 }]) {
      const result = await runHandler(db, { pathname: "/api/homes/connections/interests/review", session: seeker, body: body as never });
      assert.equal(result.status, 400);
      assert.doesNotMatch(JSON.stringify(result.body), /SELECT|UPDATE|TypeError/);
    }
  } finally { await db.close(); }
});

test("MC-17 WhatsApp withdrawal cannot change a completed mobile introduction", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "cross-confirm", now: NOW });
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    await confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId: "cross-approve", now: NOW });
    await assert.rejects(() => withdrawHomesInterest(db, { tenantId: TENANT, interestId: review.interestId,
      seekerParticipantId: seeker.participantId, sourceEventId: "wa-after-mobile", traceId: "cross-channel", now: NOW }));
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [review.interestId]))?.status, "expressed");
    assert.equal((await listIntroducedConnections(db, seeker)).length, 1);
  } finally { await db.close(); }
});

test("MC-18 mobile interest is approved through WhatsApp into the same connection", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mobile-wa", now: NOW });
    const message = async (body: string, eventId: string) => await processHomesConnectionConversation(db, {
      tenantId: TENANT, conversationIdentity: `homes-primary:${LISTER_PHONE}`, routeId: "homes-primary", sourceEventId: eventId, traceId: eventId,
      event: { eventId, providerMessageId: eventId, fromPhoneNumber: LISTER_PHONE, messageType: "text", body, rawPayload: {}, channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" } }, now: NOW,
    });
    const staged = await message(`homes:lister-consent:${match.id}:${review.interestId}`, "wa-review-mobile");
    const interactive = staged?.message?.interactive;
    const token = interactive?.type === "button" ? interactive.buttons[0]?.id : undefined;
    assert.ok(token);
    const approved = await processHomesConversation(db, {
      provider: mockWhatsAppProvider, tenantId: TENANT, conversationIdentity: `homes-primary:${LISTER_PHONE}`, routeId: "homes-primary", sourceEventId: "wa-approve-mobile", traceId: "wa-approve-mobile",
      event: { eventId: "wa-approve-mobile", providerMessageId: "wa-approve-mobile", fromPhoneNumber: LISTER_PHONE, messageType: "interactive", body: token, rawPayload: {}, channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" } }, now: NOW,
    });
    assert.equal(approved.outcome, "homes_introduction_created");
    const connections = await listIntroducedConnections(db, seeker);
    assert.equal(connections.length, 1);
    assert.equal(connections[0]?.interestId, review.interestId);
    assert.equal(connections[0]?.otherPartyPhone, LISTER_PHONE);
    assert.equal(connections[0]?.viewerParty, "seeker");
    const lister = await listerScope(db);
    assert.equal((await listIntroducedConnections(db, lister))[0]?.viewerParty, "lister");
    for (const [session, party] of [[seeker, "seeker"], [lister, "lister"]] as const) {
      const response = await runHandler(db, { pathname: "/api/homes/connections/connections", session });
      assert.equal(response.status, 200);
      assert.equal((response.body as { connections: { viewerParty: string }[] }).connections[0]?.viewerParty, party);
    }
    assert.equal((await listSeekerInterestRequests(db, seeker, NOW))[0]?.status, "introduced");
  } finally { await db.close(); }
});

for (const approvalChannel of ["mobile", "whatsapp"] as const) {
  test(`MC-19 ${approvalChannel} approval racing the other channel's withdrawal has one outcome`, async () => {
    const db = openTestDatabase();
    await runMigrations(db);
    try {
      const { match } = await seedMatch(db);
      const seeker = await seekerScope(db);
      const lister = await listerScope(db);
      const interest = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
      await confirmHomesMobileInterest(db, seeker, { token: interest.token!, requestId: "race-interest", now: NOW });
      const waScope = { tenantId: TENANT, matchId: match.id, interestId: interest.interestId, listerParticipantId: lister.participantId,
        actorId: LISTER_PHONE, conversationIdentity: `homes-primary:${LISTER_PHONE}`, expiresAt: "2026-09-01T10:15:00.000Z", now: NOW };
      const review = approvalChannel === "mobile"
        ? await stageHomesMobileListerConsent(db, lister, { interestId: interest.interestId, now: NOW })
        : await stageHomesListerConsent(db, waScope);
      const results = await Promise.allSettled([
        approvalChannel === "mobile"
          ? confirmHomesMobileListerConsent(db, lister, { token: review.token!, requestId: "race-approve", now: NOW })
          : confirmHomesListerConsent(db, { ...waScope, token: review.token!, confirmationEventId: "race-wa-approve", traceId: "race" }),
        approvalChannel === "mobile"
          ? withdrawHomesInterest(db, { tenantId: TENANT, interestId: interest.interestId, seekerParticipantId: seeker.participantId,
              sourceEventId: "race-wa-withdraw", traceId: "race", now: NOW })
          : withdrawHomesMobileInterest(db, seeker, { interestId: interest.interestId, requestId: "race-withdraw", now: NOW }),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const introduced = results[0].status === "fulfilled";
      assert.equal((await listIntroducedConnections(db, seeker)).length, introduced ? 1 : 0);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1", [interest.interestId]))?.status, introduced ? "expressed" : "withdrawn");
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introduction_consents WHERE party = 'lister' AND status = 'consented'"))?.count, introduced ? 1 : 0);
    } finally { await db.close(); }
  });
}

test("MC-20 simultaneous duplicate confirmations return the same records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    const interests = await Promise.all(["a", "b"].map((requestId) => confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId, now: NOW })));
    assert.equal(interests[0].interestId, interests[1].interestId);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_connection_events WHERE event_type = 'interest_expressed'"))?.count, 1);
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    const introductions = await Promise.all(["a", "b"].map((requestId) => confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId, now: NOW })));
    assert.equal(introductions[0].introductionId, introductions[1].introductionId);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_connection_events WHERE event_type = 'mutual_consent_introduction_created'"))?.count, 1);
  } finally { await db.close(); }
});

test("MC-21 mobile and WhatsApp reviews cannot claim each other's tokens", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const wa = await stageHomesInterest(db, { tenantId: TENANT, matchId: match.id, seekerParticipantId: seeker.participantId, actorId: SEEKER_PHONE,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`, sourceEventId: "wa-stage", traceId: "wa", expiresAt: "2026-09-01T10:15:00.000Z", now: NOW });
    const mobile = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    assert.equal(mobile.interestId, wa.interestId);
    await assert.rejects(() => confirmHomesMobileInterest(db, seeker, { token: wa.token, requestId: "wrong-channel", now: NOW }), (e: unknown) => e instanceof HomesConnectionsError && e.code === "forbidden");
    assert.equal((await confirmHomesMobileInterest(db, seeker, { token: mobile.token!, requestId: "right-channel", now: NOW })).status, "awaiting_approval");
  } finally { await db.close(); }
});

test("MC-22 contact privacy honors introduced switches, owner/staff and tenant boundaries", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const stranger = await strangerScope(db);
    assert.deepEqual(await readHomesConnectionContact(db, stranger, lister.participantId), { visible: false, canonicalPhone: null, basis: "not_authorized" });
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "privacy-interest", now: NOW });
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    await confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId: "privacy-consent", now: NOW });
    assert.equal((await readHomesConnectionContact(db, seeker, lister.participantId)).canonicalPhone, LISTER_PHONE, "No privacy row defaults to visible after introduction");
    await db.execute(`INSERT INTO homes_mobile_privacy_settings (tenant_id, participant_id, exact_location_visible, contact_visible_after_introduction, updated_at)
      VALUES ($1, $2, FALSE, FALSE, $3)`, [TENANT, lister.participantId, NOW]);
    assert.deepEqual(await readHomesConnectionContact(db, seeker, lister.participantId), { visible: false, canonicalPhone: null, basis: "not_authorized" });
    const hidden = (await listIntroducedConnections(db, seeker))[0];
    assert.equal(hidden?.otherPartyPhone, null);
    assert.equal(hidden?.contact.visible, false);
    const response = await runHandler(db, { pathname: "/api/homes/connections/connections", session: seeker });
    assert.equal(response.status, 200);
    assert.doesNotMatch(JSON.stringify(response.body), new RegExp(LISTER_PHONE.slice(3)));
    assert.equal((response.body as { connections: { otherParty: unknown }[] }).connections[0]?.otherParty, null);
    assert.equal((await readHomesConnectionContact(db, lister, lister.participantId)).basis, "owner");
    assert.equal((await readHomesConnectionContact(db, { ...stranger, authorizedStaff: true }, lister.participantId)).basis, "staff");
    assert.deepEqual(await readHomesConnectionContact(db, { ...seeker, tenantId: "another-tenant", authorizedStaff: true }, lister.participantId), { visible: false, canonicalPhone: null, basis: "not_authorized" });
    await db.execute("UPDATE homes_mobile_privacy_settings SET contact_visible_after_introduction = TRUE WHERE tenant_id = $1 AND participant_id = $2", [TENANT, lister.participantId]);
    assert.equal((await readHomesConnectionContact(db, seeker, lister.participantId)).canonicalPhone, LISTER_PHONE, "Exact location remains false and does not hide opted-in contact");
    await db.execute(`INSERT INTO homes_mobile_privacy_settings (tenant_id, participant_id, contact_visible_after_introduction, updated_at)
      VALUES ($1, $2, FALSE, $3)`, [TENANT, seeker.participantId, NOW]);
    const replay = await confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId: "privacy-replay", now: NOW });
    assert.equal(replay.status, "introduced");
    assert.equal(replay.sharedContact, null, "Even completed consent replay respects the other owner's latest switch");
  } finally { await db.close(); }
});

test("MC-23 after the lister is erased the seeker's connections, properties and inspection views still answer, and the seeker's report keeps its own words", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, match } = await seedMatch(db);
    const seeker = await seekerScope(db);
    const lister = await listerScope(db);
    const review = await stageHomesMobileInterest(db, seeker, { matchId: match.id, now: NOW });
    await confirmHomesMobileInterest(db, seeker, { token: review.token!, requestId: "mc23-confirm", now: NOW });
    const consent = await stageHomesMobileListerConsent(db, lister, { interestId: review.interestId, now: NOW });
    await confirmHomesMobileListerConsent(db, lister, { token: consent.token!, requestId: "mc23-approve", now: NOW });
    assert.ok((await db.queryOne<{ rental_costs_json: string | null }>("SELECT rental_costs_json FROM homes_listings WHERE id = $1", [listing.id]))?.rental_costs_json, "the listing has an itemised breakdown");
    // The seeker's own report on the listing names the lister's number in its details only.
    const reportId = randomUUID();
    const reason = "Asked for a deposit before any viewing";
    await db.execute("INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,'open','mc23-report',$7,$7)",
      [reportId, TENANT, listing.id, seeker.participantId, reason, "He said pay N200,000 to 0800 000 0411 first.", NOW]);

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: lister.participantId, actorId: "privacy-fulfilment", sourceEventId: "mc23-erase", traceId: "mc23-erase",
      authority: await homesErasureAuthority(db, TENANT, lister.participantId) });

    // The breakdown held the lister's charge names and description: cleared, not replaced by a stub a reader would parse.
    assert.equal((await db.queryOne<{ rental_costs_json: string | null }>("SELECT rental_costs_json FROM homes_listings WHERE id = $1", [listing.id]))?.rental_costs_json, null);
    const connections = await listIntroducedConnections(db, seeker);
    assert.equal(connections.length, 1);
    assert.equal(connections[0]?.listing.listingId, listing.id);
    assert.equal(connections[0]?.listing.rentMinorUnits, 3_500_000_00);
    // S88C-5: the seeker's open report holds the listing for staff (ENG-PLAN-0088 88C), but the
    // listing's own text is erased on the listing at once: the seeker sees what any erased listing
    // shows, and only the hold keeps a staff-only copy.
    assert.equal(connections[0]?.listing.apartmentType, "[erased]");
    assert.equal(connections[0]?.listing.areaLabel, publicHomesAreaLabel("[erased]") ?? null);
    assert.ok((await db.queryOne<{ held_listing_text: string | null }>("SELECT held_listing_text FROM homes_privacy_erasure_holds WHERE listing_id = $1 AND status = 'active'", [listing.id]))?.held_listing_text);
    const properties = await listHomesProperties(db, { tenantId: TENANT, participantId: seeker.participantId });
    assert.equal(properties.length, 1);
    assert.equal(properties[0]?.listingId, listing.id);
    // The withdrawn listing is no longer open for inspection: a not-found answer, not a failure.
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: seeker.participantId });
    await assert.rejects(() => inspectionListingContext(db, actor, listing.id), { name: "InspectionTrustError", code: "not_found" });
    // The report was still open, so it is held for staff unchanged (ENG-PLAN-0088 88C); once the
    // hold ends, only the value naming the lister's number goes and the seeker's reason stays.
    assert.deepEqual(await db.queryOne("SELECT reason, details FROM homes_listing_reports WHERE id = $1", [reportId]), { reason, details: "He said pay N200,000 to 0800 000 0411 first." });
    assert.equal((await releaseExpiredHomesErasureHolds(db, "2099-01-01T00:00:00.000Z")).released, 1);
    assert.deepEqual(await db.queryOne("SELECT reason, details FROM homes_listing_reports WHERE id = $1", [reportId]), { reason, details: "[erased]" });
  } finally { await db.close(); }
});

async function runHandler(
  db: AppDatabase,
  input: { pathname: string; session?: HomesConnectionsScope; body?: Record<string, unknown> },
): Promise<{ handled: boolean; status: number; body: unknown }> {
  const scope = input.session;
  let status = 0;
  let body: unknown = null;
  const ctx = {
    req: {} as never,
    res: {} as never,
    url: new URL(`http://localhost${input.pathname}`),
    method: "body" in input ? "POST" : "GET",
    pathname: input.pathname,
    db,
    config: {},
    requireSession: async () => {
      if (!scope) throw new Error("no session");
      return { participantId: scope.participantId, tenantId: scope.tenantId, conversationIdentity: scope.conversationIdentity, displayName: scope.displayName };
    },
    readJsonBody: async <T,>() => input.body as T,
    sendJson: (code: number, payload: unknown) => { status = code; body = payload; },
  };
  const handled = await handleHomesMobileConnectionsRoute(ctx);
  return { handled, status, body };
}

async function seedMatch(db: AppDatabase): Promise<{ listing: HomesListing; match: { id: string; listingId: string } }> {
  // Privacy's migration is integrated by foundation; this lane supplies its exact table as a test fixture.
  await db.execute(`CREATE TABLE IF NOT EXISTS homes_mobile_privacy_settings (
    tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
    exact_location_visible BOOLEAN NOT NULL DEFAULT FALSE, contact_visible_after_introduction BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, participant_id))`);
  const listing = await seedListing(db, LISTER_PHONE);
  const search = await seedSearch(db, SEEKER_PHONE);
  const evaluated = await evaluateHomesListingMatches(db, {
    tenantId: TENANT,
    listingId: listing.id,
    routeId: "homes-primary",
    channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
    sourceEventId: "listing-published",
    traceId: "trace-match",
    now: "2026-09-01T09:00:00.000Z",
  });
  const match = evaluated.eligible[0];
  assert.ok(match, "the seeded listing and search should match");
  return { listing, match: { id: match.id, listingId: match.listingId } };
}

async function seedListing(db: AppDatabase, phone: string): Promise<HomesListing> {
  const created = await createOrResumeHomesListingDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-09-01T08:00:00.000Z",
  });
  const scope = { tenantId: TENANT, actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude: 9.0765, longitude: 7.3986, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-09-01T08:01:00.000Z" });
  listing = await updateHomesListingDetails(db, {
    ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual",
    rentPeriodsDueUpfront: 1, feesConfirmed: true, availabilityDate: "2026-10-01", areaLabel: "Gwarinpa, Abuja",
    sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-09-01T08:02:00.000Z",
  });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-09-01T08:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-09-01T08:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope, "2026-09-01T08:04:30.000Z");
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-09-01T08:30:00.000Z", now: "2026-09-01T08:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-09-01T08:06:00.000Z" });
}

async function seedSearch(db: AppDatabase, phone: string) {
  const created = await createOrResumeHomesSearchDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `search:${phone}`, traceId: `trace:search:${phone}`, now: "2026-09-01T08:10:00.000Z",
  });
  const scope = { tenantId: TENANT, actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  const search = await updateHomesSearch(db, {
    ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa, Abuja",
    maxRentMinorUnits: 4_000_000_00, maxRentPeriod: "annual", moveInStart: "2026-10-01", moveInEnd: "2026-10-31",
    mobilityPreferenceConfirmed: true, notificationPreference: "standard", notificationConsent: true, expiresAt: "2026-12-01T00:00:00.000Z",
    sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-09-01T08:11:00.000Z",
  });
  const review = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: `search-review:${phone}`, traceId: `trace:search-review:${phone}`, expiresAt: "2026-09-01T08:40:00.000Z", now: "2026-09-01T08:12:00.000Z" });
  const active = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${phone}`, traceId: `trace:search-activate:${phone}`, now: "2026-09-01T08:13:00.000Z" });
  return { ...active, participantId: created.participant.id };
}

async function participantIdFor(db: AppDatabase, phone: string): Promise<string> {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [TENANT, phone]);
  assert.ok(row, `the participant for ${phone} should exist`);
  return row.id;
}

function scopeFor(participantId: string): HomesConnectionsScope {
  return { tenantId: TENANT, participantId, conversationIdentity: `whatsapp:${participantId}`, displayName: null };
}

async function seekerScope(db: AppDatabase): Promise<HomesConnectionsScope> {
  return scopeFor(await participantIdFor(db, SEEKER_PHONE));
}

async function listerScope(db: AppDatabase): Promise<HomesConnectionsScope> {
  return scopeFor(await participantIdFor(db, LISTER_PHONE));
}

async function strangerScope(db: AppDatabase): Promise<HomesConnectionsScope> {
  const stranger = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone <> $2 AND canonical_phone <> $3 LIMIT 1", [TENANT, SEEKER_PHONE, LISTER_PHONE]);
  if (stranger) return scopeFor(stranger.id);
  await db.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, $2, $3, 'whatsapp', $4, $4)", ["00000000-0000-4000-8000-00000000cafe", TENANT, "+2348000000499", NOW]);
  return scopeFor("00000000-0000-4000-8000-00000000cafe");
}
