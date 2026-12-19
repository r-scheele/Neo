import type { AppDatabase } from "../shared/db";
import { authorizeNeoReport, NeoReportError, type NeoProgrammeReport, type NeoReportActor } from "./programme-reporting";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

type ReportCell = string | number | null;

export function neoReportTable(report: NeoProgrammeReport) {
  const headers = [
    "Month (UTC)", "Programme", "Programme ID", "Metric", "Currency", "Record type", "Count",
    "Gross (minor units)", "Refunded (minor units)", "Net (minor units)", "Allocated receipts", "Allocated refunds",
    "Unallocated receipts", "Unlinked refunds", "Legacy payment events", "Before (exclusive)", "Snapshot at (UTC)", "Month in progress", "Coverage",
  ];
  const rows: ReportCell[][] = [];
  for (const row of report.rows) {
    const period = report.months.find(({ month }) => month === row.month)!;
    const prefix = [row.month, row.programme, row.instanceId];
    const suffix = [period.before, report.asOf, period.inProgress ? "Yes" : "No"];
    const countRow = (label: string, type: string | null, count: number | null, coverage: string | null = null) => {
      rows.push([...prefix, label, null, type, count, null, null, null, null, null, null, null, null, ...suffix, coverage]);
    };
    if (row.revenue) {
      for (const money of row.revenue) {
        rows.push([...prefix, "Revenue", money.currency, null, null,
          money.grossMinor, money.refundedMinor, money.netMinor, money.captures, money.refunds,
          money.unallocatedReceipts, money.unlinkedRefunds, money.legacyEvents, ...suffix,
          money.netMinor === null ? "No allocated payment evidence" : money.unallocatedReceipts || money.unlinkedRefunds || money.legacyEvents ? "Payment evidence gaps" : null]);
      }
      if (!row.revenue.length) countRow("Revenue", null, null, "No payment evidence");
    }
    if (row.completion) {
      countRow("Approved applications", null, row.completion.approvedApplications);

    }
    if (row.records) {
      for (const record of row.records) countRow("Active records created", record.recordType, record.activeCreated);
      if (!row.records.length) countRow("Active records created", null, 0);
    }
  }
  for (const { instanceId, programme, count } of report.undatedApprovals) {
    rows.push([null, programme, instanceId, "Undated approvals", null, null, count,
      null, null, null, null, null, null, null, null, null, report.asOf, null, "Decision dates missing"]);
  }
  return { headers, rows };
}

export function summarizeNeoReport(report: NeoProgrammeReport): string {
  const { rows } = neoReportTable(report);
  return [
    ...rows.map((row) => {
      const [month, programme, , metric, currency, type, count, gross, refunded, net, , , unallocated, unlinked, legacy, , , inProgress, coverage] = row;
      const period = month ? `${month}${inProgress === "Yes" ? " (in progress)" : ""} · ` : "";
      const value = currency && net !== null ? `gross ${gross}, refunded ${refunded}, net ${net} ${currency} minor units` : count ?? coverage;
      const gaps = Number(unallocated ?? 0) + Number(unlinked ?? 0) + Number(legacy ?? 0);
      return `${period}${programme} · ${metric}${type ? ` (${type})` : ""}: ${value}${gaps ? ` (${gaps} payment evidence gaps)` : ""}`;
    }),
    "",
    ...report.notes,
  ].join("\n");
}

export function neoReportCsv(report: NeoProgrammeReport): string {
  const { headers, rows } = neoReportTable(report);
  return "\uFEFF" + [headers, ...rows].map((row) => row.map((value, column) => {
    let cell = String(value ?? "");
    // Only fixed monetary columns contain signed decimal integers produced by PostgreSQL.
    const negativeMoney = column >= 7 && column <= 9 && /^-\d+$/.test(cell);
    if (column >= 7 && column <= 9 && /^-?\d{16,}$/.test(cell)) cell = `'${cell}`;
    else if (!negativeMoney && /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(cell)) cell = `'${cell}`;
    return `"${cell.replaceAll('"', '""')}"`;
  }).join(",")).join("\r\n") + "\r\n";
}

export type NeoReportPdfRenderer = (report: NeoProgrammeReport) => Promise<Buffer>;

export async function exportNeoProgrammeReport(
  db: AppDatabase, actor: NeoReportActor, report: NeoProgrammeReport,
  format: "csv" | "pdf", pdf?: NeoReportPdfRenderer,
) {
  const selection = { instanceIds: [...new Set(report.rows.map((row) => row.instanceId))], metrics: report.metrics };
  await authorizeNeoReport(db, actor, selection, true);
  if (format === "pdf" && !pdf) throw new NeoReportError("format_unavailable", "PDF generation is not configured.");
  const body = format === "csv" ? neoReportCsv(report) : await pdf!(report);
  await db.transaction(async (tx) => {
    await authorizeNeoReport(tx, actor, selection, true);
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: actor.workspaceId, actor: { type: "user", userId: actor.actorUserId },
      action: "neo.report.exported", subjectType: "neo_programme_report", subjectId: actor.workspaceId,
      metadata: { format, programmes: selection.instanceIds.length, months: report.months.length, metrics: report.metrics },
    });
  });
  return body;
}
