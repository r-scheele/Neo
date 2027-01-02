import "./support/block-network";
import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createOrResumeHomesSearchDraft, confirmHomesSearchAction, stageHomesSearchAction, updateHomesSearch } from "../src/homes/homes-searches";
import {
  listHomesSearchAlertConsents,
  readHomesAlertPreferenceOptions,
  setHomesSearchAlertConsent,
} from "../src/homes/mobile-privacy-notifications/alert-consents";
import {
  listHomesDeviceTokens,
  registerHomesDeviceToken as registerDeviceTokenRaw,
  revokeHomesDeviceToken,
  revokeHomesDeviceTokensForSession,
} from "../src/homes/mobile-privacy-notifications/devices";
import {
  buildHomesPushPayload,
  createHomesSandboxPushProvider,
  deliverHomesDeviceNotifications,
  enqueueHomesDeviceNotification,
  listHomesDeviceNotifications,
  markHomesDeviceNotificationRead,
  readHomesNotificationPreferences,
  updateHomesNotificationPreference,
} from "../src/homes/mobile-privacy-notifications/notifications";
import {
  confirmHomesPrivacyRequest,
  createHomesPrivacyRequest,
  listHomesPrivacyRequests,
  readHomesListingView,
  updateHomesPrivacySettings,
} from "../src/homes/mobile-privacy-notifications/privacy";
import { listHomesListingReports, listHomesReportReasons, submitHomesListingReport } from "../src/homes/mobile-privacy-notifications/reports";
import { authorizeHomesNotificationTarget } from "../src/homes/mobile-privacy-notifications/targets";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "../src/homes/mobile-privacy-notifications/routes";
import { syncHomesMobileNotifications } from "../src/homes/mobile-privacy-notifications/events";
import type { HomesMobilePrivacyRouteContext, HomesMobilePrivacySession } from "../src/homes/mobile-privacy-notifications/types";

import { withHomesCapabilityDispatchGate } from "../src/shared/platform/homes-capability-dispatch";

const TENANT = "neo-homes";
const NOW = "2026-10-21T10:00:00.000Z";

test("Homes mobile alert preferences are read from the database and consent is recorded per search", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const options = await readHomesAlertPreferenceOptions(db);
    assert.deepEqual(options, ["instant", "standard"]);

    const participant = await seedParticipant(db, "+2348000000901");
    const search = await seedSearch(db, participant, "+2348000000901", false);

    const granted = await setHomesSearchAlertConsent(db, {
      tenantId: TENANT,
      participantId: participant,
      searchId: search.id,
      consent: true,
      preference: "standard",
      sourceEventId: "alert-consent-granted",
      now: NOW,
    });
    assert.equal(granted.notificationConsent, true);
    assert.equal(granted.notificationPreference, "standard");
    assert.ok(granted.notificationConsentAt);

    const events = await db.query<{ event_type: string }>(
      "SELECT event_type FROM homes_search_events WHERE subscription_id = $1 AND event_type = 'search_alert_consent_updated'",
      [search.id],
    );
    assert.equal(events.length, 1);

    await assert.rejects(
      () => setHomesSearchAlertConsent(db, {
        tenantId: TENANT, participantId: participant, searchId: search.id, consent: true, preference: "instant_plus",
        sourceEventId: "alert-consent-bad", now: NOW,
      }),
      /not allowed/,
    );

    const withdrawn = await setHomesSearchAlertConsent(db, {
      tenantId: TENANT, participantId: participant, searchId: search.id, consent: false, sourceEventId: "alert-consent-withdrawn", now: NOW,
    });
    assert.equal(withdrawn.notificationConsent, false);
    assert.equal(withdrawn.notificationConsentAt, undefined);

    const listed = await listHomesSearchAlertConsents(db, { tenantId: TENANT, participantId: participant });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.notificationConsent, false);
  } finally { await db.close(); }
});

test("Homes device tokens refresh, are revoked when a session ends, and never cross accounts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const first = await seedParticipant(db, "+2348000000902");
    const second = await seedParticipant(db, "+2348000000903");

    const registered = await registerHomesDeviceToken(db, {
      tenantId: TENANT, participantId: first, sessionId: "session-1", platform: "ios", pushToken: "ExponentPushToken[device-token-0001]",
    });
    assert.equal(registered.created, true);
    assert.equal(registered.token.status, "active");

    const refreshed = await registerHomesDeviceToken(db, {
      tenantId: TENANT, participantId: first, sessionId: "session-1", platform: "ios", pushToken: "ExponentPushToken[device-token-0001]", appVersion: "1.2.3",
    });
    assert.equal(refreshed.created, false);
    assert.equal(refreshed.token.id, registered.token.id);
    assert.equal(refreshed.token.appVersion, "1.2.3");
    assert.equal((await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: first })).length, 1);

    const revoked = await revokeHomesDeviceTokensForSession(db, { tenantId: TENANT, sessionId: "session-1" });
    assert.equal(revoked, 1);
    assert.equal((await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: first }))[0]?.status, "revoked");

    const moved = await registerHomesDeviceToken(db, {
      tenantId: TENANT, participantId: second, sessionId: "session-2", platform: "ios", pushToken: "ExponentPushToken[device-token-0001]",
    });
    assert.equal(moved.replacedAccount, true);
    assert.equal(moved.token.participantId, second);
    assert.equal(moved.token.status, "active");
    const firstTokens = await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: first });
    assert.equal(firstTokens.length, 0);
    assert.equal((await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: second }))[0]?.status, "active");

    const ownRevoke = await revokeHomesDeviceToken(db, { tenantId: TENANT, participantId: second, deviceId: moved.token.id });
    assert.equal(ownRevoke, true);
    assert.equal((await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: second }))[0]?.status, "revoked");
  } finally { await db.close(); }
});

test("Homes device notifications deduplicate, follow the opt out, and need match alert consent", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await seedParticipant(db, "+2348000000904");
    const consented = await seedSearch(db, participant, "+2348000000904", true, "search-a");
    const withdrawn = await seedSearch(db, participant, "+2348000000904", true, "search-b");
    await setHomesSearchAlertConsent(db, {
      tenantId: TENANT, participantId: participant, searchId: withdrawn.id, consent: false, sourceEventId: "withdraw-alert", now: NOW,
    });

    const created = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: participant, kind: "match_alert", targetType: "search", targetId: consented.id,
      idempotencyKey: "match:1", searchId: consented.id, now: NOW,
    });
    assert.equal(created.created, true);
    assert.ok(created.id);

    const duplicate = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: participant, kind: "match_alert", targetType: "search", targetId: consented.id,
      idempotencyKey: "match:1", searchId: consented.id, now: NOW,
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.id, created.id);
    assert.equal((await listHomesDeviceNotifications(db, { tenantId: TENANT, participantId: participant })).length, 1);

    const withoutConsent = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: participant, kind: "match_alert", targetType: "search", targetId: withdrawn.id,
      idempotencyKey: "match:2", searchId: withdrawn.id, now: NOW,
    });
    assert.equal(withoutConsent.suppressed, true);
    assert.equal(withoutConsent.id, null);

    await updateHomesNotificationPreference(db, { tenantId: TENANT, participantId: participant, kind: "interest_request", enabled: false, now: NOW });
    const optedOut = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: participant, kind: "interest_request", targetType: "search", targetId: consented.id,
      idempotencyKey: "interest:1", now: NOW,
    });
    assert.equal(optedOut.suppressed, true);
    const preferences = await readHomesNotificationPreferences(db, { tenantId: TENANT, participantId: participant });
    assert.deepEqual(preferences.map((item) => item.enabled).sort(), [false, false, true, true]);

    const notification = (await listHomesDeviceNotifications(db, { tenantId: TENANT, participantId: participant }))[0];
    assert.ok(notification);
    assert.equal(await markHomesDeviceNotificationRead(db, { tenantId: TENANT, participantId: participant, notificationId: notification.id, now: NOW }), true);
    assert.equal(await markHomesDeviceNotificationRead(db, { tenantId: TENANT, participantId: participant, notificationId: notification.id, now: NOW }), false);
  } finally { await db.close(); }
});

test("Homes push payloads carry no private data and a failed delivery is retried", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const lister = await seedParticipant(db, "+2348000000905");
    const seeker = await seedParticipant(db, "+2348000000906");
    const search = await seedSearch(db, seeker, "+2348000000906", true);
    const listing = await seedListing(db, lister, 9.0765, 7.3986);
    const match = await seedMatch(db, listing, search, seeker, lister);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: seeker, sessionId: "session-seeker", platform: "ios", pushToken: "ExponentPushToken[device-token-0002]" });

    await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: seeker, kind: "match_alert", targetType: "match", targetId: match.id,
      idempotencyKey: "match-alert:1", searchId: search.id, now: NOW,
    });

    const sandbox = createHomesSandboxPushProvider();
    const delivered = await deliverHomesDeviceNotifications(db, { tenantId: TENANT, participantId: seeker, provider: sandbox, now: NOW });
    assert.equal(delivered.delivered, 1);
    assert.equal(sandbox.sent.length, 1);
    const payload = JSON.stringify(sandbox.sent[0]?.data ?? {});
    assert.doesNotMatch(payload, /2348000000905|2348000000906/);
    assert.doesNotMatch(payload, /9\.0765|7\.3986/);
    assert.doesNotMatch(payload, /Gwarinpa|rent|₦/i);

    const notification = (await listHomesDeviceNotifications(db, { tenantId: TENANT, participantId: seeker }))[0];
    assert.ok(notification);
    const pushPayload = buildHomesPushPayload(notification);
    assert.deepEqual(Object.keys(pushPayload).sort(), ["body", "deepLink", "kind", "notificationId", "title"]);

    const retried = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: seeker, kind: "match_alert", targetType: "match", targetId: match.id,
      idempotencyKey: "match-alert:retry", searchId: search.id, now: NOW,
    });
    let attempts = 0;
    const failing = {
      name: "failing",
      async send() { attempts += 1; throw new Error("provider unavailable"); },
    };
    const failed = await deliverHomesDeviceNotifications(db, { tenantId: TENANT, participantId: seeker, provider: failing, now: NOW });
    assert.equal(failed.failed, 1);
    const after = (await listHomesDeviceNotifications(db, { tenantId: TENANT, participantId: seeker })).find(n => n.id === retried.id);
    assert.equal(after?.status, "failed");
    assert.equal(after?.attempts, 1);
    assert.ok(after?.lastError);
    assert.equal(attempts, 1);
    assert.equal((await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:seeker,provider:sandbox,now:NOW})).delivered,1);
    assert.equal((await listHomesDeviceNotifications(db,{tenantId:TENANT,participantId:seeker})).find(n=>n.id===retried.id)?.attempts,2);
  } finally { await db.close(); }
});

test("Homes deep links reauthorize the target and never cross accounts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const lister = await seedParticipant(db, "+2348000000907");
    const seeker = await seedParticipant(db, "+2348000000908");
    const other = await seedParticipant(db, "+2348000000909");
    const search = await seedSearch(db, seeker, "+2348000000908", true);
    const listing = await seedListing(db, lister, 9.0765, 7.3986);
    const match = await seedMatch(db, listing, search, seeker, lister);
    const created = await enqueueHomesDeviceNotification(db, {
      tenantId: TENANT, participantId: seeker, kind: "match_alert", targetType: "match", targetId: match.id,
      idempotencyKey: "deep-link:1", searchId: search.id, now: NOW,
    });
    assert.ok(created.id);

    const target = await authorizeHomesNotificationTarget(db, {
      tenantId: TENANT, participantId: seeker, targetType: "match", targetId: match.id,
    });
    assert.equal(target.screen, "match");
    assert.doesNotMatch(JSON.stringify(target), /23480000009/);

    await assert.rejects(
      () => authorizeHomesNotificationTarget(db, { tenantId: TENANT, participantId: other, targetType: "match", targetId: match.id }),
      /not available for this participant/,
    );

    const own = await runHandler(db, sessionFor(seeker, "session-seeker"), "GET", `/api/homes/privacy-notifications/notifications/${created.id}/target`);
    assert.equal(own.status, 200);
    const foreign = await runHandler(db, sessionFor(other, "session-other"), "GET", `/api/homes/privacy-notifications/notifications/${created.id}/target`);
    assert.equal(foreign.status, 404);
  } finally { await db.close(); }
});

test("Homes reports use the database reasons and the evidence they allow", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const reasons = await listHomesReportReasons(db);
    assert.ok(reasons.length >= 5);
    assert.ok(reasons.some((reason) => reason.reasonCode === "wrong_price"));
    assert.ok(reasons.some((reason) => reason.requiresEvidence));

    const lister = await seedParticipant(db, "+2348000000910");
    const reporter = await seedParticipant(db, "+2348000000911");
    const listing = await seedListing(db, lister, 9.0765, 7.3986);

    const report = await submitHomesListingReport(db, {
      tenantId: TENANT, listingId: listing.id, reporterParticipantId: reporter, reasonCode: "wrong_price",
      details: "The listing said 2 million naira a year.", evidence: [{ kind: "screenshot", note: "the first price shown" }],
      sourceEventId: "report-1", now: NOW,
    });
    assert.equal(report.reason, "wrong_price");
    assert.equal(report.status, "open");
    assert.equal(report.evidence.length, 1);
    assert.equal(report.evidence[0]?.kind, "screenshot");

    const stored = await db.queryOne<{ reason: string; details: string }>(
      "SELECT reason, details FROM homes_listing_reports WHERE id = $1", [report.id],
    );
    assert.equal(stored?.reason, "wrong_price");
    assert.match(stored?.details ?? "", /2 million naira/);

    await assert.rejects(
      () => submitHomesListingReport(db, {
        tenantId: TENANT, listingId: listing.id, reporterParticipantId: reporter, reasonCode: "not_a_reason",
        sourceEventId: "report-2", now: NOW,
      }),
      /not one the database allows/,
    );
    await assert.rejects(
      () => submitHomesListingReport(db, {
        tenantId: TENANT, listingId: listing.id, reporterParticipantId: reporter, reasonCode: "wrong_price",
        evidence: [{ kind: "video" }], sourceEventId: "report-3", now: NOW,
      }),
      /evidence kind is not allowed/,
    );
    await assert.rejects(
      () => submitHomesListingReport(db, {
        tenantId: TENANT, listingId: listing.id, reporterParticipantId: reporter, reasonCode: "suspected_scam",
        sourceEventId: "report-4", now: NOW,
      }),
      /needs evidence/,
    );
    await assert.rejects(
      () => submitHomesListingReport(db, {
        tenantId: TENANT, listingId: listing.id, reporterParticipantId: lister, reasonCode: "wrong_price",
        sourceEventId: "report-5", now: NOW,
      }),
      /cannot report your own listing/,
    );

    const mine = await listHomesListingReports(db, { tenantId: TENANT, reporterParticipantId: reporter });
    assert.equal(mine.length, 1);
    const someoneElse = await listHomesListingReports(db, { tenantId: TENANT, reporterParticipantId: lister });
    assert.equal(someoneElse.length, 0);
  } finally { await db.close(); }
});

test("Homes privacy requests delete a search and record what the information deletion had to keep", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await seedParticipant(db, "+2348000000912");
    const search = await seedSearch(db, participant, "+2348000000912", true);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: participant, sessionId: "session-privacy", platform: "ios", pushToken: "ExponentPushToken[device-token-0003]" });

    const opened = await createHomesPrivacyRequest(db, {
      tenantId: TENANT, participantId: participant, requestType: "search_deletion", subjectId: search.id, sourceEventId: "privacy-search-1", now: NOW,
    });
    assert.equal(opened.request.status, "received");
    assert.ok(opened.reviewSummary);
    assert.ok(opened.confirmationToken);
    const replay = await createHomesPrivacyRequest(db, { tenantId: TENANT, participantId: participant, requestType: "search_deletion", subjectId: search.id, sourceEventId: "privacy-search-1", now: NOW });
    assert.equal(replay.request.id, opened.request.id);
    assert.equal(replay.confirmationToken, opened.confirmationToken);
    assert.doesNotMatch(opened.reviewSummary ?? "", /9\.0765|7\.3981/);

    const deleteSearch = AsyncLocalStorage.bind(() => confirmHomesPrivacyRequest(db, {
      tenantId: TENANT, participantId: participant, requestId: opened.request.id, confirmationEventId: "privacy-search-1-confirm", now: NOW,
    }));
    const completed = await withHomesCapabilityDispatchGate(db, TENANT, [participant], deleteSearch);
    assert.equal(completed.status, "completed");
    const searchRow = await db.queryOne<{ status: string; notification_consent: boolean; area_label: string | null }>(
      "SELECT status, notification_consent, area_label FROM homes_search_subscriptions WHERE id = $1", [search.id],
    );
    assert.equal(searchRow?.status, "deleted");
    assert.equal(searchRow?.notification_consent, false);
    assert.equal(searchRow?.area_label, null);

    const reportOwner=await seedParticipant(db,"+2348000000990");
    const reportedListing=await seedListing(db,reportOwner,9,7);
    const ownReport=await submitHomesListingReport(db,{tenantId:TENANT,listingId:reportedListing.id,reporterParticipantId:participant,reasonCode:"suspected_scam",evidence:[{kind:"text",note:"private-deletion-fixture-note"}],sourceEventId:"deletion-note",now:NOW});
    const information = await createHomesPrivacyRequest(db, {
      tenantId: TENANT, participantId: participant, requestType: "homes_information_deletion", sourceEventId: "privacy-info-1", now: NOW,
    });
    assert.equal(information.request.status, "received");
    const replayInformation = await createHomesPrivacyRequest(db, { tenantId: TENANT, participantId: participant, requestType: "homes_information_deletion", sourceEventId: "privacy-info-1", now: NOW });
    assert.equal(replayInformation.request.id, information.request.id);
    const deleted = await confirmHomesPrivacyRequest(db, {
      tenantId: TENANT, participantId: participant, requestId: information.request.id, confirmationEventId: "privacy-info-1-confirm", now: NOW,
    });
    assert.equal(deleted.status, "completed_with_retained_records");
    assert.ok(deleted.retainedRecords.length >= 1);
    assert.equal((await db.query("SELECT id FROM homes_listing_report_evidence WHERE tenant_id=$1 AND report_id=$2",[TENANT,ownReport.id])).length,0);
    assert.match(deleted.deletedSummary, /Searches deleted/);
    const participantRow = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1", [participant]);
    assert.match(participantRow?.canonical_phone ?? "", /^deleted:/);
    const devices = await listHomesDeviceTokens(db, { tenantId: TENANT, participantId: participant });
    // Erasure deletes push registrations, including revoked or replaced rows (DESIGN-SPEC-0088).
    assert.equal(devices.length, 0);
    assert.equal(participantRow?.canonical_phone, `deleted:participant:${participant}`);

    const requests = await listHomesPrivacyRequests(db, { tenantId: TENANT, participantId: participant });
    assert.equal(requests.length, 2);
  } finally { await db.close(); }
});

test("ten confirmations share an erasure wait without occupying the PostgreSQL pool", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const participant = await seedParticipant(db, "+2348000000925");
    const { request } = await createHomesPrivacyRequest(db, {
      tenantId: TENANT, participantId: participant, requestType: "homes_information_deletion", sourceEventId: "shared-erasure", now: NOW,
    });
    let observed = 0;
    let allRead!: () => void;
    const read = new Promise<void>((done) => { allRead = done; });
    const watched = new Proxy(db, {
      get(target, key) {
        if (key === "queryOne") return async (sql: string, params?: unknown[]) => {
          const result = await target.queryOne(sql, params);
          if (sql.includes("FROM homes_privacy_requests WHERE id")) {
            if (++observed === 10) allRead();
          }
          return result;
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const confirm = AsyncLocalStorage.bind((requestId: string, event: string) => confirmHomesPrivacyRequest(watched, {
      tenantId: TENANT, participantId: participant, requestId, confirmationEventId: event, now: NOW,
    }));
    let pending: Promise<Awaited<ReturnType<typeof confirmHomesPrivacyRequest>>[]> | undefined;
    await withHomesCapabilityDispatchGate(db, TENANT, [participant], async () => {
      await assert.rejects(() => confirm("wrong-request", "unknown"), /not available/);
      observed = 0;
      pending = Promise.all(Array.from({ length: 10 }, (_, index) => confirm(request.id, `tap-${index}`)));
      await read;
      assert.deepEqual(await watched.queryOne("SELECT 1 AS ready"), { ready: 1 });
    });
    const results = await pending;
    assert.equal(results?.length, 10);
    const first = results?.[0];
    assert.equal(first?.status, "completed_with_retained_records");
    assert.ok(results?.every((result) => result === first), "All concurrent confirmations use the same erasure result");
  } finally { await db.close(); }
});

test("Homes listing views keep the exact location and the contact private until they are allowed", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const lister = await seedParticipant(db, "+2348000000913");
    const seeker = await seedParticipant(db, "+2348000000914");
    const stranger = await seedParticipant(db, "+2348000000915");
    const search = await seedSearch(db, seeker, "+2348000000914", true);
    const listing = await seedListing(db, lister, 9.0765, 7.3986);
    const match = await seedMatch(db, listing, search, seeker, lister);

    const owner = await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: lister });
    assert.deepEqual(owner.exactLocation, { latitude: 9.0765, longitude: 7.3986 });
    assert.equal(owner.contact.visible, true);
    assert.equal(owner.contact.canonicalPhone, "+2348000000913");

    const guest = await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: stranger });
    assert.equal(guest.exactLocation, null);
    assert.equal(guest.contact.visible, false);
    assert.equal(guest.contact.canonicalPhone, null);
    assert.equal(guest.contact.basis, "not_authorized");
    assert.equal(guest.areaLabel, "Gwarinpa, Abuja");

    const matched = await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: seeker });
    assert.equal(matched.exactLocation, null);
    assert.equal(matched.contact.visible, false);

    await seedIntroduction(db, match, seeker, lister);
    const introduced = await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: seeker });
    assert.equal(introduced.exactLocation, null);
    assert.equal(introduced.contact.visible, true);
    assert.equal(introduced.contact.basis, "completed_introduction");
    await updateHomesPrivacySettings(db, { tenantId: TENANT, participantId: lister, exactLocationVisible: true, contactVisibleAfterIntroduction: false });
    const hiddenContact = await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: seeker });
    assert.equal(hiddenContact.contact.visible, false);
    assert.equal(hiddenContact.contact.canonicalPhone, null);
    assert.deepEqual(hiddenContact.exactLocation, { latitude: 9.0765, longitude: 7.3986 });
    assert.equal((await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: lister })).contact.visible, true);
    assert.equal((await readHomesListingView(db, { tenantId: TENANT, listingId: listing.id, participantId: stranger, isStaff: true })).contact.visible, true);
  } finally { await db.close(); }
});

test("Homes mobile privacy routes need a session and never return another participant's data", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const participant = await seedParticipant(db, "+2348000000916");
    const other = await seedParticipant(db, "+2348000000917");
    const search = await seedSearch(db, participant, "+2348000000916", true);

    const anonymous = await runHandler(db, null, "GET", "/api/homes/privacy-notifications/settings");
    assert.equal(anonymous.status, 401);

    const settings = await runHandler(db, sessionFor(participant, "session-settings"), "GET", "/api/homes/privacy-notifications/settings");
    assert.equal(settings.status, 200);
    const bundle = settings.payload as { preferences: Array<{ kind: string }>; allowedPreferences: string[]; searches: Array<{ searchId: string }> };
    assert.equal(bundle.preferences.length, 4);
    assert.deepEqual(bundle.allowedPreferences, ["instant", "standard"]);
    assert.equal(bundle.searches[0]?.searchId, search.id);

    const reasons = await runHandler(db, sessionFor(participant, "session-settings"), "GET", "/api/homes/reports/reasons");
    assert.equal(reasons.status, 200);
    assert.ok(((reasons.payload as { reasons: unknown[] }).reasons).length > 0);

    const foreign = await runHandler(db, sessionFor(other, "session-other"), "GET", "/api/homes/privacy-notifications/alert-consents");
    assert.equal(foreign.status, 200);
    assert.equal(((foreign.payload as { searches: unknown[] }).searches).length, 0);

    const help = await runHandler(db, sessionFor(participant, "session-settings"), "GET", "/api/homes/help");
    assert.equal(help.status, 200);
    assert.ok(((help.payload as { topics: unknown[] }).topics).length >= 5);

    const missingTopic = await runHandler(db, sessionFor(participant, "session-settings"), "GET", "/api/homes/help/not_a_topic");
    assert.equal(missingTopic.status, 404);
  } finally { await db.close(); }
});

function sessionFor(participantId: string, sessionId: string): HomesMobilePrivacySession {
  return {
    sessionId,
    tenantId: TENANT,
    participantId,
    conversationIdentity: `whatsapp:+2348000000000`,
    canonicalPhone: "+2348000000000",
    isStaff: false,
  };
}

async function runHandler(
  db: AppDatabase,
  session: HomesMobilePrivacySession | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; payload: unknown }> {
  const url = new URL(`http://127.0.0.1${path}`);
  let sent: { status: number; payload: unknown } | null = null;
  const ctx: HomesMobilePrivacyRouteContext = {
    url,
    method,
    pathname: url.pathname,
    db,
    requireSession: async () => {
      if (!session) throw new Error("Homes session is required.");
      return session;
    },
    readJsonBody: async <T,>() => (body ?? {}) as T,
    sendJson: (status, payload) => { sent = { status, payload }; },
  };
  const handled = await HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER(ctx);
  assert.equal(handled, true);
  assert.ok(sent, `the route did not answer ${path}`);
  return sent as { status: number; payload: unknown };
}

async function seedParticipant(db: AppDatabase, phone: string): Promise<string> {
  const participant = await getOrCreateHomesParticipant(db, {
    tenantId: TENANT, phoneNumber: phone, now: NOW,
  });
  return participant.id;
}

async function seedSearch(
  db: AppDatabase,
  participantId: string,
  phone: string,
  consent: boolean,
  sourceEventId = "search",
): Promise<{ id: string }> {
  const conversationIdentity = `homes-primary:${phone}:${sourceEventId}`;
  const created = await createOrResumeHomesSearchDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity,
    sourceRouteId: "homes-primary", sourceEventId: `search:${sourceEventId}`, traceId: `trace:search:${sourceEventId}`, now: NOW,
  });
  const scope = {
    tenantId: TENANT, actorId: phone, participantId: created.participant.id,
    subscriptionId: created.subscription.id, conversationIdentity,
  };
  const search = await updateHomesSearch(db, {
    ...scope, expectedVersion: created.subscription.version, apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa, Abuja",
    maxRentMinorUnits: 4_000_000_00, maxRentPeriod: "annual", feeTreatment: "rent_plus_disclosed_fees",
    moveInStart: "2026-11-01", moveInEnd: "2026-11-30", mobilityPreferenceConfirmed: true,
    notificationPreference: "standard", notificationConsent: consent, expiresAt: "2026-12-01T00:00:00.000Z",
    sourceEventId: `search-details:${sourceEventId}`, traceId: `trace:details:${sourceEventId}`, now: NOW,
  });
  if (!consent) return { id: search.id };
  const review = await stageHomesSearchAction(db, {
    ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: `search-review:${sourceEventId}`,
    traceId: `trace:review:${sourceEventId}`, expiresAt: "2026-10-21T11:00:00.000Z", now: NOW,
  });
  const active = await confirmHomesSearchAction(db, {
    ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${sourceEventId}`,
    traceId: `trace:activate:${sourceEventId}`, now: NOW,
  });
  return { id: active.id };
}

async function seedListing(db: AppDatabase, ownerParticipantId: string, latitude: number, longitude: number): Promise<{ id: string }> {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_listings (
       id, tenant_id, owner_participant_id, conversation_identity, source_route_id, source_event_id, status,
       apartment_type, rent_minor_units, currency, rent_period, rent_periods_due_upfront, fees_confirmed, availability_date, area_label,
       latitude, longitude, location_source, location_provenance_event_id, version, published_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'homes-primary', $5, 'published', 'Two-bedroom flat', 350000000, 'NGN', 'annual', 1, TRUE,
       '2026-11-01', 'Gwarinpa, Abuja', $6, $7, 'whatsapp_shared_location', $8, 1, $9, $9, $9)`,
    [id, TENANT, ownerParticipantId, "homes-primary:listing", `listing:${id}`, latitude, longitude, `location:${id}`, NOW],
  );
  return { id };
}

async function seedMatch(
  db: AppDatabase,
  listing: { id: string },
  search: { id: string },
  seekerParticipantId: string,
  listerParticipantId: string,
): Promise<{ id: string }> {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_matches (
       id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id,
       lister_participant_id, status, eligibility_digest, reason_json, annual_total_minor_units, created_at, updated_at
     ) VALUES ($1, $2, $3, (SELECT version FROM homes_listings WHERE id=$3), $4, (SELECT version FROM homes_search_subscriptions WHERE id=$4), $5, $6, 'eligible', $7, '[]', 350000000, $8, $8)`,
    [id, TENANT, listing.id, search.id, seekerParticipantId, listerParticipantId, "digest".repeat(16), NOW],
  );
  return { id };
}

async function seedIntroduction(
  db: AppDatabase,
  match: { id: string },
  seekerParticipantId: string,
  listerParticipantId: string,
): Promise<void> {
  const interestId = randomUUID();
  await db.execute(
    `INSERT INTO homes_interests (
       id, tenant_id, match_id, listing_id, listing_version, subscription_id, subscription_version,
       seeker_participant_id, status, review_digest, expressed_at, created_at, updated_at
     ) SELECT $1, $2, m.id, m.listing_id, m.listing_version, m.subscription_id, m.subscription_version,
       m.seeker_participant_id, 'expressed', $3, $4, $4, $4
       FROM homes_matches m WHERE m.id = $5`,
    [interestId, TENANT, "digest".repeat(16), NOW, match.id],
  );
  const listingId = await db.queryOne<{ listing_id: string }>("SELECT listing_id FROM homes_matches WHERE id = $1", [match.id]);
  const subscriptionId = await db.queryOne<{ subscription_id: string }>("SELECT subscription_id FROM homes_matches WHERE id = $1", [match.id]);
  await db.execute(
    `INSERT INTO homes_introductions (
       id, tenant_id, match_id, interest_id, listing_id, subscription_id, seeker_participant_id, lister_participant_id,
       status, introduction_digest, introduced_at, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'introduced', $9, $10, $10)`,
    [randomUUID(), TENANT, match.id, interestId, listingId?.listing_id, subscriptionId?.subscription_id,
      seekerParticipantId, listerParticipantId, "digest".repeat(16), NOW],
  );
}

test("privacy HTTP routes require canonical challenge verification and reject revoked or fake sessions", async () => {
  const { startHomesSandboxServer } = await import("../src/homes/mobile-privacy-notifications/sandbox-server");
  const { testPostgresDatabaseUrl } = await import("../src/shared/db");
  const { server, db } = await startHomesSandboxServer({
    databaseUrl: testPostgresDatabaseUrl(), port: 0,
    schema: `privacy_http_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true,
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const request = async (path: string, body?: unknown, token?: string, extraHeaders: Record<string, string> = {}) => {
    const response = await fetch(`${origin}/api/homes/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Roam-Platform": "native", ...extraHeaders,
        ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  try {
    assert.equal((await request("privacy-notifications/settings", undefined, undefined, { "X-Homes-Sandbox": "1" })).status, 401);
    const challenge = await request("auth/challenge", { phone: "+2348000000996" });
    assert.equal(challenge.status, 200);
    assert.match(challenge.body.verificationCodePreview, /^\d{6}$/);
    assert.equal((await request("auth/verify", { challengeId: challenge.body.challengeId, code: "invalid" })).status, 401);
    const verified = await request("auth/verify", { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview });
    assert.equal(verified.status, 200);
    const token = verified.body.token as string;
    const settings = await request("privacy-notifications/settings", undefined, token);
    assert.equal(settings.status, 200);
    assert.equal(settings.body.preferences.length, 4);
    assert.equal((await request("auth/session", undefined, token)).body.session.participantId, verified.body.session.participantId);
    assert.equal((await request("auth/verify", { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview })).status, 409);
    // There is no HTTP shortcut that generates or delivers notifications.
    assert.equal((await request("privacy-notifications/notifications/simulate", {}, token)).status, 404);
    assert.equal((await request("auth/sign-out", {}, token)).status, 200);
    assert.equal((await request("privacy-notifications/settings", undefined, token)).status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await db.close();
  }
});

test("queued alerts recheck consent, pause, expiry and kind opt-out before device delivery", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const participant = await seedParticipant(db, "+2348000000960");
    const lister = await seedParticipant(db, "+2348000000961");
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: participant, sessionId: "consent-recheck", platform: "ios", pushToken: "ExponentPushToken[consent-recheck]" });
    for (const reason of ["consent", "paused", "deleted", "expired", "preference"]) {
      const search = await seedSearch(db, participant, "+2348000000960", true, reason);
      const listing = await seedListing(db,lister,9,7);
      const match = await seedMatch(db,listing,search,participant,lister);
      const queued = await enqueueHomesDeviceNotification(db, { tenantId: TENANT, participantId: participant, kind:"match_alert", targetType:"match",targetId:match.id,searchId:search.id,idempotencyKey:`recheck:${reason}`,now:NOW });
      assert.ok(queued.id);
      if (reason === "preference") await updateHomesNotificationPreference(db,{tenantId:TENANT,participantId:participant,kind:"match_alert",enabled:false,now:NOW});
      else if (reason === "consent") await setHomesSearchAlertConsent(db,{tenantId:TENANT,participantId:participant,searchId:search.id,consent:false,sourceEventId:"withdraw-before-send",now:NOW});
      else if (reason === "expired") await db.execute("UPDATE homes_search_subscriptions SET expires_at=$1 WHERE id=$2",["2026-01-01T00:00:00.000Z",search.id]);
      else await db.execute("UPDATE homes_search_subscriptions SET status=$1 WHERE id=$2",[reason,search.id]);
      const provider=createHomesSandboxPushProvider();
      await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:participant,provider,now:NOW});
      assert.equal(provider.sent.length,0,reason);
      assert.equal((await db.queryOne<{status:string}>("SELECT status FROM homes_mobile_notifications WHERE id=$1",[queued.id]))?.status,"suppressed",reason);
      await updateHomesNotificationPreference(db,{tenantId:TENANT,participantId:participant,kind:"match_alert",enabled:true,now:NOW});
    }
  } finally { await db.close(); }
});

test("concurrent delivery and partial retry send once per successful device", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db=openTestDatabase(); await runMigrations(db);
  try {
    const participant=await seedParticipant(db,"+2348000000965");
    const search=await seedSearch(db,participant,"+2348000000965",true);
    for(const n of [1,2]) await registerHomesDeviceToken(db,{tenantId:TENANT,participantId:participant,sessionId:`delivery-${n}`,platform:"ios",pushToken:`ExponentPushToken[partial-device-${n}]`});
    await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId:participant,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:"partial-retry",now:NOW});
    const calls=new Map<string,number>(); let failed=false;
    const provider={name:"controlled-test",async send(input:{token:string;idempotencyKey:string}){
      assert.ok(input.idempotencyKey);
      calls.set(input.token,(calls.get(input.token)??0)+1);
      if(input.token.includes("device-2")&&!failed){failed=true;throw new Error("temporary");}
      return {providerReference:input.idempotencyKey};
    }};
    await Promise.all([1,2].map(()=>deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:participant,provider,now:NOW})));
    assert.equal(calls.get("ExponentPushToken[partial-device-1]"),1);
    assert.equal(calls.get("ExponentPushToken[partial-device-2]"),2);
    assert.equal((await listHomesDeviceNotifications(db,{tenantId:TENANT,participantId:participant}))[0]?.status,"delivered");
    await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:participant,provider,now:NOW});
    assert.equal([...calls.values()].reduce((a,b)=>a+b,0),3);
  } finally { await db.close(); }
});

test("notification options and validation follow the owning database constraint", async()=>{
  const db=openTestDatabase();await runMigrations(db);
  try {
    const {homesNotificationKind}=await import("../src/homes/mobile-privacy-notifications/notifications");
    await db.execute("ALTER TABLE homes_mobile_notification_preferences DROP CONSTRAINT homes_mobile_notification_preferences_kind_check");
    await db.execute("ALTER TABLE homes_mobile_notification_preferences ADD CHECK (kind IN ('match_alert','interest_request','connection_update','fixture_update'))");
    const participant=await seedParticipant(db,"+2348000000966");
    assert.ok((await readHomesNotificationPreferences(db,{tenantId:TENANT,participantId:participant})).some(p=>p.kind as string==="fixture_update"));
    assert.equal(await homesNotificationKind(db,"fixture_update"),"fixture_update");
    await assert.rejects(()=>homesNotificationKind(db,"not_allowed"),/not supported/);
  } finally {await db.close();}
});

test("canonical match, interest and mutual-consent events populate only their participant inboxes", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db=openTestDatabase();await runMigrations(db);
  try {
    const { evaluateHomesListingMatches, stageHomesInterest, confirmHomesInterest, stageHomesListerConsent, confirmHomesListerConsent } = await import("../src/homes/homes-matching");
    const seeker=await seedParticipant(db,"+2348000000970");
    const lister=await seedParticipant(db,"+2348000000971");
    const stranger=await seedParticipant(db,"+2348000000972");
    await seedSearch(db,seeker,"+2348000000970",true,"canonical-events");
    const listing=await seedListing(db,lister,9,7);
    const evaluated=await evaluateHomesListingMatches(db,{tenantId:TENANT,listingId:listing.id,routeId:"homes-primary",channelAddress:{businessAccountId:"fixture-waba",phoneNumberId:"fixture-phone"},sourceEventId:"canonical-listing",traceId:"test",now:NOW});
    assert.equal(evaluated.queuedAlerts,1);
    const match=evaluated.eligible[0]!;
    const inbox=async(participantId:string)=>{
      const response=await runHandler(db,sessionFor(participantId,`events-${participantId}`),"GET","/api/homes/privacy-notifications/notifications");
      assert.equal(response.status,200);
      return (response.payload as {notifications:Array<{kind:string}>}).notifications;
    };
    assert.equal((await inbox(seeker)).filter(n=>n.kind==="match_alert").length,1);
    assert.equal((await inbox(seeker)).length,1);
    assert.equal((await inbox(lister)).length,0);
    assert.equal((await inbox(stranger)).length,0);
    const context={tenantId:TENANT,traceId:"test",now:NOW};
    const interest=await stageHomesInterest(db,{...context,matchId:match.id,seekerParticipantId:seeker,actorId:"+2348000000970",conversationIdentity:"whatsapp:+2348000000970",sourceEventId:"canonical-interest-review",expiresAt:"2026-10-21T11:00:00.000Z"});
    await confirmHomesInterest(db,{...context,interestId:interest.interestId,seekerParticipantId:seeker,actorId:"+2348000000970",conversationIdentity:"whatsapp:+2348000000970",token:interest.token,confirmationEventId:"canonical-interest-confirm"});
    assert.equal((await inbox(lister)).filter(n=>n.kind==="interest_request").length,1);
    const consent=await stageHomesListerConsent(db,{...context,matchId:match.id,interestId:interest.interestId,listerParticipantId:lister,actorId:"+2348000000971",conversationIdentity:"whatsapp:+2348000000971",expiresAt:"2026-10-21T11:00:00.000Z"});
    await confirmHomesListerConsent(db,{...context,matchId:match.id,interestId:interest.interestId,listerParticipantId:lister,actorId:"+2348000000971",conversationIdentity:"whatsapp:+2348000000971",token:consent.token,confirmationEventId:"canonical-consent-confirm"});
    assert.equal((await inbox(seeker)).filter(n=>n.kind==="connection_update").length,1);
    assert.equal((await inbox(lister)).filter(n=>n.kind==="connection_update").length,1);
    assert.equal((await inbox(stranger)).length,0);
    assert.equal((await inbox(lister)).length,2);
  } finally {await db.close();}
});

test("a notification backlog is saved in one write with the same rules, order and duplicate guard", async () => {
  const db=openTestDatabase();await runMigrations(db);
  try {
    const seeker=await seedParticipant(db,"+2348000000980"),lister=await seedParticipant(db,"+2348000000981");
    const listing=await seedListing(db,lister,9,7);
    const live=await seedSearch(db,seeker,"+2348000000980",true,"backlog-live"),withdrawn=await seedSearch(db,seeker,"+2348000000980",true,"backlog-withdrawn");
    await setHomesSearchAlertConsent(db,{tenantId:TENANT,participantId:seeker,searchId:withdrawn.id,consent:false,sourceEventId:"backlog-withdraw",now:NOW});
    const liveMatch=await seedMatch(db,listing,live,seeker,lister),withdrawnMatch=await seedMatch(db,listing,withdrawn,seeker,lister);
    const addEvents=async(type:"declined"|"alert",matchId:string,count:number)=>{
      const alertId=randomUUID();
      if(type==="alert")await db.execute(`INSERT INTO homes_match_alerts (id,tenant_id,match_id,recipient_participant_id,route_id,conversation_identity,eligibility_digest,status,idempotency_key,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'homes-primary','backlog',$1,'delivered',$1,$5,$5)`,[alertId,TENANT,matchId,seeker,NOW]);
      await db.execute(`INSERT INTO homes_connection_events (id,tenant_id,subject_type,subject_id,actor_id,event_type,source_event_id,trace_id,metadata_json,created_at)
        SELECT gen_random_uuid()::text,$1,$2,$3,'fixture',$4,gen_random_uuid()::text,'test','{}',$5 FROM generate_series(1,$6::int)`,
        [TENANT,type==="alert"?"alert":"match",type==="alert"?alertId:matchId,type==="alert"?"match_alert_queued":"introduction_declined",NOW,count]);
    };
    let statements=0;
    const counted:AppDatabase={dialect:db.dialect,query:(sql,params)=>{statements++;return db.query(sql,params);},queryOne:(sql,params)=>{statements++;return db.queryOne(sql,params);},
      execute:(sql,params)=>{statements++;return db.execute(sql,params);},transaction:db.transaction.bind(db),
      withAdvisoryLock:db.withAdvisoryLock.bind(db),close:async()=>{}};
    const sync=async(participantId=seeker,on=counted)=>{statements=0;return syncHomesMobileNotifications(on,{tenantId:TENANT,participantId,now:NOW});};
    const saved=()=>db.query<{status:string;kind:string;title:string;count:number}>("SELECT kind,status,title,COUNT(*)::int AS count FROM homes_mobile_notifications WHERE participant_id=$1 GROUP BY 1,2,3 ORDER BY 1,2,3",[seeker]);

    assert.equal(await sync(),0);
    assert.equal(statements,1,"an open with nothing new stays one read");
    await addEvents("alert",liveMatch.id,20);await addEvents("alert",withdrawnMatch.id,20);await addEvents("declined",liveMatch.id,20);
    assert.equal(await sync(),40);
    assert.ok(statements<=4,`60 events took ${statements} statements`);
    assert.deepEqual(await saved(),[
      {kind:"connection_update",status:"queued",title:"Introduction update",count:20},
      {kind:"match_alert",status:"queued",title:"New apartment match",count:20},
      {kind:"match_alert",status:"suppressed",title:"Notification paused",count:20},
    ]);
    const inbox=await listHomesDeviceNotifications(db,{tenantId:TENANT,participantId:seeker,limit:200});
    assert.ok(inbox.every(item=>item.deepLink===`/homes/privacy-notifications/notification/${item.id}`));
    const inEventOrder=await db.query<{id:string}>("SELECT id FROM homes_mobile_notifications WHERE participant_id=$1 AND status='queued' ORDER BY idempotency_key DESC",[seeker]);
    assert.deepEqual(inbox.map(item=>item.id),inEventOrder.map(row=>row.id));

    // Two opens at once: every event is saved and counted exactly once.
    await addEvents("declined",liveMatch.id,150);
    const both=await Promise.all([sync(seeker,db),sync(seeker,db)]);
    assert.equal(both[0]!+both[1]!,150);
    assert.equal((await saved())[0]!.count,170);
    assert.equal(await sync(),0);

    // Expiry compares as plain text, the same in the batch and in the single path: a lower-case t sorts after T, so this counts as later than NOW.
    await db.execute("UPDATE homes_search_subscriptions SET expires_at='2026-10-21t09:00:00.000Z' WHERE id=$1",[live.id]);
    await addEvents("alert",liveMatch.id,1);
    assert.equal(await sync(),1);
    assert.equal((await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId:seeker,kind:"match_alert",targetType:"match",targetId:liveMatch.id,searchId:live.id,idempotencyKey:"backlog-expiry",now:NOW})).created,true);
    await db.execute("UPDATE homes_search_subscriptions SET expires_at=$2 WHERE id=$1",[live.id,NOW]);
    await addEvents("alert",liveMatch.id,1);
    assert.equal(await sync(),0,"a search that expires now is no longer live");
    await db.execute("UPDATE homes_search_subscriptions SET expires_at=NULL WHERE id=$1",[live.id]);

    // Consent is read by the write itself, so a withdrawal after the events were found still counts.
    await addEvents("alert",liveMatch.id,20);
    const withdrawing:AppDatabase={...counted,query:async(sql,params)=>{
      if(sql.includes("INSERT INTO homes_mobile_notifications"))await setHomesSearchAlertConsent(db,{tenantId:TENANT,participantId:seeker,searchId:live.id,consent:false,sourceEventId:"backlog-race",now:NOW});
      return db.query(sql,params);
    }};
    assert.equal(await sync(seeker,withdrawing),0);
    assert.equal((await saved()).filter(row=>row.kind==="match_alert"&&row.status==="queued").length,0);

    // An unusable event reports the same error and leaves the events before it saved.
    const blank={id:" "};
    await db.execute(`INSERT INTO homes_matches (id,tenant_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,lister_participant_id,status,eligibility_digest,reason_json,annual_total_minor_units,created_at,updated_at)
      SELECT $1,tenant_id,listing_id,listing_version+1,subscription_id,subscription_version,seeker_participant_id,lister_participant_id,status,eligibility_digest,reason_json,annual_total_minor_units,created_at,updated_at FROM homes_matches WHERE id=$2`,[blank.id,liveMatch.id]);
    for(const [id,matchId] of [["00000000-first",liveMatch.id],["00000001-unusable",blank.id],["00000002-after",liveMatch.id]])
      await db.execute(`INSERT INTO homes_connection_events (id,tenant_id,subject_type,subject_id,actor_id,event_type,source_event_id,trace_id,metadata_json,created_at)
        VALUES ($1,$2,'match',$3,'fixture','introduction_declined',$1,'test','{}',$4)`,[id,TENANT,matchId,NOW]);
    await assert.rejects(()=>sync(),/Homes notification needs a target\./);
    assert.deepEqual((await db.query<{idempotency_key:string}>("SELECT idempotency_key FROM homes_mobile_notifications WHERE participant_id=$1 AND idempotency_key LIKE 'canonical:0000000_-%'",[seeker])).map(row=>row.idempotency_key),[`canonical:00000000-first:${seeker}`]);
  } finally {await db.close();}
});

test("a notification backlog keeps every rule about who is told what", async () => {
  const db=openTestDatabase();await runMigrations(db);
  try {
    const seeker=await seedParticipant(db,"+2348000000995"),lister=await seedParticipant(db,"+2348000000996"),other=await seedParticipant(db,"+2348000000997");
    const live=await seedSearch(db,seeker,"+2348000000995",true,"rules-live"),paused=await seedSearch(db,seeker,"+2348000000995",true,"rules-paused"),foreign=await seedSearch(db,other,"+2348000000997",true,"rules-foreign");
    await db.execute("UPDATE homes_search_subscriptions SET status='paused' WHERE id=$1",[paused.id]);
    const listing=await seedListing(db,lister,9,7);
    const [liveMatch,pausedMatch,foreignMatch]=[await seedMatch(db,listing,live,seeker,lister),await seedMatch(db,listing,paused,seeker,lister),await seedMatch(db,listing,foreign,seeker,lister)];
    const event=(id:string,subjectType:string,subjectId:string,type:string)=>db.execute(`INSERT INTO homes_connection_events (id,tenant_id,subject_type,subject_id,actor_id,event_type,source_event_id,trace_id,metadata_json,created_at)
      VALUES ($1,$2,$3,$4,'fixture',$5,$1,'test','{}',$6)`,[id,TENANT,subjectType,subjectId,type,NOW]);
    for(const [id,matchId,status] of [["alert-live",liveMatch.id,"delivered"],["alert-already-suppressed",liveMatch.id,"suppressed"],["alert-paused-search",pausedMatch.id,"delivered"],["alert-foreign-search",foreignMatch.id,"delivered"]] as const) {
      await db.execute(`INSERT INTO homes_match_alerts (id,tenant_id,match_id,recipient_participant_id,route_id,conversation_identity,eligibility_digest,status,idempotency_key,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'homes-primary','rules',$1,$5,$1,$6,$6)`,[id,TENANT,matchId,seeker,status,NOW]);
      await event(id,"alert",id,"match_alert_queued");
    }
    await db.execute(`INSERT INTO homes_interests (id,tenant_id,match_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,status,review_digest,created_at,updated_at)
      SELECT 'interest',tenant_id,id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,'expressed','fixture',$2,$2 FROM homes_matches WHERE id=$1`,[liveMatch.id,NOW]);
    await event("interest","interest","interest","interest_expressed");
    await event("declined","match",liveMatch.id,"introduction_declined");
    await updateHomesNotificationPreference(db,{tenantId:TENANT,participantId:seeker,kind:"connection_update",enabled:false,now:NOW});
    const opened=async(participantId:string)=>{
      const queued=await syncHomesMobileNotifications(db,{tenantId:TENANT,participantId,now:NOW});
      const rows=await db.query<{event:string;status:string}>("SELECT split_part(idempotency_key,':',2) AS event,status FROM homes_mobile_notifications WHERE participant_id=$1",[participantId]);
      return {queued,...Object.fromEntries(rows.map(row=>[row.event,row.status]))};
    };
    // Muted, paused and someone else's search are saved as suppressed. Suppressed alerts and the lister's request are not saved.
    assert.deepEqual(await opened(seeker),{queued:1,"alert-live":"queued","alert-paused-search":"suppressed","alert-foreign-search":"suppressed",declined:"suppressed"});
    // Alerts belong to their recipient only.
    assert.deepEqual(await opened(lister),{queued:2,interest:"queued",declined:"queued"});
  } finally {await db.close();}
});

test("a single notification is never saved for an erased person, before or while the erasure commits", async () => {
  const db=openTestDatabase();await runMigrations(db);
  try {
    const enqueue=(participantId:string,key:string)=>enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId,kind:"connection_update",targetType:"match",targetId:"match",idempotencyKey:key,now:NOW});
    const rows=async(participantId:string)=>(await db.query("SELECT id FROM homes_mobile_notifications WHERE participant_id=$1",[participantId])).length;
    const { deleteHomesParticipantData } = await import("../src/homes/homes-privacy");
    const { homesErasureAuthority } = await import("./homes-erasure-fixture");
    const erased=await seedParticipant(db,"+2348000000994"),other=await seedParticipant(db,"+2348000000995"),racing=await seedParticipant(db,"+2348000000996");
    assert.equal((await enqueue(erased,"before")).created,true);
    await deleteHomesParticipantData(db,{tenantId:TENANT,participantId:erased,actorId:"fixture",sourceEventId:"erase",traceId:"test",authority:await homesErasureAuthority(db,TENANT,erased),now:NOW});
    assert.deepEqual(await enqueue(erased,"after"),{id:null,created:false,suppressed:false});
    assert.equal(await rows(erased),0);
    assert.equal((await enqueue(other,"other")).created,true);

    // An erasure that already holds the person: the save waits for it and then finds nobody to save for.
    const outside=AsyncLocalStorage.bind(()=>enqueue(racing,"racing"));
    const waits=AsyncLocalStorage.bind(async()=>{for(let i=0;i<200;i++){if((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%INTO homes_mobile_notifications%'")).length)return true;await new Promise(resolve=>setTimeout(resolve,25));}return false;});
    const saving=await db.transaction(async tx=>{
      await tx.query("SELECT id FROM homes_participants WHERE id=$1 FOR UPDATE",[racing]);
      const pending=outside();
      assert.equal(await waits(),true,"the save waits for the erasure");
      await tx.execute("UPDATE homes_participants SET erased_at=$1 WHERE id=$2",[NOW,racing]);
      return {pending};
    });
    assert.deepEqual(await saving.pending,{id:null,created:false,suppressed:false});
    assert.equal(await rows(racing),0);
  } finally {await db.close();}
});

test("opening notifications never deadlocks with a pause, deletion or erasure, and never waits for an alert being sent", { timeout: 180_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db=openTestDatabase();await runMigrations(db);
  try {
    const { dispatchHomesMatchAlert, evaluateHomesListingMatches } = await import("../src/homes/homes-matching");
    const { deleteHomesParticipantData } = await import("../src/homes/homes-privacy");
    const { homesErasureAuthority } = await import("./homes-erasure-fixture");
    const lister=await seedParticipant(db,"+2348000000989");
    const personWithAlert=async(phone:string,tag:string)=>{
      const participantId=await seedParticipant(db,phone),search=await seedSearch(db,participantId,phone,true,tag),listing=await seedListing(db,lister,9,7);
      const evaluated=await evaluateHomesListingMatches(db,{tenantId:TENANT,listingId:listing.id,subscriptionId:search.id,routeId:"homes-primary",channelAddress:{businessAccountId:"fixture-waba",phoneNumberId:"fixture-phone"},sourceEventId:`listing-${tag}`,traceId:"test",now:NOW});
      assert.equal(evaluated.queuedAlerts,1);
      const {version}=(await db.queryOne<{version:number}>("SELECT version FROM homes_search_subscriptions WHERE id=$1",[search.id]))!;
      return {participantId,version,scope:{tenantId:TENANT,actorId:phone,participantId,subscriptionId:search.id,conversationIdentity:`homes-primary:${phone}:${tag}`}};
    };
    const open=(on:AppDatabase,participantId:string)=>syncHomesMobileNotifications(on,{tenantId:TENANT,participantId,now:NOW});

    // The same database, with one kind of read passed through a hook, inside transactions too.
    const hooked=(on:AppDatabase,method:"query"|"queryOne",hook:(sql:string,run:()=>Promise<unknown>)=>Promise<unknown>):AppDatabase=>new Proxy(on,{get(target,key){
      const value=Reflect.get(target,key) as unknown;
      if(key===method)return (sql:string,params?:unknown[])=>hook(sql,()=>target[method](sql,params));
      if(key==="transaction")return (action:(tx:AppDatabase)=>Promise<unknown>)=>target.transaction(tx=>action(hooked(tx,method,hook)));
      return typeof value==="function"?value.bind(target):value;
    }});
    for(const [index,kind] of (["pause_search","delete_search","erasure"] as const).entries()) {
      const person=await personWithAlert(`+234800000099${index}`,`race-${kind}`);
      // The other side stops once it holds the person's row and goes on to the search only after the save has started.
      let start!:()=>void,holds!:()=>void,proceed!:()=>void;
      const started=new Promise<void>(resolve=>{start=resolve;}),holding=new Promise<void>(resolve=>{holds=resolve;}),saving=new Promise<void>(resolve=>{proceed=resolve;});
      const paused=(on:AppDatabase):AppDatabase=>hooked(on,"queryOne",async(sql,run)=>{const row=await run();if(/FROM homes_participants .*FOR UPDATE/s.test(sql)){holds();await saving;}return row;});
      let change:(on:AppDatabase)=>Promise<unknown>;
      if(kind==="erasure") {
        const authority=await homesErasureAuthority(db,TENANT,person.participantId);
        change=on=>deleteHomesParticipantData(on,{tenantId:TENANT,participantId:person.participantId,actorId:"fixture",sourceEventId:"race-erasure",traceId:"test",authority,now:NOW});
      } else {
        const review=await stageHomesSearchAction(db,{...person.scope,action:kind,expectedVersion:person.version,sourceEventId:`review-${kind}`,traceId:"test",expiresAt:"2026-10-21T11:00:00.000Z",now:NOW});
        change=on=>confirmHomesSearchAction(on,{...person.scope,action:kind,token:review.token,confirmationEventId:`confirm-${kind}`,traceId:"test",now:NOW});
      }
      const changed=started.then(()=>change(paused(db))).finally(()=>holds());
      const racing=(on:AppDatabase):AppDatabase=>hooked(on,"query",async(sql,run)=>{if(sql.includes("INSERT INTO homes_mobile_notifications")){start();await holding;setTimeout(proceed,200);}return run();});
      const [opened,other]=await Promise.allSettled([open(racing(db),person.participantId).finally(()=>{start();proceed();}),changed]);
      assert.equal(other.status==="rejected"?String(other.reason):"done","done",kind);
      assert.equal(opened.status==="rejected"?String(opened.reason):opened.value,kind==="erasure"?0:1,kind);
      assert.equal((await db.query("SELECT id FROM homes_mobile_notifications WHERE participant_id=$1",[person.participantId])).length,kind==="erasure"?0:1,`${kind}: rows kept`);
      assert.equal((await db.queryOne<{status:string}>("SELECT status FROM homes_search_subscriptions WHERE id=$1",[person.scope.subscriptionId]))?.status,kind==="pause_search"?"paused":"deleted");
    }

    const person=await personWithAlert("+2348000000993","race-send");
    const row=(await db.queryOne<{id:string;trace_id:string;canonical_payload_json:string}>("SELECT o.* FROM homes_match_alerts a JOIN outbox_commands o ON o.id=a.outbox_command_id WHERE a.recipient_participant_id=$1",[person.participantId]))!;
    let sending!:()=>void,finish!:()=>void;
    const inSend=new Promise<void>(resolve=>{sending=resolve;}),sent=new Promise<void>(resolve=>{finish=resolve;});
    const dispatch=dispatchHomesMatchAlert(db,{id:row.id,tenantId:TENANT,traceId:row.trace_id,createdAt:NOW,payload:JSON.parse(row.canonical_payload_json)} as Parameters<typeof dispatchHomesMatchAlert>[1],
      async()=>{sending();await sent;return {providerMessageId:"mock",rawPayload:{}} as never;});
    await Promise.race([inSend,dispatch]);
    const opening=open(db,person.participantId);
    try { assert.equal(await Promise.race([opening,new Promise(resolve=>setTimeout(()=>resolve("waited for the send"),10_000))]),1); }
    finally { finish();await Promise.all([dispatch,opening]); }
  } finally {await db.close();}
});

// Device fixtures use real canonical session rows, never a permissive session double.
async function registerHomesDeviceToken(db: AppDatabase, input: Parameters<typeof registerDeviceTokenRaw>[1]) {
  if (input.sessionId) {
    const participant=await db.queryOne<{canonical_phone:string}>("SELECT canonical_phone FROM homes_participants WHERE id=$1 AND tenant_id=$2",[input.participantId,input.tenantId]);
    assert.ok(participant);
    await db.execute(`INSERT INTO homes_mobile_sessions (id,tenant_id,route_id,participant_id,canonical_phone,token_hash,platform,device_label,expires_at,created_at,last_seen_at)
      VALUES ($1,$2,'homes-primary',$3,$4,$5,'native','isolated test session','2030-01-01T00:00:00.000Z',$6,$6) ON CONFLICT (id) DO NOTHING`,
      [input.sessionId,input.tenantId,input.participantId,participant.canonical_phone,randomUUID(),NOW]);
  }
  return registerDeviceTokenRaw(db,input);
}


test("different token refreshes in one canonical session leave one active registration",async()=>{
 const db=openTestDatabase();await runMigrations(db);
 try {
  const participantId=await seedParticipant(db,"+2348000000980");
  await Promise.all([1,2].map(n=>registerHomesDeviceToken(db,{tenantId:TENANT,participantId,sessionId:"rotation-session",platform:"ios",pushToken:`ExponentPushToken[rotation-${n}]`})));
  assert.equal((await listHomesDeviceTokens(db,{tenantId:TENANT,participantId})).filter(d=>d.status==="active").length,1);
 } finally {await db.close();}
});

test("revoked canonical sessions and expiry during a batch prevent later sends",async()=>{
 const db=openTestDatabase();await runMigrations(db);
 try {
  const participantId=await seedParticipant(db,"+2348000000981");
  const search=await seedSearch(db,participantId,"+2348000000981",true,"expiry-batch");
  await db.execute("UPDATE homes_search_subscriptions SET expires_at=$1 WHERE id=$2",["2026-10-21T10:01:00.000Z",search.id]);
  for(const n of [1,2])await registerHomesDeviceToken(db,{tenantId:TENANT,participantId,sessionId:`expiry-session-${n}`,platform:"ios",pushToken:`ExponentPushToken[expiry-${n}]`});
  await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:"expiry-batch",now:NOW});
  let time=NOW,calls=0;
  const provider={name:"controlled-clock",async send(){calls++;time="2026-10-21T10:02:00.000Z";return{providerReference:"fixture"};}};
  await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId,provider,clock:()=>time});
  assert.equal(calls,1);
  await db.execute("UPDATE homes_mobile_sessions SET revoked_at=$1 WHERE participant_id=$2",[NOW,participantId]);
  await db.execute("UPDATE homes_search_subscriptions SET expires_at='2026-12-01T00:00:00.000Z' WHERE id=$1",[search.id]);
  await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:"revoked-session",now:NOW});
  const recorded=createHomesSandboxPushProvider();
  await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId,provider:recorded,clock:()=>NOW});
  assert.equal(recorded.sent.length,0);
 }finally{await db.close();}
});

test("report evidence failure rolls back in PostgreSQL and the same event retries once",async()=>{
 const db=openTestDatabase();await runMigrations(db);
 try{
  const owner=await seedParticipant(db,"+2348000000985"),reporter=await seedParticipant(db,"+2348000000986");
  const listing=await seedListing(db,owner,9,7);
  const failing:AppDatabase={dialect:db.dialect,query:db.query.bind(db),queryOne:db.queryOne.bind(db),
   execute:async(sql,params)=>{if(sql.includes("INSERT INTO homes_listing_report_evidence"))throw new Error("controlled evidence failure");return db.execute(sql,params);},
   transaction:action=>db.transaction(()=>action(failing)),withAdvisoryLock:db.withAdvisoryLock.bind(db),close:async()=>{}};
  const input={tenantId:TENANT,listingId:listing.id,reporterParticipantId:reporter,reasonCode:"suspected_scam",evidence:[{kind:"text",note:"isolated report evidence"}],sourceEventId:"transactional-report",now:NOW};
  await assert.rejects(()=>submitHomesListingReport(failing,input),/controlled evidence failure/);
  assert.equal((await listHomesListingReports(db,{tenantId:TENANT,reporterParticipantId:reporter})).length,0);
  const first=await submitHomesListingReport(db,input),replay=await submitHomesListingReport(db,input);
  assert.equal(first.id,replay.id);
  assert.equal(replay.evidence.length,1);
 }finally{await db.close();}
});

test("token handover and revoke wait for already-admitted sends and prevent later old-account sends",async()=>{
 const db=openTestDatabase();await runMigrations(db);
 try{
  const owner=await seedParticipant(db,"+2348000000987"),other=await seedParticipant(db,"+2348000000988");
  const search=await seedSearch(db,owner,"+2348000000987",true,"handover");
  const token="ExponentPushToken[handover-row-lock]";
  const registered=await registerHomesDeviceToken(db,{tenantId:TENANT,participantId:owner,sessionId:"handover-owner",platform:"ios",pushToken:token});
  await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId:owner,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:"handover-first",now:NOW});
  let start!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;}),released=new Promise<void>(resolve=>{release=resolve;});
  const order:string[]=[];
  const provider={name:"controlled-admission",async send(){order.push("send-start");start();await released;order.push("send-finish");return{providerReference:"fixture"};}};
  const delivery=deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:owner,provider,clock:()=>NOW});
  await started;
  const moved=registerHomesDeviceToken(db,{tenantId:TENANT,participantId:other,sessionId:"handover-other",platform:"ios",pushToken:token}).then(()=>{order.push("handover-finish");});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(order.includes("handover-finish"),false);
  release();await Promise.all([delivery,moved]);
  assert.ok(order.indexOf("send-finish")<order.indexOf("handover-finish"));
  await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId:owner,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:"handover-after",now:NOW});
  const recorded=createHomesSandboxPushProvider();
  await deliverHomesDeviceNotifications(db,{tenantId:TENANT,participantId:owner,provider:recorded,clock:()=>NOW});
  assert.equal(recorded.sent.length,0);
  await revokeHomesDeviceToken(db,{tenantId:TENANT,participantId:other,deviceId:registered.token.id});
  assert.equal((await listHomesDeviceTokens(db,{tenantId:TENANT,participantId:other}))[0]?.status,"revoked");
 }finally{await db.close();}
});

test("kind opt-out shares admission locking for absent and existing preference rows",async()=>{
 const db=openTestDatabase();await runMigrations(db);
 try{
  for(const existing of [false,true]){
   const phone=existing?"+2348000000992":"+2348000000991";
   const participantId=await seedParticipant(db,phone);
   const search=await seedSearch(db,participantId,phone,true,`optout-admission-${existing}`);
   await registerHomesDeviceToken(db,{tenantId:TENANT,participantId,sessionId:`optout-${existing}`,platform:"ios",pushToken:`ExponentPushToken[optout-${existing}]`});
   if(existing)await updateHomesNotificationPreference(db,{tenantId:TENANT,participantId,kind:"match_alert",enabled:true});
   await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:`optout-${existing}`,now:NOW});
   let reached!:()=>void,resume!:()=>void,inTransaction=false;
   const paused=new Promise<void>(resolve=>{reached=resolve;}),released=new Promise<void>(resolve=>{resume=resolve;});
   const wrapped:AppDatabase={dialect:db.dialect,query:db.query.bind(db),execute:db.execute.bind(db),withAdvisoryLock:db.withAdvisoryLock.bind(db),close:async()=>{},
    queryOne:async(sql,params)=>{if(inTransaction&&sql.includes("notification_consent=TRUE")){reached();await released;}return db.queryOne(sql,params);},
    transaction:action=>db.transaction(async()=>{inTransaction=true;try{return await action(wrapped);}finally{inTransaction=false;}})};
   const order:string[]=[];
   const delivery=deliverHomesDeviceNotifications(wrapped,{tenantId:TENANT,participantId,clock:()=>NOW,provider:{name:"controlled-optout",async send(){order.push("send-start");return{providerReference:"fixture"};}}});
   await paused;
   const off=updateHomesNotificationPreference(db,{tenantId:TENANT,participantId,kind:"match_alert",enabled:false}).then(()=>{order.push("optout-completed");});
   await new Promise<void>(resolve=>setImmediate(resolve));
   assert.equal(order.includes("optout-completed"),false);
   resume();await Promise.all([delivery,off]);
   assert.deepEqual(order,["send-start","optout-completed"]);
   const next=await enqueueHomesDeviceNotification(db,{tenantId:TENANT,participantId,kind:"match_alert",targetType:"search",targetId:search.id,searchId:search.id,idempotencyKey:`optout-next-${existing}`,now:NOW});
   assert.equal(next.suppressed,true);
  }
 }finally{await db.close();}
});

test("premium alert contract preserves consent and nonterminal grant deferral", async (context) => {
  const { evaluateHomesListingMatches } = await import("../src/homes/homes-matching");
const { deliverHomesMatchAlert } = await import("../../../whatsapp/neo-homes/src/homes-notifications");
  const { getOutboxCommand, runDurableWorkerOnce } = await import("../src/shared/durable-queue");
  const { createHomesAccessProduct } = await import("../src/homes/homes-access");
  const { mockWhatsAppProvider } = await import("../src/shared/whatsapp-provider");
  const originalFlag = process.env.HOMES_URGENCY_ACCESS_ENABLED;
  context.after(() => {
    if (originalFlag === undefined) delete process.env.HOMES_URGENCY_ACCESS_ENABLED;
    else process.env.HOMES_URGENCY_ACCESS_ENABLED = originalFlag;
  });
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await seedParticipant(db, "+2348000000880");
    const product = await createHomesAccessProduct(db, { tenantId: TENANT, code: "privacy-contract-instant", version: 1,
      durationHours: 1, benefits: ["instant_alerts", "priority_processing"], status: "active", now: NOW });
    const cases = ["standard", "instant", "expired-grant", "refunded", "reversed-evidence", "foreign-evidence", "consent-off", "listing-expired", "flag-off"] as const;
    for (const [index, scenario] of cases.entries()) {
      await context.test(scenario, async () => {
        context.mock.timers.setTime(Date.parse(NOW));
        process.env.HOMES_URGENCY_ACCESS_ENABLED = scenario === "flag-off" ? "false" : "true";
        const phone = `+23480000008${String(index + 81).padStart(2, "0")}`;
        const participant = await seedParticipant(db, phone);
        const search = await seedSearch(db, participant, phone, true, `premium-contract-${scenario}`);
        const listing = await seedListing(db, owner, 9.0765, 7.3986);
        const evidenceId = randomUUID(), grantId = randomUUID();
        if (scenario !== "standard" && scenario !== "flag-off") {
          // Isolated confirmed-payment boundary fixture, no checkout or provider is contacted.
          await db.execute(`INSERT INTO homes_access_payment_evidence
            (id,tenant_id,participant_id,provider,provider_reference_hash,status,amount_minor_units,currency,observed_at,evidence_json,created_at,updated_at)
            VALUES ($1,$2,$3,'local-recording',$1,'confirmed',100,'NGN',$4,'{}',$4,$4)`, [evidenceId,TENANT,participant,NOW]);
          await db.execute(`INSERT INTO homes_access_grants
            (id,tenant_id,participant_id,product_id,product_version,benefits_json,source,payment_evidence_id,status,version,review_digest,starts_at,expires_at,created_at,updated_at)
            VALUES ($1,$2,$3,$4,1,'["instant_alerts","priority_processing"]','payment_evidence',$5,'active',1,$6,$7,'2026-10-21T11:00:00.000Z',$7,$7)`,
            [grantId,TENANT,participant,product.id,evidenceId,"a".repeat(64),NOW]);
        }
        const evaluated = await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId: listing.id,
          routeId: "homes-primary", channelAddress: { businessAccountId: "local-fixture", phoneNumberId: "local-fixture" },
          sourceEventId: `premium-contract-${scenario}`, traceId: "local-recording", now: NOW,
          urgencyAccessEnabled: scenario !== "flag-off" });
        assert.equal(evaluated.queuedAlerts, 1);
        const alert = await db.queryOne<{ id: string; outbox_command_id: string }>(
          "SELECT id,outbox_command_id FROM homes_match_alerts WHERE tenant_id=$1 AND match_id=$2", [TENANT,evaluated.eligible[0]!.id]);
        assert.ok(alert);
        const queued = await getOutboxCommand(db, alert.outbox_command_id);
        const standardDue = "2026-10-21T10:30:00.000Z";
        assert.equal(queued.nextAttemptAt, scenario === "standard" ? standardDue : NOW);
        assert.equal(queued.createdAt, NOW, "timing must not rewrite causal creation time");
        if (scenario === "expired-grant") await db.execute("UPDATE homes_access_grants SET expires_at=$1 WHERE id=$2", ["2026-10-21T10:01:00.000Z",grantId]);
        if (scenario === "refunded") await db.transaction(async tx => {
          await tx.execute("UPDATE homes_access_payment_evidence SET status='reversed' WHERE id=$1", [evidenceId]);
          await tx.execute("UPDATE homes_access_grants SET status='revoked',revoked_at=$1 WHERE id=$2", ["2026-10-21T10:01:00.000Z",grantId]);
        });
        if (scenario === "reversed-evidence") await db.execute("UPDATE homes_access_payment_evidence SET status='reversed' WHERE id=$1", [evidenceId]);
        if (scenario === "foreign-evidence") await db.execute("UPDATE homes_access_payment_evidence SET participant_id=$1 WHERE id=$2", [owner,evidenceId]);
        if (scenario === "consent-off") await setHomesSearchAlertConsent(db, { tenantId: TENANT, participantId: participant,
          searchId: search.id, consent: false, sourceEventId: "premium-contract-consent-off", now: "2026-10-21T10:01:00.000Z" });
        if (scenario === "listing-expired") await db.execute("UPDATE homes_listings SET expires_at=$1 WHERE id=$2", ["2026-10-21T10:01:00.000Z",listing.id]);
        const sent: string[] = [];
        const provider = { ...mockWhatsAppProvider, sendMessage(message: import("../src/shared/whatsapp-contracts").WhatsAppOutboundMessage) {
          assert.equal(message.toPhoneNumber, phone);
          assert.doesNotMatch(message.body ?? "", /9\.0765|7\.3986|\+2348000000880/);
          sent.push(message.body ?? "");
          return { providerMessageId: `local-${scenario}`, rawPayload: {} };
        } };
        const dispatch = async (now: string) => {
          context.mock.timers.setTime(Date.parse(now));
          return runDurableWorkerOnce(db, { inbox: () => { throw new Error("Unexpected inbox fixture"); },
            outbox: command => deliverHomesMatchAlert(db, command as import("../src/shared/durable-queue").OutboxCommand<import("../src/homes/homes-matching").HomesMatchAlertCommandPayload>, provider, { urgencyAccessEnabled: scenario !== "flag-off" }),
          }, { workerId: "privacy-premium-contract", now });
        };
        await dispatch("2026-10-21T10:05:00.000Z");
        const suppressed = scenario === "consent-off" || scenario === "listing-expired";
        const deferred = ["standard","expired-grant","refunded","reversed-evidence","foreign-evidence"].includes(scenario);
        assert.equal(sent.length, suppressed || deferred ? 0 : 1);
        if (deferred) {
          const pending = await getOutboxCommand(db, queued.id);
          assert.ok(["pending","retry"].includes(pending.status), "deferral must stay claimable, not completed/suppressed/dead-lettered");
          assert.equal(pending.nextAttemptAt, standardDue);
          const attempts = pending.attempts;
          await dispatch("2026-10-21T10:29:59.999Z");
          assert.equal((await getOutboxCommand(db,queued.id)).attempts, attempts, "waiting must not exhaust retries");
          assert.equal(sent.length, 0);
          await dispatch(standardDue);
          assert.equal(sent.length, 1);
        }
        if (suppressed) assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts WHERE id=$1",[alert.id]))?.status,"suppressed");
        await dispatch("2026-10-21T10:31:00.000Z");
        assert.equal(sent.length, suppressed ? 0 : 1, "repeated worker claim must not duplicate delivery");
        await db.execute("UPDATE homes_search_subscriptions SET status='completed' WHERE id=$1",[search.id]);
      });
    }
  } finally { await db.close(); }
});

test("urgency benefits set the real outbox priority and standard alerts keep the 30-minute wait", async (context) => {
  const { evaluateHomesListingMatches } = await import("../src/homes/homes-matching");
  const { claimNextOutboxCommand, getOutboxCommand } = await import("../src/shared/durable-queue");
  const { createHomesAccessProduct } = await import("../src/homes/homes-access");
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await seedParticipant(db, "+2348000000991");
    const listing = await seedListing(db, owner, 9.0765, 7.3986);
    const passParticipant = await seedParticipant(db, "+2348000000992");
    const passSearch = await seedSearch(db, passParticipant, "+2348000000992", true, "priority-pass");
    const standardParticipant = await seedParticipant(db, "+2348000000993");
    const standardSearch = await seedSearch(db, standardParticipant, "+2348000000993", true, "priority-standard");
    const product = await createHomesAccessProduct(db, { tenantId: TENANT, code: "priority-pass", version: 1, durationHours: 24, benefits: ["instant_alerts", "priority_processing"], status: "active", now: NOW });
    const evidenceId = randomUUID(), grantId = randomUUID();
    await db.execute(`INSERT INTO homes_access_payment_evidence
      (id,tenant_id,participant_id,provider,provider_reference_hash,status,amount_minor_units,currency,observed_at,evidence_json,created_at,updated_at)
      VALUES ($1,$2,$3,'local-recording',$1,'confirmed',100,'NGN',$4,'{}',$4,$4)`, [evidenceId, TENANT, passParticipant, NOW]);
    await db.execute(`INSERT INTO homes_access_grants
      (id,tenant_id,participant_id,product_id,product_version,benefits_json,source,payment_evidence_id,status,version,review_digest,starts_at,expires_at,created_at,updated_at)
      VALUES ($1,$2,$3,$4,1,'["instant_alerts","priority_processing"]','payment_evidence',$5,'active',1,$6,$7,'2026-10-22T10:00:00.000Z',$7,$7)`,
      [grantId, TENANT, passParticipant, product.id, evidenceId, "b".repeat(64), NOW]);
    const input = { tenantId: TENANT, listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "local", phoneNumberId: "local" }, sourceEventId: "priority", traceId: "priority", now: NOW, urgencyAccessEnabled: true };
    await evaluateHomesListingMatches(db, { ...input, subscriptionId: passSearch.id });
    await evaluateHomesListingMatches(db, { ...input, subscriptionId: standardSearch.id });
    const alertFor = async (participantId: string) => {
      const alert = await db.queryOne<{ outbox_command_id: string }>(
        "SELECT a.outbox_command_id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE m.seeker_participant_id = $1", [participantId]);
      assert.ok(alert?.outbox_command_id, "the alert was queued");
      return await getOutboxCommand(db, alert.outbox_command_id);
    };
    const passCommand = await alertFor(passParticipant);
    const standardCommand = await alertFor(standardParticipant);
    assert.equal(passCommand.priority, 10, "an instant pass sorts ahead of standard alerts");
    assert.equal(passCommand.nextAttemptAt, NOW, "instant alerts are due immediately");
    assert.equal(standardCommand.priority, 100);
    assert.equal(standardCommand.nextAttemptAt, "2026-10-21T10:30:00.000Z", "free matching keeps the 30-minute wait");
    // Both due at the same instant, with the standard command created earlier: priority must win over age.
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id IN ($2, $3)", [NOW, passCommand.id, standardCommand.id]);
    await db.execute("UPDATE outbox_commands SET created_at = $1 WHERE id = $2", ["2026-10-21T09:00:00.000Z", standardCommand.id]);
    assert.equal((await claimNextOutboxCommand(db, "priority-worker", { now: NOW }))?.id, passCommand.id);
    assert.equal((await claimNextOutboxCommand(db, "priority-worker", { now: NOW }))?.id, standardCommand.id);
    // A command that is waiting for its own due time must not block a due command
    // in the same aggregate: otherwise a pass alert starves behind a standard one.
    const { enqueueOutboxCommand } = await import("../src/shared/durable-queue");
    const base = { tenantId: TENANT, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification" as const, aggregateType: "homes_subscription", aggregateId: "priority-blocker-search", payload: {}, provider: "meta", traceId: "priority-blocker", now: NOW };
    const blocker = await enqueueOutboxCommand(db, { ...base, idempotencyKey: "priority-blocker", orderingSequence: 0, priority: 100, notBefore: "2026-10-21T10:30:00.000Z" });
    const urgent = await enqueueOutboxCommand(db, { ...base, idempotencyKey: "priority-urgent", orderingSequence: 0, priority: 10, notBefore: NOW });
    assert.equal((await claimNextOutboxCommand(db, "priority-worker", { now: NOW }))?.id, urgent.command.id, "a waiting command must not block due work");
    assert.equal((await getOutboxCommand(db, blocker.command.id)).status, "pending");
  } finally { await db.close(); }
});
