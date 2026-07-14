import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { catalogueSummaryForStore, createProduct, createProductVariant, getProductVariant, publishProduct, publishedCatalogueVariant, sellerCatalogueForStore } from "../src/catalog";
import { addUserRole, createMerchant, createStore, createUser, findUserByPhoneNumber, getMerchant, getStore, getUser, merchantForOwner, storeForMerchant, updateMerchantStatus, updateMerchantVerificationStatus } from "../src/commerce";
import { copySqliteToPostgres } from "../src/database-copy";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { claimNextInboxEvent, completeInboxEvent, receiveInboxEvent } from "../src/durable-queue";
import { createOrderFromVariant, getMerchantOrderByNumber, getOrderByNumber, ordersForMerchant } from "../src/orders";
import { consumeRateLimit } from "../src/rate-limit";

const postgresUrl = process.env.NEO_TEST_POSTGRES_URL;

test("async database contract uses canonical numbered parameters on SQLite", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    await db.execute("CREATE TABLE runtime_probe (id TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    await db.execute("INSERT INTO runtime_probe (id, value) VALUES ($1, $2)", ["probe", 1]);
    await db.transaction(async (transaction) => {
      await transaction.execute("UPDATE runtime_probe SET value = value + $1 WHERE id = $2", [2, "probe"]);
    });
    assert.equal((await db.queryOne<{ value: number }>("SELECT value FROM runtime_probe WHERE id = $1", ["probe"]))?.value, 3);
  } finally {
    await db.close();
  }
});

test("ported commerce, catalogue, order, and merchant audit paths do not use the legacy statement surface", async () => {
  const db = openDatabase(":memory:", { useTestPostgresOverride: false });
  try {
    runMigrations(db);
    const owner = createUser(db, { phoneNumber: "+2348000000101", roles: ["merchant_owner"] });
    const buyer = createUser(db, { phoneNumber: "+2348000000102", roles: ["buyer"] });
    const merchant = createMerchant(db, { ownerUserId: owner.id, businessName: "Async Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = createStore(db, { merchantId: merchant.id, name: "Async Store", slug: `async-${merchant.id}`, status: "active" });
    const product = createProduct(db, { storeId: store.id, title: "Async Product", category: "retail", basePrice: 10_000 });
    const variant = createProductVariant(db, { productId: product.id, sku: `ASYNC-${product.id}`, name: "Default", price: 10_000, initialStock: 2 });
    publishProduct(db, product.id);
    const order = createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const asyncOnly = withoutLegacyStatements(db);

    assert.equal((await storeForMerchant(asyncOnly, merchant.id))?.id, store.id);
    assert.deepEqual(await getStore(asyncOnly, store.id), store);
    assert.equal((await merchantForOwner(asyncOnly, owner.id))?.id, merchant.id);
    assert.equal((await findUserByPhoneNumber(asyncOnly, buyer.phoneNumber))?.id, buyer.id);
    assert.deepEqual(await getUser(asyncOnly, buyer.id), buyer);
    assert.deepEqual(await getMerchant(asyncOnly, merchant.id), merchant);
    assert.deepEqual((await addUserRole(asyncOnly, owner.id, "buyer")).roles, ["merchant_owner", "buyer"]);
    assert.equal((await updateMerchantVerificationStatus(asyncOnly, merchant.id, "pending", { actorType: "admin", actorId: "async-test" })).verificationStatus, "pending");
    assert.equal((await updateMerchantStatus(asyncOnly, merchant.id, "active", { actorType: "admin", actorId: "async-test" })).status, "active");
    assert.equal((await asyncOnly.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = $1 AND entity_id = $2", ["merchant", merchant.id]))?.count, 2);
    assert.equal((await publishedCatalogueVariant(asyncOnly, variant.id))?.variant.id, variant.id);
    assert.equal((await catalogueSummaryForStore(asyncOnly, store.id)).totalProducts, 1);
    assert.equal((await sellerCatalogueForStore(asyncOnly, store.id))[0]?.product.id, product.id);
    assert.equal((await getMerchantOrderByNumber(asyncOnly, merchant.id, order.orderNumber))?.id, order.id);
    assert.equal((await getOrderByNumber(asyncOnly, order.orderNumber))?.id, order.id);
    assert.deepEqual((await ordersForMerchant(asyncOnly, merchant.id)).map((record) => record.id), [order.id]);
  } finally {
    await db.close();
  }
});

test("Postgres serializes conversations, skips locked claims, and shares rate-limit buckets", { skip: !postgresUrl }, async () => {
  const schema = `neo_phase2_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  runMigrations(first);
  const second = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
  try {
    const receivedAt = "2026-07-14T10:00:00.000Z";
    receiveInboxEvent(first, { provider: "meta", eventType: "whatsapp_message", providerEventId: "one", conversationKey: "+2348000000001", occurredAt: receivedAt, payload: { value: 1 }, now: receivedAt });
    receiveInboxEvent(second, { provider: "meta", eventType: "whatsapp_message", providerEventId: "two", conversationKey: "+2348000000001", occurredAt: "2026-07-14T10:00:01.000Z", payload: { value: 2 }, now: receivedAt });
    receiveInboxEvent(second, { provider: "meta", eventType: "whatsapp_message", providerEventId: "three", conversationKey: "+2348000000002", occurredAt: receivedAt, payload: { value: 3 }, now: receivedAt });
    const claimOne = claimNextInboxEvent(first, "worker-one", { now: receivedAt });
    const claimTwo = claimNextInboxEvent(second, "worker-two", { now: receivedAt });
    assert.equal(claimOne?.providerEventId, "one");
    assert.equal(claimTwo?.providerEventId, "three");
    completeInboxEvent(first, claimOne!.id, {}, receivedAt);
    completeInboxEvent(second, claimTwo!.id, {}, receivedAt);
    assert.equal(claimNextInboxEvent(second, "worker-two", { now: receivedAt })?.providerEventId, "two");

    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const locked = first.withAdvisoryLock("same-phone", async () => { order.push("first"); entered(); await gate; });
    await enteredPromise;
    const waiting = second.withAdvisoryLock("same-phone", () => { order.push("second"); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["first"]);
    release();
    await Promise.all([locked, waiting]);
    assert.deepEqual(order, ["first", "second"]);

    let finalAllowed = true;
    for (let index = 0; index < 11; index += 1) {
      const db = index % 2 ? first : second;
      finalAllowed = (await consumeRateLimit(db, "auth:shared-client", { name: "auth", max: 10, windowMs: 60_000 }, new Date(receivedAt))).allowed;
    }
    assert.equal(finalAllowed, false);

    const owner = createUser(first, { phoneNumber: "+2348000000050", roles: ["merchant_owner"] });
    const merchant = createMerchant(first, { ownerUserId: owner.id, businessName: "Concurrency Store", category: "retail", whatsappNumber: owner.phoneNumber });
    const store = createStore(first, { merchantId: merchant.id, name: "Concurrency Store", slug: `concurrency-${merchant.id}`, status: "active" });
    const product = createProduct(first, { storeId: store.id, title: "One Item", category: "retail", basePrice: 10_000 });
    const variant = createProductVariant(first, { productId: product.id, sku: `ONE-${product.id}`, name: "Default", price: 10_000, initialStock: 1 });
    publishProduct(first, product.id);
    const reservationSql = `UPDATE product_variants SET reserved_quantity = reserved_quantity + $1
      WHERE id = $2 AND status = 'active' AND quantity_available - reserved_quantity >= $1`;
    const reservations = await Promise.all([first.execute(reservationSql, [1, variant.id]), second.execute(reservationSql, [1, variant.id])]);
    assert.equal(reservations.reduce((sum, result) => sum + result.changes, 0), 1);
    assert.equal(getProductVariant(first, variant.id).reservedQuantity, 1);
  } finally {
    await first.close();
    await second.close();
  }
});

test("two web and two worker database instances drain an ordered inbox without loss", { skip: !postgresUrl }, async () => {
  const schema = `neo_soak_${crypto.randomUUID().replaceAll("-", "")}`;
  const webOne = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  runMigrations(webOne);
  const webTwo = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  const workerOne = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: false });
  const workerTwo = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
  const databases = [webOne, webTwo, workerOne, workerTwo];
  try {
    const now = "2026-07-14T12:00:00.000Z";
    for (let index = 0; index < 100; index += 1) {
      receiveInboxEvent(index % 2 ? webOne : webTwo, {
        provider: "meta",
        eventType: "whatsapp_message",
        providerEventId: `load-${index}`,
        conversationKey: `phone-${index % 20}`,
        occurredAt: new Date(Date.parse(now) + index).toISOString(),
        payload: { index },
        now,
      });
    }
    let completed = 0;
    for (let iteration = 0; iteration < 100; iteration += 1) {
      for (const [workerId, database] of [["worker-one", workerOne], ["worker-two", workerTwo]] as const) {
        const event = claimNextInboxEvent(database, workerId, { now });
        if (event) { completeInboxEvent(database, event.id, { ok: true }, now); completed += 1; }
      }
      if (completed === 100) break;
    }
    assert.equal(completed, 100);
    assert.equal((await webOne.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events WHERE status = 'completed'"))?.count, 100);
    assert.equal((await webTwo.queryOne<{ count: number }>("SELECT COUNT(DISTINCT provider_event_id) AS count FROM inbox_events"))?.count, 100);
  } finally {
    for (const database of databases) await database.close();
  }
});

test("SQLite to Postgres copy verifies rows, checksums, foreign keys, money, and inventory", { skip: !postgresUrl }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "neo-copy-"));
  const sqliteUrl = `file:${join(directory, "source.sqlite")}`;
  const schema = `neo_copy_${crypto.randomUUID().replaceAll("-", "")}`;
  const source = openDatabase(sqliteUrl, { useTestPostgresOverride: false });
  try {
    runMigrations(source);
    createUser(source, { phoneNumber: "+2348000000099", roles: ["buyer"] });
  } finally {
    await source.close();
  }
  try {
    const dryRun = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl!, postgresSchema: schema });
    assert.equal(dryRun.mode, "dry-run");
    assert.equal(dryRun.sourceForeignKeyViolations, 0);
    const applied = await copySqliteToPostgres({ sqliteUrl, postgresUrl: postgresUrl!, postgresSchema: schema, apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(applied.targetForeignKeyViolations, 0);
    assert.ok(applied.tables.every((table) => table.sourceRows === table.targetRows && table.sourceChecksum === table.targetChecksum));
    const target = openDatabase(postgresUrl!, { schema, dropSchemaOnClose: true });
    try { assert.equal((await target.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1); }
    finally { await target.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function withoutLegacyStatements(db: AppDatabase): AppDatabase {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "prepare" || property === "exec" || property === "legacyTransaction") {
        return () => { throw new Error(`Legacy database method ${String(property)} was called.`); };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
