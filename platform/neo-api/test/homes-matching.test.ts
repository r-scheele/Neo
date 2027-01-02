import "./support/block-network";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import { readFileSync } from "node:fs";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { confirmRentalCostReview, extractRentalCosts, listRentalFeeTypes, stageRentalCostReview, type RentalCostsInput } from "../src/homes/homes-rental-costs";
import { AmbiguousProviderError, ProviderResponseError, TransientProviderError, claimNextOutboxCommand, enqueueOutboxCommand, failOutboxCommand, getOutboxCommand, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import type { UploadStorage } from "../src/shared/uploads";
import { withdrawHomesInterest, confirmHomesInterest, confirmHomesListerConsent, evaluateHomesListingMatches, evaluateHomesSearchMatches, homesMetrics, confirmAndQueueHomesIntroduction, queueHomesMatchMediaNotifications, queueHomesRentalCostChangeNotifications, stageHomesInterest, stageHomesListerConsent, type HomesMatchAlertCommandPayload, type HomesDomainNotificationCommandPayload } from "../src/homes/homes-matching";
import { deliverHomesDomainNotification, deliverHomesMatchAlert } from "../../../whatsapp/neo-homes/src/homes-notifications";
import { readHomesConnectionContact } from "../src/homes/mobile-connections/projections";
import { updateHomesPrivacySettings } from "../src/homes/mobile-privacy-notifications/privacy";
import { localProvider, stall } from "./helpers/local-provider";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  stageHomesListingPublication, updateHomesListingDetails, replaceHomesListingFee, withdrawHomesListing, type HomesListing, type HomesListingFee,
} from "../src/homes/homes-listings";
import {
  confirmHomesSearchAction, createOrResumeHomesSearchDraft, stageHomesSearchAction, updateHomesSearch,
} from "../src/homes/homes-searches";
import { createMetaWhatsAppProvider, mockWhatsAppProvider, StagingWhatsAppDispatchError } from "../src/shared/whatsapp-provider";
import { type WhatsAppOutboundMessage, type WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { confirmHomesAccessGrant, createHomesAccessProduct, stageHomesAccessGrant } from "../src/homes/homes-access";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { findHomesRequestedListings } from "../src/homes/homes-matching";
import { updateHomesNotificationPreference } from "../src/homes/mobile-privacy-notifications/notifications";
import { setHomesSearchAlertConsent } from "../src/homes/mobile-privacy-notifications/alert-consents";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser } from "../src/commerce/commerce";
import { recordDispatch, signedUrl } from "../src/homes/homes-native-media";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { mockPaymentProvider } from "../src/shared/payments";
import { createOutboxWhatsAppProvider, createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";

import { capabilityReference, defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import { bindProviderCapability } from "../src/shared/platform/domain-capability-provider";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

test("Browsing sorts all available rentals and finds older matches beyond the first batch", async context => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const cheap = await seedListing(db, "+2348100000101", "Gwarinpa", 9.0765, 7.3986, { rentMinorUnits: 100_000_000 });
    await db.execute("UPDATE homes_listings SET published_at='2026-08-02T10:00:00.000Z',apartment_type='Studio' WHERE id=$1", [cheap.id]);
    let monthlyId = "";
    for (let index = 0; index < 100; index++) {
      const listing = await seedListing(db, `+23481${String(index).padStart(8, "0")}`, "Wuse", 9.0765, 7.3986, index === 0 ? { rentMinorUnits: 10_000_000, rentPeriod: "monthly" } : {});
      if (index === 0) monthlyId = listing.id;
    }
    const query = context.mock.method(db, "query", db.query.bind(db));
    const now = "2026-08-03T13:00:00.000Z";
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: { areaLabel: "Gwarinpa" }, now }), [cheap.id]);
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: { apartmentType: "Studio" }, now }), [cheap.id]);
    const sorted = await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: {}, sort: "rent_asc", now });
    assert.equal(sorted.length, 30);
    assert.deepEqual(sorted.slice(0, 2), [cheap.id, monthlyId]);
    assert.ok(query.mock.calls.filter(call => String(call.arguments[0]).includes("FROM homes_listing_fees")).length <= 3);
  } finally { await db.close(); }
});

test("Requested WhatsApp search replies work without alerts and retain existing criteria when paused", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    await seedListing(db, "+2348000000051", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const phone = "+2348000000052";
    const search = await seedSearch(db, phone, "Gwarinpa, Abuja", 4_000_000_00, false);
    let sequence = 0;
    const turn = (body: string) => processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: `direct:${++sequence}`, traceId: "direct",
      event: { eventId: `direct:${sequence}`, providerMessageId: `direct:${sequence}`, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {} }, provider: mockWhatsAppProvider });
    const reply = await turn("Find an apartment");
    assert.equal(reply.outcome, "homes_search_results");
    assert.match(reply.message.body!, /Two-bedroom flat.*Gwarinpa/s);
    assert.match(reply.message.body!, /₦3,500,000 a year/);
    assert.doesNotMatch(reply.message.body!, /9\.0765|7\.3986|2348000000051/);
    const declined = await turn("no thanks");
    assert.match(declined.message.body!, /automatic WhatsApp alerts are off/i);
    await db.execute("UPDATE homes_search_subscriptions SET status='paused' WHERE id=$1", [search.id]);
    const paused = await turn("Find an apartment");
    assert.equal(paused.outcome, "homes_search_results");
    assert.match(paused.message.body!, /preferences are unchanged/);
    const stored = await db.queryOne("SELECT status,apartment_type,notification_consent FROM homes_search_subscriptions WHERE id=$1", [search.id]);
    assert.equal(stored?.status, "paused");
    assert.equal(stored?.apartment_type, "Two-bedroom flat");
    assert.equal(stored?.notification_consent, false);
    assert.equal((await db.queryOne("SELECT count(*) AS count FROM homes_search_subscriptions"))?.count, 1);
    assert.equal((await db.queryOne("SELECT count(*) AS count FROM homes_match_alerts"))?.count, 0);
  } finally { await db.close(); }
});

test("Browsing has no alert side effects; automatic alerts deduplicate recipients and recheck saved preferences", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000061", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const first = await seedSearch(db, "+2348000000062", "Gwarinpa, Abuja", 4_000_000_00, true);
    const second = await seedSearch(db, "+2348000000062", "Gwarinpa, Abuja", 4_000_000_00, false, "legacy", "Two-bedroom flat", ":second");
    await db.execute("UPDATE homes_search_subscriptions SET status='active',notification_consent=TRUE,notification_consent_at=$1,notification_consent_event_id='second-consent' WHERE id=$2", ["2026-08-03T11:01:00.000Z", second.id]);
    const optedOut = await seedSearch(db, "+2348000000063", "Gwarinpa, Abuja", 4_000_000_00, true);
    const paused = await seedSearch(db, "+2348000000064", "Gwarinpa, Abuja", 4_000_000_00, true);
    await db.execute("UPDATE homes_search_subscriptions SET status='paused' WHERE id=$1", [paused.id]);
    await seedSearch(db, "+2348000000065", "Wuse 2, Abuja", 1_000_000_00, true);
    const before = await db.queryOne("SELECT count(*) AS searches FROM homes_search_subscriptions");
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: {} }), [listing.id]);
    assert.deepEqual(await db.queryOne("SELECT count(*) AS searches FROM homes_search_subscriptions"), before);
    assert.equal((await db.queryOne("SELECT count(*) AS count FROM homes_match_alerts"))?.count, 0);
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "another-tenant", criteria: {} }), []);
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: { maxUpfrontMinorUnits: 100_000_000 } }), []);
    const input = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "publish", traceId: "publish" };
    assert.equal((await evaluateHomesListingMatches(db, input)).queuedAlerts, 2);
    assert.equal((await evaluateHomesListingMatches(db, input)).queuedAlerts, 0);
    await updateHomesNotificationPreference(db, { tenantId: "neo-homes", participantId: optedOut.participantId, kind: "match_alert", enabled: false });
    const sent: WhatsAppOutboundMessage[] = [];
    const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) { sent.push(message); return { providerMessageId: "test-alert", rawPayload: {} }; } };
    const alerts = await db.query<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts ORDER BY id");
    for (const alert of alerts) {
      const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert.outbox_command_id);
      await deliverHomesMatchAlert(db, command, provider);
      await deliverHomesMatchAlert(db, command, provider);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].toPhoneNumber, "+2348000000062");
    assert.equal((await db.queryOne("SELECT count(*) AS count FROM homes_match_alerts WHERE recipient_participant_id=$1 AND status='delivered'", [first.participantId]))?.count, 1);
    assert.equal((await db.queryOne("SELECT count(*) AS count FROM homes_match_alerts WHERE recipient_participant_id=$1 AND status='suppressed'", [optedOut.participantId]))?.count, 1);
    await db.execute("UPDATE homes_listings SET status='withdrawn' WHERE id=$1", [listing.id]);
    assert.deepEqual(await findHomesRequestedListings(db, { tenantId: "neo-homes", criteria: {} }), []);
  } finally { await db.close(); }
});

test("Homes worker checks notification and media quota after suppression and keeps the allowance across a period boundary", async context => {
  const period = { startsAt: "2026-08-03T12:00:00.000Z", endsAt: "2026-08-03T12:00:02.000Z" };
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(period.startsAt) });
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348016600040", name: "Homes Workspace Owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Homes Workspace", environment: "test" });
    const tenantId = workspace.id;
    const billingActor = { workspaceId: tenantId, actorUserId: owner.id };
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('homes-v1', 'homes', 1, 'Homes', '{"messages":1}')`);
    const billing = createNeoWorkspaceBilling(db);
    await confirmTestBillingChange(billing, { ...billingActor, operationId: "activate", transition: { kind: "activate", planVersionId: "homes-v1", period } });

    const listing = await seedListing(db, "+2348016600041", "Gwarinpa", 9.0765, 7.3986, {}, [], tenantId);
    const channelAddress = { businessAccountId: "waba-homes", phoneNumberId: "phone-homes", routeId: "homes-primary" };
    async function queueMatch(phone: string) {
      const search = await seedSearch(db, phone, "Gwarinpa", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenantId);
      const result = await evaluateHomesListingMatches(db, { tenantId, listingId: listing.id, subscriptionId: search.id,
        routeId: channelAddress.routeId, channelAddress, sourceEventId: "billing-match", traceId: "billing-match" });
      assert.equal(result.queuedAlerts, 1);
      const [match] = result.eligible;
      assert.ok(match);
      return match;
    }
    const attempts: Array<string | undefined> = [];
    const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
      attempts.push(message.commandContext?.commandId);
      if (attempts.length === 1) throw new TransientProviderError("Synthetic alert provider retry");
      return mockWhatsAppProvider.sendMessage(message);
    } };
    const secret = "synthetic-homes-billing-media";
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
      identityHashSecret: secret,
    });
    const usage = () => db.query("SELECT operation_id, period_starts_at FROM neo_billing_usage_events WHERE workspace_id=$1 AND metric='messages'", [tenantId]);

    const optedOut = await queueMatch("+2348016600042");
    await updateHomesNotificationPreference(db, { tenantId, participantId: optedOut.seekerParticipantId, kind: "match_alert", enabled: false });
    const suppressed = await runDurableWorkerOnce(db, handlers);
    assert.equal(suppressed.outbox?.status, "completed");
    assert.match(suppressed.outbox?.providerReference ?? "", /:suppressed$/);
    assert.deepEqual(attempts, []);
    assert.deepEqual(await usage(), []);

    await queueMatch("+2348016600043");
    const first = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.equal(first?.status, "retry");
    assert.ok(first);
    assert.deepEqual(attempts, [first.id]);
    assert.deepEqual(await db.queryOne("SELECT status FROM homes_match_alerts WHERE outbox_command_id=$1", [first.id]), { status: "pending" });
    assert.deepEqual(await usage(), [{ operation_id: first.id, period_starts_at: new Date(period.startsAt) }]);

    const mediaPhone = "+2348016600044";
    const deniedMatch = await queueMatch(mediaPhone);
    const deniedAlert = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.equal(deniedAlert?.status, "completed");
    assert.match(deniedAlert?.providerReference ?? "", /:suppressed$/);
    assert.deepEqual(await db.queryOne("SELECT status, error_code, delivered_at, provider_reference_hash FROM homes_match_alerts WHERE outbox_command_id=$1", [deniedAlert?.id]),
      { status: "suppressed", error_code: "billing_entitlement_denied", delivered_at: null, provider_reference_hash: null });
    assert.deepEqual(attempts, [first.id]);

    await db.execute("UPDATE homes_listings SET matched_media_permission=TRUE WHERE id=$1", [listing.id]);
    const photo = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_media WHERE listing_id=$1 AND classification='interior'", [listing.id]);
    assert.ok(photo);
    const scope = { tenantId, participantId: deniedMatch.seekerParticipantId };
    const sourceEventId = "billing-media";
    assert.equal(await recordDispatch(db, scope, deniedMatch.id, "interior", photo.id, sourceEventId), true);
    const mediaUrl = signedUrl({ baseUrl: "https://homes.test", secret }, {
      ...scope, matchId: deniedMatch.id, listingId: listing.id, mediaId: photo.id, routeId: channelAddress.routeId, expiry: Date.now() + 60_000,
    });
    const queue = createOutboxWhatsAppProvider(db, provider, { ...scope, sourceEventId, aggregateId: mediaPhone,
      traceId: sourceEventId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1" });
    const queued = await queue.sendMessage({ toPhoneNumber: mediaPhone, messageType: "image", mediaUrl, channelAddress });
    const deniedMedia = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.equal(`outbox:${deniedMedia?.id}`, queued.providerMessageId);
    assert.equal(deniedMedia?.status, "dead_letter");
    assert.equal(deniedMedia?.errorType, "NeoBillingEntitlementError");
    assert.deepEqual(await db.queryOne("SELECT status FROM homes_media_dispatches WHERE tenant_id=$1 AND source_event_id=$2", [tenantId, sourceEventId]), { status: "failed" });
    assert.deepEqual(attempts, [first.id]);

    context.mock.timers.setTime(Date.parse(period.endsAt));
    await confirmTestBillingChange(billing, { ...billingActor, operationId: "renew", transition: { kind: "renew",
      period: { startsAt: period.endsAt, endsAt: "2026-09-03T12:00:02.000Z" } } });
    const retry = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.equal(retry?.id, first.id);
    assert.equal(retry?.status, "completed");
    assert.deepEqual(attempts, [first.id, first.id]);
    assert.deepEqual(await usage(), [{ operation_id: first.id, period_starts_at: new Date(period.startsAt) }]);
    assert.deepEqual(await db.queryOne("SELECT status FROM homes_match_alerts WHERE outbox_command_id=$1", [first.id]), { status: "delivered" });

    // A new search version can match the same listing for the same renter after renewal.
    await db.execute("UPDATE homes_search_subscriptions SET version=version+1 WHERE tenant_id=$1 AND id=$2", [tenantId, deniedMatch.subscriptionId]);
    const later = await evaluateHomesListingMatches(db, { tenantId, listingId: listing.id, subscriptionId: deniedMatch.subscriptionId,
      routeId: channelAddress.routeId, channelAddress, sourceEventId: "billing-match-after-renewal", traceId: "billing-match-after-renewal" });
    assert.equal(later.queuedAlerts, 1);
    assert.equal(later.eligible[0]?.listingVersion, deniedMatch.listingVersion);
    const laterDelivery = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.ok(laterDelivery);
    assert.equal(laterDelivery.status, "completed");
    assert.deepEqual(attempts, [first.id, first.id, laterDelivery.id]);
    assert.deepEqual(await db.queryOne("SELECT match_id, status FROM homes_match_alerts WHERE outbox_command_id=$1", [laterDelivery.id]),
      { match_id: later.eligible[0]?.id, status: "delivered" });
  } finally {
    await db.close();
  }
});

test("166-R6 settles a quota-denied match alert after a retryable write failure on the final attempt",
  context => checkMatchAlertQuotaRecovery(context));

for (const interruption of ["before suppression", "during deferral"] as const) {
  test(`166-R7 reclaims a quota-denied match alert after interruption ${interruption} and quota renewal`,
    context => checkMatchAlertQuotaRecovery(context, interruption));
}

test("166-R8 recovers after PostgreSQL rejects the denial marker on the final attempt",
  context => checkMatchAlertQuotaRecovery(context, "during marker write"));

test("166-R9 keeps a quota denial when the connections drop while it is saved, also after renewal",
  context => checkMatchAlertQuotaRecovery(context, "during a dropped marker write"));

async function checkMatchAlertQuotaRecovery(context: TestContext, interruption?: "before suppression" | "during deferral" | "during marker write" | "during a dropped marker write") {
  const dropped = interruption === "during a dropped marker write";
  const markerWrite = dropped || interruption === "during marker write";
  const period = { startsAt: "2026-08-03T12:00:00.000Z", endsAt: "2026-08-03T12:00:02.000Z" };
  const renewedPeriodEndsAt = "2026-08-03T12:01:02.000Z";
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(period.startsAt) });
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348016600060", name: "Homes Workspace Owner", roles: ["merchant_owner"] });
    const { id: tenantId } = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Homes Workspace", environment: "test" });
    const billingActor = { workspaceId: tenantId, actorUserId: owner.id };
    const billing = createNeoWorkspaceBilling(db);
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('homes-r6', 'homes', 1, 'Homes', '{"messages":1}')`);
    await confirmTestBillingChange(billing, { ...billingActor, operationId: "activate", transition: { kind: "activate", planVersionId: "homes-r6", period } });
    assert.equal((await billing.meter({ workspaceId: tenantId, source: "fixture", operationId: "fill-period", metric: "messages", delta: 1 })).allowed, true);

    const listing = await seedListing(db, "+2348016600061", "Gwarinpa", 9.0765, 7.3986, {}, [], tenantId);
    const search = await seedSearch(db, "+2348016600062", "Gwarinpa", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenantId);
    const routeId = "homes-primary";
    const input = { tenantId, listingId: listing.id, subscriptionId: search.id, routeId,
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes", routeId },
      sourceEventId: "billing-settlement", traceId: "billing-settlement" };
    const first = await evaluateHomesListingMatches(db, input);
    assert.equal(first.queuedAlerts, 1);
    const alert = await db.queryOne<{ id: string; outbox_command_id: string }>("SELECT id, outbox_command_id FROM homes_match_alerts WHERE tenant_id=$1", [tenantId]);
    assert.ok(alert);
    await db.execute("UPDATE outbox_commands SET attempts=max_attempts-1 WHERE tenant_id=$1 AND id=$2", [tenantId, alert.outbox_command_id]);

    // PostgreSQL rejects only the quota suppression write while the trigger is installed.
    // Or it ends the connection that writes, and for the marker also the one that holds the alert.
    const drop = (first = "") => `BEGIN ${first} PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5); RETURN NEW; END`;
    await db.execute(`CREATE FUNCTION reject_quota_suppression() RETURNS trigger LANGUAGE plpgsql AS $$
      ${dropped ? drop() : "BEGIN RAISE EXCEPTION 'Synthetic suppression write failure' USING ERRCODE = '40001'; END"}
      $$`);
    await db.execute(`CREATE TRIGGER reject_quota_suppression BEFORE UPDATE ON homes_match_alerts
      FOR EACH ROW WHEN (NEW.error_code = 'billing_entitlement_denied') EXECUTE FUNCTION reject_quota_suppression()`);

    if (markerWrite) {
      // Sequence increments survive rollback, proving the failing statement reached PostgreSQL.
      await db.execute("CREATE SEQUENCE rejected_quota_marker_writes");
      await db.execute(`CREATE FUNCTION reject_quota_marker() RETURNS trigger LANGUAGE plpgsql AS $$
        ${dropped ? drop(`PERFORM nextval('rejected_quota_marker_writes');
          PERFORM pg_terminate_backend(pid) FROM pg_locks WHERE relation = 'homes_match_alerts'::regclass AND pid <> pg_backend_pid()
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database());`)
          : `BEGIN PERFORM nextval('rejected_quota_marker_writes'); RAISE EXCEPTION 'Synthetic denial marker write failure' USING ERRCODE = '40001'; END`}
      $$`);
      await db.execute(`CREATE TRIGGER reject_quota_marker BEFORE UPDATE OF response_json ON outbox_commands
        FOR EACH ROW WHEN (NEW.status = 'processing' AND NEW.response_json = '"homes_match_alert_quota_settlement"')
        EXECUTE FUNCTION reject_quota_marker()`);
    }

    const sends: string[] = [];
    const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
      sends.push(message.commandContext!.commandId);
      return mockWhatsAppProvider.sendMessage(message);
    } };
    const makeHandlers = (whatsappProvider: WhatsAppProvider = provider) => createRuntimeWorkerHandlers(db, {
      whatsappProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
    });
    const alertState = () => db.queryOne("SELECT status, error_code, delivered_at, provider_reference_hash FROM homes_match_alerts WHERE tenant_id=$1 AND id=$2", [tenantId, alert.id]);
    const usage = () => db.query("SELECT workspace_id, operation_id, delta FROM neo_billing_usage_events WHERE source='whatsapp_outbox'");
    const pending = { status: "pending", error_code: null, delivered_at: null, provider_reference_hash: null };

    if (interruption === "before suppression") {
      const claimed = await claimNextOutboxCommand(db, "interrupted");
      assert.ok(claimed);
      const execute = db.execute.bind(db);
      const suppression = context.mock.method(db, "execute", (sql: string, params?: unknown[]) => {
        if (sql.includes("error_code='billing_entitlement_denied'")) throw new Error("Synthetic interruption before suppression");
        return execute(sql, params);
      });
      // Stop the handler before the suppression statement or any queue transition runs.
      await assert.rejects(makeHandlers().outbox(claimed), /Synthetic interruption before suppression/);
      suppression.mock.restore();
    } else if (interruption === "during deferral") {
      await db.execute(`CREATE TRIGGER reject_quota_deferral BEFORE UPDATE ON outbox_commands
        FOR EACH ROW WHEN (OLD.status = 'processing' AND NEW.status = 'pending')
        EXECUTE FUNCTION reject_quota_suppression()`);
      await assert.rejects(runDurableWorkerOnce(db, makeHandlers(), { workerId: "interrupted" }),
        (error: Error & { code?: string }) => error.code === "40001");
      await db.execute("DROP TRIGGER reject_quota_deferral ON outbox_commands");
    } else {
      await runDurableWorkerOnce(db, makeHandlers());
    }

    const afterDenial = await getOutboxCommand(db, alert.outbox_command_id);
    assert.deepEqual(await alertState(), pending);
    assert.deepEqual(sends, []);
    assert.deepEqual(await usage(), []);
    if (markerWrite) {
      assert.deepEqual(await db.queryOne("SELECT last_value::int, is_called FROM rejected_quota_marker_writes"),
        { last_value: 1, is_called: true });
    }
    if (interruption === "before suppression" || interruption === "during deferral") {
      assert.equal(afterDenial.status, "processing");
      assert.match(afterDenial.leaseOwner ?? "", /^interrupted:/, "each claim has its own owner");
      assert.equal(afterDenial.attempts, afterDenial.maxAttempts);
      assert.ok(afterDenial.leaseExpiresAt);
    } else {
      assert.equal(afterDenial.status, "pending", "final-attempt quota denial must leave recoverable work");
      assert.equal(afterDenial.attempts, afterDenial.maxAttempts - 1);
    }

    context.mock.timers.setTime(Date.parse(period.endsAt));
    await confirmTestBillingChange(billing, { ...billingActor, operationId: "renew", transition: { kind: "renew",
      period: { startsAt: period.endsAt, endsAt: renewedPeriodEndsAt } } });
    if (interruption === "before suppression" || interruption === "during deferral") {
      assert.equal((await runDurableWorkerOnce(db, makeHandlers(), { workerId: "reclaimer" })).outbox, undefined);
      context.mock.timers.setTime(Date.parse(afterDenial.leaseExpiresAt!) + 1);
    } else {
      context.mock.timers.setTime(Date.parse(afterDenial.nextAttemptAt));
      const stillDeferred = (await runDurableWorkerOnce(db, makeHandlers())).outbox;
      assert.equal(stillDeferred?.status, "pending");
      assert.deepEqual(await alertState(), pending);
      assert.deepEqual(sends, []);
      assert.deepEqual(await usage(), []);
      context.mock.timers.setTime(Date.parse(stillDeferred.nextAttemptAt));
    }

    await db.execute("DROP TRIGGER reject_quota_suppression ON homes_match_alerts");
    const handlers = makeHandlers();
    if (!interruption) {
      await handlers.outbox({ ...afterDenial, tenantId: "another-tenant" });
      await handlers.outbox({ ...afterDenial, id: "another-command" });
      assert.deepEqual(await alertState(), pending);
    }

    const settled = (await runDurableWorkerOnce(db, handlers, { workerId: "reclaimer" })).outbox;
    assert.equal(settled?.id, alert.outbox_command_id);
    assert.equal(settled?.status, "completed");
    assert.deepEqual(sends, [], "reclaim must not send a previously denied alert after renewal");
    assert.deepEqual(await usage(), []);
    assert.deepEqual(await alertState(), { ...pending, status: "suppressed", error_code: "billing_entitlement_denied" });
    assert.equal(afterDenial.response, "homes_match_alert_quota_settlement");
    assert.equal((await evaluateHomesListingMatches(db, input)).queuedAlerts, 0);

    await db.execute("UPDATE homes_search_subscriptions SET version=version+1 WHERE tenant_id=$1 AND id=$2", [tenantId, search.id]);
    const later = await evaluateHomesListingMatches(db, input);
    assert.equal(later.queuedAlerts, 1);
    assert.equal(later.eligible[0]?.listingVersion, first.eligible[0]?.listingVersion);
    const delivery = (await runDurableWorkerOnce(db, handlers)).outbox;
    assert.equal(delivery?.status, "completed");
    assert.ok(delivery);
    assert.deepEqual(await db.queryOne("SELECT status FROM homes_match_alerts WHERE tenant_id=$1 AND outbox_command_id=$2", [tenantId, delivery.id]), { status: "delivered" });
    assert.equal((await evaluateHomesListingMatches(db, input)).queuedAlerts, 0);
    assert.equal((await runDurableWorkerOnce(db, handlers)).outbox, undefined);
    assert.deepEqual(sends, [delivery.id]);
    assert.deepEqual(await usage(), [{ workspace_id: tenantId, operation_id: delivery.id, delta: 1 }]);

    if (markerWrite) {
      // A genuine provider failure on the final attempt still uses the normal attempt limit.
      const startsAt = renewedPeriodEndsAt;
      context.mock.timers.setTime(Date.parse(startsAt));
      await confirmTestBillingChange(billing, { ...billingActor, operationId: "renew-again", transition: { kind: "renew",
        period: { startsAt, endsAt: "2026-10-03T12:00:02.000Z" } } });
      const nextSearch = await seedSearch(db, "+2348016600063", "Gwarinpa", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenantId);
      assert.equal((await evaluateHomesListingMatches(db, { ...input, subscriptionId: nextSearch.id })).queuedAlerts, 1);
      await db.execute("UPDATE outbox_commands SET attempts=max_attempts-1 WHERE tenant_id=$1 AND status='pending'", [tenantId]);

      let providerAttempts = 0;
      const failingHandlers = makeHandlers({ ...provider, async sendMessage() {
        providerAttempts++;
        throw new TransientProviderError("Synthetic final-attempt provider failure");
      } });
      const failed = (await runDurableWorkerOnce(db, failingHandlers)).outbox;
      assert.equal(failed?.status, "dead_letter");
      assert.equal(failed?.attempts, failed?.maxAttempts);
      assert.equal(failed?.errorType, "TransientProviderError");
      assert.equal((await runDurableWorkerOnce(db, failingHandlers)).outbox, undefined);
      assert.equal(providerAttempts, 1);
    }
  } finally {
    await db.close();
  }
}

/**
 * Delivers one queued Homes notification and runs `meanwhile` once the delivery holds its rows, just before its
 * allowance check. A delivery that gets stuck fails here: `unblock` then drops the sessions in its way so the database can close.
 */
async function deliverWhileRowsAreHeld(context: TestContext, db: AppDatabase, held: RegExp, meanwhile: () => Promise<void>, unblock: () => Promise<unknown>, homesUrgencyAccessEnabled = false) {
  let sends = 0;
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, sendMessage: () => ({ providerMessageId: `wamid.held-${++sends}`, rawPayload: {} }) },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", homesEnabled: true, homesMatchingEnabled: true,
    automatedCommerceWritesEnabled: false, homesUrgencyAccessEnabled,
  });
  // Other requests do not run inside the delivery's transaction.
  const outside = AsyncLocalStorage.bind(meanwhile);
  const query = db.query.bind(db);
  let reached = false;
  const watch = context.mock.method(db, "query", async (sql: string, params?: unknown[]) => {
    const rows = await query(sql, params);
    if (!reached && held.test(sql)) { reached = true; await outside(); }
    return rows;
  });
  const delivery = runDurableWorkerOnce(db, handlers);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = await Promise.race([delivery.then(() => false, () => false), new Promise<true>((resolve) => { timer = setTimeout(resolve, 15_000, true); })]);
  clearTimeout(timer);
  if (stuck) await unblock();
  const { outbox } = await delivery;
  watch.mock.restore();
  assert.equal(reached, true);
  assert.equal(stuck, false, "the delivery and the requests waiting for its rows are stuck");
  return { outbox, sends: () => sends };
}

async function openRowObserver(db: AppDatabase) {
  const { schema } = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!;
  const observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const waiting = "FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1";
  return {
    observer, schema,
    async untilWaiting(pattern: string, count: number) {
      while ((await observer.queryOne<{ n: number }>(`SELECT count(*)::int AS n ${waiting}`, [pattern]))!.n < count) await new Promise((resolve) => setTimeout(resolve, 10));
    },
    drop: (pattern: string) => observer.query(`SELECT pg_terminate_backend(pid) ${waiting}`, [pattern]),
  };
}

test("Homes deliveries cannot lock up with the requests and erasures that wait for their rows", { timeout: 180_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  const alertRows = /FROM homes_match_alerts WHERE id = \$1 AND tenant_id = \$2 FOR UPDATE/;
  const alertInput = { tenantId: "neo-homes", routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, traceId: "held" };
  let observer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const rows = await openRowObserver(db);
    observer = rows.observer;
    const pair = await introducePair(db);
    const listing = await seedListing(db, "+2348000000091", "Wuse 2, Abuja", 9.0765, 7.3986);
    const searches = [await seedSearch(db, "+2348000000092", "Wuse 2, Abuja", 4_000_000_00, true), await seedSearch(db, "+2348000000093", "Wuse 2, Abuja", 4_000_000_00, true)];
    /** Leaves only this notification for the worker. */
    async function only(id: string) {
      await db.execute("UPDATE outbox_commands SET status = CASE WHEN id = $1 THEN 'pending' ELSE 'cancelled' END, next_attempt_at = $2 WHERE status IN ('pending', 'cancelled')", [id, new Date().toISOString()]);
    }
    async function alertFor(index: number) {
      await evaluateHomesListingMatches(db, { ...alertInput, listingId: listing.id, subscriptionId: searches[index]!.id, sourceEventId: `held-${index}` });
      return (await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts WHERE recipient_participant_id = $1", [searches[index]!.participantId]))!.outbox_command_id;
    }

    for (const [kind, id, table, row, held] of [
      ["match alert", await alertFor(0), "homes_listings", listing.id, alertRows],
      ["introduction", pair.ids[0]!, "homes_participants", pair.seeker, /FROM homes_participants[^;]*FOR SHARE/],
    ] as const) {
      await context.test(`the ${kind} is delivered while more requests wait than the pool has connections`, async (step) => {
        await only(id);
        const waiter = `/* ${kind} waiter ${rows.schema} */`;
        const requests: Promise<boolean>[] = [];
        const { outbox, sends } = await deliverWhileRowsAreHeld(step, db, held, async () => {
          for (let i = 0; i < 20; i++) requests.push(db.transaction((tx) => tx.queryOne(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE ${waiter}`, [row])).then(() => true, () => false));
          await rows.untilWaiting(`%${waiter}`, 9);
        }, async () => { for (let round = 0; round < 5; round++) { await rows.drop(`%${waiter}`); await new Promise((resolve) => setTimeout(resolve, 100)); } });
        assert.equal(outbox?.status, "completed");
        assert.equal(sends(), 1);
        assert.deepEqual(await Promise.all(requests), Array(20).fill(true));
      });
    }

    await context.test("an erasure that already cancelled a match alert finishes, and the alert is not sent", async (step) => {
      await only(await alertFor(1));
      const participantId = searches[1]!.participantId;
      const authority = await homesErasureAuthority(db, "neo-homes", participantId);
      // Erasure cancels the queued alert first, then waits for the search the delivery holds.
      const mark = `/* erasure ${rows.schema} */`;
      const query = observer!.query.bind(observer);
      step.mock.method(observer!, "query", (sql: string, params?: unknown[]) => query(/FROM homes_search_subscriptions .* FOR UPDATE/.test(sql) ? `${sql} ${mark}` : sql, params));
      let erasure: Promise<unknown> | undefined;
      const { outbox, sends } = await deliverWhileRowsAreHeld(step, db, alertRows, async () => {
        erasure = deleteHomesParticipantData(observer!, { tenantId: "neo-homes", participantId, actorId: "privacy-fulfilment", sourceEventId: "erase-held", traceId: "erase-held", authority }).then(() => "erased", (error) => error);
        await rows.untilWaiting(`%${mark}`, 1);
      }, () => rows.drop(`%${mark}`));
      assert.equal(await erasure, "erased");
      assert.equal(sends(), 0);
      assert.equal(outbox?.status, "cancelled");
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts WHERE recipient_participant_id = $1", [participantId]))?.status, "suppressed");
    });

    await context.test("an allowance check that is blocked or loses its connection keeps the alert and its attempts", async (step) => {
      const owner = await createUser(db, { phoneNumber: "+2348000000094", name: "Homes Workspace Owner", roles: ["merchant_owner"] });
      const { id: tenantId } = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Homes Workspace", environment: "test" });
      const billing = createNeoWorkspaceBilling(db);
      await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits) VALUES ('held-v1', 'held', 1, 'Held', '{"messages":10}')`);
      await confirmTestBillingChange(billing, { workspaceId: tenantId, actorUserId: owner.id, operationId: "activate",
        transition: { kind: "activate", planVersionId: "held-v1", period: { startsAt: "2026-08-03T12:00:00.000Z", endsAt: "2026-09-03T12:00:00.000Z" } } });
      const home = await seedListing(db, "+2348000000095", "Gwarinpa", 9.0765, 7.3986, {}, [], tenantId);
      const search = await seedSearch(db, "+2348000000096", "Gwarinpa", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenantId);
      await evaluateHomesListingMatches(db, { ...alertInput, tenantId, listingId: home.id, subscriptionId: search.id, sourceEventId: "held-billing" });
      const { outbox_command_id: id } = (await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts WHERE tenant_id = $1", [tenantId]))!;
      await only(id);
      const now = Date.now();
      const due = () => db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [new Date(now).toISOString(), id]);
      const usage = () => db.query("SELECT operation_id FROM neo_billing_usage_events WHERE workspace_id = $1 AND source = 'whatsapp_outbox'", [tenantId]);
      const waits = { status: "pending", attempts: 0, nextAttemptAt: new Date(now + 30_000).toISOString() };
      const state = (command?: OutboxCommand) => ({ status: command?.status, attempts: command?.attempts, nextAttemptAt: command?.nextAttemptAt });

      // Another billing call of this process waits for the workspace, so the check waits in memory where no lock limit applies.
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      step.after(() => release());
      let billed: Promise<unknown> | undefined;
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const held = observer!.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${tenantId}`]);
        locked();
        await released;
      });
      await holding;
      const queued = await deliverWhileRowsAreHeld(step, db, alertRows, async () => {
        billed = billing.meter({ workspaceId: tenantId, source: "fixture", operationId: "queued", metric: "messages", delta: 1 });
        await rows.untilWaiting("%pg_advisory_xact_lock%", 1);
      }, async () => release());
      assert.deepEqual(state(queued.outbox), waits);
      assert.equal(queued.sends(), 0);
      release();
      await Promise.all([held, billed]);

      const loseConnection = (after = "SELECT response_json FROM outbox_commands", urgency = false) => deliverWhileRowsAreHeld(step, db, new RegExp(after), async () => {
        const dropped = await observer!.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE $1", [`%${after}%`]);
        assert.equal(dropped.length, 1);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }, async () => undefined, urgency);
      await due();
      const lost = await loseConnection();
      assert.deepEqual(state(lost.outbox), waits);
      assert.equal(lost.sends(), 0);

      // A restart drops the delivery's connection too, and refuses new ones until it is done.
      await due();
      const restarted = await deliverWhileRowsAreHeld(step, db, /SELECT response_json FROM outbox_commands/, async () => {
        const dropped = await observer!.query(`SELECT pg_terminate_backend(pid) FROM (SELECT DISTINCT pid FROM pg_locks
          WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND relation IN ('homes_listings'::regclass, 'outbox_commands'::regclass) AND pid <> pg_backend_pid()) AS held`);
        assert.equal(dropped.length, 2);
        await new Promise((resolve) => setTimeout(resolve, 200));
        throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
      }, async () => undefined);
      assert.deepEqual(state(restarted.outbox), waits);
      assert.equal(restarted.sends(), 0);

      // Urgency access holds a standard alert for 30 minutes first, which must not use up its wait.
      await due();
      await db.execute("UPDATE outbox_commands SET created_at = $1 WHERE id = $2", [new Date(now - 44 * 60_000).toISOString(), id]);
      const standard = await loseConnection(undefined, true);
      assert.deepEqual(state(standard.outbox), waits);
      assert.equal(standard.sends(), 0);

      // Waiting without an attempt ends 15 minutes after the alert was queued.
      await due();
      await db.execute("UPDATE outbox_commands SET created_at = $1 WHERE id = $2", [new Date(now - 15 * 60_000).toISOString(), id]);
      const late = await loseConnection();
      assert.equal(late.outbox?.status, "retry");
      assert.equal(late.outbox?.attempts, 1);
      assert.equal(late.sends(), 0);
      assert.deepEqual(await usage(), []);

      await due();
      const delivered = await deliverWhileRowsAreHeld(step, db, alertRows, async () => undefined, async () => undefined);
      assert.equal(delivered.outbox?.status, "completed");
      assert.equal(delivered.sends(), 1);
      assert.deepEqual(await usage(), [{ operation_id: id }]);

      // A refusal that is already known settles at once, even when its connection is lost before it is saved.
      await billing.meter({ workspaceId: tenantId, source: "fixture", operationId: "fill", metric: "messages", delta: 8 });
      const refusedSearch = await seedSearch(db, "+2348000000097", "Gwarinpa", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenantId);
      await evaluateHomesListingMatches(db, { ...alertInput, tenantId, listingId: home.id, subscriptionId: refusedSearch.id, sourceEventId: "held-refused" });
      const refused = await loseConnection("SELECT limits FROM neo_billing_plan_versions");
      assert.equal(refused.outbox?.status, "completed");
      assert.equal(refused.sends(), 0);
      assert.deepEqual(await db.queryOne("SELECT status, error_code FROM homes_match_alerts WHERE outbox_command_id = $1", [refused.outbox?.id]),
        { status: "suppressed", error_code: "billing_entitlement_denied" });
    });

    await context.test("one blocked allowance check makes the workspace's other alerts wait, and nothing else", async (step) => {
      const setTime = (at: number) => context.mock.timers.setTime(at);
      const start = Date.now();
      const owner = await createUser(db, { phoneNumber: "+2348000000070", name: "Blocked Workspace Owner", roles: ["merchant_owner"] });
      const { id: tenantId } = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Blocked Workspace", environment: "test" });
      await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits) VALUES ('blocked-v1', 'blocked', 1, 'Blocked', '{"messages":10}')`);
      await confirmTestBillingChange(createNeoWorkspaceBilling(db), { workspaceId: tenantId, actorUserId: owner.id, operationId: "activate",
        transition: { kind: "activate", planVersionId: "blocked-v1", period: { startsAt: "2026-08-03T12:00:00.000Z", endsAt: "2026-09-03T12:00:00.000Z" } } });
      await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry')");

      const home = await seedListing(db, "+2348000000071", "Gwarinpa", 9.0765, 7.3986, {}, [], tenantId);
      const waiting = ["+2348000000072", "+2348000000073", "+2348000000074"], late = "+2348000000075", other = "+2348000000076", reply = "+2348000000077";
      async function queueAlert(phone: string, listingId: string, tenant: string) {
        const search = await seedSearch(db, phone, tenant === tenantId ? "Gwarinpa" : "Wuse 2, Abuja", 400_000_000, true, "legacy", "Two-bedroom flat", "", tenant);
        await evaluateHomesListingMatches(db, { ...alertInput, tenantId: tenant, listingId, subscriptionId: search.id, sourceEventId: `blocked-${phone}` });
        return (await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts WHERE recipient_participant_id = $1", [search.participantId]))!.outbox_command_id;
      }
      const ids: string[] = [];
      for (const phone of waiting) ids.push(await queueAlert(phone, home.id, tenantId));
      // The other customers' messages are queued last, so the worker reaches the blocked alerts first.
      setTime(start + 1_000);
      await queueAlert(other, listing.id, "neo-homes");
      await enqueueOutboxCommand(db, { tenantId: "neo-homes", domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "whatsapp_send",
        aggregateType: "conversation", aggregateId: `homes-primary:${reply}`, idempotencyKey: "blocked-reply", orderingSequence: 0, provider: "mock",
        payload: { routeId: "homes-primary", message: { toPhoneNumber: reply, messageType: "text", body: "Homes reply", channelAddress: { ...alertInput.channelAddress, routeId: "homes-primary" } } } });

      const sent: string[] = [];
      const handlers = createRuntimeWorkerHandlers(db, {
        whatsappProvider: { ...mockWhatsAppProvider, sendMessage: (message: WhatsAppOutboundMessage) => ({ providerMessageId: `wamid.blocked-${sent.push(message.toPhoneNumber)}`, rawPayload: {} }) },
        paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
        whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", homesEnabled: true, homesMatchingEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
      const drain = async () => { while ((await runDurableWorkerOnce(db, handlers)).outbox); };
      const states = () => db.query("SELECT status, attempts FROM outbox_commands WHERE id = ANY($1::text[])", [ids]);
      let checks = 0;
      const query = db.query.bind(db);
      step.mock.method(db, "query", (sql: string, params?: unknown[]) => {
        if (/SELECT response_json FROM outbox_commands/.test(sql)) checks++;
        return query(sql, params);
      });

      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      step.after(() => release());
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => { locked = resolve; });
      const held = observer!.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${tenantId}`]);
        locked();
        await released;
      });
      await holding;
      await drain();
      assert.deepEqual(sent.sort(), [other, reply]);
      assert.equal(checks, 2, "one blocked check, and the other workspace's own");
      assert.deepEqual(await states(), Array(3).fill({ status: "pending", attempts: 0 }));

      // An alert past its wait limit waits for the others' block too. Its own blocked try then uses an attempt, so it cannot wait for ever.
      const lateId = await queueAlert(late, home.id, tenantId);
      await db.execute("UPDATE outbox_commands SET created_at = $1 WHERE id = $2", [new Date(Date.now() - 15 * 60_000).toISOString(), lateId]);
      await drain();
      assert.equal(checks, 2);
      const waited = await getOutboxCommand(db, lateId);
      assert.deepEqual([waited.status, waited.attempts], ["pending", 0]);
      await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = ANY($2::text[])", [new Date(start + 62_000).toISOString(), ids]);
      setTime(start + 32_000);
      await drain();
      assert.equal(checks, 3);
      const tried = await getOutboxCommand(db, lateId);
      assert.deepEqual([tried.status, tried.attempts], ["retry", 1]);

      release();
      await held;
      setTime(start + 63_000);
      await drain();
      assert.deepEqual(sent.sort(), [...waiting, late, other, reply].sort());
      assert.deepEqual(await states(), Array(3).fill({ status: "completed", attempts: 1 }));
      assert.equal((await db.query("SELECT operation_id FROM neo_billing_usage_events WHERE workspace_id = $1 AND source = 'whatsapp_outbox'", [tenantId])).length, 4);
    });
  } finally { await db.close(); await observer?.close(); }
});

for (const change of ["opt-out", "withdrawal"] as const) test(`Alert delivery waits for concurrent ${change} without deadlock or a stale send`, { timeout: 60_000 }, async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const worker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  let locked!: () => void; let release!: () => void; let started!: (pid: number) => void;
  const mutationLocked = new Promise<void>(resolve => { locked = resolve; });
  const mutationReleased = new Promise<void>(resolve => { release = resolve; });
  const deliveryStarted = new Promise<number>(resolve => { started = resolve; });
  let mutating: Promise<unknown> | undefined;
  let delivering: Promise<PromiseSettledResult<unknown>> | undefined;
  let sends = 0;
  try {
    const listing = await seedListing(db, "+2348000000361", "Gwarinpa", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000362", "Gwarinpa", 500000000, true);
    await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "concurrent-match", traceId: "concurrent-match" });
    const alert = (await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts"))!;
    const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert.outbox_command_id);
    mutating = db.transaction(async tx => {
      if (change === "opt-out") await tx.queryOne("SELECT id FROM homes_search_subscriptions WHERE id=$1 FOR UPDATE", [search.id]);
      else await tx.queryOne("SELECT id FROM homes_listings WHERE id=$1 FOR UPDATE", [listing.id]);
      locked(); await mutationReleased;
      if (change === "opt-out") return setHomesSearchAlertConsent(tx, { tenantId: "neo-homes", participantId: search.participantId, searchId: search.id, consent: false, sourceEventId: "concurrent-opt-out" });
      return withdrawHomesListing(tx, { tenantId: "neo-homes", listingId: listing.id, ownerParticipantId: listing.ownerParticipantId, actorId: listing.ownerParticipantId, conversationIdentity: listing.conversationIdentity, sourceEventId: "concurrent-withdrawal", traceId: "concurrent-withdrawal" });
    });
    await mutationLocked;
    delivering = worker.transaction(async tx => {
      started((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      return deliverHomesMatchAlert(tx, command, { ...mockWhatsAppProvider, sendMessage() { sends++; return { providerMessageId: "concurrent-alert", rawPayload: {} }; } });
    }).then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason }));
    const pid = await deliveryStarted;
    const deadline = performance.now() + 5000;
    let blocked = false;
    while (performance.now() < deadline) {
      blocked = (await observer.queryOne<{ blocked: boolean }>("SELECT wait_event_type='Lock' AS blocked FROM pg_stat_activity WHERE pid=$1", [pid]))?.blocked ?? false;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, "Delivery must wait for the actual owning-row mutation lock");
    release();
    await mutating;
    assert.equal((await delivering).status, "fulfilled");
    assert.equal(sends, 0);
    assert.equal((await db.queryOne("SELECT status FROM homes_match_alerts"))?.status, "suppressed");
    if (change === "opt-out") assert.equal((await db.queryOne("SELECT notification_consent FROM homes_search_subscriptions WHERE id=$1", [search.id]))?.notification_consent, false);
    else assert.equal((await db.queryOne("SELECT status FROM homes_listings WHERE id=$1", [listing.id]))?.status, "withdrawn");
  } finally {
    release();
    await Promise.allSettled([mutating, delivering].filter(Boolean));
    await worker.close(); await observer.close(); await db.close();
  }
});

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

const refreshInput = (subscriptionId: string, sourceEventId = "search-refresh") => ({
  tenantId: "neo-homes", subscriptionId, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
  sourceEventId, traceId: sourceEventId, now: "2026-08-03T13:00:00.000Z", urgencyAccessEnabled: true,
});

/** Copies one published listing in bulk. `changes` is a jsonb expression over the copy number g. */
async function copyListings(db: AppDatabase, listingId: string, prefix: string, count: number, changes = "'{}'::jsonb", params: unknown[] = []) {
  await db.execute(`INSERT INTO homes_listings SELECT (jsonb_populate_record(l, jsonb_build_object('id', $2 || lpad(g::text, 5, '0'), 'source_event_id', $2 || g) || ${changes})).*
    FROM homes_listings l, generate_series(1, $3::int) g WHERE l.id = $1`, [listingId, prefix, count, ...params]);
}

function interceptDatabase(db: AppDatabase, handlers: Partial<Pick<AppDatabase, "query" | "queryOne" | "execute" | "transaction" | "withAdvisoryLock">>): AppDatabase {
  return new Proxy(db, { get(target, key) {
    const value = handlers[key as keyof typeof handlers] ?? Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

const refreshEffects = (db: AppDatabase, subscriptionId: string) => db.query(`SELECT m.listing_id, m.listing_version, m.subscription_version, m.lister_participant_id, m.status, m.eligibility_digest, m.reason_json,
    m.annual_total_minor_units, m.distance_km, m.travel_evidence_id, a.status AS alert, a.route_id, o.priority, o.next_attempt_at, o.ordering_sequence,
    o.canonical_payload_json::jsonb - 'alertId' - 'matchId' AS payload,
    (SELECT jsonb_agg(jsonb_build_array(e.event_type, e.source_event_id, e.metadata_json)) FROM homes_connection_events e WHERE e.subject_id = a.id) AS events
  FROM homes_matches m LEFT JOIN homes_match_alerts a ON a.match_id = m.id LEFT JOIN outbox_commands o ON o.id = a.outbox_command_id
  WHERE m.subscription_id = $1 ORDER BY m.listing_id, m.listing_version`, [subscriptionId]);

test("MV-05 a search refresh reads homes in pages and has the same effects as checking every home on its own", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000601", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000602", "Gwarinpa", 4_000_000_00, true);
    const elsewhere = await seedSearch(db, "+2348000000603", "Maitama", 4_000_000_00, true);
    await copyListings(db, listing.id, "bulk-", 1000, `CASE g % 100
      WHEN 0 THEN '{}'
      WHEN 1 THEN '{"rent_minor_units":450000000,"rental_costs_json":null}'
      WHEN 2 THEN '{"rental_costs_json":null}'
      WHEN 3 THEN '{"rental_costs_json":null}'
      WHEN 4 THEN jsonb_build_object('owner_participant_id', $4::text)
      WHEN 5 THEN '{"tenant_id":"another-tenant"}'
      WHEN 6 THEN '{"status":"withdrawn"}'
      WHEN 7 THEN '{"expires_at":"2026-08-03T12:30:00.000Z"}'
      WHEN 8 THEN '{"apartment_type":"Studio"}'
      WHEN 9 THEN '{"availability_date":"2026-12-01"}'
      ELSE '{"area_label":"Wuse, Abuja","latitude":9.3,"longitude":7.9}' END::jsonb`, [search.participantId]);
    // Copies ending in 2 cost too much only because of their fee; copies ending in 3 still fit.
    await db.execute(`INSERT INTO homes_listing_fees (id, tenant_id, listing_id, owner_participant_id, label, amount_minor_units, currency, cadence, due_timing, source_event_id, created_at, updated_at)
      SELECT 'fee-' || id, tenant_id, id, owner_participant_id, 'Service', CASE WHEN right(id, 1) = '2' THEN 100000000 ELSE 10000000 END, 'NGN', 'one_time', 'upfront', 'fee', created_at, updated_at
      FROM homes_listings WHERE id LIKE 'bulk-%' AND rental_costs_json IS NULL`);
    await db.execute(`INSERT INTO homes_travel_evidence (id, tenant_id, listing_id, subscription_id, evidence_type, provider, travel_mode, duration_minutes, observed_at, fresh_until, provider_reference_hash, created_at)
      SELECT 'travel-' || id, tenant_id, id, $1, 'provider_route_time', 'stub', 'driving', CASE WHEN id < 'bulk-00500' THEN 20 ELSE 90 END, '2026-08-03T12:50:00.000Z', '2026-08-03T14:00:00.000Z', id, '2026-08-03T12:50:00.000Z'
      FROM homes_listings WHERE id LIKE 'bulk-%00'`, [search.id]);

    const rolledBack = async (change: string | undefined, run: (tx: AppDatabase) => Promise<{ eligible: { listingId: string; eligibilityDigest: string }[]; queuedAlerts: number }>) => {
      let seen: { matches: string[][]; queuedAlerts: number; effects: unknown[] } | undefined;
      await assert.rejects(db.transaction(async (tx) => {
        if (change) await tx.execute(`UPDATE homes_search_subscriptions SET ${change} WHERE id = $1`, [search.id]);
        const result = await run(tx);
        seen = { matches: result.eligible.map((match) => [match.listingId, match.eligibilityDigest]), queuedAlerts: result.queuedAlerts, effects: await refreshEffects(tx, search.id) };
        throw new Error("roll back");
      }), /roll back/);
      return seen!;
    };
    const pin = "reference_latitude = 9.0765, reference_longitude = 7.3986, reference_location_source = 'whatsapp_pinned_location', reference_location_event_id = 'pin'";
    for (const [label, change, expected] of [
      ["area, package budget and fees", undefined, 21],
      ["rent-only budget", "fee_treatment = 'rent_only'", 31],
      ["map pin and distance", `${pin}, max_distance_km = 5`, 21],
      ["travel time", "desired_travel_minutes = 30, travel_mode = 'driving'", 4],
      ["hard requirements", "hard_requirements = 'lift'", 0],
      ["paused", "status = 'paused'", 0],
      ["no consent", "notification_consent = FALSE, notification_consent_at = NULL, notification_consent_event_id = NULL", 0],
      ["expired", "expires_at = '2026-08-03T12:59:00.000Z'", 0],
    ] as const) {
      const reference = await rolledBack(change, async (tx) => {
        // Copies ending above 10 repeat the same far-away home, so one per hundred is enough here.
        const homes = await tx.query<{ id: string }>("SELECT id FROM homes_listings WHERE tenant_id = 'neo-homes' AND (id NOT LIKE 'bulk-%' OR right(id, 2) <= '10') ORDER BY id");
        const result = { eligible: [] as Awaited<ReturnType<typeof evaluateHomesListingMatches>>["eligible"], queuedAlerts: 0 };
        for (const home of homes) {
          const one = await evaluateHomesListingMatches(tx, { ...refreshInput(search.id), listingId: home.id });
          result.eligible.push(...one.eligible); result.queuedAlerts += one.queuedAlerts;
        }
        return result;
      });
      const refreshed = await rolledBack(change, (tx) => evaluateHomesSearchMatches(tx, refreshInput(search.id)));
      assert.equal(refreshed.matches.length, expected, label);
      assert.deepEqual(refreshed, reference, label);
    }

    let statements = 0;
    const counted = interceptDatabase(db, {
      query: (sql, params) => { statements += 1; return db.query(sql, params) as never; },
      queryOne: (sql, params) => { statements += 1; return db.queryOne(sql, params) as never; },
      execute: (sql, params) => { statements += 1; return db.execute(sql, params); },
    });
    const published = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listings WHERE tenant_id = 'neo-homes' AND status = 'published' AND expires_at > '2026-08-03T13:00:00.000Z'"))!.count;
    assert.equal(published, 971);
    assert.deepEqual(await evaluateHomesSearchMatches(counted, refreshInput(elsewhere.id)), { eligible: [], queuedAlerts: 0 });
    assert.equal(statements, 6, "two pages of three reads, however many homes are published");
  } finally { await db.close(); }
});

test("MV-05 a search refresh includes homes at the edges of a page", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000651", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000652", "Gwarinpa", 4_000_000_00, true, "rent_only");
    await copyListings(db, listing.id, "edge-", 1000, `'{"area_label":"Wuse, Abuja","latitude":9.3,"longitude":7.9}'::jsonb`);
    await db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = $1", [listing.id]);
    const ids = (await db.query<{ id: string }>("SELECT id FROM homes_listings WHERE status = 'published' ORDER BY id")).map((row) => row.id);
    assert.equal(ids.length, 1000);
    const edges = [ids[0]!, ids[499]!, ids[500]!, ids[999]!];
    await db.execute("UPDATE homes_listings SET area_label = 'Gwarinpa, Abuja', latitude = 9.0765, longitude = 7.3986 WHERE id = ANY($1::text[])", [edges]);
    const refreshed = async (sourceEventId: string) => (await evaluateHomesSearchMatches(db, refreshInput(search.id, sourceEventId))).eligible.map((match) => match.listingId);
    assert.deepEqual(await refreshed("two-full-pages"), edges);
    await db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = ANY($1::text[])", [ids.slice(500)]);
    assert.deepEqual(await refreshed("one-full-page"), edges.slice(0, 2));
  } finally { await db.close(); }
});

test("MV-05 a search refresh leaves earlier matches alone when their home no longer qualifies", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000611", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000612", "Gwarinpa", 4_000_000_00, true, "rent_only");
    assert.equal((await evaluateHomesSearchMatches(db, refreshInput(search.id))).queuedAlerts, 1);
    const rows = async () => [await db.query("SELECT * FROM homes_matches"), await db.query("SELECT * FROM homes_match_alerts"), await db.query("SELECT * FROM outbox_commands")];
    const before = await rows();
    for (const change of ["rent_minor_units = 900000000", "version = version + 1", "status = 'withdrawn'"]) {
      await db.execute(`UPDATE homes_listings SET ${change} WHERE id = $1`, [listing.id]);
      assert.deepEqual(await evaluateHomesSearchMatches(db, refreshInput(search.id, "later-refresh")), { eligible: [], queuedAlerts: 0 }, change);
      assert.deepEqual(await rows(), before, change);
    }
  } finally { await db.close(); }
});

test("MV-05 a search refresh rechecks homes and the search that change while it runs", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000621", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000622", "Gwarinpa", 4_000_000_00, true, "rent_only");
    await copyListings(db, listing.id, "home-", 5, "CASE WHEN g = 5 THEN '{\"rent_minor_units\":450000000}' ELSE '{}' END::jsonb");
    const refreshWhile = (sourceEventId: string, change: () => Promise<unknown>) => {
      let changed = false;
      return evaluateHomesSearchMatches(interceptDatabase(db, { query: async (sql, params) => {
        const rows = await db.query(sql, params);
        if (!changed && /FROM homes_listings /.test(sql) && rows.length > 1) { changed = true; await change(); }
        return rows as never;
      } }), refreshInput(search.id, sourceEventId));
    };
    const pause = await refreshWhile("paused-during", () => db.execute("UPDATE homes_search_subscriptions SET status = 'paused' WHERE id = $1", [search.id]));
    assert.deepEqual(pause, { eligible: [], queuedAlerts: 0 });
    assert.equal((await db.query("SELECT id FROM homes_matches")).length, 0);
    await db.execute("UPDATE homes_search_subscriptions SET status = 'active' WHERE id = $1", [search.id]);

    const edited = await refreshWhile("edited-during", async () => {
      await db.execute("UPDATE homes_listings SET status = 'withdrawn', version = version + 1 WHERE id = 'home-00001'");
      await db.execute("UPDATE homes_listings SET rent_minor_units = 450000000, version = version + 1 WHERE id = 'home-00002'");
      await db.execute("UPDATE homes_listings SET rent_minor_units = 340000000, version = version + 1 WHERE id = 'home-00003'");
      await db.execute("UPDATE homes_listings SET rent_minor_units = 350000000, version = version + 1 WHERE id = 'home-00005'");
    });
    assert.deepEqual(new Map(edited.eligible.map((match) => [match.listingId, [match.listingVersion - listing.version, match.annualTotalMinorUnits]])),
      new Map([["home-00003", [1, 340000000]], ["home-00004", [0, 350000000]], [listing.id, [0, 350000000]]]));
    assert.equal(edited.queuedAlerts, 3);
    // A home that starts to qualify after its page was read is found by the next refresh.
    const next = await evaluateHomesSearchMatches(db, refreshInput(search.id, "next-refresh"));
    assert.equal(next.queuedAlerts, 1);
    assert.ok(next.eligible.some((match) => match.listingId === "home-00005"));
  } finally { await db.close(); }
});

test("MV-05 overlapping and interrupted search refreshes alert once for each home", { timeout: 30_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const other = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const listing = await seedListing(db, "+2348000000631", "Gwarinpa, Abuja", 9.0765, 7.3986);
    await copyListings(db, listing.id, "home-", 11);
    const counts = (subscriptionId: string) => db.queryOne(`SELECT COUNT(DISTINCT m.id)::int AS matches, COUNT(DISTINCT m.listing_id)::int AS homes, COUNT(DISTINCT a.id)::int AS alerts,
        COUNT(DISTINCT o.id)::int AS commands, COUNT(DISTINCT e.id)::int AS events
      FROM homes_matches m LEFT JOIN homes_match_alerts a ON a.match_id = m.id LEFT JOIN outbox_commands o ON o.id = a.outbox_command_id
      LEFT JOIN homes_connection_events e ON e.subject_id = a.id WHERE m.subscription_id = $1`, [subscriptionId]);
    const once = { matches: 12, homes: 12, alerts: 12, commands: 12, events: 12 };

    const shared = await seedSearch(db, "+2348000000632", "Gwarinpa", 4_000_000_00, true);
    const both = await Promise.all([evaluateHomesSearchMatches(db, refreshInput(shared.id, "first")), evaluateHomesSearchMatches(other, refreshInput(shared.id, "second"))]);
    assert.deepEqual(both.map((result) => result.eligible.length), [12, 12]);
    assert.equal(both[0].queuedAlerts + both[1].queuedAlerts, 12);
    assert.deepEqual(await counts(shared.id), once);

    // The connection drops before the first write of the group, just after it, and just before the group is complete.
    // The refresh fails and leaves nothing half saved, in the app and in a WhatsApp turn, which owns its connection. The next one saves everything.
    let phone = 633;
    for (const cut of ["FOR KEY SHARE OF s", "INSERT INTO homes_matches", "INSERT INTO homes_connection_events"]) for (const turn of [false, true]) {
      const dropped = await seedSearch(db, `+2348000000${phone++}`, "Gwarinpa", 4_000_000_00, true);
      let written: number | undefined;
      const watched = (transaction: AppDatabase): AppDatabase => {
        const run = (method: "query" | "queryOne" | "execute") => async (sql: string, params?: unknown[]) => {
          const result = await transaction[method](sql, params);
          if (written === undefined && sql.includes(cut)) {
            const { pid, matches } = (await transaction.queryOne<{ pid: number; matches: number }>("SELECT pg_backend_pid() AS pid, COUNT(*)::int AS matches FROM homes_matches WHERE subscription_id = $1", [dropped.id]))!;
            written = matches;
            assert.equal((await other.queryOne<{ ended: boolean }>("SELECT pg_terminate_backend($1) AS ended", [pid]))?.ended, true);
          }
          return result as never;
        };
        return interceptDatabase(transaction, { query: run("query"), queryOne: run("queryOne"), execute: run("execute") });
      };
      const failing = interceptDatabase(db, { transaction: (action) => db.transaction((transaction) => action(watched(transaction))) });
      const refresh = () => evaluateHomesSearchMatches(failing, refreshInput(dropped.id, `dropped-${phone}`));
      await assert.rejects(turn ? db.withAdvisoryLock(`conversation:${phone}`, refresh) : refresh(), (error: Error) => error.name !== "AssertionError");
      assert.deepEqual(await counts(dropped.id), { matches: 0, homes: 0, alerts: 0, commands: 0, events: 0 }, cut);
      assert.equal((await evaluateHomesSearchMatches(db, refreshInput(dropped.id, `retried-${phone}`))).queuedAlerts, 12);
      assert.equal(written, cut.startsWith("FOR") ? 0 : 12, `${cut}: matches the lost connection could see`);
      assert.deepEqual(await counts(dropped.id), once, cut);
    }
  } finally { await other.close(); await db.close(); }
});

for (const failure of ["a deadlock", "a lost connection"] as const) test(`MV-05 ${failure} before the send delays the alerts of a refresh and loses none`, { timeout: 60_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000641", "Gwarinpa, Abuja", 9.0765, 7.3986);
    await copyListings(db, listing.id, "home-", 29);
    const search = await seedSearch(db, "+2348000000642", "Gwarinpa", 4_000_000_00, true);
    assert.equal((await evaluateHomesSearchMatches(db, refreshInput(search.id, "bulk"))).queuedAlerts, 30);
    context.mock.timers.setTime(Date.parse("2026-08-04T12:00:00.000Z"));

    const sends: string[] = [];
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
        sends.push(message.commandContext!.commandId);
        return { providerMessageId: `wamid.${sends.length}`, rawPayload: {} };
      } },
      paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
    });
    // Fails one numbered database call of a delivery. Each alert fails at the next call, until the failure comes after the send.
    let failAt = -1, calls = 0, failed = false;
    for (const method of ["query", "execute"] as const) {
      const run = db[method].bind(db) as (sql: string, params?: unknown[]) => Promise<never>;
      context.mock.method(db, method, async (sql: string, params?: unknown[]) => {
        if (calls++ === failAt) {
          failed = true;
          if (failure === "a deadlock") throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
          await run("SELECT pg_terminate_backend(pg_backend_pid())").catch(() => undefined);
        }
        return run(sql, params);
      });
    }
    const deliver = async (failingCall: number) => (await runDurableWorkerOnce(db, { ...handlers, async outbox(command) {
      calls = 0; failed = false; failAt = failingCall;
      try { return await handlers.outbox(command); } finally { failAt = -1; }
    } })).outbox;

    let call = 0, retried = 0, recordedAgain = 0;
    for (; ; call++) {
      const sent = sends.length;
      const first = await deliver(call);
      assert.ok(first, `call ${call}`);
      const cut = failed;
      if (cut && sends.length > sent) {
        // The provider has the message, so only its record is made again.
        assert.equal(first.status, "completed");
        assert.equal(first.providerReference, `wamid.${sends.length}`);
        recordedAgain++;
      }
      if (first.status !== "completed") {
        retried++;
        assert.ok(["retry", "pending"].includes(first.status), `call ${call}: ${first.status} ${first.errorMessage}`);
        assert.equal(sends.length, sent);
        let next = first;
        for (let retry = 0; retry < 3 && next.status !== "completed"; retry++) {
          context.mock.timers.setTime(Date.parse(next.nextAttemptAt));
          next = (await deliver(-1))!;
          assert.equal(next.id, first.id, "the order of the alerts stays");
        }
        assert.equal(next.status, "completed");
      }
      assert.deepEqual(sends.slice(sent), [first.id]);
      assert.deepEqual(await db.queryOne("SELECT status FROM homes_match_alerts WHERE outbox_command_id = $1", [first.id]), { status: "delivered" });
      if (!cut) break;
    }
    assert.ok(retried >= 14, `${retried} calls before the send were tried`);
    assert.ok(recordedAgain >= 2, `${recordedAgain} calls after the send were tried`);
  } finally { await db.close(); }
});

/** One search with several queued alerts. `answer` is what WhatsApp does with send n, from 1. Receipts arrive as signed webhooks. */
async function alertDelivery(context: TestContext, homes: number, answer: (n: number, message: WhatsAppOutboundMessage) => unknown, prepare?: () => unknown) {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const listing = await seedListing(db, "+2348000000661", "Gwarinpa, Abuja", 9.0765, 7.3986);
  await copyListings(db, listing.id, "home-", homes - 1);
  const search = await seedSearch(db, "+2348000000662", "Gwarinpa", 4_000_000_00, true);
  assert.equal((await evaluateHomesSearchMatches(db, refreshInput(search.id, "bulk"))).queuedAlerts, homes);
  context.mock.timers.setTime(Date.parse("2026-08-04T12:00:00.000Z"));
  const sends: WhatsAppOutboundMessage[] = [];
  const send = async (message: WhatsAppOutboundMessage) => {
    sends.push(message);
    await answer(sends.length, message);
    return { providerMessageId: `wamid.${sends.length}`, rawPayload: {} };
  };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, sendMessage: send, prepareMessageSend: async (message) => { await prepare?.(); return () => send(message); } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
  });
  const meta = createMetaWhatsAppProvider({ appSecret: "synthetic", accessToken: "synthetic", phoneNumberId: "phone-homes" });
  // A webhook is its own request, also when a test sends it from inside a send: it must not join that transaction.
  const receipt = AsyncLocalStorage.bind(async (message: WhatsAppOutboundMessage, id: string, status: string | readonly string[], change: { key?: string; phoneNumberId?: string; recipient?: string } = {}) => {
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: message.channelAddress!.businessAccountId, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: change.phoneNumberId ?? message.channelAddress!.phoneNumberId },
      statuses: [status].flat().map((one) => ({ id, status: one, timestamp: "1", recipient_id: change.recipient ?? message.toPhoneNumber.slice(1), biz_opaque_callback_data: change.key ?? message.commandContext!.statusCallbackData })) } }] }] });
    const signature = `sha256=${createHmac("sha256", "synthetic").update(rawBody).digest("hex")}`;
    assert.equal(await receiveWhatsAppCallback(db, { provider: meta, rawBody, signature, receiveApplicationStatuses: async () => false }), undefined);
  });
  return {
    db, sends, receipt, search,
    work: async (run: typeof handlers.outbox = handlers.outbox) => (await runDurableWorkerOnce(db, { ...handlers, outbox: run })).outbox, handlers,
    wait: (ms: number) => context.mock.timers.setTime(Date.now() + ms),
    alert: async (command: { id: string }) => (await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts WHERE outbox_command_id = $1", [command.id]))!.status,
    delivered: async () => (await db.query("SELECT 1 FROM homes_connection_events WHERE event_type = 'match_alert_delivered'")).length,
  };
}

test("MV-05 a match alert is not sent again when its worker or database is lost after the send, and its receipt settles it", async (context) => {
  const run = await alertDelivery(context, 3, () => undefined);
  const { db, sends, receipt, work, wait, alert } = run;
  try {
    // The worker ends right after WhatsApp took the message: nothing else is written.
    const claimed = (await claimNextOutboxCommand(db, "lost-worker"))!;
    const lost = interceptDatabase(db, { transaction: (action) => sends.length ? Promise.reject(new Error("Connection terminated unexpectedly")) : db.transaction((tx) => action(interceptDatabase(tx, {
      execute: (sql, params) => sends.length ? Promise.reject(new Error("Connection terminated unexpectedly")) : tx.execute(sql, params) }))) });
    const handlers = createRuntimeWorkerHandlers(lost, {
      whatsappProvider: { ...mockWhatsAppProvider, sendMessage(message) { sends.push(message); return { providerMessageId: "wamid.1", rawPayload: {} }; } },
      paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
    });
    await assert.rejects(handlers.outbox(claimed) as Promise<unknown>, AmbiguousProviderError);
    assert.equal((await getOutboxCommand(db, claimed.id)).status, "processing");

    wait(31_000);
    assert.deepEqual([(await work())!.status, sends.length], ["reconciling", 1]);
    wait(3_600_000);
    assert.deepEqual([(await work())!.status, (await work())!.status, await work(), sends.length], ["completed", "completed", undefined, 3], "the later alerts still go out");

    const [message] = sends;
    const key = message!.commandContext!.statusCallbackData!;
    for (const change of [{ recipient: "2348000000999" }, { phoneNumberId: "phone-other" }, { key: `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}` }]) {
      await receipt(message!, "wamid.1", "delivered", change);
      assert.equal((await getOutboxCommand(db, claimed.id)).status, "reconciling", JSON.stringify(change));
    }
    await receipt(message!, "wamid.1", "sent");
    await receipt(message!, "wamid.1", "delivered");
    const settled = await getOutboxCommand(db, claimed.id);
    assert.deepEqual([settled.status, settled.reconciliationStatus, settled.providerReference, await alert(settled), await run.delivered()], ["completed", "succeeded", "wamid.1", "delivered", 3]);

    assert.equal(await work(), undefined);
    assert.equal(new Set(sends.map((sent) => sent.commandContext!.commandId)).size, 3);
    assert.equal(sends.length, 3);
  } finally { await db.close(); }
});

test("MV-05 a receipt that is faster than WhatsApp's answer settles the match alert", async (context) => {
  const run = await alertDelivery(context, 3, async (n, message) => {
    if (n === 3) return;
    await run.receipt(message, `wamid.${n}`, n === 1 ? "delivered" : "failed");
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });
  try {
    const first = (await run.work())!;
    assert.deepEqual([first.status, first.providerReference, await run.alert(first)], ["completed", "wamid.1", "delivered"]);
    // WhatsApp took the second one and could not deliver it. That is known, so it does not hold up the third.
    const second = (await run.work())!;
    assert.deepEqual([second.status, second.reconciliationStatus, await run.alert(second)], ["dead_letter", "failed", "failed"]);
    assert.deepEqual([(await run.work())!.status, run.sends.length], ["completed", 3]);
  } finally { await run.db.close(); }
});

test("MV-05 a settled match alert closes its queue entry from the delivery record when the last write fails", async (context) => {
  const run = await alertDelivery(context, 2, () => undefined);
  try {
    let cut = true;
    const real = run.db.transaction.bind(run.db);
    context.mock.method(run.db, "transaction", ((action: (tx: AppDatabase) => Promise<unknown>, options: never) => real((tx) => action(interceptDatabase(tx, { execute: (sql, params) => {
      if (cut && sql.includes("SET status = 'completed'")) { cut = false; return Promise.reject(new Error("Connection terminated unexpectedly")); }
      return tx.execute(sql, params);
    } })), options)) as never);
    const first = (await run.work())!;
    assert.equal(cut, false);
    assert.deepEqual([first.status, first.reconciliationStatus, await run.alert(first), run.sends.length], ["completed", "succeeded", "delivered", 1]);
    assert.deepEqual([(await run.work())!.status, run.sends.length, await run.delivered()], ["completed", 2, 2]);
  } finally { await run.db.close(); }
});

test("MV-05 an error answer does not make WhatsApp send a match alert twice that its receipt says it took", async (context) => {
  for (const [status, when] of [[503, "before"], [503, "after"], [500, "before"], [429, "before"], [400, "before"], [429, "after"], [400, "after"], [429, "after, then the alerts are switched off"], [429, "while the next try is prepared"]] as const) {
    const run = await alertDelivery(context, 2, async (n, message) => {
      if (n > 1) return;
      if (when === "before") await run.receipt(message, "wamid.1", "sent");
      throw new ProviderResponseError(`Meta WhatsApp send failed with HTTP ${status}`, { error: { code: 131016 } }, status);
    }, () => when.startsWith("while") && run.sends.length === 1 ? run.receipt(run.sends[0]!, "wamid.1", "sent") : undefined);
    try {
      const first = (await run.work())!;
      if (when.startsWith("after")) await run.receipt(run.sends[0]!, "wamid.1", "sent");
      const off = when.endsWith("off");
      if (off) await updateHomesNotificationPreference(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, kind: "match_alert", enabled: false });
      const all = off ? 1 : 2;
      run.wait(61_000);
      for (let pass = 0; pass < 3; pass++) await run.work();
      // "sent" keeps it from going out again and lets the other home go out. Only "delivered" settles it.
      assert.deepEqual([(await getOutboxCommand(run.db, first.id)).status, await run.alert(first), run.sends.length, await run.delivered()], ["reconciling", "pending", all, all - 1], `${status} ${when}`);
      await run.receipt(run.sends[0]!, "wamid.1", "delivered");
      const settled = await getOutboxCommand(run.db, first.id);
      assert.deepEqual([settled.status, settled.providerReference, await run.alert(first), run.sends.length, await run.delivered()], ["completed", "wamid.1", "delivered", all, all], `${status} ${when}`);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a match alert that may have been sent never becomes an ordinary dead letter", async (context) => {
  const run = await alertDelivery(context, 1, () => { throw new Error("The worker ends here"); });
  const staff = { actorType: "admin", actorId: "staff" } as const;
  try {
    const claimed = (await claimNextOutboxCommand(run.db, "lost-worker"))!;
    await assert.rejects(Promise.resolve(run.handlers.outbox(claimed)), AmbiguousProviderError);
    const real = run.db.queryOne.bind(run.db);
    const unreadable = context.mock.method(run.db, "queryOne", (async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT 1 FROM homes_match_alerts")) throw new Error("Connection terminated unexpectedly");
      return await real(sql, params);
    }) as never);
    let last = claimed;
    // The last pass also fails to look for evidence. By then the entry is stored.
    for (let tries = 0; tries < 12 && last.status !== "reconciling"; tries++) { run.wait(120_000); await run.work().catch(() => undefined); last = await getOutboxCommand(run.db, claimed.id).catch(() => last); }
    unreadable.mock.restore();
    assert.deepEqual([last.status, last.attempts], ["reconciling", 2]);
    await assert.rejects(replayOutboxCommand(run.db, last.id, staff), /Resolve its outcome/);
    assert.equal(run.sends.length, 1);
  } finally { await run.db.close(); }
});

test("MV-05 after a justified replay only the new attempt decides about a match alert, unless the old one arrived", async (context) => {
  const staff = { actorType: "admin", actorId: "staff" } as const;
  for (const old of ["failed", "delivered before the replay", "delivered after the replay"] as const) {
    const run = await alertDelivery(context, 1, (n) => { if (n === 2) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); });
    try {
      // WhatsApp took the first attempt and Neo could not record it, so the entry keeps its message id.
      const real = run.db.transaction.bind(run.db);
      const cut = context.mock.method(run.db, "transaction", ((action: (tx: AppDatabase) => Promise<unknown>, options: never) => real((tx) => action(interceptDatabase(tx, { execute: (sql, params) =>
        sql.includes("homes_match_alerts SET status = 'delivered'") ? Promise.reject(new Error("Connection terminated unexpectedly")) : tx.execute(sql, params) })), options)) as never);
      await assert.rejects(run.work(), /Connection terminated/);
      cut.mock.restore();
      const first = await getOutboxCommand(run.db, run.sends[0]!.commandContext!.commandId);
      assert.deepEqual([first.status, first.providerReference], ["reconciling", "wamid.1"]);
      await run.receipt(run.sends[0]!, "wamid.1", "failed");
      if (old !== "failed") {
        if (old.endsWith("after the replay")) await replayOutboxCommand(run.db, first.id, staff);
        await run.receipt(run.sends[0]!, "wamid.1", "delivered");
        await run.work();
        assert.deepEqual([(await getOutboxCommand(run.db, first.id)).status, run.sends.length, await run.alert(first)], ["completed", 1, "delivered"], old);
        await assert.rejects(replayOutboxCommand(run.db, first.id, staff), /Only dead-letter/);
        continue;
      }
      await replayOutboxCommand(run.db, first.id, staff);
      const second = (await run.work())!;
      assert.deepEqual([second.status, second.providerReference, run.sends.length], ["reconciling", undefined, 2]);
      await run.receipt(run.sends[0]!, "wamid.1", "failed");
      assert.equal((await getOutboxCommand(run.db, first.id)).status, "reconciling");
      await run.receipt(run.sends[1]!, "wamid.2", "failed");
      const failed = await getOutboxCommand(run.db, first.id);
      assert.deepEqual([failed.status, failed.reconciliationStatus, await run.alert(first)], ["dead_letter", "failed", "failed"]);
      // Staff may still try once more, and that success counts.
      await replayOutboxCommand(run.db, first.id, staff);
      assert.deepEqual([(await run.work())!.status, run.sends.length, await run.alert(first), await run.delivered()], ["completed", 3, "delivered", 1]);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 settling and replaying a match alert keeps neither the number nor the message id in the audit trail", async (context) => {
  const run = await alertDelivery(context, 1, (n) => { if (n < 3) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); });
  const staff = { actorType: "admin", actorId: "staff" } as const;
  try {
    const first = (await run.work())!;
    await assert.rejects(resolveOutboxReconciliation(run.db, first.id, { outcome: "failed", providerReference: "wamid.1", actor: staff, note: "Checked" }), /cannot be replayed/);
    await run.receipt(run.sends[0]!, "wamid.1", "failed");
    await replayOutboxCommand(run.db, first.id, staff);
    await run.work();
    await run.receipt(run.sends[1]!, "wamid.2", "delivered");
    const rows = await run.db.query<{ action: string; snapshots: string }>("SELECT action, concat(before_snapshot, after_snapshot) AS snapshots FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id", [first.id]);
    assert.deepEqual(rows.map((row) => row.action).sort(), ["outbox.reconciliation_failed", "outbox.reconciliation_succeeded", "outbox.replayed"]);
    for (const { action, snapshots } of rows) { assert.doesNotMatch(snapshots, /8000000662|wamid/, action); assert.match(snapshots, /reconciliationStatus/, action); }
  } finally { await run.db.close(); }
});

test("MV-05 a match alert with an unknown outcome holds up only what depends on it", async (context) => {
  const run = await alertDelivery(context, 3, (n) => { if (n === 1) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); });
  try {
    const [first, second] = await run.db.query<{ id: string; match: string }>("SELECT id, canonical_payload_json::jsonb ->> 'matchId' AS match FROM outbox_commands ORDER BY ordering_sequence");
    assert.equal((await run.work())!.status, "reconciling");
    const waits = async (change: string, params: unknown[]) => {
      let claimed: unknown;
      await assert.rejects(run.db.transaction(async (tx) => { await tx.execute(change, params); claimed = (await claimNextOutboxCommand(tx, "worker"))?.id; throw new Error("undo"); }), /undo/);
      return claimed;
    };
    assert.equal(await waits("SELECT 1", []), second!.id, "another home");
    for (const [change, params] of [
      ["UPDATE homes_matches SET listing_id = (SELECT listing_id FROM homes_matches WHERE id = $1), listing_version = 2 WHERE id = $2", [first!.match, second!.match]],
      ["UPDATE outbox_commands SET tenant_id = 'neo' WHERE id = $1", [first!.id]],
      ["UPDATE outbox_commands SET domain = 'commerce' WHERE id = $1", [first!.id]],
      ["UPDATE outbox_commands SET command_type = 'whatsapp_send' WHERE id = $1", [first!.id]],
      ["UPDATE outbox_commands SET canonical_payload_json = '{}' WHERE id = $1", [first!.id]],
      ["UPDATE outbox_commands SET aggregate_type = 'homes_match' WHERE command_type = 'domain_notification'", []],
      ["UPDATE outbox_commands SET status = 'dead_letter', reconciliation_status = 'none' WHERE id = $1", [first!.id]],
      ["UPDATE outbox_commands SET status = 'retry', next_attempt_at = '2099-01-01T00:00:00.000Z' WHERE id = $1", [first!.id]],
    ] as const) assert.equal(await waits(change, [...params]), undefined, change);
    assert.deepEqual([(await run.work())!.status, (await run.work())!.status, await run.work(), run.sends.length], ["completed", "completed", undefined, 3]);
  } finally { await run.db.close(); }
});

test("MV-05 a refused match alert that its receipt reports as failed lets other homes go and stays as it was", async (context) => {
  const refused = () => new ProviderResponseError("Meta WhatsApp send failed with HTTP 400", {}, 400);
  for (const [name, answers, receipts, others] of [
    ["one receipt", [refused], [[1, "failed"]], 2],
    ["a late \"sent\"", [refused], [[1, "failed"], [1, "sent"]], 2],
    ["after a rate limit", [rateLimited, refused], [[2, "failed"]], 2],
    ["only the attempt before it failed", [rateLimited, refused], [[1, "failed"]], 0],
    ["no receipt", [refused], [], 0],
  ] as const) {
    const tries: WhatsAppOutboundMessage[] = [];
    let id = "";
    const run = await alertDelivery(context, 3, (_, message) => {
      if (message.commandContext!.commandId !== id) return;
      tries.push(message);
      const answer = answers[tries.length - 1];
      if (answer) throw answer();
    });
    try {
      id = (await run.db.queryOne<{ id: string }>("SELECT id FROM outbox_commands ORDER BY ordering_sequence LIMIT 1"))!.id;
      for (let attempt = 0; attempt < answers.length; attempt++) { await run.work(); run.wait(61_000); }
      const refusedAt = (await getOutboxCommand(run.db, id)).updatedAt;
      for (const [attempt, status] of receipts) { await run.receipt(tries[attempt - 1]!, `wamid.${attempt}`, status); run.wait(1_000); }
      for (let pass = 0; pass < 3; pass++) await run.work();
      assert.equal(run.sends.length - tries.length, others, `${name}: other homes`);
      // Staff and the operations scan see the refused alert as before, with the time at which it was refused.
      const entry = await getOutboxCommand(run.db, id);
      assert.deepEqual([entry.status, entry.reconciliationStatus, entry.updatedAt, await run.alert({ id })], ["dead_letter", "none", refusedAt, "pending"], name);
      await replayOutboxCommand(run.db, id, { actorType: "admin", actorId: "staff" });
      assert.deepEqual([(await run.work())!.id, tries.length, await run.alert({ id })], [id, answers.length + 1, "delivered"], name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

/** Five alerts of one search. WhatsApp refuses the first or leaves its outcome unknown. Then the owner changes that home, and the alert at place `newer` is about its new version. */
async function changedHome(context: TestContext, outcome: "refused" | "unknown", newer: number) {
  let id = "";
  const run = await alertDelivery(context, 5, (_, message) => {
    if (message.commandContext!.commandId === id) throw outcome === "refused" ? new ProviderResponseError("Meta WhatsApp send failed with HTTP 400", {}, 400) : timedOut();
  });
  const alerts = await run.db.query<{ id: string; match: string }>("SELECT id, canonical_payload_json::jsonb ->> 'matchId' AS match FROM outbox_commands ORDER BY ordering_sequence");
  id = alerts[0]!.id;
  assert.equal((await run.work())!.status, outcome === "refused" ? "dead_letter" : "reconciling");
  await run.db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = (SELECT listing_id FROM homes_matches WHERE id = $1)", [alerts[0]!.match]);
  await run.db.execute(`UPDATE homes_matches SET (listing_id, listing_version) = (SELECT l.id, l.version FROM homes_listings l JOIN homes_matches m ON m.listing_id = l.id WHERE m.id = $1)
    WHERE id = $2`, [alerts[0]!.match, alerts[newer]!.match]);
  if (outcome === "refused") await run.receipt(run.sends[0]!, "wamid.1", "failed");
  return { ...run, id, alerts, newer: alerts[newer]!.id };
}

test("MV-05 a newer version of a home waits for the refused or unknown alert about that home, and so do the alerts queued after it", { timeout: 60_000 }, async (context) => {
  const staff = { actorType: "admin", actorId: "staff" } as const;
  for (const outcome of ["refused", "unknown"] as const) for (const [newer, others] of [[1, 0], [2, 1], [4, 3]] as const) {
    const run = await changedHome(context, outcome, newer);
    const name = `${outcome}, newer version at place ${newer}`;
    try {
      for (let pass = 0; pass < 6; pass++) { await run.work(); run.wait(61_000); }
      const waiting = await getOutboxCommand(run.db, run.newer);
      assert.deepEqual([run.sends.length - 1, waiting.status, waiting.attempts], [others, "pending", 0], name);
      // The replay drops the refused old version. A signed failure resolves an unknown send.
      if (outcome === "refused") await replayOutboxCommand(run.db, run.id, staff);
      else await run.receipt(run.sends[0]!, "wamid.1", "failed");
      for (let pass = 0; pass < 6; pass++) await run.work();
      assert.deepEqual(run.sends.map((message) => message.commandContext!.commandId).sort(), run.alerts.map((alert) => alert.id).sort(), `${name}: every alert left once`);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 staff can send a match alert again only once its outcome is known", async (context) => {
  const run = await alertDelivery(context, 1, (n) => { if (n === 1) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); });
  const staff = { actorType: "admin", actorId: "staff" } as const;
  try {
    const unknown = (await run.work())!;
    assert.equal(unknown.status, "reconciling");
    await assert.rejects(replayOutboxCommand(run.db, unknown.id, staff), /Resolve its outcome/);
    await assert.rejects(resolveOutboxReconciliation(run.db, unknown.id, { outcome: "failed", actor: staff, note: "Not in the WhatsApp log" }), /cannot be replayed/);
    await run.receipt(run.sends[0]!, "wamid.1", "failed");
    await replayOutboxCommand(run.db, unknown.id, staff);
    assert.deepEqual([(await run.work())!.status, run.sends.length, await run.delivered()], ["completed", 2, 1]);
  } finally { await run.db.close(); }
});

/** Matches a second search of the same person, which fits the same homes. Returns how many alerts it queued. */
async function matchSecondSearch(db: AppDatabase): Promise<number> {
  const known = await db.queryOne<{ id: string }>("SELECT id FROM homes_search_subscriptions WHERE notification_consent_event_id = 'second-consent'");
  const { id } = known ?? await seedSearch(db, "+2348000000662", "Gwarinpa", 4_000_000_00, false, "legacy", "Two-bedroom flat", ":second");
  if (!known) await db.execute("UPDATE homes_search_subscriptions SET status='active',notification_consent=TRUE,notification_consent_at=$1,notification_consent_event_id='second-consent' WHERE id=$2", ["2026-08-03T11:01:00.000Z", id]);
  return (await evaluateHomesSearchMatches(db, { ...refreshInput(id, "second"), now: "2026-08-03T14:00:00.000Z" })).queuedAlerts;
}
const timedOut = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

test("MV-05 after a staff replay a second search does not send the same home while the replay may have arrived", async (context) => {
  for (const [queued, replay] of [["before", "times out"], ["before", "loses its worker"], ["before", "is refused, but its receipt comes"], ["after", "times out"], ["after", "loses its worker"]] as const) {
    const run = await alertDelivery(context, 1, (n) => { if (n > 2) return; throw n === 2 && replay.startsWith("is refused") ? new ProviderResponseError("Meta WhatsApp send failed with HTTP 429", {}, 429) : timedOut(); });
    const name = `queued ${queued}, replay ${replay}`;
    try {
      const { id } = (await run.work())!;
      await run.receipt(run.sends[0]!, "wamid.1", "failed");
      assert.equal(await run.alert({ id }), "failed");
      if (queued === "before") assert.equal(await matchSecondSearch(run.db), 1, name);
      await replayOutboxCommand(run.db, id, { actorType: "admin", actorId: "staff" });
      if (replay === "loses its worker") {
        await assert.rejects(Promise.resolve(run.handlers.outbox((await claimNextOutboxCommand(run.db, "lost-worker"))!)), AmbiguousProviderError);
        if (queued === "before") assert.deepEqual([await run.work(), run.sends.length], [undefined, 2], "the worker leaves the other alert unclaimed while this recipient is busy");
      } else await run.work();
      if (replay.startsWith("is refused")) await run.receipt(run.sends[1]!, "wamid.2", "sent");
      if (queued === "after") assert.equal(await matchSecondSearch(run.db), 0, name);
      for (let pass = 0; pass < 4; pass++) { await run.work(); run.wait(60_000); }
      await run.receipt(run.sends[1]!, "wamid.2", "delivered");
      assert.deepEqual([run.sends.length, (await getOutboxCommand(run.db, id)).status, await run.alert({ id }), await run.delivered()], [2, "completed", "delivered", 1], name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a second search sends the home when the replayed match alert did not arrive", async (context) => {
  for (const when of ["the replay is refused", "the refusal is not stored yet", "staff receive a failed receipt for the replay"] as const) {
    const run = await alertDelivery(context, 1, (n) => { if (n > 2) return; throw n === 2 && !when.startsWith("staff") ? new ProviderResponseError("Meta WhatsApp send failed with HTTP 400", {}, 400) : timedOut(); });
    const staff = { actorType: "admin", actorId: "staff" } as const;
    try {
      const { id } = (await run.work())!;
      await run.receipt(run.sends[0]!, "wamid.1", "failed");
      if (!when.startsWith("staff")) assert.equal(await matchSecondSearch(run.db), 1);
      await replayOutboxCommand(run.db, id, staff);
      if (when === "the refusal is not stored yet") {
        await run.work(async (command) => {
          try { return await run.handlers.outbox(command); } catch (error) {
            assert.equal(await run.work(), undefined, "another worker cannot claim a second alert for the same person during the send");
            throw error;
          }
        });
      } else await run.work();
      if (when.startsWith("staff")) {
        assert.equal(await matchSecondSearch(run.db), 0);
        await run.receipt(run.sends[1]!, "wamid.2", "failed");
        assert.equal(await matchSecondSearch(run.db), 1);
      }
      run.wait(60_000);
      assert.deepEqual([(await run.work())!.status, run.sends.length, (await getOutboxCommand(run.db, id)).status, await run.alert({ id }), await run.delivered()], ["completed", 3, "dead_letter", "failed", 1], when);
      // Sending the first one again now would be the second message about this home.
      await replayOutboxCommand(run.db, id, staff);
      assert.deepEqual([(await run.work())!.status, run.sends.length, await run.alert({ id })], ["completed", 3, "suppressed"], when);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 switching off a search does not let another search send a home that may have arrived", async (context) => {
  const run = await alertDelivery(context, 1, (n) => { if (n === 1) throw timedOut(); });
  try {
    const { id } = (await run.work())!;
    await setHomesSearchAlertConsent(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, searchId: run.search.id, consent: false, sourceEventId: "alerts-off" });
    assert.deepEqual([await run.alert({ id }), await matchSecondSearch(run.db)], ["suppressed", 0]);
    await run.receipt(run.sends[0]!, "wamid.1", "sent");
    assert.deepEqual([(await getOutboxCommand(run.db, id)).status, await matchSecondSearch(run.db), await run.work(), run.sends.length], ["reconciling", 0, undefined, 1]);
    await run.receipt(run.sends[0]!, "wamid.1", "delivered");
    assert.deepEqual([(await getOutboxCommand(run.db, id)).status, await matchSecondSearch(run.db), await run.work(), run.sends.length], ["completed", 0, undefined, 1]);
  } finally { await run.db.close(); }
});

test("MV-05 a home that arrived is not sent by another search when its search is switched off before the send is recorded", async (context) => {
  for (const second of ["matched afterwards", "already queued"] as const) {
    const run = await alertDelivery(context, 1, (n) => { if (n === 1 && second === "already queued") throw timedOut(); });
    try {
      let id = (await run.db.queryOne<{ id: string }>("SELECT id FROM outbox_commands"))!.id;
      if (second === "already queued") {
        id = (await run.work())!.id;
        await run.receipt(run.sends[0]!, "wamid.1", "failed");
        assert.equal(await matchSecondSearch(run.db), 1);
        await replayOutboxCommand(run.db, id, { actorType: "admin", actorId: "staff" });
      }
      // The first write of the delivery loses its connection. Before the second one the person switches the search off.
      const switchOff = AsyncLocalStorage.bind(() => second === "matched afterwards"
        ? setHomesSearchAlertConsent(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, searchId: run.search.id, consent: false, sourceEventId: "alerts-off" })
        : run.db.execute("UPDATE homes_match_alerts SET status='suppressed' WHERE outbox_command_id=$1", [id]));
      const real = run.db.transaction.bind(run.db);
      let writes = 0;
      const cut = context.mock.method(run.db, "transaction", ((action: (tx: AppDatabase) => Promise<unknown>, options: never) => real((tx) => action(interceptDatabase(tx, { execute: async (sql, params) => {
        if (sql.includes("homes_match_alerts SET status = 'delivered'")) {
          if (++writes === 1) throw new Error("Connection terminated unexpectedly");
          await switchOff();
        }
        return await tx.execute(sql, params);
      } })), options)) as never);
      const sent = (await run.work())!;
      cut.mock.restore();
      const sends = run.sends.length;
      assert.deepEqual([sent.id, sent.status, sent.providerReference, await run.alert({ id }), writes], [id, "completed", `wamid.${sends}`, "suppressed", 2], second);
      if (second === "matched afterwards") assert.equal(await matchSecondSearch(run.db), 0);
      await run.work();
      assert.equal(run.sends.length, sends, second);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
  // Switched off before anything left: the other search still sends it.
  const run = await alertDelivery(context, 1, () => undefined);
  try {
    await setHomesSearchAlertConsent(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, searchId: run.search.id, consent: false, sourceEventId: "alerts-off" });
    assert.deepEqual([(await run.work())!.status, run.sends.length, await matchSecondSearch(run.db)], ["completed", 0, 1]);
    assert.deepEqual([(await run.work())!.status, run.sends.length], ["completed", 1]);
  } finally { await run.db.close(); }
});

const rateLimited = () => new ProviderResponseError("Meta WhatsApp send failed with HTTP 429", { error: { code: 130429 } }, 429);

test("MV-05 after a rate limit a match alert waits a minute longer, and a receipt in that time settles it", async (context) => {
  for (const receipt of ["none", "after 59 seconds"] as const) {
    const run = await alertDelivery(context, 3, (n) => { if (n === 1) throw rateLimited(); });
    try {
      const first = (await run.work())!;
      const wait = Date.parse(first.nextAttemptAt) - Date.now();
      assert.equal(first.status, "retry");
      assert.ok(wait >= 60_500 && wait < 60_625, `waits ${wait} ms`);
      run.wait(59_000);
      if (receipt !== "none") await run.receipt(run.sends[0]!, "wamid.1", "sent");
      run.wait(wait - 59_001);
      assert.deepEqual([await run.work(), run.sends.length], [undefined, 1], "nothing leaves early");
      run.wait(1);
      for (let pass = 0; pass < 4; pass++) await run.work();
      if (receipt !== "none") await run.receipt(run.sends[0]!, "wamid.1", "delivered");
      // Each home once: the refused try counts as a send only here.
      assert.deepEqual([run.sends.length, (await getOutboxCommand(run.db, first.id)).status, await run.delivered()], [receipt === "none" ? 4 : 3, "completed", 3], receipt);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 match alerts get through a rate limit of five minutes, and nothing else waits longer", async (context) => {
  let end = Infinity;
  const run = await alertDelivery(context, 3, () => { if (end === Infinity) end = Date.now() + 300_000; if (Date.now() < end) throw rateLimited(); });
  try {
    const limited = (await run.work())!;
    for (let pass = 0; pass < 12; pass++) { run.wait(35_000); await run.work(); }
    assert.deepEqual([(await getOutboxCommand(run.db, limited.id)).status, await run.delivered()], ["completed", 3]);

    const waitOf = async (change: Partial<Parameters<typeof enqueueOutboxCommand>[1]>, error: Error) => {
      const { command } = await enqueueOutboxCommand(run.db, { tenantId: "neo-homes", domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
        aggregateType: "homes_subscription", aggregateId: `wait-${JSON.stringify(change)}-${error.message}`, payload: {}, idempotencyKey: `wait-${JSON.stringify(change)}-${error.message}`, orderingSequence: 0, provider: "meta", traceId: "wait", ...change });
      const claimed = (await claimNextOutboxCommand(run.db, "worker"))!;
      assert.equal(claimed.id, command.id);
      return Date.parse((await failOutboxCommand(run.db, claimed, error)).nextAttemptAt) - Date.now();
    };
    assert.ok(await waitOf({}, rateLimited()) >= 60_500);
    assert.ok(await waitOf({}, new TransientProviderError("Try again")) < 625, "another error of a match alert");
    assert.ok(await waitOf({ aggregateType: "homes_match" }, rateLimited()) < 625, "another Homes notification");
    assert.ok(await waitOf({ commandType: "whatsapp_send", aggregateType: "conversation" }, rateLimited()) < 625, "an ordinary WhatsApp message");
  } finally { await run.db.close(); }
});

test("MV-05 a second search does not send a home while the first alert waits after a rate limit", async (context) => {
  for (const [first, receipt] of [["replayed", true], ["replayed", false], ["switched off", true], ["switched off", false]] as const) {
    const limitedSend = first === "replayed" ? 2 : 1, name = `${first}, ${receipt ? "receipt" : "no receipt"}`;
    const run = await alertDelivery(context, 1, (n) => { if (n < limitedSend) throw timedOut(); if (n === limitedSend) throw rateLimited(); });
    try {
      let { id } = (await run.work())!;
      if (first === "replayed") {
        await run.receipt(run.sends[0]!, "wamid.1", "failed");
        await replayOutboxCommand(run.db, id, { actorType: "admin", actorId: "staff" });
        await run.work();
      } else await setHomesSearchAlertConsent(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, searchId: run.search.id, consent: false, sourceEventId: "alerts-off" });
      assert.equal(await matchSecondSearch(run.db), 1);
      const waiting = (await run.work())!;
      assert.deepEqual([waiting.status, waiting.attempts, waiting.nextAttemptAt, run.sends.length], ["pending", 0, (await getOutboxCommand(run.db, id)).nextAttemptAt, limitedSend], name);
      run.wait(30_000);
      if (receipt) await run.receipt(run.sends[limitedSend - 1]!, "wamid.limited", "sent");
      run.wait(31_000);
      for (let pass = 0; pass < 3; pass++) await run.work();
      assert.equal(run.sends.length, receipt ? limitedSend : limitedSend + 1, name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

/** Two attempts at one alert. The first is rate limited or explicitly refused. The second gets no usable answer; `during` runs before that. */
async function twoAttempts(context: TestContext, first: "rate limit" | "staff", during?: (receipt: (attempt: 1 | 2, status: string) => Promise<void>) => Promise<void>) {
  const run = await alertDelivery(context, 1, async (n) => {
    if (n === 1) throw first === "staff" ? new ProviderResponseError("Meta WhatsApp send failed with HTTP 400", {}, 400) : rateLimited();
    if (n === 2) { await during?.(receipt); throw timedOut(); }
  });
  const staff = { actorType: "admin", actorId: "staff" } as const;
  const receipt = (attempt: 1 | 2, status: string) => run.receipt(run.sends[attempt - 1]!, `wamid.${attempt}`, status);
  const { id } = (await run.work())!;
  return { ...run, id, receipt, replay: () => replayOutboxCommand(run.db, id, staff), state: async () => [(await getOutboxCommand(run.db, id)).status, await run.alert({ id })],
    second: async () => {
      if (first === "staff") { await replayOutboxCommand(run.db, id, staff); } else run.wait(61_000);
      await run.work();
      assert.equal(run.sends.length, 2);
    } };
}

test("MV-05 a match alert whose earlier attempt may arrive is not sent again because a later attempt failed", async (context) => {
  for (const first of ["rate limit", "staff"] as const) for (const order of ["failure first", "both during the send"] as const) for (const end of ["delivered", "failed"] as const) {
    const run = await twoAttempts(context, first, order === "failure first" ? undefined : async (receipt) => { await receipt(1, "sent"); await receipt(2, "failed"); });
    try {
      await run.second();
      if (order === "failure first") {
        await run.receipt(2, "failed");
        assert.deepEqual(await run.state(), ["dead_letter", "failed"]);
        await run.receipt(1, "sent");
      }
      // The first attempt can still arrive, so nobody sends the home again. It can also still fail, so it is not delivered yet.
      const name = `${first}, ${order}, then ${end}`;
      assert.deepEqual([...await run.state(), await run.delivered(), await matchSecondSearch(run.db)], ["dead_letter", "failed", 0, 0], name);
      await assert.rejects(run.replay(), /Resolve its outcome/, name);
      await run.receipt(1, end);
      if (end === "delivered") {
        assert.deepEqual([...await run.state(), (await getOutboxCommand(run.db, run.id)).providerReference, await run.delivered(), await matchSecondSearch(run.db)], ["completed", "delivered", "wamid.1", 1, 0], name);
        await assert.rejects(run.replay(), /Only dead-letter/, name);
        assert.deepEqual([await run.work(), run.sends.length], [undefined, 2], name);
      } else {
        if (first === "staff") await run.replay(); else assert.equal(await matchSecondSearch(run.db), 1, name);
        assert.deepEqual([(await run.work())!.status, run.sends.length, await run.delivered()], ["completed", 3, 1], name);
      }
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a match alert that WhatsApp took and then failed to deliver still goes out after a rate limit", async (context) => {
  for (const [receipts, sends] of [[["sent", "failed"], 2], [["failed", "sent"], 2], [["failed"], 2], [["sent"], 1], [["sent", "failed", "delivered"], 1], [["delivered", "failed"], 1]] as const) for (const other of [false, true]) {
    const run = await alertDelivery(context, 1, (n) => { if (n === 1) throw rateLimited(); });
    const name = `${receipts.join(", ")}${other ? ", with a second search" : ""}`;
    try {
      const { id, nextAttemptAt } = (await run.work())!;
      // The person's other search finds the same home. Its alert must neither go out as well nor replace the first one.
      if (other) { await setHomesSearchAlertConsent(run.db, { tenantId: "neo-homes", participantId: run.search.participantId, searchId: run.search.id, consent: false, sourceEventId: "alerts-off" }); assert.equal(await matchSecondSearch(run.db), 1, name); }
      for (const status of receipts) await run.receipt(run.sends[0]!, "wamid.1", status);
      const waiting = await getOutboxCommand(run.db, id);
      assert.deepEqual([waiting.status, waiting.nextAttemptAt], ["retry", nextAttemptAt], name);
      run.wait(Date.parse(nextAttemptAt) - Date.now() - 1);
      if (!other) assert.deepEqual([await run.work(), run.sends.length], [undefined, 1], `${name}: nothing leaves early`);
      run.wait(1);
      for (let pass = 0; pass < 3; pass++) await run.work();
      const held = receipts.at(-1) === "sent" && sends === 1;
      assert.deepEqual([run.sends.length, (await getOutboxCommand(run.db, id)).status], [sends, held ? "reconciling" : "completed"], name);
      if (!other) assert.deepEqual([await run.alert({ id }), await run.delivered()], held ? ["pending", 0] : ["delivered", 1], name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a failure of an earlier attempt is neither a delivery nor the failure of the one that is still unknown", async (context) => {
  for (const when of ["during the wait", "during the next send", "after the next send"] as const) {
    const fail = async (receipt: (attempt: 1 | 2, status: string) => Promise<void>) => { if (when !== "after the next send") await receipt(1, "sent"); await receipt(1, "failed"); };
    const run = await twoAttempts(context, "rate limit", when === "during the next send" ? fail : undefined);
    try {
      if (when === "during the wait") await fail(run.receipt);
      await run.second();
      if (when === "after the next send") await fail(run.receipt);
      // The receipts of one attempt can arrive in the wrong order.
      await run.receipt(1, "sent");
      assert.deepEqual([...await run.state(), await matchSecondSearch(run.db)], ["reconciling", "pending", 0], when);
      await assert.rejects(run.replay(), /Resolve its outcome/, when);
      await run.receipt(2, "sent");
      await run.receipt(2, "delivered");
      assert.deepEqual([...await run.state(), (await getOutboxCommand(run.db, run.id)).providerReference, await run.delivered(), run.sends.length], ["completed", "delivered", "wamid.2", 1, 2], when);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
  // Both attempts failed: nothing arrived, so staff can send the alert again, or another search does.
  for (const again of ["second search", "staff replay"] as const) for (const when of ["during the wait", "during the next send"] as const) {
    const run = await twoAttempts(context, "rate limit", when === "during the wait" ? undefined : async (receipt) => { await receipt(1, "sent"); await receipt(1, "failed"); await receipt(2, "sent"); await receipt(2, "failed"); });
    try {
      if (when === "during the wait") await run.receipt(1, "failed");
      await run.second();
      if (when === "during the wait") await run.receipt(2, "failed");
      // Too late: this attempt has failed already, so it must not hold the alert back.
      await run.receipt(1, "sent");
      assert.deepEqual([...await run.state(), await run.delivered()], ["dead_letter", "failed", 0], again);
      if (again === "second search") assert.equal(await matchSecondSearch(run.db), 1); else await run.replay();
      assert.deepEqual([(await run.work())!.status, run.sends.length, await run.delivered()], ["completed", 3, 1], again);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a match alert that WhatsApp only has is held, and its later receipt decides", async (context) => {
  const refused = () => new ProviderResponseError("Meta WhatsApp send failed with HTTP 400", {}, 400);
  for (const answer of ["time-out", "refused"] as const) for (const webhook of ["one", "two"] as const) for (const end of ["failed", "delivered"] as const) for (const again of end === "failed" ? ["staff replay", "second search"] as const : ["nobody"] as const) {
    const run = await alertDelivery(context, 2, (n) => { if (n === 1) throw answer === "refused" ? refused() : timedOut(); });
    const staff = { actorType: "admin", actorId: "staff" } as const;
    const name = `${answer}, ${webhook} webhook, ${end}, ${again}`;
    try {
      const { id } = (await run.work())!;
      const first = () => run.sends[0]!;
      const state = async () => [(await getOutboxCommand(run.db, id)).status, await run.alert({ id })];
      if (webhook === "two") {
        await run.receipt(first(), "wamid.1", "sent");
        assert.deepEqual([...await state(), await run.delivered()], ["reconciling", "pending", 0], name);
        await assert.rejects(replayOutboxCommand(run.db, id, staff), /Resolve its outcome/, name);
        // The alert about the other home does not wait for the outcome, and no other search sends this one.
        assert.deepEqual([(await run.work())!.status, run.sends.length, await matchSecondSearch(run.db)], ["completed", 2, 0], name);
        await run.receipt(first(), "wamid.1", end);
      } else {
        await run.receipt(first(), "wamid.1", ["sent", end]);
        assert.deepEqual([(await run.work())!.status, run.sends.length], ["completed", 2], name);
      }
      const sends = run.sends.length;
      if (end === "delivered") {
        // Nothing overrides a confirmed delivery.
        await run.receipt(first(), "wamid.1", ["failed", "sent"]);
        assert.deepEqual([...await state(), await run.delivered(), await matchSecondSearch(run.db), await run.work(), run.sends.length], ["completed", "delivered", 2, 0, undefined, 2], name);
        continue;
      }
      assert.deepEqual([...await state(), await run.delivered()], ["dead_letter", "failed", 1], name);
      if (again === "staff replay") await replayOutboxCommand(run.db, id, staff);
      else assert.equal(await matchSecondSearch(run.db), 1, name);
      assert.deepEqual([(await run.work())!.status, run.sends.length], ["completed", sends + 1], name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a match alert that failed right after a rate limit goes out at the planned time, also when its first receipt came before the answer", async (context) => {
  for (const [later, last] of [["failed", false], ["delivered", false], ["none", false], ["failed", true]] as const) {
    const run = await alertDelivery(context, 1, async (n, message) => { if (n === 1) { await run.receipt(message, "wamid.1", "sent"); throw rateLimited(); } });
    const name = `${later}${last ? ", last try" : ""}`;
    try {
      if (last) await run.db.execute("UPDATE outbox_commands SET attempts = max_attempts - 1");
      const first = (await run.work())!;
      if (last) {
        // No try is left, so nothing is planned. The outcome is open until the receipt.
        assert.equal(first.status, "reconciling", name);
        await run.receipt(run.sends[0]!, "wamid.1", later);
        assert.deepEqual([(await getOutboxCommand(run.db, first.id)).status, await run.alert(first), run.sends.length], ["dead_letter", "failed", 1], name);
        continue;
      }
      const wait = Date.parse(first.nextAttemptAt) - Date.now();
      assert.equal(first.status, "retry", name);
      assert.ok(wait >= 60_500 && wait < 60_625, `${name}: waits ${wait} ms`);
      assert.equal(await matchSecondSearch(run.db), 0, name);
      if (later !== "none") await run.receipt(run.sends[0]!, "wamid.1", later);
      run.wait(wait - 1);
      assert.deepEqual([await run.work(), run.sends.length], [undefined, 1], `${name}: nothing leaves early`);
      run.wait(1);
      for (let pass = 0; pass < 3; pass++) await run.work();
      assert.deepEqual([run.sends.length, (await getOutboxCommand(run.db, first.id)).status, await run.alert(first), await run.delivered()],
        { failed: [2, "completed", "delivered", 1], delivered: [1, "completed", "delivered", 1], none: [1, "reconciling", "pending", 0] }[later], name);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a receipt after an erasure neither settles nor stores anything about a match alert that WhatsApp only had", async (context) => {
  for (const status of ["failed", "delivered"] as const) {
    const run = await alertDelivery(context, 1, () => { throw timedOut(); });
    try {
      const { id } = (await run.work())!;
      await run.receipt(run.sends[0]!, "wamid.1", "sent");
      const participantId = run.search.participantId;
      const authority = await homesErasureAuthority(run.db, "neo-homes", participantId);
      await deleteHomesParticipantData(run.db, { tenantId: "neo-homes", participantId, actorId: "privacy", sourceEventId: "erase", traceId: "erase", authority } as never);
      const row = () => run.db.queryOne("SELECT status, response_json, provider_reference, canonical_payload_json, updated_at FROM outbox_commands WHERE id = $1", [id]);
      const erased = await row() as { response_json: string | null; canonical_payload_json: string };
      assert.deepEqual([erased.response_json, erased.canonical_payload_json], [null, "{}"]);
      await run.receipt(run.sends[0]!, "wamid.1", status);
      assert.deepEqual([await row(), await run.delivered(), await run.work(), run.sends.length], [erased, 0, undefined, 1], status);
    } finally { await run.db.close(); context.mock.timers.reset(); }
  }
});

test("MV-05 a match alert that is stopped before it leaves is not taken for sent", async (context) => {
  const run = await alertDelivery(context, 1, () => undefined, () => { throw new Error("Provider capability messaging/meta is disabled."); });
  try {
    const stopped = (await run.work())!;
    assert.deepEqual([stopped.status, stopped.response, run.sends.length], ["dead_letter", undefined, 0]);
  } finally { await run.db.close(); }
});

test("MV-05 a worker that wakes after another one took over neither sends the match alert nor touches the claim", async (context) => {
  const run = await alertDelivery(context, 1, () => undefined);
  try {
    const stale = (await claimNextOutboxCommand(run.db, "worker"))!;
    run.wait(31_000);
    const current = (await claimNextOutboxCommand(run.db, "worker"))!;
    assert.equal(current.id, stale.id);
    let failure: unknown;
    assert.equal(await run.work(async () => undefined), undefined, "nothing is free to claim");
    await assert.rejects(Promise.resolve(run.handlers.outbox(stale)), (error) => { failure = error; return true; });
    assert.match(String(failure), /not processing/);
    assert.equal(run.sends.length, 0);
    await run.handlers.outbox(current);
    assert.equal(run.sends.length, 1);
  } finally { await run.db.close(); }
});

test("MV-05 a match alert the provider may have accepted is reconciled and never sent twice", { timeout: 60_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000651", "Gwarinpa, Abuja", 9.0765, 7.3986);
    let phone = 652;
    for (const [error, status, sends] of [
      [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "reconciling", 1],
      [Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), "reconciling", 1],
      [new TypeError("terminated"), "reconciling", 1],
      // These say that nothing was sent.
      [new TransientProviderError("Try again"), "retry", 2],
      [new ProviderResponseError("Slow down, HTTP 429", "<html></html>", 429), "retry", 2],
      [new ProviderResponseError("The recipient is not connected", {}, 400), "dead_letter", 1],
      [new StagingWhatsAppDispatchError(), "dead_letter", 1],
      // After a server error WhatsApp may still have it. Meta's error code does not prove the opposite.
      [new ProviderResponseError("Overloaded", { error: { code: 131016 } }, 503), "reconciling", 1],
      [new ProviderResponseError("Something went wrong", { error: { code: 131000 } }, 500), "reconciling", 1],
      [new ProviderResponseError("Bad gateway", "<html></html>", 502), "reconciling", 1],
      [new ProviderResponseError("Service unavailable", {}, 503), "reconciling", 1],
      [new ProviderResponseError("Request timeout", {}, 408), "reconciling", 1],
    ] as const) {
      const search = await seedSearch(db, `+2348000000${phone++}`, "Gwarinpa", 4_000_000_00, true);
      assert.equal((await evaluateHomesListingMatches(db, { ...refreshInput(search.id, error.message), listingId: listing.id })).queuedAlerts, 1);
      context.mock.timers.setTime(Date.now() + 86_400_000);
      const accepted: string[] = [];
      const handlers = createRuntimeWorkerHandlers(db, {
        whatsappProvider: { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
          accepted.push(message.commandContext!.commandId);
          if (accepted.length === 1) throw error;
          return { providerMessageId: `wamid.${error.message}`, rawPayload: {} };
        } },
        paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
        conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
        logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesMatchingEnabled: true,
      });
      assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, status, error.message);
      for (let hour = 0; hour < 2; hour++) { context.mock.timers.setTime(Date.now() + 3_600_000); await runDurableWorkerOnce(db, handlers); }
      assert.equal(accepted.length, sends, error.message);
    }
  } finally { await db.close(); }
});

test("MV-05 resuming a search on WhatsApp matches homes that are already published", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000641", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const phone = "+2348000000642";
    const search = await seedSearch(db, phone, "Gwarinpa", 4_000_000_00, true);
    const scope = { tenantId: "neo-homes", actorId: phone, participantId: search.participantId, subscriptionId: search.id, conversationIdentity: `homes-primary:${phone}` };
    const pause = await stageHomesSearchAction(db, { ...scope, action: "pause_search", expectedVersion: search.version, sourceEventId: "pause-review", traceId: "pause-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    const paused = await confirmHomesSearchAction(db, { ...scope, action: "pause_search", token: pause.token, confirmationEventId: "pause", traceId: "pause" });
    const resume = await stageHomesSearchAction(db, { ...scope, action: "resume_search", expectedVersion: paused.version, sourceEventId: "resume-review", traceId: "resume-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    const resumed = await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: scope.conversationIdentity, routeId: "homes-primary", sourceEventId: "resume", traceId: "resume",
      event: { eventId: "resume", providerMessageId: "resume", fromPhoneNumber: phone, messageType: "interactive", body: resume.token, rawPayload: {},
        channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" } },
      provider: mockWhatsAppProvider, now: "2026-08-03T12:05:00.000Z",
    });
    assert.equal(resumed.outcome, "homes_search_active");
    assert.deepEqual((await refreshEffects(db, search.id)).map((row) => [row.listing_id, row.alert, row.priority, (row.payload as { toPhoneNumber: string }).toPhoneNumber]), [[listing.id, "pending", 100, phone]]);
  } finally { await db.close(); }
});

/** Rows as a finished refresh leaves them: every published home matched to the search, and its alert sent. */
async function seedKnownMatches(db: AppDatabase, subscriptionId: string, alerts = true) {
  await db.execute(`INSERT INTO homes_matches (id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, lister_participant_id, status, eligibility_digest, reason_json, annual_total_minor_units, created_at, updated_at)
    SELECT 'known:' || l.id || ':' || s.id, l.tenant_id, l.id, l.version, s.id, s.version, s.participant_id, l.owner_participant_id, 'eligible', 'digest', '["area"]', l.rent_minor_units, '2026-08-03T11:30:00.000Z', '2026-08-03T11:30:00.000Z'
    FROM homes_listings l JOIN homes_search_subscriptions s ON s.id = $1 WHERE l.tenant_id = s.tenant_id AND l.status = 'published'`, [subscriptionId]);
  if (alerts) await db.execute(`INSERT INTO homes_match_alerts (id, tenant_id, match_id, recipient_participant_id, route_id, conversation_identity, eligibility_digest, status, idempotency_key, outbox_command_id, created_at, updated_at)
    SELECT 'alert:' || id, tenant_id, id, seeker_participant_id, 'homes-primary', 'conversation', eligibility_digest, 'delivered', 'homes-match-alert:' || id || ':digest', 'command:' || id, created_at, updated_at FROM homes_matches WHERE subscription_id = $1`, [subscriptionId]);
}

/** Counts database calls, notes the homes that are read again to be checked, alone or in a group, and can change rows after a page was read. */
function watchRefresh(db: AppDatabase, during?: () => Promise<unknown>) {
  const seen = { calls: 0, checked: [] as string[], groups: 0 };
  let waiting = during;
  return { seen, db: interceptDatabase(db, {
    query: async (sql, params) => {
      seen.calls += 1;
      if (/^SELECT \* FROM homes_listings .* id = ANY/.test(sql)) { seen.groups += 1; seen.checked.push(...params![2] as string[]); }
      const rows = await db.query(sql, params);
      if (waiting && sql.includes("FROM homes_listing_fees")) { const change = waiting; waiting = undefined; await change(); }
      return rows as never;
    },
    queryOne: (sql, params) => { seen.calls += 1; if (sql.startsWith("SELECT * FROM homes_listings WHERE id = $1")) seen.checked.push(String(params![0])); return db.queryOne(sql, params) as never; },
    execute: (sql, params) => { seen.calls += 1; return db.execute(sql, params); },
    withAdvisoryLock: (key, action) => { seen.calls += 2; return db.withAdvisoryLock(key, action); },
  }) };
}

/** Every row a refresh can write, plus its answer. Ids made during the run differ each time, so they all read "new". */
async function refreshOutcome(tx: AppDatabase, run: () => Promise<{ eligible: unknown[]; queuedAlerts: number }>) {
  const rows = async () => (await tx.query<{ row: string }>(["homes_matches", "homes_match_alerts", "outbox_commands", "homes_connection_events"]
    .map((table) => `SELECT '${table}' || to_jsonb(t)::text AS row FROM ${table} t`).join(" UNION ALL "))).map(({ row }) => row);
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const before = new Set([...(await rows()), ...(await tx.query<{ id: string }>("SELECT id FROM homes_participants UNION SELECT id FROM homes_search_subscriptions UNION SELECT id FROM homes_listings")).map(({ id }) => id)].join(" ").match(uuid));
  const steady = (text: string) => text.replace(uuid, (id) => before.has(id) ? id : "new");
  const result = await run();
  return { eligible: result.eligible.map((match) => steady(JSON.stringify(match))), queuedAlerts: result.queuedAlerts, rows: (await rows()).map(steady).sort() };
}

async function eachHomeOnItsOwn(tx: AppDatabase, input: ReturnType<typeof refreshInput>) {
  const result = { eligible: [] as Awaited<ReturnType<typeof evaluateHomesListingMatches>>["eligible"], queuedAlerts: 0 };
  for (const { id } of await tx.query<{ id: string }>("SELECT id FROM homes_listings WHERE tenant_id = 'neo-homes' ORDER BY id")) {
    const one = await evaluateHomesListingMatches(tx, { ...input, listingId: id });
    result.eligible.push(...one.eligible); result.queuedAlerts += one.queuedAlerts;
  }
  return result;
}

async function rolledBack<T>(db: AppDatabase, run: (tx: AppDatabase) => Promise<T>): Promise<T> {
  const undo = new Error("roll back");
  let seen: { value: T } | undefined;
  await db.transaction(async (tx) => { seen = { value: await run(tx) }; throw undo; }).catch((error) => { if (error !== undo) throw error; });
  return seen!.value;
}

test("MV-05 a search with a travel limit checks its homes one by one", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000656", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000657", "Gwarinpa", 4_000_000_00, true);
    await copyListings(db, listing.id, "home-", 2);
    const together = watchRefresh(db);
    assert.equal((await rolledBack(db, () => evaluateHomesSearchMatches(together.db, refreshInput(search.id)))).queuedAlerts, 3);
    assert.equal(together.seen.groups, 1);
    await db.execute("UPDATE homes_search_subscriptions SET desired_travel_minutes = 30, travel_mode = 'driving' WHERE id = $1", [search.id]);
    await db.execute(`INSERT INTO homes_travel_evidence (id, tenant_id, listing_id, subscription_id, evidence_type, provider, travel_mode, duration_minutes, observed_at, fresh_until, provider_reference_hash, created_at)
      SELECT 'travel-' || id, tenant_id, id, $1, 'provider_route_time', 'stub', 'driving', 20, '2026-08-03T12:50:00.000Z', '2026-08-03T14:00:00.000Z', id, '2026-08-03T12:50:00.000Z' FROM homes_listings`, [search.id]);
    const limited = watchRefresh(db);
    assert.equal((await evaluateHomesSearchMatches(limited.db, refreshInput(search.id))).queuedAlerts, 3);
    assert.deepEqual([limited.seen.groups, limited.seen.checked.length], [0, 3]);
  } finally { await db.close(); }
});

test("MV-05 a repeated search refresh reads known matches by page and only checks new homes", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const other = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const listing = await seedListing(db, "+2348000000661", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000662", "Gwarinpa", 4_000_000_00, true);
    await copyListings(db, listing.id, "home-", 599);
    await seedKnownMatches(db, search.id);
    const ids = async () => (await db.query<{ id: string }>("SELECT id FROM homes_listings ORDER BY id")).map((row) => row.id);
    const rows = async () => [await db.query("SELECT * FROM homes_matches ORDER BY id"), await db.query("SELECT * FROM homes_match_alerts ORDER BY id"), await db.query("SELECT * FROM outbox_commands"), await db.query("SELECT * FROM homes_connection_events")];

    const before = await rows();
    const again = watchRefresh(db);
    const result = await evaluateHomesSearchMatches(again.db, refreshInput(search.id));
    assert.deepEqual(result.eligible.map((match) => match.listingId), await ids());
    assert.equal(result.queuedAlerts, 0);
    assert.equal(again.seen.calls, 8, "two pages of four reads, however many homes are matched");
    assert.deepEqual(await rows(), before);

    // New homes are found between known ones, once, also when two refreshes run together.
    await copyListings(db, listing.id, "home-00300-", 3);
    const fresh = ["home-00300-00001", "home-00300-00002", "home-00300-00003"];
    const watched = [watchRefresh(db), watchRefresh(other)];
    const both = await Promise.all(watched.map((one, index) => evaluateHomesSearchMatches(one.db, refreshInput(search.id, `together-${index}`))));
    for (const one of both) assert.deepEqual(one.eligible.map((match) => match.listingId), await ids());
    for (const one of watched) assert.ok(one.seen.checked.every((id) => fresh.includes(id)), String(one.seen.checked));
    assert.equal(both[0]!.queuedAlerts + both[1]!.queuedAlerts, 3);
    assert.deepEqual((await db.query("SELECT m.listing_id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE a.status = 'pending' ORDER BY 1")).map((row) => row.listing_id), fresh);
  } finally { await other.close(); await db.close(); }
});

test("MV-05 a search refresh takes a known match as it is only when checking its home would write nothing", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000671", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000672", "Gwarinpa", 4_000_000_00, true);
    await copyListings(db, listing.id, "home-", 3);
    await seedKnownMatches(db, search.id);
    await db.execute(`INSERT INTO homes_search_subscriptions SELECT (jsonb_populate_record(s, '{"id":"second-search","source_event_id":"second-search"}')).* FROM homes_search_subscriptions s WHERE id = $1`, [search.id]);
    await seedKnownMatches(db, "second-search", false);
    const home = "home-00002", match = `known:${home}:${search.id}`;
    const setMatch = (change: string) => `UPDATE homes_matches SET ${change} WHERE id = '${match}'`;
    const setAlert = (change: string) => `UPDATE homes_match_alerts SET ${change} WHERE match_id = '${match}'`;
    const setHome = (change: string) => `UPDATE homes_listings SET ${change} WHERE id = '${home}'`;
    const setSearch = (change: string) => `UPDATE homes_search_subscriptions SET ${change} WHERE id = '${search.id}'`;
    const noConsent = "notification_consent = FALSE, notification_consent_at = NULL, notification_consent_event_id = NULL";
    // An alert for an earlier version of the home says nothing about the present one.
    const earlierVersion = `WITH earlier AS (INSERT INTO homes_matches SELECT (jsonb_populate_record(m, '{"id":"earlier","listing_version":1}')).* FROM homes_matches m WHERE id = '${match}' RETURNING id)
      UPDATE homes_match_alerts SET match_id = 'earlier', idempotency_key = 'earlier' FROM earlier WHERE match_id = '${match}'`;
    const cases: [label: string, change: string | undefined, when: "before" | "during", checked: boolean, alerts: number, matched: number][] = [
      ["nothing changed", undefined, "before", false, 0, 4],
      ["alert waits to be sent", setAlert("status = 'pending'"), "before", false, 0, 4],
      ["alert result is unclear", setAlert("status = 'reconciling'"), "before", false, 0, 4],
      ["interested", setMatch("status = 'interested'"), "before", false, 0, 4],
      ["introduced", setMatch("status = 'introduced'"), "before", false, 0, 4],
      ["alerted by another search", setAlert(`match_id = 'known:${home}:second-search', idempotency_key = 'second'`), "before", false, 0, 4],
      ["match missing", `WITH gone AS (DELETE FROM homes_match_alerts WHERE match_id = '${match}') DELETE FROM homes_matches WHERE id = '${match}'`, "before", true, 1, 4],
      ["declined", setMatch("status = 'declined'"), "before", true, 0, 4],
      ["stale", setMatch("status = 'stale'"), "before", true, 0, 4],
      ["expired", setMatch("status = 'expired'"), "before", true, 0, 4],
      ["alert missing", `DELETE FROM homes_match_alerts WHERE match_id = '${match}'`, "before", true, 1, 4],
      ["alert cut off before its message", setAlert("status = 'pending', outbox_command_id = NULL"), "before", true, 0, 4],
      ["alert failed", setAlert("status = 'failed'"), "before", true, 0, 4],
      ["alert suppressed for earlier facts", setAlert("status = 'suppressed', idempotency_key = 'earlier', eligibility_digest = 'earlier'"), "before", true, 1, 4],
      ["alert of another person", setAlert(`recipient_participant_id = '${listing.ownerParticipantId}', idempotency_key = 'other'`), "before", true, 1, 4],
      ["alert for an earlier version of the home", earlierVersion, "before", true, 1, 4],
      ["home edited", setHome("version = version + 1"), "before", true, 1, 4],
      ["search edited", setSearch("version = version + 1"), "before", true, 0, 4],
      ["home edited meanwhile", setHome("version = version + 1"), "during", true, 1, 4],
      ["home withdrawn meanwhile", setHome("status = 'withdrawn'"), "during", true, 0, 3],
      ["search edited meanwhile", setSearch("version = version + 1"), "during", true, 0, 4],
      // The search is read again first, so its homes need no check any more.
      ["search paused meanwhile", setSearch("status = 'paused'"), "during", false, 0, 0],
      ["alerts stopped for the search meanwhile", setSearch(noConsent), "during", false, 0, 0],
      ["alert suppressed meanwhile", setAlert("status = 'suppressed'"), "during", true, 0, 4],
      ["alert sent meanwhile", setAlert("status = 'delivered', updated_at = '2026-08-03T13:00:00.000Z'"), "during", false, 0, 4],
    ];
    for (const [label, change, when, checked, alerts, matched] of cases) {
      const apply = async (tx: AppDatabase) => { if (change) assert.ok((await tx.execute(change)).changes > 0, label); };
      const input = refreshInput(search.id);
      const reference = await rolledBack(db, async (tx) => { await apply(tx); return refreshOutcome(tx, () => eachHomeOnItsOwn(tx, input)); });
      const refreshed = await rolledBack(db, async (tx) => {
        if (when === "before") await apply(tx);
        const watched = watchRefresh(tx, when === "during" ? () => apply(tx) : undefined);
        const outcome = await refreshOutcome(tx, () => evaluateHomesSearchMatches(watched.db, input));
        assert.equal(watched.seen.checked.includes(home), checked, `${label}: checked on its own`);
        return outcome;
      });
      assert.deepEqual(refreshed, reference, label);
      assert.deepEqual([refreshed.queuedAlerts, refreshed.eligible.length], [alerts, matched], label);
    }
  } finally { await db.close(); }
});

test("MV-05 a search refresh writes and answers the same as checking every home, for mixed matches and alerts", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000681", "Gwarinpa, Abuja", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000682", "Gwarinpa", 4_000_000_00, true);
    const stranger = await seedSearch(db, "+2348000000683", "Gwarinpa", 4_000_000_00, true);
    await db.execute(`INSERT INTO homes_search_subscriptions SELECT (jsonb_populate_record(s, '{"id":"second-search","source_event_id":"second-search"}')).* FROM homes_search_subscriptions s WHERE id = $1`, [search.id]);
    const product = await createHomesAccessProduct(db, { tenantId: "neo-homes", code: "mixed", version: 1, durationHours: 24, benefits: ["instant_alerts", "priority_processing"], status: "active", now: "2026-08-03T12:00:00.000Z" });
    await copyListings(db, listing.id, "home-", 40);
    let state = 20261227;
    const random = () => { state = Math.imul(state ^ state >>> 15, 1 | state) + 0x6D2B79F5 | 0; return ((state ^ state >>> 14) >>> 0) / 4294967296; };
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const rounds = 12;
    let skipped = 0, queued = 0;
    for (let round = 0; round < rounds; round += 1) {
      const homes = Array.from({ length: 40 }, (_, index) => ({ id: `home-${String(index + 1).padStart(5, "0")}`, version: pick([1, 2, 3]), status: pick(["published", "published", "published", "withdrawn"]), rent_minor_units: pick([350_000_000, 350_000_000, 450_000_000]) }));
      const searches = [search, stranger, { id: "second-search", participantId: search.participantId }].map((one) => ({ id: one.id, version: pick([1, 2]), participant: one.participantId }));
      const matches: Record<string, unknown>[] = [], alerts: Record<string, unknown>[] = [];
      for (const home of homes) for (const one of searches) for (const listing_version of [home.version, home.version + 1]) for (const subscription_version of [1, 2]) {
        if (random() < (listing_version === home.version && subscription_version === one.version ? 0.2 : 0.8)) continue;
        const id = `${home.id}/${listing_version}/${one.id}/${subscription_version}`;
        const at = "2026-08-03T11:30:00.000Z", base = { tenant_id: "neo-homes", eligibility_digest: "digest", created_at: at, updated_at: at };
        matches.push({ ...base, id, listing_id: home.id, listing_version, subscription_id: one.id, subscription_version, seeker_participant_id: one.participant, lister_participant_id: listing.ownerParticipantId,
          status: pick(["eligible", "eligible", "eligible", "interested", "introduced", "declined", "stale", "expired"]), reason_json: "[]", annual_total_minor_units: 350_000_000 });
        if (random() < 0.3) continue;
        const digest = pick(["digest", "digest", "earlier"]);
        alerts.push({ ...base, id: `alert/${id}`, match_id: id, recipient_participant_id: one.participant, route_id: "homes-primary", conversation_identity: "conversation", eligibility_digest: digest,
          status: pick(["pending", "delivered", "delivered", "reconciling", "failed", "suppressed"]), idempotency_key: `homes-match-alert:${id}:${digest}`, outbox_command_id: random() < 0.15 ? null : `command/${id}` });
      }
      const alertsOn = pick([undefined, true, true, false]), pass = random() < 0.5;
      const input = { ...refreshInput(search.id), urgencyAccessEnabled: round % 2 === 0 };
      const seeded = <T>(run: (tx: AppDatabase) => Promise<T>) => rolledBack(db, async (tx) => {
        await tx.execute("UPDATE homes_listings l SET version = h.version, status = h.status, rent_minor_units = h.rent_minor_units, rental_costs_json = NULL FROM jsonb_to_recordset($1::jsonb) AS h(id text, version int, status text, rent_minor_units bigint) WHERE l.id = h.id", [JSON.stringify(homes)]);
        await tx.execute("UPDATE homes_search_subscriptions s SET version = h.version FROM jsonb_to_recordset($1::jsonb) AS h(id text, version int) WHERE s.id = h.id", [JSON.stringify(searches)]);
        await tx.execute("INSERT INTO homes_matches SELECT * FROM jsonb_populate_recordset(NULL::homes_matches, $1::jsonb)", [JSON.stringify(matches)]);
        await tx.execute("INSERT INTO homes_match_alerts SELECT * FROM jsonb_populate_recordset(NULL::homes_match_alerts, $1::jsonb)", [JSON.stringify(alerts)]);
        if (alertsOn !== undefined) await tx.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ('neo-homes', $1, 'match_alert', $2, '2026-08-03T11:30:00.000Z')", [search.participantId, alertsOn]);
        if (pass) await tx.execute(`INSERT INTO homes_access_grants (id, tenant_id, participant_id, product_id, product_version, benefits_json, source, status, review_digest, starts_at, expires_at, created_at, updated_at)
          VALUES ('pass', 'neo-homes', $1, $2, 1, '["instant_alerts","priority_processing"]', 'promotion', 'active', 'pass', '2026-08-03T12:00:00.000Z', '2026-08-04T12:00:00.000Z', '2026-08-03T12:00:00.000Z', '2026-08-03T12:00:00.000Z')`, [search.participantId, product.id]);
        return run(tx);
      });
      const reference = await seeded((tx) => refreshOutcome(tx, () => eachHomeOnItsOwn(tx, input)));
      const refreshed = await seeded(async (tx) => {
        const watched = watchRefresh(tx);
        const outcome = await refreshOutcome(tx, () => evaluateHomesSearchMatches(watched.db, input));
        skipped += outcome.eligible.length - watched.seen.checked.length; queued += outcome.queuedAlerts;
        return outcome;
      });
      assert.deepEqual(refreshed, reference, `round ${round}`);
    }
    assert.ok(skipped > rounds * 5 && queued > rounds, `the data must exercise both paths: ${skipped} taken as they are, ${queued} alerts queued`);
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
    // Erasing either party revokes the introduction's contact disclosure; the record itself is kept.
    assert.equal((await db.queryOne<{ disclosure_revoked_at: string | null }>("SELECT disclosure_revoked_at FROM homes_introductions"))?.disclosure_revoked_at, null);
    await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId: expressed.listerParticipantId, actorId: "privacy-fulfilment", sourceEventId: "erase-lister", traceId: "erase-lister", authority: await homesErasureAuthority(db, "neo-homes", expressed.listerParticipantId) });
    assert.ok((await db.queryOne<{ disclosure_revoked_at: string | null }>("SELECT disclosure_revoked_at FROM homes_introductions"))?.disclosure_revoked_at);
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
    const result = await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId: search.participantId, actorId: "privacy-fulfilment", sourceEventId: "privacy-delete", traceId: "trace-privacy-delete", now: "2026-08-03T15:01:00.000Z", authority: await homesErasureAuthority(db, "neo-homes", search.participantId) });
    assert.equal(result.searchesDeleted, 1);
    assert.equal(result.alertsSuppressed, 1);
    assert.deepEqual(await db.queryOne("SELECT status, area_label, reference_latitude, max_upfront_minor_units, unresolved_budget_minor_units, notification_consent FROM homes_search_subscriptions WHERE id = $1", [search.id]), { status: "deleted", area_label: null, reference_latitude: null, max_upfront_minor_units: null, unresolved_budget_minor_units: null, notification_consent: false });
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_match_alerts"))?.status, "suppressed");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_matches"))?.status, "stale");
    assert.match((await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1", [search.participantId]))!.canonical_phone, new RegExp(`^deleted:participant:${search.participantId}$`));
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

/** Lister +2348000000081 and seeker +2348000000082 reach a mutual introduction with both notifications queued. */
async function introducePair(db: AppDatabase, options: { hideListerContact?: boolean } = {}) {
  const channelAddress = { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" };
  const listing = await seedListing(db, "+2348000000081", "Gwarinpa, Abuja", 9.0765, 7.3986);
  const search = await seedSearch(db, "+2348000000082", "Gwarinpa, Abuja", 4_000_000_00, true);
  const match = (await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress, sourceEventId: "pub-intro", traceId: "trace-intro", now: "2026-08-03T14:00:00.000Z" })).eligible[0]!;
  const interest = await stageHomesInterest(db, { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: search.participantId, actorId: "+2348000000082", conversationIdentity: "homes-primary:+2348000000082", sourceEventId: "interest-review", traceId: "trace-interest", expiresAt: "2026-08-03T14:20:00.000Z", now: "2026-08-03T14:01:00.000Z" });
  const expressed = await confirmHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId, actorId: "+2348000000082", conversationIdentity: "homes-primary:+2348000000082", token: interest.token, confirmationEventId: "interest-confirm", traceId: "trace-interest-confirm", now: "2026-08-03T14:04:00.000Z" });
  const consent = await stageHomesListerConsent(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: expressed.listerParticipantId, actorId: "+2348000000081", conversationIdentity: "homes-primary:+2348000000081", expiresAt: "2026-08-03T14:30:00.000Z", now: "2026-08-03T14:05:00.000Z" });
  if (options.hideListerContact) {
    await updateHomesPrivacySettings(db, { tenantId: "neo-homes", participantId: expressed.listerParticipantId, contactVisibleAfterIntroduction: false });
  }
  const introduced = await confirmAndQueueHomesIntroduction(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: expressed.listerParticipantId, actorId: "+2348000000081", conversationIdentity: "homes-primary:+2348000000081", token: consent.token, confirmationEventId: "lister-consent", traceId: "trace-consent", now: "2026-08-03T14:06:00.000Z" }, { routeId: "homes-primary", channelAddress });
  assert.ok(introduced.allowed);
  const { introductionId } = introduced.value;
  const ids = (await db.query<{ id: string }>(
    "SELECT id FROM outbox_commands WHERE idempotency_key = ANY($1::text[]) ORDER BY ordering_sequence",
    [[search.participantId, expressed.listerParticipantId].map((id) => `homes-introduction:${introductionId}:${id}`)],
  )).map((row) => row.id);
  const erase = async (participantId: string, suffix: string) => await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId, actorId: "privacy-fulfilment", sourceEventId: `erase-${suffix}`, traceId: `erase-${suffix}`, authority: await homesErasureAuthority(db, "neo-homes", participantId) });
  return { seeker: search.participantId, lister: expressed.listerParticipantId, introductionId, matchId: match.id, ids, erase };
}

test("Homes introduction dispatch requires current mutual consent and an unrevoked introduction", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db);
    assert.equal(pair.ids.length, 2);
    const assertSuppressed = async () => {
      for (const id of pair.ids) {
        const command = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, id);
        assert.doesNotMatch(JSON.stringify(command.payload), /800000008[12]/);
        const result = await deliverHomesDomainNotification(db, command, {
          ...mockWhatsAppProvider, sendMessage: () => assert.fail("An unavailable introduction reached dispatch"),
        });
        assert.match(result.providerReference, /:suppressed$/);
      }
    };
    await db.execute("UPDATE homes_introduction_consents SET status = 'expired' WHERE participant_id = $1", [pair.seeker]);
    await assertSuppressed();
    await db.execute("UPDATE homes_introduction_consents SET status = 'consented' WHERE participant_id = $1", [pair.seeker]);
    await db.execute("UPDATE homes_introductions SET disclosure_revoked_at = $1 WHERE id = $2", ["2026-08-03T15:00:00.000Z", pair.introductionId]);
    await assertSuppressed();
    assert.deepEqual(await db.query(
      "SELECT entity_id, action, after_snapshot FROM audit_logs WHERE entity_id = ANY($1::text[]) ORDER BY entity_id",
      [pair.ids],
    ), [...pair.ids].sort().flatMap((id) => Array.from({ length: 2 }, () => ({
      entity_id: id, action: "outbound_pii_guard_triggered", after_snapshot: '{"reason":"introduction_unavailable"}',
    }))));
  } finally { await db.close(); }
});

test("a contact hidden at confirmation stays hidden and is audited", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db, { hideListerContact: true });
    const sent: WhatsAppOutboundMessage[] = [];
    const command = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, pair.ids[0]!);
    assert.equal(command.payload.kind, "introduction");
    assert.equal(command.payload.recipientParticipantId, pair.seeker);
    assert.equal(command.payload.allowContact, false);
    await updateHomesPrivacySettings(db, { tenantId: "neo-homes", participantId: pair.lister, contactVisibleAfterIntroduction: true });
    await deliverHomesDomainNotification(db, command, {
      ...mockWhatsAppProvider, sendMessage(message) {
        sent.push(message);
        return { providerMessageId: "synthetic-hidden", rawPayload: {} };
      },
    });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]?.body ?? "", /8000000081/);
    assert.match(sent[0]?.body ?? "", /introduction is complete/);
    assert.deepEqual(await db.query("SELECT action, after_snapshot FROM audit_logs WHERE entity_id = $1", [command.id]), [
      { action: "outbound_pii_guard_triggered", after_snapshot: '{"reason":"contact_hidden"}' },
    ]);
  } finally { await db.close(); }
});

/** A provider that records each message and holds the send open until released. */
function heldProvider() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sent: WhatsAppOutboundMessage[] = [];
  const provider = { ...mockWhatsAppProvider, sendMessage: async (message: WhatsAppOutboundMessage) => { sent.push(message); await gate; return { providerMessageId: `wamid.held-${sent.length}`, rawPayload: { contacts: [{ wa_id: message.toPhoneNumber.slice(1) }] } }; } } as WhatsAppProvider;
  return { provider, sent, release, started: async () => { while (sent.length === 0) await new Promise((resolve) => setImmediate(resolve)); } };
}
const pause = async (ms: number) => { const start = performance.now(); while (performance.now() - start < ms) await new Promise((resolve) => setTimeout(resolve, 20)); };

test("WhatsApp and mobile honor contact visibility changed after introduction enqueue", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db);
    const tenantId = "neo-homes";
    const listerPhone = "+2348000000081";
    const seekerPhone = "+2348000000082";
    const seekerScope = { tenantId, participantId: pair.seeker, conversationIdentity: `whatsapp:${seekerPhone}`, displayName: null };
    const listerScope = { ...seekerScope, participantId: pair.lister, conversationIdentity: `whatsapp:${listerPhone}` };
    assert.equal((await readHomesConnectionContact(db, seekerScope, pair.lister)).canonicalPhone, listerPhone);

    // The first read sees the default. Inserting a privacy row must wait for the send's participant lock.
    const [toSeeker] = pair.ids;
    const held = heldProvider();
    const command = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, toSeeker!);
    const inFlight = deliverHomesDomainNotification(db, command, held.provider);
    await held.started();
    let settingsWritten = false;
    const hide = updateHomesPrivacySettings(db, { tenantId, participantId: pair.lister, contactVisibleAfterIntroduction: false })
      .then(() => { settingsWritten = true; });
    try {
      await pause(250);
      assert.equal(settingsWritten, false);
      assert.ok(held.sent[0]?.body?.includes(listerPhone));
    } finally {
      held.release();
      await Promise.all([inFlight, hide]);
    }
    await updateHomesPrivacySettings(db, { tenantId, participantId: pair.seeker, contactVisibleAfterIntroduction: true });
    assert.equal((await readHomesConnectionContact(db, seekerScope, pair.lister)).canonicalPhone, null);
    assert.equal((await readHomesConnectionContact(db, listerScope, pair.seeker)).canonicalPhone, seekerPhone);

    const sent: WhatsAppOutboundMessage[] = [];
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      sendMessage(message) {
        sent.push(message);
        return { providerMessageId: `synthetic-visibility-${sent.length}`, rawPayload: { body: message.body } };
      },
    };
    for (let index = 0; index < 3; index++) {
      await runDurableWorkerOnce(db, {
        inbox: async () => undefined,
        outbox: async (queued) => pair.ids.includes(queued.id)
          ? await deliverHomesDomainNotification(db, queued as OutboxCommand<HomesDomainNotificationCommandPayload>, provider)
          : { providerReference: "fixture-alert" },
      }, { workerId: "contact-visibility-worker" });
    }
    assert.equal(sent.length, 2);
    const hidden = sent.find((message) => message.toPhoneNumber === seekerPhone);
    assert.match(hidden?.body ?? "", /introduction is complete.*number private/);
    assert.ok(!JSON.stringify(hidden).includes(listerPhone));
    assert.ok(sent.find((message) => message.toPhoneNumber === listerPhone)?.body?.includes(seekerPhone));
    const settled = await db.queryOne<{ status: string; canonical_payload_json: string; response_json: string | null }>(
      "SELECT status, canonical_payload_json, response_json FROM outbox_commands WHERE id = $1", [toSeeker],
    );
    assert.equal(settled?.status, "completed");
    assert.ok(!JSON.stringify(settled).includes(listerPhone));
    assert.equal(settled?.response_json, null);
  } finally { await db.close(); }
});

test("a Homes introduction that stalls after WhatsApp answered is not sent twice", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db);
    const local = await localProvider(context, (response) => stall(response));
    const meta = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone-homes", graphApiBaseUrl: local.url });
    const provider: WhatsAppProvider = {
      ...meta,
      sendMessage: (message) => meta.sendMessage({ ...message, commandContext: { ...message.commandContext!, timeoutMs: 200 } }),
    };
    const startedAt = performance.now();
    for (let hour = 13; hour < 18; hour++) {
      await runDurableWorkerOnce(db, {
        inbox: async () => undefined,
        outbox: async (queued) => pair.ids.includes(queued.id)
          ? await deliverHomesDomainNotification(db, queued as OutboxCommand<HomesDomainNotificationCommandPayload>, provider)
          : { providerReference: "fixture-alert" },
      }, { workerId: "stalled-introduction-worker", now: `2026-08-03T${hour}:00:00.000Z` });
    }
    const recipients = local.requests.map(({ body }) => (JSON.parse(body) as { to: string }).to);
    assert.ok(recipients.length > 0);
    assert.deepEqual(recipients, [...new Set(recipients)], "someone was sent the same introduction twice");
    assert.ok(performance.now() - startedAt < 3_500, "the stalled send held the worker");
  } finally { await db.close(); }
});

test("an erasure waits for an in-flight introduction send, later sends are suppressed and the contact is withdrawn", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db);
    const seekerScope = { tenantId: "neo-homes", participantId: pair.seeker, conversationIdentity: "whatsapp:+2348000000082", displayName: null };
    assert.deepEqual(await readHomesConnectionContact(db, seekerScope, pair.lister), { visible: true, canonicalPhone: "+2348000000081", basis: "completed_introduction" });
    const [toSeeker, toLister] = await Promise.all(pair.ids.map((id) => getOutboxCommand<HomesDomainNotificationCommandPayload>(db, id)));
    const held = heldProvider();
    const delivery = deliverHomesDomainNotification(db, toSeeker!, held.provider);
    await held.started();
    let erased = false;
    const erasure = pair.erase(pair.lister, "in-flight").then(() => { erased = true; });
    await pause(500);
    assert.equal(erased, false, "erasure must wait for the send that already read the contacts");
    held.release();
    assert.match((await delivery).providerReference, /^wamid\.held-1$/);
    await erasure;
    assert.deepEqual(held.sent.map((message) => message.toPhoneNumber), ["+2348000000082"]);
    assert.match((await deliverHomesDomainNotification(db, toLister!, held.provider)).providerReference, /:suppressed$/);
    assert.equal(held.sent.length, 1);
    // The seeker no longer sees a contact for the erased lister, not even its marker.
    assert.deepEqual(await readHomesConnectionContact(db, seekerScope, pair.lister), { visible: false, canonicalPhone: null, basis: "not_authorized" });
    assert.deepEqual(await readHomesConnectionContact(db, { ...seekerScope, authorizedStaff: true }, pair.lister), { visible: false, canonicalPhone: null, basis: "not_authorized" });
    // The introduction's disclosure is revoked, so it no longer shows the live seeker's number either.
    assert.deepEqual(await readHomesConnectionContact(db, { ...seekerScope, participantId: pair.lister, conversationIdentity: "whatsapp:+2348000000081" }, pair.seeker),
      { visible: false, canonicalPhone: null, basis: "not_authorized" });
  } finally { await db.close(); }
});

test("introduction dispatch and erasure take their locks in one order and never deadlock", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const worker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const pair = await introducePair(db);
    let erasure: Promise<string> | undefined;
    // Dispatch's own statements, in its order, on another connection, with an erasure started in between.
    const dispatch = await worker.transaction(async (transaction) => {
      await transaction.queryOne("SELECT status FROM homes_introductions WHERE id = $1 AND tenant_id = $2 FOR SHARE", [pair.introductionId, "neo-homes"]);
      erasure = pair.erase(pair.lister, "deadlock").then(() => "committed", (error: Error & { code?: string }) => `failed ${error.code ?? ""}`);
      await pause(400);
      await transaction.query("SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR SHARE", ["neo-homes", [pair.seeker, pair.lister]]);
      return "dispatch proceeded";
    }).catch((error: Error & { code?: string }) => `dispatch failed ${error.code ?? ""}`);
    assert.equal(dispatch, "dispatch proceeded");
    assert.equal(await erasure, "committed");
    assert.ok((await db.queryOne<{ erased_at: string | null }>("SELECT erased_at FROM homes_participants WHERE id = $1", [pair.lister]))?.erased_at);
  } finally { await worker.close(); await db.close(); }
});

test("a Homes capability and a real introduction use the same participant lock order", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const now = "2026-08-03T14:07:00.000Z";
    await db.execute(
      `INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at)
       VALUES ('synthetic-z', 'neo-homes', '+2348000000081', 'whatsapp', $1, $1),
              ('synthetic-a', 'neo-homes', '+2348000000082', 'whatsapp', $1, $1)`, [now],
    );
    const pair = await introducePair(db);
    const [actorId, subjectId] = [pair.seeker, pair.lister].sort();
    const locked: string[] = [];
    let observe = false;
    let introducedLockRequested!: () => void;
    const introductionWaiting = new Promise<void>((done) => { introducedLockRequested = done; });
    let notifyFirst!: () => void;
    let releaseFirst!: () => void;
    const firstLocked = new Promise<void>((done) => { notifyFirst = done; });
    const admitted = new Promise<void>((done) => { releaseFirst = done; });
    const watched = new Proxy(db, {
      get(target, key) {
        if (key === "transaction") return <T>(action: (tx: AppDatabase) => Promise<T> | T, options?: { requireTopLevel?: boolean }) =>
          target.transaction(() => action(watched as AppDatabase), options);
        if (key === "query") return async (sql: string, params?: unknown[]) => {
          if (/\bFROM\s+homes_participants\b/i.test(sql) && /\bORDER\s+BY\s+id(?:\s+LIMIT\s+2)?\s+FOR\s+SHARE\b/i.test(sql)) {
            introducedLockRequested();
          }
          return target.query(sql, params);
        };
        if (key === "queryOne") return async (sql: string, params?: unknown[]) => {
          const row = await target.queryOne(sql, params);
          if (observe && sql.includes("AND canonical_phone = $3 FOR UPDATE")) {
            locked.push(String(params?.[1]));
            if (locked.length === 1) {
              notifyFirst();
              await admitted;
            }
          }
          return row;
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const contract = defineProviderCapability({
      id: "homes.synthetic_introduction", ownerDomain: "homes", version: "intro-v1", effect: "consequential",
      policyVersion: "intro-policy-v1", resultSchemaVersion: "intro-result-v1", permissions: ["homes.synthetic"],
      input: capabilityReference, output: capabilityReference,
    });
    let dispatches = 0;
    const capability = bindProviderCapability(watched, contract, {
      contract, owner: "homes", targetId: "synthetic-intro", providerState: "test", adapterVersion: "intro-v1",
      connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { dispatches++; return { status: "dispatched", reference: "synthetic-capability-reference" }; },
    }, async () => "allowed", { clock: () => new Date(now) });
    const request = {
      tenantId: "neo-homes", actorId: `participant:${actorId}`, subjectId, sessionId: "session",
      purpose: "synthetic-introduction-lock-check", revision: "1", idempotencyKey: "intro-lock", input: "test",
    };
    const reviewed = await capability.review(request, { summary: "Synthetic capability", expiresAt: "2026-08-03T14:10:00.000Z" });
    assert.equal(reviewed.status, "review");
    const queued = await capability.execute(request, { approval: { ...reviewed, eventId: "approval" } });
    assert.equal(queued.status, "queued");
    const introductionId = pair.ids[0]!;
    await db.execute("UPDATE outbox_commands SET next_attempt_at = '2099-01-01T00:00:00.000Z' WHERE id NOT IN ($1,$2)",
      [introductionId, queued.commandId]);
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1, priority = 0 WHERE id = $2", [now, queued.commandId]);
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [now, introductionId]);
    const provider = heldProvider();
    provider.release();
    observe = true;
    const action = runDurableWorkerOnce(db, { inbox: () => undefined, outbox: capability.dispatch }, { now, workerId: "capability" });
    let introduction: ReturnType<typeof runDurableWorkerOnce> | undefined;
    try {
      await Promise.race([firstLocked, action.then(() => assert.fail("Capability did not take its first participant lock"))]);
      introduction = runDurableWorkerOnce(db, {
        inbox: () => undefined, outbox: (command) => deliverHomesDomainNotification(watched, command as OutboxCommand<HomesDomainNotificationCommandPayload>, provider.provider),
      }, { now, workerId: "introduction" });
      await Promise.race([introductionWaiting, introduction.then(() => assert.fail("Introduction did not request its participant locks"))]);
    } finally {
      releaseFirst();
      await Promise.all([action, introduction]);
    }
    assert.deepEqual(locked, [actorId, subjectId]);
    assert.equal((await action).outbox?.providerReference, "synthetic-capability-reference");
    assert.equal((await introduction)?.outbox?.status, "completed");
    assert.equal(dispatches, 1);
    assert.equal(provider.sent.length, 1);
  } finally { await db.close(); }
});

test("an erasure that commits between a send and its settlement never crashes the worker", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const pair = await introducePair(db);
    const held = heldProvider();
    let erasure: Promise<unknown> | undefined;
    const run = runDurableWorkerOnce(db, { inbox: async () => undefined, outbox: async (command) => {
      const result = await deliverHomesDomainNotification(db, command as never, held.provider);
      await erasure; // the erasure, already waiting for the send's locks, commits before settlement
      return result;
    } }, { workerId: "worker-race" });
    await held.started();
    erasure = pair.erase(pair.lister, "race");
    await pause(200);
    held.release();
    const settled = await run;
    assert.equal(settled.outbox?.status, "completed", "the send happened, so the row records it");
    assert.deepEqual(await db.query("SELECT status, error_type, canonical_payload_json, response_json, provider_reference FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY status", [pair.ids]), [
      { status: "cancelled", error_type: "privacy_erased", canonical_payload_json: "{}", response_json: null, provider_reference: null },
      { status: "completed", error_type: "privacy_erased_in_flight", canonical_payload_json: "{}", response_json: null, provider_reference: null },
    ]);

    // A send that fails after its recipient was erased also settles without an error.
    const reply = await enqueueOutboxCommand(db, { tenantId: "neo-homes", domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation",
      aggregateId: "homes-primary:+2348000000082", payload: { to: "+2348000000082", body: "Still there?" }, idempotencyKey: "reply-race", orderingSequence: 1, provider: "mock" });
    const failures: string[] = [];
    const failedRun = await runDurableWorkerOnce(db, { inbox: async () => undefined, outbox: async () => {
      await pair.erase(pair.seeker, "race-seeker");
      throw new TransientProviderError("provider timed out");
    }, afterOutboxFailure: (command) => { failures.push(command.status); } }, { workerId: "worker-race" });
    assert.equal(failedRun.outbox?.id, reply.command.id);
    assert.deepEqual(failures, ["cancelled"]);
    assert.deepEqual(await db.queryOne("SELECT status, error_type, error_message, aggregate_id = 'erased:' || id AS rekeyed FROM outbox_commands WHERE id = $1", [reply.command.id]),
      { status: "cancelled", error_type: "privacy_erased_in_flight", error_message: null, rekeyed: true });
  } finally { await db.close(); }
});

test("erasure before dispatch suppresses both jobs", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const channelAddress = { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" };
    const pair = await introducePair(db);
    const ids = pair.ids;
    // A job queued before contacts were resolved at send time still carries both numbers.
    const legacy = await enqueueOutboxCommand<HomesDomainNotificationCommandPayload>(db, {
      tenantId: "neo-homes", domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
      aggregateType: "homes_match", aggregateId: pair.matchId, payload: { kind: "introduction", introductionId: pair.introductionId, recipientParticipantId: pair.seeker,
        otherPhoneNumber: "+2348000000081", toPhoneNumber: "+2348000000082", routeId: "homes-primary", channelAddress: { ...channelAddress, routeId: "homes-primary" } },
      idempotencyKey: "homes-introduction-legacy", orderingSequence: 1, provider: "meta", traceId: "trace-legacy",
    });
    const jobs = [...ids, legacy.command.id];
    // Workers that claimed the jobs before erasure hold these in memory.
    const held = await Promise.all(jobs.map((id) => getOutboxCommand<HomesDomainNotificationCommandPayload>(db, id)));
    for (const job of held.slice(0, 2)) assert.doesNotMatch(JSON.stringify(job.payload), /800000008[12]/, "a queued introduction carries no number");
    const sent: WhatsAppOutboundMessage[] = [];
    const capture = { ...mockWhatsAppProvider, sendMessage: async (message: WhatsAppOutboundMessage) => { sent.push(message); return { providerMessageId: `wamid.intro-${sent.length}`, rawPayload: {} }; } } as WhatsAppProvider;
    // Older jobs have no allowContact flag and still use the current privacy settings.
    const legacyJob = held[2]!;
    assert.equal(legacyJob.payload.kind, "introduction");
    assert.equal(legacyJob.payload.allowContact, undefined);
    await deliverHomesDomainNotification(db, legacyJob, capture);
    assert.deepEqual(sent.map((message) => [message.toPhoneNumber, message.body?.includes("+2348000000081")]), [["+2348000000082", true]]);
    sent.length = 0;
    const staleRecipient = {
      ...legacyJob, payload: { ...legacyJob.payload, toPhoneNumber: "+2348000000198" },
    };
    const staleDelivery = await deliverHomesDomainNotification(db, staleRecipient, capture);
    assert.match(staleDelivery.providerReference, /:suppressed$/);
    assert.deepEqual(sent, []);

    await deleteHomesParticipantData(db, { tenantId: "neo-homes", participantId: pair.lister, actorId: "privacy-fulfilment", sourceEventId: "erase-lister", traceId: "erase-lister", authority: await homesErasureAuthority(db, "neo-homes", pair.lister) });

    const rows = await db.query<{ status: string; erased: boolean; canonical_payload_json: string }>(
      "SELECT status, privacy_erased_at IS NOT NULL AS erased, canonical_payload_json FROM outbox_commands WHERE id = ANY($1::text[])", [jobs]);
    assert.deepEqual(rows.map((row) => [row.status, row.erased, row.canonical_payload_json]), jobs.map(() => ["cancelled", true, "{}"]));
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands x WHERE x::text LIKE '%8000000081%'"))?.count), 0);
    for (const job of held) {
      const result = await deliverHomesDomainNotification(db, job, capture);
      assert.match(result.providerReference, /:suppressed$/);
    }
    assert.deepEqual(sent, [], "nothing is sent to either side after erasure");
  } finally { await db.close(); }
});

test("public staging sends a Homes match photo only for that seeker's confirmed interest on that route", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const { createCertifiedWhatsAppProvider } = await import("../src/shared/provider-certification");
  const { homesClosedBetaPolicy } = await import("../src/shared/closed-beta");
  const { receiveInboxEvent } = await import("../src/shared/durable-queue");
  const db = openTestDatabase();
  await runMigrations(db);
  const sent: WhatsAppOutboundMessage[] = [];
  const raw: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: `wamid.photo-${sent.length}` }; } };
  const gate = createCertifiedWhatsAppProvider(db, raw, { required: true, target: { environment: "staging-test", capability: "whatsapp", provider: "meta",
    adapterVersion: "meta-v1", credentialVersion: "v1", callbackUrl: "https://staging.example.test/webhooks/whatsapp" } },
  homesClosedBetaPolicy({ APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true } as import("../src/shared/env").RuntimeEnv));
  const channelAddress = { businessAccountId: "waba-homes", phoneNumberId: "phone-homes", routeId: "homes-primary" };
  const seeker = "+2348000000096";
  const turn = async (body: string, sequence: number) => await processHomesConversation(db, {
    tenantId: "neo-homes", conversationIdentity: `homes-primary:${seeker}`, routeId: "homes-primary", sourceEventId: `photo-${sequence}`,
    traceId: `trace-photo-${sequence}`, event: { eventId: `photo-${sequence}`, providerMessageId: `photo-${sequence}`, fromPhoneNumber: seeker,
      messageType: "interactive", body, rawPayload: {}, channelAddress }, provider: raw, now: new Date(Date.UTC(2026, 7, 3, 17, sequence)).toISOString(),
  });
  try {
    const listing = await seedListing(db, "+2348000000095", "Gwarinpa, Abuja", 9.0765, 7.3986);
    await seedSearch(db, seeker, "Gwarinpa, Abuja", 4_000_000_00, true);
    await db.execute("UPDATE homes_listings SET matched_media_permission=TRUE WHERE id=$1", [listing.id]);
    const match = (await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress, sourceEventId: "photo-match", traceId: "trace-photo-match", now: "2026-08-03T16:00:00.000Z" })).eligible[0]!;
    const review = await turn(`homes:interest:${match.id}`, 1);
    const token = review.message.interactive?.type === "button" ? review.message.interactive.buttons[0]?.id : undefined;
    assert.equal((await turn(token!, 2)).outcome, "homes_interest_expressed");
    const id = (await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-match-media:%'"))!.id;
    await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [id]);
    const command = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, id);
    const deliver = () => deliverHomesDomainNotification(db, command, gate, storage, { baseUrl: "https://homes.test", secret: "test-homes-native-secret" });
    const refused = /disabled because/;
    await assert.rejects(deliver(), refused, "no stored message asked for it");
    // The signed message that confirmed the interest, as the inbox holds it. The database judges its age.
    const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: "photo-confirm",
      conversationKey: `homes-primary:${seeker}`, domain: "homes", tenantId: "neo-homes", payload: {} });
    await db.execute(`UPDATE inbox_events SET id='photo-2', occurred_at = to_char((now() - interval '1 minute') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') WHERE id=$1`, [event.id]);
    await deliver();
    assert.equal(sent.at(-1)?.messageType, "image");
    const photo = sent.at(-1)!;
    const again = async (patch: Partial<WhatsAppOutboundMessage>) => await gate.prepareMessageSend!({ ...photo, ...patch });
    await again({});
    await assert.rejects(again({ toPhoneNumber: "+2348000000095" }), refused, "wrong recipient");
    await assert.rejects(again({ channelAddress: { ...channelAddress, routeId: "homes-other" } }), refused, "cross route");
    for (const [label, sql] of [
      ["a different request", "UPDATE platform_pending_confirmations SET confirmation_event_id='photo-1' WHERE action_type='express_interest'"],
      ["a confirmation of some other interest", "UPDATE platform_pending_confirmations SET subject_id='other-interest' WHERE action_type='express_interest'"],
      ["interest never confirmed", "UPDATE platform_pending_confirmations SET status='awaiting_confirmation' WHERE action_type='express_interest'"],
      ["interest withdrawn", "UPDATE homes_interests SET status='withdrawn'"],
      ["another tenant's message", "UPDATE inbox_events SET tenant_id='neo' WHERE id='photo-2'"],
      ["another route's message", `UPDATE inbox_events SET conversation_key='homes-other:${seeker}' WHERE id='photo-2'`],
      ["another match", "UPDATE outbox_commands SET canonical_payload_json=jsonb_set(canonical_payload_json::jsonb,'{matchId}','\"other\"')::text WHERE idempotency_key LIKE 'homes-match-media:%'"],
      ["window closed", "UPDATE inbox_events SET occurred_at='2026-01-01T00:00:00.000Z' WHERE id='photo-2'"],
    ] as const) {
      await assert.rejects(db.transaction(async tx => {
        await tx.execute(sql);
        const inside = createCertifiedWhatsAppProvider(tx, raw, { required: true, target: { environment: "staging-test", capability: "whatsapp", provider: "meta",
          adapterVersion: "meta-v1", credentialVersion: "v1", callbackUrl: "https://staging.example.test/webhooks/whatsapp" } },
        homesClosedBetaPolicy({ APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true } as import("../src/shared/env").RuntimeEnv));
        await inside.prepareMessageSend!(photo);
      }), refused, label);
    }
    await again({});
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
  const turn = async (phone: string, body: string, sequence: number, hasRoute = true, database = db) => await processHomesConversation(database, {
    tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: `connection-${sequence}`,
    traceId: `trace-connection-${sequence}`, event: { eventId: `connection-${sequence}`, providerMessageId: `connection-${sequence}`, fromPhoneNumber: phone,
      messageType: "interactive", body, rawPayload: {}, channelAddress: hasRoute ? channelAddress : undefined }, provider, now: new Date(Date.UTC(2026, 7, 3, 17, sequence)).toISOString(),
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
    // Simulate a disclosure becoming unavailable after confirmation and before either enqueue.
    await db.execute(`CREATE FUNCTION test_revoke_intro() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.disclosure_revoked_at := NEW.introduced_at; RETURN NEW; END $$;
      CREATE TRIGGER test_revoke_intro BEFORE INSERT ON homes_introductions FOR EACH ROW EXECUTE FUNCTION test_revoke_intro();`);
    const blocked = await turn("+2348000000095", consentToken, 5);
    assert.equal(blocked.outcome, "homes_introduction_delivery_blocked");
    assert.equal(blocked.writes, 0);
    assert.equal(blocked.message.body, "I can’t complete that request.");
    assert.deepEqual(await db.query("SELECT id FROM homes_introductions"), []);
    assert.deepEqual(await db.query("SELECT id FROM homes_introduction_consents WHERE party = 'lister'"), []);
    assert.deepEqual(await db.query("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-introduction:%'"), []);
    assert.equal((await db.queryOne("SELECT status FROM platform_pending_confirmations WHERE action_type = 'consent_introduction'"))?.status, "awaiting_confirmation");
    assert.deepEqual(await db.query("SELECT action, after_snapshot FROM audit_logs WHERE entity_id = 'trace-connection-5'"), [
      { action: "outbound_pii_guard_triggered", after_snapshot: '{"reason":"introduction_unavailable"}' },
    ]);
    await db.execute("DROP TRIGGER test_revoke_intro ON homes_introductions");
    const missingRoute = await turn("+2348000000095", consentToken, 6, false);
    assert.equal(missingRoute.outcome, "homes_introduction_delivery_blocked");
    assert.equal(missingRoute.writes, 0);
    assert.deepEqual(await db.query("SELECT id FROM homes_introductions"), []);
    assert.deepEqual(await db.query("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-introduction:%'"), []);
    assert.deepEqual(await db.query("SELECT action, after_snapshot FROM audit_logs WHERE entity_id = 'trace-connection-6'"), [
      { action: "outbound_pii_guard_triggered", after_snapshot: '{"reason":"recipient_unavailable"}' },
    ]);
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    const secondConnection = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const doubleTap = await Promise.all([
      turn("+2348000000095", consentToken, 7),
      turn("+2348000000095", consentToken, 8, true, secondConnection),
    ]).finally(() => secondConnection.close());
    assert.deepEqual(doubleTap.map((result) => result.outcome), ["homes_introduction_created", "homes_introduction_created"]);
    assert.deepEqual(doubleTap.map((result) => result.writes).sort(), [0, 1]);
    const replay = await turn("+2348000000095", consentToken, 9);
    assert.equal(replay.outcome, "homes_introduction_created");
    assert.equal(replay.writes, 0);
    assert.equal(replay.message.body, doubleTap[0]?.message.body);
    assert.match(replay.message.body ?? "", /introduction is complete/);
    assert.equal(replay.listingId, doubleTap[0]?.listingId);
    assert.equal((await db.query("SELECT id FROM homes_connection_events WHERE event_type = 'mutual_consent_introduction_created'")).length, 1);
    const foreignTap = await turn("+2348000000096", consentToken, 10);
    assert.deepEqual([foreignTap.outcome, foreignTap.writes], ["homes_search_offer_rejected", 0]);
    const introCommands = await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key LIKE 'homes-introduction:%' ORDER BY id");
    assert.equal(introCommands.length, 2);
    for (const command of introCommands) await deliverHomesDomainNotification(db, await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, command.id), provider);
    assert.equal(sent.slice(-2).every((message) => /terminal MVP outcome/.test(message.body ?? "")), true);
    assert.deepEqual(new Set(sent.slice(-2).map((message) => message.channelAddress?.phoneNumberId)), new Set(["phone-homes"]));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
    // Isolate disclosure revocation from the confirmation redaction that also happens during erasure.
    await db.execute("UPDATE homes_introductions SET disclosure_revoked_at = $1 WHERE id = $2", ["2026-08-03T17:11:00.000Z", replay.listingId]);
    const revokedReplay = await turn("+2348000000095", consentToken, 12);
    assert.equal(revokedReplay.outcome, "homes_introduction_confirmation_rejected");
    assert.equal(revokedReplay.writes, 0);
  } finally { await db.close(); }
});

async function seedListing(db: AppDatabase, phone: string, area: string, latitude: number, longitude: number, details: Partial<Pick<HomesListing, "apartmentType" | "rentMinorUnits" | "rentPeriod" | "rentPeriodsDueUpfront">> = {}, fees: Pick<HomesListingFee, "label" | "amountMinorUnits" | "cadence" | "dueTiming" | "refundable" | "periodsDueUpfront">[] = [], tenantId = "neo-homes") {
  const created = await createOrResumeHomesListingDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-08-03T10:00:00.000Z" });
  const scope = { tenantId, actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude, longitude, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, ...details, feesConfirmed: fees.length === 0, availabilityDate: "2026-09-01", areaLabel: area, sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  for (const fee of fees) listing = await replaceHomesListingFee(db, { ...scope, expectedVersion: listing.version, ...fee, sourceEventId: `fee:${phone}:${fee.label}`, traceId: `fee:${phone}`, now: "2026-08-03T10:02:10.000Z" });
  if (fees.length) listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, feesConfirmed: true, sourceEventId: `fees-complete:${phone}`, traceId: `fees-complete:${phone}`, now: "2026-08-03T10:02:20.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope, "2026-08-03T10:04:30.000Z");
  if (!listing.rentalCosts) return listing;
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-08-03T10:06:00.000Z" });
}

async function seedSearch(db: AppDatabase, phone: string, area: string, maximum: number, consent: boolean, budget: "legacy" | "upfront" | "monthly" | "rent_only" = "legacy", apartmentType = "Two-bedroom flat", eventSuffix = "", tenantId = "neo-homes") {
  const created = await createOrResumeHomesSearchDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `search:${phone}${eventSuffix}`, traceId: `trace:search:${phone}`, now: "2026-08-03T11:00:00.000Z" });
  const scope = { tenantId, actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  const search = await updateHomesSearch(db, { ...scope, expectedVersion: 1, apartmentType, areaLabel: area, ...(budget === "upfront" ? { maxUpfrontMinorUnits: maximum } : { maxRentMinorUnits: maximum, maxRentPeriod: budget === "monthly" ? "monthly" as const : "annual" as const, ...(budget === "legacy" ? { feeTreatment: "rent_plus_disclosed_fees" as const } : budget === "rent_only" ? { feeTreatment: "rent_only" as const } : {}) }), moveInStart: "2026-09-01", moveInEnd: "2026-09-30", mobilityPreferenceConfirmed: true, notificationPreference: "standard", notificationConsent: consent, expiresAt: "2026-10-01T00:00:00.000Z", sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-08-03T11:01:00.000Z" });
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
    { label: "legacy package cap is smaller than annual rent but covers included periods", maximum: 100_000_000, budget: "legacy" as const, details: { rentMinorUnits: 20_000_000, rentPeriod: "monthly" as const, rentPeriodsDueUpfront: 2 }, fees: [], expected: 1 },
    { label: "legacy combined fees exceed cap", maximum: 360_000_000, budget: "legacy" as const, details: {}, fees: [{ label: "Service", amountMinorUnits: 20_000_000, cadence: "annual" as const, dueTiming: "upfront" as const }], expected: 0 },
    { label: "short alert preserves kobo", maximum: 400_000_000, budget: "upfront" as const, details: { rentMinorUnits: 300_000_001 }, fees: [], expected: 1, expectedTotal: "₦3,000,000.01", fallback: false },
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
        assert.match(sent[0]!.body ?? "", /Total package: ₦/, entry.label);
        if (entry.expectedTotal) {
          const body = sent[0]!.body!;
          const totals = [...body.matchAll(/Total package: (₦[\d,.]+)/g)].map(match => match[1]);
          assert.ok(totals.length > 0);
          assert.ok(totals.every(total => total === entry.expectedTotal), `${entry.label}: ${totals.join(", ")}`);
          assert.match(body, /Rent: ₦3,000,000\.01/);
          assert.equal(body.includes("Open this apartment in Neo Homes"), entry.fallback);
        }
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

test("long structured rental cost alerts preserve kobo in the app-review fallback", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000381", "Gwarinpa", 9.0765, 7.3986, { rentMinorUnits: 300000001 });
    const scope = { tenantId: "neo-homes", actorId: listing.ownerParticipantId, ownerParticipantId: listing.ownerParticipantId, listingId: listing.id, conversationIdentity: listing.conversationIdentity };
    const matchInput = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "exact-long-alert", traceId: "exact-long-alert" };
    const costs: RentalCostsInput = { rent: "3,000,000.01", rentPeriod: "annual", rentPeriods: 1, otherChargesConfirmed: true, enteredTotalPackage: "3,000,800.01",
      charges: Array.from({ length: 8 }, (_, index) => ({ feeTypeId: "other", feePolicyVersion: 1, customName: `Disclosed estate facilities and maintenance charge for shared amenities ${index + 1}`,
        explanation: "Disclosed shared facilities charge", amount: "100", inclusion: "included", paymentStage: "before_move_in", refundable: false })) };
    const review = await stageRentalCostReview(db, { ...scope, expectedVersion: listing.version, requestKey: "long-alert-costs", costs });
    await confirmRentalCostReview(db, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true, onPublishedChange: async (tx, version) => {
      await queueHomesRentalCostChangeNotifications(tx, { ...matchInput, listingVersion: version });
      await evaluateHomesListingMatches(tx, matchInput);
    } });
    await seedSearch(db, "+2348000000382", "Gwarinpa", 400000000, true, "upfront");
    assert.equal((await evaluateHomesListingMatches(db, matchInput)).queuedAlerts, 1);
    const alert = await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts");
    const command = await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert!.outbox_command_id);
    context.mock.timers.setTime(Date.parse(command.nextAttemptAt));
    const sent: WhatsAppOutboundMessage[] = [];
    await deliverHomesMatchAlert(db, command, { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: "exact-long-alert", rawPayload: {} }; } });
    assert.match(sent[0]!.body!, /Total package: ₦3,000,800\.01\n/);
    assert.match(sent[0]!.body!, /Rent: ₦3,000,000\.01/);
    assert.match(sent[0]!.body!, /Open this apartment in Neo Homes/);
    assert.ok(sent[0]!.body!.length <= 1024);
  } finally { await db.close(); }
});


test("rental costs match the chosen basis, preserve stale disclosures and notify interested seekers privately", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000331", "Gwarinpa", 9.0765, 7.3986, { rentMinorUnits: 300000000 });
    const scope = { tenantId: "neo-homes", actorId: listing.ownerParticipantId, ownerParticipantId: listing.ownerParticipantId, listingId: listing.id, conversationIdentity: listing.conversationIdentity };
    const matchInput = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "modern-cost-match", traceId: "modern-cost-match" };
    let currentVersion = listing.version;
    const revise = async (costs: RentalCostsInput, key: string) => {
      const review = await stageRentalCostReview(db, { ...scope, expectedVersion: currentVersion, requestKey: key, costs });
      const result = await confirmRentalCostReview(db, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true,
        onPublishedChange: async (tx, version) => {
          await queueHomesRentalCostChangeNotifications(tx, { ...matchInput, listingVersion: version });
          await evaluateHomesListingMatches(tx, { ...matchInput, sourceEventId: key });
        } });
      currentVersion = result.confirmedListingVersion!;
      return result;
    };
    const input = { ...extractRentalCosts("Rent is 3m\nService charge is 100k\nA/L is 25%\nInspection fee is 15K\nTotal package is 3,850,000", await listRentalFeeTypes(db)).input,
      rentPeriod: "annual", rentPeriods: 1, otherChargesConfirmed: true } as RentalCostsInput;
    await revise(input, "separate-inspection");
    const packageSearch = await seedSearch(db, "+2348000000332", "Gwarinpa", 385000000, true, "upfront");
    const rentSearch = await seedSearch(db, "+2348000000333", "Gwarinpa", 300000000, true, "rent_only");
    const rentScope = { tenantId: "neo-homes", participantId: rentSearch.participantId, actorId: "+2348000000333", subscriptionId: rentSearch.id, conversationIdentity: rentSearch.conversationIdentity };
    const matches = await evaluateHomesListingMatches(db, matchInput);
    assert.deepEqual(new Set(matches.eligible.map(m => m.subscriptionId)), new Set([packageSearch.id, rentSearch.id]));
    const packageMatch = matches.eligible.find(m => m.subscriptionId === packageSearch.id)!;
    const stale = await stageHomesInterest(db, { tenantId: "neo-homes", matchId: packageMatch.id, seekerParticipantId: packageSearch.participantId,
      actorId: "+2348000000332", conversationIdentity: packageSearch.conversationIdentity, sourceEventId: "package-interest-review", traceId: "package-interest-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    assert.match(stale.summary, /Total package: ₦3,850,000/);
    assert.match(stale.summary, /Inspection fee: ₦15,000 \(paid separately/);
    const included = structuredClone(input); included.charges[2]!.inclusion = "included"; included.enteredTotalPackage = "3,865,000";
    await revise(included, "included-inspection");
    const afterIncluded = await evaluateHomesListingMatches(db, matchInput);
    assert.deepEqual(afterIncluded.eligible.map(m => m.subscriptionId), [rentSearch.id]);
    await assert.rejects(confirmHomesInterest(db, { tenantId: "neo-homes", interestId: stale.interestId, seekerParticipantId: packageSearch.participantId,
      actorId: "+2348000000332", conversationIdentity: packageSearch.conversationIdentity, token: stale.token, confirmationEventId: "stale-cost-interest", traceId: "stale-cost-interest" }), /changed after interest review/);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id=$1", [stale.interestId]))?.status, "review");
    const interest = await stageHomesInterest(db, { tenantId: "neo-homes", matchId: afterIncluded.eligible[0]!.id, seekerParticipantId: rentSearch.participantId,
      actorId: rentScope.actorId, conversationIdentity: rentScope.conversationIdentity, sourceEventId: "rent-interest-review", traceId: "rent-interest-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    await confirmHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: rentSearch.participantId,
      actorId: rentScope.actorId, conversationIdentity: rentScope.conversationIdentity, token: interest.token, confirmationEventId: "current-cost-interest", traceId: "current-cost-interest" });
    const unknown = structuredClone(input); unknown.charges[0]!.amount = ""; unknown.enteredTotalPackage = "";
    const changed = await revise(unknown, "unconfirmed-service-charge");
    assert.equal(changed.breakdown.complete, false);
    assert.deepEqual((await evaluateHomesListingMatches(db, matchInput)).eligible, [], "Unknown mandatory charges require permission for both budget bases");
    const packageScope = { tenantId: "neo-homes", participantId: packageSearch.participantId, actorId: "+2348000000332", subscriptionId: packageSearch.id, conversationIdentity: packageSearch.conversationIdentity };
    const allowed = await updateHomesSearch(db, { ...packageScope, expectedVersion: packageSearch.version, allowIncompleteCosts: true, sourceEventId: "allow-incomplete", traceId: "allow-incomplete" });
    const resumed = await stageHomesSearchAction(db, { ...packageScope, action: "resume_search", expectedVersion: allowed.version, sourceEventId: "resume-review", traceId: "resume-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    await confirmHomesSearchAction(db, { ...packageScope, action: "resume_search", token: resumed.token, confirmationEventId: "resume-confirm", traceId: "resume-confirm" });
    const possible = await evaluateHomesListingMatches(db, matchInput);
    assert.deepEqual(possible.eligible.map(m => m.subscriptionId), [packageSearch.id]);
    assert.ok(possible.eligible[0]!.reasons.some(reason => /not confirmed|incomplete/i.test(reason)));
    const notices = await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE canonical_payload_json::jsonb->>'kind'='rental_cost_change'");
    assert.equal(notices.length, 1);
    await confirmRentalCostReview(db, { ...scope, reviewId: changed.id, digest: changed.digest, confirmed: true });
    assert.equal((await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE canonical_payload_json::jsonb->>'kind'='rental_cost_change'")).length, 1);
    const sent: WhatsAppOutboundMessage[] = [];
    const provider: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: "wamid.cost-change", rawPayload: {} }; } };
    // Only the worker that holds the notice may send it.
    await db.execute("UPDATE outbox_commands SET status='processing',lease_owner='fixture',lease_expires_at='2026-08-03T12:01:00.000Z' WHERE id=$1", [notices[0]!.id]);
    const command = await getOutboxCommand<HomesDomainNotificationCommandPayload>(db, notices[0]!.id);
    await deliverHomesDomainNotification(db, command, provider);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body!, /Total package.*paid separately/);
    assert.doesNotMatch(sent[0]!.body!, /9\.0765|7\.3986|2348000000331/);
    await db.execute("UPDATE homes_search_subscriptions SET expires_at='2026-08-03T11:59:00.000Z' WHERE id=$1", [rentSearch.id]);
    await deliverHomesDomainNotification(db, command, provider);
    assert.equal(sent.length, 1, "Delivery rechecks expiry");
    await queueHomesRentalCostChangeNotifications(db, { ...matchInput, listingVersion: currentVersion + 1 });
    assert.equal((await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE canonical_payload_json::jsonb->>'kind'='rental_cost_change'")).length, 1, "Queueing excludes expired searches");
  } finally { await db.close(); }
});

for (const finalParty of ["seeker", "lister"] as const) test(`final ${finalParty} consent waits for a concurrent rental cost edit and refuses its stale disclosure`, { timeout: 20000 }, async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const seeker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  let locked!: () => void; let release!: () => void; let started!: (pid: number) => void;
  const editorLocked = new Promise<void>(resolve => { locked = resolve; });
  const editorReleased = new Promise<void>(resolve => { release = resolve; });
  const confirmerStarted = new Promise<number>(resolve => { started = resolve; });
  let editing: Promise<unknown> | undefined;
  let confirming: Promise<PromiseSettledResult<unknown>> | undefined;
  try {
    const listing = await seedListing(db, "+2348000000341", "Gwarinpa", 9.0765, 7.3986);
    const search = await seedSearch(db, "+2348000000342", "Gwarinpa", 500000000, true, "upfront");
    const matchInput = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "concurrent-cost-match", traceId: "concurrent-cost-match" };
    const match = (await evaluateHomesListingMatches(db, matchInput)).eligible[0]!;
    const interest = await stageHomesInterest(db, { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: search.participantId, actorId: "+2348000000342", conversationIdentity: search.conversationIdentity, sourceEventId: "concurrent-interest-review", traceId: "concurrent-interest-review", expiresAt: "2026-08-03T12:30:00.000Z" });
    const scope = { tenantId: "neo-homes", ownerParticipantId: listing.ownerParticipantId, actorId: listing.ownerParticipantId, listingId: listing.id, conversationIdentity: listing.conversationIdentity };
    let finalToken = interest.token;
    if (finalParty === "lister") {
      await confirmHomesInterest(db, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId, actorId: "+2348000000342", conversationIdentity: search.conversationIdentity, token: interest.token, confirmationEventId: "seeker-first", traceId: "seeker-first" });
      finalToken = (await stageHomesListerConsent(db, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: listing.ownerParticipantId, actorId: scope.actorId, conversationIdentity: scope.conversationIdentity, expiresAt: "2026-08-03T12:30:00.000Z" })).token;
    }
    const review = await stageRentalCostReview(db, { ...scope, expectedVersion: listing.version, requestKey: "concurrent-cost-change", costs: { rent: "4m", rentPeriod: "annual", rentPeriods: 1, charges: [], enteredTotalPackage: "4m", otherChargesConfirmed: true } });
    editing = db.transaction(async tx => {
      await tx.queryOne("SELECT id FROM homes_listings WHERE id=$1 FOR UPDATE", [listing.id]);
      locked(); await editorReleased;
      await confirmRentalCostReview(tx, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true, onPublishedChange: async (transaction) => { await evaluateHomesListingMatches(transaction, matchInput); } });
    });
    await editorLocked;
    confirming = seeker.transaction(async tx => {
      started((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      if (finalParty === "lister") return await confirmHomesListerConsent(tx, { tenantId: "neo-homes", matchId: match.id, interestId: interest.interestId, listerParticipantId: listing.ownerParticipantId, actorId: scope.actorId, conversationIdentity: scope.conversationIdentity, token: finalToken, confirmationEventId: "concurrent-lister-consent", traceId: "concurrent-lister-consent" });
      return await confirmHomesInterest(tx, { tenantId: "neo-homes", interestId: interest.interestId, seekerParticipantId: search.participantId,
        actorId: "+2348000000342", conversationIdentity: search.conversationIdentity, token: finalToken, confirmationEventId: "concurrent-interest", traceId: "concurrent-interest" });
    }).then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason }));
    const pid = await confirmerStarted;
    const deadline = performance.now() + 5000;
    let blocked = false;
    while (performance.now() < deadline) {
      blocked = (await observer.queryOne<{ blocked: boolean }>("SELECT wait_event_type='Lock' AS blocked FROM pg_stat_activity WHERE pid=$1", [pid]))?.blocked ?? false;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, "Final interest must actually wait for the cost edit's listing lock");
    release(); await editing;
    const result = await confirming;
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.match(String(result.reason), /changed after interest review|changed before introduction consent/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introduction_consents WHERE party='lister'"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_introductions"))?.count, 0);
  } finally {
    release();
    await Promise.allSettled([editing, confirming].filter(Boolean));
    await seeker.close(); await observer.close(); await db.close();
  }
});


test("long cost disclosures stay complete in app data and cannot create oversized WhatsApp interest confirmations", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T12:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000361", "Gwarinpa", 9.0765, 7.3986);
    const scope = { tenantId: "neo-homes", actorId: listing.ownerParticipantId, ownerParticipantId: listing.ownerParticipantId, listingId: listing.id, conversationIdentity: listing.conversationIdentity };
    const matchInput = { tenantId: "neo-homes", listingId: listing.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "long-cost-match", traceId: "long-cost-match" };
    const costs = { rent: "3.5m", rentPeriod: "annual" as const, rentPeriods: 1, enteredTotalPackage: "3.5m", otherChargesConfirmed: true,
      charges: Array.from({ length: 30 }, (_, index) => ({ feeTypeId: "other", feePolicyVersion: 1, customName: `Disclosed estate charge ${index + 1} for shared building facilities and maintenance`, explanation: "A synthetic disclosed charge paid separately.", amount: "1000", inclusion: "separate" as const, paymentStage: "before_move_in", refundable: false })) };
    const review = await stageRentalCostReview(db, { ...scope, expectedVersion: listing.version, requestKey: "long-costs", costs });
    await confirmRentalCostReview(db, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true, onPublishedChange: async tx => { await evaluateHomesListingMatches(tx, matchInput); } });
    const search = await seedSearch(db, "+2348000000362", "Gwarinpa", 400000000, true, "upfront");
    const match = (await evaluateHomesListingMatches(db, matchInput)).eligible[0]!;
    const alert = await db.queryOne<{ outbox_command_id: string }>("SELECT outbox_command_id FROM homes_match_alerts WHERE match_id=$1", [match.id]);
    const sent: WhatsAppOutboundMessage[] = [];
    const provider: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: "wamid.long-costs", rawPayload: {} }; } };
    await deliverHomesMatchAlert(db, await getOutboxCommand<HomesMatchAlertCommandPayload>(db, alert!.outbox_command_id), provider);
    assert.ok(sent[0]!.body!.length <= 1024);
    assert.match(sent[0]!.body!, /Total package: ₦3,500,000/);
    assert.match(sent[0]!.body!, /review every included charge and charge paid separately/);
    const interest = await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: search.conversationIdentity, routeId: "homes-primary",
      sourceEventId: "long-interest", traceId: "long-interest", provider: mockWhatsAppProvider,
      event: { eventId: "long-interest", providerMessageId: "long-interest", fromPhoneNumber: "+2348000000362", messageType: "text", body: `homes:interest:${match.id}`, rawPayload: {} } });
    assert.equal(interest.outcome, "homes_interest_review_in_app");
    assert.equal(interest.message.messageType, "text");
    assert.equal(interest.message.interactive, undefined);
    const detail = await processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: search.conversationIdentity, routeId: "homes-primary",
      sourceEventId: "long-detail", traceId: "long-detail", provider: mockWhatsAppProvider,
      event: { eventId: "long-detail", providerMessageId: "long-detail", fromPhoneNumber: "+2348000000362", messageType: "text", body: `homes:costs:${match.id}`, rawPayload: {} } });
    assert.equal(detail.outcome, "homes_property_costs_in_app");
    const snapshot = JSON.parse(String((await db.queryOne("SELECT rental_costs_json FROM homes_listings WHERE id=$1", [listing.id]))!.rental_costs_json));
    assert.equal(snapshot.charges.length, 30);
  } finally { await db.close(); }
});

test("Commerce property watch keeps the rental criteria, verifies consent and never queues a Homes send", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T11:00:00.000Z") });
  const { propertyWatch, propertyWatchIntent } = await import("../../../whatsapp/neo-commerce/src/property-watch");
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const phone = "+2348100599001";
    const userId = (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id;
    const scope = { tenantId: "neo", routeId: "commerce-primary", homesBrowseTenantId: "neo-homes", userId, phone, now: "2026-08-03T11:00:00.000Z" };
    let count = 0;
    const { simulatedWatchRegistration, simulatePropertyAlert, simulatePropertyWatchPass } = await import("../../../whatsapp/neo-commerce/src/property-watch-worker");
    const { setNotificationPurposeConsent, setNotificationPreferences, notificationRouteBinding, getNotificationPermission, recordNotificationIngress } = await import("../src/shared/notifications/preferences");
    const { defineChannelRoute } = await import("../src/shared/platform/channel-routing");
    const route = defineChannelRoute({
      schemaVersion: "neo-channel-route-v1", routeId: scope.routeId, channel: "whatsapp", provider: "meta",
      accountId: "test-business", addressId: "test-number", tenantId: scope.tenantId, domain: "commerce", environment: "test",
      eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
      operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
        featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
    });
    const audience = { userId, route, homesTenantId: scope.homesBrowseTenantId };
    const register = simulatedWatchRegistration(audience);
    const registrations: string[] = [];
    const { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } = await import("../src/shared/identity");
    const { receiveInboxEvent } = await import("../src/shared/durable-queue");
    async function inbound(body: string, sender = phone, routeId = route.routeId, interactive = false) {
      const eventId = "property-" + ++count;
      const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
        providerEventId: routeId + ":" + eventId, conversationKey: routeId + ":" + sender, now: scope.now,
        payload: { eventId, fromPhoneNumber: sender, channelRoute: { ...route, routeId }, body,
          messageType: interactive ? "interactive" : "text" } });
      return { eventId, context: canonicalEntryFromVerifiedRoute(route, sender, event.id)! };
    }
    const turn = async (text: string, choiceId?: string, deliveryAvailable = true, worker = true) => {
      const receipt = await inbound(choiceId ?? text, phone, route.routeId, !!choiceId);
      return db.transaction(tx => propertyWatch(tx, {
        ...scope, text, choiceId, deliveryAvailable, ...receipt,
        registerWatch: worker ? async (tx, watch) => { await register(tx, watch); registrations.push(watch.id); } : undefined,
      }));
    };
    const question = "I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.";
    const follow = "Okay, can you please watch out for any one and let me know when it’s available?";
    const newFlat = "new 3 bedroom flat in Wuse under 2m";
    const searches = () => db.query("SELECT * FROM homes_search_subscriptions ORDER BY id");
    const beforeBrief = await searches();
    for (const text of [newFlat, "new 3 bedroom flat in Wuse, budget 2,000,000"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true, text);
      assert.match((await turn(text))!.body, /3 bedroom flat in Wuse.*2,000,000 a year.*nothing was saved/is);
    }
    const unclear = "new 2 bedroom flat for rent in Wuse";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: unclear }), true);
    assert.match((await turn(unclear))!.body, /looking.*rent.*offering.*nothing was saved/is);
    assert.deepEqual(await searches(), beforeBrief);
    for (const text of ["new 2 bedroom flat for rent by owner in Wuse", "new 2 bedroom flat in Wuse for sale",
      "new 3 bedroom flat in Wuse selling for under 2m", "new 3 bedroom flat in Wuse going for under 2m",
      "new 3 bedroom flat in Wuse available, budget 2m", "new flat shoes in Wuse under 2m",
      "new 3 bedroom flat in 12 Main Street under 2m", "new 3 bedroom flat in Wuse under 2m, call 08000000000",
      "new 3 bedroom flat in Wuse by owner under 2m", "new 3 bedroom flat in Wuse available under 2m",
      "new 3 bedroom flat in Main Street under 2m", "new phone in Wuse under 2m", "Happy new year 2027"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), false, text);
      assert.equal(await turn(text), undefined, text);
    }
    assert.equal(await propertyWatchIntent(db, { ...scope, text: follow }), false);
    assert.deepEqual((await turn("I’m looking for an apartment."))?.choices?.map(c => c.title), ["Rent", "Buy", "Short stay"]);
    assert.deepEqual(await db.query("SELECT id FROM homes_participants"), []);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "Buy", now: "2026-08-03T11:16:00.000Z" }), false);
    for (const option of ["Buy", "Short stay", "Rent"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text: option }), true);
      assert.match((await turn(option))!.body, option === "Rent" ? /yearly rent/ : /only check long-term rentals/);
    }
    const options = await turn("I’m looking for an apartment.");
    for (const index of [1, 2, 0]) {
      const choiceId = options!.choices![index].id;
      assert.equal(await propertyWatchIntent(db, { ...scope, choiceId }), true);
      assert.match((await turn("", choiceId))!.body, index === 0 ? /yearly rent/ : /only check long-term rentals/);
    }
    for (const text of ["I want flat shoes", "I want a flat-screen TV", "I'm looking for a flat iron",
      "I want flat black shoes", "I need studio headphones", "I have a flat at Lekki, budget 3m",
      "I want to list a flat in Lekki, budget 3m", "2 bed flat around Gwarinpa available, budget 2m",
      "I'm offering a 2 bedroom flat in Yaba", "I want to let my 2 bedroom flat in Yaba",
      "I’m looking for a tenant for my 2 bedroom flat in Yaba", "2 bedroom flat to let in Yaba",
      "I want to rent out my 2 bedroom flat", "2 bedroom flat to let in Yaba, need a serious tenant",
      "Flat to let in Yaba, looking for a reliable tenant"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), false);
      assert.equal(await turn(text), undefined);
    }
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "I want a flat in Karsana" }), true);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "I need a flat in Lekki, I have a budget of 3m" }), true);
    const short = "one-bedroom in Karsana, 3m";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "Buy" }), false);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: short, routeId: "other" }), false);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: short }), true);
    assert.match((await turn(short, undefined, false))!.body, /Karsana.*3,000,000/);
    for (const unrelated of ["flat at Lekki", "flat, budget 3m", "studio headphones at Lekki, budget 3m",
      "flat shoes in Lekki, budget 3m", "2 bed flat around Gwarinpa, budget 2m for sale"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text: unrelated }), false, unrelated);
      assert.equal(await turn(unrelated), undefined);
    }
    for (const [text, expected] of [
      ["2 bed flat around Gwarinpa, budget 2m", /2 bed flat in Gwarinpa, up to ₦2,000,000/i],
      ["flat at Lekki, budget 3m", /flat in Lekki, up to ₦3,000,000/i],
      ["I'm looking for a 2 bed flat around Gwarinpa, budget 3m", /2 bed flat in Gwarinpa, up to ₦3,000,000/i],
      ["I'm looking for a flat at Lekki, my budget is 3m", /flat in Lekki, up to ₦3,000,000/i],
    ] as const) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true, text);
      assert.match((await turn(text, undefined, false))!.body, expected);
    }
    for (const text of ["I'm looking for a flat to let in Yaba", "I'm looking for a flat in Surulere",
      "I want to let you know I need a 2 bedroom flat in Yaba", "I’m a tenant looking for a flat to let in Yaba"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true, text);
      assert.match((await turn(text))!.body, /yearly rent limit/i, text);
    }
    const toLet = "I'm looking for a 2 bedroom flat to let in Yaba";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: toLet }), true);
    assert.match((await turn(toLet))!.body, /yearly rent limit/i);
    const offering = "I'm looking for a 2 bedroom flat in Yaba, offering 2m per year";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: offering }), true);
    assert.match((await turn(offering))!.body, /2 bedroom flat in Yaba, up to ₦2,000,000/i);
    const completePrevious = () => db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE provider_event_id=$2",
      [scope.now, route.routeId + ":property-" + count]);
    const replaceDraft = async (request: string, delivery = true, worker = true, tap = false) => {
      const before = await searches();
      const preview = await turn(request, undefined, delivery, worker);
      assert.deepEqual(preview!.choices!.map(c => c.title), ["Replace search", "Keep search"]);
      assert.deepEqual(await searches(), before);
      await completePrevious();
      return tap ? turn("", preview!.choices![0].id, delivery, worker) : turn("Replace search", undefined, delivery, worker);
    };
    const disabled = await replaceDraft(question, true, false);
    assert.deepEqual(disabled!.choices!.map(c => c.title), ["Edit search", "Nearby areas"]);
    assert.match(disabled!.body, /alerts aren’t available/i);
    const findOne = "Let me know when you find one.";
    const stopMonitoring = "Stop monitoring the apartment.";
    await db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE provider_event_id=$2", [scope.now, route.routeId + ":property-" + count]);
    const next = await inbound(findOne);
    const probe = { ...scope, text: findOne, inboundEventId: next.context.inboundEventId };
    assert.equal(await propertyWatchIntent(db, probe), true);
    assert.equal(await propertyWatchIntent(db, { ...probe, homesBrowseTenantId: undefined }), true);
    assert.equal(await propertyWatchIntent(db, { ...probe, now: "2026-08-03T11:16:00.000Z" }), false);
    assert.equal(await propertyWatchIntent(db, { ...probe, routeId: "other" }), false);
    assert.equal(await propertyWatchIntent(db, { ...probe, userId: "other" }), false);
    assert.match((await propertyWatch(db, { ...scope, ...next, text: findOne }))!.body, /Karsana.*alerts aren’t available/is);
    await inbound("Find me black sneakers under ₦20,000.");
    assert.equal(await propertyWatchIntent(db, { ...probe, inboundEventId: (await inbound(findOne)).context.inboundEventId }), false);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: stopMonitoring }), true);
    assert.match((await turn(stopMonitoring))!.body, /no property alerts are active/i);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "Stop monitoring my order." }), false);
    const savedRows = () => db.query("SELECT id,status,version,area_label,notification_consent FROM homes_search_subscriptions ORDER BY id");
    const saved = await savedRows();
    for (const text of ["Stop monitoring my apartment.", "Please stop monitoring the apartment.", "Stop monitoring the flat.",
      "Stop monitoring the apartment, please.", "Stop monitoring the apartment please."]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true);
      assert.match((await turn(text))!.body, /no property alerts are active/i);
    }
    assert.match((await turn("Stop looking for an apartment in Wuse."))!.body, /^Should I stop looking for this home: .* in Karsana.*Nothing has changed yet\.$/);
    assert.deepEqual(await savedRows(), saved);
    const nearbyButton = disabled!.choices![1];
    const nearbyPrompt = await turn("", nearbyButton.id, false);
    assert.match(nearbyPrompt!.body, /which nearby area or city.*Karsana.*no alerts/is);
    await completePrevious();
    const cityText = "Is there any area listed in abuja?";
    const cityReceipt = await inbound(cityText);
    const cityProbe = { ...scope, text: cityText, inboundEventId: cityReceipt.context.inboundEventId };
    assert.equal(await propertyWatchIntent(db, cityProbe), true);
    assert.equal(await propertyWatchIntent(db, { ...cityProbe, homesBrowseTenantId: "elsewhere" }), false);
    assert.equal(await propertyWatchIntent(db, { ...cityProbe, routeId: "other" }), false);
    assert.equal(await propertyWatchIntent(db, { ...cityProbe, now: "2026-08-03T11:16:00.000Z" }), false);
    assert.equal(await propertyWatchIntent(db, { ...cityProbe, text: "Are there any shoes listed in Abuja?" }), false);
    const cityReply = await propertyWatch(db, { ...scope, ...cityReceipt, text: cityText });
    assert.match(cityReply!.body, /no published rentals.*one-bedroom.*Karsana.*3,000,000.*no alerts/is);
    assert.deepEqual(await savedRows(), saved);
    await turn("", nearbyButton.id, false);
    await completePrevious();
    const areaText = "What about the area Gwarinpa?";
    const areaEvent = await inbound(areaText);
    const areaProbe = { ...scope, text: areaText, inboundEventId: areaEvent.context.inboundEventId };
    assert.equal(await propertyWatchIntent(db, areaProbe), true);
    assert.equal(await propertyWatchIntent(db, { ...areaProbe, routeId: "other" }), false);
    assert.equal(await propertyWatchIntent(db, { ...areaProbe, homesBrowseTenantId: "elsewhere" }), false);
    assert.equal(await propertyWatchIntent(db, { ...areaProbe, now: "2026-08-03T11:16:00.000Z" }), false);
    for (const text of ["STOP", "What about my order?", "What about delivery?", "Cancel", "Show my reminders", "Try sneakers instead",
      "Try Black Sneakers instead", "What about Champions League?", "What about tomorrow?", "What about iPhone?", "Hello", "Good morning", "Hi", "Data", "Airtime", "Recharge", "Jobs", "Sorry", "Nevermind", "Bye", "Cool", "Tecno 12", "Show my cart", "What about shoes?", "Wuse Avenue 2", "12 Main Street", "Wuse 08012345678"])
      assert.equal(await propertyWatchIntent(db, { ...areaProbe, text }), false, text);
    assert.equal(await propertyWatchIntent(db, { ...areaProbe, text: "try the area gwarinpa instead" }), true);
    const preview = await propertyWatch(db, { ...scope, ...areaEvent, text: areaText });
    assert.match(preview!.body, /one-bedroom apartment in Gwarinpa.*3,000,000.*estate.*Karsana/is);
    assert.deepEqual(await savedRows(), saved);
    await completePrevious();
    await inbound("Hello");
    await completePrevious();
    const unrelated = await inbound(areaText);
    assert.equal(await propertyWatchIntent(db, { ...areaProbe, inboundEventId: unrelated.context.inboundEventId }), false);
    const followLast = async () => {
      await db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE provider_event_id=$2", [scope.now, route.routeId + ":property-" + count]);
      const text = "Please let me know when you find one.";
      const receipt = await inbound(text);
      assert.equal(await propertyWatchIntent(db, { ...scope, text, inboundEventId: receipt.context.inboundEventId }), true);
      return (await propertyWatch(db, { ...scope, ...receipt, text }))!.body;
    };
    await turn("I need an apartment.");
    await turn("Rent");
    assert.match((await turn("one bedroom apartment in lekki phase 1\npreferably in an estate, rent ₦3m per year"))!.body, /one bedroom apartment in lekki phase 1, up to ₦3,000,000/i);
    await turn("I need an apartment.");
    assert.doesNotMatch(await followLast(), /Karsana/);
    await turn("Rent");
    const twoBed = "2 bedroom in Karsana, 3m a year";
    assert.match((await replaceDraft(twoBed, false, true, true))!.body, /2 bedroom.*Karsana/i);
    assert.match(await followLast(), /Karsana.*alerts aren’t available/is);
    await turn("I need an apartment.");
    await turn("Rent");
    const repeated = await searches();
    assert.deepEqual((await turn(twoBed, undefined, false))!.choices!.map(c => c.title), ["Edit search", "Nearby areas"]);
    assert.deepEqual(await searches(), repeated);
    await replaceDraft(question);
    await completePrevious();
    assert.equal(await propertyWatchIntent(db, { ...scope, text: "Notify me" }), true);
    assert.match((await turn("Notify me"))!.body, /move/i);
    const obsolete = await turn("Flexible");
    assert.equal(obsolete!.choices![0].title, "Allow alerts");
    await turn(stopMonitoring);
    await turn("", obsolete!.choices![0].id);
    await turn("Confirm watch");
    assert.equal(registrations.length, 0);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active' OR notification_consent"), []);
    const catalogue = "Are there any properties listed on Neo yet?";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: catalogue }), true);
    assert.match((await turn(catalogue, undefined, false))!.body, /Neo.*Karsana/s);
    const permission = () => getNotificationPermission(db, userId, "purpose", "apartment_match_alerts");
    assert.equal(await permission(), undefined);
    const answer = await turn(question);
    assert.match(answer!.body, /Karsana/);
    assert.match(answer!.body, /3,000,000/);
    assert.match(answer!.body, /no published rentals/i);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: follow }), true);
    assert.equal(await propertyWatchIntent(db, { ...scope, routeId: "other", text: follow }), false);
    assert.match((await turn(follow))!.body, /move/i);
    scope.now = "2026-08-03T23:30:00.000Z";
    assert.match((await turn("2026-08-03"))!.body, /future move-in/);
    const review = await turn("Flexible");
    assert.match(review!.body, /estate/i);
    assert.match(review!.body, /apartment alerts.*WhatsApp.*Stop apartment alerts/i);
    assert.equal(review!.choices![0].title, "Allow alerts");
    assert.equal(await permission(), undefined);
    assert.match(review!.body, /Cancel property watch.*only this search.*Stop apartment alerts.*all apartment alerts/i);
    const clarification = await turn("Confirm watch");
    assert.match(clarification!.body, /Allow alerts/i);
    assert.doesNotMatch(clarification!.body, /no longer current|expired|watching/i);
    assert.equal(clarification!.choices![0].id, review!.choices![0].id);
    assert.equal(await permission(), undefined);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR notification_consent_at IS NOT NULL"), []);
    assert.equal(registrations.length, 0);
    const id = review!.choices![0].id;
    assert.match((await turn("", id, false))!.body, /not|unavailable|can.t/i);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
    const valid = await inbound(id, phone, route.routeId, true);
    const unknown = canonicalEntryFromVerifiedRoute(route, phone, "00000000-0000-4000-8000-000000000000")!;
    const wrongSender = await inbound(id, "+2348100599099", route.routeId, true);
    for (const invalid of [
      { ...valid, context: unknown }, { ...valid, eventId: "unknown" }, { ...valid, context: { ...valid.context } },
      wrongSender, { ...wrongSender, context: canonicalEntryFromVerifiedRoute(route, phone, wrongSender.context.inboundEventId) },
      await inbound(id, phone, "wrong-route", true),
      await inbound("Cancel watch"), await inbound(id),
    ]) {
      const reply = await db.transaction(tx => propertyWatch(tx, { ...scope, ...invalid, choiceId: id,
        deliveryAvailable: true, registerWatch: register }));
      assert.match(reply!.body, /couldn’t verify/i);
      assert.equal(await permission(), undefined);
      assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
    }
    await assert.rejects(db.transaction(tx => propertyWatch(tx, { ...scope, choiceId: id, deliveryAvailable: true,
      ...valid, registerWatch: async () => { throw new Error("worker unavailable"); } })), /worker unavailable/);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active' OR notification_consent"), []);
    assert.equal(await permission(), undefined, "failed handoff rolls permission back");
    assert.match((await turn("", id))!.body, /watching/i);
    assert.equal((await permission())?.granted, true);
    await turn("", id);
    const rows = await db.query<{id:string}>("SELECT id FROM homes_search_subscriptions WHERE status='active' AND notification_consent");
    assert.equal(rows.length, 1);
    assert.deepEqual(registrations, [rows[0].id]);
    const activeSearches = await searches();
    assert.match((await turn(newFlat))!.body, /Wuse.*nothing was saved/is);
    assert.deepEqual(await searches(), activeSearches);
    const activeBefore = await savedRows();
    assert.match((await turn("Stop looking for an apartment in Wuse."))!.body, /^Should I stop looking for this home: .* in Karsana.*Nothing has changed yet\.$/);
    assert.deepEqual(await savedRows(), activeBefore);
    const second = "two-bedroom in Lugbe, 4m, notify me";
    assert.match((await turn(second))!.body, /Lugbe.*4,000,000/s);
    assert.match((await turn("Notify me", undefined, false))!.body, /unavailable|aren’t available/i);
    assert.deepEqual(await db.query("SELECT area_label FROM homes_search_subscriptions WHERE status='active'"), [{ area_label: "Karsana" }]);
    const listing = await seedListing(db, "+2348100599002", "Karsana, Abuja", 9.1, 7.3,
      { apartmentType: "One-bedroom flat", rentMinorUnits: 300000000 });
    assert.match((await turn(catalogue))!.body, /Yes.*Karsana/s);
    const evaluate = () => evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id, subscriptionId: rows[0].id,
      routeId: "homes-primary", channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" },
      sourceEventId: "synthetic", traceId: "watch", now: scope.now });
    assert.equal((await evaluate()).eligible.length, 1);
    assert.equal((await evaluate()).queuedAlerts, 0);
    assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts"), []);
    const matchId = (await evaluate()).eligible[0].id;
    const now = "2026-08-04T09:00:00.000Z";
    const capture = () => simulatePropertyAlert(db, audience, matchId, now);
    assert.equal(await capture(), false, "missing inbound window");
    await db.execute("INSERT INTO neo_notification_windows(participant_id,route_id,route_binding,last_inbound_at) VALUES ($1,$2,$3,$4)",
      [userId, route.routeId, notificationRouteBinding(route), scope.now]);
    for (const rotation of [{ accountId: "other" }, { addressId: "other" }, { environment: "production" },
      { tenantId: "other" }, { routeId: "other" }, { enabled: false }, { provider: "" }]) {
      assert.equal(await simulatePropertyAlert(db, { ...audience, route: { ...route, ...rotation } }, matchId, now), false);
    }
    assert.equal(await simulatePropertyAlert(db, { ...audience, homesTenantId: "other" }, matchId, now), false);
    assert.equal(await simulatePropertyAlert(db, audience, matchId, "2026-08-05T09:00:00.000Z"), false);
    await setNotificationPurposeConsent(db, userId, "apartment_match_alerts", false);
    assert.equal(await capture(), false);
    await setNotificationPurposeConsent(db, userId, "apartment_match_alerts", true);
    await db.execute("UPDATE homes_listings SET rent_minor_units=300000001 WHERE id=$1", [listing.id]);
    assert.equal(await capture(), false);
    await db.execute("UPDATE homes_listings SET rent_minor_units=300000000 WHERE id=$1", [listing.id]);
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    const openWorker = () => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const other = openWorker();
    try {
      const counts = await Promise.all([simulatePropertyWatchPass(db, audience, now), simulatePropertyWatchPass(other, audience, now)]);
      assert.deepEqual(counts.sort(), [0, 1]);
    } finally { await other.close(); }
    const restarted = openWorker();
    try { assert.equal(await simulatePropertyWatchPass(restarted, audience, now), 0); } finally { await restarted.close(); }
    assert.equal(await capture(), false);
    assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts"), []);
    await db.execute("UPDATE homes_listings SET rent_minor_units=300000001 WHERE id=$1", [listing.id]);
    assert.equal((await evaluate()).eligible.length, 0);
    await db.execute("UPDATE homes_listings SET rent_minor_units=300000000, apartment_type='Studio' WHERE id=$1", [listing.id]);
    assert.equal((await evaluate()).eligible.length, 0);
    await db.execute("UPDATE homes_listings SET apartment_type='One-bedroom flat',status='withdrawn' WHERE id=$1", [listing.id]);
    assert.equal((await evaluate()).eligible.length, 0);
    const updates = "Any updates on the apartment?";
    const edit = "Actually make it ₦3.5m.";
    const pause = "Pause my property alerts.";
    const stop = "Stop looking for the apartment, I’ve found one.";
    for (const text of [updates, edit, pause, stop]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true, text);
      assert.equal(await propertyWatchIntent(db, { ...scope, routeId: "other", text }), false);
    }
    assert.match((await turn(updates))!.body, /3,000,000/);
    const old = await turn("Actually make it ₦4m");
    const change = await turn(edit);
    assert.match(change!.body, /3,500,000/);
    assert.match(change!.body, /Karsana/);
    await turn("", old!.choices![0].id);
    assert.match((await turn(updates))!.body, /3,000,000/);
    const confirm = change!.choices![0].id;
    assert.match((await turn("", confirm))!.body, /3,500,000/);
    await turn("", confirm);
    assert.match((await turn(updates))!.body, /3,500,000/);
    await db.execute("UPDATE homes_listings SET status='published',rent_minor_units=350000000 WHERE id=$1", [listing.id]);
    assert.equal((await evaluate()).eligible.length, 1);
    assert.doesNotMatch((await turn(updates))!.body, /couldn.t verify/i);
    const pendingMatch = (await evaluate()).eligible[0].id;
    assert.notEqual(pendingMatch, matchId);
    await db.execute(`INSERT INTO homes_search_subscriptions
      SELECT (jsonb_populate_record(NULL::homes_search_subscriptions,
        to_jsonb(s) || jsonb_build_object('id','second-watch','source_event_id','second-event','area_label','Other area'))).*
      FROM homes_search_subscriptions s WHERE s.status='active'`);
    const both = await savedRows();
    assert.equal(both.length, 2);
    for (const text of [stopMonitoring, "Cancel property watch.", "Pause property alerts.", "Stop looking for the apartment."]) {
      assert.match((await turn(text))!.body, /more than one apartment search.*nothing changed/i);
      assert.deepEqual(await savedRows(), both);
      assert.equal((await permission())?.granted, true);
    }
    await db.execute("DELETE FROM homes_search_subscriptions WHERE id='second-watch'");
    assert.match((await turn(stopMonitoring))!.body, /paused/i);
    assert.equal((await permission())?.granted, true);
    assert.match((await turn(pause))!.body, /paused/i);
    assert.equal(await simulatePropertyAlert(db, audience, pendingMatch, now), false);
    await turn("Actually make it ₦4m");
    assert.match((await turn("Keep old rent"))!.body, /3,500,000/);
    await turn("Actually make it ₦4m");
    assert.match((await turn("Confirm rent"))!.body, /remain paused/i);
    assert.equal((await evaluate()).eligible.length, 0);
    assert.match((await turn(updates))!.body, /paused/i);
    assert.match((await turn(second))!.body, /Lugbe/);
    for (const unrelated of ["Let me know when my parcel arrives", "Notify me when the iPhone is back in stock"]) {
      assert.equal(await propertyWatchIntent(db, { ...scope, text: unrelated }), false);
      assert.equal(await turn(unrelated), undefined);
      assert.equal((await evaluate()).eligible.length, 0);
    }
    await turn("I’m looking for an apartment.");
    await turn("Rent");
    assert.match((await turn(updates))!.body, /paused/i);
    const resume = "Resume my property alerts.";
    assert.equal(await propertyWatchIntent(db, { ...scope, text: resume }), true);
    assert.match((await turn(resume, undefined, false))!.body, /unavailable|aren’t available/i);
    assert.equal((await evaluate()).eligible.length, 0);
    assert.match((await turn(resume))!.body, /resumed/i);
    assert.equal((await evaluate()).eligible.length, 1);
    await turn(pause);
    assert.match((await turn("Notify me"))!.body, /resumed/i);
    assert.equal(await simulatePropertyWatchPass(db, audience, now), 0);
    assert.ok(await db.queryOne(`SELECT m.id FROM homes_matches m JOIN homes_search_subscriptions s
      ON m.subscription_id=s.id AND m.subscription_version=s.version WHERE s.id=$1 AND m.listing_id=$2`, [rows[0].id, listing.id]));
    await seedListing(db, "+2348100599003", "Karsana, Abuja", 9.1, 7.3,
      { apartmentType: "One-bedroom flat", rentMinorUnits: 450000000 });
    await turn("Actually make it ₦5m");
    assert.match((await turn("Confirm rent"))!.body, /5,000,000/);
    assert.equal(await simulatePropertyWatchPass(db, audience, now), 1, "only the newly affordable home");
    assert.equal(await simulatePropertyWatchPass(db, audience, now), 0);
    assert.equal((await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_simulated'")).length, 2);
    await setNotificationPurposeConsent(db, userId, "apartment_match_alerts", false);
    await turn("Actually make it ₦6m");
    assert.match((await turn("Confirm rent"))!.body, /6,000,000.*paused/i);
    assert.match((await turn(resume))!.body, /unavailable/i);
    assert.equal((await evaluate()).eligible.length, 0);
    await setNotificationPreferences(db, userId, { optedOut: true });
    assert.match((await turn(resume))!.body, /unavailable/i);
    assert.match((await turn(stop))!.body, /stopped/i);
    assert.match((await turn(question))!.body, /alerts aren’t available/i);
    await turn(stop);
    assert.equal(await propertyWatchIntent(db, { ...scope, text: edit }), false);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='paused'"), []);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
    await setNotificationPreferences(db, userId, { optedOut: false });
    await setNotificationPurposeConsent(db, userId, "apartment_match_alerts", true);
    await turn(question);
    await turn("Notify me");
    const confirmationButton = (await turn("Flexible"))!.choices![0];
    assert.equal(confirmationButton.title, "Confirm watch");
    await turn(stopMonitoring);
    await turn("", confirmationButton.id);
    await turn("Confirm watch");
    assert.equal((await permission())?.granted, true);
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
    assert.deepEqual(await db.query("SELECT id FROM platform_pending_confirmations WHERE action_type='property_watch' AND status='awaiting_confirmation' AND actor_id=$1", [userId]), []);
    for (const text of ["Stop looking for the apartment please.", "Please stop looking for the apartment.",
      "Stop looking for my apartment.", "Stop looking for the flat."]) {
      await turn("Notify me");
      await turn("Flexible");
      await turn("Confirm watch");
      assert.equal((await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'")).length, 1);
      assert.equal(await propertyWatchIntent(db, { ...scope, text }), true, text);
      assert.match((await turn(text))!.body, /stopped looking/i, text);
      assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
      await turn(question);
    }
    for (const [index, command] of ([{ kind: "stop_purpose", purpose: "apartment_match_alerts" },
      { kind: "stop_all" }, { kind: "stop_marketing" }, { kind: "stop_all" }] as const).entries()) {
      const otherPhone = "+234810059901" + index;
      const otherId = (await createUser(db, { phoneNumber: otherPhone, roles: ["buyer"] })).id;
      const otherTurn = (text: string) => db.transaction(tx => propertyWatch(tx, {
        ...scope, userId: otherId, text, eventId: "other-" + ++count, deliveryAvailable: true,
        registerWatch: simulatedWatchRegistration({ ...audience, userId: otherId }),
      }));
      await otherTurn(question);
      await otherTurn("Notify me");
      assert.equal((await otherTurn("Flexible"))!.choices![0].title, "Allow alerts");
      const confirmation = await inbound("Allow alerts", otherPhone);
      // Provider time can lag behind the review even when STOP arrived after confirmation.
      const occurredAt = new Date(Date.parse(scope.now) - 1000).toISOString();
      const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
        providerEventId: "watch-stop-" + index, conversationKey: otherPhone, payload: {}, now: scope.now });
      await recordNotificationIngress(db, event, { phone: otherPhone, routeId: route.routeId,
        routeBinding: notificationRouteBinding(route), command, occurredAt });
      if (index === 3) {
        const later = new Date(Date.parse(scope.now) + 1000).toISOString();
        const start = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
          providerEventId: "watch-start", conversationKey: otherPhone, payload: {}, now: later });
        await recordNotificationIngress(db, start.event, { phone: otherPhone, routeId: route.routeId,
          routeBinding: notificationRouteBinding(route), command: { kind: "opt_in" }, occurredAt: later });
      }
      const refused = await db.transaction(tx => propertyWatch(tx, { ...scope, ...confirmation, userId: otherId,
        text: "Allow alerts", deliveryAvailable: true, registerWatch: simulatedWatchRegistration({ ...audience, userId: otherId }) }));
      assert.match(refused!.body, /aren’t available|couldn’t verify/i);
      assert.notEqual((await getNotificationPermission(db, otherId, "purpose", "apartment_match_alerts"))?.granted, true);
      assert.equal((await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'")).length, 0);
    }
    const concurrent = openWorker();
    try {
      const phone = "+2348100599020";
      const userId = (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id;
      const register = simulatedWatchRegistration({ ...audience, userId });
      const verifiedTurn = async (text: string) => {
        const { context, eventId } = await inbound(text, phone);
        return db.transaction(async tx => {
          assert.equal((await resolveCanonicalParticipant(tx, context))?.userId, userId);
          return propertyWatch(tx, { ...scope, userId, text, context, eventId, deliveryAvailable: true,
            registerWatch: async (held, watch) => {
              await register(held, watch);
              assert.equal(await concurrent.tryWithAdvisoryLock!(`canonical-participant:${phone}`, () => true), undefined);
              const { event } = await receiveInboxEvent(concurrent, { provider: "meta", eventType: "whatsapp_message",
                providerEventId: "concurrent-stop", conversationKey: phone, payload: {}, now: scope.now });
              await recordNotificationIngress(concurrent, event, { phone, routeId: route.routeId,
                routeBinding: notificationRouteBinding(route), command: { kind: "stop_purpose", purpose: "apartment_match_alerts" } });
            } });
        });
      };

      await verifiedTurn(question);
      await verifiedTurn("Notify me");
      await verifiedTurn("Flexible");
      assert.match((await verifiedTurn("Allow alerts"))!.body, /paused/i);
      assert.equal((await getNotificationPermission(db, userId, "purpose", "apartment_match_alerts"))?.granted, false);
      assert.equal(await simulatePropertyWatchPass(db, { ...audience, userId }, now), 0);
    } finally { await concurrent.close(); }
  } finally { await db.close(); }
});
