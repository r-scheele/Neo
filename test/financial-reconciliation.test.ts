import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { createUser } from "../src/commerce";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import {
  acknowledgeFinancialReconciliationCase,
  financialReconciliationOperationsPage,
  reconcileFinancialPeriod,
  resolveFinancialReconciliationCase,
} from "../src/finance/reconciliation";
import { postJournalTransaction } from "../src/finance/ledger";

const PERIOD_START = "2026-07-15T00:00:00.000Z";
const PERIOD_END = "2026-07-16T00:00:00.000Z";

test("records one immutable balanced provider-to-ledger period idempotently", async () => {
  await withDatabase(async (db) => {
    const admin = await createUser(db, { phoneNumber: "+2348011111191", roles: ["ops_admin"] });
    await postClearingMovement(db, 10_000, "2026-07-15T10:00:00.000Z", "balanced-capture");
    const input = {
      actor: { actorType: "system" as const, actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN" as const,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      providerOpeningBalance: 0,
      providerMovementTotal: 10_000,
      providerClosingBalance: 10_000,
      providerReference: "BALANCED-1",
      operationsOwnerId: admin.id,
      evidence: { providerReport: "sha256:balanced" },
    };

    const period = await reconcileFinancialPeriod(db, input);
    const duplicate = await reconcileFinancialPeriod(db, input);

    assert.equal(period.status, "balanced");
    assert.equal(period.id, duplicate.id);
    assert.deepEqual(
      {
        providerOpening: period.providerOpeningBalance,
        providerMovement: period.providerMovementTotal,
        providerClosing: period.providerClosingBalance,
        internalOpening: period.internalOpeningBalance,
        internalMovement: period.internalMovementTotal,
        internalClosing: period.internalClosingBalance,
      },
      { providerOpening: 0, providerMovement: 10_000, providerClosing: 10_000, internalOpening: 0, internalMovement: 10_000, internalClosing: 10_000 },
    );
    assert.equal(period.providerEquationDifference, 0);
    assert.equal(period.movementDifference, 0);
    assert.equal(period.closingDifference, 0);
    assert.equal((await financialReconciliationOperationsPage(db)).cases.length, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_reconciliation_periods"))?.count, 1);
    assert.equal((await auditLogsForEntity(db, "financial_reconciliation_period", period.id)).length, 1);
    await assert.rejects(() => db.execute("UPDATE financial_reconciliation_periods SET status = 'divergent' WHERE id = $1", [period.id]), /immutable/i);
    await assert.rejects(() => db.execute("DELETE FROM financial_reconciliation_periods WHERE id = $1", [period.id]), /immutable/i);
  });
});

test("deduplicates an assigned divergence case and requires balanced recovery evidence to resolve it", async () => {
  await withDatabase(async (db) => {
    const admin = await createUser(db, { phoneNumber: "+2348011111192", roles: ["ops_admin"] });
    const support = await createUser(db, { phoneNumber: "+2348011111193", roles: ["support_admin"] });
    await postClearingMovement(db, 10_000, "2026-07-15T10:00:00.000Z", "divergent-capture");

    const first = await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      providerOpeningBalance: 0,
      providerMovementTotal: 9_999,
      providerClosingBalance: 9_999,
      providerReference: "DIVERGENCE-1",
      operationsOwnerId: admin.id,
      evidence: { providerReport: "sha256:divergent-1" },
    });
    const second = await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN",
      periodStart: PERIOD_END,
      periodEnd: "2026-07-17T00:00:00.000Z",
      providerOpeningBalance: 9_999,
      providerMovementTotal: 0,
      providerClosingBalance: 9_999,
      providerReference: "DIVERGENCE-2",
      operationsOwnerId: admin.id,
      evidence: { providerReport: "sha256:divergent-2" },
    });

    assert.equal(first.status, "divergent");
    assert.equal(first.movementDifference, -1);
    assert.equal(first.closingDifference, -1);
    assert.equal(second.status, "divergent");
    let page = await financialReconciliationOperationsPage(db);
    assert.equal(page.cases.length, 1);
    assert.equal(page.alerts.length, 1);
    assert.equal(page.cases[0]?.status, "open");
    assert.equal(page.cases[0]?.ownerAdminId, admin.id);
    assert.equal(page.cases[0]?.occurrenceCount, 2);
    assert.equal(page.cases[0]?.latestPeriodId, second.id);
    await assert.rejects(
      () => acknowledgeFinancialReconciliationCase(db, { actor: { actorType: "user", actorId: support.id }, caseId: page.cases[0]!.id, note: "Support cannot own a finance case." }),
      /Ops admin access/i,
    );
    const acknowledged = await acknowledgeFinancialReconciliationCase(db, {
      actor: { actorType: "admin", actorId: admin.id },
      caseId: page.cases[0]!.id,
      note: "Investigating the one-minor-unit provider difference.",
    });
    assert.equal(acknowledged.status, "acknowledged");
    await assert.rejects(
      () => resolveFinancialReconciliationCase(db, { actor: { actorType: "admin", actorId: admin.id }, caseId: acknowledged.id, recoveryPeriodId: second.id, note: "Still divergent." }),
      /balanced recovery period/i,
    );

    const recovery = await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN",
      periodStart: "2026-07-17T00:00:00.000Z",
      periodEnd: "2026-07-18T00:00:00.000Z",
      providerOpeningBalance: 10_000,
      providerMovementTotal: 0,
      providerClosingBalance: 10_000,
      providerReference: "RECOVERY-1",
      operationsOwnerId: admin.id,
      evidence: { providerReport: "sha256:recovery" },
    });
    assert.equal(recovery.status, "balanced");
    const resolved = await resolveFinancialReconciliationCase(db, {
      actor: { actorType: "admin", actorId: admin.id },
      caseId: acknowledged.id,
      recoveryPeriodId: recovery.id,
      note: "Provider report was corrected and the subsequent period matches the ledger.",
    });
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.recoveryPeriodId, recovery.id);
    page = await financialReconciliationOperationsPage(db);
    assert.equal(page.alerts.length, 0);
    assert.equal(page.events.filter((event) => event.caseId === resolved.id).length, 4);
    assert.equal((await auditLogsForEntity(db, "financial_reconciliation_case", resolved.id)).length, 4);
    await assert.rejects(() => db.execute("DELETE FROM financial_reconciliation_case_events WHERE financial_reconciliation_case_id = $1", [resolved.id]), /immutable/i);
  });
});

async function postClearingMovement(db: AppDatabase, amount: number, occurredAt: string, key: string): Promise<void> {
  await postJournalTransaction(db, {
    transactionType: "test_capture",
    sourceType: "test_provider_event",
    sourceId: key,
    sourceEventId: key,
    idempotencyKey: key,
    policyVersion: "platform-collected-ngn-v1",
    currency: "NGN",
    description: "Test provider clearing movement.",
    occurredAt,
    entries: [
      { account: { ownerType: "platform", ownerId: "neo", accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit", currency: "NGN" }, direction: "debit", amount, memo: "Provider capture." },
      { account: { ownerType: "platform", ownerId: "neo", accountCode: "test_payable", accountClass: "liability", normalSide: "credit", currency: "NGN" }, direction: "credit", amount, memo: "Test payable." },
    ],
  });
}

async function withDatabase(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-financial-reconciliation-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`, { sqlitePurpose: "isolated-test" });
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
