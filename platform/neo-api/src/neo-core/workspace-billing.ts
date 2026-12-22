import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { renderNeoDocument, type NeoDocumentLine } from "./document-templates";
import { effectiveBillingAccess, readWorkspaceLifecyclePeriod, servicePeriodAccess } from "./service-billing-periods";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export { createNeoServiceBilling } from "./service-billing-periods";

export const NEO_BILLING_METRICS = ["messages", "storage_bytes", "ai_units", "team_seats", "automation_runs"] as const;
type Metric = typeof NEO_BILLING_METRICS[number];
const USAGE_LABELS: Record<Metric, string> = {
  messages: "Messages", storage_bytes: "Storage bytes", ai_units: "AI units", team_seats: "Active seats", automation_runs: "Automation runs",
};
type State = "trial" | "active" | "overdue" | "cancelled";
type LifecyclePeriod = NonNullable<Awaited<ReturnType<typeof readWorkspaceLifecyclePeriod>>>;
type BillingWindow = { startsAt: string; endsAt: string };
type Transition =
  | { kind: "start_trial"; planVersionId: string; period: BillingWindow; trialEndsAt: string }
  | { kind: "activate"; planVersionId: string; period: BillingWindow }
  | { kind: "change_plan"; planVersionId: string }
  | { kind: "overdue"; graceEndsAt: string }
  | { kind: "renew"; period: BillingWindow }
  | { kind: "cancel" | "resume" };
type Subscription = {
  workspace_id: string; plan_version_id: string; status: State; period_starts_at: Date | string; period_ends_at: Date | string;
  trial_ends_at: Date | string | null; grace_ends_at: Date | string | null; cancel_at_period_end: boolean;
  service_period_id?: string | null; lifecycle?: LifecyclePeriod;
};
type UsageInput = { workspaceId: string; source: string; operationId: string; metric: Metric; delta: number };
type BillingActor = { workspaceId: string; actorUserId: string };
type BillingChange = BillingActor & { operationId: string; transition: Transition };
type PlanTerms = { display_name: string; version: number; limits: Partial<Record<Metric, number>>;
  amount_minor_units: number | null; currency: string | null; enabled: boolean };
type BillingWorkspace = { environment: string; status: string };
type Invoice = { id: string; plan_version_id: string; amount_minor_units: number; currency: string; period_starts_at: Date | string | null; period_ends_at: Date | string | null };
type InvoiceDisposition = "matched" | "mismatch" | "duplicate_payment";
export type NeoSandboxBillingAdapter = {
  provider: string;
  verifyReceipt(payload: unknown): Promise<{
    environment: "sandbox"; eventId: string; invoiceId: string; amountMinorUnits: number; currency: string;
  } | undefined>;
};
type BillingAccess =
  | { allowed: true; used: number; limit: number; replay?: boolean }
  | { allowed: false; reason: "inactive_subscription" | "metric_unavailable" | "limit_reached" | "invalid_release"; used: number; limit: number };

const KEY = /^[A-Za-z0-9_-]{1,128}$/;
const SOURCE = /^[a-z][a-z0-9_-]{0,63}$/;
const billingQueues = new WeakMap<AppDatabase, Map<string, Promise<void>>>();

export class NeoBillingError extends Error {
  constructor(public readonly code: "invalid_input" | "forbidden" | "conflict" | "confirmation_required", message: string) {
    super(message);
    this.name = "NeoBillingError";
  }
}

export class NeoBillingEntitlementError extends Error {
  constructor(public readonly reason: Extract<BillingAccess, { allowed: false }>["reason"]) {
    super("The workspace plan does not allow this operation. Review or upgrade the plan to continue.");
    this.name = "NeoBillingEntitlementError";
  }
}

export function createNeoWorkspaceBilling(db: AppDatabase, options: { clock?: () => Date; sandbox?: NeoSandboxBillingAdapter } = {}) {
  const clock = options.clock ?? (() => new Date());
  const billing = {
    async previewChange(input: BillingChange) {
      return await billingTransaction(db, input.workspaceId, async (tx) => {
        await lockSandboxBilling(tx, input);
        const { expectedDigest, subscription, plan } = await prepareBillingChange(tx, input, clock());
        return { expectedDigest, subscription, plan };
      });
    },
    async change(input: BillingChange & { expectedDigest: string }) {
      if (typeof input.expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedDigest)) {
        throw new NeoBillingError("confirmation_required", "Review and confirm the exact billing change.");
      }
      return await billingTransaction(db, input.workspaceId, async (tx) => {
        await lockSandboxBilling(tx, input);
        const now = clock();
        const review = await prepareBillingChange(tx, input, now);
        if (review.expectedDigest !== input.expectedDigest) {
          throw new NeoBillingError("confirmation_required", "The billing change has changed. Review it again before confirming.");
        }
        const { subscription, digest, transition } = review;
        if (review.replay) return { subscription, replay: true };
        const { current, next } = review;
        const [starts, ends, trial, grace] = [next.period_starts_at, next.period_ends_at, next.trial_ends_at, next.grace_ends_at];
        await tx.execute(
          `INSERT INTO neo_workspace_subscriptions
             (workspace_id, plan_version_id, status, period_starts_at, period_ends_at, trial_ends_at, grace_ends_at, cancel_at_period_end, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (workspace_id) DO UPDATE SET plan_version_id = EXCLUDED.plan_version_id, status = EXCLUDED.status,
             period_starts_at = EXCLUDED.period_starts_at, period_ends_at = EXCLUDED.period_ends_at,
             trial_ends_at = EXCLUDED.trial_ends_at, grace_ends_at = EXCLUDED.grace_ends_at,
             cancel_at_period_end = EXCLUDED.cancel_at_period_end, updated_at = EXCLUDED.updated_at`,
          [input.workspaceId, next.plan_version_id, next.status, starts, ends, trial, grace, next.cancel_at_period_end, now.toISOString()],
        );
        if (!current) {
          await tx.execute("SELECT seed_neo_billing_capacity($1, $2)", [input.workspaceId, now.toISOString()]);
        }
        await tx.execute(
          `INSERT INTO neo_billing_subscription_events
             (workspace_id, operation_key, kind, command_digest, plan_version_id, state, recorded_at, review_digest)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [input.workspaceId, input.operationId, transition.kind, digest, next.plan_version_id,
            JSON.stringify(subscription), now.toISOString(), review.expectedDigest],
        );
        await recordNeoWorkspaceAuditEvent(tx, {
          workspaceId: input.workspaceId, actor: { type: "user", userId: input.actorUserId }, action: `neo.billing.${transition.kind}`,
          subjectType: "neo_workspace_subscription", subjectId: input.workspaceId, now: now.toISOString(),
          metadata: { status: subscription.status, planVersionId: subscription.planVersionId },
        });
        return { subscription, replay: false };
      });
    },
    async readStatement(workspaceId: string, actorUserId: string, periodStartsAt?: string) {
      return await billingTransaction(db, workspaceId, async (tx) => {
        await lockBillingWorkspace(tx, workspaceId);
        await requireBillingManager(tx, workspaceId, actorUserId);
        const now = clock();
        const current = periodStartsAt
          ? await readHistoricalSubscription(tx, workspaceId, timestamp(periodStartsAt), now)
          : await readSubscription(tx, workspaceId, now);
        if (!current) return undefined;
        const plan = await tx.queryOne<{ display_name: string; version: number }>(
          "SELECT display_name, version FROM neo_billing_plan_versions WHERE id = $1", [current.plan_version_id],
        );
        const usage = await tx.query<{ metric: Metric; units: string; evidenceCount: number }>(
          `SELECT metric, SUM(delta)::text AS units, COUNT(*) AS "evidenceCount" FROM neo_billing_usage_events
           WHERE workspace_id = $1 AND (period_starts_at = $2 OR (metric IN ('storage_bytes','team_seats') AND recorded_at < $3))
           GROUP BY metric ORDER BY metric`, [workspaceId, current.period_starts_at, current.period_ends_at],
        );
        const invoice = await readInvoiceForPeriod(tx, current);
        const receipts = invoice && await tx.query<{ provider: string; eventId: string; disposition: InvoiceDisposition }>(
          `SELECT provider, event_id AS "eventId", disposition FROM neo_billing_invoice_receipts
           WHERE workspace_id = $1 AND invoice_id = $2
           ORDER BY (disposition = 'matched') DESC, recorded_at, event_id LIMIT 101`,
          [workspaceId, invoice.id],
        );
        return {
          ...projectSubscription(current, now), plan, usage,
          invoice: invoice && {
            ...projectInvoice(invoice), paid: receipts!.some(({ disposition }) => disposition === "matched"),
            receipts: receipts!.slice(0, 100), moreReceipts: receipts!.length > 100,
          },
        };
      });
    },
    async renderStatement(workspaceId: string, actorUserId: string, periodStartsAt?: string): Promise<string | undefined> {
      const statement = await billing.readStatement(workspaceId, actorUserId, periodStartsAt);
      if (!statement?.plan) return undefined;
      const lines: NeoDocumentLine[] = [
        ["Plan", statement.plan.display_name], ["Status", statement.status],
        ["Period starts", statement.startsAt], ["Period ends", statement.endsAt],
        ...statement.usage.map(({ metric, units }): NeoDocumentLine => [USAGE_LABELS[metric], units]),
      ];
      if (statement.invoice) {
        lines.push(["Invoice reference", statement.invoice.id],
          ["Invoice amount", `${statement.invoice.amountMinorUnits} ${statement.invoice.currency} (minor units)`],
          ["Payment status", statement.invoice.paid ? "Paid" : "Unpaid"]);
      }
      return renderNeoDocument({
        kind: "statement", brand: "Neo", serial: `${workspaceId}/${statement.startsAt}`, generatedAt: clock().toISOString(), lines,
      });
    },
    async issueSandboxInvoice(input: BillingActor) {
      return await billingTransaction(db, input.workspaceId, async (tx) => {
        await lockSandboxBilling(tx, input, true);
        const current = await readSubscription(tx, input.workspaceId);
        const now = clock();
        if (!current || current.service_period_id || current.status === "trial" || !projectSubscription(current, now).active) {
          throw new NeoBillingError("conflict", "No current billable subscription period.");
        }
        const existing = await readInvoiceForPeriod(tx, current);
        if (existing) return projectInvoice(existing);
        const terms = await tx.queryOne<{ amount_minor_units: number | null; currency: string | null }>(
          "SELECT amount_minor_units, currency FROM neo_billing_plan_versions WHERE id = $1", [current.plan_version_id],
        );
        if (!terms?.amount_minor_units || !terms.currency) throw new NeoBillingError("conflict", "This period has no configured charge.");
        const issued = (await tx.queryOne<Invoice>(
          `INSERT INTO neo_billing_invoices
             (id, workspace_id, plan_version_id, period_starts_at, period_ends_at, amount_minor_units, currency, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [randomUUID(), input.workspaceId, current.plan_version_id, current.period_starts_at, current.period_ends_at,
            terms.amount_minor_units, terms.currency, now.toISOString()],
        ))!;
        await auditInvoice(tx, input, issued.id, "issued", now);
        return projectInvoice(issued);
      });
    },
    async reconcileSandboxReceipt(input: BillingActor & { invoiceId: string; payload: unknown }) {
      const adapter = options.sandbox;
      if (!adapter || !SOURCE.test(adapter.provider)) throw new NeoBillingError("conflict", "No sandbox receipt checker is configured.");
      await billingTransaction(db, input.workspaceId, async (tx) => {
        await lockSandboxBilling(tx, input, true);
        await requireInvoice(tx, input.workspaceId, input.invoiceId);
      });
      let receipt: Awaited<ReturnType<NeoSandboxBillingAdapter["verifyReceipt"]>>;
      try { receipt = await adapter.verifyReceipt(input.payload); } catch { receipt = undefined; }
      if (!receipt || receipt.environment !== "sandbox" || receipt.invoiceId !== input.invoiceId || !KEY.test(receipt.eventId)
        || !Number.isSafeInteger(receipt.amountMinorUnits) || receipt.amountMinorUnits < 1 || receipt.amountMinorUnits > 1_000_000_000_000
        || !/^[A-Z]{3}$/.test(receipt.currency)) {
        throw new NeoBillingError("invalid_input", "The receipt is unavailable or does not match the invoice.");
      }
      const evidence = receipt;
      return await billingTransaction(db, input.workspaceId, async (tx) => {
        await lockSandboxBilling(tx, input, true);
        const invoice = await requireInvoice(tx, input.workspaceId, input.invoiceId);
        await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-billing-receipt:${adapter.provider}:${evidence.eventId}`]);
        const prior = await tx.queryOne<{ workspace_id: string; invoice_id: string; amount_minor_units: number; currency: string; disposition: InvoiceDisposition }>(
          "SELECT * FROM neo_billing_invoice_receipts WHERE provider = $1 AND event_id = $2", [adapter.provider, evidence.eventId],
        );
        if (prior) {
          if (prior.workspace_id !== input.workspaceId || prior.invoice_id !== input.invoiceId
            || prior.amount_minor_units !== evidence.amountMinorUnits || prior.currency !== evidence.currency) {
            throw new NeoBillingError("conflict", "The receipt has different recorded evidence.");
          }
          return { disposition: prior.disposition, replay: true };
        }
        const matched = invoice.amount_minor_units === evidence.amountMinorUnits && invoice.currency === evidence.currency;
        const paid = matched && Boolean(await tx.queryOne(
          `SELECT 1 FROM neo_billing_invoice_receipts WHERE workspace_id = $1 AND invoice_id = $2 AND disposition = 'matched'`,
          [input.workspaceId, invoice.id],
        ));
        const disposition: InvoiceDisposition = matched ? (paid ? "duplicate_payment" : "matched") : "mismatch";
        const now = clock();
        await tx.execute(
          `INSERT INTO neo_billing_invoice_receipts
             (workspace_id, invoice_id, provider, event_id, amount_minor_units, currency, disposition, recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [input.workspaceId, invoice.id, adapter.provider, evidence.eventId, evidence.amountMinorUnits,
            evidence.currency, disposition, now.toISOString()],
        );
        await auditInvoice(tx, input, invoice.id, disposition, now);
        return { disposition, replay: false };
      });
    },
    async check(workspaceId: string, metric: Metric, units = 1) {
      validateUsage(metric, units);
      return await billingTransaction(db, workspaceId, async (tx) => {
        await lockBillingWorkspace(tx, workspaceId);
        const now = clock();
        return await evaluate(tx, workspaceId, await readSubscription(tx, workspaceId, now), metric, units, now);
      });
    },
    async meter(input: UsageInput): Promise<BillingAccess> {
      return (await recordUsage(db, input, clock))!;
    },
  };
  return billing;
}

export async function hasNeoSandboxBilling(db: AppDatabase, workspaceId: string, clock = () => new Date(), requireEffectiveAccess = false): Promise<boolean> {
  const workspace = await db.queryOne(
    "SELECT 1 FROM neo_workspaces WHERE id = $1 AND environment IN ('local', 'test')", [workspaceId],
  );
  if (!workspace) return false;
  const now = clock();
  const subscription = await readSubscription(db, workspaceId, now);
  // This is the routing predicate. Inactive subscriptions must still route through billing and be denied by the meter.
  const access = subscription && projectSubscription(subscription, now);
  return Boolean(access && (!requireEffectiveAccess || access.active));
}

export function meterNeoSandboxOperation(db: AppDatabase, input: UsageInput, clock = () => new Date()) {
  return recordUsage(db, input, clock, true);
}

async function recordUsage(db: AppDatabase, input: UsageInput, clock: () => Date, sandboxOnly = false): Promise<BillingAccess | undefined> {
  validateUsage(input.metric, input.delta);
  if (input.source === MODEL_RESERVATION || input.source === MODEL_SETTLEMENT) {
    throw new NeoBillingError("invalid_input", "Use the model budget to record model usage.");
  }
  if (!SOURCE.test(input.source) || !KEY.test(input.operationId)) throw new NeoBillingError("invalid_input", "Supply a stable meter source and operation.");
  return await billingTransaction(db, input.workspaceId, async (tx) => {
    const workspace = sandboxOnly
      ? await lockBillingWorkspace(tx, input.workspaceId, true)
      : await lockBillingWorkspace(tx, input.workspaceId);
    if (!workspace) return undefined;
    const now = clock();
    const subscription = await readSubscription(tx, input.workspaceId, now);
    if (sandboxOnly) {
      if (!subscription) return undefined;
      if (input.delta > 0) requireActiveBillingWorkspace(workspace);
    }
    const replay = await tx.queryOne<{ metric: Metric; delta: number; used_after: number; allowance: number }>(
      `SELECT metric, delta, used_after, allowance FROM neo_billing_usage_events
       WHERE workspace_id = $1 AND source = $2 AND operation_id = $3`,
      [input.workspaceId, input.source, input.operationId],
    );
    if (replay) {
      if (replay.metric !== input.metric || replay.delta !== input.delta) {
        throw new NeoBillingError("conflict", "The operation already recorded different usage.");
      }
      return { allowed: true, used: replay.used_after, limit: replay.allowance, replay: true };
    }
    const access = await evaluate(tx, input.workspaceId, subscription, input.metric, input.delta, now);
    if (!access.allowed) return access;
    const usedAfter = access.used + input.delta;
    await tx.execute(
      `INSERT INTO neo_billing_usage_events
         (workspace_id, source, operation_id, metric, delta, used_after, allowance, plan_version_id, period_starts_at, recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [input.workspaceId, input.source, input.operationId, input.metric, input.delta, usedAfter, access.limit,
        subscription?.plan_version_id ?? null, isCapacity(input.metric) ? null : subscription?.period_starts_at, now.toISOString()],
    );
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: input.workspaceId, actor: { type: "system" }, action: "neo.billing.usage_recorded",
      subjectType: "neo_workspace_subscription", subjectId: input.workspaceId, now: now.toISOString(),
      metadata: { metric: input.metric, delta: input.delta, usedAfter },
    });
    return { allowed: true, used: usedAfter, limit: access.limit, replay: false };
  });
}

async function prepareBillingChange(db: AppDatabase, input: BillingChange, now: Date) {
  if (typeof input.operationId !== "string" || !KEY.test(input.operationId)) {
    throw new NeoBillingError("invalid_input", "Supply a stable billing operation.");
  }
  const transition = normalizeTransition(input.transition);
  const digest = createHash("sha256").update(JSON.stringify(transition)).digest("hex");
  const prior = await db.queryOne<{ command_digest: string; review_digest: string | null; state: ReturnType<typeof projectSubscription> }>(
    "SELECT command_digest, review_digest, state FROM neo_billing_subscription_events WHERE workspace_id = $1 AND operation_key = $2",
    [input.workspaceId, input.operationId],
  );
  if (prior && prior.command_digest !== digest) {
    throw new NeoBillingError("conflict", "The operation already used a different billing change.");
  }
  const current = await readSubscription(db, input.workspaceId);
  if (current?.service_period_id && !prior) {
    throw new NeoBillingError("conflict", "Use the service period billing flow for this subscription.");
  }
  const next = prior ? undefined : nextSubscription(input.workspaceId, current, transition, now);
  const plan = await db.queryOne<PlanTerms>(
    `SELECT display_name, version, limits, amount_minor_units, currency, enabled
     FROM neo_billing_plan_versions WHERE id = $1 AND lifecycle_terms IS NULL FOR SHARE`,
    [prior?.state.planVersionId ?? next!.plan_version_id],
  );
  if (!plan || (next && (!current || current.plan_version_id !== next.plan_version_id || transition.kind === "activate") && !plan.enabled)) {
    throw new NeoBillingError("invalid_input", "The selected plan is unavailable.");
  }
  const subscription = prior?.state ?? projectSubscription(next!, now);
  const latest = !prior && await db.queryOne<{ sequence: string }>(
    `SELECT recorded_sequence::text AS sequence FROM neo_billing_subscription_events
     WHERE workspace_id = $1 ORDER BY recorded_sequence DESC LIMIT 1`,
    [input.workspaceId],
  );
  const expectedDigest = prior?.review_digest ?? createHash("sha256").update(JSON.stringify([
    input.workspaceId, input.actorUserId, input.operationId, digest, latest || null, subscription,
  ])).digest("hex");
  const review = { expectedDigest, digest, transition, subscription, plan };
  return next ? { ...review, replay: false as const, next, current } : { ...review, replay: true as const };
}

function normalizeTransition(input: Transition): Transition {
  if (!input || typeof input !== "object") throw new NeoBillingError("invalid_input", "Choose a supported billing transition.");
  switch (input.kind) {
    case "start_trial": return { kind: input.kind, planVersionId: input.planVersionId, period: normalizePeriod(input.period), trialEndsAt: timestamp(input.trialEndsAt) };
    case "activate": return { kind: input.kind, planVersionId: input.planVersionId, period: normalizePeriod(input.period) };
    case "renew": return { kind: input.kind, period: normalizePeriod(input.period) };
    case "change_plan": return { kind: input.kind, planVersionId: input.planVersionId };
    case "overdue": return { kind: input.kind, graceEndsAt: timestamp(input.graceEndsAt) };
    case "cancel": case "resume": return { kind: input.kind };
    default: throw new NeoBillingError("invalid_input", "Choose a supported billing transition.");
  }
}

function timestamp(value: string) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoBillingError("invalid_input", "Supply a valid billing timestamp.");
  return new Date(value).toISOString();
}

function normalizePeriod(period: BillingWindow): BillingWindow {
  if (!period || typeof period !== "object") throw new NeoBillingError("invalid_input", "Supply a billing period.");
  const startsAt = timestamp(period.startsAt);
  const endsAt = timestamp(period.endsAt);
  if (startsAt >= endsAt) throw new NeoBillingError("invalid_input", "A billing period must end after it starts.");
  return { startsAt, endsAt };
}

function nextSubscription(workspaceId: string, current: Subscription | undefined, input: Transition, at: Date): Subscription {
  const previous = current && projectSubscription(current, at);
  if (input.kind === "start_trial" || input.kind === "activate") {
    if ((input.kind === "start_trial" && current) || (input.kind === "activate" && previous?.active && current?.status !== "trial")) {
      throw new NeoBillingError("conflict", "The workspace already has a subscription.");
    }
    const period = input.period;
    const trial = input.kind === "start_trial" ? input.trialEndsAt : null;
    if (new Date(period.startsAt) > at || new Date(period.endsAt) <= at || (trial && (new Date(trial) <= at || trial > period.endsAt))) {
      throw new NeoBillingError("invalid_input", "The billing period does not contain the current time.");
    }
    if (current && new Date(current.period_ends_at) > at
      && (new Date(current.period_starts_at).toISOString() !== period.startsAt || new Date(current.period_ends_at).toISOString() !== period.endsAt)) {
      throw new NeoBillingError("conflict", "The current billing period cannot be reset.");
    }
    if (current && new Date(current.period_ends_at) <= at && new Date(period.startsAt) < new Date(current.period_ends_at)) {
      throw new NeoBillingError("conflict", "An ended billing period cannot overlap a new one.");
    }
    return { workspace_id: workspaceId, plan_version_id: input.planVersionId, status: trial ? "trial" : "active",
      period_starts_at: period.startsAt, period_ends_at: period.endsAt, trial_ends_at: trial, grace_ends_at: null, cancel_at_period_end: false };
  }
  if (!current || current.status === "cancelled") throw new NeoBillingError("conflict", "The workspace has no current subscription.");
  switch (input.kind) {
    case "change_plan":
      if (previous?.active) return { ...current, plan_version_id: input.planVersionId };
      break;
    case "cancel":
      return previous?.active ? { ...current, cancel_at_period_end: true } : { ...current, status: "cancelled", trial_ends_at: null, grace_ends_at: null, cancel_at_period_end: false };
    case "resume":
      if (previous?.active && current.cancel_at_period_end) return { ...current, cancel_at_period_end: false };
      break;
    case "overdue":
      if (!current.cancel_at_period_end && current.status === "active" && new Date(input.graceEndsAt) > at
        && new Date(current.period_ends_at) > at && new Date(input.graceEndsAt) <= new Date(current.period_ends_at)) {
        return { ...current, status: "overdue", grace_ends_at: input.graceEndsAt };
      }
      break;
    case "renew":
      if (!current.cancel_at_period_end && (current.status === "active" || current.status === "overdue")
        && input.period.startsAt === new Date(current.period_ends_at).toISOString() && new Date(input.period.startsAt) <= at
        && new Date(input.period.endsAt) > at) {
        return { ...current, status: "active", period_starts_at: input.period.startsAt, period_ends_at: input.period.endsAt, grace_ends_at: null };
      }
      break;
  }
  throw new NeoBillingError("conflict", "That billing change is unavailable in the current state.");
}

function projectSubscription(row: Subscription, at: Date) {
  const ends = new Date(row.period_ends_at);
  const access = row.lifecycle ? servicePeriodAccess(row.lifecycle, at)
    : effectiveBillingAccess({
      startsAt: new Date(row.period_starts_at), endsAt: ends,
      trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at) : null,
      graceEndsAt: row.grace_ends_at ? new Date(row.grace_ends_at) : null,
      cancelledAt: row.status === "cancelled" ? at : row.cancel_at_period_end ? ends : null,
    }, at);
  const status = row.lifecycle || row.service_period_id ? access.state
    : row.cancel_at_period_end && at >= ends ? "cancelled" : access.state === "grace" ? "grace" : row.status;
  return { workspaceId: row.workspace_id, planVersionId: row.plan_version_id, status, active: access.active,
    startsAt: new Date(row.period_starts_at).toISOString(), endsAt: ends.toISOString(),
    trialEndsAt: row.trial_ends_at && new Date(row.trial_ends_at).toISOString(),
    graceEndsAt: row.grace_ends_at && new Date(row.grace_ends_at).toISOString(), cancelAtPeriodEnd: row.cancel_at_period_end };
}

async function requireBillingManager(db: AppDatabase, workspaceId: string, actorUserId: string) {
  return (await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: "workspace.manage_billing" })).authorization;
}

async function lockSandboxBilling(db: AppDatabase, input: BillingActor, ownerOnly = false) {
  const { environment } = await lockBillingWorkspace(db, input.workspaceId);
  const authorization = await requireBillingManager(db, input.workspaceId, input.actorUserId);
  if (ownerOnly && !authorization.owner) throw new NeoBillingError("forbidden", "Only the workspace owner can manage sandbox invoices.");
  if (environment !== "test" && environment !== "local") throw new NeoBillingError("forbidden", "Sandbox billing is unavailable in this workspace.");
}

function lockBillingWorkspace(db: AppDatabase, workspaceId: string): Promise<BillingWorkspace>;
function lockBillingWorkspace(db: AppDatabase, workspaceId: string, sandboxOnly: true): Promise<BillingWorkspace | undefined>;
async function lockBillingWorkspace(db: AppDatabase, workspaceId: string, sandboxOnly = false): Promise<BillingWorkspace | undefined> {
  const workspace = await db.queryOne<{ environment: string }>(
    `SELECT environment FROM neo_workspaces WHERE id = $1
     AND (NOT $2::boolean OR environment IN ('local', 'test')) FOR KEY SHARE`, [workspaceId, sandboxOnly],
  );
  if (!workspace) {
    if (sandboxOnly) return undefined;
    throw new NeoBillingError("forbidden", "The billing workspace is unavailable.");
  }
  // Read status under the audit lock so callers that already wrote audit and workspace archival can finish in order.
  await db.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${workspaceId}`]);
  const status = (await db.queryOne<{ status: string }>("SELECT status FROM neo_workspaces WHERE id = $1", [workspaceId]))!.status;
  const lockedWorkspace = { ...workspace, status };
  if (!sandboxOnly) requireActiveBillingWorkspace(lockedWorkspace);
  return lockedWorkspace;
}

function requireActiveBillingWorkspace(workspace: BillingWorkspace) {
  if (workspace.status !== "active") throw new NeoBillingError("forbidden", "The billing workspace is unavailable.");
}

function billingTransaction<T>(db: AppDatabase, workspaceId: string, action: (transaction: AppDatabase) => Promise<T>, options?: { requireTopLevel?: boolean }) {
  return db.transaction(async (tx) => {
    let queue = billingQueues.get(tx);
    if (!queue) {
      queue = new Map();
      billingQueues.set(tx, queue);
    }
    const previous = queue.get(workspaceId);
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    queue.set(workspaceId, turn);
    try {
      await previous;
      return await action(tx);
    } finally {
      release();
      if (queue.get(workspaceId) === turn) queue.delete(workspaceId);
    }
  }, options);
}

async function readSubscription(db: AppDatabase, workspaceId: string, now?: Date) {
  const row = await db.queryOne<Subscription>("SELECT * FROM neo_workspace_subscriptions WHERE workspace_id = $1", [workspaceId]);
  if (!row?.service_period_id || !now) return row;
  const period = await readWorkspaceLifecyclePeriod(db, workspaceId, now);
  if (!period) return row;
  return fromLifecyclePeriod(workspaceId, period);
}

function fromLifecyclePeriod(workspaceId: string, period: LifecyclePeriod): Subscription {
  return { workspace_id: workspaceId, lifecycle: period, service_period_id: period.id, plan_version_id: period.plan_version_id,
    period_starts_at: period.starts_at!, period_ends_at: period.ends_at!, cancel_at_period_end: false,
    status: period.purpose === "trial" ? "trial" : "active",
    trial_ends_at: period.purpose === "trial" ? period.ends_at : null, grace_ends_at: period.grace_ends_at };
}

async function readHistoricalSubscription(db: AppDatabase, workspaceId: string, startsAt: string, now: Date): Promise<Subscription | undefined> {
  const period = await readWorkspaceLifecyclePeriod(db, workspaceId, now, startsAt);
  if (period) return fromLifecyclePeriod(workspaceId, period);
  const event = await db.queryOne<{ state: ReturnType<typeof projectSubscription> }>(
    `SELECT state FROM neo_billing_subscription_events WHERE workspace_id = $1 AND state->>'startsAt' = $2
     ORDER BY recorded_sequence DESC LIMIT 1`, [workspaceId, startsAt],
  );
  return event && {
    workspace_id: workspaceId, plan_version_id: event.state.planVersionId, status: event.state.status === "grace" ? "overdue" : event.state.status as State,
    period_starts_at: event.state.startsAt, period_ends_at: event.state.endsAt, trial_ends_at: event.state.trialEndsAt,
    grace_ends_at: event.state.graceEndsAt, cancel_at_period_end: event.state.cancelAtPeriodEnd,
  };
}

function readInvoiceForPeriod(db: AppDatabase, subscription: Subscription) {
  return subscription.lifecycle?.accepted_invoice_id
    ? db.queryOne<Invoice>("SELECT * FROM neo_billing_invoices WHERE workspace_id = $1 AND id = $2",
      [subscription.workspace_id, subscription.lifecycle.accepted_invoice_id])
    : db.queryOne<Invoice>(
      "SELECT * FROM neo_billing_invoices WHERE workspace_id = $1 AND period_starts_at = $2 AND service_period_id IS NULL",
      [subscription.workspace_id, subscription.period_starts_at],
    );
}

async function requireInvoice(db: AppDatabase, workspaceId: string, invoiceId: string) {
  const invoice = await db.queryOne<Invoice>("SELECT * FROM neo_billing_invoices WHERE workspace_id = $1 AND id = $2 AND service_period_id IS NULL", [workspaceId, invoiceId]);
  if (!invoice) throw new NeoBillingError("forbidden", "The invoice is unavailable.");
  return invoice;
}

function projectInvoice(invoice: Invoice) {
  return { id: invoice.id, planVersionId: invoice.plan_version_id, startsAt: invoice.period_starts_at && new Date(invoice.period_starts_at).toISOString(),
    endsAt: invoice.period_ends_at && new Date(invoice.period_ends_at).toISOString(), amountMinorUnits: invoice.amount_minor_units, currency: invoice.currency };
}

async function auditInvoice(db: AppDatabase, actor: BillingActor, invoiceId: string, disposition: string, now: Date) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: actor.workspaceId, actor: { type: "user", userId: actor.actorUserId }, action: "neo.billing.invoice_evidence",
    subjectType: "neo_billing_invoice", subjectId: invoiceId, now: now.toISOString(), metadata: { disposition },
  });
}

function validateUsage(metric: Metric, delta: number) {
  if (!NEO_BILLING_METRICS.includes(metric) || !Number.isSafeInteger(delta) || delta === 0 || (delta < 0 && !isCapacity(metric))) {
    throw new NeoBillingError("invalid_input", "Supply a valid billing metric and units.");
  }
}

function isCapacity(metric: Metric) {
  return metric === "storage_bytes" || metric === "team_seats";
}

async function evaluate(db: AppDatabase, workspaceId: string, subscription: Subscription | undefined, metric: Metric, delta: number, at: Date): Promise<BillingAccess> {
  const used = await workspaceUsage(db, workspaceId, metric, subscription?.period_starts_at ?? null);
  const plan = subscription ? await db.queryOne<{ limits: Partial<Record<Metric, number>> }>(
    "SELECT limits FROM neo_billing_plan_versions WHERE id = $1", [subscription.plan_version_id],
  ) : undefined;
  const configuredLimit = plan?.limits[metric];
  const limit = typeof configuredLimit === "number" && Number.isSafeInteger(configuredLimit) && configuredLimit >= 0 ? configuredLimit : undefined;
  let access: BillingAccess;
  if (delta < 0) {
    access = used + delta >= 0 ? { allowed: true, used, limit: limit ?? 0 }
      : { allowed: false, reason: "invalid_release", used, limit: limit ?? 0 };
  } else if (!subscription || !projectSubscription(subscription, at).active) {
    access = { allowed: false, reason: "inactive_subscription", used, limit: limit ?? 0 };
  } else if (limit === undefined) {
    access = { allowed: false, reason: "metric_unavailable", used, limit: 0 };
  } else {
    access = delta <= limit - used ? { allowed: true, used, limit } : { allowed: false, reason: "limit_reached", used, limit };
  }
  return access;
}

function workspaceUsage(db: AppDatabase, workspaceId: string, metric: Metric, period: Date | string | null) {
  return db.queryOne<{ used: number }>(
    `SELECT COALESCE(SUM(delta),0)::bigint AS used FROM neo_billing_usage_events
     WHERE workspace_id = $1 AND metric = $2 AND ($3::boolean OR period_starts_at = $4)`,
    [workspaceId, metric, isCapacity(metric), period],
  ).then((row) => row!.used);
}

const MODEL_RESERVATION = "neo_model_reservation";
const MODEL_SETTLEMENT = "neo_model_settlement";
const MODEL_KEY = /^[a-f0-9]{64}$/;
export type ModelUnits = { tokens: number; costNanos: number };
export type ModelQuote = ModelUnits & { provider: string; model: string; route: string };
type ModelScope = BillingActor & { goalKey: string; turnKey: string; operationId: string; operation: string };
type ModelRow = {
  delta: number; model_cost_delta_nanos: number; model_goal_key: string; model_turn_key: string;
  allowance: number; plan_version_id: string; period_starts_at: string | Date;
};

export function recordNeoModelDecision(db: AppDatabase, scope: ModelScope, policy: string, decision: string,
  facts: Record<string, unknown> = {}, now = new Date()) {
  return recordNeoWorkspaceAuditEvent(db, {
    workspaceId: scope.workspaceId, actor: { type: "system" }, action: "neo.model_budget.decision",
    subjectType: "neo_model_goal", subjectId: scope.goalKey, correlationId: scope.turnKey,
    now: now.toISOString(), metadata: { policy, operation: scope.operation, operationId: scope.operationId, decision, ...facts },
  });
}

export function reserveNeoModelUsage(db: AppDatabase, scope: ModelScope, policy: {
  version: string; goal: ModelUnits; turn: ModelUnits; softPercent: number;
}, quotes: readonly ModelQuote[], clock: () => Date) {
  if (![scope.goalKey, scope.turnKey, scope.operationId].every((key) => MODEL_KEY.test(key))) {
    throw new NeoBillingError("invalid_input", "Model budget identifiers must be service-generated keys.");
  }
  return billingTransaction(db, scope.workspaceId, async (tx) => {
    await lockBillingWorkspace(tx, scope.workspaceId);
    await resolveNeoCoreTenantContext(tx, { workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, permission: "programme.manage" });
    if (await readModelReservation(tx, scope)) return { kind: "replay" } as const;
    const now = clock();
    const subscription = await readSubscription(tx, scope.workspaceId, now);
    const used = (await tx.queryOne<{ goal_tokens: number; goal_cost: number; turn_tokens: number; turn_cost: number }>(
      `SELECT COALESCE(SUM(delta), 0)::bigint AS goal_tokens,
         COALESCE(SUM(model_cost_delta_nanos), 0)::bigint AS goal_cost,
         COALESCE(SUM(delta) FILTER (WHERE model_turn_key = $3), 0)::bigint AS turn_tokens,
         COALESCE(SUM(model_cost_delta_nanos) FILTER (WHERE model_turn_key = $3), 0)::bigint AS turn_cost
       FROM neo_billing_usage_events WHERE workspace_id = $1 AND model_goal_key = $2`,
      [scope.workspaceId, scope.goalKey, scope.turnKey],
    ))!;
    const evidence = (decision: string, facts: Record<string, unknown>) =>
      recordNeoModelDecision(tx, scope, policy.version, decision, facts, now);
    let planDenied = false;
    for (const quote of quotes) {
      const facts = { provider: quote.provider, model: quote.model, route: quote.route, estimatedUnits: quote.tokens, estimatedCostNanos: quote.costNanos };
      const percent = quote.route === "primary" ? policy.softPercent : 100;
      const fits = quote.tokens <= Math.floor(policy.goal.tokens * percent / 100) - used.goal_tokens
        && quote.tokens <= Math.floor(policy.turn.tokens * percent / 100) - used.turn_tokens
        && quote.costNanos <= Math.floor(policy.goal.costNanos * percent / 100) - used.goal_cost
        && quote.costNanos <= Math.floor(policy.turn.costNanos * percent / 100) - used.turn_cost;
      if (!fits) {
        await evidence("scope_limit", { ...facts, percent });
        continue;
      }
      const access = await evaluate(tx, scope.workspaceId, subscription, "ai_units", quote.tokens, now);
      if (!access.allowed) {
        planDenied = subscription !== undefined;
        await evidence(access.reason, facts);
        continue;
      }
      await insertModelUsage(tx, scope, MODEL_RESERVATION, quote, {
        usedAfter: access.used + quote.tokens, allowance: access.limit,
        planVersion: subscription!.plan_version_id, period: subscription!.period_starts_at,
      }, now);
      await evidence("reserved", facts);
      return { kind: "reserved", quote } as const;
    }
    return { kind: planDenied ? "plan_limit" : "budget_unavailable" } as const;
  }, { requireTopLevel: true });
}

export function settleNeoModelUsage(db: AppDatabase, scope: ModelScope, policy: string, quote: ModelQuote,
  outcome: "actual" | "provider_failed" | "usage_missing" | "provider_overrun", actual: ModelUnits, now: Date) {
  return billingTransaction(db, scope.workspaceId, async (tx) => {
    // A committed reservation stays chargeable after renewal, cancellation or archival.
    await tx.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${scope.workspaceId}`]);
    const reserved = await readModelReservation(tx, scope);
    if (!reserved || reserved.model_goal_key !== scope.goalKey || reserved.model_turn_key !== scope.turnKey) {
      throw new NeoBillingError("conflict", "Model usage has no matching reservation.");
    }
    const settled = await tx.queryOne(
      "SELECT 1 FROM neo_billing_usage_events WHERE workspace_id = $1 AND source = $2 AND operation_id = $3",
      [scope.workspaceId, MODEL_SETTLEMENT, scope.operationId],
    );
    if (settled) return;
    const delta = { tokens: actual.tokens - reserved.delta, costNanos: actual.costNanos - reserved.model_cost_delta_nanos };
    const usedAfter = await workspaceUsage(tx, scope.workspaceId, "ai_units", reserved.period_starts_at) + delta.tokens;
    await insertModelUsage(tx, scope, MODEL_SETTLEMENT, delta, {
      usedAfter, allowance: reserved.allowance, planVersion: reserved.plan_version_id, period: reserved.period_starts_at,
    }, now);
    await recordNeoModelDecision(tx, scope, policy, outcome, {
      provider: quote.provider, model: quote.model, route: quote.route,
      estimatedUnits: quote.tokens, estimatedCostNanos: quote.costNanos,
      usageKnown: outcome === "actual" || outcome === "provider_overrun",
      settledUnits: actual.tokens, settledCostNanos: actual.costNanos,
    }, now);
  });
}

function readModelReservation(db: AppDatabase, scope: ModelScope) {
  return db.queryOne<ModelRow>(
    `SELECT delta, model_cost_delta_nanos, model_goal_key, model_turn_key, allowance, plan_version_id, period_starts_at
     FROM neo_billing_usage_events WHERE workspace_id = $1 AND source = $2 AND operation_id = $3`,
    [scope.workspaceId, MODEL_RESERVATION, scope.operationId],
  );
}

async function insertModelUsage(db: AppDatabase, scope: ModelScope, source: string, delta: ModelUnits,
  plan: { usedAfter: number; allowance: number; planVersion: string; period: Date | string }, now: Date) {
  await db.execute(
    `INSERT INTO neo_billing_usage_events
       (workspace_id, source, operation_id, metric, delta, used_after, allowance, plan_version_id, period_starts_at,
        recorded_at, model_goal_key, model_turn_key, model_cost_delta_nanos)
     VALUES ($1,$2,$3,'ai_units',$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [scope.workspaceId, source, scope.operationId, delta.tokens, plan.usedAfter, plan.allowance, plan.planVersion,
      plan.period, now.toISOString(), scope.goalKey, scope.turnKey, delta.costNanos],
  );
}
