import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import {
  enqueueOutboxCommand, NEO_SCHEDULED_COMMAND, type OutboxCommand, type ScheduledOutboxHandler,
} from "../shared/durable-queue";
import {
  authorizeNeoReport, NeoReportError, neoReportMonth, parseNeoReportSelection, readNeoProgrammeReport,
  shiftNeoReportMonth, type NeoProgrammeReport, type NeoReportActor, type NeoReportSelection,
} from "./programme-reporting";
import { NeoTenantIsolationError } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

const CONTRACT = "neo-monthly-report-v1";
const SUBJECT = "neo_report_schedule";
type Delivery = {
  workspace_id: string; schedule_id: string; month: string; recipient_user_id: string;
  status: "pending" | "delivered" | "access_revoked" | "failed" | "cancelled";
  selection_json: string;
};
type ScheduleKey = Pick<Delivery, "workspace_id" | "schedule_id">;

export async function scheduleNeoMonthlyReport(
  db: AppDatabase, actor: NeoReportActor, input: unknown, now = new Date().toISOString(),
) {
  const selection = parseNeoReportSelection(input);
  const selectionJson = JSON.stringify(selection);
  const digest = createHash("sha256").update(JSON.stringify([actor.workspaceId, actor.actorUserId, selection])).digest("hex");
  const firstMonth = neoReportMonth(now);
  return await db.transaction(async (tx) => {
    await authorizeNeoReport(tx, actor, selection, true);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-report-selection:${digest}`]);
    const active = await tx.queryOne<{ id: string }>(
      `SELECT id FROM neo_report_schedules
       WHERE workspace_id = $1 AND recipient_user_id = $2 AND selection_digest = $3 AND ended_at IS NULL`,
      [actor.workspaceId, actor.actorUserId, digest],
    );
    if (active) return { id: active.id, created: false };
    const id = randomUUID();
    await tx.execute(
      `INSERT INTO neo_report_schedules (id, workspace_id, recipient_user_id, selection_json, created_at, selection_digest)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, actor.workspaceId, actor.actorUserId, selectionJson, now, digest],
    );
    await queueMonth(tx, { workspace_id: actor.workspaceId, schedule_id: id }, firstMonth, now);
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: actor.workspaceId, actor: { type: "user", userId: actor.actorUserId }, action: "neo.report.schedule_created",
      subjectType: SUBJECT, subjectId: id, metadata: { firstMonth, programmes: selection.instanceIds.length, metrics: selection.metrics }, now,
    });
    return { id, created: true };
  });
}

export async function cancelNeoMonthlyReport(db: AppDatabase, actor: NeoReportActor, scheduleId: string, now = new Date().toISOString()) {
  return await db.transaction(async (tx) => {
    const schedule = await tx.queryOne<{ ended_at: string | null }>(
      `SELECT ended_at FROM neo_report_schedules
       WHERE workspace_id = $1 AND recipient_user_id = $2 AND id = $3 FOR UPDATE`,
      [actor.workspaceId, actor.actorUserId, scheduleId],
    );
    if (!schedule) throw new NeoReportError("not_found", "Report unavailable.");
    if (schedule.ended_at) return;
    await tx.execute("UPDATE neo_report_schedules SET ended_at = $1 WHERE workspace_id = $2 AND id = $3", [now, actor.workspaceId, scheduleId]);
    await tx.execute(
      `UPDATE neo_report_deliveries SET status = 'cancelled', processed_at = $1
       WHERE workspace_id = $2 AND schedule_id = $3 AND status = 'pending'`,
      [now, actor.workspaceId, scheduleId],
    );
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: actor.workspaceId, actor: { type: "user", userId: actor.actorUserId }, action: "neo.report.schedule_cancelled",
      subjectType: SUBJECT, subjectId: scheduleId, now,
    });
  });
}

async function queueMonth(db: AppDatabase, key: ScheduleKey, month: string, now: string) {
  const dueAt = `${shiftNeoReportMonth(month, 1)}-01T00:00:00.000Z`;
  const { command } = await enqueueOutboxCommand(db, {
    tenantId: key.workspace_id, domain: "neo_core", commandType: NEO_SCHEDULED_COMMAND, commandContractVersion: CONTRACT,
    aggregateType: SUBJECT, aggregateId: key.schedule_id, actionId: key.schedule_id,
    payload: { month }, provider: "internal", orderingSequence: 0,
    idempotencyKey: `neo-report:${key.schedule_id}:${month}`, maxAttempts: 4, notBefore: dueAt, now,
  });
  await db.execute(
    `INSERT INTO neo_report_deliveries (workspace_id, schedule_id, month, outbox_id, status)
     VALUES ($1, $2, $3, $4, 'pending') ON CONFLICT (workspace_id, schedule_id, month) DO NOTHING`,
    [key.workspace_id, key.schedule_id, month, command.id],
  );
}

function loadOccurrence(db: AppDatabase, command: OutboxCommand) {
  if (command.domain !== "neo_core" || command.commandContractVersion !== CONTRACT || command.aggregateType !== SUBJECT
    || command.actionId !== command.aggregateId || !command.payload || typeof command.payload !== "object"
    || !("month" in command.payload) || typeof command.payload.month !== "string"
    || command.idempotencyKey !== `neo-report:${command.aggregateId}:${command.payload.month}`) return undefined;
  return db.queryOne<Delivery>(
    `SELECT d.workspace_id, d.schedule_id, d.month, d.status, s.recipient_user_id, s.selection_json
     FROM neo_report_deliveries d JOIN neo_report_schedules s ON s.workspace_id = d.workspace_id AND s.id = d.schedule_id
     WHERE d.workspace_id = $1 AND d.schedule_id = $2 AND d.month = $3 AND d.outbox_id = $4`,
    [command.tenantId, command.aggregateId, command.payload.month, command.id],
  );
}

async function finishOccurrence(
  db: AppDatabase, occurrence: Delivery, status: Exclude<Delivery["status"], "pending">, now: string, report?: NeoProgrammeReport,
) {
  const updated = await db.execute(
    `UPDATE neo_report_deliveries SET status = $1, processed_at = $2, report_json = $3
     WHERE workspace_id = $4 AND schedule_id = $5 AND month = $6 AND status = 'pending'`,
    [status, now, report ? JSON.stringify(report) : null, occurrence.workspace_id, occurrence.schedule_id, occurrence.month],
  );
  if (!updated.changes) return;
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: occurrence.workspace_id, actor: { type: "system" }, action: `neo.report.${status}`,
    subjectType: SUBJECT, subjectId: occurrence.schedule_id, metadata: { month: occurrence.month, channel: "workspace_inbox" }, now,
  });
  if (status === "access_revoked") {
    await db.execute("UPDATE neo_report_schedules SET ended_at = $1 WHERE workspace_id = $2 AND id = $3", [now, occurrence.workspace_id, occurrence.schedule_id]);
  } else {
    await queueMonth(db, occurrence, shiftNeoReportMonth(occurrence.month, 1), now);
  }
}

export function withNeoMonthlyReportOutbox(programme: ScheduledOutboxHandler): ScheduledOutboxHandler {
  const isReport = (command: OutboxCommand) => command.commandContractVersion === CONTRACT;
  return {
    async lockScope(db, command) {
      if (!isReport(command)) return await programme.lockScope(db, command);
      await db.queryOne("SELECT id FROM neo_report_schedules WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [command.tenantId, command.aggregateId]);
    },
    async execute(db, command, now) {
      if (!isReport(command)) return await programme.execute(db, command, now);
      const occurrence = await loadOccurrence(db, command);
      if (!occurrence) return { outcome: "unavailable" };
      if (occurrence.status !== "pending") return { outcome: occurrence.status };
      const actor = { workspaceId: occurrence.workspace_id, actorUserId: occurrence.recipient_user_id };
      const selection: NeoReportSelection = parseNeoReportSelection(JSON.parse(occurrence.selection_json));
      let report: NeoProgrammeReport;
      try {
        await authorizeNeoReport(db, actor, selection, true);
        report = await readNeoProgrammeReport(db, actor, { selection, fromMonth: occurrence.month, throughMonth: occurrence.month }, now);
        await authorizeNeoReport(db, actor, selection, true);
      } catch (error) {
        if (!(error instanceof NeoTenantIsolationError) && !(error instanceof NeoReportError && error.code === "not_found")) throw error;
        await finishOccurrence(db, occurrence, "access_revoked", now);
        return { outcome: "access_revoked" };
      }
      await finishOccurrence(db, occurrence, "delivered", now, report);
      return { outcome: "delivered" };
    },
    async recordFailure(db, command, now) {
      if (!isReport(command)) return await programme.recordFailure(db, command, now);
      if (command.status !== "dead_letter") return;
      const occurrence = await loadOccurrence(db, command);
      if (occurrence?.status !== "pending") return;
      await finishOccurrence(db, occurrence, "failed", now);
      // Delivery is transactional, so there is no external result to reconcile before the next month.
      await db.execute(
        "UPDATE outbox_commands SET reconciliation_status = 'failed' WHERE tenant_id = $1 AND id = $2 AND status = 'dead_letter'",
        [command.tenantId, command.id],
      );
    },
  };
}

export async function listNeoReportDeliveries(db: AppDatabase, actor: NeoReportActor) {
  return await db.transaction(async (tx) => {
    const deliveries = await tx.query<{
      schedule_id: string; month: string; status: Delivery["status"]; processed_at: string | null; selection_json: string;
    }>(
      `WITH recipient_deliveries AS (
         SELECT d.schedule_id, d.month, d.status, d.processed_at, s.selection_json, s.ended_at
         FROM neo_report_schedules s JOIN neo_report_deliveries d ON d.workspace_id = s.workspace_id AND d.schedule_id = s.id
         WHERE s.workspace_id = $1 AND s.recipient_user_id = $2
       ), inbox AS (
         SELECT * FROM recipient_deliveries WHERE status = 'pending' AND ended_at IS NULL
         UNION ALL
         (SELECT * FROM recipient_deliveries WHERE status <> 'pending' ORDER BY month DESC, schedule_id LIMIT 50)
       )
       SELECT schedule_id, month, status, processed_at, selection_json FROM inbox
       ORDER BY month DESC, schedule_id`,
      [actor.workspaceId, actor.actorUserId],
    );
    const visible = [];
    const selections = new Map<string, { programmes: string[]; metrics: NeoReportSelection["metrics"] } | null>();
    for (const { selection_json, ...delivery } of deliveries) {
      let details = selections.get(selection_json);
      if (details === undefined) {
        try {
          const selection = parseNeoReportSelection(JSON.parse(selection_json));
          const programmes = (await authorizeNeoReport(tx, actor, selection)).map(({ name }) => name);
          details = { programmes, metrics: selection.metrics };
        } catch (error) {
          if (!(error instanceof NeoTenantIsolationError) && !(error instanceof NeoReportError && error.code === "not_found")) throw error;
          details = null;
        }
        selections.set(selection_json, details);
      }
      if (details) visible.push({ ...delivery, ...details });
    }
    return visible;
  });
}

export async function readNeoReportDelivery(db: AppDatabase, actor: NeoReportActor, scheduleId: string, month: string) {
  return await db.transaction(async (tx) => {
    const params = [actor.workspaceId, actor.actorUserId, scheduleId, month];
    const scope = `FROM neo_report_schedules s JOIN neo_report_deliveries d ON d.workspace_id = s.workspace_id AND d.schedule_id = s.id
      WHERE s.workspace_id = $1 AND s.recipient_user_id = $2 AND s.id = $3 AND d.month = $4 AND d.status = 'delivered'`;
    const delivery = await tx.queryOne<{ selection_json: string }>(`SELECT s.selection_json ${scope}`, params);
    if (!delivery) throw new NeoReportError("not_found", "Report unavailable.");
    await authorizeNeoReport(tx, actor, parseNeoReportSelection(JSON.parse(delivery.selection_json)));
    const snapshot = await tx.queryOne<{ report_json: string }>(`SELECT d.report_json ${scope}`, params);
    if (!snapshot) throw new NeoReportError("not_found", "Report unavailable.");
    return JSON.parse(snapshot.report_json) as NeoProgrammeReport;
  });
}
