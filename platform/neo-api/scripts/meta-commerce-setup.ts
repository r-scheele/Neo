import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

import { openDatabase, runMigrations } from "../src/shared/db";
import { apiUrl, readEnv } from "../src/shared/env";
import { createMetaCatalogProviderFromEnv, syncMetaCommerceCatalog } from "../src/commerce/meta-commerce";
import { assertBuyerCheckoutReplacementAuthorization, metaCommerceSetupUsage, parseMetaCommerceSetupCommand, type MetaCommerceSetupCommand } from "../../../whatsapp/neo-commerce/src/meta-commerce-setup-command";
import { assertProviderCertification, providerCertificationGate, providerCertificationTargetsFromEnv } from "../src/shared/provider-certification";

let graphVersion = "";
let graphToken = "";

const command = parseMetaCommerceSetupCommand(process.argv.slice(2));
if (command.help) {
  console.log(metaCommerceSetupUsage());
} else {
  await execute(command);
}

async function execute(command: MetaCommerceSetupCommand): Promise<void> {
  const env = readEnv();
  if (env.APP_ENV === "staging") throw new Error("Meta Commerce setup is unavailable in staging without verified ownership of the Flow and catalogue.");
  const { catalogOnly, publish, validateBuyerCheckoutOnly, publishBuyerCheckoutOnly, replaceBuyerCheckout } = command;
  const buyerCheckoutOnly = validateBuyerCheckoutOnly || publishBuyerCheckoutOnly || replaceBuyerCheckout;

  if (buyerCheckoutOnly && !replaceBuyerCheckout && !env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID) {
    throw new Error("META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID is required for an exact buyer-checkout operation; this command never creates a Flow.");
  }

  graphVersion = env.META_GRAPH_API_VERSION ?? "v25.0";
  graphToken = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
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
      if (replaceBuyerCheckout) {
        assertBuyerCheckoutReplacementAuthorization({
          appEnv: env.APP_ENV,
          providerEnvironment: env.PROVIDER_CERTIFICATION_ENVIRONMENT,
          confirmedEnvironment: command.confirmedEnvironment,
        });
      } else {
        await assertProviderCertification(db, providerCertificationGate(env, certificationTargets.whatsapp));
      }
      const wabaId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
      const allFlows = [
        { envKey: "META_WHATSAPP_ADDRESS_FLOW_ID", name: "Neo Commerce delivery address", category: "OTHER", path: "assets/whatsapp-flows/address-capture.json" },
        { envKey: "META_WHATSAPP_PAYMENT_FLOW_ID", name: "Neo Commerce payment method", category: "OTHER", path: "assets/whatsapp-flows/payment-method.json" },
        { envKey: "META_WHATSAPP_VERIFICATION_FLOW_ID", name: "Neo Commerce seller verification", category: "SIGN_UP", path: "assets/whatsapp-flows/seller-verification.json" },
        { envKey: "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID", name: "Neo Commerce buyer checkout", category: "OTHER", path: "assets/whatsapp-flows/buyer-checkout.json", endpointPath: "/webhooks/whatsapp/flows" },
      ] as const;
      const flows = buyerCheckoutOnly ? [allFlows[3]] : allFlows;

      for (const flow of flows) {
        const json = await readFile(resolve(process.cwd(), flow.path));
        const assetSha256 = createHash("sha256").update(json).digest("hex");
        const flowName = replaceBuyerCheckout ? `${flow.name} ${assetSha256.slice(0, 12)}` : flow.name;
        const configuredId = env[flow.envKey];
        const existing = replaceBuyerCheckout
          ? await findFlow(wabaId, flowName)
          : configuredId ? { id: configuredId } : await findFlow(wabaId, flowName);
        const flowId = existing?.id ?? (await graph(`/${wabaId}/flows`, { method: "POST", form: { name: flowName, categories: JSON.stringify([flow.category]) } })).id;
        if (buyerCheckoutOnly) {
          const current = await graph(`/${flowId}?fields=id,name,status,validation_errors,health_status`);
          if (replaceBuyerCheckout && current.status === "PUBLISHED") {
            const available = await waitForPublishedFlow(flowId);
            console.log(JSON.stringify({
              envKey: flow.envKey,
              id: flowId,
              name: flowName,
              status: available.status,
              assetSha256,
              replacementFor: configuredId,
              reused: true,
            }));
            continue;
          }
          if (current.status !== "DRAFT") {
            throw new Error(`Buyer checkout Flow ${flowId} must be DRAFT for this exact operation; received ${String(current.status ?? "unknown")}.`);
          }
        }
        if ("endpointPath" in flow && !validateBuyerCheckoutOnly) {
          await graph(`/${flowId}`, { method: "POST", form: { endpoint_uri: new URL(flow.endpointPath, apiUrl(env)).toString() } });
        }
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
        const shouldPublish = publish || publishBuyerCheckoutOnly || replaceBuyerCheckout;
        if (shouldPublish && details.status !== "PUBLISHED") await graph(`/${flowId}/publish`, { method: "POST" });
        const finalDetails = publishBuyerCheckoutOnly || replaceBuyerCheckout
          ? await waitForPublishedFlow(flowId)
          : shouldPublish
            ? await graph(`/${flowId}?fields=id,name,status,validation_errors,health_status`)
            : details;
        if (shouldPublish && finalDetails.status !== "PUBLISHED") throw new Error(`${flow.name} did not reach PUBLISHED status.`);
        if (Array.isArray(finalDetails.validation_errors) && finalDetails.validation_errors.length > 0) throw new Error(`${flow.name} has validation errors after publication.`);
        console.log(JSON.stringify({
          envKey: flow.envKey,
          id: flowId,
          name: flowName,
          status: finalDetails.status,
          ...(buyerCheckoutOnly ? { assetSha256 } : {}),
          ...(replaceBuyerCheckout ? { replacementFor: configuredId } : {}),
        }));
      }
    }

    if (!buyerCheckoutOnly && env.META_COMMERCE_CATALOG_ID) {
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
}

async function waitForPublishedFlow(flowId: string): Promise<any> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const details = await graph(`/${flowId}?fields=id,name,status,validation_errors,health_status`);
    const validationErrors = Array.isArray(details.validation_errors) ? details.validation_errors : [];
    if (validationErrors.length > 0) throw new Error(`Neo buyer checkout has ${validationErrors.length} validation errors after publication.`);
    if (details.status === "PUBLISHED" && details.health_status?.can_send_message === "AVAILABLE") return details;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("Neo buyer checkout did not become PUBLISHED and AVAILABLE within 60 seconds.");
}

async function findFlow(wabaId: string, name: string): Promise<{ id: string } | undefined> {
  const payload = await graph(`/${wabaId}/flows?fields=id,name,status`);
  const flows = Array.isArray(payload.data) ? payload.data as Array<{ id?: unknown; name?: unknown }> : [];
  return flows.find((item): item is { id: string; name: string } => item.name === name && typeof item.id === "string");
}

async function graph(path: string, input: { method?: string; form?: Record<string, string>; body?: FormData } = {}): Promise<any> {
  const form = input.form ? new FormData() : undefined;
  for (const [key, value] of Object.entries(input.form ?? {})) form!.set(key, value);
  const response = await fetch(`https://graph.facebook.com/${graphVersion}${path}`, {
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${graphToken}` },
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
