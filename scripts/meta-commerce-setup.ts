import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { openDatabase, runMigrations } from "../src/db";
import { apiUrl, readEnv } from "../src/env";
import { createMetaCatalogProviderFromEnv, syncMetaCommerceCatalog } from "../src/meta-commerce";
import { assertProviderCertification, providerCertificationGate, providerCertificationTargetsFromEnv } from "../src/provider-certification";

const env = readEnv();
const args = new Set(process.argv.slice(2));
const catalogOnly = args.has("--catalog-only");
const publish = args.has("--publish");
const validateBuyerCheckoutOnly = args.has("--validate-buyer-checkout");

if (catalogOnly && validateBuyerCheckoutOnly) {
  throw new Error("--catalog-only and --validate-buyer-checkout cannot be combined.");
}

if (publish && validateBuyerCheckoutOnly) {
  throw new Error("--validate-buyer-checkout never publishes a Flow; remove --publish.");
}

if (validateBuyerCheckoutOnly && !env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID) {
  throw new Error("META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID is required for draft validation; this command never creates a Flow.");
}

const version = env.META_GRAPH_API_VERSION ?? "v25.0";
const token = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
const db = openDatabase(env.DATABASE_URL);
await runMigrations(db);
const certificationTargets = providerCertificationTargetsFromEnv(env, {
  whatsapp: env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta",
  payment: env.MOCK_PAYMENT_PROVIDER ? "mock" : env.PAYMENT_PROVIDER ?? "paystack",
  logistics: env.MOCK_LOGISTICS_PROVIDER ? "mock" : env.LOGISTICS_PROVIDER ?? "kwik",
  payout: "disabled",
});

try {
if (!catalogOnly) {
  await assertProviderCertification(db, providerCertificationGate(env, certificationTargets.whatsapp));
  const wabaId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
  const allFlows = [
    { envKey: "META_WHATSAPP_ADDRESS_FLOW_ID", name: "Neo delivery address", category: "OTHER", path: "assets/whatsapp-flows/address-capture.json" },
    { envKey: "META_WHATSAPP_PAYMENT_FLOW_ID", name: "Neo payment method", category: "OTHER", path: "assets/whatsapp-flows/payment-method.json" },
    { envKey: "META_WHATSAPP_VERIFICATION_FLOW_ID", name: "Neo seller verification", category: "SIGN_UP", path: "assets/whatsapp-flows/seller-verification.json" },
    { envKey: "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID", name: "Neo buyer checkout", category: "OTHER", path: "assets/whatsapp-flows/buyer-checkout.json", endpointPath: "/webhooks/whatsapp/flows" },
  ] as const;
  const flows = validateBuyerCheckoutOnly ? [allFlows[3]] : allFlows;

  for (const flow of flows) {
    const configuredId = env[flow.envKey];
    const existing = configuredId ? { id: configuredId } : await findFlow(wabaId, flow.name);
    const flowId = existing?.id ?? (await graph(`/${wabaId}/flows`, { method: "POST", form: { name: flow.name, categories: JSON.stringify([flow.category]) } })).id;
    if (validateBuyerCheckoutOnly) {
      const current = await graph(`/${flowId}?fields=id,name,status,validation_errors,health_status`);
      if (current.status !== "DRAFT") {
        throw new Error(`Buyer checkout Flow ${flowId} must be DRAFT for validation; received ${String(current.status ?? "unknown")}.`);
      }
    } else if ("endpointPath" in flow) {
      await graph(`/${flowId}`, { method: "POST", form: { endpoint_uri: new URL(flow.endpointPath, apiUrl(env)).toString() } });
    }
    const json = await readFile(resolve(process.cwd(), flow.path));
    const form = new FormData();
    form.set("name", "flow.json");
    form.set("asset_type", "FLOW_JSON");
    form.set("file", new Blob([json], { type: "application/json" }), "flow.json");
    const upload = await graph(`/${flowId}/assets`, { method: "POST", body: form });
    if (Array.isArray(upload.validation_errors) && upload.validation_errors.length > 0) {
      throw new Error(`${flow.name} failed validation: ${JSON.stringify(upload.validation_errors)}`);
    }
    const details = await graph(`/${flowId}?fields=id,name,status,validation_errors,health_status`);
    if (Array.isArray(details.validation_errors) && details.validation_errors.length > 0) throw new Error(`${flow.name} has validation errors.`);
    if (publish && details.status !== "PUBLISHED") await graph(`/${flowId}/publish`, { method: "POST" });
    console.log(JSON.stringify({ envKey: flow.envKey, id: flowId, name: flow.name, status: publish ? "PUBLISHED" : details.status }));
  }
}

if (!validateBuyerCheckoutOnly && env.META_COMMERCE_CATALOG_ID) {
    await assertProviderCertification(db, providerCertificationGate(env, certificationTargets.meta_catalogue));
    const result = await syncMetaCommerceCatalog(db, {
      appUrl: env.APP_URL,
      catalogId: env.META_COMMERCE_CATALOG_ID,
      provider: createMetaCatalogProviderFromEnv(env),
    });
    console.log(JSON.stringify({ catalogId: env.META_COMMERCE_CATALOG_ID, ...result }));
} else if (catalogOnly) {
  throw new Error("META_COMMERCE_CATALOG_ID is required for catalog sync.");
}
} finally {
  await db.close();
}

async function findFlow(wabaId: string, name: string): Promise<{ id: string } | undefined> {
  const payload = await graph(`/${wabaId}/flows?fields=id,name,status`);
  const flows = Array.isArray(payload.data) ? payload.data as Array<{ id?: unknown; name?: unknown }> : [];
  return flows.find((item): item is { id: string; name: string } => item.name === name && typeof item.id === "string");
}

async function graph(path: string, input: { method?: string; form?: Record<string, string>; body?: FormData } = {}): Promise<any> {
  const form = input.form ? new FormData() : undefined;
  for (const [key, value] of Object.entries(input.form ?? {})) form!.set(key, value);
  const response = await fetch(`https://graph.facebook.com/${version}${path}`, {
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${token}` },
    body: input.body ?? form,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json() as any;
  if (!response.ok) throw new Error(payload.error?.message ?? `Meta Graph request failed (${response.status}).`);
  return payload;
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
