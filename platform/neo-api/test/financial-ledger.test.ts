import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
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
