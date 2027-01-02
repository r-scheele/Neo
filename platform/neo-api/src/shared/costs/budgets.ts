import { randomUUID } from "node:crypto";
import { resolveNeoCoreTenantContext } from "../../neo-core/tenant-isolation";
import type { AppDatabase } from "../db";
import { costScopeKey, lockCostScope, recordCost, validateCostDecimal, type CostAttempt, type CostInput } from "./events";
import { findCostFx, findCostRate, type RateKey } from "./pricing";

type ReservationRequest = CostAttempt & {
  capability: string;
  budgetCategory?: string;
  correlationId?: string;
  provider: string;
  occurredAt: Date;
  estimateNgnMinor: string | null;
};

function key(input: CostAttempt) {
  return [input.environment, costScopeKey(input), input.sourceOperationId, input.attemptId, input.category];
}

export function reserveOperatingCost(db: AppDatabase, input: ReservationRequest) {
  if (input.estimateNgnMinor !== null) validateCostDecimal(input.estimateNgnMinor);
  if (!input.workspaceId && !input.participantId) throw new Error("An operating reservation requires an owner.");
  return db.transaction(async (tx) => {
    await lockCostScope(tx, input);
    const [environment, scope, operation, attempt, category] = key(input);
    const existing = await tx.queryOne<{ id: string }>(`SELECT id FROM neo_cost_reservations WHERE environment=$1
      AND scope_key=$2 AND source_operation_id=$3 AND attempt_id=$4 AND category=$5`, [environment, scope, operation, attempt, category]);
    if (existing) return { kind: "replay", id: existing.id } as const;
    const limits = await tx.query<{ id: string; hard: boolean; soft: boolean; unknown: boolean }>(`
      WITH latest AS (
        SELECT DISTINCT ON (participant_id,task_id,capability,budget_category,provider,period) *
        FROM neo_cost_budget_limits
        -- A limit that began after the work was dated still applies when the work is dispatched under it.
        WHERE environment=$1 AND scope_key=$2 AND effective_at <= greatest($3::timestamptz, statement_timestamp())
          AND (participant_id IS NULL OR participant_id=$4)
          AND (task_id IS NULL OR task_id=$5) AND (capability IS NULL OR capability=$6) AND (provider IS NULL OR provider=$7)
          AND (budget_category IS NULL OR budget_category=$9)
        ORDER BY participant_id,task_id,capability,budget_category,provider,period,effective_at DESC
      ), active AS (
        SELECT l.*, date_trunc(period, at, 'UTC') AS starts_at,
          (date_trunc(period, at AT TIME ZONE 'UTC') +
            CASE period WHEN 'month' THEN interval '1 month' ELSE interval '1 day' END) AT TIME ZONE 'UTC' AS ends_at
        FROM latest l CROSS JOIN LATERAL (
          -- A dispatch counts in the period the work is dated in and in the current one, so both must have room.
          SELECT $3::timestamptz AS at
          UNION ALL SELECT statement_timestamp()
            WHERE l.effective_at > $3::timestamptz OR l.effective_at <= statement_timestamp()
        ) moment
        WHERE (expires_at IS NULL OR expires_at > at) AND (soft_ngn_minor IS NOT NULL OR hard_ngn_minor IS NOT NULL)
      ), held AS (
        SELECT r.*, coalesce(e.ngn_minor,0) AS observed
        FROM neo_cost_reservations r LEFT JOIN neo_current_cost_events e
          USING (environment,scope_key,source_operation_id,attempt_id,category)
        WHERE r.environment=$1 AND r.scope_key=$2 AND r.settled_at IS NULL
      ), incurred AS (
        -- An operator release covers the unpriced evidence recorded up to that decision.
        SELECT e.*, d.reserved_at AS dispatched_at,
          coalesce(e.recorded_at <= d.released_at,false) AS released
        FROM neo_current_cost_events e LEFT JOIN neo_cost_reservations d
          USING (environment,scope_key,source_operation_id,attempt_id,category)
        WHERE e.environment=$1 AND e.scope_key=$2
          AND NOT EXISTS (SELECT 1 FROM held h WHERE h.source_operation_id=e.source_operation_id AND h.attempt_id=e.attempt_id AND h.category=e.category)
      ), projected AS (
        SELECT l.id,l.soft_ngn_minor,l.hard_ngn_minor, ($8::numeric IS NULL OR spending.unknown OR holds.unknown
          -- A failed observation is unknown spend. A gap that does not name a provider or category may belong to any.
          OR EXISTS (SELECT 1 FROM neo_cost_metering_gaps g WHERE g.workspace_id=$10 AND g.resolved_at IS NULL
            AND g.occurred_at >= l.starts_at AND g.occurred_at < l.ends_at
            AND (l.participant_id IS NULL OR g.participant_id=l.participant_id)
            AND (l.task_id IS NULL OR g.task_id=l.task_id)
            AND (l.capability IS NULL OR g.capability=l.capability)
            AND (l.budget_category IS NULL OR g.budget_category IS NULL OR g.budget_category=l.budget_category)
            AND (l.provider IS NULL OR g.provider IS NULL OR g.provider=l.provider))) AS unknown,
          coalesce(spending.amount,0) + coalesce(holds.amount,0) + $8::numeric AS projected
        FROM active l
        CROSS JOIN LATERAL (
          SELECT sum(e.ngn_minor) AS amount, coalesce(bool_or(e.ngn_minor IS NULL AND NOT e.released),false) AS unknown
          -- Work counts in the period it is dated in and in the period it was dispatched in, whatever limit version applied.
          FROM incurred e WHERE (e.occurred_at >= l.starts_at AND e.occurred_at < l.ends_at
              OR e.dispatched_at >= l.starts_at AND e.dispatched_at < l.ends_at)
            AND (l.participant_id IS NULL OR e.participant_id=l.participant_id)
            AND (l.task_id IS NULL OR e.task_id=l.task_id)
            AND (l.capability IS NULL OR e.capability=l.capability)
            AND (l.budget_category IS NULL OR e.budget_category=l.budget_category) AND (l.provider IS NULL OR e.provider=l.provider)
        ) spending
        CROSS JOIN LATERAL (
          SELECT sum(greatest(h.reserved_ngn_minor,h.observed)) AS amount,
            coalesce(bool_or(h.reserved_ngn_minor IS NULL),false) AS unknown
          FROM held h WHERE (l.participant_id IS NULL OR h.participant_id=l.participant_id)
            AND (l.task_id IS NULL OR h.task_id=l.task_id)
            AND (l.capability IS NULL OR h.capability=l.capability)
            AND (l.budget_category IS NULL OR h.budget_category=l.budget_category) AND (l.provider IS NULL OR h.provider=l.provider)
        ) holds
      )
      SELECT id,coalesce(bool_or(projected > hard_ngn_minor),false) AS hard,
        coalesce(bool_or(projected >= soft_ngn_minor),false) AS soft, bool_or(unknown) AS unknown
      FROM projected GROUP BY id ORDER BY id`,
    [environment, scope, input.occurredAt.toISOString(), input.participantId ?? null, input.taskId ?? null,
      input.capability, input.provider, input.estimateNgnMinor, input.budgetCategory ?? input.category, input.workspaceId ?? null]);
    if (!limits.length) return { kind: "unlimited" } as const;
    const denied = limits.find((limit) => limit.unknown || limit.hard);
    if (denied) return { kind: "paused", reason: denied.unknown ? "unpriced" : "hard_limit", policyId: denied.id } as const;
    const id = randomUUID();
    const softLimitIds = limits.filter(({ soft }) => soft).map(({ id }) => id);
    await tx.execute(`INSERT INTO neo_cost_reservations (
        id,workspace_id,participant_id,task_id,environment,capability,provider,source_operation_id,attempt_id,category,
        occurred_at,reserved_ngn_minor,policy_ids,soft_limit_ids,budget_category,correlation_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [id, input.workspaceId ?? null, input.participantId ?? null, input.taskId ?? null, environment, input.capability,
      input.provider, operation, attempt, category, input.occurredAt.toISOString(), input.estimateNgnMinor,
      limits.map((limit) => limit.id), softLimitIds, input.budgetCategory ?? input.category, input.correlationId ?? null]);
    return { kind: "reserved", id, softLimitIds } as const;
  });
}

export async function boundOperatingCost(db: AppDatabase, input: RateKey & { occurredAt: Date; quantity: string }) {
  validateCostDecimal(input.quantity);
  const rate = await findCostRate(db, input, input.occurredAt);
  if (!rate) return null;
  const fx = rate.currency === "NGN" ? "1"
    : (await findCostFx(db, rate.currency, input.occurredAt))?.ngn_minor_per_minor;
  if (!fx) return null;
  return (await db.queryOne<{ bound: string }>(`
    SELECT round(max((tier->>'minorPerUnit')::numeric) * $2::numeric * (10000 + markup_bps) * 0.0001 * $3::numeric,18) AS bound
    FROM neo_cost_rates, jsonb_array_elements(tiers) tier WHERE id=$1 GROUP BY markup_bps`,
  [rate.id, input.quantity, fx]))!.bound;
}

/** Only for an attempt whose transport was never invoked: the hold is returned and no cost is recorded. */
export async function releaseUnsentCostReservation(db: AppDatabase, sourceOperationId: string, attemptId: string) {
  await db.execute(`UPDATE neo_cost_reservations SET settled_at=clock_timestamp(), released_at=clock_timestamp(),
    release_reason='not_sent' WHERE source_operation_id=$1 AND attempt_id=$2 AND settled_at IS NULL`, [sourceOperationId, attemptId]);
}

export function reconcileOperatingReservation(db: AppDatabase, input: CostAttempt) {
  return db.transaction(async (tx) => {
    await lockCostScope(tx, input);
    const updated = await tx.execute(`UPDATE neo_cost_reservations r SET settled_event_id=e.id, settled_at=clock_timestamp()
      FROM neo_current_cost_events e
      WHERE r.environment=$1 AND r.scope_key=$2 AND r.source_operation_id=$3 AND r.attempt_id=$4 AND r.category=$5
        AND r.settled_at IS NULL AND r.environment=e.environment AND r.scope_key=e.scope_key
        AND r.source_operation_id=e.source_operation_id AND r.attempt_id=e.attempt_id AND r.category=e.category
        AND r.participant_id IS NOT DISTINCT FROM e.participant_id AND r.task_id IS NOT DISTINCT FROM e.task_id
        AND (e.outcome <> 'unknown' OR e.state='adjusted') AND e.state <> 'pending'`, key(input));
    return updated.changes === 1;
  });
}

export function settleOperatingCost(db: AppDatabase, input: CostInput) {
  return db.transaction(async (tx) => {
    const event = await recordCost(tx, input, true);
    await reconcileOperatingReservation(tx, input);
    return event;
  });
}

/**
 * A billing operator's decision that an attempt no longer holds operating capacity, taken after verifying it with
 * the provider. It closes a stuck hold, or records the same decision for unpriced work that never held one, such
 * as a failed model call. Recorded cost evidence is unchanged and known amounts still count.
 */
export function releaseOperatingReservation(db: AppDatabase, input: CostAttempt & {
  workspaceId: string; actorUserId: string; reason: string;
}) {
  validateReason(input.reason);
  return db.transaction(async (tx) => {
    await authorizeOperator(tx, input);
    await lockCostScope(tx, input);
    const unpriced = `FROM neo_current_cost_events e WHERE e.environment=$1 AND e.scope_key=$2
      AND e.source_operation_id=$3 AND e.attempt_id=$4 AND e.category=$5 AND e.ngn_minor IS NULL`;
    const values = [...key(input), input.reason, input.actorUserId];
    // settled_at records when the hold first closed, so a later release leaves past report cutoffs as they were.
    const closed = await tx.execute(`UPDATE neo_cost_reservations r SET settled_at=coalesce(r.settled_at,clock_timestamp()),
      released_at=clock_timestamp(), release_reason=$6, released_by_user_id=$7
      WHERE r.environment=$1 AND r.scope_key=$2 AND r.source_operation_id=$3 AND r.attempt_id=$4 AND r.category=$5
        AND (r.settled_at IS NULL
          OR EXISTS (SELECT 1 ${unpriced} AND (r.released_at IS NULL OR e.recorded_at > r.released_at)))`, values);
    if (closed.changes) return true;
    const recorded = await tx.execute(`INSERT INTO neo_cost_reservations (
        id,workspace_id,participant_id,task_id,environment,capability,provider,source_operation_id,attempt_id,category,
        correlation_id,occurred_at,budget_category,policy_ids,soft_limit_ids,release_reason,released_by_user_id,
        settled_at,released_at,reserved_at)
      SELECT $8,e.workspace_id,e.participant_id,e.task_id,e.environment,e.capability,e.provider,e.source_operation_id,
        e.attempt_id,e.category,e.correlation_id,e.occurred_at,e.budget_category,'{}','{}',$6,$7,clock_timestamp(),clock_timestamp(),NULL
      ${unpriced} AND (e.participant_id IS NULL
        OR EXISTS (SELECT 1 FROM users WHERE id=e.participant_id AND identity_state <> 'erased' FOR SHARE))
      ON CONFLICT (environment,scope_key,source_operation_id,attempt_id,category) DO NOTHING`, [...values, randomUUID()]);
    return recorded.changes === 1;
  });
}

/**
 * A billing operator's decision that a failed observation is settled: its cost is recorded or confirmed not charged.
 * The gap stops holding capacity and stops blanking margin from this time. Reports keep counting it.
 */
export function resolveMeteringGap(db: AppDatabase, input: {
  workspaceId: string; environment: CostAttempt["environment"]; actorUserId: string;
  source: string; sourceOperationId: string; reason: string;
}) {
  validateReason(input.reason);
  return db.transaction(async (tx) => {
    await authorizeOperator(tx, input);
    await lockCostScope(tx, input);
    const result = await tx.execute(`UPDATE neo_cost_metering_gaps SET resolved_at=clock_timestamp(), resolution_reason=$4,
      resolved_by_user_id=$5 WHERE workspace_id=$1 AND source=$2 AND source_operation_id=$3 AND resolved_at IS NULL`,
    [input.workspaceId, input.source, input.sourceOperationId, input.reason, input.actorUserId]);
    return result.changes === 1;
  });
}

function validateReason(reason: string) {
  if (!/^[a-z][a-z0-9_]{0,79}$/.test(reason)) throw new Error("A release reason code is required.");
}

function authorizeOperator(db: AppDatabase, input: { workspaceId: string; actorUserId: string }) {
  return resolveNeoCoreTenantContext(db, {
    workspaceId: input.workspaceId, actorUserId: input.actorUserId, permission: "workspace.manage_billing",
    scope: { type: "workspace", ref: input.workspaceId },
  });
}
