import { getMerchant } from "../src/commerce";
import { openDatabase, runMigrations } from "../src/db";
import { readEnv } from "../src/env";
import { createFiscoConnectorRegistryFromEnv, FISCO_ADAPTER_VERSION, FISCO_PROVIDER_ID } from "../src/fisco";
import {
  configureMerchantSystemConnection,
  createMerchantSystemConnection,
  merchantSystemConnectionForMerchant,
  syncMerchantSystemCatalogue,
} from "../src/merchant-system-connectors";

if (!process.argv.includes("--confirm-sandbox-connection")) {
  throw new Error("Pass --confirm-sandbox-connection to create or enable the Fisco sandbox connection.");
}

const env = readEnv();
const businessId = required(env.FISCO_BUSINESS_ID, "FISCO_BUSINESS_ID");
const merchantId = required(env.FISCO_NEO_MERCHANT_ID, "FISCO_NEO_MERCHANT_ID");
const credentialVersion = required(env.FISCO_CREDENTIAL_VERSION, "FISCO_CREDENTIAL_VERSION");
const registry = createFiscoConnectorRegistryFromEnv(env);
if (!registry) throw new Error("Fisco is not configured.");
const db = openDatabase(env.DATABASE_URL);

try {
  await runMigrations(db);
  const merchant = await getMerchant(db, merchantId);
  const existing = await merchantSystemConnectionForMerchant(db, merchant.id);
  if (existing && (existing.providerId !== FISCO_PROVIDER_ID || existing.externalAccountId !== businessId || existing.adapterVersion !== FISCO_ADAPTER_VERSION)) {
    throw new Error("Neo Commerce already has a different merchant-system connection; review it before changing the binding.");
  }
  const connection = existing ?? await createMerchantSystemConnection(db, registry, {
    actorUserId: merchant.ownerUserId,
    merchantId: merchant.id,
    providerId: FISCO_PROVIDER_ID,
    externalAccountId: businessId,
    capabilities: ["catalogue.read", "inventory.read", "webhooks.receive"],
    credentialVersion,
    credentialSecretRef: "env:FISCO_API_KEY",
  });
  const configured = await configureMerchantSystemConnection(db, registry, {
    actorUserId: merchant.ownerUserId,
    connectionId: connection.id,
    status: "connected",
    providerState: "sandbox",
    readsEnabled: true,
    syncEnabled: true,
    writesEnabled: false,
  });
  const sync = await syncMerchantSystemCatalogue(db, registry, { actorUserId: merchant.ownerUserId, merchantId: merchant.id });
  if (sync.status !== "ok") throw new Error(`Fisco sandbox catalogue sync failed: ${sync.code}.`);
  console.log(JSON.stringify({
    provider: configured.providerId,
    providerState: configured.providerState,
    status: configured.status,
    readsEnabled: configured.readsEnabled,
    syncEnabled: configured.syncEnabled,
    writesEnabled: configured.writesEnabled,
    productsSynchronized: sync.value.products,
    variantsSynchronized: sync.value.variants,
  }, null, 2));
} finally {
  await db.close();
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name} is required.`);
  return value.trim();
}
