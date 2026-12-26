import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../../whatsapp/neo-registration/src/registration";
import { createHash } from "node:crypto";

import { expectedWhatsAppDisplayName, neoBrandForDomain, type NeoBrandId } from "./brand";
import type { AppEnv, RuntimeEnv } from "./env";
import type { ProviderCertificationTarget } from "./provider-certification";
import {
  CHANNEL_ROUTE_SCHEMA_VERSION,
  createChannelRouteDirectory,
  resolveChannelRoute,
  type ChannelRoute,
  type ChannelRouteDirectory,
} from "./platform/channel-routing";
import type { VersionedContractId } from "./platform/domain-tools";
import type { WhatsAppInboundWebhookEvent } from "./whatsapp-contracts";
import { configuredWhatsAppRouteCredential, parseWhatsAppNumberRoutes, type WhatsAppNumberRouteConfig } from "./whatsapp-route-config";

export { parseWhatsAppNumberRoutes, parseWhatsAppRouteAccessTokens, type WhatsAppNumberRouteConfig } from "./whatsapp-route-config";

export type WhatsAppNumberRouteHealth = {
  routeId: string;
  tenantId: string;
  domain: string;
  brandId: NeoBrandId;
  brandName: string;
  expectedWhatsAppDisplayName?: string;
  environment: string;
  enabled: boolean;
  providerBound: boolean;
  certificationRequired?: boolean;
  certified?: boolean;
  certificationExpiresAt?: string;
  displayPhoneNumberConfigured: boolean;
  accountIdSha256: string;
  phoneNumberIdSha256: string;
  displayPhoneNumberSha256: string;
  credentialProfileId: string;
  credentialVersion: string;
  featureProfileId: string;
  templateProfileId: string;
  flowProfileId: string;
  evidenceProfileId: string;
};

export type WhatsAppNumberRouteReleaseTarget = {
  schemaVersion: "neo-whatsapp-number-release-target-v1";
  routeId: string;
  tenantId: string;
  domain: string;
  brandId: NeoBrandId;
  expectedWhatsAppDisplayName?: string;
  environment: string;
  provider: string;
  accountIdSha256: string;
  phoneNumberIdSha256: string;
  displayPhoneNumberSha256: string;
  eventContractVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
  credentialProfileId: string;
  credentialVersion: string;
  featureProfileId: string;
  templateProfileId: string;
  flowProfileId: string;
  evidenceProfileId: string;
  applicationRelease: string;
  applicationImageDigest: string;
  callbackUrl: string;
};

const SUPPORTED_WHATSAPP_VERTICAL_CONTRACTS: Readonly<Record<string, {
  eventContractVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
}>> = Object.freeze({
  commerce: {
    eventContractVersion: "neo-commerce-provider-events-v1",
    turnContractVersion: "neo-commerce-whatsapp-turn-v1",
  },
  [NEO_REGISTRATION_DOMAIN]: { eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN },
  homes: {
    eventContractVersion: "neo-homes-provider-events-v1",
    turnContractVersion: "neo-homes-whatsapp-turn-v1",
  },
});

export function resolveWhatsAppRouteAccessToken(
  route: ChannelRoute,
  credentials: {
    legacyBusinessAccountId?: string;
    legacyPhoneNumberId?: string;
    legacyAccessToken?: string;
    legacyCredentialVersion?: string;
    routeAccessTokens?: string;
  },
): string {
  const credential = configuredWhatsAppRouteCredential({
    domain: route.domain, businessAccountId: route.accountId, phoneNumberId: route.addressId,
    credentialProfileId: route.operationalProfile.credentialProfileId,
    credentialVersion: route.operationalProfile.credentialVersion,
  }, {
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: credentials.legacyBusinessAccountId,
    META_WHATSAPP_PHONE_NUMBER_ID: credentials.legacyPhoneNumberId,
    META_WHATSAPP_ACCESS_TOKEN: credentials.legacyAccessToken,
    WHATSAPP_ROUTE_ACCESS_TOKENS: credentials.routeAccessTokens,
    META_CREDENTIAL_VERSION: credentials.legacyCredentialVersion,
  });
  if (!credential) {
    throw new Error(`WhatsApp route ${route.routeId} requires secret credential profile ${route.operationalProfile.credentialProfileId} in WHATSAPP_ROUTE_ACCESS_TOKENS.`);
  }
  if (route.environment === "staging" && credential.credentialVersion !== route.operationalProfile.credentialVersion) {
    throw new Error("WHATSAPP_NUMBER_ROUTES and META_CREDENTIAL_VERSION must agree for the staging sender.");
  }
  return credential.accessToken;
}

export function whatsappRouteDirectoryFromEnv(env: Pick<RuntimeEnv,
  "APP_ENV" | "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | "META_WHATSAPP_PHONE_NUMBER_ID" | "META_WHATSAPP_DISPLAY_PHONE_NUMBER" | "META_CREDENTIAL_VERSION" | "WHATSAPP_NUMBER_ROUTES"
>): ChannelRouteDirectory | undefined {
  const configured = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
  const routes = configured?.length ? configured : defaultCommerceRoute(env);
  for (const route of routes) assertSupportedVerticalContract(route);
  return routes.length ? createChannelRouteDirectory(...routes.map(toChannelRoute)) : undefined;
}

export function resolveWhatsAppNumberRoute(
  directory: ChannelRouteDirectory,
  provider: string,
  environment: AppEnv,
  event: Pick<WhatsAppInboundWebhookEvent, "channelAddress">,
): ChannelRoute {
  if (!event.channelAddress) throw new Error("WhatsApp webhook is missing its receiving business account or phone-number ID.");
  return resolveChannelRoute(directory, {
    channel: "whatsapp",
    provider,
    accountId: event.channelAddress.businessAccountId,
    addressId: event.channelAddress.phoneNumberId,
    environment,
  });
}

export function whatsappNumberRouteHealth(
  directory: ChannelRouteDirectory | undefined,
  providersByRouteId: ReadonlyMap<string, unknown> = new Map(),
  certificationByRouteId: ReadonlyMap<string, { required: boolean; certified: boolean; expiresAt?: string }> = new Map(),
): WhatsAppNumberRouteHealth[] {
  if (!directory) return [];
  return [...directory.values()].map((route) => {
    const certification = certificationByRouteId.get(route.routeId);
    const brand = neoBrandForDomain(route.domain);
    const displayName = expectedWhatsAppDisplayName(route.domain, route.environment);
    return {
      routeId: route.routeId,
      tenantId: route.tenantId,
      domain: route.domain,
      brandId: brand.id,
      brandName: brand.name,
      ...(displayName ? { expectedWhatsAppDisplayName: displayName } : {}),
      environment: route.environment,
      enabled: route.enabled,
      providerBound: providersByRouteId.has(route.routeId),
      ...(certification ? {
        certificationRequired: certification.required,
        certified: certification.certified,
        ...(certification.expiresAt ? { certificationExpiresAt: certification.expiresAt } : {}),
      } : {}),
      displayPhoneNumberConfigured: route.operationalProfile.displayAddress !== "unconfigured",
      accountIdSha256: sha256(route.accountId),
      phoneNumberIdSha256: sha256(route.addressId),
      displayPhoneNumberSha256: sha256(route.operationalProfile.displayAddress),
      credentialProfileId: route.operationalProfile.credentialProfileId,
      credentialVersion: route.operationalProfile.credentialVersion,
      featureProfileId: route.operationalProfile.featureProfileId,
      templateProfileId: route.operationalProfile.templateProfileId,
      flowProfileId: route.operationalProfile.flowProfileId,
      evidenceProfileId: route.operationalProfile.evidenceProfileId,
    };
  }).sort((left, right) => left.routeId.localeCompare(right.routeId));
}

export function whatsappNumberRouteCertificationTarget(
  route: ChannelRoute,
  baseTarget: ProviderCertificationTarget,
): ProviderCertificationTarget {
  if (baseTarget.capability !== "whatsapp") throw new Error("WhatsApp routes require a WhatsApp certification target.");
  const routeFingerprint = sha256([
    route.routeId,
    route.tenantId,
    route.domain,
    route.environment,
    route.accountId,
    route.addressId,
    route.operationalProfile.displayAddress,
    route.operationalProfile.evidenceProfileId,
  ].join(":"));
  return {
    ...baseTarget,
    adapterVersion: `${baseTarget.adapterVersion}:route-${routeFingerprint.slice(0, 16)}`,
    credentialVersion: route.operationalProfile.credentialVersion,
  };
}

export function configuredStagingWhatsAppRoute(env: RuntimeEnv): ChannelRoute {
  const directory = whatsappRouteDirectoryFromEnv(env);
  const route = directory && [...directory.values()].find((candidate) => candidate.enabled
    && candidate.domain === "commerce" && candidate.environment === "staging" && candidate.accountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && candidate.addressId === env.META_WHATSAPP_PHONE_NUMBER_ID);
  if (!route) throw new Error("Staging Meta requires an enabled route for the configured sender.");
  return route;
}

export function configuredWhatsAppCertificationTarget(
  env: RuntimeEnv,
  baseTarget: ProviderCertificationTarget,
): ProviderCertificationTarget {
  if (env.APP_ENV !== "staging" || env.MOCK_WHATSAPP_PROVIDER || baseTarget.provider !== "meta") return baseTarget;
  return whatsappNumberRouteCertificationTarget(configuredStagingWhatsAppRoute(env), baseTarget);
}

export function whatsappNumberRouteReleaseTarget(
  route: ChannelRoute,
  deployment: { applicationRelease: string; applicationImageDigest: string; callbackUrl: string },
): WhatsAppNumberRouteReleaseTarget {
  if (!route.enabled) throw new Error(`WhatsApp route ${route.routeId} is disabled and cannot produce a release target.`);
  if (route.operationalProfile.displayAddress === "unconfigured") {
    throw new Error(`WhatsApp route ${route.routeId} requires its exact display phone number before qualification.`);
  }
  if (!deployment.applicationRelease.trim()
    || !/^sha256:[a-f0-9]{64}$/.test(deployment.applicationImageDigest)
    || !/^https:\/\//.test(deployment.callbackUrl)) {
    throw new Error("WhatsApp route qualification requires an immutable release, image digest, and HTTPS callback URL.");
  }
  const displayName = expectedWhatsAppDisplayName(route.domain, route.environment);
  return {
    schemaVersion: "neo-whatsapp-number-release-target-v1",
    routeId: route.routeId,
    tenantId: route.tenantId,
    domain: route.domain,
    brandId: neoBrandForDomain(route.domain).id,
    ...(displayName ? { expectedWhatsAppDisplayName: displayName } : {}),
    environment: route.environment,
    provider: route.provider,
    accountIdSha256: sha256(route.accountId),
    phoneNumberIdSha256: sha256(route.addressId),
    displayPhoneNumberSha256: sha256(route.operationalProfile.displayAddress),
    eventContractVersion: route.eventContractVersion,
    turnContractVersion: route.turnContractVersion,
    credentialProfileId: route.operationalProfile.credentialProfileId,
    credentialVersion: route.operationalProfile.credentialVersion,
    featureProfileId: route.operationalProfile.featureProfileId,
    templateProfileId: route.operationalProfile.templateProfileId,
    flowProfileId: route.operationalProfile.flowProfileId,
    evidenceProfileId: route.operationalProfile.evidenceProfileId,
    applicationRelease: deployment.applicationRelease.trim(),
    applicationImageDigest: deployment.applicationImageDigest,
    callbackUrl: deployment.callbackUrl,
  };
}

function defaultCommerceRoute(env: Pick<RuntimeEnv, "APP_ENV" | "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | "META_WHATSAPP_PHONE_NUMBER_ID" | "META_WHATSAPP_DISPLAY_PHONE_NUMBER" | "META_CREDENTIAL_VERSION">): WhatsAppNumberRouteConfig[] {
  if (!env.META_WHATSAPP_BUSINESS_ACCOUNT_ID || !env.META_WHATSAPP_PHONE_NUMBER_ID) return [];
  return [{
    routeId: "commerce-primary",
    businessAccountId: env.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
    phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID,
    tenantId: "neo",
    domain: "commerce",
    environment: env.APP_ENV,
    eventContractVersion: "neo-commerce-provider-events-v1",
    turnContractVersion: "neo-commerce-whatsapp-turn-v1",
    displayPhoneNumber: env.META_WHATSAPP_DISPLAY_PHONE_NUMBER ?? "unconfigured",
    credentialProfileId: "commerce-meta-primary",
    credentialVersion: (env.APP_ENV === "staging" ? env.META_CREDENTIAL_VERSION : undefined) ?? "commerce-meta-unversioned",
    featureProfileId: "commerce-whatsapp-primary",
    templateProfileId: "commerce-templates-primary",
    flowProfileId: "commerce-flows-primary",
    evidenceProfileId: "commerce-release-primary",
    enabled: true,
  }];
}

function toChannelRoute(route: WhatsAppNumberRouteConfig): ChannelRoute {
  return {
    schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION,
    routeId: route.routeId,
    channel: "whatsapp",
    provider: "meta",
    accountId: route.businessAccountId,
    addressId: route.phoneNumberId,
    tenantId: route.tenantId,
    domain: route.domain,
    environment: route.environment,
    eventContractVersion: route.eventContractVersion,
    turnContractVersion: route.turnContractVersion,
    operationalProfile: {
      displayAddress: route.displayPhoneNumber,
      credentialProfileId: route.credentialProfileId,
      credentialVersion: route.credentialVersion,
      featureProfileId: route.featureProfileId,
      templateProfileId: route.templateProfileId,
      flowProfileId: route.flowProfileId,
      evidenceProfileId: route.evidenceProfileId,
    },
    enabled: route.enabled,
  };
}

function assertSupportedVerticalContract(route: WhatsAppNumberRouteConfig): void {
  const supported = SUPPORTED_WHATSAPP_VERTICAL_CONTRACTS[route.domain];
  if (!supported
    || route.eventContractVersion !== supported.eventContractVersion
    || route.turnContractVersion !== supported.turnContractVersion) {
    throw new Error(`WHATSAPP_NUMBER_ROUTES route ${route.routeId} does not match a registered vertical contract.`);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
