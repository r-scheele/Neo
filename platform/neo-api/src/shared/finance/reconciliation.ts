import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "../audit";
import { getUser } from "../../commerce/commerce";
import type { AppDatabase } from "../db";
import type { Currency } from "../domain";

export type FinancialReconciliationPeriodStatus = "balanced" | "divergent";
export type FinancialReconciliationCaseStatus = "open" | "acknowledged" | "resolved";

type PeriodRow = {
  id: string; environment: string; provider: string; currency: Currency; period_start: string; period_end: string;
  provider_opening_balance: number; provider_movement_total: number; provider_closing_balance: number;
  internal_opening_balance: number; internal_movement_total: number; internal_closing_balance: number;
  provider_equation_difference: number; opening_difference: number; movement_difference: number; closing_difference: number;
  status: FinancialReconciliationPeriodStatus; provider_reference: string; evidence_json: string;
  initiated_by_type: AuditActor["actorType"]; initiated_by_id: string; created_at: string;
};

type CaseRow = {
  id: string; case_type: "provider_ledger_divergence"; environment: string; provider: string; currency: Currency;
  opened_period_id: string; latest_period_id: string; recovery_period_id: string | null; severity: "warning" | "critical";
  status: FinancialReconciliationCaseStatus; owner_admin_id: string; occurrence_count: number; summary: string;
  acknowledgement_note: string | null; resolution_note: string | null; acknowledged_at: string | null;
  resolved_at: string | null; created_at: string; updated_at: string;
};

type CaseEventRow = {
  id: string; financial_reconciliation_case_id: string; period_id: string | null;
  event_type: "opened" | "divergence_observed" | "acknowledged" | "resolved";
  actor_type: AuditActor["actorType"]; actor_id: string; note: string; details_json: string; created_at: string;
};

export type FinancialReconciliationPeriod = {
  id: string; environment: string; provider: string; currency: Currency; periodStart: string; periodEnd: string;
  providerOpeningBalance: number; providerMovementTotal: number; providerClosingBalance: number;
  internalOpeningBalance: number; internalMovementTotal: number; internalClosingBalance: number;
  providerEquationDifference: number; openingDifference: number; movementDifference: number; closingDifference: number;
  status: FinancialReconciliationPeriodStatus; providerReference: string; evidence: unknown;
  initiatedBy: AuditActor; createdAt: string;
};

export type FinancialReconciliationCase = {
  id: string; caseType: "provider_ledger_divergence"; environment: string; provider: string; currency: Currency;
  openedPeriodId: string; latestPeriodId: string; recoveryPeriodId?: string; severity: "warning" | "critical";
  status: FinancialReconciliationCaseStatus; ownerAdminId: string; occurrenceCount: number; summary: string;
  acknowledgementNote?: string; resolutionNote?: string; acknowledgedAt?: string; resolvedAt?: string;
  createdAt: string; updatedAt: string;
};

export type FinancialReconciliationCaseEvent = {
  id: string; caseId: string; periodId?: string; eventType: "opened" | "divergence_observed" | "acknowledged" | "resolved";
  actor: AuditActor; note: string; details: unknown; createdAt: string;
};

export async function reconcileFinancialPeriod(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    environment: string;
    provider: string;
    currency: Currency;
    periodStart: string;
    periodEnd: string;
    providerOpeningBalance: number;
    providerMovementTotal: number;
    providerClosingBalance: number;
    providerReference: string;
    operationsOwnerId: string;
    evidence: unknown;
  },
): Promise<FinancialReconciliationPeriod> {
  const normalized = {
    ...input,
    environment: requiredIdentifier(input.environment, "Reconciliation environment", 80),
    provider: requiredIdentifier(input.provider, "Reconciliation provider", 80),
    periodStart: validTimestamp(input.periodStart, "Reconciliation period start"),
    periodEnd: validTimestamp(input.periodEnd, "Reconciliation period end"),
    providerReference: requiredText(input.providerReference, "Provider balance reference", 180),
    providerOpeningBalance: nonNegativeMinorUnits(input.providerOpeningBalance, "Provider opening balance"),
    providerMovementTotal: signedMinorUnits(input.providerMovementTotal, "Provider movement total"),
    providerClosingBalance: nonNegativeMinorUnits(input.providerClosingBalance, "Provider closing balance"),
  };
  if (normalized.periodStart >= normalized.periodEnd) throw new Error("Reconciliation period end must be after its start.");
  await assertOperationsOwner(db, input.operationsOwnerId);
  const lockKey = `financial-reconciliation:${normalized.environment}:${normalized.provider}:${input.currency}`;
  return await db.withAdvisoryLock(lockKey, async () => await db.transaction(async (transaction) => {
    const position = await clearingPosition(transaction, input.currency, normalized.periodStart, normalized.periodEnd);
    const providerEquationDifference = normalized.providerOpeningBalance + normalized.providerMovementTotal - normalized.providerClosingBalance;
    const openingDifference = normalized.providerOpeningBalance - position.opening;
    const movementDifference = normalized.providerMovementTotal - position.movement;
    const closingDifference = normalized.providerClosingBalance - position.closing;
    const status: FinancialReconciliationPeriodStatus = [providerEquationDifference, openingDifference, movementDifference, closingDifference].every((value) => value === 0)
      ? "balanced"
      : "divergent";
    const now = new Date().toISOString();
    const id = randomUUID();
    const evidenceJson = canonicalJson(input.evidence);
    const inserted = await transaction.execute(
      `INSERT INTO financial_reconciliation_periods (
        id, environment, provider, currency, period_start, period_end,
        provider_opening_balance, provider_movement_total, provider_closing_balance,
        internal_opening_balance, internal_movement_total, internal_closing_balance,
        provider_equation_difference, opening_difference, movement_difference, closing_difference,
        status, provider_reference, evidence_json, initiated_by_type, initiated_by_id, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
      ON CONFLICT (environment, provider, currency, period_start, period_end) DO NOTHING`,
      [id, normalized.environment, normalized.provider, input.currency, normalized.periodStart, normalized.periodEnd,
        normalized.providerOpeningBalance, normalized.providerMovementTotal, normalized.providerClosingBalance,
        position.opening, position.movement, position.closing, providerEquationDifference, openingDifference,
        movementDifference, closingDifference, status, normalized.providerReference, evidenceJson,
        input.actor.actorType, input.actor.actorId, now],
    );
    if (inserted.changes === 0) {
      const existing = await transaction.queryOne<PeriodRow>(
        `SELECT * FROM financial_reconciliation_periods
         WHERE environment = $1 AND provider = $2 AND currency = $3 AND period_start = $4 AND period_end = $5`,
        [normalized.environment, normalized.provider, input.currency, normalized.periodStart, normalized.periodEnd],
      );
      if (!existing) throw new Error("Financial reconciliation period conflict could not be resolved.");
      assertEquivalentPeriod(existing, { ...normalized, currency: input.currency, evidenceJson, position, providerEquationDifference, openingDifference, movementDifference, closingDifference, status });
      return mapPeriod(existing);
    }

    const period = await getFinancialReconciliationPeriod(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: "financial_reconciliation.period_recorded",
      entityType: "financial_reconciliation_period",
      entityId: period.id,
      before: null,
      after: period,
    });
    if (period.status === "divergent") {
      await recordDivergenceCase(transaction, period, input.operationsOwnerId, input.actor, now);
    }
    return period;
  }));
}

export async function acknowledgeFinancialReconciliationCase(
  db: AppDatabase,
  input: { actor: AuditActor; caseId: string; note: string },
): Promise<FinancialReconciliationCase> {
  const admin = await assertOperationsAdmin(db, input.actor);
  const note = requiredText(input.note, "Reconciliation acknowledgement note", 1_000);
  return await db.withAdvisoryLock(`financial-reconciliation-case:${input.caseId}`, async () => await db.transaction(async (transaction) => {
    const before = await getFinancialReconciliationCase(transaction, input.caseId);
    if (before.status === "resolved") throw new Error("Resolved reconciliation cases cannot be acknowledged.");
    if (before.status === "acknowledged") return before;
    const now = new Date().toISOString();
    await transaction.execute(
      `UPDATE financial_reconciliation_cases
       SET status = 'acknowledged', owner_admin_id = $1, acknowledgement_note = $2, acknowledged_at = $3, updated_at = $4
       WHERE id = $5 AND status = 'open'`,
      [admin.id, note, now, now, before.id],
    );
    const after = await getFinancialReconciliationCase(transaction, before.id);
    await insertCaseEvent(transaction, after.id, after.latestPeriodId, "acknowledged", input.actor, note, { ownerAdminId: admin.id }, now);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "financial_reconciliation_case.acknowledged", entityType: "financial_reconciliation_case", entityId: after.id, before, after });
    return after;
  }));
}

export async function resolveFinancialReconciliationCase(
  db: AppDatabase,
  input: { actor: AuditActor; caseId: string; recoveryPeriodId: string; note: string },
): Promise<FinancialReconciliationCase> {
  const admin = await assertOperationsAdmin(db, input.actor);
  const note = requiredText(input.note, "Reconciliation resolution note", 2_000);
  return await db.withAdvisoryLock(`financial-reconciliation-case:${input.caseId}`, async () => await db.transaction(async (transaction) => {
    const before = await getFinancialReconciliationCase(transaction, input.caseId);
    if (before.status === "resolved") return before;
    if (before.status !== "acknowledged") throw new Error("Financial reconciliation case must be acknowledged before resolution.");
    if (before.ownerAdminId !== admin.id && !admin.roles.includes("super_admin")) throw new Error("Only the assigned operations owner or a super admin can resolve this case.");
    const recovery = await getFinancialReconciliationPeriod(transaction, input.recoveryPeriodId);
    const latest = await getFinancialReconciliationPeriod(transaction, before.latestPeriodId);
    if (recovery.status !== "balanced") throw new Error("Resolution requires a balanced recovery period.");
    if (recovery.environment !== before.environment || recovery.provider !== before.provider || recovery.currency !== before.currency || recovery.periodStart < latest.periodEnd) {
      throw new Error("Balanced recovery period must follow the divergence for the same environment, provider, and currency.");
    }
    const now = new Date().toISOString();
    await transaction.execute(
      `UPDATE financial_reconciliation_cases
       SET status = 'resolved', recovery_period_id = $1, resolution_note = $2, resolved_at = $3, updated_at = $4
       WHERE id = $5 AND status = 'acknowledged'`,
      [recovery.id, note, now, now, before.id],
    );
    await transaction.execute(
      `UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1
       WHERE alert_type = 'provider_ledger_divergence' AND entity_type = 'financial_reconciliation_case' AND entity_id = $2 AND status = 'open'`,
      [now, before.id],
    );
    const after = await getFinancialReconciliationCase(transaction, before.id);
    await insertCaseEvent(transaction, after.id, recovery.id, "resolved", input.actor, note, { recoveryPeriodId: recovery.id }, now);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "financial_reconciliation_case.resolved", entityType: "financial_reconciliation_case", entityId: after.id, before, after: { case: after, recovery } });
    return after;
  }));
}

export async function assertFinancialReconciliationClear(db: AppDatabase, currency: Currency): Promise<void> {
  const open = await db.queryOne<{ id: string }>(
    `SELECT id FROM financial_reconciliation_cases
     WHERE currency = $1 AND severity = 'critical' AND status IN ('open', 'acknowledged')
     ORDER BY created_at ASC, id ASC LIMIT 1`,
    [currency],
  );
  if (open) throw new Error(`Payout execution is blocked by unresolved financial reconciliation divergence ${open.id}.`);
}

export async function financialReconciliationOperationsPage(db: AppDatabase): Promise<{
  periods: FinancialReconciliationPeriod[];
  cases: FinancialReconciliationCase[];
  events: FinancialReconciliationCaseEvent[];
  alerts: Array<Record<string, unknown>>;
}> {
  return {
    periods: (await db.query<PeriodRow>("SELECT * FROM financial_reconciliation_periods ORDER BY period_end DESC, id DESC LIMIT 200")).map(mapPeriod),
    cases: (await db.query<CaseRow>("SELECT * FROM financial_reconciliation_cases ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, updated_at ASC, id ASC LIMIT 200")).map(mapCase),
    events: (await db.query<CaseEventRow>("SELECT * FROM financial_reconciliation_case_events ORDER BY created_at DESC, id DESC LIMIT 400")).map(mapCaseEvent),
    alerts: await db.query<Record<string, unknown>>(
      "SELECT * FROM financial_operations_alerts WHERE alert_type = 'provider_ledger_divergence' AND status = 'open' ORDER BY created_at, id",
    ),
  };
}

export async function getFinancialReconciliationPeriod(db: AppDatabase, id: string): Promise<FinancialReconciliationPeriod> {
  const row = await db.queryOne<PeriodRow>("SELECT * FROM financial_reconciliation_periods WHERE id = $1", [id]);
  if (!row) throw new Error(`Financial reconciliation period not found: ${id}`);
  return mapPeriod(row);
}

export async function getFinancialReconciliationCase(db: AppDatabase, id: string): Promise<FinancialReconciliationCase> {
  const row = await db.queryOne<CaseRow>("SELECT * FROM financial_reconciliation_cases WHERE id = $1", [id]);
  if (!row) throw new Error(`Financial reconciliation case not found: ${id}`);
  return mapCase(row);
}

async function clearingPosition(db: AppDatabase, currency: Currency, periodStart: string, periodEnd: string): Promise<{ opening: number; movement: number; closing: number }> {
  const row = await db.queryOne<{ opening: number; movement: number; closing: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN t.occurred_at < $2 THEN CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS opening,
       COALESCE(SUM(CASE WHEN t.occurred_at >= $2 AND t.occurred_at < $3 THEN CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS movement,
       COALESCE(SUM(CASE WHEN t.occurred_at < $3 THEN CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END ELSE 0 END), 0) AS closing
     FROM financial_journal_entries e
     INNER JOIN financial_accounts a ON a.id = e.account_id
     INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
     WHERE a.owner_type = 'platform' AND a.owner_id = 'neo' AND a.account_code = 'psp_clearing' AND a.currency = $1`,
    [currency, periodStart, periodEnd],
  );
  return { opening: row?.opening ?? 0, movement: row?.movement ?? 0, closing: row?.closing ?? 0 };
}

async function recordDivergenceCase(db: AppDatabase, period: FinancialReconciliationPeriod, ownerAdminId: string, actor: AuditActor, now: string): Promise<void> {
  const existing = await db.queryOne<CaseRow>(
    `SELECT * FROM financial_reconciliation_cases
     WHERE environment = $1 AND provider = $2 AND currency = $3 AND case_type = 'provider_ledger_divergence'
       AND status IN ('open', 'acknowledged') LIMIT 1`,
    [period.environment, period.provider, period.currency],
  );
  const summary = reconciliationSummary(period);
  let before: FinancialReconciliationCase | null = null;
  let after: FinancialReconciliationCase;
  let eventType: "opened" | "divergence_observed";
  if (existing) {
    before = mapCase(existing);
    await db.execute(
      `UPDATE financial_reconciliation_cases
       SET latest_period_id = $1, severity = 'critical', occurrence_count = occurrence_count + 1, summary = $2, updated_at = $3
       WHERE id = $4 AND status IN ('open', 'acknowledged')`,
      [period.id, summary, now, existing.id],
    );
    after = await getFinancialReconciliationCase(db, existing.id);
    eventType = "divergence_observed";
  } else {
    const id = randomUUID();
    await db.execute(
      `INSERT INTO financial_reconciliation_cases (
        id, case_type, environment, provider, currency, opened_period_id, latest_period_id, recovery_period_id,
        severity, status, owner_admin_id, occurrence_count, summary, acknowledgement_note, resolution_note,
        acknowledged_at, resolved_at, created_at, updated_at
      ) VALUES ($1, 'provider_ledger_divergence', $2, $3, $4, $5, $6, NULL, 'critical', 'open', $7, 1, $8, NULL, NULL, NULL, NULL, $9, $10)`,
      [id, period.environment, period.provider, period.currency, period.id, period.id, ownerAdminId, summary, now, now],
    );
    after = await getFinancialReconciliationCase(db, id);
    eventType = "opened";
  }
  await insertCaseEvent(db, after.id, period.id, eventType, actor, summary, {
    providerEquationDifference: period.providerEquationDifference,
    openingDifference: period.openingDifference,
    movementDifference: period.movementDifference,
    closingDifference: period.closingDifference,
  }, now);
  await db.execute(
    `INSERT INTO financial_operations_alerts
     (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at, resolved_at)
     VALUES ($1, 'provider_ledger_divergence', 'financial_reconciliation_case', $2, 'critical', $3, $4, 'open', $5, NULL)
     ON CONFLICT (alert_type, entity_type, entity_id, status) DO NOTHING`,
    [randomUUID(), after.id, summary, canonicalJson({ periodId: period.id, environment: period.environment, provider: period.provider, currency: period.currency }), now],
  );
  await insertAuditLogAsync(db, {
    actor,
    action: eventType === "opened" ? "financial_reconciliation_case.opened" : "financial_reconciliation_case.divergence_observed",
    entityType: "financial_reconciliation_case",
    entityId: after.id,
    before,
    after: { case: after, period },
  });
}

async function insertCaseEvent(db: AppDatabase, caseId: string, periodId: string | undefined, eventType: CaseEventRow["event_type"], actor: AuditActor, note: string, details: unknown, now: string): Promise<void> {
  await db.execute(
    `INSERT INTO financial_reconciliation_case_events
     (id, financial_reconciliation_case_id, period_id, event_type, actor_type, actor_id, note, details_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [randomUUID(), caseId, periodId ?? null, eventType, actor.actorType, actor.actorId, note, canonicalJson(details), now],
  );
}

async function assertOperationsOwner(db: AppDatabase, userId: string): Promise<void> {
  const user = await getUser(db, userId);
  if (!user.roles.some((role) => role === "ops_admin" || role === "super_admin")) throw new Error("Financial reconciliation owner must be an ops admin or super admin.");
}

async function assertOperationsAdmin(db: AppDatabase, actor: AuditActor) {
  if (actor.actorType !== "user" && actor.actorType !== "admin") throw new Error("Ops admin access is required.");
  const user = await getUser(db, actor.actorId);
  if (!user.roles.some((role) => role === "ops_admin" || role === "super_admin")) throw new Error("Ops admin access is required.");
  return user;
}

function assertEquivalentPeriod(row: PeriodRow, expected: {
  environment: string; provider: string; currency: Currency; periodStart: string; periodEnd: string;
  providerOpeningBalance: number; providerMovementTotal: number; providerClosingBalance: number; providerReference: string;
  evidenceJson: string; position: { opening: number; movement: number; closing: number }; providerEquationDifference: number;
  openingDifference: number; movementDifference: number; closingDifference: number; status: FinancialReconciliationPeriodStatus;
}): void {
  const actual = [row.environment, row.provider, row.currency, row.period_start, row.period_end, row.provider_opening_balance,
    row.provider_movement_total, row.provider_closing_balance, row.internal_opening_balance, row.internal_movement_total,
    row.internal_closing_balance, row.provider_equation_difference, row.opening_difference, row.movement_difference,
    row.closing_difference, row.status, row.provider_reference, row.evidence_json];
  const desired = [expected.environment, expected.provider, expected.currency, expected.periodStart, expected.periodEnd,
    expected.providerOpeningBalance, expected.providerMovementTotal, expected.providerClosingBalance, expected.position.opening,
    expected.position.movement, expected.position.closing, expected.providerEquationDifference, expected.openingDifference,
    expected.movementDifference, expected.closingDifference, expected.status, expected.providerReference, expected.evidenceJson];
  if (JSON.stringify(actual) !== JSON.stringify(desired)) throw new Error("Financial reconciliation period was already recorded with different evidence.");
}

function reconciliationSummary(period: FinancialReconciliationPeriod): string {
  return `Critical ${period.currency} provider-to-ledger divergence for ${period.provider}: opening ${period.openingDifference}, movements ${period.movementDifference}, closing ${period.closingDifference}, provider equation ${period.providerEquationDifference}.`;
}

function mapPeriod(row: PeriodRow): FinancialReconciliationPeriod {
  return {
    id: row.id, environment: row.environment, provider: row.provider, currency: row.currency,
    periodStart: row.period_start, periodEnd: row.period_end,
    providerOpeningBalance: row.provider_opening_balance, providerMovementTotal: row.provider_movement_total,
    providerClosingBalance: row.provider_closing_balance, internalOpeningBalance: row.internal_opening_balance,
    internalMovementTotal: row.internal_movement_total, internalClosingBalance: row.internal_closing_balance,
    providerEquationDifference: row.provider_equation_difference, openingDifference: row.opening_difference,
    movementDifference: row.movement_difference, closingDifference: row.closing_difference, status: row.status,
    providerReference: row.provider_reference, evidence: JSON.parse(row.evidence_json),
    initiatedBy: { actorType: row.initiated_by_type, actorId: row.initiated_by_id }, createdAt: row.created_at,
  };
}

function mapCase(row: CaseRow): FinancialReconciliationCase {
  return {
    id: row.id, caseType: row.case_type, environment: row.environment, provider: row.provider, currency: row.currency,
    openedPeriodId: row.opened_period_id, latestPeriodId: row.latest_period_id,
    recoveryPeriodId: row.recovery_period_id ?? undefined, severity: row.severity, status: row.status,
    ownerAdminId: row.owner_admin_id, occurrenceCount: row.occurrence_count, summary: row.summary,
    acknowledgementNote: row.acknowledgement_note ?? undefined, resolutionNote: row.resolution_note ?? undefined,
    acknowledgedAt: row.acknowledged_at ?? undefined, resolvedAt: row.resolved_at ?? undefined,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mapCaseEvent(row: CaseEventRow): FinancialReconciliationCaseEvent {
  return {
    id: row.id, caseId: row.financial_reconciliation_case_id, periodId: row.period_id ?? undefined,
    eventType: row.event_type, actor: { actorType: row.actor_type, actorId: row.actor_id }, note: row.note,
    details: JSON.parse(row.details_json), createdAt: row.created_at,
  };
}

function validTimestamp(value: string, label: string): string {
  const parsed = Date.parse(value);
  if (!value || !Number.isFinite(parsed)) throw new Error(`${label} must be a valid timestamp.`);
  return new Date(parsed).toISOString();
}

function nonNegativeMinorUnits(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer in minor units.`);
  return value;
}

function signedMinorUnits(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be a safe integer in minor units.`);
  return value;
}

function requiredIdentifier(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(normalized)) throw new Error(`${label} is invalid.`);
  return normalized;
}

function requiredText(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(`${label} is required and must be at most ${maxLength} characters.`);
  return normalized;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, sortJson(item)]));
}
