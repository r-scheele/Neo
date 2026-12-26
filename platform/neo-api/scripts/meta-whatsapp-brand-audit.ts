import { createHash } from "node:crypto";

import { canonicalNeoBrandSiteUrl, expectedWhatsAppDisplayName, neoBrandForDomain } from "../src/shared/brand";
import { envSourceFromDotEnv } from "../src/shared/env";
import { whatsappBusinessProfile } from "../src/shared/meta-whatsapp-profile";
import { parseWhatsAppNumberRoutes, parseWhatsAppRouteAccessTokens } from "../src/shared/whatsapp-routing";

type Route = {
  routeId: string;
  domain: string;
  phoneNumberId: string;
  credentialProfileId?: string;
  environment?: string;
};

const env = envSourceFromDotEnv();
const graphApiVersion = env.META_GRAPH_API_VERSION?.trim() || "v25.0";
const routes = configuredRoutes();

const results = await Promise.all(routes.map(auditRoute));
console.log(JSON.stringify({
  schemaVersion: "neo-meta-whatsapp-brand-audit-v1",
  mutation: "none",
  routes: results,
}, null, 2));

function configuredRoutes(): Route[] {
  const configured = parseWhatsAppNumberRoutes(env.WHATSAPP_NUMBER_ROUTES);
  if (configured?.length) return configured.map((route) => ({ routeId: route.routeId, domain: route.domain, phoneNumberId: route.phoneNumberId, credentialProfileId: route.credentialProfileId, environment: route.environment }));
  if (env.META_WHATSAPP_PHONE_NUMBER_ID?.trim()) return [{ routeId: "commerce-primary", domain: "commerce", phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID.trim() }];
  return [{ routeId: "commerce-primary", domain: "commerce", phoneNumberId: "", }];
}

async function auditRoute(route: Route) {
  const brand = neoBrandForDomain(route.domain);
  const expectedWebsite = canonicalNeoBrandSiteUrl(brand.id);
  const base = {
    routeId: route.routeId,
    domain: route.domain,
    expectedDisplayName: expectedWhatsAppDisplayName(route.domain, route.environment ?? env.APP_ENV) ?? brand.name,
    expectedWebsite,
    phoneNumberIdSha256: route.phoneNumberId ? sha256(route.phoneNumberId) : undefined,
  };
  if (!route.phoneNumberId) return { ...base, status: "BLOCKED_BY_MISSING_CONFIG", reason: "No configured Meta phone_number_id exists for this route." };
  const token = routeToken(route);
  if (!token) return { ...base, status: "BLOCKED_BY_MISSING_CONFIG", reason: "META_WHATSAPP_ACCESS_TOKEN is not configured." };

  const number = await graph(`/${encodeURIComponent(route.phoneNumberId)}?fields=verified_name,display_phone_number,status,quality_rating,code_verification_status`, token);
  if ("error" in number) return { ...base, ...number };
  const profile = await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`, token);
  if ("error" in profile) return { ...base, ...profile };
  const currentDisplayName = typeof number.payload.verified_name === "string" ? number.payload.verified_name : undefined;
  const businessProfile = whatsappBusinessProfile(profile.payload);
  const profilePictureConfigured = Boolean(businessProfile && typeof businessProfile === "object" && "profile_picture_url" in businessProfile && typeof businessProfile.profile_picture_url === "string");
  const websites: string[] = businessProfile && typeof businessProfile === "object" && "websites" in businessProfile && Array.isArray(businessProfile.websites)
    ? businessProfile.websites.filter((value: unknown): value is string => typeof value === "string")
    : [];
  const websiteConfigured = websites.some((website: string) => normalizeUrl(website) === normalizeUrl(expectedWebsite));
  const correct = currentDisplayName?.trim().toLocaleLowerCase() === base.expectedDisplayName.toLocaleLowerCase();
  return {
    ...base,
    status: correct && profilePictureConfigured && websiteConfigured ? "ALREADY_CORRECT" : "REQUIRES_MANUAL_META_ACTION",
    currentDisplayName,
    profilePictureConfigured,
    websiteConfigured,
    numberStatus: typeof number.payload.status === "string" ? number.payload.status : undefined,
    qualityRating: typeof number.payload.quality_rating === "string" ? number.payload.quality_rating : undefined,
    codeVerificationStatus: typeof number.payload.code_verification_status === "string" ? number.payload.code_verification_status : undefined,
    requiredAction: correct && profilePictureConfigured && websiteConfigured
      ? undefined
      : "Complete the exact Meta display-name approval, upload the approved brand mark, and set only the route's canonical website through the guarded profile command. Re-register only after Meta approves a name change.",
  };
}

function routeToken(route: Route): string | undefined {
  const scoped = route.credentialProfileId ? parseWhatsAppRouteAccessTokens(env.WHATSAPP_ROUTE_ACCESS_TOKENS).get(route.credentialProfileId) : undefined;
  if (scoped) return scoped;
  return route.domain === "commerce" ? env.META_WHATSAPP_ACCESS_TOKEN?.trim() : undefined;
}

async function graph(path: string, token: string): Promise<{ payload: Record<string, unknown> } | { error: { status: "BLOCKED_BY_PERMISSION" | "REQUIRES_MANUAL_META_ACTION"; reason: string } }> {
  try {
    const response = await fetch(`https://graph.facebook.com/${graphApiVersion}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await response.json() as Record<string, unknown>;
    if (response.ok) return { payload };
    const message = typeof payload.error === "object" && payload.error && "message" in payload.error && typeof payload.error.message === "string"
      ? payload.error.message : `Meta Graph request failed (${response.status}).`;
    const status = response.status === 401 || response.status === 403 || /permission|access token|authorization/i.test(message)
      ? "BLOCKED_BY_PERMISSION" : "REQUIRES_MANUAL_META_ACTION";
    return { error: { status, reason: message } };
  } catch (error) {
    return { error: { status: "REQUIRES_MANUAL_META_ACTION", reason: error instanceof Error ? error.message : "Meta Graph request failed." } };
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeUrl(value: string): string | undefined {
  try {
    return new URL(value).toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}
