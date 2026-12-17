import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../../whatsapp/neo-registration/src/registration";
import { createHash } from "node:crypto";

import { neoBrandForDomain, type NeoBrandId } from "./brand";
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

export type WhatsAppNumberRouteConfig = {
  routeId: string;
  businessAccountId: string;
  phoneNumberId: string;
  tenantId: string;
  domain: string;
  environment: AppEnv;
  eventContractVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
  displayPhoneNumber: string;
  credentialProfileId: string;
  credentialVersion: string;
  featureProfileId: string;
  templateProfileId: string;
  flowProfileId: string;
  evidenceProfileId: string;
  enabled: boolean;
};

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

export function parseWhatsAppNumberRoutes(value: string | undefined): WhatsAppNumberRouteConfig[] | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("WHATSAPP_NUMBER_ROUTES must be valid JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("WHATSAPP_NUMBER_ROUTES must be a non-empty JSON array.");
  return parsed.map((entry, index) => parseRoute(entry, index));
}

export function parseWhatsAppRouteAccessTokens(value: string | undefined): ReadonlyMap<string, string> {
  const trimmed = value?.trim();
  if (!trimmed) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("WHATSAPP_ROUTE_ACCESS_TOKENS must be valid JSON.");
  }
  const record = recordValue(parsed);
  if (!record || Object.keys(record).length === 0) throw new Error("WHATSAPP_ROUTE_ACCESS_TOKENS must be a non-empty JSON object.");
  const tokens = new Map<string, string>();
  for (const [profileId, token] of Object.entries(record)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(profileId) || typeof token !== "string" || !token.trim()) {
      throw new Error("WHATSAPP_ROUTE_ACCESS_TOKENS requires stable profile IDs and non-empty secret values.");
    }
    tokens.set(profileId, token.trim());
  }
  return tokens;
}

export function resolveWhatsAppRouteAccessToken(
  route: ChannelRoute,
  credentials: {
    legacyBusinessAccountId?: string;
    legacyPhoneNumberId?: string;
    legacyAccessToken?: string;
    routeAccessTokens?: string;
  },
): string {
  const legacyCommerceRoute = route.domain === "commerce"
    && route.accountId === credentials.legacyBusinessAccountId
    && route.addressId === credentials.legacyPhoneNumberId;
  if (legacyCommerceRoute && credentials.legacyAccessToken?.trim()) return credentials.legacyAccessToken.trim();
  const token = parseWhatsAppRouteAccessTokens(credentials.routeAccessTokens).get(route.operationalProfile.credentialProfileId);
  if (!token) {
    throw new Error(`WhatsApp route ${route.routeId} requires secret credential profile ${route.operationalProfile.credentialProfileId} in WHATSAPP_ROUTE_ACCESS_TOKENS.`);
  }
  return token;
}

export function whatsappRouteDirectoryFromEnv(env: Pick<RuntimeEnv,
  "APP_ENV" | "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | "META_WHATSAPP_PHONE_NUMBER_ID" | "META_WHATSAPP_DISPLAY_PHONE_NUMBER" | "WHATSAPP_NUMBER_ROUTES"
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
    return {
      routeId: route.routeId,
      tenantId: route.tenantId,
      domain: route.domain,
      brandId: brand.id,
      brandName: brand.name,
      ...(brand.whatsappDisplayName ? { expectedWhatsAppDisplayName: brand.whatsappDisplayName } : {}),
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
  return {
    schemaVersion: "neo-whatsapp-number-release-target-v1",
    routeId: route.routeId,
    tenantId: route.tenantId,
    domain: route.domain,
    brandId: neoBrandForDomain(route.domain).id,
    ...(neoBrandForDomain(route.domain).whatsappDisplayName ? { expectedWhatsAppDisplayName: neoBrandForDomain(route.domain).whatsappDisplayName } : {}),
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

function defaultCommerceRoute(env: Pick<RuntimeEnv, "APP_ENV" | "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | "META_WHATSAPP_PHONE_NUMBER_ID" | "META_WHATSAPP_DISPLAY_PHONE_NUMBER">): WhatsAppNumberRouteConfig[] {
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
    credentialVersion: "commerce-meta-unversioned",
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

function parseRoute(value: unknown, index: number): WhatsAppNumberRouteConfig {
  const route = recordValue(value);
  const environment = stringValue(route?.environment);
  if (!route || (environment !== "local" && environment !== "test" && environment !== "production")) {
    throw new Error(`WHATSAPP_NUMBER_ROUTES[${index}] must declare a valid environment.`);
  }
  const enabled = route.enabled;
  if (typeof enabled !== "boolean") throw new Error(`WHATSAPP_NUMBER_ROUTES[${index}].enabled must be a boolean.`);
  return {
    routeId: requiredString(route.routeId, index, "routeId"),
    businessAccountId: requiredString(route.businessAccountId, index, "businessAccountId"),
    phoneNumberId: requiredString(route.phoneNumberId, index, "phoneNumberId"),
    tenantId: requiredString(route.tenantId, index, "tenantId"),
    domain: requiredString(route.domain, index, "domain"),
    environment,
    eventContractVersion: requiredString(route.eventContractVersion, index, "eventContractVersion") as VersionedContractId,
    turnContractVersion: requiredString(route.turnContractVersion, index, "turnContractVersion") as VersionedContractId,
    displayPhoneNumber: requiredString(route.displayPhoneNumber, index, "displayPhoneNumber"),
    credentialProfileId: requiredString(route.credentialProfileId, index, "credentialProfileId"),
    credentialVersion: requiredString(route.credentialVersion, index, "credentialVersion"),
    featureProfileId: requiredString(route.featureProfileId, index, "featureProfileId"),
    templateProfileId: requiredString(route.templateProfileId, index, "templateProfileId"),
    flowProfileId: requiredString(route.flowProfileId, index, "flowProfileId"),
    evidenceProfileId: requiredString(route.evidenceProfileId, index, "evidenceProfileId"),
    enabled,
  };
}

function requiredString(value: unknown, index: number, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`WHATSAPP_NUMBER_ROUTES[${index}].${field} is required.`);
  return value.trim();
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
