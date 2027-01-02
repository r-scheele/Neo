import { insertAuditLogAsync } from "../audit";
import { boundOperatingCost, reconcileOperatingReservation } from "../costs/budgets";
import { findCurrentCost } from "../costs/events";
import { observeOperatingCost, recordWhatsAppCost, type WhatsAppCostInput } from "../costs/metering";
import { findCostRate } from "../costs/pricing";
import { providerReferenceHash, statedCharge } from "../costs/whatsapp-pricing";
import type { AppDatabase } from "../db";
import type { AppEnv } from "../env";
import { operationErrorMetadata } from "../../neo-core/operation-telemetry";
import { notificationCategory, type NotificationIntent } from "./contract";

/** Meta rate market for a recipient. Only Nigeria has sourced rates; anything else stays unpriced. */
const market = (phone: string) => phone.startsWith("+234") ? "NG" : "unknown";

type SentAttempt = {
  state: "started" | "unknown" | "accepted" | "delivered" | "read" | "failed" | "rejected";
  mode: "in_session" | "template"; provider: string; accountId: string; addressId: string; environment: AppEnv;
  startedAt: Date; deliveryId: string; participantId: string; phone: string; intent: NotificationIntent;
  routeId: string; reference: string | null;
};

/**
 * Brings the one cost line of an attempted send up to date with the attempt's state. Call only after the
 * transport was (or may have been) invoked. Meta charges delivered messages, so an accepted or unknown send
 * stays pending until a receipt. A failure to record never affects the send; it leaves a metering gap.
 */
export async function recordNotificationCost(tx: AppDatabase, attemptId: string, accountTimeZone?: string) {
  const { timeout } = (await tx.queryOne<{ timeout: string }>("SELECT current_setting('lock_timeout') AS timeout"))!;
  await tx.execute("SAVEPOINT neo_notification_cost");
  try {
    // The caller holds the participant lock, so bookkeeping must not queue behind another cost writer for long.
    await tx.execute("SET LOCAL lock_timeout = '500ms'");
    const attempt = await tx.queryOne<SentAttempt>(
      `SELECT attempt.state, attempt.mode, attempt.provider, attempt.account_id AS "accountId", attempt.address_id AS "addressId",
         attempt.environment, attempt.started_at AS "startedAt", delivery.id AS "deliveryId",
         delivery.participant_id AS "participantId", participant.phone_number AS phone, item.intent,
         delivery.route_id AS "routeId", attempt.provider_reference AS reference
       FROM neo_notification_attempts attempt
       JOIN neo_notification_deliveries delivery ON delivery.id = attempt.delivery_id
       JOIN users participant ON participant.id = delivery.participant_id
       JOIN LATERAL (SELECT intent FROM neo_notification_intents WHERE delivery_id = delivery.id
         ORDER BY suppressed_reason IS NOT NULL, ordinal LIMIT 1) item ON true
       WHERE attempt.id = $1`, [attemptId],
    );
    if (attempt) await record(tx, attemptId, attempt, accountTimeZone);
  } catch (error) {
    await tx.execute("ROLLBACK TO SAVEPOINT neo_notification_cost");
    console.warn("neo.notification_cost.unrecorded", operationErrorMetadata(error));
  } finally {
    await tx.execute("RELEASE SAVEPOINT neo_notification_cost");
    await tx.queryOne("SELECT set_config('lock_timeout', $1, true)", [timeout]);
  }
}

async function record(tx: AppDatabase, attemptId: string, attempt: SentAttempt, accountTimeZone?: string) {
  const { intent, state } = attempt;
  const category = attempt.mode === "in_session" ? "service" : notificationCategory(intent.purpose);
  const delivered = state === "delivered" || state === "read";
  const notCharged = state === "rejected" || state === "failed";
  // Delivery does not say whether Meta charged a service message: its free allowance is shared with traffic Neo does
  // not count here. The line, and any budget held for it, stays open until Meta states the pricing. A template with
  // nothing stated is priced on delivery. A charged service message also needs the Meta account's billing month.
  const stated = delivered && attempt.reference ? (await statedCharge(tx, {
    ...attempt, referenceHash: providerReferenceHash(attempt.reference), since: new Date(attempt.startedAt),
  }, category)).charge : undefined;
  const charge = stated ?? (category === "service" ? "unclear" : "billable");
  const billing = notCharged || stated === "free" ? "free"
    : delivered && charge === "billable" && (category !== "service" || accountTimeZone) ? "billable" : "unknown";
  // A task decides the tenant. Notification tasks are personal, so only untasked work names a workspace.
  const owner = intent.taskId ? { taskId: intent.taskId } : { workspaceId: intent.workspaceId };
  // A held reservation names the payer and budget. Its cost line must use the same ones, or the hold never settles.
  // It names no person either: the line must outlive the recipient's erasure, or the budget would be refunded.
  const held = await tx.queryOne<{ workspaceId: string; budgetCategory: string }>(
    `SELECT workspace_id AS "workspaceId", budget_category AS "budgetCategory" FROM neo_cost_reservations
     WHERE environment=$1 AND source_operation_id=$2 AND attempt_id=$3 AND workspace_id IS NOT NULL`,
    [attempt.environment, attempt.deliveryId, attemptId]);
  const scope = {
    ...(held ? { workspaceId: held.workspaceId } : { ...owner, participantId: attempt.participantId }), environment: attempt.environment,
    sourceOperationId: attempt.deliveryId, attemptId,
  };
  const input: WhatsAppCostInput = {
    ...scope, category, billing, provider: attempt.provider, market: market(attempt.phone),
    correlationId: held ? undefined : intent.correlationId, occurredAt: new Date(attempt.startedAt), accountTimeZone,
    ...(held && { budgetCategory: held.budgetCategory }),
    outcome: notCharged ? "failure" : delivered || state === "accepted" ? "success" : "unknown",
    // Service allowances belong to the business phone; template volume tiers to the business account.
    volumeAccount: category === "service" ? attempt.addressId : attempt.accountId,
  };
  const write = async () => {
    const current = await findCurrentCost(tx, { ...scope, category });
    // A recorded non-charge cannot be turned into a charge here. Mark it for the invoice instead of guessing.
    if (delivered && current?.outcome === "failure") throw new Error("Delivery reported after a failed notification.");
    input.retry = Boolean(await tx.queryOne(
      `SELECT 1 FROM neo_cost_events event JOIN neo_notification_attempts earlier ON earlier.id = event.attempt_id
       WHERE event.environment = $1 AND event.source_operation_id = $2 AND earlier.started_at < $3 LIMIT 1`,
      [attempt.environment, attempt.deliveryId, input.occurredAt.toISOString()]));
    await recordWhatsAppCost(tx, input);
    // Settles a delivered or failed send. An accepted or unknown one stays held until a receipt or an operator.
    if (held) await reconcileOperatingReservation(tx, { ...scope, category });
  };
  if (input.workspaceId) {
    await observeOperatingCost(tx, {
      workspaceId: input.workspaceId, participantId: input.participantId, source: "notification_send",
      sourceOperationId: attemptId, capability: "notifications", correlationId: input.correlationId,
      occurredAt: input.occurredAt, provider: attempt.provider, category, budgetCategory: input.budgetCategory,
    }, write);
    return;
  }
  // Metering gaps belong to a workspace. Without one, the audit log keeps the durable marker.
  await tx.execute("SAVEPOINT neo_notification_cost_line");
  try {
    await write();
  } catch (error) {
    await tx.execute("ROLLBACK TO SAVEPOINT neo_notification_cost_line");
    // One marker per attempt, however often its receipt is repeated.
    if (!await tx.queryOne("SELECT 1 FROM audit_logs WHERE entity_type = 'neo_notification_attempt' AND entity_id = $1 AND action = 'notification.cost_unrecorded'",
      [attemptId])) {
      await insertAuditLogAsync(tx, { actor: { actorType: "system", actorId: "neo-notifications" },
        action: "notification.cost_unrecorded", entityType: "neo_notification_attempt", entityId: attemptId,
        before: null, after: { state, category } });
    }
    console.warn("neo.notification_cost.unrecorded", operationErrorMetadata(error));
  } finally {
    await tx.execute("RELEASE SAVEPOINT neo_notification_cost_line");
  }
}

/**
 * Upper bound of one message in whole kobo from the current rate record, or null when none prices it.
 * A broken or absurd rate leaves the cost unknown instead of failing the notification.
 */
export async function estimateNotificationCost(tx: AppDatabase, input: {
  provider: string; phone: string; category: "service" | "utility" | "marketing"; occurredAt: Date;
}) {
  await tx.execute("SAVEPOINT neo_notification_estimate");
  try {
    const bound = await boundOperatingCost(tx, {
      provider: input.provider, product: "whatsapp", operation: "send", market: market(input.phone),
      category: input.category, unit: "message", occurredAt: input.occurredAt, quantity: "1",
    });
    const kobo = bound === null ? null : Math.ceil(Number(bound));
    // The attempt column is a 32-bit integer.
    return kobo !== null && kobo <= 2_147_483_647 ? kobo : null;
  } catch (error) {
    await tx.execute("ROLLBACK TO SAVEPOINT neo_notification_estimate");
    console.warn("neo.notification_cost.unestimated", operationErrorMetadata(error));
    return null;
  } finally {
    await tx.execute("RELEASE SAVEPOINT neo_notification_estimate");
  }
}

/**
 * False when a free-form service message to this phone could be charged by the rate records at `at`. No current rate
 * record leaves verified evidence to decide. A record must come to zero: positive or unconvertible does not.
 * It adds to that evidence and to provider certification, and replaces neither.
 */
export async function serviceMessageUnchargeable(tx: AppDatabase, provider: string, phone: string, at: Date) {
  // Nigeria is the only market with sourced rates.
  if (!phone.startsWith("+234")) return false;
  const price = { provider, category: "service" as const };
  return !await findCostRate(tx, { ...price, product: "whatsapp", operation: "send", market: "NG", unit: "message" }, at)
    || await estimateNotificationCost(tx, { ...price, phone, occurredAt: at }) === 0;
}
