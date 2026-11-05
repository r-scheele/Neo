import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { confirmHomesAccessGrant, createHomesAccessProduct, stageHomesAccessGrant } from "../src/homes/homes-access";
import { confirmHomesSearchAction, createOrResumeHomesSearchDraft, getHomesSearchOwned, stageHomesSearchAction, updateHomesSearch, type HomesSearchAction, type HomesSearchScope } from "../src/homes/homes-searches";
import { activateHomesAccessCheckout, applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider, startHomesAccessCheckout } from "../src/homes/mobile-access-passes/access-pass-checkout";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { createHomesSearchAgentHandler } from "../src/homes/mobile-search-agent/routes";
import type { HomesMobileSession } from "../src/homes/mobile-search-agent/types";

const NOW = "2026-10-21T10:00:00.000Z";
const LATER = "2026-10-23T10:00:00.000Z";
const TENANT = "neo-homes";
let phoneSequence = 300;

async function draft(db: AppDatabase, phone: string): Promise<HomesSearchScope> {
  const identity = `homes-primary:${phone}`;
  const created = await createOrResumeHomesSearchDraft(db, { tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: identity, sourceRouteId: "homes-primary", sourceEventId: randomUUID(), traceId: randomUUID(), now: NOW });
  const scope = { tenantId: TENANT, actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: identity };
  await updateHomesSearch(db, { ...scope, expectedVersion: created.subscription.version, apartmentType: "Two-bedroom flat", areaLabel: "Local QA area", maxRentMinorUnits: 400000000, maxRentPeriod: "annual", feeTreatment: "rent_only", moveInStart: "2026-12-01", notificationConsent: true, notificationPreference: "standard", sourceEventId: randomUUID(), traceId: randomUUID(), now: NOW });
  return scope;
}

async function reviewed(db: AppDatabase, scope: HomesSearchScope, action: HomesSearchAction, urgencyAccessEnabled = true, now = NOW) {
  const search = await getHomesSearchOwned(db, scope);
  const review = await stageHomesSearchAction(db, { ...scope, action, expectedVersion: search.version, sourceEventId: randomUUID(), traceId: randomUUID(), expiresAt: new Date(Date.parse(now) + 15 * 60000).toISOString(), now });
  return { ...scope, action, urgencyAccessEnabled, token: review.token, confirmationEventId: randomUUID(), traceId: randomUUID(), now };
}

async function transition(db: AppDatabase, scope: HomesSearchScope, action: HomesSearchAction, enabled = true, now = NOW) {
  return await confirmHomesSearchAction(db, await reviewed(db, scope, action, enabled, now));
}

async function additionalSearchGrant(db: AppDatabase, scope: HomesSearchScope) {
  const product = await createHomesAccessProduct(db, { tenantId: TENANT, code: `capacity-${randomUUID()}`, version: 1, durationHours: 24, benefits: ["additional_active_searches"], status: "active", now: NOW });
  const staged = await stageHomesAccessGrant(db, { ...scope, enabled: true, productId: product.id, source: "operations", sourceEventId: randomUUID(), traceId: randomUUID(), expiresAt: "2026-10-21T10:15:00.000Z", now: NOW });
  await confirmHomesAccessGrant(db, { ...scope, enabled: true, grantId: staged.grant.id, token: staged.token, confirmationEventId: randomUUID(), traceId: randomUUID(), now: NOW });
}

async function activeCount(db: AppDatabase, scope: HomesSearchScope) {
  const row = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_search_subscriptions WHERE tenant_id=$1 AND participant_id=$2 AND status='active'", [scope.tenantId, scope.participantId]);
  return Number(row?.count);
}

// One process/schema, including the two parallel confirmations that exercise the participant row lock.
test("SA-ACCESS canonical search capacity enforcement", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await context.test("rollout off preserves the existing activation and resume behavior", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      const { urgencyAccessEnabled: _flag, ...legacy } = await reviewed(db, first, "activate_search", false);
      await confirmHomesSearchAction(db, legacy);
      const second = await draft(db, phone);
      await transition(db, second, "activate_search", false);
      await transition(db, second, "pause_search", false);
      await transition(db, second, "resume_search", false);
      assert.equal(await activeCount(db, first), 2);
    });

    await context.test("the actual mobile route forwards only the server rollout flag", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      await transition(db, first, "activate_search");
      const second = await draft(db, phone);
      const confirmation = await reviewed(db, second, "activate_search");
      const session: HomesMobileSession = { sessionId: randomUUID(), tenantId: TENANT, routeId: "homes-primary", participantId: second.participantId, canonicalPhone: phone, conversationIdentity: `whatsapp:${phone}`, displayName: null, isStaff: false, createdAt: NOW, expiresAt: LATER };
      const handler = createHomesSearchAgentHandler();
      const path = `/api/homes/search-agent/searches/${second.subscriptionId}/actions`;
      const call = async (enabled: boolean) => {
        let status = 0;
        const handled = await handler({ req: {} as never, res: {} as never, url: new URL(path, "http://127.0.0.1"), pathname: path, method: "POST", db,
          env: { HOMES_URGENCY_ACCESS_ENABLED: enabled }, requireSession: async () => session, requireStaffSession: async () => { throw new Error("forbidden"); },
          readJsonBody: async <T>() => ({ action: "confirm", target: "activate_search", confirmationId: confirmation.token, urgencyAccessEnabled: !enabled } as T),
          sendJson: code => { status = code; } });
        assert.equal(handled, true);
        return status;
      };
      assert.ok([400, 409].includes(await call(true)));
      assert.equal((await getHomesSearchOwned(db, second)).status, "draft");
      assert.equal(await call(false), 200);
      assert.equal(await activeCount(db, first), 2);
    });

    await context.test("free capacity, live grant, expiry and rollback of a rejected confirmation", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      await transition(db, first, "activate_search");
      const second = await draft(db, phone);
      const pending = await reviewed(db, second, "activate_search");
      await assert.rejects(() => confirmHomesSearchAction(db, pending), /active search|capacity|limit/i);
      assert.equal((await getHomesSearchOwned(db, second)).status, "draft");
      await additionalSearchGrant(db, first);
      await confirmHomesSearchAction(db, pending);
      const third = await draft(db, phone);
      await transition(db, third, "activate_search");
      const fourth = await draft(db, phone);
      await assert.rejects(() => transition(db, fourth, "activate_search"), /active search|capacity|limit/i);
      assert.equal(await activeCount(db, first), 3);
      await transition(db, third, "pause_search", true, LATER);
      await assert.rejects(() => transition(db, third, "resume_search", true, LATER), /active search|capacity|limit/i);
      await assert.rejects(() => transition(db, fourth, "activate_search", true, LATER), /active search|capacity|limit/i);
      assert.equal((await getHomesSearchOwned(db, first)).status, "active");
      assert.equal((await getHomesSearchOwned(db, second)).status, "active");
    });

    await context.test("concurrent resumes cannot both consume the last free place", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      await transition(db, first, "activate_search");
      await transition(db, first, "pause_search");
      const second = await draft(db, phone);
      await transition(db, second, "activate_search");
      await transition(db, second, "pause_search");
      const commands = await Promise.all([reviewed(db, first, "resume_search"), reviewed(db, second, "resume_search")]);
      const results = await Promise.allSettled(commands.map(command => confirmHomesSearchAction(db, command)));
      assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(results.filter(result => result.status === "rejected").length, 1);
      const rejected = results.find(result => result.status === "rejected");
      assert.match(String(rejected?.status === "rejected" ? rejected.reason : ""), /active search|capacity|limit/i);
      assert.equal(await activeCount(db, first), 1);
      const winner = results.findIndex(result => result.status === "fulfilled");
      await transition(db, winner === 0 ? first : second, "pause_search");
      const retried = await confirmHomesSearchAction(db, commands[winner === 0 ? 1 : 0]!);
      assert.equal(retried.status, "active");
      assert.equal(await activeCount(db, first), 1);
    });

    await context.test("stacked grants cap at five and do not weaken consent validation", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      for (let index = 0; index < 3; index++) await additionalSearchGrant(db, first);
      await transition(db, first, "activate_search");
      for (let index = 1; index < 5; index++) await transition(db, await draft(db, phone), "activate_search");
      const sixth = await draft(db, phone);
      await assert.rejects(() => transition(db, sixth, "activate_search"), /active search|capacity|limit/i);
      assert.equal(await activeCount(db, first), 5);
      const current = await getHomesSearchOwned(db, sixth);
      await updateHomesSearch(db, { ...sixth, expectedVersion: current.version, notificationConsent: false, sourceEventId: randomUUID(), traceId: randomUUID(), now: NOW });
      await assert.rejects(() => reviewed(db, sixth, "activate_search"), /incomplete|consent/i);
    });

    await context.test("a sandbox refund removes capacity for subsequent activation and resume", async () => {
      const phone = `+2348000000${++phoneSequence}`;
      const first = await draft(db, phone);
      await transition(db, first, "activate_search");
      const offer = await upsertHomesAccessOffer(db, { tenantId: TENANT, code: `capacity-${randomUUID()}`, version: 1, durationHours: 24, benefits: ["additional_active_searches"], amountMinorUnits: 500000, currency: "NGN", title: "Local QA capacity pass", summary: "Local QA fixture only", sortOrder: 1, status: "active", now: NOW });
      const provider = createSandboxHomesAccessCheckoutProvider({ secret: "local-capacity-fixture-signing-key" });
      const checkout = await startHomesAccessCheckout(db, { enabled: true, tenantId: TENANT, participantId: first.participantId, offerId: offer.id, provider: provider.provider, traceId: randomUUID(), now: NOW });
      const event = (type: "payment_confirmed" | "payment_reversed") => provider.signEvent({ eventId: randomUUID(), type, checkoutReference: checkout.id, providerReference: provider.providerReferenceFor(checkout.id), amountMinorUnits: checkout.amountMinorUnits, currency: checkout.currency, occurredAt: NOW });
      await applyHomesAccessCheckoutWebhook(db, { enabled: true, tenantId: TENANT, verifier: provider.verifier, ...event("payment_confirmed"), now: NOW });
      const activated = await activateHomesAccessCheckout(db, { enabled: true, tenantId: TENANT, participantId: first.participantId, checkoutId: checkout.id, traceId: randomUUID(), now: NOW });
      const second = await draft(db, phone);
      await transition(db, second, "activate_search");
      await transition(db, second, "pause_search");
      await applyHomesAccessCheckoutWebhook(db, { enabled: true, tenantId: TENANT, verifier: provider.verifier, ...event("payment_reversed"), now: NOW });
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_access_grants WHERE id=$1", [activated.grantId]))?.status, "revoked");
      await assert.rejects(() => transition(db, second, "resume_search"), /active search|capacity|limit/i);
      const third = await draft(db, phone);
      await assert.rejects(() => transition(db, third, "activate_search"), /active search|capacity|limit/i);
      assert.equal((await getHomesSearchOwned(db, first)).status, "active");
    });
  } finally { await db.close(); }
});
