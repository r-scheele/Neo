import type { AppEnv, RuntimeEnv } from "./env";
import type { VersionedContractId } from "./platform/domain-tools";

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

function parseRoute(value: unknown, index: number): WhatsAppNumberRouteConfig {
  const route = recordValue(value);
  const environment = stringValue(route?.environment);
  if (!route || (environment !== "local" && environment !== "test" && environment !== "staging" && environment !== "production")) {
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

export function configuredWhatsAppRouteCredential(
  route: Pick<WhatsAppNumberRouteConfig, "domain" | "businessAccountId" | "phoneNumberId" | "credentialProfileId" | "credentialVersion">,
  env: Pick<RuntimeEnv, "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | "META_WHATSAPP_PHONE_NUMBER_ID" | "META_WHATSAPP_ACCESS_TOKEN" | "META_CREDENTIAL_VERSION" | "WHATSAPP_ROUTE_ACCESS_TOKENS">,
): { accessToken: string; credentialVersion: string | undefined } | undefined {
  if (route.domain === "commerce" && route.businessAccountId === env.META_WHATSAPP_BUSINESS_ACCOUNT_ID
    && route.phoneNumberId === env.META_WHATSAPP_PHONE_NUMBER_ID && env.META_WHATSAPP_ACCESS_TOKEN?.trim()) {
    return { accessToken: env.META_WHATSAPP_ACCESS_TOKEN.trim(), credentialVersion: env.META_CREDENTIAL_VERSION };
  }
  const accessToken = parseWhatsAppRouteAccessTokens(env.WHATSAPP_ROUTE_ACCESS_TOKENS).get(route.credentialProfileId);
  return accessToken ? { accessToken, credentialVersion: route.credentialVersion } : undefined;
}
