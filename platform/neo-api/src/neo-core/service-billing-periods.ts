import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand } from "../shared/durable-queue";
import { billingBoundary, type BillingPeriodRule } from "./billing-period-calendar";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export type BillingOwner =
  | { kind: "person"; userId: string }
  | { kind: "workspace"; workspaceId: string; actorUserId: string };

type OwnerKey = { workspaceId: string | null; personalId: string | null };
type PlanTerms = BillingPeriodRule & {
  kind: "one_off" | "weekly" | "monthly" | "prepaid" | "trial" | "business";
  audience: "person" | "workspace" | "both";
  capabilities: string[];
  renewal: "none" | "prepaid";
  refundPolicy: string;
  graceHours?: number;
  checkoutHours?: number;
  reminderHours?: number;
};

type Plan = {
  id: string; display_name: string; amount_minor_units: number | null; currency: string | null;
  enabled: boolean; lifecycle_terms: PlanTerms;
};
type Period = {
  id: string; workspace_id: string | null; personal_owner_id: string | null;
  plan_version_id: string; task_ref: string | null; purpose: "start" | "trial" | "renewal" | "upgrade"; predecessor_id: string | null;
  starts_at: Date | null; ends_at: Date | null; grace_ends_at: Date | null;
  calendar_anchor: string | null; calendar_index: number | null;
  paused_at: Date | null; cancelled_at: Date | null; revoked_at: Date | null;
  accepted_invoice_id: string | null; provider_scope: string | null; charge_id: string | null;
};
type Invoice = {
  id: string; workspace_id: string | null; personal_owner_id: string | null;
  service_period_id: string; plan_version_id: string; amount_minor_units: number; currency: string;
  created_at: Date; valid_until: Date; start_rule: "activation" | "renewal";
  period_starts_at: Date | null; period_ends_at: Date | null;
};
type Action =
  | { kind: "buy"; planId: string; taskRef?: string }
  | { kind: "upgrade" | "downgrade" | "trial"; planId: string }
  | { kind: "renew" | "resume" }
  | { kind: "withdraw"; invoiceId: string }
  | { kind: "pause" | "cancel"; when: "now" | "period_end" };

export type VerifiedBillingPayment = {
  invoiceId: string; workspaceId: string | null; personalOwnerId: string | null;
  environment: "local" | "test"; provider: string; account: string; recipient: string; chargeId: string;
  amountMinorUnits: number; currency: string; collectedAt: string;
};

type PaymentReviewReason = "owner_mismatch" | "environment_mismatch" | "payment_binding_mismatch" | "payment_binding_unconfigured"
  | "amount_mismatch" | "currency_mismatch" | "fenced" | "charge_already_allocated" | "charge_under_review"
  | "collection_outside_validity" | "period_superseded" | "legacy_period_active";

type PaymentReviewDisposition =
  | { kind: "payment_hold" | "received" | "evidence_only" | "binding_review" }
  | { kind: "charge_conflict"; conflictingInvoiceId: string };

type ReviewInput = { operationId: string; action: Action; reviewedAt: string };
type Reviewed = {
  operationId: string; action: Action; reviewedAt: string; expiresAt: string;
  plan: string; planId: string; amountMinorUnits: number | null; currency: string | null;
  zone: string; duration: PlanTerms["duration"]; effectiveAt: string | null; effect: string; startsWhenPaid: boolean;
  graceEndsAt: string | null; paidSuccessorEndsAt: string | null; collectionValidUntil: string | null;
  closingInvoiceId: string | null; digest: string;
};

const HOUR = 3_600_000;
const COLLECTION_CLOCK_TOLERANCE_MS = 5_000;
const REMINDER_PROVIDER_TIMEOUT_MS = 10_000;
const OWNER_FILTER = "(workspace_id = $1 OR personal_owner_id = $2)";
const OPERATION = /^[A-Za-z0-9_-]{1,100}$/;
export const NEO_BILLING_REMINDER_COMMAND = "neo_billing_prepaid_reminder";
const REMINDER_DOMAIN = "neo_billing";
const REMINDER_AGGREGATE = "neo_billing_service_period";

type ReminderRecipient = { userId: string; binding: string };
type ResolveReminderRecipient = (db: AppDatabase, owner: OwnerKey) => Promise<ReminderRecipient | undefined>;

export class BillingPeriodError extends Error {
  constructor(public readonly code: "unavailable" | "conflict" | "review_required", message?: string) {
    super(message ?? (code === "unavailable" ? "This subscription is unavailable."
      : code === "review_required" ? "Review and confirm the billing change again." : "This billing change is unavailable."));
  }
}

function atHour(date: Date, hours: number) {
  return new Date(date.getTime() + hours * HOUR);
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function scope(period: Pick<Period, "workspace_id" | "personal_owner_id">): OwnerKey {
  return { workspaceId: period.workspace_id, personalId: period.personal_owner_id };
}

function params(key: OwnerKey) {
  return [key.workspaceId, key.personalId];
}

async function activeUser(tx: AppDatabase, userId: string, lock: boolean) {
  const user = await tx.queryOne(
    `SELECT id FROM users WHERE id = $1 AND identity_state = 'active' AND personal_billing_erased_at IS NULL${lock ? " FOR NO KEY UPDATE" : ""}`, [userId],
  );
  if (!user) throw new BillingPeriodError("unavailable");
}

async function workspace(tx: AppDatabase, workspaceId: string, lock: boolean) {
  const row = await tx.queryOne<{ environment: string; status: string }>(
    `SELECT environment, status FROM neo_workspaces WHERE id = $1${lock ? " FOR KEY SHARE" : ""}`, [workspaceId],
  );
  if (!row || !["local", "test"].includes(row.environment)) throw new BillingPeriodError("unavailable");
  if (lock) await tx.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${workspaceId}`]);
  if (!await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active'", [workspaceId])) {
    throw new BillingPeriodError("unavailable");
  }
  return row.environment;
}

async function ownerKey(tx: AppDatabase, owner: BillingOwner, lock: boolean, create = false): Promise<OwnerKey> {
  if (owner.kind === "workspace") {
    await workspace(tx, owner.workspaceId, lock);
    if (!await tx.queryOne(
      `SELECT id FROM users WHERE id = $1 AND identity_state = 'active'${lock ? " FOR KEY SHARE" : ""}`, [owner.actorUserId],
    )) throw new BillingPeriodError("unavailable");
    try {
      await resolveNeoCoreTenantContext(tx, { workspaceId: owner.workspaceId, actorUserId: owner.actorUserId, permission: "workspace.manage_billing" });
    } catch {
      throw new BillingPeriodError("unavailable");
    }
    return { workspaceId: owner.workspaceId, personalId: null };
  }
  await activeUser(tx, owner.userId, lock);
  const row = await tx.queryOne<{ id: string }>("SELECT id FROM neo_billing_personal_owners WHERE user_id = $1", [owner.userId]);
  if (!row && create) {
    const id = randomUUID();
    await tx.execute("INSERT INTO neo_billing_personal_owners (id,user_id) VALUES ($1,$2)", [id, owner.userId]);
    return { workspaceId: null, personalId: id };
  }
  return { workspaceId: null, personalId: row?.id ?? null };
}

async function lockStoredOwner(tx: AppDatabase, key: OwnerKey) {
  if (key.workspaceId) return await workspace(tx, key.workspaceId, true);
  const row = await tx.queryOne<{ user_id: string | null }>("SELECT user_id FROM neo_billing_personal_owners WHERE id = $1", [key.personalId]);
  if (!row?.user_id) throw new BillingPeriodError("unavailable");
  await activeUser(tx, row.user_id, true);
  if (!await tx.queryOne("SELECT id FROM neo_billing_personal_owners WHERE id = $1 AND user_id = $2", [key.personalId, row.user_id])) {
    throw new BillingPeriodError("unavailable");
  }
  return undefined;
}

function currentPeriod(db: AppDatabase, key: OwnerKey, now: Date) {
  return db.queryOne<Period>(
    `SELECT * FROM neo_billing_service_periods WHERE ${OWNER_FILTER} AND starts_at <= $3
     ORDER BY starts_at DESC, recorded_sequence DESC LIMIT 1`, [...params(key), now],
  );
}

export function effectiveBillingAccess(input: {
  startsAt: Date; endsAt: Date; trialEndsAt?: Date | null; graceEndsAt?: Date | null;
  pausedAt?: Date | null; cancelledAt?: Date | null; lifecycle?: boolean;
}, now: Date) {
  if (input.cancelledAt && now >= input.cancelledAt) return { state: "cancelled", active: false } as const;
  const paused = input.pausedAt && now >= input.pausedAt;
  if (now < input.startsAt) return { state: "pending", active: false } as const;
  if (input.trialEndsAt && now >= input.trialEndsAt) return { state: "expired", active: false } as const;
  if (now >= input.endsAt) {
    return !paused && input.lifecycle && input.graceEndsAt && now < input.graceEndsAt
      ? { state: "grace", active: false } as const : { state: "expired", active: false } as const;
  }
  if (paused) return { state: "paused", active: false } as const;
  if (!input.lifecycle && input.graceEndsAt) {
    return now < input.graceEndsAt ? { state: "grace", active: true } as const : { state: "expired", active: false } as const;
  }
  return { state: input.trialEndsAt ? "trial" : "active", active: true } as const;
}

export function servicePeriodAccess(period: Period, now: Date) {
  if (!period.starts_at || !period.ends_at) return { state: "pending", active: false } as const;
  return effectiveBillingAccess({
    startsAt: period.starts_at, endsAt: period.ends_at, lifecycle: true,
    trialEndsAt: period.purpose === "trial" ? period.ends_at : null,
    graceEndsAt: period.grace_ends_at, pausedAt: period.paused_at, cancelledAt: period.cancelled_at,
  }, now);
}

export async function readWorkspaceLifecyclePeriod(db: AppDatabase, workspaceId: string, now: Date, startsAt?: string) {
  if (startsAt) {
    return await db.queryOne<Period>(
      `SELECT * FROM neo_billing_service_periods WHERE workspace_id = $1 AND starts_at = $2
       ORDER BY recorded_sequence DESC LIMIT 1`, [workspaceId, startsAt],
    );
  }
  return await currentPeriod(db, { workspaceId, personalId: null }, now);
}

async function loadPlan(tx: AppDatabase, id: string): Promise<Plan> {
  const plan = await tx.queryOne<Plan>("SELECT * FROM neo_billing_plan_versions WHERE id = $1 AND lifecycle_terms IS NOT NULL FOR SHARE", [id]);
  if (!plan) throw new BillingPeriodError("conflict");
  const t = plan.lifecycle_terms;
  const validHours = (hours: number | undefined) => hours === undefined || Number.isSafeInteger(hours) && hours > 0 && hours <= 8_760;
  if (!t.duration || !["day", "week", "month", "hour"].includes(t.duration.unit)
    || !["person", "workspace", "both"].includes(t.audience) || !["none", "prepaid"].includes(t.renewal)
    || !Array.isArray(t.capabilities) || t.capabilities.some((item) => typeof item !== "string" || !OPERATION.test(item))
    || typeof t.refundPolicy !== "string" || !t.refundPolicy || typeof t.timeZone !== "string" || !t.timeZone
    || !validHours(t.graceHours) || !validHours(t.checkoutHours) || !validHours(t.reminderHours)
    || (t.kind === "weekly" && t.duration.unit !== "week") || (t.kind === "monthly" && t.duration.unit !== "month")
    || (["trial", "one_off"].includes(t.kind) && t.renewal !== "none")
    || (t.kind === "trial" && plan.amount_minor_units !== 0)
    || (t.kind !== "trial" && (!plan.amount_minor_units || plan.currency !== "NGN" || !t.checkoutHours))) {
    throw new BillingPeriodError("conflict");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: t.timeZone });
    billingBoundary(new Date(0), 1, t);
  } catch {
    throw new BillingPeriodError("conflict");
  }
  return plan;
}

async function priorDecision(tx: AppDatabase, key: OwnerKey, operationId: string) {
  return await tx.queryOne<{ command_digest: string; review_digest: string; state: { periodId: string | null; invoiceId: string | null } }>(
    `SELECT command_digest, review_digest, state FROM neo_billing_subscription_events
     WHERE ${OWNER_FILTER} AND operation_key = $3`, [...params(key), operationId],
  );
}

async function event(tx: AppDatabase, key: OwnerKey, input: {
  id: string; kind: string; planId: string; now: Date; state: unknown; commandDigest?: string; reviewDigest?: string;
}) {
  await tx.execute(
    `INSERT INTO neo_billing_subscription_events
     (workspace_id, personal_owner_id, operation_key, kind, command_digest, plan_version_id, state, recorded_at, review_digest)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...params(key), input.id, input.kind, input.commandDigest ?? digest([input.id, input.kind]), input.planId,
      JSON.stringify(input.state), input.now, input.reviewDigest ?? null],
  );
}

function normalizedAction(action: Action) {
  switch (action.kind) {
    case "buy": return { kind: action.kind, planId: action.planId, taskRef: action.taskRef };
    case "upgrade": case "downgrade": case "trial": return { kind: action.kind, planId: action.planId };
    case "pause": case "cancel":
      if (action.when !== "now" && action.when !== "period_end") throw new BillingPeriodError("conflict");
      return { kind: action.kind, when: action.when };
    case "renew": case "resume": return { kind: action.kind };
    case "withdraw":
      if (typeof action.invoiceId !== "string" || !OPERATION.test(action.invoiceId)) throw new BillingPeriodError("unavailable");
      return { kind: action.kind, invoiceId: action.invoiceId };
    default: throw new BillingPeriodError("conflict");
  }
}

async function prepareReview(tx: AppDatabase, owner: BillingOwner, key: OwnerKey, input: ReviewInput, now: Date, validateTaskOwner?: ServiceBillingOptions["validateTaskOwner"]) {
  const reviewedAt = new Date(input.reviewedAt);
  const expires = new Date(reviewedAt.getTime() + 10 * 60_000);
  if (!OPERATION.test(input.operationId) || !(reviewedAt <= now && now < expires)) throw new BillingPeriodError("review_required");
  const action = normalizedAction(input.action);
  const current = await currentPeriod(tx, key, now);
  const currentAccess = current && servicePeriodAccess(current, now);
  const cancelPending = action.kind === "cancel" && action.when === "now"
    && (!currentAccess || currentAccess.state === "expired" || currentAccess.state === "cancelled");
  const pending = await tx.queryOne<Period & { invoice_id: string }>(
    `SELECT p.*, i.id AS invoice_id FROM neo_billing_service_periods p JOIN neo_billing_invoices i ON i.service_period_id = p.id
     WHERE (p.workspace_id = $1 OR p.personal_owner_id = $2) AND p.starts_at IS NULL AND p.revoked_at IS NULL
       AND ($3::text IS NULL OR i.id = $3) ORDER BY p.recorded_sequence DESC LIMIT 1`,
    [...params(key), action.kind === "withdraw" ? action.invoiceId : null],
  );
  if (action.kind === "withdraw" && !pending) throw new BillingPeriodError("unavailable");
  const period = cancelPending || action.kind === "withdraw" ? pending ?? current : current;
  const access = period && servicePeriodAccess(period, now);
  const future = await tx.queryOne<Period>(
    `SELECT * FROM neo_billing_service_periods WHERE ${OWNER_FILTER} AND starts_at > $3
     AND (cancelled_at IS NULL OR cancelled_at > starts_at) ORDER BY starts_at LIMIT 1`, [...params(key), now],
  );
  const reviewRequired = "planId" in action || action.kind === "renew";
  if (action.kind === "upgrade" && (period?.cancelled_at || period?.paused_at)) {
    throw new BillingPeriodError("conflict", access?.active
      ? "Your current service is scheduled to stop. An upgrade is unavailable during a scheduled pause or cancellation."
      : "Your service has already stopped. An upgrade requires active service.");
  }
  const planId = "planId" in action ? action.planId : period?.plan_version_id;
  if (!planId) throw new BillingPeriodError("unavailable");
  const plan = await loadPlan(tx, planId);
  if (reviewRequired && (!plan.enabled || !["both", owner.kind].includes(plan.lifecycle_terms.audience))) throw new BillingPeriodError("conflict");
  if (reviewRequired && plan.lifecycle_terms.kind === "one_off"
    && (action.kind !== "buy" || !action.taskRef || !OPERATION.test(action.taskRef)
      || !await validateTaskOwner?.(tx, owner, action.taskRef))) throw new BillingPeriodError("conflict");
  if (action.kind === "buy" && action.taskRef && plan.lifecycle_terms.kind !== "one_off") throw new BillingPeriodError("conflict");
  if (reviewRequired && action.kind !== "trial" && plan.lifecycle_terms.kind === "trial") throw new BillingPeriodError("conflict");
  if (reviewRequired && future) throw new BillingPeriodError("conflict");
  const purpose = purchasePurpose(action.kind);
  const predecessor = purpose === "renewal" || purpose === "upgrade" ? current?.id : null;
  if (reviewRequired && await tx.queryOne(
    `SELECT 1 FROM neo_billing_service_periods p JOIN neo_billing_invoices i ON i.service_period_id = p.id
     WHERE (p.workspace_id = $1 OR p.personal_owner_id = $2) AND p.starts_at IS NULL
       AND p.revoked_at IS NULL AND i.valid_until > $3 AND CASE
         WHEN EXISTS (SELECT 1 FROM neo_open_billing_payment_reviews r WHERE r.period_id = p.id)
         THEN p.purpose = $4 AND p.predecessor_id IS NOT DISTINCT FROM $5
           AND p.plan_version_id = $6 AND p.task_ref IS NOT DISTINCT FROM $7
         WHEN EXISTS (SELECT 1 FROM neo_billing_received_payment_reviews r WHERE r.period_id = p.id
           AND NOT r.open) THEN FALSE
         ELSE NOT (
           ($4 IN ('upgrade', 'renewal') AND p.purpose = 'upgrade')
           OR ($8 AND p.purpose = 'renewal')
         )
       END`, [...params(key), now, purpose, predecessor ?? null, plan.id,
      action.kind === "buy" ? action.taskRef ?? null : null, action.kind === "downgrade" || action.kind === "upgrade"],
  )) throw new BillingPeriodError("conflict");
  if (key.workspaceId && !period && await tx.queryOne(
    `SELECT 1 FROM neo_workspace_subscriptions WHERE workspace_id = $1 AND service_period_id IS NULL
     AND period_ends_at > $2 AND status <> 'cancelled'`, [key.workspaceId, now],
  )) throw new BillingPeriodError("conflict");
  if (!reviewRequired && (!period || access?.state === "cancelled" || access?.state === "expired")) throw new BillingPeriodError("conflict");
  if (action.kind === "trial" && (period || plan.lifecycle_terms.kind !== "trial")) throw new BillingPeriodError("conflict");
  if (action.kind === "buy" && (access?.active && period?.purpose !== "trial" || access?.state === "paused")) throw new BillingPeriodError("conflict");
  if (action.kind === "upgrade" && (!access?.active || period?.purpose === "trial")) throw new BillingPeriodError("conflict");
  if ((action.kind === "renew" || action.kind === "downgrade") && (!period || access?.state === "paused"
    || access?.state === "cancelled" || period.paused_at || period.cancelled_at
    || plan.lifecycle_terms.renewal !== "prepaid" || period.purpose === "trial" || plan.lifecycle_terms.kind === "one_off")) {
    throw new BillingPeriodError("conflict");
  }
  if (action.kind === "pause" && action.when === "period_end" && access?.state === "paused") throw new BillingPeriodError("conflict");
  if (action.kind === "resume" && !period?.paused_at) throw new BillingPeriodError("conflict");
  const renewalCutoff = period?.grace_ends_at ?? period?.ends_at;
  const pricedRenewal = purpose === "renewal" && renewalCutoff && reviewedAt < renewalCutoff
    ? await renewalCalendar(tx, period!, plan.lifecycle_terms) : undefined;
  const boundary = pricedRenewal && pricedRenewal.ends > reviewedAt ? period?.ends_at : null;
  const effectiveAt = boundary?.toISOString() ?? ("when" in action && action.when === "period_end" ? period!.ends_at!.toISOString()
    : reviewRequired && action.kind !== "trial" ? null : reviewedAt.toISOString());
  const effect = action.kind === "withdraw" ? "Any payment already received stays with finance for review."
    : action.kind === "pause" ? "Paid time keeps running while paused."
    : action.kind === "cancel" ? cancelPending ? "Stop future payment on the pending order."
      : "Stop access on the reviewed date and stop future renewal now."
    : action.kind === "upgrade" ? "Replace the current service when payment is confirmed. Full price; no automatic credit."
    : boundary ? "Renew from the paid boundary if collected before that boundary or in grace. After expiry outside grace, or if the renewed period has already ended, a full period starts when payment is confirmed."
    : action.kind === "resume" ? "Resume the remaining paid time."
    : action.kind === "trial" ? "Start the reviewed trial." : "Starts when payment is confirmed, for the reviewed duration.";
  const latest = await tx.queryOne<{ sequence: string }>(
    `SELECT recorded_sequence::text AS sequence FROM neo_billing_subscription_events WHERE ${OWNER_FILTER}
     AND kind NOT IN ('renewal_reminder', 'renewal_reminder_dispatch', 'payment_review', 'payment_review_resolved')
     ORDER BY recorded_sequence DESC LIMIT 1`, params(key),
  );
  const details = {
    operationId: input.operationId, action, reviewedAt: reviewedAt.toISOString(), expiresAt: expires.toISOString(),
    plan: plan.display_name, planId: plan.id, amountMinorUnits: reviewRequired ? plan.amount_minor_units : null,
    currency: reviewRequired ? plan.currency : null, zone: plan.lifecycle_terms.timeZone, duration: plan.lifecycle_terms.duration,
    effectiveAt: effectiveAt ?? null,
    effect: pending ? `Close pending order ${pending.invoice_id}. ${effect}` : effect,
    closingInvoiceId: pending?.invoice_id ?? null, startsWhenPaid: reviewRequired && action.kind !== "trial",
    graceEndsAt: boundary ? period?.grace_ends_at?.toISOString() ?? null : null,
    paidSuccessorEndsAt: future?.ends_at?.toISOString() ?? null,
    collectionValidUntil: reviewRequired && action.kind !== "trial" ? atHour(reviewedAt, plan.lifecycle_terms.checkoutHours!).toISOString() : null,
  };
  const identity = owner.kind === "workspace" ? [owner.workspaceId, owner.actorUserId] : [owner.userId];
  const review: Reviewed = { ...details, digest: digest([owner.kind, identity, details, latest?.sequence, period?.id, access?.state]) };
  return { review, plan, period };
}

async function revokePending(tx: AppDatabase, key: OwnerKey, now: Date) {
  await tx.execute(
    `UPDATE neo_billing_service_periods SET revoked_at = $3 WHERE ${OWNER_FILTER} AND starts_at IS NULL AND revoked_at IS NULL`,
    [...params(key), now],
  );
}

async function recordStoppedPaidSuccessors(tx: AppDatabase, key: OwnerKey, periods: Period[], now: Date) {
  for (const period of periods) {
    if (!period.accepted_invoice_id || !period.starts_at || period.starts_at <= now || !period.cancelled_at) continue;
    const id = `paid-stop-${period.id}`;
    if (await priorDecision(tx, key, id)) continue;
    await event(tx, key, { id, kind: "paid_period_stopped", planId: period.plan_version_id, now,
      state: { periodId: period.id, invoiceId: period.accepted_invoice_id, chargeId: period.charge_id,
        providerScope: period.provider_scope, stoppedAt: period.cancelled_at } });
  }
}

async function syncProjection(tx: AppDatabase, key: OwnerKey, period: Period, now: Date) {
  const ownerColumn = key.workspaceId ? "workspace_id" : "personal_owner_id";
  const seedCapacity = key.workspaceId && !await tx.queryOne(
    "SELECT 1 FROM neo_workspace_subscriptions WHERE workspace_id = $1", [key.workspaceId],
  );
  await tx.execute(
    `INSERT INTO neo_workspace_subscriptions
     (workspace_id,personal_owner_id,service_period_id,plan_version_id,status,period_starts_at,period_ends_at,trial_ends_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (${ownerColumn}) DO UPDATE SET service_period_id = EXCLUDED.service_period_id,
       plan_version_id = EXCLUDED.plan_version_id, status = EXCLUDED.status, period_starts_at = EXCLUDED.period_starts_at,
       period_ends_at = EXCLUDED.period_ends_at, trial_ends_at = EXCLUDED.trial_ends_at,
       grace_ends_at = NULL, cancel_at_period_end = FALSE, updated_at = EXCLUDED.updated_at`,
    [...params(key), period.id, period.plan_version_id, period.purpose === "trial" ? "trial" : "active",
      period.starts_at, period.ends_at, period.purpose === "trial" ? period.ends_at : null, now],
  );
  if (seedCapacity) await tx.execute("SELECT seed_neo_billing_capacity($1, $2)", [key.workspaceId, now.toISOString()]);
}

async function renewalCalendar(tx: AppDatabase, previous: Period, terms: PlanTerms) {
  const prior = (await loadPlan(tx, previous.plan_version_id)).lifecycle_terms;
  const sameRule = prior.timeZone === terms.timeZone && prior.duration.unit === terms.duration.unit;
  const anchor = sameRule ? new Date(previous.calendar_anchor!) : previous.ends_at!;
  const index = sameRule ? previous.calendar_index! + prior.duration.count : 0;
  const ends = billingBoundary(anchor, index + terms.duration.count, { ...terms, duration: { ...terms.duration, count: 1 } });
  return { anchor, index, ends };
}

function purchasePurpose(kind: Action["kind"]): Period["purpose"] {
  if (kind === "renew" || kind === "downgrade") return "renewal";
  return kind === "upgrade" || kind === "trial" ? kind : "start";
}

async function createPeriod(tx: AppDatabase, key: OwnerKey, review: Reviewed, plan: Plan, previous: Period | undefined, now: Date) {
  const id = randomUUID();
  const purpose = purchasePurpose(review.action.kind);
  const predecessor = purpose === "upgrade" || purpose === "renewal" ? previous!.id : null;
  const trial = purpose === "trial";
  const ends = trial ? billingBoundary(now, 1, plan.lifecycle_terms) : null;
  await revokePending(tx, key, now);
  const period = (await tx.queryOne<Period>(
    `INSERT INTO neo_billing_service_periods
       (id,workspace_id,personal_owner_id,plan_version_id,predecessor_id,purpose,starts_at,ends_at,calendar_anchor,calendar_index,task_ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [id, ...params(key), plan.id, predecessor, purpose, trial ? now : null, ends, trial ? now.toISOString() : null, trial ? 0 : null, review.action.kind === "buy" ? review.action.taskRef ?? null : null],
  ))!;
  if (trial) {
    await syncProjection(tx, key, period, now);
    return { periodId: id, invoiceId: null };
  }
  if (purpose === "renewal" && predecessor && await tx.queryOne(
    "SELECT 1 FROM neo_billing_service_periods WHERE predecessor_id = $1 AND purpose = 'renewal' AND starts_at IS NOT NULL",
    [predecessor],
  )) throw new BillingPeriodError("conflict");
  const priorDates = purpose === "renewal" && review.effectiveAt ? previous! : null;
  const proposed = priorDates ? (await renewalCalendar(tx, priorDates, plan.lifecycle_terms)).ends : null;
  const invoice = randomUUID();
  await tx.execute(
    `INSERT INTO neo_billing_invoices
       (id,workspace_id,personal_owner_id,service_period_id,plan_version_id,period_starts_at,period_ends_at,
        amount_minor_units,currency,created_at,start_rule,valid_until)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [invoice, ...params(key), id, plan.id, priorDates?.ends_at ?? null,
      proposed,
      plan.amount_minor_units, plan.currency, now, priorDates ? "renewal" : "activation", review.collectionValidUntil],
  );
  return { periodId: id, invoiceId: invoice };
}

type ServiceBillingOptions = {
  clock?: () => Date;
  paymentBinding?: Pick<VerifiedBillingPayment, "environment" | "provider" | "account" | "recipient">;
  lookupVerifiedPayment?: (db: AppDatabase, reference: string) => Promise<VerifiedBillingPayment | undefined>;
  // #496 resolution must only read the task row: its erasure workflow locks tasks before users.
  validateTaskOwner?: (db: AppDatabase, owner: BillingOwner, taskRef: string) => Promise<boolean>;
  lookupFailedRenewal?: (db: AppDatabase, reference: string) => Promise<{ invoiceId: string; attemptId: string } | undefined>;
};

export function createNeoServiceBilling(db: AppDatabase, options: ServiceBillingOptions = {}) {
  const clock = options.clock ?? (() => new Date());

  return {
    async read(owner: BillingOwner) {
      return db.transaction(async (tx) => {
        const key = await ownerKey(tx, owner, true);
        const now = clock();
        const period = await currentPeriod(tx, key, now);
        const pending = await tx.queryOne<{ invoiceId: string; validUntil: Date; failed: boolean }>(
          `SELECT i.id AS "invoiceId", i.valid_until AS "validUntil",
             EXISTS (SELECT 1 FROM neo_billing_subscription_events e
              WHERE e.kind = 'renewal_failed' AND e.state->>'periodId' = p.id) AS failed
           FROM neo_billing_service_periods p JOIN neo_billing_invoices i ON i.service_period_id = p.id
           WHERE (p.workspace_id = $1 OR p.personal_owner_id = $2) AND p.starts_at IS NULL
             AND p.revoked_at IS NULL AND i.valid_until > $3
           ORDER BY p.recorded_sequence DESC LIMIT 1`, [...params(key), now],
        );
        const reviews = await tx.query<{
          invoiceId: string; chargeId: string; amountMinorUnits: number; currency: string;
          open: boolean; paid: boolean; canWithdrawPayment: boolean;
        }>(
          `SELECT r.invoice_id AS "invoiceId", r.charge_id AS "chargeId", r.amount_minor_units AS "amountMinorUnits", r.currency,
                  r.open, p.accepted_invoice_id IS NOT NULL AS paid,
                  p.starts_at IS NULL AND p.revoked_at IS NULL AS "canWithdrawPayment"
           FROM neo_billing_received_payment_reviews r JOIN neo_billing_service_periods p ON p.id = r.period_id
           WHERE (r.workspace_id = $1 OR r.personal_owner_id = $2)
           ORDER BY r.open DESC, r.recorded_sequence DESC`, params(key),
        );
        const future = await tx.queryOne<{ starts_at: Date }>(
          `SELECT starts_at FROM neo_billing_service_periods WHERE ${OWNER_FILTER} AND starts_at > $3
           AND (cancelled_at IS NULL OR cancelled_at > starts_at) ORDER BY starts_at LIMIT 1`, [...params(key), now],
        );
        if (!period && !pending && !future && !reviews.length) throw new BillingPeriodError("unavailable");
        const plan = period ? await loadPlan(tx, period.plan_version_id) : undefined;
        const pendingReview = pending && reviews.find(({ invoiceId }) => invoiceId === pending.invoiceId);
        const endsAt = period?.cancelled_at && period.ends_at && period.cancelled_at < period.ends_at
          ? period.cancelled_at : period?.ends_at;
        return {
          plan: plan?.display_name, periodId: period?.id, endsAt: endsAt?.toISOString(),
          access: period ? servicePeriodAccess(period, now).state : future ? "pending" : "none",
          pendingOrder: pending ? { invoiceId: pending.invoiceId, validUntil: pending.validUntil.toISOString(),
            payment: pendingReview ? pendingReview.open ? "received_under_review" : "received_review_closed"
              : pending.failed ? "failed" : "pending" } : undefined,
          canWithdrawPayment: Boolean(pending),
          paymentReviews: reviews.map(({ invoiceId, chargeId, amountMinorUnits, currency, open, paid, canWithdrawPayment }) => ({
            invoiceId, chargeId, amountMinorUnits, currency, canWithdrawPayment,
            status: open ? "received_under_review" : "received_review_closed",
            message: open ? paid ? "An extra payment is under review." : "Payment received. This invoice is under review."
              : "Payment received. Review closed for this invoice.",
          })),
          scheduledStartsAt: future?.starts_at.toISOString(),
        };
      });
    },

    async preview(owner: BillingOwner, operationId: string, action: Action) {
      return db.transaction(async (tx) => {
        const key = await ownerKey(tx, owner, true);
        const now = clock();
        return (await prepareReview(tx, owner, key, { operationId, action, reviewedAt: now.toISOString() }, now, options.validateTaskOwner)).review;
      });
    },

    // The activity adapter calls this only after consuming the actor's explicit confirmation.
    async confirm(owner: BillingOwner, input: ReviewInput & { digest: string }) {
      return db.transaction(async (tx) => {
        const key = await ownerKey(tx, owner, true, true);
        const actor = owner.kind === "workspace" ? owner.actorUserId : owner.userId;
        const commandDigest = digest([actor, normalizedAction(input.action), input.reviewedAt]);
        const prior = await priorDecision(tx, key, input.operationId);
        if (prior) {
          if (prior.command_digest !== commandDigest || prior.review_digest !== input.digest) throw new BillingPeriodError("review_required");
          return { ...prior.state, replay: true };
        }
        const now = clock();
        const { review, plan, period } = await prepareReview(tx, owner, key, input, now, options.validateTaskOwner);
        if (review.digest !== input.digest) throw new BillingPeriodError("review_required");
        const action = review.action;
        let result: { periodId: string | null; invoiceId: string | null };
        if (action.kind === "withdraw") {
          await tx.execute(
            "UPDATE neo_billing_service_periods SET revoked_at = $2 WHERE id = $1 AND starts_at IS NULL AND revoked_at IS NULL",
            [period!.id, now],
          );
          result = { periodId: period!.id, invoiceId: action.invoiceId };
        } else if (action.kind === "pause" || action.kind === "cancel" || action.kind === "resume") {
          if (action.kind === "resume" && !servicePeriodAccess({ ...period!, paused_at: null }, now).active) {
            throw new BillingPeriodError("conflict");
          }
          const date = action.kind === "resume" ? null : "when" in action && action.when === "now" ? now : period!.ends_at;
          const assignment = action.kind === "cancel" ? "cancelled_at = LEAST(cancelled_at, $4)" : "paused_at = $4";
          const stopped = await tx.query<Period>(
            `UPDATE neo_billing_service_periods SET ${assignment}
             WHERE ${OWNER_FILTER} AND (id = $3 OR (starts_at > $5 AND cancelled_at IS NULL)) RETURNING *`,
            [...params(key), period!.id, date, now],
          );
          if (action.kind === "cancel") await recordStoppedPaidSuccessors(tx, key, stopped, now);
          await revokePending(tx, key, now);
          result = { periodId: period!.id, invoiceId: null };
        } else {
          result = await createPeriod(tx, key, review, plan, period, now);
        }
        await event(tx, key, { id: input.operationId, kind: "reviewed_change", planId: plan.id, now,
          state: { ...result, action: action.kind, effectiveAt: review.effectiveAt }, commandDigest, reviewDigest: input.digest });
        if (key.workspaceId && owner.kind === "workspace") {
          await recordNeoWorkspaceAuditEvent(tx, {
            workspaceId: key.workspaceId, actor: { type: "user", userId: owner.actorUserId },
            action: `neo.billing.${action.kind}`, subjectType: "neo_billing_service_period", subjectId: result.periodId!,
            now: now.toISOString(), metadata: { planVersionId: plan.id, effectiveAt: review.effectiveAt },
          });
        }
        return { ...result, replay: false };
      });
    },

    async recordVerifiedRenewalFailure(reference: string) {
      return db.transaction(async (tx) => {
        const failure = await options.lookupFailedRenewal?.(tx, reference);
        if (!failure) return false;
        const invoice = await tx.queryOne<Invoice>(`SELECT i.* FROM neo_billing_invoices i JOIN neo_billing_service_periods p ON p.id = i.service_period_id
           WHERE i.id = $1 AND p.purpose = 'renewal'`, [failure.invoiceId]);
        if (!invoice) return false;
        const key = scope(invoice);
        try {
          await lockStoredOwner(tx, key);
        } catch (error) {
          if (error instanceof BillingPeriodError) return false;
          throw error;
        }
        const period = (await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE id = $1 FOR UPDATE", [invoice.service_period_id]))!;
        const id = `renewal-failed-${digest([invoice.id, failure.attemptId])}`;
        if (period.starts_at || period.revoked_at || await priorDecision(tx, key, id)) return false;
        await event(tx, key, { id, kind: "renewal_failed", planId: invoice.plan_version_id, now: clock(),
          state: { periodId: period.id, invoiceId: invoice.id } });
        return true;
      });
    },

    // #544 calls inside its transaction, with a lookup backed by authorized evidence, never the callback body.
    async applyVerifiedServicePeriod(reference: string) {
      return db.transaction(async (tx) => {
        const evidence = await options.lookupVerifiedPayment?.(tx, reference);
        if (!evidence) return { outcome: "refused", reason: "evidence_unavailable" } as const;
        const invoice = await tx.queryOne<Invoice>("SELECT * FROM neo_billing_invoices WHERE id = $1 AND service_period_id IS NOT NULL", [evidence.invoiceId]);
        // #544 retains the source evidence and disposition when there is no Neo invoice to attach it to.
        if (!invoice) return { outcome: "reconcile", reason: "invoice_unavailable" } as const;
        const key = scope(invoice);
        const providerScope = JSON.stringify([evidence.environment, evidence.provider, evidence.account]);
        let ownerUnavailable = false;
        let ownerEnvironment: string | undefined;
        try {
          ownerEnvironment = await lockStoredOwner(tx, key);
        } catch (error) {
          if (!(error instanceof BillingPeriodError)) throw error;
          ownerUnavailable = true;
        }
        await tx.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["neo-billing-charge", providerScope, evidence.chargeId])]);
        const now = clock();
        const period = (await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE id = $1 FOR UPDATE", [invoice.service_period_id]))!;
        const reviewKey = digest([providerScope, evidence.chargeId || reference, invoice.id]);
        const reviewId = `payment-review-${reviewKey}`;
        const bindingReviewId = `payment-binding-${reviewKey}`;
        const reviewReason = async (id: string) => (await tx.queryOne<{ reason: PaymentReviewReason }>(
          `SELECT state->>'reason' AS reason FROM neo_billing_subscription_events WHERE ${OWNER_FILTER} AND operation_key = $3`,
          [...params(key), id],
        ))?.reason;
        const markReview = async (reason: PaymentReviewReason, disposition: PaymentReviewDisposition = { kind: "payment_hold" }) => {
          const id = disposition.kind === "binding_review" ? bindingReviewId
            : disposition.kind === "charge_conflict" ? `payment-conflict-${reviewKey}` : reviewId;
          const storedReason = await reviewReason(id);
          if (!storedReason) {
            await event(tx, key, { id, kind: "payment_review", planId: invoice.plan_version_id, now,
              state: { periodId: period.id, invoiceId: invoice.id, reason, evidenceReference: reference,
                providerScope, chargeId: evidence.chargeId, amountMinorUnits: evidence.amountMinorUnits, currency: evidence.currency,
                conflictingInvoiceId: disposition.kind === "charge_conflict" ? disposition.conflictingInvoiceId : undefined,
                receivedPayment: disposition.kind !== "evidence_only" && disposition.kind !== "charge_conflict",
                blocksPayment: disposition.kind === "payment_hold" && !period.starts_at } });
          }
          return { outcome: "reconcile", reason: storedReason ?? reason } as const;
        };
        if (invoice.workspace_id !== evidence.workspaceId || invoice.personal_owner_id !== evidence.personalOwnerId) {
          return await markReview("owner_mismatch", { kind: "evidence_only" });
        }
        const used = await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE provider_scope = $1 AND charge_id = $2", [providerScope, evidence.chargeId]);
        if (used) {
          if (used.id !== period.id || used.accepted_invoice_id !== invoice.id) {
            return await markReview("charge_already_allocated", { kind: "evidence_only" });
          }
          if (invoice.amount_minor_units !== evidence.amountMinorUnits) return { outcome: "refused", reason: "amount_mismatch" } as const;
          if (invoice.currency !== evidence.currency) return { outcome: "refused", reason: "currency_mismatch" } as const;
          return { outcome: "replay", periodId: used.id, startsAt: used.starts_at!.toISOString(), endsAt: used.ends_at!.toISOString() } as const;
        }
        const recordedReason = await reviewReason(reviewId);
        if (recordedReason) return { outcome: "reconcile", reason: recordedReason } as const;
        const bindingReview = await tx.queryOne<{ reason: PaymentReviewReason; open: boolean }>(
          `SELECT reason, open FROM neo_billing_received_payment_reviews WHERE ${OWNER_FILTER} AND operation_key = $3`,
          [...params(key), bindingReviewId],
        );
        if (bindingReview && !bindingReview.open) return { outcome: "reconcile", reason: bindingReview.reason } as const;
        if (!evidence.chargeId) return await markReview("payment_binding_mismatch", { kind: "evidence_only" });
        const competing = await tx.queryOne<{ invoiceId: string }>(
          `SELECT invoice_id AS "invoiceId" FROM neo_open_billing_payment_reviews
           WHERE provider_scope = $1 AND charge_id = $2 AND invoice_id <> $3
           ORDER BY recorded_sequence LIMIT 1`, [providerScope, evidence.chargeId, invoice.id],
        );
        if (competing) {
          return await markReview("charge_under_review", { kind: "charge_conflict", conflictingInvoiceId: competing.invoiceId });
        }
        const binding = options.paymentBinding;
        if (!binding) return await markReview("payment_binding_unconfigured", { kind: "binding_review" });
        if (evidence.environment !== binding.environment || (ownerEnvironment && ownerEnvironment !== evidence.environment)) {
          return await markReview("environment_mismatch", { kind: "binding_review" });
        }
        if (evidence.provider !== binding.provider || evidence.account !== binding.account || evidence.recipient !== binding.recipient
          || !binding.provider || !binding.account || !binding.recipient) {
          return await markReview("payment_binding_mismatch", { kind: "binding_review" });
        }
        if (bindingReview) {
          const resolutionId = `binding-resolved-${reviewKey}`;
          // A finance close can win after the open review was read.
          const resolution = await tx.execute(
            `INSERT INTO neo_billing_subscription_events
               (workspace_id, personal_owner_id, operation_key, kind, command_digest, plan_version_id, state, recorded_at)
             VALUES ($1,$2,$3,'payment_review_resolved',$4,$5,$6,$7)
             ON CONFLICT ((state->>'reviewOperationId'), workspace_id, personal_owner_id)
             WHERE kind = 'payment_review_resolved' DO NOTHING`,
            [...params(key), resolutionId, digest([resolutionId, "payment_review_resolved"]), invoice.plan_version_id,
              JSON.stringify({ reviewOperationId: bindingReviewId, reason: "binding_verified" }), now],
          );
          if (!resolution.changes) return { outcome: "reconcile", reason: bindingReview.reason } as const;
        }
        if (invoice.amount_minor_units !== evidence.amountMinorUnits) return await markReview("amount_mismatch");
        if (invoice.currency !== evidence.currency) return await markReview("currency_mismatch");
        if (period.accepted_invoice_id) return await markReview("charge_already_allocated", { kind: "received" });
        if (ownerUnavailable || period.revoked_at) return await markReview("fenced");
        const collected = new Date(evidence.collectedAt);
        if (!(collected.getTime() >= invoice.created_at.getTime() - COLLECTION_CLOCK_TOLERANCE_MS
          && collected.getTime() <= now.getTime() + COLLECTION_CLOCK_TOLERANCE_MS && collected < invoice.valid_until)) {
          return await markReview("collection_outside_validity");
        }
        const plan = await loadPlan(tx, invoice.plan_version_id);
        const previous = period.predecessor_id
          ? await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE id = $1 FOR UPDATE", [period.predecessor_id])
          : undefined;
        if (previous?.cancelled_at || previous?.paused_at) return await markReview("fenced");
        const latest = await currentPeriod(tx, key, now);
        if (latest && previous && latest.id !== previous.id) return await markReview("period_superseded");
        if (!latest && key.workspaceId && await tx.queryOne(
          `SELECT 1 FROM neo_workspace_subscriptions WHERE workspace_id = $1 AND service_period_id IS NULL
           AND status <> 'cancelled' AND period_ends_at > $2`, [key.workspaceId, now],
        )) return await markReview("legacy_period_active");
        const contiguous = invoice.start_rule === "renewal" && previous && invoice.period_ends_at! > now
          && (now < previous.ends_at! || collected < previous.ends_at! || previous.grace_ends_at && collected < previous.grace_ends_at);
        const starts = contiguous ? invoice.period_starts_at! : now;
        const nextRule = contiguous ? await renewalCalendar(tx, previous, plan.lifecycle_terms) : undefined;
        const anchor = nextRule?.anchor ?? starts;
        const index = nextRule?.index ?? 0;
        const ends = contiguous ? invoice.period_ends_at! : billingBoundary(anchor, 1, plan.lifecycle_terms);
        if (latest && !previous && servicePeriodAccess(latest, now).active && latest.purpose !== "trial") return await markReview("period_superseded");
        if (latest && (period.purpose === "upgrade" || latest.purpose === "trial")) {
          await tx.execute("UPDATE neo_billing_service_periods SET cancelled_at = LEAST(cancelled_at, $2) WHERE id = $1", [latest.id, starts]);
        }
        const grace = plan.lifecycle_terms.graceHours && plan.lifecycle_terms.renewal === "prepaid"
          ? atHour(ends, plan.lifecycle_terms.graceHours) : null;
        const applied = (await tx.queryOne<Period>(
          `UPDATE neo_billing_service_periods SET starts_at = $2, ends_at = $3, calendar_anchor = $4, calendar_index = $5,
             grace_ends_at = $6, accepted_invoice_id = $7, provider_scope = $8, charge_id = $9 WHERE id = $1 RETURNING *`,
          [period.id, starts, ends, anchor.toISOString(), index, grace, invoice.id, providerScope, evidence.chargeId],
        ))!;
        await syncProjection(tx, key, applied, now);
        await event(tx, key, { id: `activation-${period.id}`, kind: "period_activated", planId: plan.id, now,
          state: { periodId: period.id, invoiceId: invoice.id, startsAt: starts.toISOString(), endsAt: ends.toISOString() } });
        return { outcome: "activated", periodId: period.id, startsAt: starts.toISOString(), endsAt: ends.toISOString() } as const;
      });
    },

    async checkFunding(owner: BillingOwner, capability: string, taskRef?: string) {
      return db.transaction(async (tx) => {
        let key: OwnerKey;
        try {
          key = await ownerKey(tx, owner, true);
        } catch (error) {
          if (!(error instanceof BillingPeriodError)) throw error;
          return { allowed: false } as const;
        }
        const now = clock();
        const period = await currentPeriod(tx, key, now);
        if (!period || !servicePeriodAccess(period, now).active || period.purpose === "trial") return { allowed: false } as const;
        const plan = await loadPlan(tx, period.plan_version_id);
        return plan.lifecycle_terms.capabilities.includes(capability)
          && (!period.task_ref || period.task_ref === taskRef && await options.validateTaskOwner?.(tx, owner, period.task_ref))
          ? { allowed: true, periodId: period.id, planVersionId: plan.id, endsAt: period.ends_at!.toISOString() } as const
          : { allowed: false } as const;
      });
    },
  };
}

async function lockReminderScope(tx: AppDatabase, periodId: string) {
  const candidate = await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE id = $1", [periodId]);
  if (!candidate) return;
  const key = scope(candidate);
  try {
    await lockStoredOwner(tx, key);
  } catch (error) {
    if (error instanceof BillingPeriodError) return;
    throw error;
  }
  const period = await tx.queryOne<Period>("SELECT * FROM neo_billing_service_periods WHERE id = $1 FOR UPDATE", [periodId]);
  return period && { key, period };
}

async function reminderEligible(tx: AppDatabase, record: NonNullable<Awaited<ReturnType<typeof lockReminderScope>>>, now: Date) {
  const { key, period } = record;
  if (!period.ends_at || period.paused_at || period.cancelled_at || period.purpose === "trial"
    || !servicePeriodAccess(period, now).active || (await currentPeriod(tx, key, now))?.id !== period.id) return;
  const plan = await loadPlan(tx, period.plan_version_id);
  if (!plan.enabled || plan.lifecycle_terms.renewal !== "prepaid" || !plan.lifecycle_terms.reminderHours) return;
  const dueAt = atHour(period.ends_at, -plan.lifecycle_terms.reminderHours);
  if (await tx.queryOne(
    `SELECT 1 FROM neo_billing_service_periods p WHERE p.predecessor_id = $1
      AND (p.starts_at IS NOT NULL OR (p.revoked_at IS NULL AND EXISTS (
        SELECT 1 FROM neo_open_billing_payment_reviews r JOIN neo_billing_invoices i ON i.id = r.invoice_id
        WHERE r.period_id = p.id AND i.valid_until > $2
      )))`, [period.id, now],
  )) return;
  return { plan, dueAt };
}

async function authorizedReminderRecipient(tx: AppDatabase, key: OwnerKey, resolve: ResolveReminderRecipient) {
  const target = await resolve(tx, key);
  if (!target?.binding || !await tx.queryOne(
    "SELECT id FROM users WHERE id = $1 AND identity_state = 'active' AND personal_billing_erased_at IS NULL FOR SHARE",
    [target.userId],
  )) return;
  if (key.workspaceId) {
    try {
      await resolveNeoCoreTenantContext(tx, { workspaceId: key.workspaceId, actorUserId: target.userId, permission: "workspace.manage_billing" });
    } catch {
      return;
    }
  } else if (!await tx.queryOne("SELECT id FROM neo_billing_personal_owners WHERE id = $1 AND user_id = $2", [key.personalId, target.userId])) {
    return;
  }
  return target;
}

export async function enqueuePrepaidBillingReminder(db: AppDatabase, periodId: string, now: Date, recipient: ResolveReminderRecipient) {
  return db.transaction(async (tx) => {
    const record = await lockReminderScope(tx, periodId);
    if (!record) return "suppressed" as const;
    const { key, period } = record;
    const id = `reminder-${period.id}`;
    if (await priorDecision(tx, key, id)) return "replay" as const;
    const eligibility = await reminderEligible(tx, record, now);
    if (!eligibility || now < eligibility.dueAt) return "not_due" as const;
    const target = await authorizedReminderRecipient(tx, key, recipient);
    if (target) {
      await enqueueOutboxCommand(tx, {
        tenantId: key.workspaceId ?? "neo", domain: REMINDER_DOMAIN, commandContractVersion: "neo-billing-reminder-v1",
        commandType: NEO_BILLING_REMINDER_COMMAND, provider: "whatsapp", aggregateType: REMINDER_AGGREGATE,
        aggregateId: period.id, payload: { periodId: period.id, recipientUserId: target.userId, binding: target.binding },
        idempotencyKey: id, orderingSequence: 1, now: now.toISOString(),
      });
    }
    await event(tx, key, { id, kind: "renewal_reminder", planId: eligibility.plan.id, now,
      state: { periodId: period.id, outcome: target ? "queued" : "suppressed" } });
    return target ? "queued" as const : "suppressed" as const;
  });
}

// The outbox handler supplies a current consent/binding resolver and the existing idempotent sender.
// Commit the last consent check before dispatch. The sender forwards timeoutMs to its provider command context.
export async function deliverPrepaidBillingReminder<T>(
  db: AppDatabase, payload: { periodId: string; recipientUserId: string; binding: string }, now: Date,
  recipient: ResolveReminderRecipient, dispatch: (target: ReminderRecipient, key: string, timeoutMs: number) => Promise<T>,
) {
  const approved = await db.transaction(async (tx) => {
    const record = await lockReminderScope(tx, payload.periodId);
    if (!record || !await reminderEligible(tx, record, now)) return undefined;
    const id = `reminder-${payload.periodId}`;
    const marker = await tx.queryOne<{ state: { outcome: string } }>(
      `SELECT state FROM neo_billing_subscription_events WHERE ${OWNER_FILTER} AND operation_key = $3 AND kind = 'renewal_reminder'`,
      [...params(record.key), id],
    );
    if (marker?.state.outcome !== "queued") return undefined;
    const target = await authorizedReminderRecipient(tx, record.key, recipient);
    if (!target || target.userId !== payload.recipientUserId || target.binding !== payload.binding) {
      return undefined;
    }
    const dispatchId = `dispatch-${id}`;
    if (!await priorDecision(tx, record.key, dispatchId)) {
      await event(tx, record.key, { id: dispatchId, kind: "renewal_reminder_dispatch",
        planId: record.period.plan_version_id, now, state: { periodId: payload.periodId } });
    }
    return { target, id };
  }, { requireTopLevel: true });
  if (!approved) return { outcome: "suppressed" } as const;
  return { outcome: "dispatched", result: await dispatch(approved.target, approved.id, REMINDER_PROVIDER_TIMEOUT_MS) } as const;
}

export async function recordBillingPeriodExpiry(db: AppDatabase, periodId: string, now: Date) {
  return db.transaction(async (tx) => {
    const record = await lockReminderScope(tx, periodId);
    if (!record || servicePeriodAccess(record.period, now).state !== "expired") return false;
    const id = `expiry-${periodId}`;
    if (await priorDecision(tx, record.key, id)) return false;
    await event(tx, record.key, { id, kind: "period_expired", planId: record.period.plan_version_id, now, state: { periodId } });
    return true;
  });
}

export async function erasePersonalServiceBilling(db: AppDatabase, userId: string, now: string) {
  return db.transaction(async (tx) => {
    await tx.execute("UPDATE users SET personal_billing_erased_at = COALESCE(personal_billing_erased_at, $2) WHERE id = $1", [userId, now]);
    const owner = await tx.queryOne<{ id: string }>("SELECT id FROM neo_billing_personal_owners WHERE user_id = $1 FOR UPDATE", [userId]);
    if (owner) {
      const at = new Date(now);
      const stopped = await tx.query<Period>(
        `UPDATE neo_billing_service_periods SET cancelled_at = LEAST(cancelled_at, $2), task_ref = NULL,
           revoked_at = CASE WHEN starts_at IS NULL THEN COALESCE(revoked_at, $2) ELSE revoked_at END
         WHERE personal_owner_id = $1 RETURNING *`,
        [owner.id, at],
      );
      await recordStoppedPaidSuccessors(tx, { workspaceId: null, personalId: owner.id }, stopped, at);
      const period = await currentPeriod(tx, { workspaceId: null, personalId: owner.id }, at);
      if (period) {
        await event(tx, { workspaceId: null, personalId: owner.id }, {
          id: `erasure-${owner.id}`, kind: "personal_erasure", planId: period.plan_version_id, now: at, state: { periodId: period.id },
        });
      }
    }
    await tx.execute(
      `UPDATE outbox_commands SET canonical_payload_json = '{}', response_json = NULL, error_message = NULL,
         privacy_erased_at = $4, status = CASE WHEN status IN ('pending','retry') THEN 'cancelled' ELSE status END,
         updated_at = $4
       WHERE domain = $1 AND aggregate_type = $2 AND privacy_erased_at IS NULL
         AND (aggregate_id IN (SELECT id FROM neo_billing_service_periods WHERE personal_owner_id = $3)
           OR canonical_payload_json::jsonb->>'recipientUserId' = $5)`,
      [REMINDER_DOMAIN, REMINDER_AGGREGATE, owner?.id ?? null, now, userId],
    );
    if (owner) await tx.execute("UPDATE neo_billing_personal_owners SET user_id = NULL, erased_at = $2 WHERE id = $1", [owner.id, now]);
  });
}
