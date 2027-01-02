import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "../shared/audit";
import { parseNigerianPriceConstraint, stripNigerianPriceConstraint } from "./commerce-language";
import type { AppDatabase } from "../shared/db";
import { publicReviewsForMerchant, publicReviewsForProduct, reviewSummaryForMerchant, reviewSummaryForProduct, type PublicReview, type ReviewSummary } from "./reviews";
import {
  type Currency,
  type InventoryLedgerType,
  type KycLevel,
  type MerchantStatus,
  type MerchantVerificationStatus,
  type ProductStatus,
  type ProductVariantStatus,
  type StoreStatus,
  createSortableId,
  DEFAULT_CURRENCY,
  isCurrency,
  isInventoryLedgerType,
  isProductStatus,
  isProductVariantStatus,
} from "../shared/domain";

type ProductRow = {
  id: string;
  store_id: string;
  title: string;
  description: string | null;
  category: string;
  images_json: string;
  base_price: number;
  currency: Currency;
  status: ProductStatus;
  ai_generated_fields_json: string | null;
  moderation_status: string | null;
  created_at: string;
  updated_at: string;
};

type VariantRow = {
  id: string;
  product_id: string;
  sku: string;
  name: string;
  attributes_json: string;
  price: number;
  quantity_available: number;
  reserved_quantity: number;
  weight_kg: number | null;
  status: ProductVariantStatus;
  created_at: string;
  updated_at: string;
};

type ProductSearchRow = ProductRow & {
  merchant_id: string;
  merchant_category: string;
  variant_id: string;
  variant_product_id: string;
  variant_sku: string;
  variant_name: string;
  variant_attributes_json: string;
  variant_price: number;
  variant_quantity_available: number;
  variant_reserved_quantity: number;
  variant_weight_kg: number | null;
  variant_status: ProductVariantStatus;
  variant_created_at: string;
  variant_updated_at: string;
  store_name: string;
  store_description: string | null;
  merchant_business_name: string;
  merchant_description: string | null;
  merchant_verification_status: MerchantVerificationStatus;
};

type SearchIntent = {
  colors: string[];
  hasConstraints: boolean;
  minPrice?: number;
  maxPrice?: number;
  rankingTerms: string[];
  sizes: string[];
  terms: string[];
  verifiedOnly: boolean;
};

type SearchRelevance = {
  productMatches: number;
  rankingMatches: number;
};

type StorefrontRow = {
  store_id: string;
  store_slug: string;
  store_name: string;
  store_description: string | null;
  store_logo_url: string | null;
  store_public_catalogue_url: string | null;
  store_status: StoreStatus;
  merchant_id: string;
  merchant_business_name: string;
  merchant_category: string;
  merchant_whatsapp_number: string;
  merchant_verification_status: MerchantVerificationStatus;
  merchant_kyc_level: KycLevel;
  merchant_status: MerchantStatus;
};

export type ProductRecord = {
  id: string;
  storeId: string;
  title: string;
  description?: string;
  category: string;
  images: string[];
  basePrice: number;
  currency: Currency;
  status: ProductStatus;
  aiGeneratedFields?: Record<string, unknown>;
  moderationStatus?: string;
  createdAt: string;
  updatedAt: string;
};

export type ProductVariantRecord = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  attributes: Record<string, string>;
  price: number;
  quantityAvailable: number;
  reservedQuantity: number;
  availableForSale: number;
  weightKg?: number;
  status: ProductVariantStatus;
  createdAt: string;
  updatedAt: string;
};

export type CatalogueSearchResult = {
  product: ProductRecord;
  variant: ProductVariantRecord;
  storeId: string;
  merchantId: string;
  storeName: string;
  storeDescription?: string;
  merchantName: string;
  merchantDescription?: string;
  merchantVerificationStatus: MerchantVerificationStatus;
  availableForSale: number;
};

export type CatalogueSearchFilterOverrides = {
  colors?: string[];
  sizes?: string[];
  minimumPrice?: number;
  maximumPrice?: number;
  verifiedOnly?: boolean;
};

export type PublicStorefront = {
  store: {
    id: string;
    slug: string;
    name: string;
    description?: string;
    logoUrl?: string;
    publicCatalogueUrl?: string;
    status: StoreStatus;
  };
  merchant: {
    id: string;
    businessName: string;
    category: string;
    whatsappNumber: string;
    verificationStatus: MerchantVerificationStatus;
    kycLevel: KycLevel;
    status: MerchantStatus;
  };
  products: CatalogueSearchResult[];
  recentReviews: PublicReview[];
  reviewSummary: ReviewSummary;
};

export type PublicProductPage = PublicStorefront & {
  productRecentReviews: PublicReview[];
  productReviewSummary: ReviewSummary;
  selected: CatalogueSearchResult;
};

export type StoreCatalogueSummary = {
  totalProducts: number;
  publishedProducts: number;
  activeVariants: number;
  availableForSale: number;
};

export type SellerCatalogueItem = {
  availableForSale: number;
  product: ProductRecord;
  quantityAvailable: number;
  reservedQuantity: number;
  variants: ProductVariantRecord[];
};

export type ProductTitlePriceRepair = {
  productId: string;
  currentTitle: string;
  repairedTitle: string;
  basePrice: number;
};

export async function createProduct(
  db: AppDatabase,
  input: {
    storeId: string;
    title: string;
    description?: string;
    category: string;
    images?: string[];
    basePrice: number;
    currency?: Currency;
    status?: ProductStatus;
    aiGeneratedFields?: Record<string, unknown>;
    moderationStatus?: string;
  },
): Promise<ProductRecord> {
  const now = new Date().toISOString();
  const id = randomUUID();
  const currency = input.currency ?? DEFAULT_CURRENCY;
  const status = input.status ?? "draft";

  assertCurrency(currency);
  assertProductStatus(status);
  assertMinorUnits(input.basePrice, "Product base price");

  await db.execute(
    `INSERT INTO products (
      id, store_id, title, description, category, images_json, base_price, currency,
      status, ai_generated_fields_json, moderation_status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      id,
      input.storeId,
      required(input.title, "Product title"),
      optional(input.description),
      required(input.category, "Product category"),
      JSON.stringify(input.images ?? []),
      input.basePrice,
      currency,
      status,
      input.aiGeneratedFields ? JSON.stringify(input.aiGeneratedFields) : null,
      optional(input.moderationStatus),
      now,
      now,
    ],
  );

  return await getProduct(db, id);
}

export async function createProductVariant(
  db: AppDatabase,
  input: {
    productId: string;
    sku: string;
    name: string;
    attributes?: Record<string, string>;
    price: number;
    initialStock: number;
    weightKg?: number;
    status?: ProductVariantStatus;
    actorId?: string;
  },
): Promise<ProductVariantRecord> {
  const now = new Date().toISOString();
  const id = randomUUID();
  const status = input.status ?? (input.initialStock > 0 ? "active" : "out_of_stock");

  assertVariantStatus(status);
  assertMinorUnits(input.price, "Variant price");
  assertStockQuantity(input.initialStock, "Initial stock");

  await db.execute(
    `INSERT INTO product_variants (
      id, product_id, sku, name, attributes_json, price, quantity_available, reserved_quantity, weight_kg, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11)`,
    [
      id,
      input.productId,
      required(input.sku, "Variant SKU"),
      required(input.name, "Variant name"),
      JSON.stringify(input.attributes ?? {}),
      input.price,
      input.initialStock,
      input.weightKg ?? null,
      status,
      now,
      now,
    ],
  );

  await appendInventoryLedger(db, id, "initial_stock", input.initialStock, "Initial stock", input.actorId);
  return await getProductVariant(db, id);
}

export async function getProduct(db: AppDatabase, id: string): Promise<ProductRecord> {
  const row = await db.queryOne<ProductRow>("SELECT * FROM products WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Product not found: ${id}`);
  }

  return mapProduct(row);
}

export async function getProductVariant(db: AppDatabase, id: string): Promise<ProductVariantRecord> {
  const row = await db.queryOne<VariantRow>("SELECT * FROM product_variants WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Product variant not found: ${id}`);
  }

  return mapVariant(row);
}

export async function searchPublishedProducts(db: AppDatabase, query: string, limit = 3, now?: string): Promise<CatalogueSearchResult[]> {
  return await searchPublishedProductsWithOptions(db, query, { limit, now });
}

export async function searchPublishedProductsWithOptions(
  db: AppDatabase,
  query: string,
  options: { filters?: CatalogueSearchFilterOverrides; limit?: number; now?: string } = {},
): Promise<CatalogueSearchResult[]> {
  const intent = searchIntent(query, options.filters);

  if (intent.terms.length === 0 && !intent.hasConstraints) {
    return [];
  }

  // PostgreSQL drops rows that cannot match. The checks below still decide what matches and in which order.
  const rows = await availablePublishedRows(db, options.now, intent);

  const ranked = rows
    .filter((row) => matchesSearchIntent(row, intent))
    .map((row) => ({ row, relevance: searchRelevance(row, intent) }))
    .filter((entry) => intent.terms.length === 0 || entry.relevance.productMatches === intent.terms.length)
    .sort(
      (a, b) =>
        b.relevance.productMatches - a.relevance.productMatches ||
        b.relevance.rankingMatches - a.relevance.rankingMatches ||
        a.row.variant_price - b.row.variant_price ||
        b.row.variant_quantity_available - b.row.variant_reserved_quantity - (a.row.variant_quantity_available - a.row.variant_reserved_quantity) ||
        a.row.id.localeCompare(b.row.id) ||
        a.row.variant_id.localeCompare(b.row.variant_id),
    );
  const byProduct = new Map<string, ProductSearchRow>();

  for (const { row } of ranked) {
    if (!byProduct.has(row.id)) {
      byProduct.set(row.id, row);
    }
  }

  const results = [...byProduct.values()].map(mapSearchResult);
  return options.limit === undefined ? results : results.slice(0, Math.max(0, options.limit));
}

/** Every active variant of a published product that can be sold right now, including fresh merchant-system projections only. */
async function availablePublishedRows(db: AppDatabase, now?: string, intent?: SearchIntent): Promise<ProductSearchRow[]> {
  const params: unknown[] = [now ?? new Date().toISOString()];
  const candidates = intent ? searchCandidateSql(intent, params) : "";
  return await db.query<ProductSearchRow>(
    `SELECT
      products.*,
      product_variants.id AS variant_id,
      product_variants.product_id AS variant_product_id,
      product_variants.sku AS variant_sku,
      product_variants.name AS variant_name,
      product_variants.attributes_json AS variant_attributes_json,
      product_variants.price AS variant_price,
      product_variants.quantity_available AS variant_quantity_available,
      product_variants.reserved_quantity AS variant_reserved_quantity,
      product_variants.weight_kg AS variant_weight_kg,
      product_variants.status AS variant_status,
      product_variants.created_at AS variant_created_at,
      product_variants.updated_at AS variant_updated_at,
      stores.name AS store_name,
      stores.description AS store_description,
      merchants.id AS merchant_id,
      merchants.category AS merchant_category,
      merchants.business_name AS merchant_business_name,
      merchants.description AS merchant_description,
      merchants.verification_status AS merchant_verification_status
     FROM products
     INNER JOIN product_variants ON product_variants.product_id = products.id
     INNER JOIN stores ON stores.id = products.store_id
     INNER JOIN merchants ON merchants.id = stores.merchant_id
     LEFT JOIN merchant_system_variant_projections ON merchant_system_variant_projections.neo_variant_id = product_variants.id
     LEFT JOIN merchant_system_product_projections ON merchant_system_product_projections.id = merchant_system_variant_projections.product_projection_id
     LEFT JOIN merchant_system_connections ON merchant_system_connections.id = merchant_system_variant_projections.connection_id
     WHERE products.status = 'published'
       AND product_variants.status = 'active'
       AND product_variants.quantity_available > product_variants.reserved_quantity
       AND (
         merchant_system_variant_projections.id IS NULL OR (
           merchant_system_variant_projections.availability = 'available'
           AND merchant_system_variant_projections.fresh_until::timestamptz >= $1::timestamptz
           AND merchant_system_product_projections.availability = 'available'
           AND merchant_system_product_projections.fresh_until::timestamptz >= $1::timestamptz
           AND merchant_system_connections.status = 'connected'
           AND merchant_system_connections.provider_state <> 'disabled'
         )
       )${candidates}`,
    params,
  );
}

export type CatalogueOverview = {
  /** Distinct published products with at least one sellable variant. */
  productCount: number;
  /** Categories by product count, largest first. */
  categories: { name: string; productCount: number }[];
  /** A few sellable products at their cheapest sellable variant, spread across categories before repeating one. */
  highlights: CatalogueSearchResult[];
};

/** What a buyer can actually buy right now: category counts and a few products, all read from sellable records. */
export async function catalogueOverview(db: AppDatabase, options: { now?: string; highlightLimit?: number } = {}): Promise<CatalogueOverview> {
  const cheapest = new Map<string, ProductSearchRow>();
  for (const row of await availablePublishedRows(db, options.now)) {
    const existing = cheapest.get(row.id);
    if (!existing || row.variant_price < existing.variant_price || (row.variant_price === existing.variant_price && row.variant_id < existing.variant_id)) cheapest.set(row.id, row);
  }
  const byCategory = new Map<string, ProductSearchRow[]>();
  for (const row of [...cheapest.values()].sort((a, b) => a.variant_price - b.variant_price || a.id.localeCompare(b.id))) {
    const category = catalogueCategoryName(row.category);
    byCategory.set(category, [...(byCategory.get(category) ?? []), row]);
  }
  const categories = [...byCategory.entries()]
    .map(([name, rows]) => ({ name, productCount: rows.length }))
    .sort((a, b) => b.productCount - a.productCount || a.name.localeCompare(b.name));
  const highlightLimit = Math.max(0, options.highlightLimit ?? 3);
  const highlights: ProductSearchRow[] = [];
  // Round-robin across categories so a large category does not hide the rest.
  for (let round = 0; highlights.length < highlightLimit; round += 1) {
    const picked = categories.map((category) => byCategory.get(category.name)?.[round]).filter((row): row is ProductSearchRow => Boolean(row));
    if (!picked.length) break;
    highlights.push(...picked.slice(0, highlightLimit - highlights.length));
  }
  return { productCount: cheapest.size, categories, highlights: highlights.map(mapSearchResult) };
}

/** The buyer-facing name of a stored category: case and separators never split one category in two. */
export function catalogueCategoryName(category: string): string {
  const value = category.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "Other";
}

export async function publishedCatalogueVariant(db: AppDatabase, variantId: string, now?: string): Promise<CatalogueSearchResult | undefined> {
  const row = await db.queryOne<ProductSearchRow>(
      `SELECT
        products.*,
        product_variants.id AS variant_id,
        product_variants.product_id AS variant_product_id,
        product_variants.sku AS variant_sku,
        product_variants.name AS variant_name,
        product_variants.attributes_json AS variant_attributes_json,
        product_variants.price AS variant_price,
        product_variants.quantity_available AS variant_quantity_available,
        product_variants.reserved_quantity AS variant_reserved_quantity,
        product_variants.weight_kg AS variant_weight_kg,
        product_variants.status AS variant_status,
        product_variants.created_at AS variant_created_at,
        product_variants.updated_at AS variant_updated_at,
        stores.name AS store_name,
        stores.description AS store_description,
        merchants.id AS merchant_id,
        merchants.category AS merchant_category,
        merchants.business_name AS merchant_business_name,
        merchants.description AS merchant_description,
        merchants.verification_status AS merchant_verification_status
       FROM products
       INNER JOIN product_variants ON product_variants.product_id = products.id
       INNER JOIN stores ON stores.id = products.store_id
       INNER JOIN merchants ON merchants.id = stores.merchant_id
       LEFT JOIN merchant_system_variant_projections ON merchant_system_variant_projections.neo_variant_id = product_variants.id
       LEFT JOIN merchant_system_product_projections ON merchant_system_product_projections.id = merchant_system_variant_projections.product_projection_id
       LEFT JOIN merchant_system_connections ON merchant_system_connections.id = merchant_system_variant_projections.connection_id
       WHERE product_variants.id = $1
         AND products.status = 'published'
         AND product_variants.status = 'active'
         AND product_variants.quantity_available > product_variants.reserved_quantity
         AND (
           merchant_system_variant_projections.id IS NULL OR (
             merchant_system_variant_projections.availability = 'available'
             AND merchant_system_variant_projections.fresh_until::timestamptz >= $2::timestamptz
             AND merchant_system_product_projections.availability = 'available'
             AND merchant_system_product_projections.fresh_until::timestamptz >= $2::timestamptz
             AND merchant_system_connections.status = 'connected'
             AND merchant_system_connections.provider_state <> 'disabled'
           )
         )`,
      [required(variantId, "Product variant id"), now ?? new Date().toISOString()],
    );

  return row ? mapSearchResult(row) : undefined;
}

export async function productTitlePriceRepairs(db: AppDatabase): Promise<ProductTitlePriceRepair[]> {
  const rows = await db.query<{ id: string; title: string; base_price: number }>(
    "SELECT id, title, base_price FROM products WHERE status = 'published' ORDER BY created_at ASC, id ASC",
  );
  return rows.flatMap((row) => {
    const match = row.title.match(/\s*[-–—,:]?\s*(?:₦|#|ngn\b|\bn(?=\s*[0-9]))\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?\s*$/i);
    if (!match?.[1] || match.index === undefined) return [];
    const amount = Number(match[1].replaceAll(",", ""));
    const suffix = match[2]?.toLowerCase();
    const multiplier = suffix === "k" || suffix === "thousand" ? 1_000 : suffix === "m" || suffix === "million" ? 1_000_000 : 1;
    const minor = Math.round(amount * multiplier * 100);
    const repairedTitle = row.title.slice(0, match.index).replace(/[\s,:;.!?—–-]+$/g, "").trim();
    return minor === row.base_price && repairedTitle ? [{ productId: row.id, currentTitle: row.title, repairedTitle, basePrice: row.base_price }] : [];
  });
}

export async function applyProductTitlePriceRepairs(db: AppDatabase, repairs: ProductTitlePriceRepair[], actor: AuditActor): Promise<void> {
  for (const repair of repairs) {
    const current = await getProduct(db, repair.productId);
    if (current.title !== repair.currentTitle || current.basePrice !== repair.basePrice) continue;
    const updatedAt = new Date().toISOString();
    await db.execute("UPDATE products SET title = $1, updated_at = $2 WHERE id = $3", [repair.repairedTitle, updatedAt, repair.productId]);
    await insertAuditLogAsync(db, {
      actor,
      action: "product.title_price_suffix_repaired",
      entityType: "product",
      entityId: repair.productId,
      before: { title: repair.currentTitle },
      after: { title: repair.repairedTitle },
    });
  }
}

export async function getPublicStorefront(db: AppDatabase, storeSlug: string): Promise<PublicStorefront | undefined> {
  const storefront = await storefrontBySlug(db, storeSlug);

  if (!storefront) {
    return undefined;
  }

  return {
    ...storefront,
    products: await publicProductsForStore(db, storefront.store.id),
    recentReviews: await publicReviewsForMerchant(db, storefront.merchant.id),
    reviewSummary: await reviewSummaryForMerchant(db, storefront.merchant.id),
  };
}

/** The page of an option that a buyer already ordered. It may be sold out or hidden by now. */
export async function getOrderedProductPage(db: AppDatabase, storeSlug: string, variantId: string): Promise<PublicProductPage | undefined> {
  const storefront = await getPublicStorefront(db, storeSlug);
  if (!storefront) return undefined;
  const { store, merchant } = storefront;
  const variant = await getProductVariant(db, variantId);
  const product = await getProduct(db, variant.productId);
  if (product.storeId !== store.id) return undefined;
  return {
    ...storefront,
    productRecentReviews: await publicReviewsForProduct(db, product.id),
    productReviewSummary: await reviewSummaryForProduct(db, product.id),
    selected: {
      product, variant, storeId: store.id, merchantId: merchant.id, storeName: store.name, storeDescription: store.description,
      merchantName: merchant.businessName, merchantVerificationStatus: merchant.verificationStatus, availableForSale: variant.availableForSale,
    },
  };
}

export async function getPublicProductPage(db: AppDatabase, storeSlug: string, productId: string): Promise<PublicProductPage | undefined> {
  const storefront = await storefrontBySlug(db, storeSlug);

  if (!storefront) {
    return undefined;
  }

  const products = await publicProductsForStore(db, storefront.store.id);
  const selected = products.find((result) => result.product.id === productId);

  if (!selected) {
    return undefined;
  }

  return {
    ...storefront,
    products,
    productRecentReviews: await publicReviewsForProduct(db, productId),
    productReviewSummary: await reviewSummaryForProduct(db, productId),
    recentReviews: await publicReviewsForMerchant(db, storefront.merchant.id),
    reviewSummary: await reviewSummaryForMerchant(db, storefront.merchant.id),
    selected,
  };
}

export async function catalogueSummaryForStore(db: AppDatabase, storeId: string): Promise<StoreCatalogueSummary> {
  const row = await db.queryOne<StoreCatalogueSummary>(
      `SELECT
        COUNT(DISTINCT products.id) AS "totalProducts",
        COUNT(DISTINCT CASE WHEN products.status = 'published' THEN products.id END) AS "publishedProducts",
        COUNT(CASE WHEN product_variants.status = 'active' THEN product_variants.id END) AS "activeVariants",
        COALESCE(SUM(CASE WHEN product_variants.status = 'active' THEN product_variants.quantity_available - product_variants.reserved_quantity ELSE 0 END), 0) AS "availableForSale"
       FROM products
       LEFT JOIN product_variants ON product_variants.product_id = products.id
       WHERE products.store_id = $1`,
      [required(storeId, "Store id")],
    );

  if (!row) throw new Error("Catalogue summary query returned no row.");

  return {
    totalProducts: row.totalProducts,
    publishedProducts: row.publishedProducts,
    activeVariants: row.activeVariants,
    availableForSale: row.availableForSale,
  };
}

export async function sellerCatalogueForStore(db: AppDatabase, storeId: string): Promise<SellerCatalogueItem[]> {
  const products = await db.query<ProductRow>("SELECT * FROM products WHERE store_id = $1 ORDER BY updated_at DESC, created_at DESC", [required(storeId, "Store id")]);

  return await Promise.all(products.map(async (row) => {
    const product = mapProduct(row);
    const variants = await db.query<VariantRow>("SELECT * FROM product_variants WHERE product_id = $1 ORDER BY created_at ASC", [product.id]);
    const mappedVariants = variants.map(mapVariant);

    return {
      product,
      variants: mappedVariants,
      quantityAvailable: mappedVariants.reduce((sum, variant) => sum + variant.quantityAvailable, 0),
      reservedQuantity: mappedVariants.reduce((sum, variant) => sum + variant.reservedQuantity, 0),
      availableForSale: mappedVariants.reduce((sum, variant) => sum + variant.availableForSale, 0),
    };
  }));
}

export async function updateProductForStore(
  db: AppDatabase,
  storeId: string,
  productId: string,
  input: {
    title: string;
    description?: string;
    category: string;
    images?: string[];
    basePrice: number;
    aiGeneratedFields?: Record<string, unknown>;
    moderationStatus?: string;
  },
): Promise<ProductRecord> {
  await assertProductBelongsToStore(db, storeId, productId);
  assertMinorUnits(input.basePrice, "Product base price");

  await db.execute(
    `UPDATE products
     SET title = $1, description = $2, category = $3, images_json = $4, base_price = $5, ai_generated_fields_json = $6, moderation_status = $7, updated_at = $8
     WHERE id = $9`,
    [
      required(input.title, "Product title"),
      optional(input.description),
      required(input.category, "Product category"),
      JSON.stringify(input.images ?? []),
      input.basePrice,
      input.aiGeneratedFields ? JSON.stringify(input.aiGeneratedFields) : null,
      optional(input.moderationStatus),
      new Date().toISOString(),
      productId,
    ],
  );

  return await getProduct(db, productId);
}

export async function updateProductVariantForStore(
  db: AppDatabase,
  storeId: string,
  variantId: string,
  input: {
    sku: string;
    name: string;
    attributes?: Record<string, string>;
    price: number;
    weightKg?: number;
  },
): Promise<ProductVariantRecord> {
  await assertVariantBelongsToStore(db, storeId, variantId);
  assertMinorUnits(input.price, "Variant price");

  await db.execute(
    `UPDATE product_variants
     SET sku = $1, name = $2, attributes_json = $3, price = $4, weight_kg = $5, updated_at = $6
     WHERE id = $7`,
    [
      required(input.sku, "Variant SKU"),
      required(input.name, "Variant name"),
      JSON.stringify(input.attributes ?? {}),
      input.price,
      input.weightKg ?? null,
      new Date().toISOString(),
      variantId,
    ],
  );

  return await getProductVariant(db, variantId);
}

export async function setVariantStockForStore(
  db: AppDatabase,
  storeId: string,
  variantId: string,
  input: {
    quantityAvailable: number;
    reason: string;
    actorId?: string;
  },
): Promise<ProductVariantRecord> {
  await assertVariantBelongsToStore(db, storeId, variantId);
  assertStockQuantity(input.quantityAvailable, "Available stock");

  return await db.transaction(async (transaction) => {
    const current = await lockVariant(transaction, variantId);
    const quantityDelta = input.quantityAvailable - current.quantityAvailable;

    return quantityDelta === 0 ? current : await adjustInventory(transaction, variantId, { quantityDelta, reason: input.reason, actorId: input.actorId });
  });
}

export async function publishProductForStore(db: AppDatabase, storeId: string, productId: string): Promise<ProductRecord> {
  await assertProductBelongsToStore(db, storeId, productId);
  return await publishProduct(db, productId);
}

export async function hideProductForStore(db: AppDatabase, storeId: string, productId: string): Promise<ProductRecord> {
  await assertProductBelongsToStore(db, storeId, productId);
  return await hideProduct(db, productId);
}

export async function publishProduct(db: AppDatabase, productId: string): Promise<ProductRecord> {
  return await db.transaction(async (transaction) => {
    await transaction.queryOne("SELECT id FROM products WHERE id = $1 FOR NO KEY UPDATE", [productId]);
    const sellableCount = await transaction.queryOne<{ count: number }>(
        `SELECT COUNT(*) AS count
         FROM product_variants
         WHERE product_id = $1 AND status = 'active' AND quantity_available > reserved_quantity`,
        [productId],
      );

    if (!sellableCount || sellableCount.count === 0) {
      throw new Error("Product needs at least one active in-stock variant before publishing.");
    }

    return await updateProductStatus(transaction, productId, "published");
  });
}

export async function hideProduct(db: AppDatabase, productId: string): Promise<ProductRecord> {
  return await updateProductStatus(db, productId, "hidden");
}

export async function updateProductStatus(db: AppDatabase, productId: string, status: ProductStatus): Promise<ProductRecord> {
  assertProductStatus(status);

  await db.execute("UPDATE products SET status = $1, updated_at = $2 WHERE id = $3", [status, new Date().toISOString(), productId]);
  return await getProduct(db, productId);
}

/**
 * Locks these variants, and by default their products, until the transaction ends, and returns the current variants.
 * Rows are locked in one fixed order: products, then variants. Several items get their products locked first, in a statement that
 * visits each product once: a join visits a product again for its next variant, and could then wait for someone who waits for us.
 */
export async function lockVariantStock(db: AppDatabase, variantIds: string[], withProducts = true): Promise<ProductVariantRecord[]> {
  if (withProducts && variantIds.length > 1) {
    await db.query("SELECT id FROM products WHERE id IN (SELECT product_id FROM product_variants WHERE id = ANY($1::text[])) ORDER BY id FOR NO KEY UPDATE", [variantIds]);
  }
  const rows = await db.query<VariantRow>(
    `SELECT variant.* FROM product_variants variant JOIN products product ON product.id = variant.product_id
     WHERE variant.id = ANY($1::text[]) ORDER BY product.id, variant.id
     FOR NO KEY UPDATE OF ${withProducts ? "product, variant" : "variant"}`,
    [variantIds],
  );
  return rows.map(mapVariant);
}

async function lockVariant(db: AppDatabase, variantId: string): Promise<ProductVariantRecord> {
  return (await lockVariantStock(db, [variantId]))[0] ?? await getProductVariant(db, variantId);
}

export async function adjustInventory(
  db: AppDatabase,
  variantId: string,
  input: {
    quantityDelta: number;
    reason: string;
    actorId?: string;
  },
): Promise<ProductVariantRecord> {
  assertInteger(input.quantityDelta, "Inventory adjustment");

  return await db.transaction(async (transaction) => {
    const before = await lockVariant(transaction, variantId);
    const nextQuantityAvailable = before.quantityAvailable + input.quantityDelta;

    if (nextQuantityAvailable < before.reservedQuantity) {
      throw new Error("Inventory adjustment cannot reduce available stock below reserved quantity.");
    }

    await updateVariantStock(transaction, variantId, nextQuantityAvailable, before.reservedQuantity, nextQuantityAvailable === 0 ? "out_of_stock" : "active");
    await appendInventoryLedger(transaction, variantId, "manual_adjustment", input.quantityDelta, input.reason, input.actorId);
    await syncProductStockStatus(transaction, before.productId);
    return await getProductVariant(transaction, variantId);
  });
}

export async function reserveInventory(db: AppDatabase, variantId: string, quantity: number, actorId?: string): Promise<ProductVariantRecord> {
  assertPositiveQuantity(quantity, "Reservation quantity");

  const product = await productForVariant(db, variantId);
  if (product.status !== "published") {
    throw new Error("Only published products can be reserved.");
  }
  const changed = await db.execute(
    `UPDATE product_variants SET reserved_quantity = reserved_quantity + $1, updated_at = $2
     WHERE id = $3 AND status = 'active' AND quantity_available - reserved_quantity >= $4`,
    [quantity, new Date().toISOString(), variantId, quantity],
  );
  if (Number(changed.changes) !== 1) throw new Error("Insufficient stock available to reserve.");
  await appendInventoryLedger(db, variantId, "order_reserved", quantity, "Order reserved stock", actorId);
  return await getProductVariant(db, variantId);
}

export async function releaseReservedInventory(db: AppDatabase, variantId: string, quantity: number, actorId?: string): Promise<ProductVariantRecord> {
  assertPositiveQuantity(quantity, "Release quantity");

  return await db.transaction(async (transaction) => {
    const before = await lockVariant(transaction, variantId);

    if (before.reservedQuantity < quantity) {
      throw new Error("Cannot release more stock than is reserved.");
    }

    const nextStatus = before.quantityAvailable > 0 ? "active" : "out_of_stock";
    await updateVariantStock(transaction, variantId, before.quantityAvailable, before.reservedQuantity - quantity, nextStatus);
    await appendInventoryLedger(transaction, variantId, "order_cancelled", -quantity, "Reserved stock released", actorId);
    await syncProductStockStatus(transaction, before.productId);
    return await getProductVariant(transaction, variantId);
  });
}

export async function dispatchReservedInventory(db: AppDatabase, variantId: string, quantity: number, actorId?: string): Promise<ProductVariantRecord> {
  assertPositiveQuantity(quantity, "Dispatch quantity");

  return await db.transaction(async (transaction) => {
    const before = await lockVariant(transaction, variantId);

    if (before.reservedQuantity < quantity) {
      throw new Error("Cannot dispatch more stock than is reserved.");
    }

    const nextQuantityAvailable = before.quantityAvailable - quantity;
    const nextReservedQuantity = before.reservedQuantity - quantity;

    if (nextQuantityAvailable < nextReservedQuantity) {
      throw new Error("Dispatch would make stock negative.");
    }

    await updateVariantStock(transaction, variantId, nextQuantityAvailable, nextReservedQuantity, nextQuantityAvailable === 0 ? "out_of_stock" : "active");
    await appendInventoryLedger(transaction, variantId, "dispatched", -quantity, "Reserved stock dispatched", actorId);
    await syncProductStockStatus(transaction, before.productId);
    return await getProductVariant(transaction, variantId);
  });
}

export async function inventoryLedgerForVariant(db: AppDatabase, variantId: string) {
  return await db.query<{
    id: string;
    product_variant_id: string;
    type: InventoryLedgerType;
    quantity_delta: number;
    reason: string | null;
    actor_id: string | null;
    created_at: string;
  }>("SELECT * FROM inventory_ledger WHERE product_variant_id = $1 ORDER BY created_at ASC, id ASC", [variantId]);
}

async function appendInventoryLedger(db: AppDatabase, variantId: string, type: InventoryLedgerType, quantityDelta: number, reason: string, actorId?: string): Promise<void> {
  if (!isInventoryLedgerType(type)) {
    throw new Error(`Invalid inventory ledger type: ${type}`);
  }

  await db.execute(
    `INSERT INTO inventory_ledger (id, product_variant_id, type, quantity_delta, reason, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [createSortableId(), variantId, type, quantityDelta, reason, optional(actorId), new Date().toISOString()],
  );
}

async function updateVariantStock(db: AppDatabase, variantId: string, quantityAvailable: number, reservedQuantity: number, status: ProductVariantStatus): Promise<void> {
  if (quantityAvailable < 0 || reservedQuantity < 0 || reservedQuantity > quantityAvailable) {
    throw new Error("Invalid stock state.");
  }

  await db.execute(
    "UPDATE product_variants SET quantity_available = $1, reserved_quantity = $2, status = $3, updated_at = $4 WHERE id = $5",
    [quantityAvailable, reservedQuantity, status, new Date().toISOString(), variantId],
  );
}

async function productForVariant(db: AppDatabase, variantId: string): Promise<ProductRecord> {
  const row = await db.queryOne<ProductRow>(
      `SELECT products.*
       FROM products
       INNER JOIN product_variants ON product_variants.product_id = products.id
       WHERE product_variants.id = $1`,
      [variantId],
    );

  if (!row) {
    throw new Error(`Product not found for variant: ${variantId}`);
  }

  return mapProduct(row);
}

/** The caller holds the product lock, so the count and the status it writes belong together. */
async function syncProductStockStatus(db: AppDatabase, productId: string): Promise<void> {
  const product = await getProduct(db, productId);

  if (!["published", "out_of_stock"].includes(product.status)) {
    return;
  }

  const sellableCount = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM product_variants
       WHERE product_id = $1 AND status = 'active' AND quantity_available > reserved_quantity`,
      [productId],
    );

  await updateProductStatus(db, productId, (sellableCount?.count ?? 0) > 0 ? "published" : "out_of_stock");
}

async function assertProductBelongsToStore(db: AppDatabase, storeId: string, productId: string): Promise<void> {
  const row = await db.queryOne("SELECT id FROM products WHERE id = $1 AND store_id = $2", [required(productId, "Product id"), required(storeId, "Store id")]);

  if (!row) {
    throw new Error("Product not found for this seller store.");
  }
}

async function assertVariantBelongsToStore(db: AppDatabase, storeId: string, variantId: string): Promise<void> {
  const row = await db.queryOne(
      `SELECT product_variants.id
       FROM product_variants
       INNER JOIN products ON products.id = product_variants.product_id
       WHERE product_variants.id = $1 AND products.store_id = $2`,
      [required(variantId, "Variant id"), required(storeId, "Store id")],
    );

  if (!row) {
    throw new Error("Variant not found for this seller store.");
  }
}

function mapProduct(row: ProductRow): ProductRecord {
  return {
    id: row.id,
    storeId: row.store_id,
    title: row.title,
    description: row.description ?? undefined,
    category: row.category,
    images: JSON.parse(row.images_json) as string[],
    basePrice: row.base_price,
    currency: row.currency,
    status: row.status,
    aiGeneratedFields: row.ai_generated_fields_json ? (JSON.parse(row.ai_generated_fields_json) as Record<string, unknown>) : undefined,
    moderationStatus: row.moderation_status ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVariant(row: VariantRow): ProductVariantRecord {
  return {
    id: row.id,
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    attributes: JSON.parse(row.attributes_json) as Record<string, string>,
    price: row.price,
    quantityAvailable: row.quantity_available,
    reservedQuantity: row.reserved_quantity,
    availableForSale: row.quantity_available - row.reserved_quantity,
    weightKg: row.weight_kg ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSearchResult(row: ProductSearchRow): CatalogueSearchResult {
  const variant = mapVariant({
    id: row.variant_id,
    product_id: row.variant_product_id,
    sku: row.variant_sku,
    name: row.variant_name,
    attributes_json: row.variant_attributes_json,
    price: row.variant_price,
    quantity_available: row.variant_quantity_available,
    reserved_quantity: row.variant_reserved_quantity,
    weight_kg: row.variant_weight_kg,
    status: row.variant_status,
    created_at: row.variant_created_at,
    updated_at: row.variant_updated_at,
  });

  return {
    product: mapProduct(row),
    variant,
    storeId: row.store_id,
    merchantId: row.merchant_id,
    storeName: row.store_name,
    storeDescription: row.store_description ?? undefined,
    merchantName: row.merchant_business_name,
    merchantDescription: row.merchant_description ?? undefined,
    merchantVerificationStatus: row.merchant_verification_status,
    availableForSale: variant.availableForSale,
  };
}

async function storefrontBySlug(db: AppDatabase, storeSlug: string): Promise<Omit<PublicStorefront, "products" | "recentReviews" | "reviewSummary"> | undefined> {
  const row = await db.queryOne<StorefrontRow>(
    `SELECT
        stores.id AS store_id,
        stores.slug AS store_slug,
        stores.name AS store_name,
        stores.description AS store_description,
        stores.logo_url AS store_logo_url,
        stores.public_catalogue_url AS store_public_catalogue_url,
        stores.status AS store_status,
        merchants.id AS merchant_id,
        merchants.business_name AS merchant_business_name,
        merchants.category AS merchant_category,
        merchants.whatsapp_number AS merchant_whatsapp_number,
        merchants.verification_status AS merchant_verification_status,
        merchants.kyc_level AS merchant_kyc_level,
        merchants.status AS merchant_status
       FROM stores
       INNER JOIN merchants ON merchants.id = stores.merchant_id
       WHERE stores.slug = $1`,
    [required(storeSlug, "Store slug")],
  );

  if (!row) {
    return undefined;
  }

  return {
    store: {
      id: row.store_id,
      slug: row.store_slug,
      name: row.store_name,
      description: row.store_description ?? undefined,
      logoUrl: row.store_logo_url ?? undefined,
      publicCatalogueUrl: row.store_public_catalogue_url ?? undefined,
      status: row.store_status,
    },
    merchant: {
      id: row.merchant_id,
      businessName: row.merchant_business_name,
      category: row.merchant_category,
      whatsappNumber: row.merchant_whatsapp_number,
      verificationStatus: row.merchant_verification_status,
      kycLevel: row.merchant_kyc_level,
      status: row.merchant_status,
    },
  };
}

async function publicProductsForStore(db: AppDatabase, storeId: string): Promise<CatalogueSearchResult[]> {
  const now = new Date().toISOString();
  const rows = await db.query<ProductSearchRow>(
    `SELECT
        products.*,
        product_variants.id AS variant_id,
        product_variants.product_id AS variant_product_id,
        product_variants.sku AS variant_sku,
        product_variants.name AS variant_name,
        product_variants.attributes_json AS variant_attributes_json,
        product_variants.price AS variant_price,
        product_variants.quantity_available AS variant_quantity_available,
        product_variants.reserved_quantity AS variant_reserved_quantity,
        product_variants.weight_kg AS variant_weight_kg,
        product_variants.status AS variant_status,
        product_variants.created_at AS variant_created_at,
        product_variants.updated_at AS variant_updated_at,
        stores.name AS store_name,
        stores.description AS store_description,
        merchants.id AS merchant_id,
        merchants.category AS merchant_category,
        merchants.business_name AS merchant_business_name,
        merchants.description AS merchant_description,
        merchants.verification_status AS merchant_verification_status
       FROM products
       INNER JOIN product_variants ON product_variants.product_id = products.id
       INNER JOIN stores ON stores.id = products.store_id
       INNER JOIN merchants ON merchants.id = stores.merchant_id
       LEFT JOIN merchant_system_variant_projections ON merchant_system_variant_projections.neo_variant_id = product_variants.id
       LEFT JOIN merchant_system_product_projections ON merchant_system_product_projections.id = merchant_system_variant_projections.product_projection_id
       LEFT JOIN merchant_system_connections ON merchant_system_connections.id = merchant_system_variant_projections.connection_id
       WHERE products.store_id = $1
         AND products.status = 'published'
         AND product_variants.status = 'active'
         AND product_variants.quantity_available > product_variants.reserved_quantity
         AND (
           merchant_system_variant_projections.id IS NULL OR (
             merchant_system_variant_projections.availability = 'available'
             AND merchant_system_variant_projections.fresh_until::timestamptz >= $2::timestamptz
             AND merchant_system_product_projections.availability = 'available'
             AND merchant_system_product_projections.fresh_until::timestamptz >= $2::timestamptz
             AND merchant_system_connections.status = 'connected'
             AND merchant_system_connections.provider_state <> 'disabled'
           )
         )
       ORDER BY products.updated_at DESC, product_variants.price ASC`,
    [storeId, now],
  );
  const byProduct = new Map<string, ProductSearchRow>();

  for (const row of rows) {
    if (!byProduct.has(row.id)) {
      byProduct.set(row.id, row);
    }
  }

  return [...byProduct.values()].map(mapSearchResult);
}

function matchesSearchIntent(row: ProductSearchRow, intent: SearchIntent): boolean {
  const variant = variantSearchText(row);
  const productAndVariant = `${row.title} ${row.description ?? ""} ${variant}`.toLowerCase();

  if (intent.maxPrice !== undefined && row.variant_price > intent.maxPrice) {
    return false;
  }

  if (intent.minPrice !== undefined && row.variant_price < intent.minPrice) {
    return false;
  }

  if (intent.verifiedOnly && row.merchant_verification_status !== "verified") {
    return false;
  }

  if (intent.colors.length > 0 && !intent.colors.some((color) => termMatches(productAndVariant, color))) {
    return false;
  }

  if (intent.sizes.length > 0 && !intent.sizes.some((size) => variantMatchesSize(row, size))) {
    return false;
  }

  return true;
}

function searchRelevance(row: ProductSearchRow, intent: SearchIntent): SearchRelevance {
  const productText = `${row.title} ${row.category} ${row.description ?? ""} ${variantSearchText(row)}`.toLowerCase();
  const rankingText = `${productText} ${row.store_name} ${row.store_description ?? ""} ${row.merchant_category} ${row.merchant_business_name} ${row.merchant_description ?? ""}`.toLowerCase();

  return {
    productMatches: intent.terms.reduce((score, term) => score + (termMatches(productText, term) ? 1 : 0), 0),
    rankingMatches: intent.rankingTerms.reduce((score, term) => score + (termMatches(rankingText, term) ? 1 : 0), 0),
  };
}

function variantSearchText(row: ProductSearchRow): string {
  const attributes = Object.entries(JSON.parse(row.variant_attributes_json) as Record<string, string>)
    .flatMap(([key, value]) => [key, value])
    .join(" ");
  return `${row.variant_name} ${row.variant_sku} ${attributes}`.toLowerCase();
}

function variantMatchesSize(row: ProductSearchRow, size: string): boolean {
  const attributes = JSON.parse(row.variant_attributes_json) as Record<string, string>;
  const normalizedSize = size.toLowerCase();
  const attributeMatch = Object.entries(attributes).some(
    ([key, value]) => key.toLowerCase().includes("size") && value.toLowerCase() === normalizedSize,
  );

  if (attributeMatch) return true;

  return row.variant_name
    .toLowerCase()
    .split(/[^a-z0-9.-]+/)
    .includes(normalizedSize);
}

function termMatches(haystack: string, term: string): boolean {
  const termStem = searchStem(term);

  return searchWords(haystack).some((word) => {
    const wordStem = searchStem(word);
    return wordStem === termStem || (Math.min(wordStem.length, termStem.length) >= 4 && (wordStem.startsWith(termStem) || termStem.startsWith(wordStem)));
  });
}

function searchTerms(query: string): string[] {
  return stripNigerianPriceConstraint(query)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 1 && !SEARCH_STOP_WORDS.has(term) && !/^\d+(?:[km])?$/.test(term))
    .slice(0, 12);
}

function searchIntent(query: string, overrides?: CatalogueSearchFilterOverrides): SearchIntent {
  const parsedTerms = searchTerms(query);
  const colors = parsedTerms.filter((term) => COLOR_TERMS.has(term));
  const sizes = [...query.toLowerCase().matchAll(/\bsizes?\s+([a-z0-9.-]+)/g)].map((match) => match[1] ?? "").filter(Boolean);
  const priceConstraint = parseNigerianPriceConstraint(query);
  const parsedMinPrice = priceConstraint?.minimumPriceNaira === undefined ? undefined : priceConstraint.minimumPriceNaira * 100;
  const parsedMaxPrice = priceConstraint?.maximumPriceNaira === undefined ? undefined : priceConstraint.maximumPriceNaira * 100;
  const minPrice = overrides && "minimumPrice" in overrides ? overrides.minimumPrice : parsedMinPrice;
  const maxPrice = overrides && "maximumPrice" in overrides ? overrides.maximumPrice : parsedMaxPrice;
  const locationTerms = locationSearchTerms(query);
  const rankingTerms = parsedTerms.filter((term) => SEARCH_RANKING_TERMS.has(term) || locationTerms.includes(term));
  const terms = parsedTerms.filter((term) => !colors.includes(term) && !sizes.includes(term) && !rankingTerms.includes(term));
  const verifiedOnly = overrides && "verifiedOnly" in overrides ? Boolean(overrides.verifiedOnly) : /\bverified\b/i.test(query);
  const acceptedColors = overrides && "colors" in overrides ? normalizedSearchValues(overrides.colors) : colors;
  const acceptedSizes = overrides && "sizes" in overrides ? normalizedSearchValues(overrides.sizes) : sizes;

  return {
    colors: acceptedColors,
    hasConstraints: acceptedColors.length > 0 || acceptedSizes.length > 0 || minPrice !== undefined || maxPrice !== undefined || verifiedOnly,
    minPrice,
    maxPrice,
    rankingTerms,
    sizes: acceptedSizes,
    terms,
    verifiedOnly,
  };
}

function normalizedSearchValues(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
}

function locationSearchTerms(query: string): string[] {
  return [...query.toLowerCase().matchAll(/\b(?:in|to|around|near|within)\s+([a-z][a-z'-]*(?:(?:\s*,)?\s+[a-z][a-z'-]*)?)/g)]
    .flatMap((match) => searchWords(match[1] ?? ""))
    .filter((term) => !SEARCH_STOP_WORDS.has(term));
}

function searchWords(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function searchStem(value: string): string {
  if (value.length > 5 && value.endsWith("ies")) return `${value.slice(0, -3)}y`;
  if (value.length > 5 && value.endsWith("ing")) return value.slice(0, -3);
  if (value.length > 5 && /(?:ches|shes|xes|zes|sses)$/.test(value)) return value.slice(0, -2);
  if (value.length > 3 && value.endsWith("s") && !value.endsWith("ss")) return value.slice(0, -1);
  return value;
}

/**
 * The letters every word matching `term` starts with: the first 4 of the term's stem, or 3 when the fourth is a "y"
 * that may stand for "ies". A shorter stem must match whole.
 */
function searchTermPrefix(term: string): string {
  const stem = searchStem(term);
  return stem.length < 4 ? stem : stem.slice(0, stem[3] === "y" ? 3 : 4);
}

/** Conditions met by every row that matchesSearchIntent and searchRelevance accept. Adds their values to `params`. */
function searchCandidateSql(intent: SearchIntent, params: unknown[]): string {
  const bind = (value: unknown) => "$" + params.push(value);
  const patterns = (terms: string[]) => bind(terms.map((term) => `%${searchTermPrefix(term)}%`)) + "::text[]";
  // U+0130 and U+212A are the only non-ASCII characters that toLowerCase() turns into ASCII letters.
  const text = `replace(replace(lower(concat_ws(' ', products.title, products.category, products.description, product_variants.name,
    product_variants.sku, product_variants.attributes_json) COLLATE "C"), chr(304), 'i'), chr(8490), 'k')`;
  // Attributes with escapes, or that are not an object of strings, can read differently after JSON.parse, so they always pass.
  const unsure = `strpos(product_variants.attributes_json, chr(92)) > 0
    OR product_variants.attributes_json ~ '^[[:space:]]*[^{[:space:]]|:[[:space:]]*[^"[:space:]]'`;
  const conditions: string[] = [];
  if (intent.terms.length > 0) conditions.push(`(${text} LIKE ALL (${patterns(intent.terms)}) OR ${unsure})`);
  if (intent.colors.length > 0 && intent.colors.every((color) => /^[a-z0-9]+$/.test(color))) {
    conditions.push(`(${text} LIKE ANY (${patterns(intent.colors)}) OR ${unsure})`);
  }
  if (Number.isFinite(intent.minPrice)) conditions.push(`product_variants.price >= ${bind(intent.minPrice)}::numeric`);
  if (Number.isFinite(intent.maxPrice)) conditions.push(`product_variants.price <= ${bind(intent.maxPrice)}::numeric`);
  if (intent.verifiedOnly) conditions.push("merchants.verification_status = 'verified'");
  return conditions.map((condition) => ` AND ${condition}`).join("");
}

const SEARCH_RANKING_TERMS = new Set(["affordable", "cheap", "deliver", "delivered", "delivery", "dispatch", "fast", "faster", "fastest", "inexpensive", "nearby", "quick", "quickly", "today", "tomorrow"]);
const SEARCH_STOP_WORDS = new Set([
  "a", "an", "and", "any", "are", "around", "asked", "asking", "at", "available", "below", "budget", "buy", "can", "could", "do", "does", "find", "for", "from", "get", "have", "i", "in", "is", "item", "items", "less", "look", "looking", "max", "maximum", "me", "more", "my", "need", "neo", "of", "on", "option", "options", "or", "please", "product", "products", "recommend", "recommendation", "recommendations", "seller", "sellers", "show", "showing", "size", "some", "something", "stock", "suggest", "suggested", "suggestion", "than", "that", "the", "there", "this", "to", "under", "up", "verified", "want", "wanted", "what", "which", "with", "would", "you", "your",
]);
const COLOR_TERMS = new Set(["black", "white", "red", "blue", "green", "yellow", "brown", "grey", "gray", "pink", "purple", "orange", "gold", "silver", "beige", "navy"]);

function assertCurrency(currency: string): asserts currency is Currency {
  if (!isCurrency(currency)) {
    throw new Error(`Unsupported currency: ${currency}`);
  }
}

function assertProductStatus(status: string): asserts status is ProductStatus {
  if (!isProductStatus(status)) {
    throw new Error(`Invalid product status: ${status}`);
  }
}

function assertVariantStatus(status: string): asserts status is ProductVariantStatus {
  if (!isProductVariantStatus(status)) {
    throw new Error(`Invalid product variant status: ${status}`);
  }
}

function assertMinorUnits(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer minor-unit value.`);
  }
}

function assertStockQuantity(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer quantity.`);
  }
}

function assertInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} must be an integer.`);
  }
}

function assertPositiveQuantity(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function optional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
