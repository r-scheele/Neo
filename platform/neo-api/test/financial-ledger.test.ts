import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { attributeOrderToAffiliateLink, createAffiliateCampaign, createAffiliateLink } from "../src/commerce/affiliates";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser, getMerchant, getUser } from "../src/commerce/commerce";
import { createCreatorProfile } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  backfillConfirmedPaymentLedger,
  getJournalTransaction,
  postJournalTransaction,
  recipientSettlementBalance,
  reverseJournalTransaction,
} from "../src/shared/finance/ledger";
import { createOrderFromVariant, transitionOrderStatus, type OrderRecord } from "../src/commerce/orders";
import { initiatePayment, processPaymentWebhook, type PaymentRecord } from "../src/shared/payments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { getSellerPayoutsPage } from "../src/entry/web";

test("posts balanced capture allocation and derives payout only from released ledger balance", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    const transactionId = await journalId(db, `payment:${payment.id}:capture-allocation`);
    const capture = await getJournalTransaction(db, transactionId);

    assert.equal(capture.transactionType, "capture_allocation");
    assert.equal(capture.debitTotal, order.total);
    assert.equal(capture.creditTotal, order.total);
    assert.deepEqual(
      capture.entries.map((entry) => [entry.account.accountCode, entry.direction, entry.amount]),
      [
        ["psp_clearing", "debit", 11_500_00],
        ["merchant_payable_held", "credit", 10_000_00],
        ["courier_payable", "credit", 1_000_00],
        ["neo_service_revenue", "credit", 500_00],
      ],
    );

    const pendingLedger = await payoutLedgerForMerchant(db, fixture.merchantId);
    assert.equal(pendingLedger.items[0]?.payout.status, "pending");
    assert.equal(pendingLedger.items[0]?.payout.amount, 0);
    assert.deepEqual(
      await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }),
      { held: 10_000_00, available: 0, total: 10_000_00 },
    );

    await completeOrder(db, order.id);
    const eligibleLedger = await payoutLedgerForMerchant(db, fixture.merchantId);
    assert.equal(eligibleLedger.items[0]?.payout.status, "eligible");
    assert.equal(eligibleLedger.items[0]?.payout.amount, 10_000_00);
    assert.deepEqual(
      await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }),
      { held: 0, available: 10_000_00, total: 10_000_00 },
    );

    const releaseId = await journalId(db, `payment:${payment.id}:payable-release`);
    const release = await getJournalTransaction(db, releaseId);
    assert.equal(release.debitTotal, 10_000_00);
    assert.equal(release.creditTotal, 10_000_00);
    assert.equal((await auditLogsForEntity(db, "financial_journal_transaction", capture.id)).length, 1);
    await assert.rejects(db.execute("UPDATE financial_journal_entries SET amount = 1 WHERE id = $1", [capture.entries[0]?.id]), /immutable/i);
    await assert.rejects(db.execute("DELETE FROM financial_journal_entries WHERE id = $1", [capture.entries[0]?.id]), /immutable/i);
    await assert.rejects(db.execute("UPDATE financial_accounts SET account_code = 'changed' WHERE id = $1", [capture.entries[0]?.account.id]), /immutable/i);
    await assert.rejects(db.execute("DELETE FROM financial_journal_transactions WHERE id = $1", [capture.id]), /immutable/i);
  });
});

test("a repeat payouts view reads every order together and writes nothing", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const merchant = await getMerchant(db, fixture.merchantId);
    const session = { merchant, user: await getUser(db, merchant.ownerUserId) };
    const repeatView = async () => {
      const first = await getSellerPayoutsPage(db, session);
      const before = await moneyRows(db);
      const counted = countStatements(db);
      assert.deepEqual(await getSellerPayoutsPage(counted.db, session), first);
      assert.deepEqual(await moneyRows(db), before);
      return counted.statements();
    };
    await confirmFixturePayment(db, fixture.order);
    const one = await repeatView();
    for (let index = 0; index < 3; index += 1) {
      const { order } = await confirmFixturePayment(db, await createFixtureOrder(db, fixture));
      if (index > 0) await completeOrder(db, order.id);
    }
    assert.equal(await repeatView(), one);
  });
});

test("a payouts view syncs only the order that changed", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const orders = [fixture.order, await createFixtureOrder(db, fixture), await createFixtureOrder(db, fixture)];
    for (const order of orders) {
      await confirmFixturePayment(db, order);
      await completeOrder(db, order.id);
    }
    await payoutLedgerForMerchant(db, fixture.merchantId);
    const changed = orders[1]!.id;
    const changes: Array<[string, string]> = [
      ["wording", "UPDATE payouts SET reason = 'older wording' WHERE order_id = $1"],
      ["amount", "UPDATE payouts SET amount = amount + 1 WHERE order_id = $1"],
      ["missing payout", "DELETE FROM payouts WHERE order_id = $1"],
      ["missing audit row", "DELETE FROM audit_logs WHERE entity_type = 'payout' AND entity_id = (SELECT id FROM payouts WHERE order_id = $1)"],
      ["older policy", "UPDATE audit_logs SET after_snapshot = replace(after_snapshot, 'platform-collected-ngn-v1', 'older') WHERE entity_id = (SELECT id FROM payouts WHERE order_id = $1)"],
      ["return case", `INSERT INTO return_cases (id, order_id, buyer_id, merchant_id, type, status, buyer_claim, evidence_urls_json, created_at, updated_at)
        SELECT 'case-' || id, id, buyer_id, merchant_id, 'damaged', 'closed', 'Broken', '[]', created_at, updated_at FROM orders WHERE id = $1`],
    ];
    for (const [name, sql] of changes) {
      await db.execute(sql, [changed]);
      const counted = countStatements(db);
      const { items } = await payoutLedgerForMerchant(counted.db, fixture.merchantId);
      const locked = new Set(counted.locks().filter((key) => key.startsWith("payout:")));
      assert.deepEqual([...locked], [`payout:merchant:${fixture.merchantId}:${changed}`], name);
      const payout = items.find((item) => item.order.id === changed)!.payout;
      assert.deepEqual([payout.status, payout.amount], name === "return case" ? ["held", 0] : ["eligible", 10_000_00], name);
      const settled = countStatements(db);
      await payoutLedgerForMerchant(settled.db, fixture.merchantId);
      assert.deepEqual(settled.locks(), [], `${name} is settled by one view`);
    }
  });
});

test("a payouts view still rejects damaged settlement records", async () => {
  const journal = "(SELECT id FROM financial_journal_transactions WHERE idempotency_key = 'payment:' || $1 || ':KIND')";
  const capture = journal.replace("KIND", "capture-allocation");
  const release = journal.replace("KIND", "payable-release");
  const damage: Array<[string, RegExp]> = [
    [`UPDATE financial_journal_transactions SET policy_version = 'older' WHERE id = ${capture}`, /different posting/],
    [`UPDATE financial_journal_transactions SET source_id = 'other' WHERE id = ${release}`, /different posting/],
    [`UPDATE financial_journal_entries SET amount = amount + 1 WHERE entry_index = 2 AND journal_transaction_id = ${capture}`, /different posting/],
    [`UPDATE financial_journal_entries SET direction = 'credit' WHERE entry_index = 0 AND journal_transaction_id = ${release}`, /different posting/],
    [`DELETE FROM financial_journal_entries WHERE entry_index = 3 AND journal_transaction_id = ${capture}`, /different posting/],
    [`UPDATE financial_accounts SET normal_side = 'debit' WHERE account_code = 'merchant_payable_held' AND $1 <> ''`, /different posting/],
    [`INSERT INTO settlement_recovery_allocations SELECT 'damage', 'merchant', orders.merchant_id, 'NGN', payments.id, payments.id, 1, 'none', 'now'
      FROM payments INNER JOIN orders ON orders.id = payments.order_id WHERE payments.id = $1`, /does not reconcile/],
    ["UPDATE payments SET amount = amount + 1 WHERE id = $1", /does not match the order total/],
    ["UPDATE payments SET currency = 'USD' WHERE id = $1", /transaction currency/],
    ["UPDATE orders SET currency = 'USD' WHERE id = (SELECT order_id FROM payments WHERE id = $1)", /supports NGN only/],
    ["UPDATE payouts SET currency = 'XXX' WHERE payment_id = $1", /Unsupported currency/],
  ];
  await withLedgerFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    await completeOrder(db, order.id);
    const { items } = await payoutLedgerForMerchant(db, fixture.merchantId);
    for (const [sql, error] of damage) {
      await assert.rejects(db.transaction(async (transaction) => {
        // Turns the immutability triggers off for this transaction only.
        await transaction.execute("SET LOCAL session_replication_role = replica");
        assert.ok((await transaction.execute(sql, [payment.id])).changes > 0, sql);
        await transaction.execute("SET LOCAL session_replication_role = origin");
        await payoutLedgerForMerchant(transaction, fixture.merchantId);
      }), error, sql);
      assert.deepEqual((await payoutLedgerForMerchant(db, fixture.merchantId)).items, items);
    }
  });
});

test("a payouts view notices every reason to sync again", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    await completeOrder(db, order.id);
    await confirmFixturePayment(db, await createFixtureOrder(db, fixture));
    const view = async (sql: string, id: string) => {
      let seen: string[] = [];
      await db.transaction(async (tx) => {
        await tx.execute("SET LOCAL session_replication_role = replica");
        assert.ok((await tx.execute(sql, [id])).changes > 0, sql);
        await tx.execute("SET LOCAL session_replication_role = origin");
        seen = (await payoutLedgerForMerchant(tx, fixture.merchantId)).items.map((item) => `${item.payout.status} ${item.payout.amount}`).sort();
        throw new Error("undo");
      }).catch((error: Error) => { if (error.message !== "undo") throw error; });
      return seen;
    };
    await payoutLedgerForMerchant(db, fixture.merchantId);
    assert.deepEqual(await view("UPDATE merchants SET status = 'suspended' WHERE id = $1", fixture.merchantId), ["held 0", "held 0"]);
    assert.deepEqual(await view("UPDATE payments SET status = 'refunded' WHERE id = $1", payment.id), ["pending 0"]);
    assert.deepEqual(await view(`INSERT INTO payments (id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference, created_at, updated_at)
      SELECT 'newer', order_id, provider, method, 'pending', amount, currency, 'newer', 'newer', '2999-01-01T00:00:00.000Z', updated_at FROM payments WHERE id = $1`, payment.id), ["pending 0"]);
    await assert.rejects(view("UPDATE financial_journal_transactions SET policy_version = 'older' WHERE idempotency_key = 'payment:' || $1 || ':payable-release'", payment.id), /different posting/);
    await assert.rejects(view("INSERT INTO settlement_negative_balances VALUES ('merchant', $1, 'NGN', 500, 'now', 'now')", fixture.merchantId), /no immutable source adjustment/);
  });
});

test("a payouts view still checks the creator's debt on a commission order", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const merchant = await getMerchant(db, fixture.merchantId);
    const actor = { actorType: "user" as const, actorId: merchant.ownerUserId };
    const user = await createUser(db, { phoneNumber: "+2348033333303", roles: ["buyer"] });
    const creator = await createCreatorProfile(db, { actor: { actorType: "user", actorId: user.id }, displayName: "Creator", handle: "ledger-creator", userId: user.id });
    await db.execute("UPDATE creators SET verification_status = 'verified' WHERE id = $1", [creator.id]);
    const campaign = await createAffiliateCampaign(db, {
      actor,
      merchantId: merchant.id,
      title: "Kettles",
      productIds: [fixture.order.items[0]!.productId],
      commissionType: "fixed",
      commissionValue: 1_000_00,
    });
    const link = await createAffiliateLink(db, { actor, campaignId: campaign.id, creatorId: creator.id, code: "ledger-creator" });
    await attributeOrderToAffiliateLink(db, { actor: { actorType: "user", actorId: fixture.buyerId }, affiliateLinkId: link.id, orderId: fixture.order.id, buyerId: fixture.buyerId });
    await confirmFixturePayment(db, fixture.order);
    assert.equal((await payoutLedgerForMerchant(db, merchant.id)).items.length, 1);
    await db.execute("INSERT INTO settlement_negative_balances VALUES ('creator', $1, 'NGN', 500, 'now', 'now')", [creator.id]);
    await assert.rejects(payoutLedgerForMerchant(db, merchant.id), /no immutable source adjustment/);
  });
});

test("deduplicates journal sources, uses one reversal, and rejects changed replay payloads", async () => {
  await withDatabase(async (db) => {
    const input = testJournalInput("event-1", "journal-key-1", 8_000);
    const first = await postJournalTransaction(db, input);
    const duplicate = await postJournalTransaction(db, input);
    assert.equal(duplicate.id, first.id);
    assert.equal((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))[0]?.count, 1);

    const sourceDuplicate = await postJournalTransaction(db, { ...input, idempotencyKey: "journal-key-2" });
    assert.equal(sourceDuplicate.id, first.id);
    await assert.rejects(
      postJournalTransaction(db, { ...input, idempotencyKey: "journal-key-3", entries: testJournalInput("ignored", "ignored", 8_001).entries }),
      /different posting/i,
    );

    const reversalInput = {
      transactionId: first.id,
      sourceType: "finance_correction",
      sourceId: first.id,
      sourceEventId: "correction-1",
      idempotencyKey: "journal-key-1-reversal",
      description: "Reverse test posting.",
      occurredAt: "2026-07-15T03:00:00.000Z",
    };
    const reversal = await reverseJournalTransaction(db, reversalInput);
    assert.equal(reversal.reversalOfTransactionId, first.id);
    assert.deepEqual(reversal.entries.map((entry) => entry.direction), ["credit", "debit"]);
    assert.equal((await reverseJournalTransaction(db, reversalInput)).id, reversal.id);
    await assert.rejects(reverseJournalTransaction(db, { ...reversalInput, idempotencyKey: "second-reversal", sourceEventId: "correction-2" }), /already been reversed/i);
    await assert.rejects(reverseJournalTransaction(db, { ...reversalInput, transactionId: reversal.id }), /cannot itself be reversed/i);
  });
});

test("rejects unbalanced journals and rolls back a failed account write", async () => {
  await withDatabase(async (db) => {
    await assert.rejects(
      postJournalTransaction(db, { ...testJournalInput("unbalanced", "unbalanced", 100), entries: [testJournalInput("x", "x", 100).entries[0]!] }),
      /must balance/i,
    );
    await assert.rejects(
      postJournalTransaction(db, {
        ...testJournalInput("currency-mismatch", "currency-mismatch", 100),
        entries: testJournalInput("x", "x", 100).entries.map((entry, index) => index === 0
          ? { ...entry, account: { ...entry.account, currency: "USD" as const } }
          : entry) as never,
      }),
      /transaction currency/i,
    );
    await assert.rejects(
      postJournalTransaction(db, {
        ...testJournalInput("invalid-owner", "invalid-owner", 100),
        entries: testJournalInput("x", "x", 100).entries.map((entry) => ({
          ...entry,
          account: { ...entry.account, ownerType: "buyer" as never },
        })),
      }),
      /check constraint|constraint failed/i,
    );
    assert.equal((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))[0]?.count, 0);
    assert.equal((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_accounts"))[0]?.count, 0);
  });
});

test("backfills historical confirmed payments once and releases completed orders", async () => {
  await withLedgerFixture(async (db, fixture) => {
    const payment = await initiatePayment(db, { orderId: fixture.order.id, actor: { actorType: "user", actorId: fixture.buyerId } });
    const now = "2026-07-15T03:30:00.000Z";
    await db.execute("UPDATE payments SET status = 'confirmed', confirmed_at = $1, updated_at = $1 WHERE id = $2", [now, payment.id]);
    await db.execute("UPDATE orders SET status = 'paid', payment_id = $1, updated_at = $2 WHERE id = $3", [payment.id, now, fixture.order.id]);
    await completeOrder(db, fixture.order.id);

    assert.equal((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))[0]?.count, 0);
    assert.deepEqual(await backfillConfirmedPaymentLedger(db), { processed: 1, posted: 1 });
    assert.deepEqual(await backfillConfirmedPaymentLedger(db), { processed: 1, posted: 0 });
    assert.equal((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))[0]?.count, 2);

    const payout = (await payoutLedgerForMerchant(db, fixture.merchantId)).items[0]?.payout;
    assert.equal(payout?.status, "eligible");
    assert.equal(payout?.amount, 10_000_00);
  });
});

const postgresUrl = testPostgresDatabaseUrl();
test("serializes duplicate journal posting across two Postgres connections", async () => {
  const schema = `neo_ledger_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  let second: AppDatabase | undefined;
  try {
    await runMigrations(first);
    second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
    const [left, right] = await Promise.all([
      postJournalTransaction(first, testJournalInput("race-event", "race-key", 9_000)),
      postJournalTransaction(second, testJournalInput("race-event", "race-key", 9_000)),
    ]);
    assert.equal(left.id, right.id);
    assert.equal((await first.query<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))[0]?.count, 1);
    assert.equal((await first.query<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'financial_journal_transaction'"))[0]?.count, 1);
  } finally {
    await first.close();
    await second?.close();
  }
});

async function withLedgerFixture(fn: (db: AppDatabase, fixture: { buyerId: string; merchantId: string; order: OrderRecord }) => Promise<void>): Promise<void> {
  await withDatabase(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348011111101", roles: ["buyer"] });
    const owner = await createUser(db, { phoneNumber: "+2348022222202", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ledger Store",
      category: "home",
      whatsappNumber: owner.phoneNumber,
      status: "active",
      verificationStatus: "verified",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Ledger Store", slug: `ledger-${crypto.randomUUID().slice(0, 8)}` });
    const product = await createProduct(db, { storeId: store.id, title: "Ledger Kettle", category: "home", basePrice: 10_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: `LED-${crypto.randomUUID().slice(0, 8)}`, name: "Default", price: 10_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      deliveryFee: 1_000_00,
      serviceFee: 500_00,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await fn(db, { buyerId: buyer.id, merchantId: merchant.id, order });
  });
}

async function createFixtureOrder(db: AppDatabase, fixture: { merchantId: string; order: OrderRecord }): Promise<OrderRecord> {
  return await createOrderFromVariant(db, {
    buyerId: fixture.order.buyerId,
    merchantId: fixture.merchantId,
    storeId: fixture.order.storeId,
    productVariantId: fixture.order.items[0]!.productVariantId,
    quantity: 1,
    actor: { actorType: "user", actorId: fixture.order.buyerId },
  });
}

async function moneyRows(db: AppDatabase) {
  return {
    payouts: await db.query("SELECT * FROM payouts ORDER BY id"),
    journals: await db.query("SELECT id FROM financial_journal_transactions ORDER BY id"),
    audit: await db.query("SELECT id FROM audit_logs ORDER BY id"),
  };
}

function countStatements(target: AppDatabase): { db: AppDatabase; statements: () => number; locks: () => string[] } {
  let statements = 0;
  const locks: string[] = [];
  const db: AppDatabase = {
    dialect: target.dialect,
    query: (sql, params) => { statements += 1; return target.query(sql, params); },
    queryOne: (sql, params) => { statements += 1; return target.queryOne(sql, params); },
    execute: (sql, params) => { statements += 1; return target.execute(sql, params); },
    transaction: (work, options) => target.transaction(() => work(db), options),
    withAdvisoryLock: (key, work) => { locks.push(key); return target.withAdvisoryLock(key, work); },
    close: () => target.close(),
  };
  return { db, statements: () => statements, locks: () => locks };
}

async function confirmFixturePayment(db: AppDatabase, order: OrderRecord): Promise<{ order: OrderRecord; payment: PaymentRecord }> {
  const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: order.buyerId } });
  const result = await processPaymentWebhook(db, {
    payload: {
      eventId: `ledger-confirmed-${payment.id}`,
      providerReference: payment.providerReference,
      status: "confirmed",
      confirmedAt: "2026-07-15T02:00:00.000Z",
    },
  });
  return { order: result.order, payment: result.payment };
}

async function completeOrder(db: AppDatabase, orderId: string): Promise<void> {
  for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
    await transitionOrderStatus(db, orderId, status, { actorType: "system", actorId: "financial-ledger-test" });
  }
}

async function journalId(db: AppDatabase, idempotencyKey: string): Promise<string> {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM financial_journal_transactions WHERE idempotency_key = $1", [idempotencyKey]);
  assert.ok(row);
  return row.id;
}

function testJournalInput(sourceEventId: string, idempotencyKey: string, amount: number) {
  const currency = "NGN" as const;
  return {
    transactionType: "test_posting",
    sourceType: "test_event",
    sourceId: "test-source",
    sourceEventId,
    idempotencyKey,
    policyVersion: "platform-collected-ngn-v1",
    currency,
    description: "Balanced test posting.",
    occurredAt: "2026-07-15T02:30:00.000Z",
    entries: [
      { account: { ownerType: "platform" as const, ownerId: "neo", accountCode: "test_asset", accountClass: "asset" as const, normalSide: "debit" as const, currency }, direction: "debit" as const, amount, memo: "Test asset." },
      { account: { ownerType: "platform" as const, ownerId: "neo", accountCode: "test_liability", accountClass: "liability" as const, normalSide: "credit" as const, currency }, direction: "credit" as const, amount, memo: "Test liability." },
    ],
  };
}

async function withDatabase(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-financial-ledger-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
