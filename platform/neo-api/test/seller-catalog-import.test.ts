import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import {
  authorizeSellerCatalogConnection,
  cancelSellerCatalogImport,
  confirmSellerCatalogImport,
  createMetaSellerCatalogImportProviderFromEnv,
  getSellerCatalogImport,
  previewSellerCatalogImport,
  revokeSellerCatalogConnection,
  sellerCatalogConnectionForMerchant,
  type SellerCatalogImportProvider,
  type SellerRemoteCatalogItem,
} from "../src/commerce/seller-catalog-import";

const encryptionSecret = "seller-catalog-import-test-secret";
const metaAccessToken = "EAAG-test-catalog-access-token";

test("Meta seller catalog provider validates the business/WABA and keeps pagination tokens out of URLs", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ authorization?: string; method?: string; url: string }> = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      authorization: new Headers(init?.headers).get("authorization") ?? undefined,
      method: init?.method,
      url: url.toString(),
    });
    if (url.pathname.endsWith("/oauth/access_token")) {
      return Response.json({ access_token: metaAccessToken, expires_in: 3600 });
    }
    if (url.pathname.endsWith("/business-1/owned_product_catalogs")) {
      return Response.json({ data: [{ id: "catalog-1", name: "Owned Catalog", product_count: 2, vertical: "commerce" }] });
    }
    if (url.pathname.endsWith("/business-1/client_product_catalogs")) {
      return Response.json({ data: [{ id: "catalog-1", name: "Owned Catalog", product_count: 2, vertical: "commerce" }] });
    }
    if (url.pathname.endsWith("/business-1")) {
      return Response.json({ id: "business-1", name: "Abeni Business" });
    }
    if (url.pathname.endsWith("/waba-1")) {
      return Response.json({ id: "waba-1", owner_business_info: { id: "business-1", name: "Abeni Business" } });
    }
    if (url.pathname.endsWith("/catalog-1/products") && url.searchParams.get("after") === "page-2") {
      return Response.json({ data: [{
        id: "remote-2",
        retailer_id: "SKU-2",
        name: "Second Bag",
        price: "25000 NGN",
        currency: "NGN",
        inventory: "2",
      }] });
    }
    if (url.pathname.endsWith("/catalog-1/products")) {
      return Response.json({
        data: [{
          id: "remote-1",
          retailer_id: "SKU-1",
          name: "First Bag",
          price: "38000.00 NGN",
          currency: "NGN",
          inventory: 4,
          image_url: "https://example.com/first.jpg",
        }],
        paging: { next: "https://graph.facebook.com/v25.0/catalog-1/products?after=page-2&access_token=must-not-leak" },
      });
    }
    if (url.pathname.endsWith("/me/permissions") && init?.method === "DELETE") {
      return Response.json({ success: true });
    }
    return new Response("unexpected request", { status: 500 });
  };

  try {
    const provider = createMetaSellerCatalogImportProviderFromEnv({
      META_APP_ID: "meta-app",
      META_APP_SECRET: "meta-secret",
      META_GRAPH_API_VERSION: "v25.0",
    } as RuntimeEnv);
    const authorization = await provider.authorize({
      authorizationCode: "embedded-code",
      businessId: "business-1",
      whatsappBusinessAccountId: "waba-1",
    });
    const items = await provider.listItems({ accessToken: authorization.accessToken, catalogId: "catalog-1" });
    await provider.revokeAccess({ accessToken: authorization.accessToken });

    assert.equal(authorization.businessName, "Abeni Business");
    assert.deepEqual(authorization.catalogs, [{ id: "catalog-1", name: "Owned Catalog", productCount: 2, vertical: "commerce" }]);
    assert.deepEqual(items.map((item) => ({
      id: item.id,
      inventory: item.inventory,
      priceMinor: item.priceMinor,
      retailerId: item.retailerId,
    })), [
      { id: "remote-1", inventory: 4, priceMinor: 3_800_000, retailerId: "SKU-1" },
      { id: "remote-2", inventory: 2, priceMinor: 2_500_000, retailerId: "SKU-2" },
    ]);
    const pageTwo = requests.find((request) => request.url.includes("after=page-2"));
    assert.ok(pageTwo);
    assert.equal(pageTwo.url.includes("access_token"), false);
    assert.equal(pageTwo.authorization, `Bearer ${metaAccessToken}`);
    const revocation = requests.find((request) => request.url.includes("/me/permissions"));
    assert.deepEqual(
      { authorization: revocation?.authorization, method: revocation?.method },
      { authorization: `Bearer ${metaAccessToken}`, method: "DELETE" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("seller catalog connection protects the Meta credential and exposes only authorized catalogs", async () => {
  await withFixture(async (db, fixture) => {
    const provider = mockProvider([]);
    const connection = await authorizeSellerCatalogConnection(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      authorizationCode: "embedded-signup-code",
      businessId: "business-1",
      whatsappBusinessAccountId: "waba-1",
      encryptionSecret,
      provider,
    });

    assert.equal(connection.status, "catalog_selection_required");
    assert.deepEqual(connection.availableCatalogs.map(({ id, name }) => ({ id, name })), [
      { id: "catalog-1", name: "Abeni Meta Catalog" },
    ]);

    const stored = await db.queryOne<{
      access_token_encrypted: string;
      access_token_hash: string;
    }>("SELECT access_token_encrypted, access_token_hash FROM seller_catalog_connections WHERE id = $1", [connection.id]);
    assert.ok(stored);
    assert.notEqual(stored.access_token_encrypted, metaAccessToken);
    assert.equal(stored.access_token_encrypted.includes(metaAccessToken), false);
    assert.equal(stored.access_token_hash.length, 64);

    const audit = await db.queryOne<{ before_snapshot: string | null; after_snapshot: string | null }>(
      "SELECT before_snapshot, after_snapshot FROM audit_logs WHERE entity_type = 'seller_catalog_connection' AND entity_id = $1",
      [connection.id],
    );
    assert.ok(audit);
    assert.equal(JSON.stringify(audit).includes(metaAccessToken), false);

    await assert.rejects(
      previewSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        merchantId: fixture.merchantId,
        storeId: fixture.storeId,
        catalogId: "catalog-not-authorized",
        defaultCategory: "fashion",
        encryptionSecret,
        provider,
      }),
      /catalog returned by the authorized Meta business/i,
    );
    assert.equal(provider.listCalls.length, 0);
  });
});

test("seller catalog preview is zero-write and confirmed import creates idempotent drafts only", async () => {
  await withFixture(async (db, fixture) => {
    const provider = mockProvider([
      remoteItem({ id: "ready-1", retailerId: "READY-1", title: "Leather Loafer" }),
      remoteItem({
        id: "review-1",
        retailerId: "REVIEW-1",
        title: "Brown Handbag",
        category: undefined,
        imageUrl: undefined,
        inventory: undefined,
      }),
      remoteItem({ id: "usd-1", retailerId: "USD-1", title: "Dollar Bag", currency: "USD" }),
      remoteItem({ id: "duplicate-1", retailerId: "DUP-1", title: "Duplicate A" }),
      remoteItem({ id: "duplicate-1", retailerId: "DUP-2", title: "Duplicate B" }),
    ]);
    await authorizeFixture(db, fixture, provider);

    const before = await commerceCounts(db);
    const preview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });

    assert.deepEqual(
      {
        status: preview.status,
        remote: preview.remoteItemCount,
        ready: preview.readyCount,
        review: preview.needsReviewCount,
        conflict: preview.conflictCount,
        rejected: preview.rejectedCount,
      },
      { status: "preview", remote: 4, ready: 1, review: 1, conflict: 1, rejected: 1 },
    );
    assert.deepEqual(await commerceCounts(db), before);
    assert.equal(provider.listCalls[0]?.accessToken, metaAccessToken);

    const previewAudit = await db.queryOne<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_logs WHERE entity_type = 'seller_catalog_import' AND entity_id = $1 AND action = 'seller.catalog_import_previewed'",
      [preview.id],
    );
    assert.match(previewAudit?.after_snapshot ?? "", /"publishedProductsCreated":0/);
    assert.match(previewAudit?.after_snapshot ?? "", /"stockMutations":0/);

    await assert.rejects(
      confirmSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        importId: preview.id,
        previewDigest: "stale-preview-digest",
      }),
      /preview changed/i,
    );
    assert.deepEqual(await commerceCounts(db), before);

    const completed = await confirmSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      importId: preview.id,
      previewDigest: preview.previewDigest,
    });
    const replay = await confirmSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      importId: preview.id,
      previewDigest: preview.previewDigest,
    });

    assert.equal(completed.status, "completed");
    assert.equal(completed.importedCount, 2);
    assert.equal(replay.importedCount, 2);
    assert.deepEqual(await commerceCounts(db), {
      products: before.products + 2,
      publishedProducts: before.publishedProducts,
      variants: before.variants + 2,
      inventoryLedgerEntries: before.inventoryLedgerEntries + 2,
    });
    assert.deepEqual(
      await db.query<{ status: string; quantity_available: number }>(
        `SELECT product.status, variant.quantity_available
           FROM products product
           INNER JOIN product_variants variant ON variant.product_id = product.id
          WHERE product.store_id = $1
          ORDER BY product.title`,
        [fixture.storeId],
      ),
      [
        { status: "draft", quantity_available: 0 },
        { status: "draft", quantity_available: 4 },
      ],
    );

    const nextPreview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });
    assert.equal(nextPreview.conflictCount, 3);
    assert.equal(nextPreview.rejectedCount, 1);
    assert.equal(nextPreview.readyCount, 0);
    assert.equal(nextPreview.needsReviewCount, 0);
  });
});

test("seller catalog import is owner/store isolated and a cancelled preview cannot execute", async () => {
  await withFixture(async (db, fixture) => {
    const otherOwner = await createUser(db, {
      phoneNumber: uniquePhone(),
      roles: ["merchant_owner"],
    });
    const otherMerchant = await createMerchant(db, {
      ownerUserId: otherOwner.id,
      businessName: "Other Merchant",
      category: "fashion",
      whatsappNumber: otherOwner.phoneNumber,
      status: "active",
    });
    const otherStore = await createStore(db, {
      merchantId: otherMerchant.id,
      name: "Other Shop",
      slug: `other-${crypto.randomUUID()}`,
      status: "active",
    });
    const provider = mockProvider([remoteItem({ id: "ready-1", retailerId: "READY-1", title: "Leather Loafer" })]);

    await assert.rejects(
      authorizeSellerCatalogConnection(db, {
        actorUserId: otherOwner.id,
        merchantId: fixture.merchantId,
        authorizationCode: "embedded-signup-code",
        businessId: "business-1",
        whatsappBusinessAccountId: "waba-1",
        encryptionSecret,
        provider,
      }),
      /only the merchant owner/i,
    );
    await authorizeFixture(db, fixture, provider);
    await assert.rejects(
      previewSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        merchantId: fixture.merchantId,
        storeId: otherStore.id,
        catalogId: "catalog-1",
        defaultCategory: "fashion",
        encryptionSecret,
        provider,
      }),
      /does not belong to this merchant/i,
    );

    const preview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });
    await assert.rejects(
      sellerCatalogConnectionForMerchant(db, fixture.merchantId, otherOwner.id),
      /only the merchant owner/i,
    );
    await assert.rejects(
      confirmSellerCatalogImport(db, {
        actorUserId: otherOwner.id,
        importId: preview.id,
        previewDigest: preview.previewDigest,
      }),
      /not found for this seller/i,
    );

    const cancelled = await cancelSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      importId: preview.id,
    });
    assert.equal(cancelled.status, "cancelled");
    await assert.rejects(
      confirmSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        importId: preview.id,
        previewDigest: preview.previewDigest,
      }),
      /only a current catalog preview/i,
    );
    assert.equal((await commerceCounts(db)).products, 0);
  });
});

test("reconnecting serializes against confirmation so an older preview cannot import", async () => {
  await withFixture(async (db, fixture) => {
    const provider = mockProvider([
      remoteItem({ id: "ready-before-reconnect", retailerId: "READY-BEFORE", title: "Old Catalog Product" }),
    ]);
    await authorizeFixture(db, fixture, provider);
    const preview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });

    let markAuthorizationStarted!: () => void;
    let releaseAuthorization!: () => void;
    const authorizationStarted = new Promise<void>((resolve) => { markAuthorizationStarted = resolve; });
    const authorizationRelease = new Promise<void>((resolve) => { releaseAuthorization = resolve; });
    const reconnectProvider: SellerCatalogImportProvider = {
      name: "mock",
      async authorize(input) {
        markAuthorizationStarted();
        await authorizationRelease;
        return {
          accessToken: "replacement-meta-token",
          businessId: input.businessId,
          businessName: "Replacement Meta Business",
          whatsappBusinessAccountId: input.whatsappBusinessAccountId,
          catalogs: [{ id: "catalog-2", name: "Replacement Catalog" }],
        };
      },
      async listItems() {
        return [];
      },
      async revokeAccess() {},
    };

    const reconnect = authorizeSellerCatalogConnection(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      authorizationCode: "replacement-embedded-code",
      businessId: "business-2",
      whatsappBusinessAccountId: "waba-2",
      encryptionSecret,
      provider: reconnectProvider,
    });
    await authorizationStarted;
    const staleConfirmation = assert.rejects(
      confirmSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        importId: preview.id,
        previewDigest: preview.previewDigest,
      }),
      /only a current catalog preview/i,
    );

    releaseAuthorization();
    const connection = await reconnect;
    await staleConfirmation;

    assert.equal(connection.businessId, "business-2");
    assert.equal(connection.status, "catalog_selection_required");
    assert.equal((await getSellerCatalogImport(db, preview.id, fixture.ownerId)).status, "cancelled");
    assert.equal((await commerceCounts(db)).products, 0);
  });
});

test("seller catalog disconnect revokes Meta access, purges the token, and cancels open previews", async () => {
  await withFixture(async (db, fixture) => {
    const provider = mockProvider([
      remoteItem({ id: "ready-before-disconnect", retailerId: "READY-DISCONNECT", title: "Disconnect Product" }),
    ]);
    await authorizeFixture(db, fixture, provider);
    const preview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });

    const revoked = await revokeSellerCatalogConnection(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      encryptionSecret,
      provider,
    });
    const replay = await revokeSellerCatalogConnection(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      encryptionSecret,
      provider,
    });

    assert.equal(revoked.status, "revoked");
    assert.equal(replay.status, "revoked");
    assert.deepEqual(revoked.availableCatalogs, []);
    assert.equal(revoked.whatsappBusinessAccountId, undefined);
    assert.equal(provider.revokeCalls.length, 1);
    assert.equal(provider.revokeCalls[0], metaAccessToken);
    assert.equal((await getSellerCatalogImport(db, preview.id, fixture.ownerId)).status, "cancelled");
    assert.deepEqual(
      await db.queryOne<{ access_token_encrypted: string | null; access_token_hash: string | null }>(
        "SELECT access_token_encrypted, access_token_hash FROM seller_catalog_connections WHERE merchant_id = $1",
        [fixture.merchantId],
      ),
      { access_token_encrypted: null, access_token_hash: null },
    );
    await assert.rejects(
      confirmSellerCatalogImport(db, {
        actorUserId: fixture.ownerId,
        importId: preview.id,
        previewDigest: preview.previewDigest,
      }),
      /only a current catalog preview/i,
    );
    const audit = await db.queryOne<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_logs WHERE action = 'seller.catalog_connection_revoked' AND entity_id = $1",
      [revoked.id],
    );
    assert.match(audit?.after_snapshot ?? "", /"tokenPurged":true/);
    assert.equal((audit?.after_snapshot ?? "").includes(metaAccessToken), false);
  });
});

test("seller catalog disconnect preserves the current connection when Meta does not confirm revocation", async () => {
  await withFixture(async (db, fixture) => {
    const provider = mockProvider([
      remoteItem({ id: "ready-before-failed-disconnect", retailerId: "READY-FAILED", title: "Retained Product" }),
    ]);
    provider.revokeAccess = async () => {
      throw new Error("Meta revocation unavailable.");
    };
    await authorizeFixture(db, fixture, provider);
    const preview = await previewSellerCatalogImport(db, {
      actorUserId: fixture.ownerId,
      merchantId: fixture.merchantId,
      storeId: fixture.storeId,
      catalogId: "catalog-1",
      defaultCategory: "fashion",
      encryptionSecret,
      provider,
    });

    await assert.rejects(
      revokeSellerCatalogConnection(db, {
        actorUserId: fixture.ownerId,
        merchantId: fixture.merchantId,
        encryptionSecret,
        provider,
      }),
      /revocation unavailable/i,
    );

    const connection = await db.queryOne<{
      access_token_encrypted: string | null;
      access_token_hash: string | null;
      status: string;
    }>(
      "SELECT access_token_encrypted, access_token_hash, status FROM seller_catalog_connections WHERE merchant_id = $1",
      [fixture.merchantId],
    );
    assert.equal(connection?.status, "preview_ready");
    assert.ok(connection?.access_token_encrypted);
    assert.ok(connection?.access_token_hash);
    assert.equal((await getSellerCatalogImport(db, preview.id, fixture.ownerId)).status, "preview");
  });
});

type Fixture = {
  ownerId: string;
  merchantId: string;
  storeId: string;
};

async function withFixture(run: (db: AppDatabase, fixture: Fixture) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const owner = await createUser(db, {
      phoneNumber: uniquePhone(),
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Abeni Bags",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Abeni Bags",
      slug: `abeni-${crypto.randomUUID()}`,
      status: "active",
    });
    await run(db, { ownerId: owner.id, merchantId: merchant.id, storeId: store.id });
  } finally {
    await db.close();
  }
}

function mockProvider(items: SellerRemoteCatalogItem[]): SellerCatalogImportProvider & {
  listCalls: Array<{ accessToken: string; catalogId: string }>;
  revokeCalls: string[];
} {
  const listCalls: Array<{ accessToken: string; catalogId: string }> = [];
  const revokeCalls: string[] = [];
  return {
    name: "mock",
    listCalls,
    revokeCalls,
    async authorize(input) {
      assert.equal(input.authorizationCode, "embedded-signup-code");
      return {
        accessToken: metaAccessToken,
        businessId: input.businessId,
        businessName: "Abeni Meta Business",
        whatsappBusinessAccountId: input.whatsappBusinessAccountId,
        catalogs: [{ id: "catalog-1", name: "Abeni Meta Catalog", productCount: items.length }],
      };
    },
    async listItems(input) {
      listCalls.push(input);
      return structuredClone(items);
    },
    async revokeAccess(input) {
      revokeCalls.push(input.accessToken);
    },
  };
}

async function authorizeFixture(
  db: AppDatabase,
  fixture: Fixture,
  provider: SellerCatalogImportProvider,
): Promise<void> {
  await authorizeSellerCatalogConnection(db, {
    actorUserId: fixture.ownerId,
    merchantId: fixture.merchantId,
    authorizationCode: "embedded-signup-code",
    businessId: "business-1",
    whatsappBusinessAccountId: "waba-1",
    encryptionSecret,
    provider,
  });
}

function remoteItem(overrides: Partial<SellerRemoteCatalogItem>): SellerRemoteCatalogItem {
  return {
    id: "remote-1",
    retailerId: "REMOTE-1",
    title: "Product",
    description: "Product description",
    category: "fashion",
    imageUrl: "https://example.com/product.jpg",
    priceMinor: 3_800_000,
    currency: "NGN",
    inventory: 4,
    availability: "in stock",
    variantName: "Default",
    ...overrides,
  };
}

async function commerceCounts(db: AppDatabase): Promise<{
  products: number;
  publishedProducts: number;
  variants: number;
  inventoryLedgerEntries: number;
}> {
  const row = await db.queryOne<{
    products: number;
    published_products: number;
    variants: number;
    inventory_ledger_entries: number;
  }>(
    `SELECT
      (SELECT COUNT(*) FROM products) AS products,
      (SELECT COUNT(*) FROM products WHERE status = 'published') AS published_products,
      (SELECT COUNT(*) FROM product_variants) AS variants,
      (SELECT COUNT(*) FROM inventory_ledger) AS inventory_ledger_entries`,
  );
  return {
    products: Number(row?.products ?? 0),
    publishedProducts: Number(row?.published_products ?? 0),
    variants: Number(row?.variants ?? 0),
    inventoryLedgerEntries: Number(row?.inventory_ledger_entries ?? 0),
  };
}

function uniquePhone(): string {
  return `+2348${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, "0")}`;
}
