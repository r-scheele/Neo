import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../db";
import type { AppEnv } from "../env";
import { findCostFx, findCostRate, findCostRateVersion, priceCostQuantity, type CostRate, type RateKey } from "./pricing";

export type CostScope = {
  environment: AppEnv;
  workspaceId?: string;
  participantId?: string;
  taskId?: string;
};

export type CostAttempt = CostScope & {
  sourceOperationId: string;
  attemptId: string;
  category: string;
};

export type CostInput = CostAttempt & RateKey & {
  activityId?: string;
  conversationId?: string;
  correlationId?: string;
  capability: string;
  budgetCategory?: string;
  avoidedNgnMinor?: string;
  retry?: boolean;
  occurredAt: Date;
  quantity: string | null;
  outcome: "success" | "failure" | "unknown" | "cancelled";
  evidence: "actual" | "estimated" | "pending" | "missing" | "non_billable";
  disposition?: "direct" | "overhead";
  observed?: { amountMinor: string; currency: string };
  // The provider charged these units, so the free allowance Neo counts for itself does not apply to them.
  billed?: boolean;
  receiptRef?: string;
  reconciliationRef?: string;
  // An internal, non-secret billing-account label. Customers must not supply it.
  volumeAccount?: string;
  volumeMonth?: string;
  priceOperation?: string;
};

export type CostEvent = {
  id: string;
  state: "actual" | "estimated" | "pending" | "missing" | "adjusted";
  category: string;
  quantity: string | null;
  free_quantity: string | null;
  rate_id: string | null;
  amount_minor: string | null;
  ngn_minor: string | null;
  currency: string | null;
  revision: number;
};

const eventFields = "id,state,category,quantity,free_quantity,rate_id,amount_minor,ngn_minor,currency,revision";

// Where a line sits in the shared allowance and tier count of one provider account and month.
// `sequence` orders the lines of a counter. Zero means the line knows where it would count but has not yet.
type VolumePosition = { bucket: string; month: string; sequence: number; preceding: string; quantity: string };
const reference = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
const decimal = /^[0-9]{1,18}(\.[0-9]{1,18})?$/;
export function validateCostDecimal(value: string) {
  if (typeof value !== "string" || !decimal.test(value)) throw new Error("Invalid operating cost decimal.");
}

function validateReferences(...values: (string | undefined)[]) {
  if (values.some((value) => value !== undefined && (typeof value !== "string" || !reference.test(value)))) {
    throw new Error("Invalid operating cost reference.");
  }
}

export function costScopeKey(scope: CostScope) {
  return scope.workspaceId ? `workspace:${scope.workspaceId}`
    : scope.participantId ? `participant:${scope.participantId}` : "overhead";
}

export async function lockCostScope(db: AppDatabase, scope: CostScope) {
  validateReferences(scope.workspaceId, scope.participantId, scope.taskId);
  if (scope.participantId && !await db.queryOne(
    "SELECT id FROM users WHERE id=$1 AND identity_state <> 'erased' FOR SHARE", [scope.participantId])) {
    throw new Error("Invalid cost participant.");
  }
  if (scope.workspaceId && !await db.queryOne(
    "SELECT id FROM neo_workspaces WHERE id=$1 AND environment=$2 FOR KEY SHARE", [scope.workspaceId, scope.environment])) {
    throw new Error("Invalid cost workspace.");
  }
  if (scope.taskId && !await db.queryOne(`SELECT id FROM neo_tasks WHERE id=$1
    AND tenant_id IS NOT DISTINCT FROM $2 AND ($2::text IS NOT NULL OR participant_id=$3) FOR KEY SHARE`,
  [scope.taskId, scope.workspaceId ?? null, scope.participantId ?? null])) {
    throw new Error("Invalid cost task.");
  }
  await db.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [JSON.stringify(["neo-cost", scope.environment, costScopeKey(scope)])]);
}

function inputKey(input: CostAttempt) {
  return [input.environment, costScopeKey(input), input.sourceOperationId, input.attemptId, input.category];
}

type CurrentCost = CostEvent & { root_id: string; outcome: CostInput["outcome"]; volume_position: VolumePosition | null };

export function findCurrentCost(db: AppDatabase, input: CostAttempt) {
  return db.queryOne<CurrentCost>(`SELECT ${eventFields},root_id,outcome,volume_position FROM neo_current_cost_events
    WHERE environment=$1 AND scope_key=$2 AND source_operation_id=$3 AND attempt_id=$4 AND category=$5`, inputKey(input));
}

function costEventFields({ root_id: _rootId, outcome: _outcome, volume_position: _position, ...event }: CurrentCost): CostEvent {
  return event;
}

async function fx(db: AppDatabase, currency: string | null, date: Date) {
  if (currency === "NGN") return { id: null, ratio: "1", on: date.toISOString().slice(0, 10), estimated: false };
  const result = currency ? await findCostFx(db, currency, date) : undefined;
  return { id: result?.id ?? null, ratio: result?.ngn_minor_per_minor ?? null,
    on: result?.effective_on ?? null, estimated: result?.confidence === "estimated" };
}

/**
 * Appends the first observation of a charge line, or settles one that is still open. A line is open while its
 * amount or its outcome is unknown. A completed estimate is final here and changes only through adjustCost.
 */
export function recordCost(db: AppDatabase, input: CostInput, resolveUnpriced = false) {
  validateReferences(input.sourceOperationId, input.attemptId, input.category, input.capability, input.budgetCategory, input.provider, input.product,
    input.model, input.operation, input.market, input.unit, input.activityId, input.conversationId, input.correlationId,
    input.receiptRef, input.reconciliationRef, input.volumeAccount, input.priceOperation);
  if (input.volumeMonth && !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(input.volumeMonth)) throw new Error("Invalid volume month.");
  if (input.quantity !== null) validateCostDecimal(input.quantity);
  if (input.observed) validateCostDecimal(input.observed.amountMinor);
  if (input.avoidedNgnMinor !== undefined) validateCostDecimal(input.avoidedNgnMinor);
  if (!input.workspaceId && !input.participantId && input.disposition !== "overhead") throw new Error("A direct cost requires an owner.");
  return db.transaction(async (tx) => {
    await lockCostScope(tx, input);
    const references = await findReferences(tx, input);
    const latest = await findCurrentCost(tx, input);
    const rootId = latest?.root_id;
    const current = latest ? costEventFields(latest) : undefined;
    const otherCharge = references.find((match) => match.root_id !== rootId);
    if (otherCharge) {
      return (await tx.queryOne<CostEvent>(`SELECT ${eventFields} FROM neo_current_cost_events WHERE root_id=$1`,
        [otherCharge.root_id]))!;
    }
    const terminalEvidence = input.outcome !== "unknown" && input.evidence !== "pending";
    const interimAmount = latest?.outcome === "unknown" && latest.amount_minor !== null && latest.state !== "adjusted";
    const canResolve = current && terminalEvidence
      && (current.amount_minor === null ? resolveUnpriced || current.state === "pending" : interimAmount);
    if (current && !canResolve) return current;
    const prior = canResolve ? await tx.queryOne<{ occurred_at: string | Date; same_measurement: boolean }>(
      `SELECT root.occurred_at,
         (latest.quantity IS NOT DISTINCT FROM $7::numeric AND latest.outcome=$8) AS same_measurement
       FROM neo_cost_events root JOIN neo_cost_events latest ON latest.id=$6
       WHERE root.id=$1 AND root.participant_id IS NOT DISTINCT FROM $2
         AND root.task_id IS NOT DISTINCT FROM $3 AND root.provider=$4 AND root.unit=$5`,
      [rootId, input.participantId ?? null, input.taskId ?? null, input.provider, input.unit,
        current.id, input.quantity, input.outcome]) : undefined;
    if (canResolve && !prior) throw new Error("Operating cost settlement does not match the original scope.");
    const occurredAt = prior ? new Date(prior.occurred_at) : input.occurredAt;
    // Earlier revisions keep their references; a settlement repeating one takes a derived reference.
    const usedReference = references.some((match) => match.reconciliation_ref === input.reconciliationRef);
    const usedReceipt = references.some((match) => match.receipt_ref === input.receiptRef);
    const reconciliationRef = (usedReference ? undefined : input.reconciliationRef)
      ?? (canResolve ? `settlement:${rootId}:${current.revision + 1}` : undefined);

    const rate = await findCostRate(tx, { ...input, operation: input.priceOperation ?? input.operation }, occurredAt);
    const quantity = input.quantity;
    let amount = input.observed?.amountMinor ?? null;
    let free = null;
    if (input.evidence === "non_billable") amount = "0";
    if (input.evidence === "missing" || input.evidence === "pending") amount = null;
    const measured = input.evidence === "actual" || input.evidence === "estimated";
    // A repeat that nothing can price leaves the line and its volume alone.
    if (current && amount === null && !(measured && rate && quantity !== null)
      && (current.amount_minor !== null || current.state === "missing" && prior?.same_measurement)) return current;
    let position = latest?.volume_position ?? undefined;
    const counted = position?.sequence ? position : undefined;
    const volumeInput = { ...input, occurredAt };
    if (measured && quantity !== null) {
      if (rate?.metered_by_volume && !input.volumeAccount) throw new Error("Volume pricing requires a billing-account label.");
      let preceding: string | null = "0";
      // Usage is counted before a rate exists, so a later rate card cannot grant the same allowance twice.
      if (counted || input.volumeAccount && (!rate || rate.metered_by_volume)) {
        ({ position, preceding } = await placeCostVolume(tx, volumeInput, rate, quantity, counted));
      }
      if (rate && preceding !== null) {
        const priced = await priceCostQuantity(tx, rate, quantity, input.billed ? pastAllowance(rate, preceding) : preceding);
        amount ??= priced.amount;
        free = priced.free;
      }
    } else if (counted && input.evidence === "non_billable") {
      position = { ...counted, quantity: "0" };
    } else if (!position && input.volumeAccount && (!rate || rate.metered_by_volume)) {
      // Kept so that a later adjustment of this pending or waived line can take its share of the allowance.
      const key = rateKey(volumeInput);
      position = { bucket: volumeBucket(volumeInput, await volumeGroup(tx, key, rate), key), month: volumeMonth(volumeInput),
        sequence: 0, preceding: "0", quantity: "0" };
    }
    // A confirmed waiver has zero operating cost even if no rate is on file.
    const currency = input.observed?.currency ?? rate?.currency ?? (input.evidence === "non_billable" ? "NGN" : null);
    const conversion = await fx(tx, currency, occurredAt);
    if (current?.state === "missing" && amount === null && prior?.same_measurement) return current;
    // Later evidence without a price never erases a known amount.
    if (current && current.amount_minor !== null && amount === null) return current;
    if (position?.sequence) await moveCostVolume(tx, input.environment, position, counted?.quantity ?? "0");
    const state = amount === null ? input.evidence === "pending" ? "pending" : "missing"
      : input.evidence === "estimated" || (input.evidence !== "non_billable" && (rate?.confidence === "estimated" && !input.observed || conversion.estimated))
        ? "estimated" : "actual";
    return (await tx.queryOne<CostEvent>(`INSERT INTO neo_cost_events (
      id,environment,workspace_id,participant_id,task_id,activity_id,conversation_id,correlation_id,source_operation_id,attempt_id,
      retry,capability,provider,product,model,operation,market,category,unit,quantity,free_quantity,currency,amount_minor,rate_id,
      fx_rate_id,fx_ratio,fx_on,occurred_at,disposition,state,outcome,receipt_ref,reconciliation_ref,corrects_id,revision,budget_category,avoided_ngn_minor,
      volume_position)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
        $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38::jsonb) RETURNING ${eventFields}`,
    [randomUUID(), input.environment, input.workspaceId ?? null, input.participantId ?? null, input.taskId ?? null,
      input.activityId ?? null, input.conversationId ?? null, input.correlationId ?? null, input.sourceOperationId, input.attemptId,
      input.retry ?? false, input.capability, input.provider, input.product, input.model ?? "", input.operation, input.market,
      input.category, input.unit, quantity, free, currency, amount, rate?.id ?? null, conversion.id, conversion.ratio,
      conversion.on, occurredAt.toISOString(), input.disposition ?? "direct", state, input.outcome,
      usedReceipt ? null : input.receiptRef ?? null, reconciliationRef ?? null, rootId ?? null, current ? current.revision + 1 : 0,
      input.budgetCategory ?? input.category, input.avoidedNgnMinor ?? null, position ? JSON.stringify(position) : null]))!;
  });
}

async function findReferences(db: AppDatabase, input: CostInput) {
  if (!input.receiptRef && !input.reconciliationRef) return [];
  return db.query<{ root_id: string; receipt_ref: string | null; reconciliation_ref: string | null }>(`
    SELECT coalesce(corrects_id,id) AS root_id,receipt_ref,reconciliation_ref FROM neo_cost_events
    WHERE environment=$1 AND scope_key=$2 AND provider=$3 AND category=$4
      AND (receipt_ref=$5 OR reconciliation_ref=$6)`,
  [input.environment, costScopeKey(input), input.provider, input.category,
    input.receiptRef ?? null, input.reconciliationRef ?? null]);
}

/**
 * The amount a line's own rate version gives a corrected quantity, for adjustCost. Undefined when it cannot be
 * derived: the line has no rate or known position, or later usage was priced from its position.
 */
export function repriceCost(db: AppDatabase, input: CostInput, quantity: string) {
  validateCostDecimal(quantity);
  return db.transaction(async (tx) => {
    await lockCostScope(tx, input);
    const current = await findCurrentCost(tx, input);
    const rate = current?.rate_id ? await findCostRateVersion(tx, current.rate_id) : undefined;
    if (!current || !rate) return;
    let preceding = "0";
    if (rate.metered_by_volume) {
      const counted = current.volume_position;
      if (!counted?.sequence) return;
      const placed = await placeCostVolume(tx, input, rate, counted.quantity, counted);
      if (placed.preceding === null) return;
      // With lines counted after this one, only a single price still decides it: the line has to stay past the
      // allowance even after the units earlier lines have since given back.
      if (!placed.latest && !(rate.flat && (await tx.queryOne<{ beyond: boolean }>(
        "SELECT $1::numeric - $2::numeric >= $3::numeric AS beyond",
        [placed.preceding, placed.returned, rate.monthly_free_units]))!.beyond)) return;
      preceding = placed.preceding;
    }
    const price = await priceCostQuantity(tx, rate, quantity, input.billed ? pastAllowance(rate, preceding) : preceding);
    return { eventId: current.root_id, amountMinor: price.amount, currency: rate.currency };
  });
}

function pastAllowance(rate: CostRate, preceding: string) {
  return Number(preceding) < Number(rate.monthly_free_units) ? rate.monthly_free_units : preceding;
}

function rateKey(input: CostInput) {
  return { ...input, operation: input.priceOperation ?? input.operation };
}

function volumeMonth(input: CostInput) {
  return input.volumeMonth ?? `${input.occurredAt.toISOString().slice(0, 7)}-01`;
}

// Without an effective rate the group of any rate known for this charge applies.
async function volumeGroup(db: AppDatabase, key: RateKey, rate: CostRate | undefined) {
  if (rate) return rate.volume_group;
  return (await db.queryOne<{ volume_group: string | null }>(`
    SELECT volume_group FROM neo_cost_rates WHERE provider=$1 AND product=$2 AND model=$3 AND operation=$4
      AND market=$5 AND category=$6 AND unit=$7 ORDER BY effective_at DESC,import_sequence DESC LIMIT 1`,
  [key.provider, key.product, key.model ?? "", key.operation, key.market, key.category, key.unit]))?.volume_group ?? null;
}

// Locks one counter until commit. `behind` is what sits ahead of the last line counted, which holds `own` units.
async function lockCostVolume(db: AppDatabase, environment: AppEnv, bucket: string, month: string, own = "0") {
  return (await db.queryOne<{ line_sequence: string; behind: string; returned_quantity: string }>(`
    INSERT INTO neo_cost_volumes (environment,bucket_key,month,quantity) VALUES ($1,$2,$3,0)
    ON CONFLICT (environment,bucket_key,month) DO UPDATE SET quantity=neo_cost_volumes.quantity
    RETURNING line_sequence,quantity-$4::numeric AS behind,returned_quantity`, [environment, bucket, month, own]))!;
}

function volumeBucket(input: CostInput, group: string | null, key: Omit<RateKey, "provider">) {
  return JSON.stringify([input.provider, input.volumeAccount, group
    ?? [key.product, key.model ?? "", key.operation, key.market, key.category, key.unit]]);
}

/**
 * Finds the units counted ahead of a line and locks its counter until commit. The count is applied by
 * moveCostVolume. `preceding` is null when the order inside a shared group cannot be known. `latest` means no
 * line was counted after this one, so the units ahead of it are read from the counter as they stand now.
 */
async function placeCostVolume(db: AppDatabase, input: CostInput, rate: CostRate | undefined, quantity: string,
  counted: VolumePosition | undefined) {
  const key = rateKey(input);
  const group = await volumeGroup(db, key, rate);
  const bucket = counted?.bucket ?? volumeBucket(input, group, key);
  const month = counted?.month ?? volumeMonth(input);
  const counter = await lockCostVolume(db, input.environment, bucket, month, counted?.quantity);
  const ownKey = bucket === volumeBucket(input, null, key);
  // A line under its own key in a shared group is also followed by lines counted under the group.
  const latest = !counted || !(group && ownKey) && Number(counter.line_sequence) === counted.sequence;
  const position: VolumePosition = { bucket, month, sequence: counted?.sequence ?? Number(counter.line_sequence) + 1,
    preceding: latest ? counter.behind : counted!.preceding, quantity };
  const placed = { position, latest, returned: counter.returned_quantity };
  if (!group) return { ...placed, preceding: position.preceding as string | null };
  // Usage recorded before any rate named this group is still counted under each member's own key.
  const members = await db.query<Omit<RateKey, "provider" | "model"> & { model: string }>(`
    SELECT DISTINCT product,model,operation,market,category,unit FROM neo_cost_rates WHERE provider=$1 AND volume_group=$2`,
  [input.provider, group]);
  const earlier = (await db.queryOne<{ total: string; others: boolean }>(`
    SELECT (coalesce(sum(quantity),0)+$4::numeric)::text AS total, coalesce(sum(quantity),0) > 0 AS others
    FROM neo_cost_volumes WHERE environment=$1 AND month=$2 AND bucket_key=ANY($3::text[])`,
  [input.environment, month, members.map((member) => volumeBucket(input, null, member)).filter((name) => name !== bucket),
    position.preceding]))!;
  return { ...placed, preceding: ownKey && earlier.others ? null : earlier.total };
}

function moveCostVolume(db: AppDatabase, environment: AppEnv, position: VolumePosition, previous: string) {
  return db.execute(`UPDATE neo_cost_volumes SET quantity=quantity+$4::numeric-$5::numeric,
      returned_quantity=returned_quantity+CASE WHEN line_sequence > $6 THEN greatest($5::numeric-$4::numeric,0) ELSE 0 END,
      line_sequence=greatest(line_sequence,$6)
    WHERE environment=$1 AND bucket_key=$2 AND month=$3`,
  [environment, position.bucket, position.month, position.quantity, previous, position.sequence]);
}

export function adjustCost(db: AppDatabase, input: CostScope & {
  eventId: string; reconciliationRef: string; amountMinor: string; currency: string; quantity?: string;
}) {
  validateReferences(input.reconciliationRef);
  validateCostDecimal(input.amountMinor);
  if (input.quantity !== undefined) validateCostDecimal(input.quantity);
  return db.transaction(async (tx) => {
    await lockCostScope(tx, input);
    const root = await tx.queryOne<{ id: string; provider: string; category: string; occurred_at: Date | string }>(
      `SELECT id,provider,category,occurred_at FROM neo_cost_events
       WHERE id=$1 AND environment=$2 AND scope_key=$3 AND corrects_id IS NULL
         AND ($4::text IS NULL OR participant_id=$4)`,
      [input.eventId, input.environment, costScopeKey(input), input.participantId ?? null]);
    if (!root) throw new Error("Cost event is unavailable.");
    const existing = await tx.queryOne<CostEvent & { corrects_id: string | null }>(`
      SELECT ${eventFields},corrects_id FROM neo_cost_events
      WHERE environment=$1 AND scope_key=$2 AND provider=$3 AND category=$4 AND reconciliation_ref=$5`,
    [input.environment, costScopeKey(input), root.provider, root.category, input.reconciliationRef]);
    if (existing) {
      if (existing.corrects_id !== root.id) throw new Error("Reconciliation reference was already used.");
      return existing;
    }
    const conversion = await fx(tx, input.currency, new Date(root.occurred_at));
    const current = (await tx.queryOne<{ volume_position: VolumePosition | null; quantity: string | null }>(
      "SELECT volume_position,quantity FROM neo_current_cost_events WHERE root_id=$1", [root.id]))!;
    let position = current.volume_position;
    // A charged amount makes an uncounted quantity billable usage. A zero amount with no quantity confirms a waiver.
    const units = input.quantity
      ?? (position && Number(position.quantity) === 0 && Number(input.amountMinor) > 0 ? current.quantity : null);
    if (position && units !== null && (position.sequence || Number(units) > 0)) {
      if (!position.sequence) {
        const counter = await lockCostVolume(tx, input.environment, position.bucket, position.month);
        position = { ...position, sequence: Number(counter.line_sequence) + 1, preceding: counter.behind };
      }
      const previous = position.quantity;
      position = { ...position, quantity: units };
      await moveCostVolume(tx, input.environment, position, previous);
    }
    return (await tx.queryOne<CostEvent>(`INSERT INTO neo_cost_events (
      id,environment,workspace_id,participant_id,task_id,activity_id,conversation_id,correlation_id,source_operation_id,attempt_id,
      retry,capability,provider,product,model,operation,market,category,unit,quantity,free_quantity,currency,amount_minor,rate_id,
      fx_rate_id,fx_ratio,fx_on,occurred_at,disposition,state,outcome,reconciliation_ref,corrects_id,revision,budget_category,avoided_ngn_minor,
      volume_position)
      SELECT $2, environment,workspace_id,participant_id,task_id,activity_id,conversation_id,correlation_id,source_operation_id,
        attempt_id,retry,capability,provider,product,model,operation,market,category,unit,coalesce($3,quantity),
        CASE WHEN $3::numeric IS NULL THEN free_quantity END,$4,$5,rate_id,$6,$7,$8,occurred_at,disposition,'adjusted',
        outcome,$9,root_id,revision+1,budget_category,avoided_ngn_minor,$10::jsonb
        FROM neo_current_cost_events WHERE root_id=$1 RETURNING ${eventFields}`,
    [root.id, randomUUID(), input.quantity ?? null, input.currency, input.amountMinor, conversion.id,
      conversion.ratio, conversion.on, input.reconciliationRef, position ? JSON.stringify(position) : null]))!;
  });
}
