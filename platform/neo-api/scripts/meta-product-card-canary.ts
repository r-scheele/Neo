import { createHash } from "node:crypto";

import { openDatabase, type AppDatabase } from "../src/shared/db";
import { readEnv, type RuntimeEnv } from "../src/shared/env";
import { createMetaCatalogProviderFromEnv, syncMetaCommerceCatalogCanaryItem } from "../src/commerce/meta-commerce";
import { sendMetaProductCardWhenIndexed } from "../../../whatsapp/neo-commerce/src/meta-product-card-canary";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

type CanaryOptions = {
  confirmedEnvironment: string;
  confirmedCatalogId: string;
  confirmedProductRetailerId: string;
  confirmedSeller: string;
  confirmedRecipient: string;
};

type CommerceCounts = {
  carts: number;
  orders: number;
  payments: number;
  pendingActions: number;
  shipmentQuotes: number;
  shipments: number;
  inventoryReservations: number;
};

const env = readEnv();
const options = parseCommand(process.argv.slice(2));
const result = await runCanary(env, options);
console.log(JSON.stringify(result, null, 2));

async function runCanary(runtime: RuntimeEnv, input: CanaryOptions) {
  if (runtime.APP_ENV !== "production") throw new Error("The Meta product-card canary runs only inside the production deployment.");
  if (runtime.MOCK_WHATSAPP_PROVIDER) throw new Error("The Meta product-card canary refuses the mock WhatsApp provider.");
  const environment = required(runtime.PROVIDER_CERTIFICATION_ENVIRONMENT, "PROVIDER_CERTIFICATION_ENVIRONMENT");
  if (input.confirmedEnvironment !== environment) throw new Error("The confirmed environment must exactly match PROVIDER_CERTIFICATION_ENVIRONMENT.");

  const catalogId = required(runtime.META_COMMERCE_CATALOG_ID, "META_COMMERCE_CATALOG_ID");
  if (input.confirmedCatalogId !== catalogId) throw new Error("The confirmed catalogue ID must exactly match META_COMMERCE_CATALOG_ID.");

  const recipient = normalizeNigerianWhatsAppPhone(input.confirmedRecipient);
  const configuredRecipient = normalizeNigerianWhatsAppPhone(required(runtime.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE"));
  if (recipient !== configuredRecipient) throw new Error("The confirmed recipient must exactly match META_WHATSAPP_TEST_RECIPIENT_PHONE.");
  if (!(runtime.CLOSED_BETA_PHONE_NUMBERS ?? []).includes(recipient)) throw new Error("The configured product-card canary recipient must be in CLOSED_BETA_PHONE_NUMBERS.");

  const databaseUrl = required(runtime.DATABASE_URL, "DATABASE_URL");
  const db = openDatabase(databaseUrl);
  try {
    const before = await commerceCounts(db);
    const synced = await syncMetaCommerceCatalogCanaryItem(db, {
      appUrl: runtime.APP_URL,
      catalogId,
      productRetailerId: input.confirmedProductRetailerId,
      expectedSeller: input.confirmedSeller,
      provider: createMetaCatalogProviderFromEnv(runtime),
    });
    if (!synced.item.description.startsWith(`Sold by ${input.confirmedSeller} · `)) {
      throw new Error("The projected product description does not begin with the confirmed seller.");
    }
    await assertCommerceCountsUnchanged(db, before, "catalogue update");

    const messageKey = `meta-product-card-canary:${hash(`${catalogId}:${input.confirmedProductRetailerId}:${recipient}`)}`;
    const provider = createMetaWhatsAppProviderFromEnv(runtime);
    const indexed = await sendMetaProductCardWhenIndexed({
      productRetailerId: input.confirmedProductRetailerId,
      send: async (attempt) => await provider.sendMessage({
        toPhoneNumber: recipient,
        messageType: "interactive",
        interactive: {
          type: "product",
          catalogId,
          productRetailerId: input.confirmedProductRetailerId,
        },
        commandContext: {
          commandId: messageKey,
          idempotencyKey: messageKey,
          attempt,
          timeoutMs: 10_000,
          traceId: messageKey,
        },
      }),
    });
    const after = await assertCommerceCountsUnchanged(db, before, "product-card send");

    return {
      live: true,
      environment,
      product: synced.item.name,
      seller: synced.item.brand,
      visibleDescriptionPrefix: `Sold by ${synced.item.brand}`,
      catalogIdHash: hash(catalogId),
      productRetailerIdHash: hash(input.confirmedProductRetailerId),
      recipientHash: hash(recipient),
      providerBatchHandleHashes: synced.handles.map(hash),
      providerMessageIdHash: hash(indexed.delivery.providerMessageId),
      productIndexAttempts: indexed.attempts,
      productIndexWaitMs: indexed.waitedMs,
      catalogueItemsUpdated: 1,
      productCardsSent: 1,
      commerceWritesUnchanged: true,
      commerceCounts: after,
      prohibitedActions: {
        cartCreated: false,
        orderCreated: false,
        paymentInitiated: false,
        deliveryBooked: false,
        moneyMoved: false,
      },
    };
  } finally {
    await db.close();
  }
}

async function assertCommerceCountsUnchanged(db: AppDatabase, expected: CommerceCounts, stage: string): Promise<CommerceCounts> {
  const current = await commerceCounts(db);
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new Error(`Commerce write counts changed during the ${stage}; investigate before continuing.`);
  }
  return current;
}

async function commerceCounts(db: AppDatabase): Promise<CommerceCounts> {
  const count = async (table: string, where = "") => Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`))?.count ?? 0);
  return {
    carts: await count("carts"),
    orders: await count("orders"),
    payments: await count("payments"),
    pendingActions: await count("pending_actions"),
    shipmentQuotes: await count("shipment_quotes"),
    shipments: await count("shipments"),
    inventoryReservations: await count("inventory_ledger", "WHERE type = 'order_reserved'"),
  };
}

function parseCommand(argv: string[]): CanaryOptions {
  const allowed = new Set(["confirm-live", "confirm-catalog-id", "confirm-retailer-id", "confirm-seller", "confirm-recipient"]);
  const args = new Map<string, string>();
  for (const argument of argv) {
    const index = argument.indexOf("=");
    if (!argument.startsWith("--") || index < 3) throw new Error(usage());
    const name = argument.slice(2, index);
    if (!allowed.has(name) || args.has(name)) throw new Error(usage());
    args.set(name, argument.slice(index + 1));
  }
  return {
    confirmedEnvironment: required(args.get("confirm-live"), "--confirm-live"),
    confirmedCatalogId: required(args.get("confirm-catalog-id"), "--confirm-catalog-id"),
    confirmedProductRetailerId: required(args.get("confirm-retailer-id"), "--confirm-retailer-id"),
    confirmedSeller: required(args.get("confirm-seller"), "--confirm-seller"),
    confirmedRecipient: required(args.get("confirm-recipient"), "--confirm-recipient"),
  };
}

function required(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function usage(): string {
  return "Usage: npm run meta:product-card:canary -- --confirm-live=<environment> --confirm-catalog-id=<id> --confirm-retailer-id=<id> --confirm-seller=<seller> --confirm-recipient=<phone>";
}
