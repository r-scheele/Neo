import { DURABLE_DISPATCH_COMMAND_TYPES, usesDurableOutboxDispatch } from "../durable-queue";
import { randomUUID } from "node:crypto";

import { getUser } from "../../commerce/commerce";
import type { AppDatabase } from "../db";

export const OPERATIONS_CONVERGENCE_SCANNER_VERSION = "neo-operations-convergence-v2" as const;

export type OperationsConvergenceMode = "shadow" | "blocking";
export type OperationsConvergenceDetector =
  | "aged_command"
  | "missing_callback"
  | "partial_effect"
  | "stale_reservation"
  | "financial_divergence"
  | "catalogue_convergence";
export type OperationsDependentEffect =
  | "payment_initialization"
  | "payment_refund"
  | "logistics_booking"
  | "payout_transfer"
  | "order_fulfilment"
  | "inventory_reservation"
  | "catalogue_import";

export type OperationsEffectScope = {
  scopeType: string;
  scopeId: string;
};

export type OperationsConvergenceThresholds = {
  agedCommandMs: number;
  missingCallbackMs: number;
  staleReservationMs: number;
  catalogueConvergenceMs: number;
};

export type OperationsConvergenceCase = {
  id: string;
  detector: OperationsConvergenceDetector;
  sourceType: string;
  sourceId: string;
  provider?: string;
  severity: "warning" | "critical";
  status: "open" | "acknowledged" | "resolved";
  ownerAdminId: string;
  dependentEffect?: OperationsDependentEffect;
  scopeType?: string;
  scopeId?: string;
  occurrenceCount: number;
  summary: string;
  evidence: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  acknowledgedAt?: string;
  resolvedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type OperationsConvergenceScanResult = {
  id: string;
  idempotencyKey: string;
  scannerVersion: typeof OPERATIONS_CONVERGENCE_SCANNER_VERSION;
  mode: OperationsConvergenceMode;
  ownerAdminId: string;
  thresholds: OperationsConvergenceThresholds;
  findingCount: number;
  openedCount: number;
  observedCount: number;
  resolvedCount: number;
  activeBlockCount: number;
  executedAt: string;
};

type Finding = {
  detector: OperationsConvergenceDetector;
  sourceType: string;
  sourceId: string;
  provider?: string;
  severity: "warning" | "critical";
  summary: string;
  evidence: Record<string, unknown>;
  dependentEffect?: OperationsDependentEffect;
  scopeType?: string;
  scopeId?: string;
};

type ScanRow = {
  id: string;
  idempotency_key: string;
  scanner_version: typeof OPERATIONS_CONVERGENCE_SCANNER_VERSION;
  mode: OperationsConvergenceMode;
  owner_admin_id: string;
  thresholds_json: string;
  finding_count: number;
  opened_count: number;
  observed_count: number;
  resolved_count: number;
  active_block_count: number;
  executed_at: string;
};

type CaseRow = {
  id: string;
  detector: OperationsConvergenceDetector;
  source_type: string;
  source_id: string;
  provider: string | null;
  severity: "warning" | "critical";
  status: "open" | "acknowledged" | "resolved";
  owner_admin_id: string;
  dependent_effect: OperationsDependentEffect | null;
  scope_type: string | null;
  scope_id: string | null;
  occurrence_count: number;
  summary: string;
  evidence_json: string;
  first_seen_at: string;
  last_seen_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
};

type BlockRow = {
  case_id: string;
  effect_type: OperationsDependentEffect;
  scope_type: string;
  scope_id: string;
  status: "active" | "released";
};

const DEFAULT_THRESHOLDS: OperationsConvergenceThresholds = {
  agedCommandMs: 15 * 60 * 1_000,
  missingCallbackMs: 30 * 60 * 1_000,
  staleReservationMs: 24 * 60 * 60 * 1_000,
  catalogueConvergenceMs: 30 * 60 * 1_000,
};

const DETECTORS: readonly OperationsConvergenceDetector[] = [
  "aged_command",
  "missing_callback",
  "partial_effect",
  "stale_reservation",
  "financial_divergence",
  "catalogue_convergence",
];

export async function runOperationsConvergenceScan(
  db: AppDatabase,
  input: {
    idempotencyKey: string;
    ownerAdminId: string;
    mode?: OperationsConvergenceMode;
    thresholds?: Partial<OperationsConvergenceThresholds>;
    now?: string;
  },
): Promise<OperationsConvergenceScanResult> {
  const idempotencyKey = required(input.idempotencyKey, "Operations scan idempotency key", 180);
  const mode = input.mode ?? "shadow";
  const now = validTimestamp(input.now ?? new Date().toISOString(), "Operations scan timestamp");
  const thresholds = normalizeThresholds(input.thresholds);
  await assertOperationsOwner(db, input.ownerAdminId);

  return await db.withAdvisoryLock("operations-convergence-scanner", async () => await db.transaction(async (transaction) => {
    const existingScan = await transaction.queryOne<ScanRow>(
      "SELECT * FROM operations_convergence_scans WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    if (existingScan) {
      assertEquivalentScan(existingScan, {
        mode,
        ownerAdminId: input.ownerAdminId,
        thresholds,
      });
      return mapScan(existingScan);
    }

    // The scan is intentionally read-first: every finding and current case/block
    // state is loaded before the first operational evidence row is written.
    const findings = deduplicateFindings(await detectFindings(transaction, thresholds, now));
    const existingCases = await transaction.query<CaseRow>(
      `SELECT * FROM operations_convergence_cases
       WHERE detector IN (
         'aged_command', 'missing_callback', 'partial_effect', 'stale_reservation',
         'financial_divergence', 'catalogue_convergence'
       )`,
    );
    const existingBlocks = await transaction.query<BlockRow>("SELECT * FROM operations_effect_blocks");
    const plan = planScan(findings, existingCases, existingBlocks, mode);
    const scanId = randomUUID();

    await transaction.execute(
      `INSERT INTO operations_convergence_scans (
        id, idempotency_key, scanner_version, mode, owner_admin_id, thresholds_json,
        finding_count, opened_count, observed_count, resolved_count, active_block_count,
        executed_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [scanId, idempotencyKey, OPERATIONS_CONVERGENCE_SCANNER_VERSION, mode, input.ownerAdminId,
        canonicalJson(thresholds), findings.length, plan.openedCount, plan.observedCount,
        plan.resolvedCount, plan.activeBlockCount, now, now],
    );

    // The first change to a block makes payouts retry later until this commits. So all cases are written before any block.
    const found = plan.findings.map((item) => ({ ...item, caseId: item.existing?.id ?? randomUUID() }));
    await recordFindings(transaction, { scanId, ownerAdminId: input.ownerAdminId, found, now });
    await resolveCases(transaction, { scanId, cases: plan.resolutions.map((item) => item.existing), now });
    for (const item of found) {
      await reconcileEffectBlock(transaction, {
        scanId,
        caseId: item.caseId,
        finding: item.finding,
        existing: item.block,
        shouldBlock: mode === "blocking" && Boolean(item.finding.dependentEffect),
        now,
      });
    }
    for (const item of plan.resolutions) {
      if (item.block?.status === "active") await releaseEffectBlock(transaction, scanId, item.existing.id, item.block, now);
    }

    return {
      id: scanId,
      idempotencyKey,
      scannerVersion: OPERATIONS_CONVERGENCE_SCANNER_VERSION,
      mode,
      ownerAdminId: input.ownerAdminId,
      thresholds,
      findingCount: findings.length,
      openedCount: plan.openedCount,
      observedCount: plan.observedCount,
      resolvedCount: plan.resolvedCount,
      activeBlockCount: plan.activeBlockCount,
      executedAt: now,
    };
  }));
}

export async function operationsConvergenceCases(
  db: AppDatabase,
  options: { status?: OperationsConvergenceCase["status"] } = {},
): Promise<OperationsConvergenceCase[]> {
  const rows = options.status
    ? await db.query<CaseRow>(
      "SELECT * FROM operations_convergence_cases WHERE status = $1 ORDER BY last_seen_at, id",
      [options.status],
    )
    : await db.query<CaseRow>("SELECT * FROM operations_convergence_cases ORDER BY last_seen_at, id");
  return rows.map(mapCase);
}

/** The effect did not start. It can go on when the case is resolved. */
export class OperationalEffectBlockedError extends Error {}

export async function assertOperationalEffectClear(
  db: AppDatabase,
  input: { effectType: OperationsDependentEffect; scopeType: string; scopeId: string },
): Promise<void> {
  const block = await db.queryOne<{ case_id: string }>(
    `SELECT case_id FROM operations_effect_blocks
     WHERE status = 'active' AND effect_type = $1 AND scope_type = $2 AND scope_id = $3
     ORDER BY activated_at, case_id LIMIT 1`,
    [input.effectType, required(input.scopeType, "Effect scope type", 80), required(input.scopeId, "Effect scope ID", 180)],
  );
  if (block) {
    throw new OperationalEffectBlockedError(`The ${input.effectType} effect is temporarily blocked by unresolved operations convergence case ${block.case_id}.`);
  }
}

export async function executeOperationalEffect<T>(
  db: AppDatabase,
  input: {
    effectType: OperationsDependentEffect;
    scopes: readonly OperationsEffectScope[];
  },
  effect: () => Promise<T> | T,
): Promise<T> {
  if (input.scopes.length === 0) throw new Error("Operational effect guard requires at least one exact scope.");
  for (const scope of input.scopes) {
    await assertOperationalEffectClear(db, {
      effectType: input.effectType,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
    });
  }
  return await effect();
}

export async function operationsConvergenceScannerSnapshot(db: AppDatabase, now = new Date()): Promise<{
  scannerVersion: typeof OPERATIONS_CONVERGENCE_SCANNER_VERSION;
  latestScanAt?: string;
  freshness: "never_run" | "fresh" | "stale";
  expectedMaximumAgeMs: number;
  openCaseCount: number;
  activeBlockCount: number;
  registeredDetectors: readonly OperationsConvergenceDetector[];
  remediationGaps: Array<{
    id: "provider_status_polling";
    registered: false;
    reason: string;
  }>;
}> {
  const expectedMaximumAgeMs = 30 * 60 * 1_000;
  const [latest, openCases, activeBlocks] = await Promise.all([
    db.queryOne<{ executed_at: string }>("SELECT executed_at FROM operations_convergence_scans ORDER BY executed_at DESC, id DESC LIMIT 1"),
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_convergence_cases WHERE status IN ('open', 'acknowledged')"),
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_effect_blocks WHERE status = 'active'"),
  ]);
  const latestScanAt = latest?.executed_at;
  return {
    scannerVersion: OPERATIONS_CONVERGENCE_SCANNER_VERSION,
    latestScanAt,
    freshness: !latestScanAt
      ? "never_run"
      : now.getTime() - Date.parse(latestScanAt) <= expectedMaximumAgeMs
        ? "fresh"
        : "stale",
    expectedMaximumAgeMs,
    openCaseCount: Number(openCases?.count ?? 0),
    activeBlockCount: Number(activeBlocks?.count ?? 0),
    registeredDetectors: DETECTORS,
    remediationGaps: [
      {
        id: "provider_status_polling",
        registered: false,
        reason: "The scanner detects aged reconciliation state and blocks dependent effects, but provider-specific status reads remain an explicit operator remediation.",
      },
    ],
  };
}

/** A refund that ended has its result, also when it failed. How its command ended says nothing more, and staff may repeat the refund. */
const NOT_AN_ENDED_REFUND = `NOT (command_type = 'payment_refund' AND EXISTS (SELECT 1 FROM payment_adjustment_attempts refund
         WHERE refund.outbox_command_id = outbox_commands.id AND refund.status IN ('succeeded', 'failed', 'cancelled')))`;

async function detectFindings(
  db: AppDatabase,
  thresholds: OperationsConvergenceThresholds,
  now: string,
): Promise<Finding[]> {
  const agedCommandCutoff = cutoff(now, thresholds.agedCommandMs);
  const callbackCutoff = cutoff(now, thresholds.missingCallbackMs);
  const reservationCutoff = cutoff(now, thresholds.staleReservationMs);
  const catalogueCutoff = cutoff(now, thresholds.catalogueConvergenceMs);
  const findings: Finding[] = [];

  const agedCommands = await db.query<{
    id: string; command_type: string; aggregate_type: string; aggregate_id: string; provider: string;
    status: string; attempts: number; max_attempts: number; created_at: string; updated_at: string; lease_expires_at: string | null;
  }>(
    `SELECT id, command_type, aggregate_type, aggregate_id, provider, status, attempts, max_attempts,
            created_at, updated_at, lease_expires_at
     FROM outbox_commands
     WHERE (
       (
       status IN ('pending', 'retry') AND updated_at <= $1
     ) OR (
       status = 'processing' AND updated_at <= $2 AND (lease_expires_at IS NULL OR lease_expires_at <= $3)
     ) OR (
       status = 'dead_letter' AND updated_at <= $1
     )) AND (NOT (command_type = ANY($4::text[])) OR
       (privacy_erased_at IS NULL AND error_type IS DISTINCT FROM 'ProviderOutcomeClosedUnknown'))
       AND ${NOT_AN_ENDED_REFUND}
     ORDER BY updated_at, id
     LIMIT 500`,
    [agedCommandCutoff, agedCommandCutoff, now, DURABLE_DISPATCH_COMMAND_TYPES],
  );
  for (const row of agedCommands) {
    const dependency = commandDependency(row.command_type, row.aggregate_type, row.aggregate_id);
    findings.push({
      detector: "aged_command",
      sourceType: "outbox_command",
      sourceId: row.id,
      provider: usesDurableOutboxDispatch({ commandType: row.command_type }) ? undefined : row.provider,
      severity: dependency ? "critical" : "warning",
      summary: `Provider command ${row.id} is aged in ${row.status}.`,
      evidence: {
        commandType: row.command_type,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        updatedAt: row.updated_at,
        leaseExpired: row.status === "processing",
      },
      ...dependency,
    });
  }

  // Every wait for a lock renews the command's updated_at, so the check above never reports a payout that keeps waiting.
  // It sets no effect block: a block would fail the payout, which can still be sent once the lock is free.
  // It has no LIMIT: the scan closes the case of any payout left out. Each owner has at most one queued payout per currency.
  const waitingPayouts = await db.query<{ command_id: string; status: string; provider: string; payout_id: string; created_at: string }>(
    `SELECT command.id AS command_id, command.status, attempt.provider, attempt.payout_id, attempt.created_at
     FROM payout_transfer_attempts attempt JOIN outbox_commands command ON command.id = attempt.outbox_command_id
     WHERE attempt.status = 'queued' AND attempt.created_at <= $1
     ORDER BY attempt.created_at, attempt.id`,
    [agedCommandCutoff],
  );
  for (const row of waitingPayouts) {
    findings.push({
      detector: "aged_command",
      sourceType: "outbox_command",
      sourceId: row.command_id,
      provider: row.provider,
      severity: "critical",
      summary: `Payout ${row.payout_id} is still waiting to be sent.`,
      evidence: { commandType: "payout_transfer", status: row.status, payoutId: row.payout_id, queuedAt: row.created_at },
    });
  }

  const reconcilingCommands = await db.query<{
    id: string; command_type: string; aggregate_type: string; aggregate_id: string; provider: string;
    status: string; reconciliation_status: string; updated_at: string;
  }>(
    `SELECT id, command_type, aggregate_type, aggregate_id, provider, status, reconciliation_status, updated_at
     FROM outbox_commands
     WHERE status = 'reconciling'
       AND (updated_at <= $1 OR (command_type = ANY($2::text[]) AND error_type = 'LateProviderReferenceConflict'))
       AND (NOT (command_type = ANY($2::text[])) OR privacy_erased_at IS NULL)
       AND ${NOT_AN_ENDED_REFUND}
     ORDER BY updated_at, id
     LIMIT 500`,
    [callbackCutoff, DURABLE_DISPATCH_COMMAND_TYPES],
  );
  for (const row of reconcilingCommands) {
    findings.push({
      detector: "missing_callback",
      sourceType: "outbox_command",
      sourceId: row.id,
      provider: usesDurableOutboxDispatch({ commandType: row.command_type }) ? undefined : row.provider,
      severity: "critical",
      summary: `Provider command ${row.id} has not converged from reconciliation.`,
      evidence: {
        commandType: row.command_type,
        status: row.status,
        reconciliationStatus: row.reconciliation_status,
        updatedAt: row.updated_at,
      },
      ...commandDependency(row.command_type, row.aggregate_type, row.aggregate_id),
    });
  }

  const duplicateProviderEvents = await db.query<{
    provider: string; event_type: string; payload_hash: string; event_count: number; first_seen_at: string; last_seen_at: string;
  }>(
    `SELECT provider, event_type, payload_hash, COUNT(*) AS event_count,
            MIN(created_at) AS first_seen_at, MAX(created_at) AS last_seen_at
     FROM inbox_events
     WHERE event_type IN ('payment_callback', 'payment_adjustment_callback', 'logistics_callback', 'payout_callback')
     GROUP BY provider, event_type, payload_hash
     HAVING COUNT(*) > 1
     ORDER BY MIN(created_at), provider, event_type, payload_hash
     LIMIT 500`,
  );
  for (const row of duplicateProviderEvents) {
    findings.push({
      detector: "partial_effect",
      sourceType: "provider_event_duplicate",
      sourceId: `${row.provider}:${row.event_type}:${row.payload_hash}`,
      provider: row.provider,
      severity: "warning",
      summary: `Provider emitted ${row.event_count} identical ${row.event_type} envelopes under different event IDs.`,
      evidence: {
        eventType: row.event_type,
        eventCount: Number(row.event_count),
        payloadHash: row.payload_hash,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
      },
    });
  }

  const payoutAttempts = await db.query<{
    id: string; payout_id: string; provider: string; status: string; updated_at: string;
  }>(
    `SELECT id, payout_id, provider, status, updated_at FROM payout_transfer_attempts
     WHERE status IN ('processing', 'reconciling') AND updated_at <= $1
     ORDER BY updated_at, id LIMIT 500`,
    [callbackCutoff],
  );
  for (const row of payoutAttempts) {
    findings.push({
      detector: "missing_callback",
      sourceType: "payout_transfer_attempt",
      sourceId: row.id,
      provider: row.provider,
      severity: "critical",
      summary: `Payout transfer attempt ${row.id} has no terminal provider evidence.`,
      evidence: { status: row.status, updatedAt: row.updated_at },
      dependentEffect: "payout_transfer",
      scopeType: "payout",
      scopeId: row.payout_id,
    });
  }

  // Every correct change ends the attempt and the payout together, so this needs no waiting period.
  const abandonedPayouts = await db.query<{ id: string; updated_at: string; attempts: number }>(
    `SELECT payout.id, payout.updated_at,
            (SELECT COUNT(*) FROM payout_transfer_attempts attempt WHERE attempt.payout_id = payout.id) AS attempts
     FROM payouts payout
     WHERE payout.status = 'processing' AND NOT EXISTS (
       SELECT 1 FROM payout_transfer_attempts attempt
       WHERE attempt.payout_id = payout.id AND attempt.status IN ('queued', 'processing', 'reconciling'))
     ORDER BY payout.updated_at, payout.id LIMIT 500`,
  );
  for (const row of abandonedPayouts) {
    findings.push({
      detector: "partial_effect",
      sourceType: "payout",
      sourceId: row.id,
      severity: "critical",
      summary: `Payout ${row.id} is processing with no active transfer attempt.`,
      evidence: { attempts: Number(row.attempts), updatedAt: row.updated_at },
      dependentEffect: "payout_transfer",
      scopeType: "payout",
      scopeId: row.id,
    });
  }

  const adjustmentAttempts = await db.query<{
    id: string; order_id: string; provider: string; status: string; adjustment_type: string; updated_at: string;
  }>(
    `SELECT id, order_id, provider, status, adjustment_type, updated_at FROM payment_adjustment_attempts
     WHERE status IN ('processing', 'reconciling') AND updated_at <= $1
     ORDER BY updated_at, id LIMIT 500`,
    [callbackCutoff],
  );
  for (const row of adjustmentAttempts) {
    findings.push({
      detector: "missing_callback",
      sourceType: "payment_adjustment_attempt",
      sourceId: row.id,
      provider: row.provider,
      severity: "critical",
      summary: `Payment adjustment ${row.id} has no terminal provider evidence.`,
      evidence: { status: row.status, adjustmentType: row.adjustment_type, updatedAt: row.updated_at },
      dependentEffect: "payment_refund",
      scopeType: "order",
      scopeId: row.order_id,
    });
  }

  const capturedUnpaid = await db.query<{
    payment_id: string; order_id: string; provider: string; payment_status: string; order_status: string; updated_at: string;
  }>(
    `SELECT payment.id AS payment_id, order_record.id AS order_id, payment.provider,
            payment.status AS payment_status, order_record.status AS order_status, payment.updated_at
     FROM payments payment
     INNER JOIN orders order_record ON order_record.id = payment.order_id
     WHERE payment.status IN ('confirmed', 'partially_refunded', 'refunded')
       AND order_record.status IN ('awaiting_payment', 'payment_pending')
     ORDER BY payment.updated_at, payment.id LIMIT 500`,
  );
  for (const row of capturedUnpaid) {
    findings.push({
      detector: "partial_effect",
      sourceType: "payment",
      sourceId: row.payment_id,
      provider: row.provider,
      severity: "critical",
      summary: `Captured payment ${row.payment_id} is not reflected on order ${row.order_id}.`,
      evidence: { paymentStatus: row.payment_status, orderStatus: row.order_status, updatedAt: row.updated_at },
      dependentEffect: "order_fulfilment",
      scopeType: "order",
      scopeId: row.order_id,
    });
  }

  const progressedWithoutCapture = await db.query<{
    order_id: string; order_status: string; updated_at: string;
  }>(
    `SELECT order_record.id AS order_id, order_record.status AS order_status, order_record.updated_at
     FROM orders order_record
     WHERE order_record.status IN ('paid', 'accepted', 'preparing', 'ready_for_dispatch', 'dispatched', 'in_transit', 'delivered', 'completed')
       AND NOT EXISTS (
         SELECT 1 FROM payments payment
         WHERE payment.order_id = order_record.id
           AND payment.status IN ('confirmed', 'partially_refunded', 'refunded')
       )
     ORDER BY order_record.updated_at, order_record.id LIMIT 500`,
  );
  for (const row of progressedWithoutCapture) {
    findings.push({
      detector: "partial_effect",
      sourceType: "order",
      sourceId: row.order_id,
      severity: "critical",
      summary: `Order ${row.order_id} progressed without captured payment evidence.`,
      evidence: { orderStatus: row.order_status, updatedAt: row.updated_at },
      dependentEffect: "order_fulfilment",
      scopeType: "order",
      scopeId: row.order_id,
    });
  }

  const completedBookings = await db.query<{
    id: string; aggregate_id: string; provider: string; provider_reference: string | null; updated_at: string;
  }>(
    `SELECT command.id, command.aggregate_id, command.provider, command.provider_reference, command.updated_at
     FROM outbox_commands command
     WHERE command.command_type = 'logistics_book' AND command.status = 'completed' AND command.updated_at <= $1
       AND NOT EXISTS (
         SELECT 1 FROM shipments shipment
         WHERE shipment.order_id = command.aggregate_id
            OR (command.provider_reference IS NOT NULL AND shipment.provider_reference = command.provider_reference)
       )
     ORDER BY command.updated_at, command.id LIMIT 500`,
    [callbackCutoff],
  );
  for (const row of completedBookings) {
    findings.push({
      detector: "partial_effect",
      sourceType: "outbox_command",
      sourceId: row.id,
      provider: row.provider,
      severity: "critical",
      summary: `Completed logistics booking ${row.id} has no local shipment.`,
      evidence: { commandType: "logistics_book", updatedAt: row.updated_at, hasProviderReference: Boolean(row.provider_reference) },
      dependentEffect: "logistics_booking",
      scopeType: "order",
      scopeId: row.aggregate_id,
    });
  }

  const completedFinancialCommands = await db.query<{
    id: string; command_type: string; aggregate_type: string; aggregate_id: string; provider: string;
    canonical_payload_json: string; updated_at: string;
  }>(
    `SELECT id, command_type, aggregate_type, aggregate_id, provider, canonical_payload_json, updated_at
     FROM outbox_commands
     WHERE command_type IN ('payment_initialize', 'payment_refund', 'payout_transfer')
       AND status = 'completed' AND updated_at <= $1 AND ${NOT_AN_ENDED_REFUND}
     ORDER BY updated_at, id LIMIT 500`,
    [callbackCutoff],
  );
  for (const row of completedFinancialCommands) {
    const payload = parseObject(row.canonical_payload_json);
    let converged = true;
    let localStatus: string | undefined;
    if (row.command_type === "payment_initialize") {
      const paymentId = optionalString(payload.paymentId);
      const payment = paymentId
        ? await db.queryOne<{ status: string }>("SELECT status FROM payments WHERE id = $1", [paymentId])
        : undefined;
      converged = Boolean(payment);
      localStatus = payment?.status;
    } else if (row.command_type === "payment_refund") {
      const attempt = await db.queryOne<{ status: string }>(
        "SELECT status FROM payment_adjustment_attempts WHERE outbox_command_id = $1",
        [row.id],
      );
      converged = false;
      localStatus = attempt?.status;
    } else {
      const attempt = await db.queryOne<{ status: string }>(
        "SELECT status FROM payout_transfer_attempts WHERE outbox_command_id = $1",
        [row.id],
      );
      converged = attempt?.status === "paid";
      localStatus = attempt?.status;
    }
    if (!converged) {
      findings.push({
        detector: "partial_effect",
        sourceType: "outbox_command",
        sourceId: row.id,
        provider: row.provider,
        severity: "critical",
        summary: `Completed provider command ${row.id} has no converged local financial effect.`,
        evidence: {
          commandType: row.command_type,
          updatedAt: row.updated_at,
          localStatus: localStatus ?? "missing",
        },
        ...commandDependency(row.command_type, row.aggregate_type, row.aggregate_id),
      });
    }
  }

  const staleReservations = await db.query<{
    order_id: string; order_status: string; product_variant_id: string; reserved_quantity: number; updated_at: string;
  }>(
    `SELECT order_record.id AS order_id, order_record.status AS order_status,
            ledger.product_variant_id, SUM(ledger.quantity_delta) AS reserved_quantity,
            order_record.updated_at
     FROM orders order_record
     INNER JOIN inventory_ledger ledger ON ledger.actor_id = order_record.id
       AND ledger.type IN ('order_reserved', 'order_cancelled', 'dispatched')
     GROUP BY order_record.id, order_record.status, ledger.product_variant_id, order_record.updated_at
     HAVING SUM(ledger.quantity_delta) > 0
       AND (
         (order_record.status IN ('awaiting_payment', 'payment_pending') AND order_record.updated_at <= $1)
         OR order_record.status IN ('cancelled', 'refunded', 'completed')
       )
     ORDER BY order_record.updated_at, order_record.id, ledger.product_variant_id
     LIMIT 500`,
    [reservationCutoff],
  );
  for (const row of staleReservations) {
    findings.push({
      detector: "stale_reservation",
      sourceType: "order_reservation",
      sourceId: `${row.order_id}:${row.product_variant_id}`,
      severity: ["cancelled", "refunded", "completed"].includes(row.order_status) ? "critical" : "warning",
      summary: `Order ${row.order_id} retains ${row.reserved_quantity} reserved units for variant ${row.product_variant_id}.`,
      evidence: {
        orderId: row.order_id,
        orderStatus: row.order_status,
        productVariantId: row.product_variant_id,
        reservedQuantity: Number(row.reserved_quantity),
        updatedAt: row.updated_at,
      },
      dependentEffect: "inventory_reservation",
      scopeType: "order",
      scopeId: row.order_id,
    });
  }

  const financialCases = await db.query<{
    id: string; provider: string; currency: string; severity: "warning" | "critical"; status: string; latest_period_id: string; updated_at: string;
  }>(
    `SELECT id, provider, currency, severity, status, latest_period_id, updated_at
     FROM financial_reconciliation_cases
     WHERE status IN ('open', 'acknowledged')
     ORDER BY updated_at, id LIMIT 500`,
  );
  for (const row of financialCases) {
    findings.push({
      detector: "financial_divergence",
      sourceType: "financial_reconciliation_case",
      sourceId: row.id,
      provider: row.provider,
      severity: row.severity,
      summary: `Financial reconciliation case ${row.id} remains unresolved for ${row.currency}.`,
      evidence: { status: row.status, latestPeriodId: row.latest_period_id, updatedAt: row.updated_at, currency: row.currency },
      dependentEffect: "payout_transfer",
      scopeType: "currency",
      scopeId: row.currency,
    });
  }

  const negativeBalances = await db.query<{
    owner_type: string; owner_id: string; currency: string; amount: number; updated_at: string;
  }>(
    `SELECT owner_type, owner_id, currency, amount, updated_at
     FROM settlement_negative_balances
     WHERE amount > 0
     ORDER BY updated_at, owner_type, owner_id, currency
     LIMIT 500`,
  );
  for (const row of negativeBalances) {
    findings.push({
      detector: "financial_divergence",
      sourceType: "settlement_negative_balance",
      sourceId: `${row.owner_type}:${row.owner_id}:${row.currency}`,
      severity: "critical",
      summary: `Settlement owner ${row.owner_type}:${row.owner_id} has an unrecovered negative ${row.currency} balance.`,
      evidence: {
        ownerType: row.owner_type,
        ownerId: row.owner_id,
        currency: row.currency,
        amount: Number(row.amount),
        updatedAt: row.updated_at,
      },
      dependentEffect: "payout_transfer",
      scopeType: "owner_currency",
      scopeId: `${row.owner_type}:${row.owner_id}:${row.currency}`,
    });
  }

  const ledgerDivergences = await db.query<{
    id: string; currency: string; debit_total: number; credit_total: number; entry_debits: number; entry_credits: number;
  }>(
    `SELECT transaction.id, transaction.currency, transaction.debit_total, transaction.credit_total,
            COALESCE(SUM(CASE WHEN entry.direction = 'debit' THEN entry.amount ELSE 0 END), 0) AS entry_debits,
            COALESCE(SUM(CASE WHEN entry.direction = 'credit' THEN entry.amount ELSE 0 END), 0) AS entry_credits
     FROM financial_journal_transactions transaction
     LEFT JOIN financial_journal_entries entry ON entry.journal_transaction_id = transaction.id
     GROUP BY transaction.id, transaction.currency, transaction.debit_total, transaction.credit_total
     HAVING transaction.debit_total <> transaction.credit_total
        OR transaction.debit_total <> COALESCE(SUM(CASE WHEN entry.direction = 'debit' THEN entry.amount ELSE 0 END), 0)
        OR transaction.credit_total <> COALESCE(SUM(CASE WHEN entry.direction = 'credit' THEN entry.amount ELSE 0 END), 0)
     ORDER BY transaction.id LIMIT 500`,
  );
  for (const row of ledgerDivergences) {
    findings.push({
      detector: "financial_divergence",
      sourceType: "financial_journal_transaction",
      sourceId: row.id,
      severity: "critical",
      summary: `Financial journal transaction ${row.id} does not reconcile to its entries.`,
      evidence: {
        currency: row.currency,
        debitTotal: Number(row.debit_total),
        creditTotal: Number(row.credit_total),
        entryDebits: Number(row.entry_debits),
        entryCredits: Number(row.entry_credits),
      },
      dependentEffect: "payout_transfer",
      scopeType: "currency",
      scopeId: row.currency,
    });
  }

  const failedCatalogueConnections = await db.query<{
    id: string; merchant_id: string; provider: string; status: string; last_error: string | null; updated_at: string;
  }>(
    `SELECT id, merchant_id, provider, status, last_error, updated_at
     FROM seller_catalog_connections
     WHERE status = 'failed'
     ORDER BY updated_at, id
     LIMIT 500`,
  );
  for (const row of failedCatalogueConnections) {
    findings.push({
      detector: "catalogue_convergence",
      sourceType: "seller_catalog_connection",
      sourceId: row.id,
      provider: row.provider,
      severity: "critical",
      summary: `Seller catalogue connection ${row.id} is failed and cannot safely start another import.`,
      evidence: {
        status: row.status,
        hasRecordedError: Boolean(row.last_error),
        updatedAt: row.updated_at,
      },
      dependentEffect: "catalogue_import",
      scopeType: "merchant",
      scopeId: row.merchant_id,
    });
  }

  const incompleteCatalogueImports = await db.query<{
    id: string; merchant_id: string; connection_id: string; status: string; failure_reason: string | null; updated_at: string;
  }>(
    `SELECT id, merchant_id, connection_id, status, failure_reason, updated_at
     FROM seller_catalog_imports
     WHERE status = 'failed' OR (status = 'processing' AND updated_at <= $1)
     ORDER BY updated_at, id
     LIMIT 500`,
    [catalogueCutoff],
  );
  for (const row of incompleteCatalogueImports) {
    findings.push({
      detector: "catalogue_convergence",
      sourceType: "seller_catalog_import",
      sourceId: row.id,
      provider: "meta",
      severity: "critical",
      summary: `Seller catalogue import ${row.id} is ${row.status} and has not converged.`,
      evidence: {
        connectionId: row.connection_id,
        status: row.status,
        hasRecordedFailure: Boolean(row.failure_reason),
        updatedAt: row.updated_at,
      },
      dependentEffect: "catalogue_import",
      scopeType: "merchant",
      scopeId: row.merchant_id,
    });
  }

  const divergentCompletedImports = await db.query<{
    id: string; merchant_id: string; imported_count: number; imported_item_count: number; updated_at: string;
  }>(
    `SELECT catalog_import.id, catalog_import.merchant_id, catalog_import.imported_count,
            COUNT(import_item.id) AS imported_item_count, catalog_import.updated_at
     FROM seller_catalog_imports catalog_import
     LEFT JOIN seller_catalog_import_items import_item
       ON import_item.import_id = catalog_import.id AND import_item.status = 'imported'
     WHERE catalog_import.status = 'completed'
     GROUP BY catalog_import.id, catalog_import.merchant_id, catalog_import.imported_count, catalog_import.updated_at
     HAVING catalog_import.imported_count <> COUNT(import_item.id)
     ORDER BY catalog_import.updated_at, catalog_import.id
     LIMIT 500`,
  );
  for (const row of divergentCompletedImports) {
    findings.push({
      detector: "catalogue_convergence",
      sourceType: "seller_catalog_import",
      sourceId: row.id,
      provider: "meta",
      severity: "critical",
      summary: `Completed seller catalogue import ${row.id} disagrees with its imported item evidence.`,
      evidence: {
        recordedImportedCount: Number(row.imported_count),
        importedItemCount: Number(row.imported_item_count),
        updatedAt: row.updated_at,
      },
      dependentEffect: "catalogue_import",
      scopeType: "merchant",
      scopeId: row.merchant_id,
    });
  }

  return findings;
}

function planScan(
  findings: Finding[],
  cases: CaseRow[],
  blocks: BlockRow[],
  mode: OperationsConvergenceMode,
) {
  const casesByKey = new Map(cases.map((item) => [findingKey(item), item]));
  const blocksByCase = new Map(blocks.map((item) => [item.case_id, item]));
  const findingKeys = new Set(findings.map(findingKey));
  const findingPlans = findings.map((finding) => {
    const existing = casesByKey.get(findingKey(finding));
    return { finding, existing, block: existing ? blocksByCase.get(existing.id) : undefined };
  });
  const resolutions = cases
    .filter((item) => item.status !== "resolved" && !findingKeys.has(findingKey(item)))
    .map((existing) => ({ existing, block: blocksByCase.get(existing.id) }));
  return {
    findings: findingPlans,
    resolutions,
    openedCount: findingPlans.filter((item) => !item.existing || item.existing.status === "resolved").length,
    observedCount: findingPlans.filter((item) => item.existing && item.existing.status !== "resolved").length,
    resolvedCount: resolutions.length,
    activeBlockCount: mode === "blocking" ? findings.filter((item) => item.dependentEffect).length : 0,
  };
}

async function reconcileEffectBlock(
  db: AppDatabase,
  input: {
    scanId: string;
    caseId: string;
    finding: Finding;
    existing?: BlockRow;
    shouldBlock: boolean;
    now: string;
  },
): Promise<void> {
  if (input.shouldBlock && input.finding.dependentEffect && input.finding.scopeType && input.finding.scopeId) {
    await db.execute(
      `INSERT INTO operations_effect_blocks (
        case_id, effect_type, scope_type, scope_id, status, activated_at, released_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, NULL, $6)
      ON CONFLICT (case_id) DO UPDATE SET
        effect_type = excluded.effect_type,
        scope_type = excluded.scope_type,
        scope_id = excluded.scope_id,
        status = 'active',
        activated_at = CASE WHEN operations_effect_blocks.status = 'released' THEN excluded.activated_at ELSE operations_effect_blocks.activated_at END,
        released_at = NULL,
        updated_at = excluded.updated_at`,
      [input.caseId, input.finding.dependentEffect, input.finding.scopeType, input.finding.scopeId, input.now, input.now],
    );
    if (!input.existing || input.existing.status === "released") {
      await insertCaseEvent(db, input.scanId, input.caseId, "block_activated", {
        effectType: input.finding.dependentEffect,
        scopeType: input.finding.scopeType,
        scopeId: input.finding.scopeId,
      }, input.now);
    }
    return;
  }
  if (input.existing?.status === "active") {
    await releaseEffectBlock(db, input.scanId, input.caseId, input.existing, input.now);
  }
}

async function releaseEffectBlock(
  db: AppDatabase,
  scanId: string,
  caseId: string,
  block: BlockRow,
  now: string,
): Promise<void> {
  await db.execute(
    "UPDATE operations_effect_blocks SET status = 'released', released_at = $1, updated_at = $2 WHERE case_id = $3 AND status = 'active'",
    [now, now, caseId],
  );
  await insertCaseEvent(db, scanId, caseId, "block_released", {
    effectType: block.effect_type,
    scopeType: block.scope_type,
    scopeId: block.scope_id,
  }, now);
}

type CaseEvent = {
  caseId: string;
  eventType: "opened" | "observed" | "reopened" | "resolved" | "block_activated" | "block_released";
  details: Record<string, unknown>;
};

async function insertCaseEvent(
  db: AppDatabase,
  scanId: string,
  caseId: string,
  eventType: CaseEvent["eventType"],
  details: Record<string, unknown>,
  now: string,
): Promise<void> {
  await insertCaseEvents(db, scanId, [{ caseId, eventType, details }], now);
}

async function insertCaseEvents(db: AppDatabase, scanId: string, events: CaseEvent[], now: string): Promise<void> {
  await inBatches(events, async (batch) => await db.execute(
    `INSERT INTO operations_convergence_case_events (id, case_id, scan_id, event_key, event_type, details_json, created_at)
     SELECT item.id, item.case_id, $2, item.event_key, item.event_type, item.details, $3
     FROM json_to_recordset($1::json) AS item(id text, case_id text, event_key text, event_type text, details text)
     ON CONFLICT (event_key) DO NOTHING`,
    [JSON.stringify(batch.map((event) => ({
      id: randomUUID(), case_id: event.caseId, event_key: `${scanId}:${event.caseId}:${event.eventType}`,
      event_type: event.eventType, details: canonicalJson(event.details),
    }))), scanId, now],
  ));
}

async function recordFindings(
  db: AppDatabase,
  input: { scanId: string; ownerAdminId: string; found: Array<{ caseId: string; finding: Finding; existing?: CaseRow }>; now: string },
): Promise<void> {
  const columns = "id text, detector text, source_type text, source_id text, provider text, severity text, dependent_effect text, scope_type text, scope_id text, summary text, evidence text";
  const values = (batch: typeof input.found) => JSON.stringify(batch.map(({ caseId, finding }) => ({
    id: caseId, detector: finding.detector, source_type: finding.sourceType, source_id: finding.sourceId, provider: finding.provider,
    severity: finding.severity, dependent_effect: finding.dependentEffect, scope_type: finding.scopeType, scope_id: finding.scopeId,
    summary: finding.summary, evidence: canonicalJson(finding.evidence),
  })));
  await inBatches(input.found.filter((item) => !item.existing), async (batch) => await db.execute(
    `INSERT INTO operations_convergence_cases (
      id, detector, source_type, source_id, provider, severity, status, owner_admin_id,
      dependent_effect, scope_type, scope_id, occurrence_count, summary, evidence_json,
      first_seen_at, last_seen_at, acknowledged_at, resolved_at, created_at, updated_at
    ) SELECT item.id, item.detector, item.source_type, item.source_id, item.provider, item.severity, 'open', $2,
      item.dependent_effect, item.scope_type, item.scope_id, 1, item.summary, item.evidence, $3, $3, NULL, NULL, $3, $3
     FROM json_to_recordset($1::json) AS item(${columns})`,
    [values(batch), input.ownerAdminId, input.now],
  ));
  await inBatches(input.found.filter((item) => item.existing), async (batch) => await db.execute(
    `UPDATE operations_convergence_cases AS stored
     SET provider = item.provider, severity = item.severity,
       status = CASE WHEN stored.status = 'resolved' THEN 'open' ELSE stored.status END,
       owner_admin_id = $2,
       dependent_effect = item.dependent_effect, scope_type = item.scope_type, scope_id = item.scope_id,
       occurrence_count = stored.occurrence_count + 1, summary = item.summary, evidence_json = item.evidence,
       last_seen_at = $3, acknowledged_at = CASE WHEN stored.status = 'resolved' THEN NULL ELSE stored.acknowledged_at END,
       resolved_at = NULL, updated_at = $3
     FROM json_to_recordset($1::json) AS item(${columns})
     WHERE stored.id = item.id`,
    [values(batch), input.ownerAdminId, input.now],
  ));
  await insertCaseEvents(db, input.scanId, input.found.map(({ caseId, finding, existing }) => ({
    caseId, eventType: !existing ? "opened" : existing.status === "resolved" ? "reopened" : "observed", details: finding.evidence,
  })), input.now);
}

async function resolveCases(db: AppDatabase, input: { scanId: string; cases: CaseRow[]; now: string }): Promise<void> {
  await inBatches(input.cases, async (batch) => await db.execute(
    `UPDATE operations_convergence_cases
     SET status = 'resolved', resolved_at = $1, updated_at = $1
     WHERE id = ANY($2::text[]) AND status IN ('open', 'acknowledged')`,
    [input.now, batch.map((item) => item.id)],
  ));
  await insertCaseEvents(db, input.scanId, input.cases.map((item) => ({
    caseId: item.id,
    eventType: "resolved",
    details: {
      detector: item.detector,
      sourceType: item.source_type,
      sourceId: item.source_id,
      reason: "The scanner no longer detects this condition.",
    },
  })), input.now);
}

/** Keeps a scan with thousands of cases to a few statements of a limited size. */
async function inBatches<T>(items: T[], write: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let start = 0; start < items.length; start += 500) await write(items.slice(start, start + 500));
}

function commandDependency(commandType: string, aggregateType: string, aggregateId: string): Pick<Finding, "dependentEffect" | "scopeType" | "scopeId"> {
  const mapping: Partial<Record<string, OperationsDependentEffect>> = {
    payment_initialize: "payment_initialization",
    payment_refund: "payment_refund",
    logistics_book: "logistics_booking",
    payout_transfer: "payout_transfer",
  };
  const dependentEffect = mapping[commandType];
  return dependentEffect ? { dependentEffect, scopeType: aggregateType, scopeId: aggregateId } : {};
}

function deduplicateFindings(findings: Finding[]): Finding[] {
  const unique = new Map<string, Finding>();
  for (const finding of findings) {
    const key = findingKey(finding);
    if (!unique.has(key)) unique.set(key, finding);
  }
  return [...unique.values()].sort((left, right) => findingKey(left).localeCompare(findingKey(right)));
}

function findingKey(input: Pick<Finding, "detector" | "sourceType" | "sourceId"> | CaseRow): string {
  if ("source_type" in input) return `${input.detector}:${input.source_type}:${input.source_id}`;
  return `${input.detector}:${input.sourceType}:${input.sourceId}`;
}

function mapScan(row: ScanRow): OperationsConvergenceScanResult {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    scannerVersion: row.scanner_version,
    mode: row.mode,
    ownerAdminId: row.owner_admin_id,
    thresholds: JSON.parse(row.thresholds_json) as OperationsConvergenceThresholds,
    findingCount: row.finding_count,
    openedCount: row.opened_count,
    observedCount: row.observed_count,
    resolvedCount: row.resolved_count,
    activeBlockCount: row.active_block_count,
    executedAt: row.executed_at,
  };
}

function assertEquivalentScan(
  row: ScanRow,
  expected: {
    mode: OperationsConvergenceMode;
    ownerAdminId: string;
    thresholds: OperationsConvergenceThresholds;
  },
): void {
  if (row.scanner_version !== OPERATIONS_CONVERGENCE_SCANNER_VERSION
    || row.mode !== expected.mode
    || row.owner_admin_id !== expected.ownerAdminId
    || canonicalJson(JSON.parse(row.thresholds_json)) !== canonicalJson(expected.thresholds)) {
    throw new Error("Operations scan idempotency key was already used with different parameters.");
  }
}

function mapCase(row: CaseRow): OperationsConvergenceCase {
  return {
    id: row.id,
    detector: row.detector,
    sourceType: row.source_type,
    sourceId: row.source_id,
    provider: row.provider ?? undefined,
    severity: row.severity,
    status: row.status,
    ownerAdminId: row.owner_admin_id,
    dependentEffect: row.dependent_effect ?? undefined,
    scopeType: row.scope_type ?? undefined,
    scopeId: row.scope_id ?? undefined,
    occurrenceCount: row.occurrence_count,
    summary: row.summary,
    evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    acknowledgedAt: row.acknowledged_at ?? undefined,
    resolvedAt: row.resolved_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function assertOperationsOwner(db: AppDatabase, userId: string): Promise<void> {
  const user = await getUser(db, userId);
  if (!user.roles.some((role) => role === "ops_admin" || role === "super_admin")) {
    throw new Error("Operations convergence owner must be an ops admin or super admin.");
  }
}

function normalizeThresholds(input: Partial<OperationsConvergenceThresholds> | undefined): OperationsConvergenceThresholds {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...input };
  for (const [name, value] of Object.entries(thresholds)) {
    if (!Number.isSafeInteger(value) || value < 1_000) throw new Error(`${name} must be a positive duration of at least one second.`);
  }
  return thresholds;
}

function cutoff(now: string, durationMs: number): string {
  return new Date(Date.parse(now) - durationMs).toISOString();
}

function validTimestamp(value: string, label: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be a valid timestamp.`);
  return new Date(Date.parse(value)).toISOString();
}

function required(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(`${label} is required and must be at most ${maxLength} characters.`);
  return normalized;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, sortJson(item)]));
}
