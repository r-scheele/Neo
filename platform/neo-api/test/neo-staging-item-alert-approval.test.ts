import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recordItemAlertBudget, stagingItemAlertPermission, type ItemAlertBudget } from "../src/entry/item-alert-budget";
import { composeItemAlerts } from "../src/entry/item-alerts";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { NotificationReservation } from "../src/shared/notifications/dispatch";
import { notificationRouteBinding } from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
  accountId: "10002", addressId: "20002", tenantId: "neo", domain: "commerce", environment: "staging",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: { displayAddress: "+2348019700001", credentialProfileId: "fixture", credentialVersion: "v1",
    featureProfileId: "fixture", templateProfileId: "fixture", flowProfileId: "fixture", evidenceProfileId: "fixture" },
});
const both = "+2348019700021", allowedOnly = "+2348019700022", betaOnly = "+2348019700023", unnamed = "+2348019700024";
const closed = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: false, STAGING_ALLOWED_RECIPIENT_PHONES: [both, allowedOnly, unnamed],
  CLOSED_BETA_PHONE_NUMBERS: [both, betaOnly, unnamed] } as unknown as RuntimeEnv;
const open = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true } as RuntimeEnv;

async function withApproval(action: (db: AppDatabase, budget: ItemAlertBudget) => Promise<void>) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const person = async (phone: string) => (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, phone)!))!.userId;
    for (const phone of [allowedOnly, betaOnly, unnamed]) await person(phone);
    const manager = await person(both);
    const payer = (await createNeoWorkspace(db, { actorUserId: manager, name: "Alert payer", environment: "staging" })).id;
    await action(db, { reference: "approval-1", approvedByUserId: manager, payerWorkspaceId: payer, environment: "staging",
      routeId: route.routeId, routeBinding: notificationRouteBinding(route), recipients: [both, allowedOnly, betaOnly],
      categories: ["marketing"], period: "day", capMinor: 70,
      effectiveAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  } finally {
    await db.close();
  }
}

test("without a readable staging approval nothing is permitted to compose", () => {
  const approval = { reference: "a", approvedByUserId: "u", payerWorkspaceId: "w", environment: "staging", routeId: "r",
    routeBinding: "b", recipients: [both], categories: ["marketing"], period: "day", capMinor: 1,
    effectiveAt: "2026-12-31T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z" };
  assert.ok(stagingItemAlertPermission(open, JSON.stringify(approval)));
  // A spending approval never brings the free path with it: that needs its own supplied check.
  assert.equal(stagingItemAlertPermission(open, JSON.stringify(approval))!.free, undefined);
  for (const value of [undefined, "", "  ", "not json", "null", "{}", JSON.stringify({ ...approval, environment: "test" }),
    JSON.stringify({ ...approval, capMinor: 0 }), JSON.stringify({ ...approval, capMinor: "1" }),
    JSON.stringify({ ...approval, recipients: [] }), JSON.stringify({ ...approval, recipients: both })]) {
    assert.equal(stagingItemAlertPermission(open, value), undefined, String(value));
  }
  for (const APP_ENV of ["local", "test", "production"] as const) {
    assert.equal(stagingItemAlertPermission({ APP_ENV } as RuntimeEnv, JSON.stringify(approval)), undefined, APP_ENV);
  }
});

test("a named approval spends only when it was recorded, for its recipients, and on both lists while closed", () =>
  withApproval(async (db, budget) => {
    const permission = (env: RuntimeEnv, approval = budget) => stagingItemAlertPermission(env, JSON.stringify(approval))!;
    const allows = (env: RuntimeEnv, phone: string) => db.transaction((tx) => permission(env).allowsCost(tx, phone, 7));
    const reserve = (env: RuntimeEnv, phone: string) => db.transaction((tx) => permission(env).reserve!(tx, phone, {
      deliveryId: randomUUID(), attemptId: randomUUID(), intents: [], estimatedMinor: 7, at: new Date().toISOString(),
      provider: "meta", routeId: route.routeId, routeBinding: notificationRouteBinding(route), environment: "staging",
      category: "marketing",
    } satisfies NotificationReservation));
    const holds = async () => (await db.query("SELECT id FROM neo_cost_reservations")).length;

    // Naming an approval in the settings approves nothing until a billing manager has recorded it.
    assert.equal(await allows(open, both), false);
    assert.equal(await reserve(open, both), false);
    assert.equal(await recordItemAlertBudget(db, budget), true);

    for (const phone of [allowedOnly, betaOnly, unnamed]) {
      assert.equal(await allows(closed, phone), false, phone);
      assert.equal(await reserve(closed, phone), false, phone);
    }
    assert.equal(await holds(), 0, "a refused number holds no money");
    assert.equal(await allows(closed, both), true);
    assert.equal(await reserve(closed, both), true);
    assert.equal(await holds(), 1);

    // Public access drops the lists, never the approval's own recipients.
    assert.equal(await allows(open, allowedOnly), true);
    assert.equal(await allows(open, unnamed), false);
    assert.equal(await reserve(open, unnamed), false);
    assert.equal(await db.transaction((tx) => permission(open, { ...budget, capMinor: 700 }).allowsCost(tx, both, 7)), false);
  }));

test("the approval composes item alerts only on the route it names", () => withApproval(async (db, budget) => {
  const env = { ...open, PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-fixture", MOCK_WHATSAPP_PROVIDER: false,
    STAGING_SAVED_REQUESTS_ENABLED: true, STAGING_PERSONAL_ITEMS_ENABLED: true,
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: route.accountId, META_WHATSAPP_PHONE_NUMBER_ID: route.addressId } as RuntimeEnv;
  const compose = (approval?: ItemAlertBudget) => composeItemAlerts(db, env,
    { tenantId: "neo", origin: "https://stage.example.test", deployed: true }, new Map([[route.routeId, route]]),
    new Map([[route.routeId, { name: "meta" } as WhatsAppProvider]]),
    new Map([[route.routeId, { provider: "meta", capability: "whatsapp" as const, environment: "staging-fixture",
      adapterVersion: "fixture", callbackUrl: "https://example.invalid/webhooks/whatsapp", credentialVersion: "v1" }]]),
    stagingItemAlertPermission(env, approval && JSON.stringify(approval)));
  assert.ok(compose(budget));
  assert.equal(compose(undefined), undefined);
  assert.equal(compose({ ...budget, routeBinding: "another number" }), undefined);
  assert.equal(compose({ ...budget, routeId: "other" }), undefined);
}));
