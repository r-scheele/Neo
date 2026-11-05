import assert from "node:assert/strict";
import test from "node:test";

import { readEnv } from "../src/shared/env";
import { closedBetaPolicy, closedBetaPolicyForDomain, commerceWhatsAppAccessPolicy, isClosedBetaPhoneAllowed } from "../src/shared/closed-beta";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { homesDeploymentQualificationTarget, homesRollbackPlan } from "../src/homes/homes-deployment";

const commerceRoute = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1",
  routeId: "commerce-primary",
  channel: "whatsapp",
  provider: "meta",
  accountId: "waba-commerce",
  addressId: "phone-commerce",
  tenantId: "neo",
  domain: "commerce",
  environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1",
  turnContractVersion: "neo-commerce-whatsapp-turn-v1",
  operationalProfile: {
    displayAddress: "+2348011111111",
    credentialProfileId: "commerce-meta-primary",
    credentialVersion: "commerce-meta-test-a",
    featureProfileId: "commerce-whatsapp-primary",
    templateProfileId: "commerce-templates-primary",
    flowProfileId: "commerce-flows-primary",
    evidenceProfileId: "commerce-release-primary",
  },
  enabled: true,
});

const homesRoute = defineChannelRoute({
  ...commerceRoute,
  routeId: "homes-primary",
  accountId: "waba-homes",
  addressId: "phone-homes",
  domain: "homes",
  eventContractVersion: "neo-homes-provider-events-v1",
  turnContractVersion: "neo-homes-whatsapp-turn-v1",
  operationalProfile: {
    displayAddress: "+2348022222222",
    credentialProfileId: "homes-meta-primary",
    credentialVersion: "homes-meta-test-a",
    featureProfileId: "homes-whatsapp-primary",
    templateProfileId: "homes-templates-primary",
    flowProfileId: "homes-flows-primary",
    evidenceProfileId: "homes-release-primary",
  },
});

function target(overrides: Partial<Parameters<typeof homesDeploymentQualificationTarget>[0]> = {}) {
  return homesDeploymentQualificationTarget({
    homesRoute,
    commerceRoute,
    applicationRelease: "neo-app@homes-candidate",
    applicationCommit: "a".repeat(40),
    applicationImageDigest: `sha256:${"b".repeat(64)}`,
    callbackUrl: "https://api.homes-staging.example/webhooks/whatsapp",
    closedBetaPhoneNumbers: ["+2348000000001"],
    openBetaEnabled: false,
    urgencyAccessEnabled: false,
    ...overrides,
  });
}

test("MV-07 qualification binds exact release, commit, image, WABA, separate phone, flags, and allowlist", () => {
  const candidate = target();
  assert.equal(candidate.certified, false);
  assert.deepEqual(candidate.protectedEvidence, []);
  assert.equal(candidate.route.domain, "homes");
  assert.equal(candidate.route.routeId, "homes-primary");
  assert.equal(candidate.featureFlags.closedBeta, true);
  assert.equal(candidate.featureFlags.openBeta, false);
  assert.equal(candidate.betaAccessMode, "allowlist");
  assert.equal(candidate.closedBetaAllowlistCount, 1);
  assert.equal(JSON.stringify(candidate).includes("phone-homes"), false);
  assert.equal(JSON.stringify(candidate).includes("+2348000000001"), false);

  const variants = [
    target({ applicationRelease: "neo-app@homes-candidate-2" }),
    target({ applicationCommit: "c".repeat(40) }),
    target({ applicationImageDigest: `sha256:${"d".repeat(64)}` }),
    target({ homesRoute: { ...homesRoute, accountId: "waba-homes-2" } }),
    target({ homesRoute: { ...homesRoute, addressId: "phone-homes-2" } }),
  ];
  assert.equal(variants.every((variant) => variant.candidateSha256 !== candidate.candidateSha256), true);
  assert.throws(() => target({ homesRoute: { ...homesRoute, addressId: commerceRoute.addressId } }), /entirely separate/);

  const rollback = homesRollbackPlan(candidate);
  assert.equal(rollback.preservesCommerce, true);
  assert.equal(rollback.redirectsHomesToCommerce, false);
  assert.match(rollback.steps.join(" "), /Disable route homes-primary/);
});

test("MV-07 qualification binds an explicit open-beta candidate without an allowlist", () => {
  const candidate = target({ closedBetaPhoneNumbers: [], openBetaEnabled: true });
  assert.equal(candidate.featureFlags.openBeta, true);
  assert.equal(candidate.betaAccessMode, "open");
  assert.equal(candidate.closedBetaAllowlistCount, 0);
  assert.throws(() => target({ openBetaEnabled: true }), /empty allowlist/);
  assert.throws(() => target({ closedBetaPhoneNumbers: [] }), /at least one beta phone/);
});

test("MV-07 Homes flags default off and reject missing, shared, or incomplete dedicated routes", () => {
  const base = { APP_ENV: "test", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test" };
  const defaults = readEnv(base);
  assert.equal(defaults.HOMES_ENABLED, false);
  assert.equal(defaults.HOMES_SUPPLY_ENABLED, false);
  assert.equal(defaults.HOMES_DEMAND_ENABLED, false);
  assert.equal(defaults.HOMES_MATCHING_ENABLED, false);
  assert.equal(defaults.HOMES_URGENCY_ACCESS_ENABLED, false);
  assert.equal(defaults.HOMES_OPEN_BETA_ENABLED, false);
  assert.throws(() => readEnv({ ...base, HOMES_SUPPLY_ENABLED: "true" }), /requires HOMES_ENABLED/);
  assert.throws(() => readEnv({ ...base, HOMES_ENABLED: "true" }), /WHATSAPP_NUMBER_ROUTES/);

  const routes = [commerceRoute, homesRoute].map((route) => ({
    routeId: route.routeId,
    businessAccountId: route.accountId,
    phoneNumberId: route.addressId,
    displayPhoneNumber: route.operationalProfile.displayAddress,
    tenantId: route.tenantId,
    domain: route.domain,
    environment: route.environment,
    eventContractVersion: route.eventContractVersion,
    turnContractVersion: route.turnContractVersion,
    credentialProfileId: route.operationalProfile.credentialProfileId,
    credentialVersion: route.operationalProfile.credentialVersion,
    featureProfileId: route.operationalProfile.featureProfileId,
    templateProfileId: route.operationalProfile.templateProfileId,
    flowProfileId: route.operationalProfile.flowProfileId,
    evidenceProfileId: route.operationalProfile.evidenceProfileId,
    enabled: route.enabled,
  }));
  const enabled = readEnv({
    ...base,
    HOMES_ENABLED: "true",
    HOMES_SUPPLY_ENABLED: "true",
    HOMES_DEMAND_ENABLED: "true",
    HOMES_MATCHING_ENABLED: "true",
    HOMES_CLOSED_BETA_ENABLED: "true",
    HOMES_CLOSED_BETA_PHONE_NUMBERS: "+2348000000001",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes),
  });
  assert.equal(enabled.HOMES_MATCHING_ENABLED, true);
  assert.deepEqual(enabled.HOMES_CLOSED_BETA_PHONE_NUMBERS, ["+2348000000001"]);
  const openBeta = readEnv({
    ...base,
    HOMES_ENABLED: "true",
    HOMES_SUPPLY_ENABLED: "true",
    HOMES_DEMAND_ENABLED: "true",
    HOMES_MATCHING_ENABLED: "true",
    HOMES_CLOSED_BETA_ENABLED: "true",
    HOMES_OPEN_BETA_ENABLED: "true",
    HOMES_CLOSED_BETA_PHONE_NUMBERS: "",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes),
  });
  assert.equal(openBeta.HOMES_OPEN_BETA_ENABLED, true);
  assert.deepEqual(openBeta.HOMES_CLOSED_BETA_PHONE_NUMBERS, []);
  assert.throws(() => readEnv({
    ...base,
    HOMES_ENABLED: "true",
    HOMES_CLOSED_BETA_ENABLED: "true",
    HOMES_OPEN_BETA_ENABLED: "true",
    HOMES_CLOSED_BETA_PHONE_NUMBERS: "+2348000000001",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes),
  }), /requires an empty/);
  assert.throws(() => readEnv({
    ...base,
    HOMES_ENABLED: "true",
    HOMES_SUPPLY_ENABLED: "true",
    HOMES_CLOSED_BETA_ENABLED: "true",
    HOMES_CLOSED_BETA_PHONE_NUMBERS: "+2348000000001",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], phoneNumberId: routes[0].phoneNumberId }]),
  }), /entirely separate/);
});

test("MV-07 Homes and Commerce closed-beta authorization cannot cross routes", () => {
  const commerce = { enabled: true, phoneNumbers: new Set(["+2348000000001"]), sandboxLogisticsEnabled: false, sandboxPayoutsEnabled: false };
  const homes = { enabled: true, phoneNumbers: new Set(["+2348000000002"]), sandboxLogisticsEnabled: false, sandboxPayoutsEnabled: false, allowDurableEnrollments: false };
  const policies = { commerce, homes };
  assert.equal(isClosedBetaPhoneAllowed(closedBetaPolicyForDomain("homes", policies), "+2348000000002"), true);
  assert.equal(isClosedBetaPhoneAllowed(closedBetaPolicyForDomain("homes", policies), "+2348000000001"), false);
  assert.equal(isClosedBetaPhoneAllowed(closedBetaPolicyForDomain("commerce", policies), "+2348000000001"), true);
  assert.equal(isClosedBetaPhoneAllowed(closedBetaPolicyForDomain("commerce", policies), "+2348000000002"), false);
  assert.equal(closedBetaPolicyForDomain("unknown", policies), undefined);
});

test("Homes open beta accepts any valid WhatsApp sender without an allowlist or invite token", () => {
  const homes = { enabled: true, phoneNumbers: new Set<string>(), sandboxLogisticsEnabled: false, sandboxPayoutsEnabled: false, allowDurableEnrollments: false, allowAnyPhone: true };
  assert.equal(isClosedBetaPhoneAllowed(homes, "+2349165853918"), true);
  assert.equal(isClosedBetaPhoneAllowed(homes, "+447700900123"), true);
  assert.equal(isClosedBetaPhoneAllowed(homes, "not-a-phone"), false);
});

test("Commerce open beta opens chat without opening provider-side effects", () => {
  const env = readEnv({
    APP_ENV: "test",
    DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
    COMMERCE_OPEN_BETA_ENABLED: "true",
  });
  const access = commerceWhatsAppAccessPolicy(env);
  const providerEffects = closedBetaPolicy(env);
  assert.equal(isClosedBetaPhoneAllowed(access, "+447700900123"), true);
  assert.equal(providerEffects.enabled, false);
  assert.equal(isClosedBetaPhoneAllowed(providerEffects, "+447700900123"), false);
});
