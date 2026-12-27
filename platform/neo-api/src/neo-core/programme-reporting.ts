import type { AppDatabase } from "../shared/db";
import type { NeoWorkspacePermission } from "./membership";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";

export const NEO_REPORT_METRICS = ["revenue", "completion", "records"] as const;
export type NeoReportMetric = typeof NEO_REPORT_METRICS[number];
export type NeoReportActor = { workspaceId: string; actorUserId: string };
export type NeoReportSelection = { instanceIds: string[]; metrics: NeoReportMetric[] };
type ReportProgramme = { id: string; name: string; definition_id: string };
type Money = {
  currency: string;
  grossMinor: string | null; refundedMinor: string | null; netMinor: string | null;
  captures: number; refunds: number; unallocatedReceipts: number; unlinkedRefunds: number; legacyEvents: number;
};
type ResultRow = {
  month: string;
  instanceId: string;
  programme: string;
  revenue?: Money[];
  completion?: { approvedApplications: number };
  records?: { recordType: string; activeCreated: number }[];
};
export type NeoProgrammeReport = {
  timeZone: "UTC";
  asOf: string;
  months: { month: string; from: string; before: string; inProgress: boolean }[];
  metrics: NeoReportMetric[];
  notes: string[];
  undatedApprovals: { instanceId: string; programme: string; count: number }[];
  rows: ResultRow[];
};

export class NeoReportError extends Error {
  constructor(public readonly code: "invalid_report" | "not_found" | "format_unavailable", message: string) {
    super(message);
    this.name = "NeoReportError";
  }
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const MONTH = /^(20[0-9]{2})-(0[1-9]|1[0-2])$/;
const metricPermission: Record<NeoReportMetric, NeoWorkspacePermission> = {
  revenue: "payment.read", completion: "submission.read", records: "programme.read",
};

export function parseNeoReportSelection(input: unknown): NeoReportSelection {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some((key) => key !== "instanceIds" && key !== "metrics")) {
    throw new NeoReportError("invalid_report", "Choose programmes and report metrics.");
  }
  const { instanceIds, metrics } = input as Record<string, unknown>;
  if (!Array.isArray(instanceIds) || instanceIds.length < 1 || instanceIds.length > 10
    || !instanceIds.every((id) => typeof id === "string" && ID.test(id))
    || new Set(instanceIds).size !== instanceIds.length
    || !Array.isArray(metrics) || metrics.length < 1 || metrics.length > NEO_REPORT_METRICS.length
    || !metrics.every((metric) => NEO_REPORT_METRICS.includes(metric))
    || new Set(metrics).size !== metrics.length) {
    throw new NeoReportError("invalid_report", "Choose up to ten distinct programmes and supported metrics.");
  }
  return { instanceIds: [...instanceIds].sort(), metrics: NEO_REPORT_METRICS.filter((metric) => metrics.includes(metric)) };
}

export function neoReportMonth(instant: string): string {
  return new Date(instant).toISOString().slice(0, 7);
}

export function shiftNeoReportMonth(month: string, offset: number): string {
  const match = MONTH.exec(month);
  if (!match) throw new NeoReportError("invalid_report", "Use a month in YYYY-MM format.");
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1 + offset, 1)).toISOString().slice(0, 7);
}

export async function authorizeNeoReport(
  db: AppDatabase, actor: NeoReportActor, selection: NeoReportSelection, manage = false,
): Promise<ReportProgramme[]> {
  const programmes = await db.query<ReportProgramme>(
    "SELECT id, name, definition_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR SHARE",
    [actor.workspaceId, selection.instanceIds],
  );
  if (programmes.length !== selection.instanceIds.length) throw new NeoReportError("not_found", "Report unavailable.");
  const member = await db.queryOne<{ role_id: string }>(
    "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE",
    [actor.workspaceId, actor.actorUserId],
  );
  if (member) await db.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [actor.workspaceId, member.role_id]);
  await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [actor.workspaceId]);
  if (selection.metrics.includes("records")) {
    await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.read" });
  }
  const permissions = new Set<NeoWorkspacePermission>(["programme.read", ...selection.metrics.map((metric) => metricPermission[metric])]);
  if (manage) permissions.add("programme.manage");
  for (const ref of new Set(programmes.map((programme) => programme.definition_id))) {
    // One read returns every permission for this scope, so a role change cannot mix two versions of the role.
    const { authorization } = await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.read", scope: { type: "application", ref } });
    if (![...permissions].every((permission) => authorization.permissions.includes(permission))) {
      throw new NeoTenantIsolationError("forbidden", "Access denied.");
    }
  }
  return programmes;
}

export async function listNeoReportProgrammes(db: AppDatabase, actor: NeoReportActor) {
  const candidates = await db.query<ReportProgramme>(
    `SELECT p.id, p.name, p.definition_id
     FROM neo_programme_instances p
     JOIN neo_workspaces w ON w.id = p.workspace_id
     WHERE p.workspace_id = $1 AND (w.owner_user_id = $2 OR EXISTS (
       SELECT 1 FROM neo_workspace_members m JOIN neo_workspace_member_scopes s ON s.member_id = m.id
       WHERE m.workspace_id = p.workspace_id AND m.user_id = $2 AND m.status = 'active'
         AND ((s.scope_type = 'workspace' AND s.scope_ref = p.workspace_id)
           OR (s.scope_type = 'application' AND s.scope_ref = p.definition_id))
     )) ORDER BY p.key LIMIT 101`,
    [actor.workspaceId, actor.actorUserId],
  );
  const permissions = new Map<string, NeoWorkspacePermission[]>();
  try {
    const context = await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.read" });
    permissions.set("workspace", context.authorization.permissions);
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError) || error.code !== "forbidden") throw error;
  }
  const options: { id: string; name: string; metrics: NeoReportMetric[] }[] = [];
  for (const programme of candidates.slice(0, 100)) {
    const workspacePermissions = permissions.get("workspace");
    let allowed = workspacePermissions ?? permissions.get(programme.definition_id);
    if (!allowed) {
      try {
        const context = await resolveNeoCoreTenantContext(db, {
          ...actor, permission: "programme.read", scope: { type: "application", ref: programme.definition_id },
        });
        allowed = context.authorization.permissions;
      } catch (error) {
        if (!(error instanceof NeoTenantIsolationError) || error.code !== "forbidden") throw error;
        allowed = [];
      }
      permissions.set(programme.definition_id, allowed);
    }
    if (!allowed.length) continue;
    options.push({ id: programme.id, name: programme.name, metrics: NEO_REPORT_METRICS.filter((metric) =>
      (metric !== "records" || Boolean(workspacePermissions)) && allowed.includes(metricPermission[metric])) });
  }
  if (!options.length && !permissions.has("workspace")) throw new NeoReportError("not_found", "Report unavailable.");
  return { options, truncated: candidates.length > 100 };
}

export async function readNeoProgrammeReport(
  db: AppDatabase, actor: NeoReportActor,
  input: { selection: unknown; fromMonth: string; throughMonth: string },
  now = new Date().toISOString(),
): Promise<NeoProgrammeReport> {
  const selection = parseNeoReportSelection(input.selection);
  const asOf = new Date(now).toISOString();
  const months = neoProgrammeReportMonths(input, asOf);
  return await db.transaction(async (tx) => {
    const programmes = await authorizeNeoReport(tx, actor, selection);
    return await aggregateNeoProgrammeReport(tx, actor.workspaceId, selection, programmes, months, asOf);
  });
}

export function neoProgrammeReportMonths(input: { fromMonth: string; throughMonth: string }, asOf: string) {
  const currentMonth = neoReportMonth(asOf);
  const through = shiftNeoReportMonth(input.throughMonth, 0);
  const from = shiftNeoReportMonth(input.fromMonth, 0);
  if (from > through || through > currentMonth || through > shiftNeoReportMonth(from, 11)) {
    throw new NeoReportError("invalid_report", "Choose up to twelve months ending in or before the current month.");
  }
  const months: NeoProgrammeReport["months"] = [];
  for (let month = from; month <= through; month = shiftNeoReportMonth(month, 1)) {
    const inProgress = month === currentMonth;
    months.push({ month, from: `${month}-01T00:00:00.000Z`,
      before: inProgress ? asOf : `${shiftNeoReportMonth(month, 1)}-01T00:00:00.000Z`, inProgress });
  }
  return months;
}

export async function aggregateNeoProgrammeReport(
  db: AppDatabase, workspaceId: string, selection: NeoReportSelection, programmes: ReportProgramme[],
  months: NeoProgrammeReport["months"], asOf: string,
): Promise<NeoProgrammeReport> {
  const range = [workspaceId, selection.instanceIds, months[0]!.from, months.at(-1)!.before];
  const counts = await db.query<{ instance_id: string; month: string | null; metric: "completion" | "records"; record_type: string | null; count: number }>(
    `SELECT instance_id, left(decided_at, 7) AS month, 'completion' AS metric, NULL::text AS record_type, count(*)::int AS count
     FROM neo_programme_submissions
     WHERE $5 AND workspace_id = $1 AND instance_id = ANY($2::text[]) AND kind = 'application' AND status = 'approved'
       AND (decided_at IS NULL OR (decided_at >= $3 AND decided_at < $4))
     GROUP BY instance_id, left(decided_at, 7)
     UNION ALL
     SELECT instance_id, left(created_at, 7), 'records', record_type, count(*)::int
     FROM neo_records
     WHERE $6 AND workspace_id = $1 AND instance_id = ANY($2::text[]) AND archived_at IS NULL
       AND created_at >= $3 AND created_at < $4
     GROUP BY instance_id, left(created_at, 7), record_type
     ORDER BY record_type`,
    [...range, selection.metrics.includes("completion"), selection.metrics.includes("records")],
  );
  const money = selection.metrics.includes("revenue") ? await readReportMoney(db, range) : [];
  return {
    timeZone: "UTC", asOf, months, metrics: selection.metrics,
    notes: [
      ...(selection.metrics.includes("revenue") ? [
        "Revenue is allocated receipts less allocated refunds, in minor units and grouped by currency. Receipts use confirmation date and refunds use allocation date.",
        "Unallocated receipts, unlinked refunds and legacy events are excluded and counted as evidence gaps. A blank amount means there was no allocated evidence for that currency and period.",
        "These are programme payment movements. Provider fees, bank settlement and workspace subscription billing are outside this report.",
      ] : []),
      ...(selection.metrics.includes("completion") ? [
        "Completion counts currently approved applications by decision date. Undated approvals are reported separately per programme. Attendance and programme delivery are not recorded here.",
      ] : []),
      ...(selection.metrics.includes("records") ? ["Record counts cover currently active generic records by creation date and record type."] : []),
      ...(months.some((month) => month.inProgress) ? ["The current month is in progress."] : []),
    ],
    undatedApprovals: programmes.flatMap(({ id, name }) => {
      const count = counts.find((entry) => entry.instance_id === id && entry.metric === "completion" && entry.month === null)?.count;
      return count ? [{ instanceId: id, programme: name, count }] : [];
    }),
    rows: months.flatMap(({ month }) => programmes.map(({ id, name }) => {
      const related = counts.filter((count) => count.instance_id === id);
      return {
        month, instanceId: id, programme: name,
        ...(selection.metrics.includes("revenue") ? {
          revenue: money.filter((entry) => entry.month === month && entry.instance_id === id).map(({ currency, grossMinor, refundedMinor, netMinor, captures, refunds, unallocatedReceipts, unlinkedRefunds, legacyEvents }) =>
            ({ currency, grossMinor, refundedMinor, netMinor, captures, refunds, unallocatedReceipts, unlinkedRefunds, legacyEvents })),
        } : {}),
        ...(selection.metrics.includes("completion") ? {
          completion: {
            approvedApplications: related.find((entry) => entry.metric === "completion" && entry.month === month)?.count ?? 0,
          },
        } : {}),
        ...(selection.metrics.includes("records") ? {
          records: related.filter((entry) => entry.metric === "records" && entry.month === month)
            .map((entry) => ({ recordType: entry.record_type!, activeCreated: entry.count })),
        } : {}),
      };
    })),
  };
}

function readReportMoney(db: AppDatabase, range: unknown[]) {
  // An allocated receipt/refund and its event describe the same movement. Read the amounts from
  // the payment balance sources; use the linked refund event only for its allocation timestamp.
  return db.query<Money & { month: string; instance_id: string }>(
    `WITH evidence AS (
       SELECT instance_id, currency, confirmed_at AS at, amount_minor_units AS amount,
         CASE WHEN disposition = 'allocated' THEN 'capture' ELSE 'unallocated' END AS kind
       FROM neo_programme_payment_receipts
       WHERE workspace_id = $1 AND instance_id = ANY($2::text[]) AND confirmed_at >= $3 AND confirmed_at < $4
       UNION ALL
       SELECT refund.instance_id, refund.currency, COALESCE(event.occurred_at, refund.recorded_at), refund.amount_minor_units,
         CASE WHEN event.id IS NULL THEN 'unlinked_refund' ELSE 'refund' END
       FROM neo_programme_payment_refund_evidence refund
       LEFT JOIN neo_programme_payment_events event ON event.workspace_id = refund.workspace_id
         AND event.instance_id = refund.instance_id AND event.submission_id = refund.submission_id
         AND event.id = refund.allocation_event_id
       WHERE refund.workspace_id = $1 AND refund.instance_id = ANY($2::text[])
         AND COALESCE(event.occurred_at, refund.recorded_at) >= $3 AND COALESCE(event.occurred_at, refund.recorded_at) < $4
       UNION ALL
       SELECT event.instance_id, event.currency, event.occurred_at, event.amount_minor_units, 'legacy'
       FROM neo_programme_payment_events event
       WHERE event.workspace_id = $1 AND event.instance_id = ANY($2::text[]) AND event.status IN ('verified', 'refunded')
         AND event.occurred_at >= $3 AND event.occurred_at < $4
         AND NOT EXISTS (SELECT 1 FROM neo_programme_payment_receipts receipt WHERE receipt.allocated_event_id = event.id)
         AND NOT EXISTS (SELECT 1 FROM neo_programme_payment_refund_allocations refund WHERE refund.allocation_event_id = event.id)
     ), totals AS (
       SELECT instance_id, left(at, 7) AS month, currency,
         sum(amount) FILTER (WHERE kind = 'capture') AS gross,
         sum(amount) FILTER (WHERE kind = 'refund') AS refunded,
         count(*) FILTER (WHERE kind = 'capture')::int AS captures,
         count(*) FILTER (WHERE kind = 'refund')::int AS refunds,
         count(*) FILTER (WHERE kind = 'unallocated')::int AS "unallocatedReceipts",
         count(*) FILTER (WHERE kind = 'unlinked_refund')::int AS "unlinkedRefunds",
         count(*) FILTER (WHERE kind = 'legacy')::int AS "legacyEvents"
       FROM evidence GROUP BY instance_id, left(at, 7), currency
     )
     SELECT instance_id, month, currency, captures, refunds, "unallocatedReceipts", "unlinkedRefunds", "legacyEvents",
       CASE WHEN captures + refunds > 0 THEN COALESCE(gross, 0)::text END AS "grossMinor",
       CASE WHEN captures + refunds > 0 THEN COALESCE(refunded, 0)::text END AS "refundedMinor",
       CASE WHEN captures + refunds > 0 THEN (COALESCE(gross, 0) - COALESCE(refunded, 0))::text END AS "netMinor"
     FROM totals ORDER BY currency`, range,
  );
}
