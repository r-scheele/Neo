import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { createWhatsAppRouteProviders } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import {
  CHANNEL_ROUTE_SCHEMA_VERSION,
  PlatformChannelRouteError,
  channelRoutesById,
  createChannelRouteDirectory,
  defineChannelRoute,
  resolveChannelRoute,
  type ChannelRoute,
} from "../src/shared/platform/channel-routing";
import {
  parseWhatsAppNumberRoutes,
  parseWhatsAppRouteAccessTokens,
  resolveWhatsAppRouteAccessToken,
  whatsappNumberRouteCertificationTarget,
  whatsappNumberRouteHealth,
  whatsappNumberRouteReleaseTarget,
  whatsappRouteDirectoryFromEnv,
} from "../src/shared/whatsapp-routing";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const commerceRoute: ChannelRoute = {
  schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION,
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
};

test("channel routes resolve exact addresses and reject unknown disabled or duplicate registrations", () => {
  const homesRoute = defineChannelRoute({
    ...commerceRoute,
    routeId: "homes-primary",
    accountId: "waba-homes",
    addressId: "phone-homes",
    domain: "homes",
    operationalProfile: {
      displayAddress: "+2348022222222",
      credentialProfileId: "homes-meta-primary",
      credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
    },
    eventContractVersion: "neo-homes-provider-events-v1",
    turnContractVersion: "neo-homes-whatsapp-turn-v1",
  });
  const directory = createChannelRouteDirectory(commerceRoute, homesRoute);
  const routesById = channelRoutesById(directory);
  assert.equal(directory.get("commerce-primary"), undefined);
  assert.equal(routesById.get("commerce-primary")?.domain, "commerce");
  assert.equal(routesById.get("homes-primary")?.domain, "homes");
  assert.equal(resolveChannelRoute(directory, {
    channel: "whatsapp", provider: "meta", accountId: "waba-homes", addressId: "phone-homes", environment: "test",
  }).domain, "homes");
  assert.throws(() => resolveChannelRoute(directory, {
    channel: "whatsapp", provider: "meta", accountId: "waba-homes", addressId: "unknown", environment: "test",
  }), (error: Error) => error instanceof PlatformChannelRouteError && error.code === "unknown_route");
  const disabled = createChannelRouteDirectory({ ...homesRoute, enabled: false });
  assert.throws(() => resolveChannelRoute(disabled, {
    channel: "whatsapp", provider: "meta", accountId: "waba-homes", addressId: "phone-homes", environment: "test",
  }), (error: Error) => error instanceof PlatformChannelRouteError && error.code === "disabled_route");
  assert.throws(() => createChannelRouteDirectory(commerceRoute, { ...commerceRoute, routeId: "commerce-copy" }),
    (error: Error) => error instanceof PlatformChannelRouteError && error.code === "duplicate_route");
  assert.throws(() => createChannelRouteDirectory(commerceRoute, {
    ...homesRoute,
    accountId: "another-waba",
    addressId: commerceRoute.addressId,
  }), (error: Error) => error instanceof PlatformChannelRouteError && error.code === "duplicate_route");
  assert.throws(() => createChannelRouteDirectory(commerceRoute, {
    ...homesRoute,
    operationalProfile: { ...homesRoute.operationalProfile, displayAddress: commerceRoute.operationalProfile.displayAddress },
  }), (error: Error) => error instanceof PlatformChannelRouteError && error.code === "duplicate_route");
});

test("WhatsApp route configuration is explicit and the legacy Meta IDs form one Commerce route", () => {
  const parsed = parseWhatsAppNumberRoutes(JSON.stringify([{
    routeId: "homes-primary",
    businessAccountId: "waba-homes",
    phoneNumberId: "phone-homes",
    tenantId: "neo",
    domain: "homes",
    environment: "test",
    eventContractVersion: "neo-homes-provider-events-v1",
    turnContractVersion: "neo-homes-whatsapp-turn-v1",
    displayPhoneNumber: "+2348022222222",
    credentialProfileId: "homes-meta-primary",
    credentialVersion: "homes-meta-test-a",
    featureProfileId: "homes-whatsapp-primary",
    templateProfileId: "homes-templates-primary",
    flowProfileId: "homes-flows-primary",
    evidenceProfileId: "homes-release-primary",
    enabled: true,
  }]));
  assert.equal(parsed?.[0]?.domain, "homes");
  assert.throws(() => parseWhatsAppNumberRoutes("not-json"), /valid JSON/);
  assert.throws(() => parseWhatsAppNumberRoutes("[]"), /non-empty JSON array/);

  const fallback = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "waba-commerce",
    META_WHATSAPP_PHONE_NUMBER_ID: "phone-commerce",
  });
  assert.equal(fallback?.size, 1);
  assert.equal(resolveChannelRoute(fallback!, {
    channel: "whatsapp", provider: "meta", accountId: "waba-commerce", addressId: "phone-commerce", environment: "test",
  }).domain, "commerce");

  assert.throws(() => whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "unknown-primary",
      businessAccountId: "waba-unknown",
      phoneNumberId: "phone-unknown",
      tenantId: "neo-unknown",
      domain: "unknown",
      environment: "test",
      eventContractVersion: "neo-unknown-provider-events-v1",
      turnContractVersion: "neo-unknown-whatsapp-turn-v1",
      displayPhoneNumber: "+2348033333333",
      credentialProfileId: "unknown-meta-primary",
      credentialVersion: "unknown-meta-test-a",
      featureProfileId: "unknown-whatsapp-primary",
      templateProfileId: "unknown-templates-primary",
      flowProfileId: "unknown-flows-primary",
      evidenceProfileId: "unknown-release-primary",
      enabled: true,
    }]),
  }), /does not match a registered vertical contract/);
});

test("WhatsApp number routes expose redacted operational health and exact immutable release targets", () => {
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
  const directory = createChannelRouteDirectory(commerceRoute, homesRoute);
  const health = whatsappNumberRouteHealth(
    directory,
    new Map([["homes-primary", {}]]),
    new Map([["homes-primary", { required: true, certified: false }]]),
  );
  const homesHealth = health.find((route) => route.routeId === "homes-primary");
  assert.equal(homesHealth?.providerBound, true);
  assert.equal(homesHealth?.brandId, "homes");
  assert.equal(homesHealth?.brandName, "Neo Homes");
  assert.equal(homesHealth?.expectedWhatsAppDisplayName, "Neo");
  assert.equal(homesHealth?.displayPhoneNumberConfigured, true);
  assert.equal(homesHealth?.certificationRequired, true);
  assert.equal(homesHealth?.certified, false);
  assert.equal(homesHealth?.phoneNumberIdSha256, createHash("sha256").update("phone-homes").digest("hex"));
  assert.equal(JSON.stringify(health).includes("phone-homes"), false);
  assert.equal(JSON.stringify(health).includes("+2348022222222"), false);

  const target = whatsappNumberRouteReleaseTarget(homesRoute, {
    applicationRelease: "neo-app@homes-candidate",
    applicationImageDigest: `sha256:${"a".repeat(64)}`,
    callbackUrl: "https://homes-staging.example/webhooks/whatsapp",
  });
  assert.equal(target.routeId, "homes-primary");
  assert.equal(target.domain, "homes");
  assert.equal(target.brandId, "homes");
  assert.equal(target.expectedWhatsAppDisplayName, "Neo");
  assert.equal(target.credentialProfileId, "homes-meta-primary");
  assert.equal(target.credentialVersion, "homes-meta-test-a");
  assert.equal(target.phoneNumberIdSha256, homesHealth?.phoneNumberIdSha256);
  assert.equal(JSON.stringify(target).includes("phone-homes"), false);
  const stagingRoute = defineChannelRoute({ ...homesRoute, environment: "staging" });
  assert.equal(whatsappNumberRouteHealth(createChannelRouteDirectory(stagingRoute))[0]?.expectedWhatsAppDisplayName, "Neo Test");
  assert.equal(whatsappNumberRouteReleaseTarget(stagingRoute, {
    applicationRelease: "neo-app@homes-candidate",
    applicationImageDigest: `sha256:${"a".repeat(64)}`,
    callbackUrl: "https://homes-staging.example/webhooks/whatsapp",
  }).expectedWhatsAppDisplayName, "Neo Test");
  const certificationTarget = whatsappNumberRouteCertificationTarget(homesRoute, {
    environment: "test",
    capability: "whatsapp",
    provider: "meta",
    adapterVersion: "meta-graph-v25.0:neo-v1",
    credentialVersion: "generic-must-not-survive",
    callbackUrl: "https://homes-staging.example/webhooks/whatsapp",
  });
  assert.equal(certificationTarget.credentialVersion, "homes-meta-test-a");
  assert.match(certificationTarget.adapterVersion, /^meta-graph-v25\.0:neo-v1:route-[a-f0-9]{16}$/);
  assert.notEqual(certificationTarget.adapterVersion, whatsappNumberRouteCertificationTarget(commerceRoute, {
    ...certificationTarget,
    adapterVersion: "meta-graph-v25.0:neo-v1",
  }).adapterVersion);
  assert.throws(() => whatsappNumberRouteReleaseTarget({ ...homesRoute, enabled: false }, {
    applicationRelease: "neo-app@homes-candidate",
    applicationImageDigest: `sha256:${"a".repeat(64)}`,
    callbackUrl: "https://homes-staging.example/webhooks/whatsapp",
  }), /disabled/);

  const tokens = parseWhatsAppRouteAccessTokens(JSON.stringify({ "homes-meta-primary": "secret-homes-token" }));
  assert.equal(tokens.get("homes-meta-primary"), "secret-homes-token");
  assert.throws(() => parseWhatsAppRouteAccessTokens(JSON.stringify({ "Bad profile": "token" })), /stable profile IDs/);
  assert.equal(resolveWhatsAppRouteAccessToken(homesRoute, {
    legacyBusinessAccountId: commerceRoute.accountId,
    legacyPhoneNumberId: commerceRoute.addressId,
    legacyAccessToken: "commerce-secret-token",
    routeAccessTokens: JSON.stringify({ "homes-meta-primary": "homes-secret-token" }),
  }), "homes-secret-token");
  assert.throws(() => resolveWhatsAppRouteAccessToken(homesRoute, {
    legacyBusinessAccountId: commerceRoute.accountId,
    legacyPhoneNumberId: commerceRoute.addressId,
    legacyAccessToken: "commerce-secret-token",
  }), /homes-meta-primary/);
  assert.equal(resolveWhatsAppRouteAccessToken(commerceRoute, {
    legacyBusinessAccountId: commerceRoute.accountId,
    legacyPhoneNumberId: commerceRoute.addressId,
    legacyAccessToken: "commerce-secret-token",
  }), "commerce-secret-token");
});

test("disabled route placeholders bind no sender while enabled Homes routes require their own token", () => {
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
      credentialVersion: "homes-meta-unconfigured",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
    },
    enabled: false,
  });
  const env = { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: false } as RuntimeEnv;
  assert.equal(createWhatsAppRouteProviders(env, createChannelRouteDirectory(homesRoute), mockWhatsAppProvider, false).size, 0);
  assert.throws(() => createWhatsAppRouteProviders(
    env,
    createChannelRouteDirectory({ ...homesRoute, enabled: true }),
    mockWhatsAppProvider,
    false,
  ), /requires secret credential profile homes-meta-primary/);
});
