import { createHash } from "node:crypto";

import { canonicalNeoBrandSiteUrl, neoBrandForDomain } from "../src/shared/brand";
import { envSourceFromDotEnv, hasStagingEnvironmentMarkers } from "../src/shared/env";
import { whatsappBusinessProfile } from "../src/shared/meta-whatsapp-profile";
import { parseWhatsAppNumberRoutes, parseWhatsAppRouteAccessTokens } from "../src/shared/whatsapp-routing";

const env = envSourceFromDotEnv();
if (env.APP_ENV?.trim() === "staging" || hasStagingEnvironmentMarkers(env)) {
  throw new Error("Meta profile changes are unavailable in staging.");
}
const routeId = argument("--route");
const apply = process.argv.includes("--apply-website");
const replace = process.argv.includes("--replace-websites");

if (!routeId || !apply) {
  throw new Error("Usage: npm run brand:meta:profile-website -- --route=<configured-route-id> --apply-website [--replace-websites]");
}

const route = configuredRoutes().find((candidate) => candidate.routeId === routeId);
if (!route) throw new Error(`No configured WhatsApp route exists with routeId ${routeId}.`);
const brand = neoBrandForDomain(route.domain);
if (!brand.whatsappDisplayName) throw new Error(`Route ${route.routeId} has no product-scoped WhatsApp identity.`);
const website = canonicalNeoBrandSiteUrl(brand.id);
const token = required(routeToken(route), `access token for WhatsApp route ${route.routeId}`);
const version = env.META_GRAPH_API_VERSION?.trim() || "v25.0";
const current = await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile?fields=websites`, { token, version });
const profile = whatsappBusinessProfile(current);
const websites: string[] = profile && typeof profile === "object" && "websites" in profile && Array.isArray(profile.websites)
  ? profile.websites.filter((value: unknown): value is string => typeof value === "string")
  : [];

if (websites.some((value: string) => normalizeUrl(value) === normalizeUrl(website))) {
  console.log(JSON.stringify({ schemaVersion: "neo-meta-whatsapp-profile-website-v1", mutation: "none", routeId: route.routeId, brand: brand.name, website, status: "ALREADY_CORRECT" }, null, 2));
} else {
  if (websites.length > 0 && !replace) {
    throw new Error("The existing business profile has one or more website values. Refusing to replace them implicitly; review them in WhatsApp Manager and rerun with --replace-websites only when replacing that field with this route's canonical URL is intended.");
  }
  await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile`, {
    token,
    version,
    method: "POST",
    form: { messaging_product: "whatsapp", websites: JSON.stringify([website]) },
  });
  const verified = await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile?fields=websites`, { token, version });
  const verifiedProfile = whatsappBusinessProfile(verified);
  const verifiedWebsites: string[] = verifiedProfile && typeof verifiedProfile === "object" && "websites" in verifiedProfile && Array.isArray(verifiedProfile.websites)
    ? verifiedProfile.websites.filter((value: unknown): value is string => typeof value === "string")
    : [];
  const active = verifiedWebsites.some((value: string) => normalizeUrl(value) === normalizeUrl(website));
  console.log(JSON.stringify({
    schemaVersion: "neo-meta-whatsapp-profile-website-v1",
    mutation: "website-only",
    routeId: route.routeId,
    domain: route.domain,
    brand: brand.name,
    website,
    phoneNumberIdSha256: sha256(route.phoneNumberId),
    status: active ? "UPDATED_AND_ACTIVE" : "REQUIRES_MANUAL_META_ACTION",
    nextAction: active ? "Confirm the same website on a real WhatsApp client before using it as profile-rendering evidence." : "Confirm the exact phone profile in WhatsApp Manager before retrying; do not assume the update is live.",
  }, null, 2));
}

function configuredRoutes(): Array<{ routeId: string; domain: string; phoneNumberId: string; credentialProfileId?: string }> {
  const configured = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
  if (configured?.length) return configured.map((item) => ({ routeId: item.routeId, domain: item.domain, phoneNumberId: item.phoneNumberId, credentialProfileId: item.credentialProfileId }));
  const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  return [{ routeId: "commerce-primary", domain: "commerce", phoneNumberId }];
}

function routeToken(route: { domain: string; credentialProfileId?: string }): string | undefined {
  const scoped = route.credentialProfileId ? parseWhatsAppRouteAccessTokens(env.WHATSAPP_ROUTE_ACCESS_TOKENS).get(route.credentialProfileId) : undefined;
  if (scoped) return scoped;
  return route.domain === "commerce" ? env.META_WHATSAPP_ACCESS_TOKEN?.trim() : undefined;
}

async function graph(path: string, input: { token: string; version: string; method?: "GET" | "POST"; form?: Record<string, string> }): Promise<Record<string, unknown>> {
  const response = await fetch(`https://graph.facebook.com/${input.version}${path}`, {
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${input.token}` },
    body: input.form ? new URLSearchParams(input.form) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const error = payload.error;
    throw new Error(error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : `Meta Graph request failed (${response.status}).`);
  }
  return payload;
}

function argument(name: string): string | undefined {
  const value = process.argv.find((item) => item.startsWith(`${name}=`));
  return value?.slice(name.length + 1).trim() || undefined;
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function normalizeUrl(value: string): string | undefined {
  try {
    return new URL(value).toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
