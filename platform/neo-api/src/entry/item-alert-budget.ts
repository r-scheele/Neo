import { createHash, randomUUID } from "node:crypto";
import { resolveNeoCoreTenantContext } from "../neo-core/tenant-isolation";
import { insertAuditLogAsync } from "../shared/audit";
import { reserveOperatingCost } from "../shared/costs/budgets";
import type { AppDatabase } from "../shared/db";
import type { NotificationReservation } from "../shared/notifications/dispatch";
import type { RuntimeEnv } from "../shared/env";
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

/**
 * The same decision for due reminders. It names no recipient: it covers anyone who confirmed a reminder on the route.
 * Reminders are free-form service messages, so no other billing category can be approved.
 */
export type ReminderBudget = Omit<ItemAlertBudget, "recipients" | "categories"> & {
  categories: readonly ["service"];
  /**
   * Narrows the approval to one send attempt: the only one-time reminder this account confirms after `effectiveAt`.
   * A second such reminder makes it ambiguous and nothing is held. A hold of any outcome uses it up.
   */
  once?: { recipient: string };
};

type Approval = Omit<ItemAlertBudget, "recipients"> & { recipients?: readonly string[]; once?: { recipient: string } };
/** What separates the two kinds of approval. Each has its own audit trail and its own limit rows. */
type Kind = { entity: string; budgetCategory: string };
const ITEM_ALERTS: Kind = { entity: "item_alert_budget", budgetCategory: "item_match_alerts" };
const REMINDERS: Kind = { entity: "reminder_budget", budgetCategory: "reminder_service_messages" };
const CAPABILITY = "notifications";
const PROVIDER = "meta";

function validApproval(budget: Approval) {
  const from = Date.parse(budget.effectiveAt);
  const to = Date.parse(budget.expiresAt);
  return [budget.approvedByUserId, budget.payerWorkspaceId, budget.routeId, budget.routeBinding]
      .every(value => typeof value === "string" && !!value.trim())
    && /^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(budget.reference)
    && (budget.environment === "test" || budget.environment === "staging")
    && (budget.period === "day" || budget.period === "month")
    && Number.isSafeInteger(budget.capMinor) && budget.capMinor > 0
    && Number.isFinite(from) && Number.isFinite(to) && to > from
    && budget.categories.length > 0 && budget.categories.every(category => category === "service" || category === "marketing");
}

export function validItemAlertBudget(budget: ItemAlertBudget) {
  return validApproval(budget)
    && budget.recipients.length > 0 && budget.recipients.every(phone => /^\+[1-9]\d{7,14}$/.test(phone));
}

export function validReminderBudget(budget: ReminderBudget) {
  // A recipient list here would look like a restriction that nothing applies.
  return validApproval(budget) && !("recipients" in budget) && budget.categories.length === 1 && budget.categories[0] === "service"
    && (!("once" in budget) || /^\+[1-9]\d{7,14}$/.test(budget.once?.recipient ?? ""));
}

/**
 * One digest of everything that was decided, so no part can be changed under the same approval. Recipients enter as
 * their account ids, never as numbers: after erasure the number resolves to nobody and the approval stops matching.
 */
async function decisionDigest(tx: AppDatabase, budget: Approval) {
  const phones = [...new Set(budget.once ? [budget.once.recipient] : budget.recipients ?? [])];
  const people = await tx.query<{ id: string }>(
    "SELECT id FROM users WHERE phone_number = ANY($1::text[]) AND identity_state='active'", [phones]);
  if (people.length !== phones.length) return undefined;
  return createHash("sha256").update(JSON.stringify([budget.reference, budget.approvedByUserId, budget.payerWorkspaceId,
    budget.environment, budget.routeId, budget.routeBinding, people.map(person => person.id).sort(),
    [...new Set(budget.categories)].sort(), budget.period, budget.capMinor, new Date(budget.effectiveAt).toISOString(),
    new Date(budget.expiresAt).toISOString(), ...(budget.once ? ["once"] : [])])).digest("hex");
}

// The same permission that releases a held cost: managing the paying workspace's billing.
async function billingManager(tx: AppDatabase, budget: Approval, actorUserId: string) {
  const context = await resolveNeoCoreTenantContext(tx, { workspaceId: budget.payerWorkspaceId, actorUserId,
    permission: "workspace.manage_billing", scope: { type: "workspace", ref: budget.payerWorkspaceId } });
  if (context.environment !== budget.environment) throw new Error("The paying workspace belongs to another environment.");
}

// The limits recorded under this reference for this payer, with whether each is exactly the one described. The
// reference is read from the audit row, so a limit written around the audited path is never found.
function recordedAs(tx: AppDatabase, kind: Kind, budget: Approval) {
  return tx.query<{ effective: Date; exact: boolean }>(`SELECT l.effective_at AS effective,
      (l.period=$5 AND l.effective_at=$6::timestamptz AND l.expires_at=$7::timestamptz AND l.hard_ngn_minor=$8::numeric) AS exact
    FROM neo_cost_budget_limits l JOIN audit_logs a ON a.entity_type=$1 AND a.action=$2 AND a.entity_id=l.id::text
    WHERE l.environment=$3 AND l.workspace_id=$4 AND strpos(a.after_snapshot, $9) > 0`,
  [kind.entity, kind.entity + ".recorded", budget.environment, budget.payerWorkspaceId, budget.period, budget.effectiveAt,
    budget.expiresAt, budget.capMinor, '"reference":"' + budget.reference + '"']);
}

// Limit rows cannot be edited, so a change of mind is a newer row. The newest one that has begun decides.
async function insertLimit(db: AppDatabase, kind: Kind, budget: Approval, capMinor: number, effectiveAt: string, expiresAt: string) {
  const inserted = await db.queryOne<{ id: string }>(`INSERT INTO neo_cost_budget_limits
    (id,workspace_id,environment,capability,budget_category,provider,period,effective_at,expires_at,hard_ngn_minor)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
  [randomUUID(), budget.payerWorkspaceId, budget.environment, CAPABILITY, kind.budgetCategory, PROVIDER, budget.period,
    effectiveAt, expiresAt, capMinor]);
  return inserted?.id;
}

function audit(db: AppDatabase, kind: Kind, actorId: string, action: "recorded" | "revoked", limitId: string, after: Record<string, unknown>) {
  return insertAuditLogAsync(db, { actor: { actorType: "user", actorId }, action: kind.entity + "." + action, entityType: kind.entity,
    entityId: limitId, before: null, after });
}

/** Records an approval once, as the named billing manager. Recording it again never restores a revoked one. */
export async function recordItemAlertBudget(db: AppDatabase, budget: ItemAlertBudget) {
  if (!validItemAlertBudget(budget)) throw new Error("Invalid item alert budget.");
  return record(db, ITEM_ALERTS, budget);
}

export async function recordReminderBudget(db: AppDatabase, budget: ReminderBudget) {
  if (!validReminderBudget(budget)) throw new Error("Invalid reminder budget.");
  return record(db, REMINDERS, budget);
}

function record(db: AppDatabase, kind: Kind, budget: Approval) {
  return db.transaction(async tx => {
    await billingManager(tx, budget, budget.approvedByUserId);
    const decision = await decisionDigest(tx, budget);
    if (!decision) throw new Error("Every approved recipient must be an active customer.");
    // One reference names one approval, so that a stop cannot land on a namesake. The row lock serialises the check.
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id=$1 FOR UPDATE", [budget.payerWorkspaceId]);
    if ((await recordedAs(tx, kind, budget)).some(row => !row.exact)) throw new Error("This approval reference is already used.");
    const id = await insertLimit(tx, kind, budget, budget.capMinor, budget.effectiveAt, budget.expiresAt);
    if (!id) return false;
    await audit(tx, kind, budget.approvedByUserId, "recorded", id, { decision, reference: budget.reference,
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
  return revoke(db, ITEM_ALERTS, budget, actorUserId, now);
}

export async function revokeReminderBudget(db: AppDatabase, budget: ReminderBudget, actorUserId: string, now = new Date().toISOString()) {
  if (!validReminderBudget(budget)) throw new Error("Invalid reminder budget.");
  return revoke(db, REMINDERS, budget, actorUserId, now);
}

function revoke(db: AppDatabase, kind: Kind, budget: Approval, actorUserId: string, now: string) {
  const at = new Date(Math.max(Date.parse(now), Date.parse(budget.effectiveAt) + 1)).toISOString();
  return db.transaction(async tx => {
    await billingManager(tx, budget, actorUserId);
    if (budget.expiresAt <= at || !(await recordedAs(tx, kind, budget)).some(row => row.exact)) return false;
    const replaced = await tx.queryOne(`SELECT 1 FROM neo_cost_budget_limits WHERE environment=$1 AND workspace_id=$2
      AND participant_id IS NULL AND task_id IS NULL AND capability=$3 AND budget_category=$4 AND provider=$5 AND period=$6
      AND effective_at > $7 AND effective_at <= $8`,
    [budget.environment, budget.payerWorkspaceId, CAPABILITY, kind.budgetCategory, PROVIDER, budget.period, budget.effectiveAt, at]);
    if (replaced) return false;
    const id = await insertLimit(tx, kind, budget, 0, at, budget.expiresAt);
    if (!id) return false;
    await audit(tx, kind, actorUserId, "revoked", id, { reference: budget.reference });
    return true;
  });
}

// The newest limit that has begun must be the one this exact decision was audited against, and still unexpired.
async function live(tx: AppDatabase, kind: Kind, budget: Approval) {
  const row = await tx.queryOne<{ id: string; cap: string; expires: Date | null }>(`SELECT id, hard_ngn_minor AS cap, expires_at AS expires
    FROM neo_cost_budget_limits WHERE environment=$1 AND workspace_id=$2 AND participant_id IS NULL AND task_id IS NULL
      AND capability=$3 AND budget_category=$4 AND provider=$5 AND period=$6 AND effective_at <= clock_timestamp()
    ORDER BY effective_at DESC LIMIT 1`,
  [budget.environment, budget.payerWorkspaceId, CAPABILITY, kind.budgetCategory, PROVIDER, budget.period]);
  if (!row || Number(row.cap) !== budget.capMinor || !row.expires
    || row.expires.getTime() !== Date.parse(budget.expiresAt) || row.expires.getTime() <= Date.now()) return false;
  const recorded = await tx.queryOne<{ snapshot: string | null }>(`SELECT after_snapshot AS snapshot FROM audit_logs
    WHERE entity_type=$1 AND entity_id=$2 AND action=$3 AND actor_id=$4`,
  [kind.entity, row.id, kind.entity + ".recorded", budget.approvedByUserId]);
  const decision = await decisionDigest(tx, budget);
  // Erasing the approver rewrites this row, which ends the approval as well.
  return !!decision && !!recorded?.snapshot && recorded.snapshot.includes('"decision":"' + decision + '"');
}

// Money rows name no recipient, task or message thread. Erasing a person removes rows that name them, which would
// hand their spend back to the cap; these survive, and their random send ids point at nothing afterwards.
function hold(tx: AppDatabase, kind: Kind, budget: Approval, sourceOperationId: string, attemptId: string,
  category: "service" | "marketing", ngnMinor: number, at: string) {
  return reserveOperatingCost(tx, {
    workspaceId: budget.payerWorkspaceId, environment: budget.environment, sourceOperationId, attemptId, category,
    capability: CAPABILITY, budgetCategory: kind.budgetCategory, provider: PROVIDER, occurredAt: new Date(at),
    estimateNgnMinor: String(ngnMinor),
  });
}

// The same calculation as a real hold, then undone, so the offer and the send cannot disagree. A nested
// transaction keeps its writes, so only a savepoint undoes them.
async function fitsUnderCap(tx: AppDatabase, kind: Kind, budget: Approval, ngnMinor: number, at: string) {
  await tx.execute("SAVEPOINT neo_notification_budget");
  try {
    const id = "preview:" + randomUUID();
    return (await hold(tx, kind, budget, id, id, budget.categories[0]!, ngnMinor, at)).kind === "reserved";
  } finally {
    await tx.execute("ROLLBACK TO SAVEPOINT neo_notification_budget");
    await tx.execute("RELEASE SAVEPOINT neo_notification_budget");
  }
}

const sameSend = (budget: Approval, send: NotificationReservation) => send.provider === PROVIDER
  && send.routeId === budget.routeId && send.routeBinding === budget.routeBinding && send.environment === budget.environment;

export function itemAlertBudgetPermission(budget: ItemAlertBudget): ItemAlertPermission {
  if (!validItemAlertBudget(budget)) throw new Error("Invalid item alert budget.");
  const recipients = new Set(budget.recipients);
  const allowed = async (tx: AppDatabase, phone: string, ngnMinor: number) =>
    recipients.has(phone) && Number.isSafeInteger(ngnMinor) && ngnMinor >= 0 && await live(tx, ITEM_ALERTS, budget);
  return {
    routeId: budget.routeId,
    routeBinding: budget.routeBinding,
    async allowsCost(tx, phone, ngnMinor) {
      return await allowed(tx, phone, ngnMinor)
        && await fitsUnderCap(tx, ITEM_ALERTS, budget, ngnMinor, new Date().toISOString());
    },
    async reserve(tx, phone, send) {
      const category = send.category;
      if (category === "utility" || !budget.categories.includes(category) || !sameSend(budget, send) || send.estimatedMinor === null
        || !await allowed(tx, phone, send.estimatedMinor)) return false;
      const result = await hold(tx, ITEM_ALERTS, budget, send.deliveryId, send.attemptId, category, send.estimatedMinor, send.at);
      // "unlimited" means no limit applied. That is never permission to spend.
      return result.kind === "reserved" || result.kind === "replay";
    },
  };
}

export type ReminderBudgetPermission = {
  routeId: string;
  /** One send only. It is never combined with a zero-charge proof. */
  once?: true;
  /** Must equal `notificationRouteBinding(route)`; the composition checks it. */
  routeBinding: string;
  /** For a last clock check that needs no query. */
  expiresAt: string;
  /** Whether a send at `dueAt` (now when omitted) is approved and would fit the cap today. Writes nothing. */
  allowsCost: (tx: AppDatabase, phone: string, ngnMinor: number, dueAt?: string) => Promise<boolean>;
  reserve: (tx: AppDatabase, phone: string, send: NotificationReservation) => Promise<boolean>;
  /** The kobo still held for this attempt while the approval is still live, otherwise null. */
  heldMinor: (tx: AppDatabase, phone: string, deliveryId: string, attemptId: string) => Promise<number | null>;
};

export function reminderBudgetPermission(budget: ReminderBudget): ReminderBudgetPermission {
  if (!validReminderBudget(budget)) throw new Error("Invalid reminder budget.");
  const allowed = async (tx: AppDatabase, ngnMinor: number) =>
    Number.isSafeInteger(ngnMinor) && ngnMinor >= 0 && await live(tx, REMINDERS, budget);
  const openHold = async (tx: AppDatabase, deliveryId: string, attemptId: string) => {
    const row = await tx.queryOne<{ held: string | null }>(`SELECT reserved_ngn_minor AS held FROM neo_cost_reservations
      WHERE environment=$1 AND workspace_id=$2 AND source_operation_id=$3 AND attempt_id=$4 AND category='service'
        AND budget_category=$5 AND settled_at IS NULL`,
    [budget.environment, budget.payerWorkspaceId, deliveryId, attemptId, REMINDERS.budgetCategory]);
    return row?.held == null ? null : Number(row.held);
  };
  // Any other hold since the approval began, whatever became of it, used the one send. Money rows name nobody.
  const unused = async (tx: AppDatabase, sameAttempt?: { deliveryId: string; attemptId: string }) => !await tx.queryOne(
    `SELECT 1 FROM neo_cost_reservations
     WHERE environment=$1 AND workspace_id=$2 AND budget_category=$3 AND reserved_at >= $4::timestamptz
       AND NOT (source_operation_id=$5 AND attempt_id=$6) LIMIT 1`,
    [budget.environment, budget.payerWorkspaceId, REMINDERS.budgetCategory, budget.effectiveAt,
      sameAttempt?.deliveryId ?? "", sameAttempt?.attemptId ?? ""]);
  // Exactly one candidate, cancelled ones included, so that whichever falls due first cannot take another's send.
  const theReminder = async (tx: AppDatabase, send: NotificationReservation) => {
    const [intent] = send.intents;
    if (send.intents.length !== 1 || intent?.eventType !== "reminder") return false;
    const confirmed = await tx.query<{ task: string; participant: string }>(
      `SELECT r.task_id AS task, r.participant_id AS participant FROM neo_reminders r JOIN users u ON u.id = r.participant_id
       WHERE u.phone_number = $1 AND u.identity_state = 'active' AND r.route_id = $2 AND r.snoozed_from IS NULL
         AND r.created_at >= $3::timestamptz AND r.request #>> '{when,kind}' = 'once' LIMIT 2`,
      [budget.once!.recipient, budget.routeId, budget.effectiveAt]);
    return confirmed.length === 1 && confirmed[0]!.task === intent.taskId && confirmed[0]!.participant === intent.participantId;
  };
  return {
    routeId: budget.routeId,
    routeBinding: budget.routeBinding,
    expiresAt: budget.expiresAt,
    ...(budget.once ? { once: true as const } : {}),
    async allowsCost(tx, phone, ngnMinor, dueAt) {
      const at = dueAt ?? new Date().toISOString();
      if (budget.once && (phone !== budget.once.recipient || !await unused(tx))) return false;
      return Date.parse(at) < Date.parse(budget.expiresAt) && await allowed(tx, ngnMinor)
        && await fitsUnderCap(tx, REMINDERS, budget, ngnMinor, at);
    },
    async reserve(tx, phone, send) {
      if (send.category !== "service" || !sameSend(budget, send) || send.estimatedMinor === null
        || !await allowed(tx, send.estimatedMinor)) return false;
      if (budget.once) {
        // The payer's row serialises two sends that both find the approval unused.
        // NO KEY: other cost writers take a key share on this row while holding their own lock.
        await tx.queryOne("SELECT id FROM neo_workspaces WHERE id=$1 FOR NO KEY UPDATE", [budget.payerWorkspaceId]);
        if (phone !== budget.once.recipient || !await theReminder(tx, send) || !await unused(tx, send)) return false;
      }
      const result = await hold(tx, REMINDERS, budget, send.deliveryId, send.attemptId, "service", send.estimatedMinor, send.at);
      if (result.kind === "reserved") return true;
      // A replay of a hold already released or settled holds no room any more.
      if (result.kind !== "replay") return false;
      const held = await openHold(tx, send.deliveryId, send.attemptId);
      return held !== null && held >= send.estimatedMinor;
    },
    async heldMinor(tx, phone, deliveryId, attemptId) {
      if (budget.once && phone !== budget.once.recipient) return null;
      return await live(tx, REMINDERS, budget) ? openHold(tx, deliveryId, attemptId) : null;
    },
  };
}

/** While staging is closed, a number must be on both tester lists before money is offered or held. */
export const listedOnStaging = (env: RuntimeEnv, phone: string) => env.STAGING_OPEN_ACCESS_ENABLED === true
  || (env.STAGING_ALLOWED_RECIPIENT_PHONES?.includes(phone) === true && env.CLOSED_BETA_PHONE_NUMBERS?.includes(phone) === true);

// The one approval the operator names. Naming it approves nothing: every check still reads the record a billing
// manager made. Absent or unreadable, there is no permission.
function namedApproval<T extends Approval, P>(env: RuntimeEnv, value: string | undefined, build: (budget: T) => P, unreadable: string) {
  if (env.APP_ENV !== "staging" || !value?.trim()) return;
  try {
    const budget = JSON.parse(value) as T;
    if (budget.environment !== "staging") throw new Error("Not a staging approval.");
    return build(budget);
  } catch {
    console.warn(unreadable);
    return;
  }
}

export function stagingItemAlertPermission(env: RuntimeEnv, approval: string | undefined): ItemAlertPermission | undefined {
  const permission = namedApproval(env, approval, itemAlertBudgetPermission, "neo.item_alerts.approval_unreadable");
  return permission && {
    ...permission,
    allowsCost: async (tx, phone, ngnMinor) => listedOnStaging(env, phone) && await permission.allowsCost(tx, phone, ngnMinor),
    reserve: async (tx, phone, send) => listedOnStaging(env, phone) && await permission.reserve!(tx, phone, send),
  };
}

export function stagingReminderBudgetPermission(env: RuntimeEnv, approval: string | undefined): ReminderBudgetPermission | undefined {
  const permission = namedApproval(env, approval, reminderBudgetPermission, "neo.reminders.approval_unreadable");
  return permission && {
    ...permission,
    allowsCost: async (tx, phone, ngnMinor, dueAt) =>
      listedOnStaging(env, phone) && await permission.allowsCost(tx, phone, ngnMinor, dueAt),
    reserve: async (tx, phone, send) => listedOnStaging(env, phone) && await permission.reserve(tx, phone, send),
    heldMinor: async (tx, phone, deliveryId, attemptId) =>
      listedOnStaging(env, phone) ? permission.heldMinor(tx, phone, deliveryId, attemptId) : null,
  };
}

/** What the server gives the reminder composition: the zero-charge proof, the paid approval, both or neither. */
export function stagingReminderDelivery<Z extends { routeId: string }>(zero: Z | undefined,
  budget: ReminderBudgetPermission | undefined): Z | (Z & { budget: ReminderBudgetPermission })
  | { routeId: string; budget: ReminderBudgetPermission } | undefined {
  // Proof and approval for different routes cannot share one composition. The paid one is then left out.
  if (budget?.once) return { routeId: budget.routeId, budget };
  if (!budget || (zero && zero.routeId !== budget.routeId)) return zero;
  return zero ? { ...zero, budget } : { routeId: budget.routeId, budget };
}
