import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import { createProduct, createProductVariant } from "./catalog";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { assertOperationalEffectClear } from "../shared/operations/convergence-scanner";

const DEFAULT_GRAPH_VERSION = "v25.0";
const MAX_REMOTE_ITEMS = 1_000;

export type SellerCatalogConnectionStatus =
  | "catalog_selection_required"
  | "preview_ready"
  | "connected"
  | "revoked"
  | "failed";

export type SellerCatalogImportStatus =
  | "preview"
  | "processing"
  | "completed"
  | "cancelled"
  | "failed";

export type SellerCatalogImportItemStatus =
  | "ready"
  | "needs_review"
  | "conflict"
  | "rejected"
  | "imported";

export type SellerRemoteCatalog = {
  id: string;
  name: string;
  productCount?: number;
  vertical?: string;
};

export type SellerRemoteCatalogItem = {
  id: string;
  retailerId: string;
  title: string;
  description?: string;
  category?: string;
  imageUrl?: string;
  priceMinor?: number;
  currency?: string;
  inventory?: number;
  availability?: string;
  variantName?: string;
  attributes?: Record<string, string>;
};

export type SellerCatalogAuthorization = {
  accessToken: string;
  accessTokenExpiresAt?: string;
  businessId: string;
  businessName: string;
  whatsappBusinessAccountId: string;
  catalogs: SellerRemoteCatalog[];
};

export type SellerCatalogImportProvider = {
  name: "meta" | "mock";
  authorize(input: {
    authorizationCode: string;
    businessId: string;
    whatsappBusinessAccountId: string;
  }): Promise<SellerCatalogAuthorization>;
  listItems(input: {
    accessToken: string;
    catalogId: string;
  }): Promise<SellerRemoteCatalogItem[]>;
  revokeAccess(input: {
    accessToken: string;
  }): Promise<void>;
};

export type SellerCatalogConnection = {
  id: string;
  merchantId: string;
  authorizedByUserId: string;
  provider: "meta";
  status: SellerCatalogConnectionStatus;
  businessId: string;
  businessName: string;
  whatsappBusinessAccountId?: string;
  catalogId?: string;
  catalogName?: string;
  availableCatalogs: SellerRemoteCatalog[];
  accessTokenExpiresAt?: string;
  syncMode: "one_time_import_neo_primary";
  authorizedAt: string;
  lastImportedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

export type SellerCatalogImportItem = {
  id: string;
  importId: string;
  connectionId: string;
  remoteItemId: string;
  retailerId: string;
  title: string;
  description?: string;
  category: string;
  imageUrl?: string;
  priceMinor: number;
  currency: string;
  inventory: number;
  availability: string;
  variantName: string;
  attributes: Record<string, string>;
  sourceFingerprint: string;
  status: SellerCatalogImportItemStatus;
  reviewReason?: string;
  productId?: string;
  productVariantId?: string;
  createdAt: string;
  updatedAt: string;
};

export type SellerCatalogImport = {
  id: string;
  connectionId: string;
  merchantId: string;
  storeId: string;
  requestedByUserId: string;
  status: SellerCatalogImportStatus;
  previewDigest: string;
  remoteItemCount: number;
  readyCount: number;
  needsReviewCount: number;
  conflictCount: number;
  rejectedCount: number;
  importedCount: number;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  items: SellerCatalogImportItem[];
};

type ConnectionRow = {
  id: string;
  merchant_id: string;
  authorized_by_user_id: string;
  provider: "meta";
  status: SellerCatalogConnectionStatus;
  business_id: string;
  business_name: string;
  whatsapp_business_account_id: string | null;
  catalog_id: string | null;
  catalog_name: string | null;
  available_catalogs_json: string;
  access_token_encrypted: string | null;
  access_token_hash: string | null;
  access_token_expires_at: string | null;
  sync_mode: "one_time_import_neo_primary";
  authorized_at: string;
  last_imported_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type ImportRow = {
  id: string;
  connection_id: string;
  merchant_id: string;
  store_id: string;
  requested_by_user_id: string;
  status: SellerCatalogImportStatus;
  preview_digest: string;
  remote_item_count: number;
  ready_count: number;
  needs_review_count: number;
  conflict_count: number;
  rejected_count: number;
  imported_count: number;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type ImportItemRow = {
  id: string;
  import_id: string;
  connection_id: string;
  remote_item_id: string;
  retailer_id: string;
  title: string;
  description: string | null;
  category: string;
  image_url: string | null;
  price_minor: number;
  currency: string;
  inventory: number;
  availability: string;
  variant_name: string;
  attributes_json: string;
  source_fingerprint: string;
  status: SellerCatalogImportItemStatus;
  review_reason: string | null;
  product_id: string | null;
  product_variant_id: string | null;
  created_at: string;
  updated_at: string;
};

export function createMetaSellerCatalogImportProviderFromEnv(env: RuntimeEnv): SellerCatalogImportProvider {
  const appId = required(env.META_APP_ID, "META_APP_ID");
  const appSecret = required(env.META_APP_SECRET, "META_APP_SECRET");
  const version = env.META_GRAPH_API_VERSION?.trim() || DEFAULT_GRAPH_VERSION;

  return {
    name: "meta",
    async authorize(input) {
      const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
      tokenUrl.searchParams.set("client_id", appId);
      tokenUrl.searchParams.set("client_secret", appSecret);
      tokenUrl.searchParams.set("code", required(input.authorizationCode, "Meta authorization code"));
      const token = await graphGet<{
        access_token?: string;
        expires_in?: number;
      }>(tokenUrl, undefined);
      const accessToken = required(token.access_token, "Meta access token");

      const business = await graphGet<{ id?: string; name?: string }>(
        graphUrl(version, required(input.businessId, "Meta business id"), "id,name"),
        accessToken,
      );
      if (business.id !== input.businessId) throw new Error("Meta authorization did not resolve the selected business.");

      const waba = await graphGet<{
        id?: string;
        owner_business_info?: { id?: string; name?: string };
      }>(
        graphUrl(version, required(input.whatsappBusinessAccountId, "Meta WhatsApp Business Account id"), "id,owner_business_info"),
        accessToken,
      );
      if (waba.id !== input.whatsappBusinessAccountId || waba.owner_business_info?.id !== input.businessId) {
        throw new Error("The selected WhatsApp Business Account is not owned by the authorized Meta business.");
      }

      const catalogs = dedupeCatalogs([
        ...await graphCatalogs(version, input.businessId, "owned_product_catalogs", accessToken),
        ...await graphCatalogs(version, input.businessId, "client_product_catalogs", accessToken),
      ]);

      return {
        accessToken,
        ...(token.expires_in && token.expires_in > 0
          ? { accessTokenExpiresAt: new Date(Date.now() + token.expires_in * 1_000).toISOString() }
          : {}),
        businessId: input.businessId,
        businessName: required(business.name, "Meta business name"),
        whatsappBusinessAccountId: input.whatsappBusinessAccountId,
        catalogs,
      };
    },
    async listItems(input) {
      const fields = [
        "id",
        "retailer_id",
        "name",
        "description",
        "availability",
        "price",
        "currency",
        "image_url",
        "inventory",
        "category",
        "product_group",
        "color",
        "size",
      ].join(",");
      let next: URL | undefined = graphUrl(version, `${required(input.catalogId, "Meta catalog id")}/products`, fields);
      next.searchParams.set("limit", "100");
      const items: SellerRemoteCatalogItem[] = [];

      while (next && items.length < MAX_REMOTE_ITEMS) {
        const page = await graphGet<{
          data?: Array<Record<string, unknown>>;
          paging?: { next?: string };
        }>(next, required(input.accessToken, "Meta access token"));
        for (const raw of page.data ?? []) {
          if (items.length >= MAX_REMOTE_ITEMS) break;
          const mapped = metaRemoteCatalogItem(raw);
          if (mapped) items.push(mapped);
        }
        next = safeGraphNextPage(page.paging?.next);
      }

      return items;
    },
    async revokeAccess(input) {
      const url = graphUrl(version, "me/permissions");
      const response = await fetch(url, {
        method: "DELETE",
        headers: { authorization: `Bearer ${required(input.accessToken, "Meta access token")}` },
        signal: AbortSignal.timeout(20_000),
      });
      const payload = await response.json() as {
        success?: boolean;
        error?: { code?: number; message?: string };
      };
      if (!response.ok) {
        if (payload.error?.code === 190) return;
        throw new Error(payload.error?.message ?? `Meta authorization revocation failed (${response.status}).`);
      }
      if (payload.success !== true) throw new Error("Meta did not confirm authorization revocation.");
    },
  };
}

export async function authorizeSellerCatalogConnection(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    authorizationCode: string;
    businessId: string;
    whatsappBusinessAccountId: string;
    encryptionSecret: string;
    provider: SellerCatalogImportProvider;
    now?: string;
  },
): Promise<SellerCatalogConnection> {
  return await db.withAdvisoryLock(sellerCatalogConnectionLock(input.merchantId), async () => {
    await assertMerchantOwner(db, input.merchantId, input.actorUserId);
    const authorization = await input.provider.authorize({
      authorizationCode: input.authorizationCode,
      businessId: input.businessId,
      whatsappBusinessAccountId: input.whatsappBusinessAccountId,
    });
    if (authorization.businessId !== input.businessId
      || authorization.whatsappBusinessAccountId !== input.whatsappBusinessAccountId) {
      throw new Error("Meta returned authorization for a different business asset.");
    }

    const now = input.now ?? new Date().toISOString();
    const existing = await connectionForMerchantRow(db, input.merchantId);
    const connectionId = existing?.id ?? randomUUID();
    const encryptedToken = encryptSecret(required(authorization.accessToken, "Meta access token"), input.encryptionSecret);
    const tokenHash = createHash("sha256").update(authorization.accessToken).digest("hex");

    await db.transaction(async (transaction) => {
      if (existing) {
        await transaction.execute(
          `UPDATE seller_catalog_imports
           SET status = 'cancelled', updated_at = $1
           WHERE connection_id = $2 AND status = 'preview'`,
          [now, connectionId],
        );
        await transaction.execute(
          `UPDATE seller_catalog_connections
           SET authorized_by_user_id = $1, status = 'catalog_selection_required',
               business_id = $2, business_name = $3, whatsapp_business_account_id = $4,
               catalog_id = NULL, catalog_name = NULL, available_catalogs_json = $5,
               access_token_encrypted = $6, access_token_hash = $7, access_token_expires_at = $8,
               authorized_at = $9, last_error = NULL, updated_at = $10
           WHERE id = $11`,
          [
            input.actorUserId,
            authorization.businessId,
            authorization.businessName,
            authorization.whatsappBusinessAccountId,
            JSON.stringify(authorization.catalogs),
            encryptedToken,
            tokenHash,
            authorization.accessTokenExpiresAt ?? null,
            now,
            now,
            connectionId,
          ],
        );
      } else {
        await transaction.execute(
          `INSERT INTO seller_catalog_connections (
            id, merchant_id, authorized_by_user_id, provider, status, business_id, business_name,
            whatsapp_business_account_id, catalog_id, catalog_name, available_catalogs_json,
            access_token_encrypted, access_token_hash, access_token_expires_at, sync_mode,
            authorized_at, last_imported_at, last_error, created_at, updated_at
          ) VALUES ($1, $2, $3, 'meta', 'catalog_selection_required', $4, $5, $6, NULL, NULL, $7, $8, $9, $10,
                    'one_time_import_neo_primary', $11, NULL, NULL, $12, $13)`,
          [
            connectionId,
            input.merchantId,
            input.actorUserId,
            authorization.businessId,
            authorization.businessName,
            authorization.whatsappBusinessAccountId,
            JSON.stringify(authorization.catalogs),
            encryptedToken,
            tokenHash,
            authorization.accessTokenExpiresAt ?? null,
            now,
            now,
            now,
          ],
        );
      }
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "user", actorId: input.actorUserId },
        action: "seller.catalog_connection_authorized",
        entityType: "seller_catalog_connection",
        entityId: connectionId,
        before: existing ? publicConnection(existing) : null,
        after: {
          businessId: authorization.businessId,
          businessName: authorization.businessName,
          whatsappBusinessAccountId: authorization.whatsappBusinessAccountId,
          accessibleCatalogCount: authorization.catalogs.length,
          tokenStoredEncrypted: true,
          syncMode: "one_time_import_neo_primary",
        },
      });
    });

    return await requireConnection(db, input.merchantId);
  });
}

export async function previewSellerCatalogImport(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    storeId: string;
    catalogId: string;
    defaultCategory: string;
    encryptionSecret: string;
    provider: SellerCatalogImportProvider;
    now?: string;
  },
): Promise<SellerCatalogImport> {
  await assertOperationalEffectClear(db, {
    effectType: "catalogue_import",
    scopeType: "merchant",
    scopeId: input.merchantId,
  });
  return await db.withAdvisoryLock(sellerCatalogConnectionLock(input.merchantId), async () => {
    await assertMerchantOwner(db, input.merchantId, input.actorUserId);
    await assertStoreMerchant(db, input.storeId, input.merchantId);
    const connectionRow = await connectionForMerchantRow(db, input.merchantId);
    if (!connectionRow || connectionRow.status === "revoked") throw new Error("Connect the Meta business before choosing a catalog.");
    if (connectionRow.access_token_expires_at && Date.parse(connectionRow.access_token_expires_at) <= Date.now()) {
      throw new Error("The Meta authorization expired. Reconnect the existing shop before importing.");
    }
    const catalogs = parseCatalogs(connectionRow.available_catalogs_json);
    const catalog = catalogs.find((candidate) => candidate.id === input.catalogId);
    if (!catalog) throw new Error("Choose a catalog returned by the authorized Meta business.");

    const accessToken = decryptSecret(
      required(connectionRow.access_token_encrypted ?? undefined, "Protected Meta authorization"),
      input.encryptionSecret,
    );
    const remoteItems = await input.provider.listItems({ accessToken, catalogId: catalog.id });
    const now = input.now ?? new Date().toISOString();
    const importId = randomUUID();
    const duplicateRemoteIds = duplicateValues(remoteItems.map((item) => item.id));
    const uniqueRemoteItems = [...new Map(remoteItems.map((item) => [item.id, item])).values()];
    const previouslyImported = new Set((await db.query<{ remote_item_id: string }>(
      `SELECT remote_item_id
         FROM seller_catalog_import_items
        WHERE connection_id = $1 AND status = 'imported'`,
      [connectionRow.id],
    )).map((row) => row.remote_item_id));
    const classified = uniqueRemoteItems.map((item) => classifyRemoteItem({
      connectionId: connectionRow.id,
      defaultCategory: input.defaultCategory,
      duplicateRemoteIds,
      item,
      previouslyImported,
    }));
    const previewDigest = importPreviewDigest(connectionRow.id, catalog.id, classified);
    const counts = importCounts(classified);

    await db.transaction(async (transaction) => {
      await transaction.execute(
        `UPDATE seller_catalog_imports
         SET status = 'cancelled', updated_at = $1
         WHERE connection_id = $2 AND status = 'preview'`,
        [now, connectionRow.id],
      );
      await transaction.execute(
        `INSERT INTO seller_catalog_imports (
          id, connection_id, merchant_id, store_id, requested_by_user_id, status, preview_digest,
          remote_item_count, ready_count, needs_review_count, conflict_count, rejected_count,
          imported_count, failure_reason, created_at, updated_at, completed_at
        ) VALUES ($1, $2, $3, $4, $5, 'preview', $6, $7, $8, $9, $10, $11, 0, NULL, $12, $13, NULL)`,
        [
          importId,
          connectionRow.id,
          input.merchantId,
          input.storeId,
          input.actorUserId,
          previewDigest,
          classified.length,
          counts.ready,
          counts.needsReview,
          counts.conflict,
          counts.rejected,
          now,
          now,
        ],
      );
      for (const item of classified) {
        await transaction.execute(
          `INSERT INTO seller_catalog_import_items (
            id, import_id, connection_id, remote_item_id, retailer_id, title, description, category,
            image_url, price_minor, currency, inventory, availability, variant_name, attributes_json,
            source_fingerprint, status, review_reason, product_id, product_variant_id, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                    NULL, NULL, $19, $20)`,
          [
            randomUUID(),
            importId,
            connectionRow.id,
            item.remoteItemId,
            item.retailerId,
            item.title,
            item.description ?? null,
            item.category,
            item.imageUrl ?? null,
            item.priceMinor,
            item.currency,
            item.inventory,
            item.availability,
            item.variantName,
            JSON.stringify(item.attributes),
            item.sourceFingerprint,
            item.status,
            item.reviewReason ?? null,
            now,
            now,
          ],
        );
      }
      await transaction.execute(
        `UPDATE seller_catalog_connections
         SET status = 'preview_ready', catalog_id = $1, catalog_name = $2, last_error = NULL, updated_at = $3
         WHERE id = $4`,
        [catalog.id, catalog.name, now, connectionRow.id],
      );
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "user", actorId: input.actorUserId },
        action: "seller.catalog_import_previewed",
        entityType: "seller_catalog_import",
        entityId: importId,
        before: null,
        after: {
          catalogId: catalog.id,
          catalogName: catalog.name,
          remoteItemCount: classified.length,
          ...counts,
          publishedProductsCreated: 0,
          stockMutations: 0,
        },
      });
    });

    return await getSellerCatalogImport(db, importId, input.actorUserId);
  });
}

export async function confirmSellerCatalogImport(
  db: AppDatabase,
  input: {
    actorUserId: string;
    importId: string;
    previewDigest: string;
    now?: string;
  },
): Promise<SellerCatalogImport> {
  const authorizedImport = await getSellerCatalogImport(db, input.importId, input.actorUserId);
  await assertOperationalEffectClear(db, {
    effectType: "catalogue_import",
    scopeType: "merchant",
    scopeId: authorizedImport.merchantId,
  });
  return await db.withAdvisoryLock(sellerCatalogConnectionLock(authorizedImport.merchantId), async () => {
    const current = await getSellerCatalogImport(db, input.importId, input.actorUserId);
    if (current.status === "completed") return current;
    if (current.status !== "preview") throw new Error("Only a current catalog preview can be imported.");
    if (current.previewDigest !== input.previewDigest) throw new Error("The catalog preview changed. Review the current items before importing.");
    const now = input.now ?? new Date().toISOString();

    try {
      await db.transaction(async (transaction) => {
        const claimed = await transaction.execute(
          `UPDATE seller_catalog_imports
           SET status = 'processing', updated_at = $1
           WHERE id = $2 AND status = 'preview' AND preview_digest = $3`,
          [now, current.id, input.previewDigest],
        );
        if (Number(claimed.changes) !== 1) throw new Error("The catalog preview is stale or already being imported.");

        let importedCount = 0;
        for (const item of current.items.filter((candidate) => candidate.status === "ready" || candidate.status === "needs_review")) {
          const product = await createProduct(transaction, {
            storeId: current.storeId,
            title: item.title,
            description: item.description,
            category: item.category,
            images: item.imageUrl ? [item.imageUrl] : [],
            basePrice: item.priceMinor,
            currency: "NGN",
            status: "draft",
            aiGeneratedFields: {
              importProvider: "meta",
              remoteCatalogConnectionId: current.connectionId,
              remoteItemId: item.remoteItemId,
              retailerId: item.retailerId,
              reviewRequired: item.status === "needs_review",
            },
          });
          const variant = await createProductVariant(transaction, {
            productId: product.id,
            sku: importedSku(current.connectionId, item.retailerId, item.remoteItemId),
            name: item.variantName,
            attributes: item.attributes,
            price: item.priceMinor,
            initialStock: item.inventory,
            actorId: input.actorUserId,
          });
          await transaction.execute(
            `UPDATE seller_catalog_import_items
             SET status = 'imported', product_id = $1, product_variant_id = $2, updated_at = $3
             WHERE id = $4 AND status IN ('ready', 'needs_review')`,
            [product.id, variant.id, now, item.id],
          );
          importedCount += 1;
        }

        await transaction.execute(
          `UPDATE seller_catalog_imports
           SET status = 'completed', imported_count = $1, completed_at = $2, updated_at = $3
           WHERE id = $4`,
          [importedCount, now, now, current.id],
        );
        await transaction.execute(
          `UPDATE seller_catalog_connections
           SET status = 'connected', last_imported_at = $1, last_error = NULL, updated_at = $2
           WHERE id = $3`,
          [now, now, current.connectionId],
        );
        await insertAuditLogAsync(transaction, {
          actor: { actorType: "user", actorId: input.actorUserId },
          action: "seller.catalog_import_completed",
          entityType: "seller_catalog_import",
          entityId: current.id,
          before: {
            status: "preview",
            previewDigest: current.previewDigest,
            remoteItemCount: current.remoteItemCount,
          },
          after: {
            status: "completed",
            importedDraftCount: importedCount,
            publishedProductsCreated: 0,
            sourceOfTruth: "neo_after_import",
          },
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.execute(
        `UPDATE seller_catalog_imports
         SET status = 'failed', failure_reason = $1, updated_at = $2
         WHERE id = $3 AND status IN ('preview', 'processing')`,
        [message.slice(0, 500), now, current.id],
      );
      throw error;
    }

    return await getSellerCatalogImport(db, current.id, input.actorUserId);
  });
}

export async function cancelSellerCatalogImport(
  db: AppDatabase,
  input: { actorUserId: string; importId: string; now?: string },
): Promise<SellerCatalogImport> {
  const authorizedImport = await getSellerCatalogImport(db, input.importId, input.actorUserId);
  return await db.withAdvisoryLock(sellerCatalogConnectionLock(authorizedImport.merchantId), async () => {
    const current = await getSellerCatalogImport(db, input.importId, input.actorUserId);
    if (current.status === "completed") throw new Error("A completed import cannot be cancelled; imported items remain drafts until separately published.");
    if (current.status === "cancelled") return current;
    if (current.status !== "preview" && current.status !== "failed") throw new Error("This catalog import cannot be cancelled in its current state.");
    const now = input.now ?? new Date().toISOString();
    await db.execute(
      "UPDATE seller_catalog_imports SET status = 'cancelled', updated_at = $1 WHERE id = $2",
      [now, current.id],
    );
    return await getSellerCatalogImport(db, current.id, input.actorUserId);
  });
}

export async function revokeSellerCatalogConnection(
  db: AppDatabase,
  input: {
    actorUserId: string;
    merchantId: string;
    encryptionSecret: string;
    provider: SellerCatalogImportProvider;
    now?: string;
  },
): Promise<SellerCatalogConnection> {
  return await db.withAdvisoryLock(sellerCatalogConnectionLock(input.merchantId), async () => {
    await assertMerchantOwner(db, input.merchantId, input.actorUserId);
    const current = await connectionForMerchantRow(db, input.merchantId);
    if (!current) throw new Error("No Meta catalog connection exists for this seller.");
    if (current.status === "revoked") return mapConnection(current);

    await input.provider.revokeAccess({
      accessToken: decryptSecret(
        required(current.access_token_encrypted ?? undefined, "Protected Meta authorization"),
        input.encryptionSecret,
      ),
    });

    const now = input.now ?? new Date().toISOString();
    await db.transaction(async (transaction) => {
      await transaction.execute(
        `UPDATE seller_catalog_imports
         SET status = 'cancelled', updated_at = $1
         WHERE connection_id = $2 AND status IN ('preview', 'failed')`,
        [now, current.id],
      );
      await transaction.execute(
        `UPDATE seller_catalog_connections
         SET status = 'revoked', whatsapp_business_account_id = NULL,
             catalog_id = NULL, catalog_name = NULL, available_catalogs_json = '[]',
             access_token_encrypted = NULL, access_token_hash = NULL,
             access_token_expires_at = NULL, last_error = NULL, updated_at = $1
         WHERE id = $2`,
        [now, current.id],
      );
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "user", actorId: input.actorUserId },
        action: "seller.catalog_connection_revoked",
        entityType: "seller_catalog_connection",
        entityId: current.id,
        before: publicConnection(current),
        after: {
          status: "revoked",
          remoteAuthorizationRevoked: true,
          tokenPurged: true,
          openPreviewsCancelled: true,
        },
      });
    });

    return await requireConnection(db, input.merchantId);
  });
}

export async function sellerCatalogConnectionForMerchant(
  db: AppDatabase,
  merchantId: string,
  actorUserId: string,
): Promise<SellerCatalogConnection | undefined> {
  await assertMerchantOwner(db, merchantId, actorUserId);
  const row = await connectionForMerchantRow(db, merchantId);
  return row ? mapConnection(row) : undefined;
}

export async function latestSellerCatalogImport(
  db: AppDatabase,
  merchantId: string,
  actorUserId: string,
): Promise<SellerCatalogImport | undefined> {
  await assertMerchantOwner(db, merchantId, actorUserId);
  const row = await db.queryOne<ImportRow>(
    `SELECT *
       FROM seller_catalog_imports
      WHERE merchant_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [merchantId],
  );
  return row ? mapImport(row, await importItems(db, row.id)) : undefined;
}

export async function getSellerCatalogImport(
  db: AppDatabase,
  importId: string,
  actorUserId: string,
): Promise<SellerCatalogImport> {
  const row = await db.queryOne<ImportRow>(
    `SELECT catalog_import.*
       FROM seller_catalog_imports catalog_import
       INNER JOIN merchants merchant ON merchant.id = catalog_import.merchant_id
      WHERE catalog_import.id = $1 AND merchant.owner_user_id = $2`,
    [required(importId, "Seller catalog import id"), required(actorUserId, "Seller actor user id")],
  );
  if (!row) throw new Error("Catalog import not found for this seller.");
  return mapImport(row, await importItems(db, row.id));
}

async function graphCatalogs(
  version: string,
  businessId: string,
  edge: "owned_product_catalogs" | "client_product_catalogs",
  accessToken: string,
): Promise<SellerRemoteCatalog[]> {
  const response = await graphGet<{
    data?: Array<{ id?: string; name?: string; product_count?: number; vertical?: string }>;
  }>(graphUrl(version, `${businessId}/${edge}`, "id,name,product_count,vertical"), accessToken);
  return (response.data ?? []).flatMap((catalog) => {
    if (!catalog.id || !catalog.name) return [];
    return [{
      id: catalog.id,
      name: catalog.name,
      ...(Number.isSafeInteger(catalog.product_count) && (catalog.product_count ?? -1) >= 0
        ? { productCount: catalog.product_count }
        : {}),
      ...(catalog.vertical ? { vertical: catalog.vertical } : {}),
    }];
  });
}

function graphUrl(version: string, path: string, fields?: string): URL {
  const url = new URL(`https://graph.facebook.com/${version}/${path.split("/").map(encodeURIComponent).join("/")}`);
  if (fields) url.searchParams.set("fields", fields);
  return url;
}

async function graphGet<T>(url: URL, accessToken: string | undefined): Promise<T> {
  const response = await fetch(url, {
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(payload.error?.message ?? `Meta catalog request failed (${response.status}).`);
  return payload;
}

function safeGraphNextPage(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hostname !== "graph.facebook.com") {
    throw new Error("Meta returned an unsafe catalog pagination URL.");
  }
  url.searchParams.delete("access_token");
  return url;
}

function metaRemoteCatalogItem(raw: Record<string, unknown>): SellerRemoteCatalogItem | undefined {
  const id = stringValue(raw.id);
  const retailerId = stringValue(raw.retailer_id);
  const title = stringValue(raw.name);
  if (!id || !retailerId || !title) return undefined;
  const currency = stringValue(raw.currency)?.toUpperCase();
  const attributes = Object.fromEntries([
    ["color", stringValue(raw.color)],
    ["size", stringValue(raw.size)],
  ].filter((entry): entry is [string, string] => Boolean(entry[1])));
  return {
    id,
    retailerId,
    title,
    ...(stringValue(raw.description) ? { description: stringValue(raw.description) } : {}),
    ...(stringValue(raw.category) ? { category: stringValue(raw.category) } : {}),
    ...(stringValue(raw.image_url) ? { imageUrl: stringValue(raw.image_url) } : {}),
    ...(metaPriceMinor(raw.price, currency) !== undefined ? { priceMinor: metaPriceMinor(raw.price, currency) } : {}),
    ...(currency ? { currency } : {}),
    ...(nonNegativeInteger(raw.inventory) !== undefined ? { inventory: nonNegativeInteger(raw.inventory) } : {}),
    ...(stringValue(raw.availability) ? { availability: stringValue(raw.availability) } : {}),
    ...(stringValue(recordValue(raw.product_group)?.name) ? { variantName: stringValue(recordValue(raw.product_group)?.name) } : {}),
    ...(Object.keys(attributes).length ? { attributes } : {}),
  };
}

function classifyRemoteItem(input: {
  connectionId: string;
  defaultCategory: string;
  duplicateRemoteIds: Set<string>;
  item: SellerRemoteCatalogItem;
  previouslyImported: Set<string>;
}): Omit<SellerCatalogImportItem, "id" | "importId" | "createdAt" | "updatedAt"> {
  const remoteItemId = required(input.item.id, "Remote item id");
  const retailerId = required(input.item.retailerId, "Remote retailer id");
  const title = required(input.item.title, "Remote item title").slice(0, 200);
  const currency = input.item.currency?.trim().toUpperCase() || "NGN";
  const category = input.item.category?.trim().slice(0, 100) || required(input.defaultCategory, "Default product category").slice(0, 100);
  const imageUrl = safeHttpsUrl(input.item.imageUrl);
  const priceMinor = safeMinorUnits(input.item.priceMinor);
  const inventory = nonNegativeInteger(input.item.inventory) ?? 0;
  const reviewReasons: string[] = [];
  let status: SellerCatalogImportItemStatus = "ready";

  if (input.duplicateRemoteIds.has(remoteItemId)) {
    status = "conflict";
    reviewReasons.push("Meta returned the same remote item more than once.");
  } else if (input.previouslyImported.has(remoteItemId)) {
    status = "conflict";
    reviewReasons.push("This Meta item was already imported into Neo.");
  } else if (currency !== "NGN") {
    status = "rejected";
    reviewReasons.push(`Neo cannot import ${currency} pricing into an NGN seller catalogue without an explicit conversion.`);
  } else if (priceMinor <= 0) {
    status = "rejected";
    reviewReasons.push("A positive Meta price is required.");
  } else {
    if (!input.item.category?.trim()) reviewReasons.push("Category was missing; Neo used the seller's store category.");
    if (!imageUrl) reviewReasons.push("A usable HTTPS product image is missing.");
    if (input.item.inventory === undefined) reviewReasons.push("Exact inventory was missing; Neo used zero until the seller reviews stock.");
    if (reviewReasons.length) status = "needs_review";
  }

  const availability = input.item.availability?.trim().toLowerCase()
    || (inventory > 0 ? "in stock" : "out of stock");
  const variantName = input.item.variantName?.trim().slice(0, 100) || "Default";
  const attributes = cleanAttributes(input.item.attributes);
  const sourceFingerprint = createHash("sha256").update(stableJson({
    remoteItemId,
    retailerId,
    title,
    description: input.item.description?.trim(),
    category,
    imageUrl,
    priceMinor,
    currency,
    inventory,
    availability,
    variantName,
    attributes,
  })).digest("hex");

  return {
    connectionId: input.connectionId,
    remoteItemId,
    retailerId,
    title,
    ...(input.item.description?.trim() ? { description: input.item.description.trim().slice(0, 2_000) } : {}),
    category,
    ...(imageUrl ? { imageUrl } : {}),
    priceMinor,
    currency,
    inventory,
    availability,
    variantName,
    attributes,
    sourceFingerprint,
    status,
    ...(reviewReasons.length ? { reviewReason: reviewReasons.join(" ") } : {}),
  };
}

function importCounts(items: Array<{ status: SellerCatalogImportItemStatus }>) {
  return {
    ready: items.filter((item) => item.status === "ready").length,
    needsReview: items.filter((item) => item.status === "needs_review").length,
    conflict: items.filter((item) => item.status === "conflict").length,
    rejected: items.filter((item) => item.status === "rejected").length,
  };
}

function importPreviewDigest(
  connectionId: string,
  catalogId: string,
  items: Array<{ remoteItemId: string; sourceFingerprint: string; status: SellerCatalogImportItemStatus }>,
): string {
  return createHash("sha256").update(stableJson({
    version: "seller-catalog-import-preview-v1",
    connectionId,
    catalogId,
    items: [...items]
      .sort((a, b) => a.remoteItemId.localeCompare(b.remoteItemId))
      .map((item) => [item.remoteItemId, item.sourceFingerprint, item.status]),
  })).digest("hex");
}

function importedSku(connectionId: string, retailerId: string, remoteItemId: string): string {
  const digest = createHash("sha256").update(`${connectionId}:${retailerId}:${remoteItemId}`).digest("hex").slice(0, 24).toUpperCase();
  return `META-${digest}`;
}

function sellerCatalogConnectionLock(merchantId: string): string {
  return `seller-catalog-connection:${required(merchantId, "Merchant id")}`;
}

function encryptSecret(value: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(required(value, "Protected value"), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

function decryptSecret(value: string, secret: string): string {
  const parts = value.split(".");
  if (parts.length !== 3) throw new Error("Protected Meta authorization is invalid.");
  const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part!, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString("utf8");
}

function encryptionKey(secret: string): Buffer {
  return createHash("sha256").update(required(secret, "Catalog connection encryption secret")).digest();
}

async function assertMerchantOwner(db: AppDatabase, merchantId: string, actorUserId: string): Promise<void> {
  const owner = await db.queryOne<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM merchants WHERE id = $1",
    [required(merchantId, "Merchant id")],
  );
  if (!owner || owner.owner_user_id !== required(actorUserId, "Seller actor user id")) {
    throw new Error("Only the merchant owner can connect or import an existing catalog.");
  }
}

async function assertStoreMerchant(db: AppDatabase, storeId: string, merchantId: string): Promise<void> {
  const store = await db.queryOne<{ merchant_id: string }>(
    "SELECT merchant_id FROM stores WHERE id = $1",
    [required(storeId, "Store id")],
  );
  if (!store || store.merchant_id !== merchantId) throw new Error("Catalog import store does not belong to this merchant.");
}

async function requireConnection(db: AppDatabase, merchantId: string): Promise<SellerCatalogConnection> {
  const row = await connectionForMerchantRow(db, merchantId);
  if (!row) throw new Error("Seller catalog connection was not persisted.");
  return mapConnection(row);
}

async function connectionForMerchantRow(db: AppDatabase, merchantId: string): Promise<ConnectionRow | undefined> {
  return await db.queryOne<ConnectionRow>(
    "SELECT * FROM seller_catalog_connections WHERE merchant_id = $1",
    [required(merchantId, "Merchant id")],
  );
}

async function importItems(db: AppDatabase, importId: string): Promise<SellerCatalogImportItem[]> {
  const rows = await db.query<ImportItemRow>(
    `SELECT *
       FROM seller_catalog_import_items
      WHERE import_id = $1
      ORDER BY title, remote_item_id, id`,
    [importId],
  );
  return rows.map(mapImportItem);
}

function mapConnection(row: ConnectionRow): SellerCatalogConnection {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    authorizedByUserId: row.authorized_by_user_id,
    provider: row.provider,
    status: row.status,
    businessId: row.business_id,
    businessName: row.business_name,
    ...(row.whatsapp_business_account_id ? { whatsappBusinessAccountId: row.whatsapp_business_account_id } : {}),
    ...(row.catalog_id ? { catalogId: row.catalog_id } : {}),
    ...(row.catalog_name ? { catalogName: row.catalog_name } : {}),
    availableCatalogs: parseCatalogs(row.available_catalogs_json),
    ...(row.access_token_expires_at ? { accessTokenExpiresAt: row.access_token_expires_at } : {}),
    syncMode: row.sync_mode,
    authorizedAt: row.authorized_at,
    ...(row.last_imported_at ? { lastImportedAt: row.last_imported_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicConnection(row: ConnectionRow): Record<string, unknown> {
  const connection = mapConnection(row);
  return {
    id: connection.id,
    merchantId: connection.merchantId,
    provider: connection.provider,
    status: connection.status,
    businessId: connection.businessId,
    businessName: connection.businessName,
    whatsappBusinessAccountId: connection.whatsappBusinessAccountId,
    catalogId: connection.catalogId,
    catalogName: connection.catalogName,
    accessibleCatalogCount: connection.availableCatalogs.length,
    accessTokenExpiresAt: connection.accessTokenExpiresAt,
    syncMode: connection.syncMode,
  };
}

function mapImport(row: ImportRow, items: SellerCatalogImportItem[]): SellerCatalogImport {
  return {
    id: row.id,
    connectionId: row.connection_id,
    merchantId: row.merchant_id,
    storeId: row.store_id,
    requestedByUserId: row.requested_by_user_id,
    status: row.status,
    previewDigest: row.preview_digest,
    remoteItemCount: row.remote_item_count,
    readyCount: row.ready_count,
    needsReviewCount: row.needs_review_count,
    conflictCount: row.conflict_count,
    rejectedCount: row.rejected_count,
    importedCount: row.imported_count,
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    items,
  };
}

function mapImportItem(row: ImportItemRow): SellerCatalogImportItem {
  return {
    id: row.id,
    importId: row.import_id,
    connectionId: row.connection_id,
    remoteItemId: row.remote_item_id,
    retailerId: row.retailer_id,
    title: row.title,
    ...(row.description ? { description: row.description } : {}),
    category: row.category,
    ...(row.image_url ? { imageUrl: row.image_url } : {}),
    priceMinor: row.price_minor,
    currency: row.currency,
    inventory: row.inventory,
    availability: row.availability,
    variantName: row.variant_name,
    attributes: parseStringRecord(row.attributes_json),
    sourceFingerprint: row.source_fingerprint,
    status: row.status,
    ...(row.review_reason ? { reviewReason: row.review_reason } : {}),
    ...(row.product_id ? { productId: row.product_id } : {}),
    ...(row.product_variant_id ? { productVariantId: row.product_variant_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseCatalogs(value: string): SellerRemoteCatalog[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      const record = recordValue(item);
      const id = stringValue(record?.id);
      const name = stringValue(record?.name);
      if (!id || !name) return [];
      return [{
        id,
        name,
        ...(nonNegativeInteger(record?.productCount) !== undefined ? { productCount: nonNegativeInteger(record?.productCount) } : {}),
        ...(stringValue(record?.vertical) ? { vertical: stringValue(record?.vertical) } : {}),
      }];
    });
  } catch {
    return [];
  }
}

function dedupeCatalogs(catalogs: SellerRemoteCatalog[]): SellerRemoteCatalog[] {
  return [...new Map(catalogs.map((catalog) => [catalog.id, catalog])).values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function duplicateValues(values: string[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return duplicates;
}

function cleanAttributes(value: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(value ?? {})
    .map(([key, item]) => [key.trim().slice(0, 60), item.trim().slice(0, 120)] as const)
    .filter(([key, item]) => Boolean(key && item)));
}

function safeHttpsUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function safeMinorUnits(value: number | undefined): number {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? value! : 0;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function metaPriceMinor(value: unknown, currency: string | undefined): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (/^\d+$/.test(normalized)) return Number(normalized);
  const match = normalized.match(/^(\d+(?:\.\d{1,2})?)\s*([A-Za-z]{3})?$/);
  if (!match?.[1]) return undefined;
  if (match[2] && currency && match[2].toUpperCase() !== currency) return undefined;
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? Math.round(amount * 100) : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseStringRecord(value: string): Record<string, string> {
  try {
    const parsed = recordValue(JSON.parse(value));
    return Object.fromEntries(Object.entries(parsed ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
