import { readFile } from "node:fs/promises";

import { neoBrandForDomain } from "../src/shared/brand";
import { envSourceFromDotEnv, hasStagingEnvironmentMarkers } from "../src/shared/env";
import { whatsappBusinessProfile } from "../src/shared/meta-whatsapp-profile";
import { parseWhatsAppNumberRoutes, parseWhatsAppRouteAccessTokens } from "../src/shared/whatsapp-routing";

const env = envSourceFromDotEnv();
if (env.APP_ENV?.trim() === "staging" || hasStagingEnvironmentMarkers(env)) {
  throw new Error("Meta profile changes are unavailable in staging.");
}
const routeId = argument("--route");
const apply = process.argv.includes("--apply-profile-image");

if (!routeId || !apply) {
  throw new Error("Usage: npm run brand:meta:profile-image -- --route=<configured-route-id> --apply-profile-image");
}

const route = configuredRoutes().find((candidate) => candidate.routeId === routeId);
if (!route) throw new Error(`No configured WhatsApp route exists with routeId ${routeId}.`);
const brand = neoBrandForDomain(route.domain);
if (!brand.whatsappDisplayName) throw new Error(`Route ${route.routeId} has no product-scoped WhatsApp identity.`);
const token = required(routeToken(route), `access token for WhatsApp route ${route.routeId}`);
const appId = required(env.META_APP_ID, "META_APP_ID");
const version = env.META_GRAPH_API_VERSION?.trim() || "v25.0";
const asset = await readFile(new URL(`../${brand.markPath.replace(/^\//, "")}`, import.meta.url));
const fileName = `${brand.id}-brand-mark.png`;

const session = await graph(`/${encodeURIComponent(appId)}/uploads?${new URLSearchParams({
  file_name: fileName,
  file_length: String(asset.byteLength),
  file_type: "image/png",
}).toString()}`, { token, version, method: "POST" });
const uploadId = stringField(session, "id", "Meta resumable upload session");
const uploaded = await graph(`/${uploadId}`, {
  token,
  version,
  method: "POST",
  headers: { authorization: `OAuth ${token}`, "file_offset": "0", "content-type": "application/octet-stream" },
  body: asset,
});
const handle = stringField(uploaded, "h", "Meta profile-picture handle");
await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile`, {
  token,
  version,
  method: "POST",
  form: { messaging_product: "whatsapp", profile_picture_handle: handle },
});
const verified = await graph(`/${encodeURIComponent(route.phoneNumberId)}/whatsapp_business_profile?fields=profile_picture_url`, { token, version });
const profile = whatsappBusinessProfile(verified);
const active = Boolean(profile && typeof profile === "object" && "profile_picture_url" in profile && typeof profile.profile_picture_url === "string");

console.log(JSON.stringify({
  schemaVersion: "neo-meta-whatsapp-profile-image-v1",
  routeId: route.routeId,
  domain: route.domain,
  brand: brand.name,
  profileImageStatus: active ? "UPDATED_AND_ACTIVE" : "REQUIRES_MANUAL_META_ACTION",
  displayNameStatus: "REQUIRES_MANUAL_META_ACTION",
  nextAction: active
    ? `Request or complete Meta approval for the exact display name ${brand.whatsappDisplayName}, then re-register the number after approval.`
    : "Meta accepted the profile-picture mutation but its read-back did not expose an active image. Confirm the exact phone profile in WhatsApp Manager before retrying; do not assume the upload is live.",
}, null, 2));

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

async function graph(path: string, input: {
  token: string;
  version: string;
  method?: "GET" | "POST";
  form?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Buffer;
}): Promise<Record<string, unknown>> {
  const form = input.form ? new URLSearchParams(input.form) : undefined;
  const response = await fetch(`https://graph.facebook.com/${input.version}${path}`, {
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${input.token}`, ...(input.headers ?? {}) },
    body: input.body ?? form,
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const error = payload.error;
    const message = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : `Meta Graph request failed (${response.status}).`;
    throw new Error(message);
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

function stringField(value: Record<string, unknown>, key: string, label: string): string {
  const result = value[key];
  if (typeof result !== "string" || !result.trim()) throw new Error(`${label} was not returned by Meta.`);
  return result;
}
