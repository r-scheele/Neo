import { createHash, randomUUID } from "node:crypto";

import { buyerFacingStoreName } from "./buyer-facing-store";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";

export type MetaCatalogItemMapping = {
  productVariantId: string;
  catalogId: string;
  productRetailerId: string;
  remoteItemId?: string;
  fingerprint: string;
  syncStatus: "pending" | "synced" | "failed";
  lastError?: string;
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type MetaCatalogSyncItem = {
  productVariantId: string;
  productRetailerId: string;
  name: string;
  description: string;
  availability: "in stock" | "out of stock";
  condition: "new";
  price: string;
  link: string;
  imageUrl: string;
  brand: string;
  inventory: number;
};

export type MetaCatalogProvider = {
  name: "meta" | "mock";
  upsert(items: MetaCatalogSyncItem[]): Promise<{ handles?: string[] }>;
};

type CatalogRow = {
  product_variant_id: string;
  product_retailer_id: string;
  product_title: string;
  product_description: string | null;
  product_images_json: string;
  product_currency: string;
  product_status: string;
  variant_name: string;
  variant_attributes_json: string;
  variant_price: number;
  quantity_available: number;
  reserved_quantity: number;
  variant_status: string;
  store_slug: string;
  store_name: string;
};

type MappingRow = {
  product_variant_id: string;
  catalog_id: string;
  product_retailer_id: string;
  remote_item_id: string | null;
  fingerprint: string;
  sync_status: "pending" | "synced" | "failed";
  last_error: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
};

const DEFAULT_GRAPH_VERSION = "v25.0";

export function createMetaCatalogProviderFromEnv(env: RuntimeEnv): MetaCatalogProvider {
  const accessToken = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
  const catalogId = required(env.META_COMMERCE_CATALOG_ID, "META_COMMERCE_CATALOG_ID");
  const version = env.META_GRAPH_API_VERSION?.trim() || DEFAULT_GRAPH_VERSION;

  return {
    name: "meta",
    async upsert(items) {
      if (items.length === 0) return {};
      const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(catalogId)}/items_batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          allow_upsert: true,
          item_type: "PRODUCT_ITEM",
          requests: items.map((item) => ({
            method: "UPDATE",
            retailer_id: item.productRetailerId,
            data: {
              id: item.productRetailerId,
              availability: item.availability,
              brand: item.brand,
              condition: item.condition,
              description: item.description,
              image_link: item.imageUrl,
              inventory: item.inventory,
              link: item.link,
              price: item.price,
              title: item.name,
            },
          })),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const payload = (await response.json()) as MetaBatchSubmission;
      if (!response.ok) throw new Error(payload.error?.message ?? `Meta catalog sync failed (${response.status}).`);
      const validationErrors = (payload.validation_status ?? []).flatMap((item) => item.errors ?? []);
      if (validationErrors.length > 0) {
        throw new Error(`Meta catalog validation failed: ${validationErrors.map((error) => error.message).join("; ")}`);
      }
      const handles = payload.handles ?? [];
      if (handles.length === 0) throw new Error("Meta catalog sync was not queued.");
      for (const handle of handles) {
        await waitForMetaCatalogBatch({ accessToken, catalogId, handle, version });
      }
      return { handles };
    },
  };
}

type MetaBatchSubmission = {
  handles?: string[];
  validation_status?: Array<{ errors?: Array<{ message: string }> }>;
  error?: { message?: string };
};

async function waitForMetaCatalogBatch(input: { accessToken: string; catalogId: string; handle: string; version: string }): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const url = new URL(`https://graph.facebook.com/${input.version}/${encodeURIComponent(input.catalogId)}/check_batch_request_status`);
    url.searchParams.set("handle", input.handle);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${input.accessToken}` },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = (await response.json()) as {
      data?: Array<{ status?: string; errors_total_count?: number; errors?: Array<{ message?: string }>; ids_of_invalid_requests?: string[] }>;
      error?: { message?: string };
    };
    if (!response.ok) throw new Error(payload.error?.message ?? `Meta catalog batch status failed (${response.status}).`);
    const result = payload.data?.[0];
    const status = result?.status?.toLowerCase();
    if (status === "finished") {
      if ((result?.errors_total_count ?? 0) > 0 || (result?.ids_of_invalid_requests?.length ?? 0) > 0) {
        const detail = result?.errors?.map((error) => error.message).filter(Boolean).join("; ") || "one or more items were rejected";
        throw new Error(`Meta catalog batch failed: ${detail}.`);
      }
      return;
    }
    if (status === "failed" || status === "error") throw new Error("Meta catalog batch failed.");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("Meta catalog batch did not finish within 60 seconds.");
}

export async function syncMetaCommerceCatalog(
  db: AppDatabase,
  input: { catalogId: string; appUrl: string; provider: MetaCatalogProvider },
): Promise<{ attempted: number; synced: number; failed: number }> {
  return await db.withAdvisoryLock(`meta-catalog-sync:${input.catalogId}`, async () => await syncMetaCommerceCatalogLocked(db, input));
}

export async function syncMetaCommerceCatalogCanaryItem(
  db: AppDatabase,
  input: { catalogId: string; appUrl: string; productRetailerId: string; expectedSeller: string; provider: MetaCatalogProvider },
): Promise<{ item: MetaCatalogSyncItem; handles: string[] }> {
  return await db.withAdvisoryLock(`meta-catalog-sync:${input.catalogId}`, async () => {
    const row = await mappedCatalogRow(db, input.catalogId, input.productRetailerId);
    if (!row) throw new Error("The exact synced Meta catalogue item was not found.");
    if (row.product_retailer_id !== input.productRetailerId) throw new Error("The Meta catalogue retailer ID changed before the canary.");
    const item = catalogSyncItem(row, input.appUrl);
    if (!item) throw new Error("The exact Meta catalogue item is missing a safe HTTPS image.");
    if (item.productRetailerId !== input.productRetailerId) throw new Error("The projected Meta catalogue retailer ID does not match the confirmed item.");
    if (item.brand !== input.expectedSeller) throw new Error("The projected seller does not match the confirmed seller.");

    const result = await input.provider.upsert([item]);
    const now = new Date().toISOString();
    const updated = await db.execute(
      `UPDATE meta_catalog_items
          SET fingerprint = $1, sync_status = 'synced', last_error = NULL, last_synced_at = $2, updated_at = $3
        WHERE catalog_id = $4 AND product_variant_id = $5 AND product_retailer_id = $6 AND sync_status = 'synced'`,
      [itemFingerprint(item), now, now, input.catalogId, item.productVariantId, input.productRetailerId],
    );
    if (updated.changes !== 1) throw new Error("The exact Meta catalogue mapping changed during the canary.");
    return { item, handles: result.handles ?? [] };
  });
}

async function syncMetaCommerceCatalogLocked(
  db: AppDatabase,
  input: { catalogId: string; appUrl: string; provider: MetaCatalogProvider },
): Promise<{ attempted: number; synced: number; failed: number }> {
  const rows = await catalogRows(db);
  const now = new Date().toISOString();
  const candidates = rows.flatMap((row) => {
    const item = catalogSyncItem(row, input.appUrl);
    return item ? [{ item, fingerprint: itemFingerprint(item) }] : [];
  });
  const existingMappings = await metaCatalogItemsForVariants(db, candidates.map(({ item }) => item.productVariantId), input.catalogId);
  const existingByVariant = new Map(existingMappings.map((mapping) => [mapping.productVariantId, mapping]));
  const pending = candidates.filter(({ item, fingerprint }) => {
    const existing = existingByVariant.get(item.productVariantId);
    return existing?.syncStatus !== "synced" || existing.fingerprint !== fingerprint;
  });

  if (pending.length === 0) return { attempted: 0, synced: 0, failed: 0 };

  await db.transaction(async (transaction) => {
    for (const candidate of pending) {
      await upsertMapping(transaction, { catalogId: input.catalogId, ...candidate, now });
    }
  });
  const items = pending.map(({ item }) => item);

  try {
    await input.provider.upsert(items);
    await markMappings(db, items.map((item) => item.productVariantId), input.catalogId, "synced", now);
    return { attempted: items.length, synced: items.length, failed: 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await markMappings(db, items.map((item) => item.productVariantId), input.catalogId, "failed", now, message);
    return { attempted: items.length, synced: 0, failed: items.length };
  }
}

export async function metaCatalogItemForVariant(db: AppDatabase, productVariantId: string, catalogId?: string): Promise<MetaCatalogItemMapping | undefined> {
  const row = catalogId
    ? await db.queryOne<MappingRow>("SELECT * FROM meta_catalog_items WHERE product_variant_id = $1 AND catalog_id = $2", [productVariantId, catalogId])
    : await db.queryOne<MappingRow>("SELECT * FROM meta_catalog_items WHERE product_variant_id = $1", [productVariantId]);
  return row ? mapMapping(row) : undefined;
}

export async function syncedMetaCatalogItems(db: AppDatabase, productVariantIds: string[], catalogId: string): Promise<MetaCatalogItemMapping[]> {
  const mappings = await metaCatalogItemsForVariants(db, productVariantIds, catalogId, "synced");
  const byVariant = new Map(mappings.map((mapping) => [mapping.productVariantId, mapping]));
  return productVariantIds.map((id) => byVariant.get(id)).filter((item): item is MetaCatalogItemMapping => Boolean(item));
}

export async function productVariantIdForRetailerId(db: AppDatabase, catalogId: string, retailerId: string): Promise<string | undefined> {
  const row = await db.queryOne<{ product_variant_id: string }>(
    "SELECT product_variant_id FROM meta_catalog_items WHERE catalog_id = $1 AND product_retailer_id = $2 AND sync_status = 'synced'",
    [catalogId, retailerId],
  );
  return row?.product_variant_id;
}

async function catalogRows(db: AppDatabase): Promise<CatalogRow[]> {
  return await db.query<CatalogRow>(
    `SELECT variants.id AS product_variant_id, variants.sku AS product_retailer_id,
            products.title AS product_title, products.description AS product_description,
            products.images_json AS product_images_json, products.currency AS product_currency,
            products.status AS product_status, variants.name AS variant_name,
            variants.attributes_json AS variant_attributes_json, variants.price AS variant_price,
            variants.quantity_available, variants.reserved_quantity, variants.status AS variant_status,
            stores.slug AS store_slug, stores.name AS store_name
       FROM product_variants variants
       JOIN products ON products.id = variants.product_id
       JOIN stores ON stores.id = products.store_id
      WHERE products.status IN ('published', 'out_of_stock')
        AND variants.status IN ('active', 'out_of_stock')
      ORDER BY products.updated_at, products.id, variants.updated_at, variants.id`,
  );
}

async function mappedCatalogRow(db: AppDatabase, catalogId: string, productRetailerId: string): Promise<CatalogRow | undefined> {
  return await db.queryOne<CatalogRow>(
    `SELECT variants.id AS product_variant_id, variants.sku AS product_retailer_id,
            products.title AS product_title, products.description AS product_description,
            products.images_json AS product_images_json, products.currency AS product_currency,
            products.status AS product_status, variants.name AS variant_name,
            variants.attributes_json AS variant_attributes_json, variants.price AS variant_price,
            variants.quantity_available, variants.reserved_quantity, variants.status AS variant_status,
            stores.slug AS store_slug, stores.name AS store_name
       FROM meta_catalog_items mappings
       JOIN product_variants variants ON variants.id = mappings.product_variant_id
       JOIN products ON products.id = variants.product_id
       JOIN stores ON stores.id = products.store_id
      WHERE mappings.catalog_id = $1
        AND mappings.product_retailer_id = $2
        AND mappings.sync_status = 'synced'
        AND variants.sku = mappings.product_retailer_id`,
    [catalogId, productRetailerId],
  );
}

function catalogSyncItem(row: CatalogRow, appUrl: string): MetaCatalogSyncItem | undefined {
  const image = firstString(row.product_images_json);
  if (!image) return undefined;
  const imageUrl = absoluteHttpsUrl(image, appUrl);
  if (!imageUrl) return undefined;
  const available = Math.max(0, row.quantity_available - row.reserved_quantity);
  const attributes = Object.values(parseStringRecord(row.variant_attributes_json)).filter(Boolean).join(", ");
  const suffix = /^default$/i.test(row.variant_name) ? attributes : [row.variant_name, attributes].filter(Boolean).join(" · ");
  const name = suffix ? `${row.product_title} — ${suffix}` : row.product_title;
  const sellerName = buyerFacingStoreName(row.store_name);
  const productDescription = row.product_description?.trim() || name;
  const link = new URL(`/stores/${encodeURIComponent(row.store_slug)}`, appUrl).toString();
  return {
    productVariantId: row.product_variant_id,
    productRetailerId: row.product_retailer_id,
    name: name.slice(0, 200),
    description: `Sold by ${sellerName} · ${productDescription}`.slice(0, 9_999),
    availability: available > 0 && row.product_status === "published" && row.variant_status === "active" ? "in stock" : "out of stock",
    condition: "new",
    price: `${(row.variant_price / 100).toFixed(2)} ${row.product_currency}`,
    link,
    imageUrl,
    brand: sellerName.slice(0, 100),
    inventory: available,
  };
}

async function upsertMapping(db: AppDatabase, input: { catalogId: string; fingerprint: string; item: MetaCatalogSyncItem; now: string }): Promise<void> {
  await db.execute(
    `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, remote_item_id, fingerprint, sync_status, last_error, last_synced_at, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, $4, 'pending', NULL, NULL, $5, $6)
     ON CONFLICT(product_variant_id) DO UPDATE SET catalog_id = excluded.catalog_id, product_retailer_id = excluded.product_retailer_id,
       fingerprint = excluded.fingerprint, sync_status = excluded.sync_status, last_error = NULL, updated_at = excluded.updated_at`,
    [input.item.productVariantId, input.catalogId, input.item.productRetailerId, input.fingerprint, input.now, input.now],
  );
}

async function markMappings(
  db: AppDatabase,
  variantIds: string[],
  catalogId: string,
  status: "synced" | "failed",
  now: string,
  error?: string,
): Promise<void> {
  const uniqueVariantIds = [...new Set(variantIds)];
  if (uniqueVariantIds.length === 0) return;
  const placeholders = sqlPlaceholders(uniqueVariantIds.length, 6);
  await db.transaction(async (transaction) => {
    const result = await transaction.execute(
      `UPDATE meta_catalog_items
          SET sync_status = $1, last_error = $2, last_synced_at = $3, updated_at = $4
        WHERE catalog_id = $5 AND product_variant_id IN (${placeholders})`,
      [status, error ?? null, status === "synced" ? now : null, now, catalogId, ...uniqueVariantIds],
    );
    if (result.changes !== uniqueVariantIds.length) throw new Error("Meta catalogue mappings changed during synchronization.");
  });
}

async function metaCatalogItemsForVariants(
  db: AppDatabase,
  productVariantIds: string[],
  catalogId: string,
  syncStatus?: MetaCatalogItemMapping["syncStatus"],
): Promise<MetaCatalogItemMapping[]> {
  const uniqueVariantIds = [...new Set(productVariantIds)];
  if (uniqueVariantIds.length === 0) return [];
  const placeholders = sqlPlaceholders(uniqueVariantIds.length, 2);
  const rows = await db.query<MappingRow>(
    `SELECT * FROM meta_catalog_items
      WHERE catalog_id = $1
        AND product_variant_id IN (${placeholders})
        ${syncStatus ? `AND sync_status = $${uniqueVariantIds.length + 2}` : ""}
      ORDER BY product_variant_id ASC`,
    [catalogId, ...uniqueVariantIds, ...(syncStatus ? [syncStatus] : [])],
  );
  return rows.map(mapMapping);
}

function sqlPlaceholders(count: number, start: number): string {
  return Array.from({ length: count }, (_, index) => `$${start + index}`).join(", ");
}

function itemFingerprint(item: MetaCatalogSyncItem): string {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

function mapMapping(row: MappingRow): MetaCatalogItemMapping {
  return {
    productVariantId: row.product_variant_id,
    catalogId: row.catalog_id,
    productRetailerId: row.product_retailer_id,
    remoteItemId: row.remote_item_id ?? undefined,
    fingerprint: row.fingerprint,
    syncStatus: row.sync_status,
    lastError: row.last_error ?? undefined,
    lastSyncedAt: row.last_synced_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function firstString(json: string): string | undefined {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
  } catch { return undefined; }
}

function parseStringRecord(json: string): Record<string, string> {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  } catch { return {}; }
}

function absoluteHttpsUrl(value: string, appUrl: string): string | undefined {
  try {
    const url = new URL(value, appUrl);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch { return undefined; }
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
