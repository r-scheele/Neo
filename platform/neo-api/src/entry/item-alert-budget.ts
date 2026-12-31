import { createHash, randomUUID } from "node:crypto";
import { resolveNeoCoreTenantContext } from "../neo-core/tenant-isolation";
import { insertAuditLogAsync } from "../shared/audit";
import { reserveOperatingCost } from "../shared/costs/budgets";
import type { AppDatabase } from "../shared/db";
import type { ItemAlertPermission } from "./item-alerts";

/**
 * One spending decision. Every field comes from the person approving it; nothing has a default. The server must take
 * `approvedByUserId` from a signed-in session, never from a request body.
 */
export type ItemAlertBudget = {
  /** A code naming the decision, not prose: it is written to the audit log. */
  reference: string;
  approvedByUserId: string;
  payerWorkspaceId: string;
  environment: "test" | "staging";
  routeId: string;
  /** `notificationRouteBinding(route)`: the provider, account and number that were approved. */
  routeBinding: string;
  recipients: readonly string[];
  categories: readonly ("service" | "marketing")[];
  period: "day" | "month";
  /** Integer kobo. */
  capMinor: number;
  effectiveAt: string;
  expiresAt: string;
};

const CAPABILITY = "notifications";
const BUDGET_CATEGORY = "item_match_alerts";
const PROVIDER = "meta";
const ENTITY = "item_alert_budget";

export function validItemAlertBudget(budget: ItemAlertBudget) {
  const from = Date.parse(budget.effectiveAt);
  const to = Date.parse(budget.expiresAt);
  return [budget.approvedByUserId, budget.payerWorkspaceId, budget.routeId, budget.routeBinding]
      .every(value => typeof value === "string" && !!value.trim())
    && /^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(budget.reference)
    && (budget.environment === "test" || budget.environment === "staging")
    && (budget.period === "day" || budget.period === "month")
    && Number.isSafeInteger(budget.capMinor) && budget.capMinor > 0
    && Number.isFinite(from) && Number.isFinite(to) && to > from
    && budget.recipients.length > 0 && budget.recipients.every(phone => /^\+[1-9]\d{7,14}$/.test(phone))
    && budget.categories.length > 0 && budget.categories.every(category => category === "service" || category === "marketing");
}

/**
 * One digest of everything that was decided, so no part can be changed under the same approval. Recipients enter as
 * their account ids, never as numbers: after erasure the number resolves to nobody and the approval stops matching.
 */
async function decisionDigest(tx: AppDatabase, budget: ItemAlertBudget) {
  const phones = [...new Set(budget.recipients)];
  const people = await tx.query<{ id: string }>(
    "SELECT id FROM users WHERE phone_number = ANY($1::text[]) AND identity_state='active'", [phones]);
  if (people.length !== phones.length) return undefined;
  return createHash("sha256").update(JSON.stringify([budget.reference, budget.approvedByUserId, budget.payerWorkspaceId,
    budget.environment, budget.routeId, budget.routeBinding, people.map(person => person.id).sort(),
    [...new Set(budget.categories)].sort(), budget.period, budget.capMinor, new Date(budget.effectiveAt).toISOString(),
    new Date(budget.expiresAt).toISOString()])).digest("hex");
}

// The same permission that releases a held cost: managing the paying workspace's billing.
async function billingManager(tx: AppDatabase, budget: ItemAlertBudget, actorUserId: string) {
  const context = await resolveNeoCoreTenantContext(tx, { workspaceId: budget.payerWorkspaceId, actorUserId,
    permission: "workspace.manage_billing", scope: { type: "workspace", ref: budget.payerWorkspaceId } });
  if (context.environment !== budget.environment) throw new Error("The paying workspace belongs to another environment.");
}

// The limits recorded under this reference for this payer, with whether each is exactly the one described. The
// reference is read from the audit row, so a limit written around the audited path is never found.
function recordedAs(tx: AppDatabase, budget: ItemAlertBudget) {
  return tx.query<{ effective: Date; exact: boolean }>(`SELECT l.effective_at AS effective,
      (l.period=$5 AND l.effective_at=$6::timestamptz AND l.expires_at=$7::timestamptz AND l.hard_ngn_minor=$8::numeric) AS exact
    FROM neo_cost_budget_limits l JOIN audit_logs a ON a.entity_type=$1 AND a.action=$2 AND a.entity_id=l.id::text
    WHERE l.environment=$3 AND l.workspace_id=$4 AND strpos(a.after_snapshot, $9) > 0`,
  [ENTITY, ENTITY + ".recorded", budget.environment, budget.payerWorkspaceId, budget.period, budget.effectiveAt,
    budget.expiresAt, budget.capMinor, '"reference":"' + budget.reference + '"']);
}

// Limit rows cannot be edited, so a change of mind is a newer row. The newest one that has begun decides.
async function insertLimit(db: AppDatabase, budget: ItemAlertBudget, capMinor: number, effectiveAt: string, expiresAt: string) {
  const inserted = await db.queryOne<{ id: string }>(`INSERT INTO neo_cost_budget_limits
    (id,workspace_id,environment,capability,budget_category,provider,period,effective_at,expires_at,hard_ngn_minor)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
  [randomUUID(), budget.payerWorkspaceId, budget.environment, CAPABILITY, BUDGET_CATEGORY, PROVIDER, budget.period,
    effectiveAt, expiresAt, capMinor]);
  return inserted?.id;
}

function audit(db: AppDatabase, actorId: string, action: "recorded" | "revoked", limitId: string, after: Record<string, unknown>) {
  return insertAuditLogAsync(db, { actor: { actorType: "user", actorId }, action: ENTITY + "." + action, entityType: ENTITY,
    entityId: limitId, before: null, after });
}

/** Records an approval once, as the named billing manager. Recording it again never restores a revoked one. */
export async function recordItemAlertBudget(db: AppDatabase, budget: ItemAlertBudget) {
  if (!validItemAlertBudget(budget)) throw new Error("Invalid item alert budget.");
  return db.transaction(async tx => {
    await billingManager(tx, budget, budget.approvedByUserId);
    const decision = await decisionDigest(tx, budget);
    if (!decision) throw new Error("Every approved recipient must be an active customer.");
    // One reference names one approval, so that a stop cannot land on a namesake. The row lock serialises the check.
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id=$1 FOR UPDATE", [budget.payerWorkspaceId]);
    if ((await recordedAs(tx, budget)).some(row => !row.exact)) throw new Error("This approval reference is already used.");
    const id = await insertLimit(tx, budget, budget.capMinor, budget.effectiveAt, budget.expiresAt);
    if (!id) return false;
    await audit(tx, budget.approvedByUserId, "recorded", id, { decision, reference: budget.reference,
      routeId: budget.routeId, categories: budget.categories, period: budget.period, capMinor: budget.capMinor });
    return true;
  });
}

/**
 * Emergency stop: a zero limit from now on, by any billing manager of the payer. It does not depend on the recipients
 * still existing. True only when this call stopped the described approval. False changes nothing: no approval was
 * recorded exactly so, it has expired, or a later limit of the same period already replaced it.
 */
export async function revokeItemAlertBudget(db: AppDatabase, budget: ItemAlertBudget, actorUserId: string, now = new Date().toISOString()) {
  if (!validItemAlertBudget(budget)) throw new Error("Invalid item alert budget.");
  const at = new Date(Math.max(Date.parse(now), Date.parse(budget.effectiveAt) + 1)).toISOString();
  return db.transaction(async tx => {
    await billingManager(tx, budget, actorUserId);
    if (budget.expiresAt <= at || !(await recordedAs(tx, budget)).some(row => row.exact)) return false;
    const replaced = await tx.queryOne(`SELECT 1 FROM neo_cost_budget_limits WHERE environment=$1 AND workspace_id=$2
      AND participant_id IS NULL AND task_id IS NULL AND capability=$3 AND budget_category=$4 AND provider=$5 AND period=$6
      AND effective_at > $7 AND effective_at <= $8`,
    [budget.environment, budget.payerWorkspaceId, CAPABILITY, BUDGET_CATEGORY, PROVIDER, budget.period, budget.effectiveAt, at]);
    if (replaced) return false;
    const id = await insertLimit(tx, budget, 0, at, budget.expiresAt);
    if (!id) return false;
    await audit(tx, actorUserId, "revoked", id, { reference: budget.reference });
    return true;
  });
}

// The newest limit that has begun must be the one this exact decision was audited against, and still unexpired.
async function live(tx: AppDatabase, budget: ItemAlertBudget) {
  const row = await tx.queryOne<{ id: string; cap: string; expires: Date | null }>(`SELECT id, hard_ngn_minor AS cap, expires_at AS expires
    FROM neo_cost_budget_limits WHERE environment=$1 AND workspace_id=$2 AND participant_id IS NULL AND task_id IS NULL
      AND capability=$3 AND budget_category=$4 AND provider=$5 AND period=$6 AND effective_at <= clock_timestamp()
    ORDER BY effective_at DESC LIMIT 1`,
  [budget.environment, budget.payerWorkspaceId, CAPABILITY, BUDGET_CATEGORY, PROVIDER, budget.period]);
  if (!row || Number(row.cap) !== budget.capMinor || !row.expires
    || row.expires.getTime() !== Date.parse(budget.expiresAt) || row.expires.getTime() <= Date.now()) return false;
  const recorded = await tx.queryOne<{ snapshot: string | null }>(`SELECT after_snapshot AS snapshot FROM audit_logs
    WHERE entity_type=$1 AND entity_id=$2 AND action=$3 AND actor_id=$4`,
  [ENTITY, row.id, ENTITY + ".recorded", budget.approvedByUserId]);
  const decision = await decisionDigest(tx, budget);
  // Erasing the approver rewrites this row, which ends the approval as well.
  return !!decision && !!recorded?.snapshot && recorded.snapshot.includes('"decision":"' + decision + '"');
}

export function itemAlertBudgetPermission(budget: ItemAlertBudget): ItemAlertPermission {
  if (!validItemAlertBudget(budget)) throw new Error("Invalid item alert budget.");
  const recipients = new Set(budget.recipients);
  // Money rows name no recipient, task or message thread. Erasing a person removes rows that name them, which would
  // hand their spend back to the cap; these survive, and their random send ids point at nothing afterwards.
  const hold = (tx: AppDatabase, sourceOperationId: string, attemptId: string, category: "service" | "marketing",
    ngnMinor: number, at: string) => reserveOperatingCost(tx, {
    workspaceId: budget.payerWorkspaceId, environment: budget.environment, sourceOperationId, attemptId, category,
    capability: CAPABILITY, budgetCategory: BUDGET_CATEGORY, provider: PROVIDER, occurredAt: new Date(at),
    estimateNgnMinor: String(ngnMinor),
  });
  const allowed = async (tx: AppDatabase, phone: string, ngnMinor: number) =>
    recipients.has(phone) && Number.isSafeInteger(ngnMinor) && ngnMinor >= 0 && await live(tx, budget);
  return {
    routeId: budget.routeId,
    routeBinding: budget.routeBinding,
    async allowsCost(tx, phone, ngnMinor) {
      if (!await allowed(tx, phone, ngnMinor)) return false;
      // The same calculation as a real hold, then undone, so the offer and the send cannot disagree. A nested
      // transaction keeps its writes, so only a savepoint undoes them.
      await tx.execute("SAVEPOINT neo_item_alert_budget");
      let fits = false;
      try {
        const id = "preview:" + randomUUID();
        fits = (await hold(tx, id, id, budget.categories[0]!, ngnMinor, new Date().toISOString())).kind === "reserved";
      } finally {
        await tx.execute("ROLLBACK TO SAVEPOINT neo_item_alert_budget");
        await tx.execute("RELEASE SAVEPOINT neo_item_alert_budget");
      }
      return fits;
    },
    async reserve(tx, phone, send) {
      const category = send.category;
      if (category === "utility" || !budget.categories.includes(category) || send.provider !== PROVIDER
        || send.routeId !== budget.routeId || send.routeBinding !== budget.routeBinding || send.environment !== budget.environment || send.estimatedMinor === null
        || !await allowed(tx, phone, send.estimatedMinor)) return false;
      const result = await hold(tx, send.deliveryId, send.attemptId, category, send.estimatedMinor, send.at);
      // "unlimited" means no limit applied. That is never permission to spend.
      return result.kind === "reserved" || result.kind === "replay";
    },
  };
}
