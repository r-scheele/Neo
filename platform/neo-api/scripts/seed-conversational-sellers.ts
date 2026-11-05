import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { openDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createConversationPlannerFromEnv, ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { type MessageType } from "../src/shared/whatsapp-contracts";
import { sellerSeedCatalogue, type SeedSeller } from "./seed-data/seller-catalogue";

type SeedOptions = {
  databaseUrl: string;
  appUrl: string;
  start: number;
  count: number;
  concurrency: number;
  validateOnly: boolean;
};

const env = readEnv();
const options = readOptions(process.argv.slice(2));
const selected = sellerSeedCatalogue.slice(options.start - 1, options.start - 1 + options.count);
assertManifest(selected, !options.validateOnly);

if (options.validateOnly) {
  console.log(JSON.stringify(manifestSummary(selected), null, 2));
  process.exit(0);
}

const planner = createConversationPlannerFromEnv(env);
if (!planner) throw new Error("Conversational seller seeding requires the live OpenAI conversation planner.");

const db = openDatabase(options.databaseUrl);
await runMigrations(db);

try {
  let cursor = 0;
  await Promise.all(Array.from({ length: options.concurrency }, async () => {
    while (cursor < selected.length) {
      const seller = selected[cursor++]!;
      await seedSeller(db, planner, seller, options.appUrl);
      console.log(`SEEDED ${seller.id} ${seller.businessName}`);
    }
  }));

  const report = await auditSeed(db, selected, options);
  await assertSeedListings(db, selected, options.appUrl);
  mkdirSync("artifacts", { recursive: true });
  writeFileSync("artifacts/seed-seller-report.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));

  const expectedProducts = selected.length * 5;
  const minimumMessagesPerDirection = selected.length * 11;
  if (
    report.sellers !== selected.length ||
    report.stores !== selected.length ||
    report.products !== expectedProducts ||
    report.publishedProducts !== expectedProducts ||
    report.productsWithImages !== expectedProducts ||
    report.variants !== expectedProducts ||
    report.initialStockEntries !== expectedProducts ||
    report.sessions !== selected.length ||
    report.inboundMessages < minimumMessagesPerDirection ||
    report.outboundMessages < minimumMessagesPerDirection
  ) {
    throw new Error("Seed audit did not match the requested seller/product totals.");
  }
} finally {
  await db.close();
}

async function seedSeller(db: AppDatabase, planner: ConversationPlanner, seller: SeedSeller, appUrl: string): Promise<void> {
  if (!(await merchantExists(db, seller.phoneNumber))) {
    const result = await ingestWithRetry(db, planner, seller, "seller-workspace", "I want to start selling", "text", undefined, appUrl);
    if (result.session.state !== "seller_workspace_ready") {
      throw new Error(`${seller.id} workspace ended in ${result.session.state}, expected seller_workspace_ready.`);
    }
  }

  await applySellerSeedProfile(db, seller);

  for (const product of seller.products) {
    if (await publishedProductExists(db, seller.phoneNumber, product.title)) continue;

    const mediaUrl = new URL(product.imageUrlPath, appUrl).toString();
    const draft = await ingestWithRetry(db, planner, seller, `${product.id}-draft`, product.caption, "image", mediaUrl, appUrl);
    if (draft.session.state !== "product_creation_confirm") {
      throw new Error(`${product.id} draft ended in ${draft.session.state}.`);
    }

    const publicationReview = await ingestWithRetry(db, planner, seller, `${product.id}-publish-review-v2`, "publish", "interactive", undefined, appUrl);
    const publicationButtons = (publicationReview.outboundMessage?.rawPayload as {
      interactive?: { buttons?: Array<{ id: string; title: string }> };
    } | undefined)?.interactive?.buttons ?? [];
    const publicationConfirmation = publicationButtons.find((button) => button.title === "Confirm publish");
    if (!publicationConfirmation) throw new Error(`${product.id} did not produce a Confirm publish action.`);

    const published = await ingestWithRetry(
      db,
      planner,
      seller,
      `${product.id}-publish-confirm`,
      publicationConfirmation.id,
      "interactive",
      undefined,
      appUrl,
    );
    if (published.session.state !== "product_creation_published" || published.product?.title !== product.title || published.product.images[0] !== mediaUrl) {
      throw new Error(`${product.id} did not publish through the expected conversational flow.`);
    }
  }
}

async function applySellerSeedProfile(db: AppDatabase, seller: SeedSeller): Promise<void> {
  await db.transaction(async (transaction) => {
    const updatedAt = new Date().toISOString();
    await transaction.execute(
      `UPDATE merchants
       SET business_name = $1, category = $2, description = $3, updated_at = $4
       WHERE whatsapp_number = $5`,
      [seller.businessName, seller.category, `Pickup area: ${seller.pickupArea}. Delivery is the default fulfilment method.`, updatedAt, seller.phoneNumber],
    );
    await transaction.execute(
      `UPDATE stores
       SET name = $1, status = 'active', updated_at = $2
       WHERE merchant_id = (SELECT id FROM merchants WHERE whatsapp_number = $3)`,
      [seller.businessName, updatedAt, seller.phoneNumber],
    );
  });
}

async function ingestWithRetry(
  db: AppDatabase,
  planner: ConversationPlanner,
  seller: SeedSeller,
  step: string,
  body: string,
  messageType: MessageType,
  mediaUrl: string | undefined,
  appUrl: string,
) {
  const rawBody = JSON.stringify({
    eventId: `seed-${seller.id}-${step}`,
    providerMessageId: `seed-${seller.id}-${step}-message`,
    fromPhoneNumber: seller.phoneNumber,
    messageType,
    body,
    mediaUrl,
    rawPayload: { source: "conversational-seller-seed", sellerId: seller.id, step },
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        provider: mockWhatsAppProvider,
        conversationPlanner: planner,
        appUrl,
      });
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 750));
    }
  }

  throw new Error(`Could not ingest ${seller.id} ${step}.`);
}

function assertManifest(sellers: SeedSeller[], requireImages: boolean): void {
  if (sellerSeedCatalogue.length !== 100) throw new Error(`Expected 100 sellers, found ${sellerSeedCatalogue.length}.`);
  if (new Set(sellerSeedCatalogue.map((seller) => seller.phoneNumber)).size !== 100) throw new Error("Seller phone numbers must be unique.");

  for (const seller of sellers) {
    if (seller.products.length !== 5) throw new Error(`${seller.id} must have exactly five products.`);
    if (new Set(seller.products.map((product) => product.title)).size !== 5) throw new Error(`${seller.id} product titles must be different.`);
    for (const product of seller.products) {
      if (requireImages && !existsSync(product.imagePath)) throw new Error(`Missing generated image: ${product.imagePath}`);
    }
  }
}

async function merchantExists(db: AppDatabase, phoneNumber: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT id FROM merchants WHERE whatsapp_number = $1", [phoneNumber]));
}

async function publishedProductExists(db: AppDatabase, phoneNumber: string, title: string): Promise<boolean> {
  return Boolean(
    await db.queryOne(
      `SELECT products.id
       FROM products
       INNER JOIN stores ON stores.id = products.store_id
       INNER JOIN merchants ON merchants.id = stores.merchant_id
       WHERE merchants.whatsapp_number = $1 AND products.title = $2 AND products.status = 'published'`,
      [phoneNumber, title],
    ),
  );
}

async function auditSeed(db: AppDatabase, sellers: SeedSeller[], seedOptions: SeedOptions) {
  const phones = sellers.map((seller) => seller.phoneNumber);
  const placeholders = phones.map((_, index) => `$${index + 1}`).join(",");
  const counts = await db.queryOne<Record<string, number>>(
      `SELECT
         COUNT(DISTINCT merchants.id) AS sellers,
         COUNT(DISTINCT stores.id) AS stores,
         COUNT(DISTINCT products.id) AS products,
         COUNT(DISTINCT CASE WHEN products.status = 'published' THEN products.id END) AS published_products,
         COUNT(DISTINCT CASE WHEN products.images_json <> '[]' THEN products.id END) AS products_with_images,
         COUNT(DISTINCT product_variants.id) AS variants,
         COUNT(DISTINCT CASE WHEN inventory_ledger.type = 'initial_stock' THEN inventory_ledger.id END) AS initial_stock_entries,
         COUNT(DISTINCT chat_sessions.id) AS sessions,
         COUNT(DISTINCT CASE WHEN message_events.direction = 'inbound' THEN message_events.id END) AS inbound_messages,
         COUNT(DISTINCT CASE WHEN message_events.direction = 'outbound' THEN message_events.id END) AS outbound_messages
       FROM merchants
       LEFT JOIN stores ON stores.merchant_id = merchants.id
       LEFT JOIN products ON products.store_id = stores.id
       LEFT JOIN product_variants ON product_variants.product_id = products.id
       LEFT JOIN inventory_ledger ON inventory_ledger.product_variant_id = product_variants.id
       LEFT JOIN chat_sessions ON chat_sessions.phone_number = merchants.whatsapp_number
       LEFT JOIN message_events ON message_events.chat_session_id = chat_sessions.id
       WHERE merchants.whatsapp_number IN (${placeholders})`,
      phones,
    );
  if (!counts) throw new Error("Seed audit returned no counts.");

  return {
    runId: randomUUID(),
    databaseUrl: seedOptions.databaseUrl,
    sellerRange: { start: seedOptions.start, count: seedOptions.count },
    sellers: Number(counts.sellers),
    stores: Number(counts.stores),
    products: Number(counts.products),
    publishedProducts: Number(counts.published_products),
    productsWithImages: Number(counts.products_with_images),
    variants: Number(counts.variants),
    initialStockEntries: Number(counts.initial_stock_entries),
    sessions: Number(counts.sessions),
    inboundMessages: Number(counts.inbound_messages),
    outboundMessages: Number(counts.outbound_messages),
  };
}

async function assertSeedListings(db: AppDatabase, sellers: SeedSeller[], appUrl: string): Promise<void> {
  for (const seller of sellers) {
    for (const product of seller.products) {
      const row = await db.queryOne<{ title: string; base_price: number; images_json: string; status: string; price: number; quantity_available: number; reserved_quantity: number }>(
        `SELECT products.title, products.base_price, products.images_json, products.status,
                product_variants.price, product_variants.quantity_available, product_variants.reserved_quantity
         FROM products
         INNER JOIN product_variants ON product_variants.product_id = products.id
         INNER JOIN stores ON stores.id = products.store_id
         INNER JOIN merchants ON merchants.id = stores.merchant_id
         WHERE merchants.whatsapp_number = $1 AND products.title = $2`,
        [seller.phoneNumber, product.title],
      );
      const expectedImage = new URL(product.imageUrlPath, appUrl).toString();
      if (
        !row ||
        row.status !== "published" ||
        row.base_price !== product.price * 100 ||
        row.price !== product.price * 100 ||
        row.quantity_available !== product.stock ||
        row.reserved_quantity !== 0 ||
        JSON.parse(row.images_json)[0] !== expectedImage
      ) {
        throw new Error(`${product.id} does not match its conversational request.`);
      }
    }
  }
}

function manifestSummary(sellers: SeedSeller[]) {
  const products = sellers.flatMap((seller) => seller.products);
  const imagePaths = [...new Set(products.map((product) => product.imagePath))];
  return {
    sellers: sellers.length,
    products: products.length,
    uniquePhones: new Set(sellers.map((seller) => seller.phoneNumber)).size,
    uniqueProductTitles: new Set(products.map((product) => product.title)).size,
    uniqueImageAssets: imagePaths.length,
    imageAssetsPresent: imagePaths.filter((imagePath) => existsSync(imagePath)).length,
  };
}

function readOptions(args: string[]): SeedOptions {
  const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const start = Number(value("start") ?? 1);
  const count = Number(value("count") ?? 100);
  const concurrency = Number(value("concurrency") ?? 4);
  const databaseUrl = value("database-url") ?? env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL or --database-url is required for seller seeding.");
  return {
    databaseUrl,
    appUrl: value("app-url") ?? env.APP_URL,
    start,
    count,
    concurrency,
    validateOnly: args.includes("--validate-only"),
  };
}
