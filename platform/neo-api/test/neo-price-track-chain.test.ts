import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handleSavedRequestTurn, type SavedRequestReply } from "../../../whatsapp/neo-commerce/src/saved-requests";
import { createUser } from "../src/commerce/commerce";
import { itemMatchRelevance, itemMatchingQueue } from "../src/commerce/item-matching";
import { isApprovedPublication } from "../src/commerce/publication-approval";
import { confirmPersonalItem, personalItemSubmissionDigest, reviewPersonalItem, savePersonalItemDraft,
  type PersonalItemFacts } from "../src/commerce/personal-items";
import { enqueueMatch } from "../src/neo-core/item-match-jobs";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import { getNotificationPermission, notificationRouteBinding, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { approvePersonalItem } from "./personal-approval-fixture";
import "./support/block-network";

/** #633: “track the price” through to a real alert for a Neo listing, on the existing matching and alert services. */

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
const seller = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, "+2348095963301")!;
const messages: WhatsAppOutboundMessage[] = [];
const adapter = createNotificationWhatsAppAdapter({ ...mockWhatsAppProvider, sendMessage(message) {
  messages.push(message);
  return { providerMessageId: randomUUID(), rawPayload: {} };
} });
const link = async (_tx: unknown, reference: string, version: number) => `https://example.invalid/i/${reference}/v/${version}`;
const queue = itemMatchingQueue(isApprovedPublication,
  { environment: "test", routes: new Map([[route.routeId, route]]), publicItemLink: link });
// Late morning tomorrow, so quiet hours never decide the outcome.
const now = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) + "T11:00:00.000Z";
const runtime: NotificationRuntime = { enabled: true, environment: "test", routes: new Map([[route.routeId, route]]),
  adapters: new Map([[route.routeId, adapter]]), clock: () => now, hasBudget: async () => true,
  stillRelevant: itemMatchRelevance(isApprovedPublication, link) };
let owner: string;

before(async () => {
  await runMigrations(db);
  owner = (await resolveCanonicalParticipant(db, seller))!.userId;
  await proposeNotificationTemplate(db, route, { name: "fixture_match", language: "en", version: 1, purpose: "item_match_alerts",
    category: "marketing", eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
  await saveNotificationTemplateSnapshot(db, route, [{ name: "fixture_match", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }],
  new Date(Date.parse(now) - 3_600_000).toISOString());
});
after(() => db.close());

const SEARCH = "Find me black sneakers under ₦20,000.";
const offer = { id: randomUUID(), query: SEARCH, words: SEARCH };

async function buyer(phone: string) {
  const id = (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id;
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [id, route.routeId, notificationRouteBinding(route), new Date(Date.parse(now) - 600_000).toISOString()]);
  const say = async (body: string, extra: Record<string, unknown> = {}) => {
    const reply = await db.transaction(tx => handleSavedRequestTurn(tx, { participantId: id, tenantId: "neo", routeBinding: "route",
      inboundEventId: randomUUID(), body, alertsAvailable: true, ...extra }));
    assert.ok(reply, "not handled: " + body);
    return reply;
  };
  const tap = (reply: SavedRequestReply, title: string, extra: Record<string, unknown> = {}) => {
    const control = reply.controls.find(item => item.title === title);
    assert.ok(control, `no “${title}” in ${JSON.stringify(reply)}`);
    return say(control.id, { ...extra, controlId: control.id });
  };
  const shown = await say("Track the price for me.", { offer, previousBody: SEARCH });
  const draft = await tap(shown, "Save request", { offer });
  const saved = await tap(await say("used, anywhere", { prompt: draft.prompt }), "Confirm");
  return { id, say, tap, saved };
}

async function publish(priceKobo: number, draft?: { reference: string; version: number }) {
  const facts: PersonalItemFacts = { name: "black sneakers", condition: "used", area: "Tanke", priceKobo, acceptsOffers: true,
    quantity: 1, fulfilment: "pickup", durationDays: 7, faults: [] };
  const action = draft ? "price" : "publish";
  const item = draft ?? await savePersonalItemDraft(db, seller, { name: "Private chat" });
  await approvePersonalItem(db, item.reference, facts);
  const receipt = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(db, seller.tenantId),
    claims: { route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: owner,
      subjectId: item.reference, subjectVersion: String(item.version), goalId: personalItemSubmissionDigest(facts),
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() },
  });
  const { review } = await reviewPersonalItem(db, seller, item.reference, action, { receipt, facts });
  return confirmPersonalItem(db, seller, item.reference, review.token);
}

/** Runs queued work; without `send`, stops at the first notification still waiting to go out. */
async function work(send = false) {
  const directory = createDomainQueueDirectory(queue);
  for (let i = 0; i < 20; i++) {
    if (!send && !await db.queryOne("SELECT 1 FROM outbox_commands WHERE command_type LIKE 'match\\_%' AND status='pending'")) return;
    const { outbox } = await runDurableWorkerOnce(db, {
      notificationsEnabled: true, inbox: () => assert.fail("unexpected inbox"),
      outbox: async command => {
        if (command.commandType.startsWith("match_")) await dispatchDomainOutbox(db, directory, command);
        else await dispatchNotification(db, command, runtime);
      },
      afterOutboxFailure: command => recordNotificationQueueFailure(db, command, now),
    }, { workerId: randomUUID(), now, clock: () => now });
    if (!outbox) return;
    assert.equal(outbox.status, "completed", outbox.errorMessage ?? outbox.status);
  }
  assert.fail("work did not settle");
}
const intents = (participantId: string) => db.query<{ suppressed_reason: string | null }>(
  "SELECT suppressed_reason FROM neo_notification_intents WHERE participant_id=$1 ORDER BY ordinal", [participantId]);

test("track, save, consent, then alert only for a price inside budget, once, and never for a sold item", async () => {
  const asked = await buyer("+2348095963302");
  const silent = await buyer("+2348095963303");
  assert.match(asked.saved.replyText, /off until you turn them on/);
  assert.equal(await getNotificationPermission(db, asked.id, "purpose", "item_match_alerts"), undefined);
  const disclosure = await asked.tap(asked.saved, "Tell me at once");
  assert.equal((await asked.tap(disclosure, "Turn on alerts")).replyText.includes("Alerts: each match"), true);
  await work(true);

  // Above the budget, then exactly on it: “under ₦20,000” covers neither.
  let item = await publish(2_500_000);
  await work();
  item = await publish(2_000_000, item);
  await work();
  assert.deepEqual(await intents(asked.id), []);

  item = await publish(1_900_000, item);
  await work();
  assert.equal((await intents(asked.id)).length, 1);
  await work(true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.toPhoneNumber, "+2348095963302");

  // The same version matched again, and a higher price, tell the buyer nothing new.
  // A new cursor makes a new job; the publication's own cursor would be dropped as a repeat.
  const jobs = async () => (await db.queryOne<{ count: number }>(
    "SELECT count(*)::int AS count FROM outbox_commands WHERE command_type='match_item'"))!.count;
  const before = await jobs();
  await enqueueMatch(db, { reference: item.reference, version: item.version, after: "!" });
  assert.equal(await jobs(), before + 1);
  await work(true);
  item = await publish(1_950_000, item);
  await work(true);
  assert.equal(messages.length, 1);
  assert.equal((await intents(asked.id)).length, 1);

  // A further drop is queued, then the item sells before it is sent.
  item = await publish(1_500_000, item);
  await work();
  assert.equal((await intents(asked.id)).length, 2);
  const { review } = await reviewPersonalItem(db, seller, item.reference, "sold");
  await confirmPersonalItem(db, seller, item.reference, review.token);
  await work(true);
  assert.equal(messages.length, 1, "no alert for a sold item");
  assert.notEqual((await intents(asked.id))[1]!.suppressed_reason, null);

  // Saving alone never consented to anything.
  assert.deepEqual(await intents(silent.id), []);

  // Consent withdrawn while an alert waits: it is not sent.
  const next = await publish(1_800_000);
  await work();
  assert.equal((await intents(asked.id)).length, 3);
  await setNotificationPurposeConsent(db, asked.id, "item_match_alerts", false);
  await work(true);
  assert.equal(messages.length, 1);
  assert.ok(next.reference);
});
