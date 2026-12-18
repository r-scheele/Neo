import { createHmac, timingSafeEqual } from "node:crypto";
import { readNeoProgrammeInsights, type NeoInsightSelector } from "../neo-core/programme-insights";
import {
  authorizeNeoReport, listNeoReportProgrammes, NEO_REPORT_METRICS, NeoReportError, neoReportMonth, readNeoProgrammeReport,
  shiftNeoReportMonth, type NeoProgrammeReport, type NeoReportActor, type NeoReportMetric,
} from "../neo-core/programme-reporting";
import { exportNeoProgrammeReport, neoReportTable, summarizeNeoReport, type NeoReportPdfRenderer } from "../neo-core/programme-report-output";
import { cancelNeoMonthlyReport, listNeoReportDeliveries, readNeoReportDelivery, scheduleNeoMonthlyReport } from "../neo-core/programme-report-schedules";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import type { AppDatabase } from "../shared/db";
import { resolveNeoProgrammeSession } from "./neo-programme-session";
import type { WebResponse } from "./web";

const labels: Record<NeoReportMetric, string> = {
  revenue: "Revenue", completion: "Approved applications", records: "Active records created",
};
const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

export async function neoProgrammeReportResponse(
  db: AppDatabase, method: string, parts: string[], search: URLSearchParams,
  request: { cookie?: string; secret?: string; body?: string; contentType?: string; pdf?: NeoReportPdfRenderer; selectInsightHighlights?: NeoInsightSelector },
): Promise<WebResponse> {
  const workspaceId = parts[2];
  if (!workspaceId || !/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId)) return failure(404);
  const seller = parts[0] === "seller";
  const session = await resolveNeoProgrammeSession(db, seller, request.cookie, request.secret);
  if (!session) return failure(401, "Sign in to view programme reports.");
  const path = `/${seller ? "seller" : "workspace"}/reports/${encodeURIComponent(workspaceId)}`;
  const csrf = request.secret ? createHmac("sha256", request.secret).update(JSON.stringify(["neo-report", workspaceId, session.sessionId])).digest("base64url") : "";
  const actor = { actorUserId: session.actorUserId, workspaceId };
  const route = parts[3];
  const format = search.get("format") ?? "html";
  try {
    if (method === "POST") {
      if (route !== "schedules" || parts.length !== 4) return failure(404);
      if (!csrf || !request.contentType?.toLowerCase().startsWith("application/x-www-form-urlencoded")
        || Buffer.byteLength(request.body ?? "") > 8192) return failure(400, "Invalid schedule request.");
      const form = new URLSearchParams(request.body);
      const token = Buffer.from(form.get("csrf") ?? "");
      if (token.length !== csrf.length || !timingSafeEqual(token, Buffer.from(csrf))) return failure(403, "Refresh the report page and try again.");
      const cancel = form.get("cancel");
      if (cancel) await cancelNeoMonthlyReport(db, actor, cancel);
      else await scheduleNeoMonthlyReport(db, actor, selectionFrom(form));
      return { status: 303, contentType: "text/plain; charset=utf-8", headers: { ...headers, Location: `${path}/schedules` }, body: "" };
    }
    if (method !== "GET") return failure(405);
    if (route === "schedules" && parts.length === 4) {
      const deliveries = await listNeoReportDeliveries(db, actor);
      const rows = deliveries.map(({ schedule_id, month, status, processed_at, programmes, metrics }) => {
        const reportUrl = `${path}/deliveries/${encodeURIComponent(schedule_id)}/${encodeURIComponent(month)}`;
        const name = { pending: "Scheduled", delivered: "Delivered", access_revoked: "Access ended", failed: "Failed", cancelled: "Cancelled" }[status];
        const action = status === "delivered" ? `<a href="${reportUrl}">Open report</a>`
          : status === "pending" && csrf ? `<form class="stop-schedule" action="${path}/schedules" method="post">
            <input type="hidden" name="csrf" value="${csrf}"><button name="cancel" value="${escapeHtml(schedule_id)}">Stop schedule</button></form>` : "";
        return `<tr role="row"><td role="cell">${escapeHtml(month)}</td><td role="cell">${escapeHtml(programmes.join(", "))}
          <small>${escapeHtml(metrics.map((metric) => labels[metric]).join(", "))}</small></td><td role="cell">${name}</td>
          <td role="cell">${escapeHtml(processed_at ?? "")}</td><td role="cell">${action}</td></tr>`;
      }).join("");
      return html(`<h1>Scheduled reports</h1><p><a href="${path}">Back to reports</a></p>
        ${rows ? `<div class="table"><table role="table"><thead><tr><th scope="col">Month (UTC)</th><th scope="col">Programmes</th>
          <th scope="col">Status</th><th scope="col">Processed at (UTC)</th><th scope="col">Report</th></tr></thead>
          <tbody role="rowgroup">${rows}</tbody></table></div>`
          : "<p>No scheduled reports are available to you.</p>"}`);
    }
    if (route === "deliveries" && parts.length === 6) {
      const report = await readNeoReportDelivery(db, actor, parts[4]!, parts[5]!);
      if (format !== "html") return await formatResponse(db, actor, report, format, request.pdf);
      const canManage = await mayManageReport(db, actor, report);
      return html(`<h1>Delivered programme report</h1><p><a href="${path}/schedules">Scheduled reports</a></p>
        ${reportHtml(report, `${path}/deliveries/${parts[4]}/${parts[5]}`, new URLSearchParams(), canManage)}`);
    }
    if (parts.length !== 3) return failure(404);
    const defaults = shiftNeoReportMonth(neoReportMonth(new Date().toISOString()), -1);
    const fromMonth = search.get("from") ?? defaults;
    const throughMonth = search.get("through") ?? defaults;
    const selection = selectionFrom(search);
    if (search.get("view") === "insights") {
      if (format !== "html" && format !== "json") return failure(400, "Choose html or json for insights.");
      const summaryLength = search.get("summaryLength");
      if (summaryLength !== null && summaryLength !== "brief" && summaryLength !== "standard") return failure(400, "Choose a brief or standard summary.");
      const result = await readNeoProgrammeInsights(db, actor, { selection, fromMonth, throughMonth, summaryLength: summaryLength ?? undefined },
        { selectHighlights: request.selectInsightHighlights });
      if (format === "json") return { status: 200, headers, contentType: "application/json; charset=utf-8", body: JSON.stringify(result) };
      return html(insightsHtml(result, path, search), "Programme insights");
    }
    const report = selection.instanceIds.length ? await readNeoProgrammeReport(db, actor, { selection, fromMonth, throughMonth }) : undefined;
    if (format !== "html" && !report) return failure(400, "Choose programmes and report metrics.");
    if (report && format !== "html") return await formatResponse(db, actor, report, format, request.pdf);
    const canManage = report ? await mayManageReport(db, actor, report) : false;
    const { options, truncated } = await listNeoReportProgrammes(db, actor);
    return html(`<h1>Programme reports</h1><nav><a href="${path}/schedules">Scheduled reports</a>
      <a href="/${seller ? "seller" : "workspace"}/profile-memory/${workspaceId}">Profile memory</a></nav>
      <form action="${path}" method="get"><fieldset><legend>Programmes (choose up to ten)</legend>
      ${options.map(({ id, name }) => `<label><input type="checkbox" name="programme" value="${escapeHtml(id)}"${selection.instanceIds.includes(id) ? " checked" : ""}> ${escapeHtml(name)}</label>`).join("") || "<p>No programmes available.</p>"}
      ${truncated ? "<p>Showing the first 100 programmes.</p>" : ""}</fieldset>
      <fieldset><legend>Metrics</legend>${NEO_REPORT_METRICS.filter((metric) => options.some((item) => item.metrics.includes(metric)))
        .map((metric) => `<label><input type="checkbox" name="metric" value="${metric}"${selection.metrics.includes(metric) ? " checked" : ""}> ${labels[metric]}</label>`).join("")}</fieldset>
      <label>From month <input type="month" name="from" value="${escapeHtml(fromMonth)}" required></label>
      <label>Through month <input type="month" name="through" value="${escapeHtml(throughMonth)}" required></label><button>Run report</button> <button name="view" value="insights">Show insights</button></form>
      ${report ? reportHtml(report, path, search, canManage) : ""}
      ${report && csrf && canManage ? `<form action="${path}/schedules" method="post"><input type="hidden" name="csrf" value="${csrf}">
        ${selection.instanceIds.map((id) => `<input type="hidden" name="programme" value="${escapeHtml(id)}">`).join("")}
        ${selection.metrics.map((metric) => `<input type="hidden" name="metric" value="${escapeHtml(metric)}">`).join("")}
        <p>Receive each completed month in Scheduled reports starting with this month.</p><button>Schedule monthly report</button></form>` : ""}`);
  } catch (error) {
    if (error instanceof NeoTenantIsolationError || (error instanceof NeoReportError && error.code === "not_found")) return failure(404);
    if (error instanceof NeoReportError) return failure(error.code === "format_unavailable" ? 501 : 400, error.message);
    throw error;
  }
}

function selectionFrom(values: URLSearchParams) {
  return { instanceIds: values.getAll("programme"), metrics: values.getAll("metric") };
}

async function formatResponse(
  db: AppDatabase, actor: NeoReportActor, report: NeoProgrammeReport, format: string, pdf: NeoReportPdfRenderer | undefined,
): Promise<WebResponse> {
  if (format === "json") return { status: 200, headers, contentType: "application/json; charset=utf-8", body: JSON.stringify(report) };
  if (format === "text") return { status: 200, headers, contentType: "text/plain; charset=utf-8", body: summarizeNeoReport(report) };
  if (format !== "csv" && format !== "pdf") return failure(400, "Choose html, json, text, csv or pdf.");
  const body = await exportNeoProgrammeReport(db, actor, report, format, pdf);
  return { status: 200, body,
    contentType: format === "csv" ? "text/csv; charset=utf-8" : "application/pdf",
    headers: { ...headers, "Content-Disposition": `attachment; filename="programme-report.${format}"` },
  };
}

async function mayManageReport(db: AppDatabase, actor: NeoReportActor, report: NeoProgrammeReport) {
  try {
    await authorizeNeoReport(db, actor, { instanceIds: [...new Set(report.rows.map(({ instanceId }) => instanceId))], metrics: report.metrics }, true);
    return true;
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError) && !(error instanceof NeoReportError && error.code === "not_found")) throw error;
    return false;
  }
}

function insightsHtml(result: Awaited<ReturnType<typeof readNeoProgrammeInsights>>, path: string, search: URLSearchParams) {
  const query = new URLSearchParams(search);
  query.delete("view");
  const { facts, explanation } = result;
  const highlighted = new Set(explanation.highlights);
  const renderFacts = (entries: typeof facts) => `<ul>${entries.map((fact) =>
    `<li><strong>${escapeHtml(fact.programme)}</strong> · ${escapeHtml(fact.statement)}
      <small>(${fact.id} · ${escapeHtml(fact.source)} · ${fact.sourceCount} checked ·
      ${fact.confidence === "recorded" ? "Recorded fact" : "Review signal"})</small></li>`).join("")}</ul>`;
  const remaining = facts.filter(({ id }) => !highlighted.has(id));
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  return `<h1>Programme insights</h1><p><a href="${escapeHtml(`${path}?${query}`)}">Back to programme reports</a></p>
    <section><h2>Findings</h2><p>Snapshot at ${escapeHtml(result.asOf)} (UTC)</p>${explanation.status === "insufficient_evidence"
      ? `<p>${escapeHtml(explanation.message)}</p>` : renderFacts(explanation.highlights.map((id) => byId.get(id)!))}
      ${remaining.length ? `<h3>More findings</h3>${renderFacts(remaining)}` : ""}</section>
    <section><h2>Limits</h2><ul>${result.limits.map((limit) => `<li>${escapeHtml(limit)}</li>`).join("")}</ul></section>`;
}

function reportHtml(report: NeoProgrammeReport, path: string, search: URLSearchParams, canManage: boolean) {
  const { headers: columns, rows } = neoReportTable(report);
  const link = (format: string) => {
    const query = new URLSearchParams(search);
    query.set("format", format);
    return escapeHtml(`${path}?${query.toString()}`);
  };
  return `<section><h2>Report results</h2><p>Snapshot at ${escapeHtml(report.asOf)} (UTC)</p>
    <nav><a href="${link("text")}">Text summary</a>${canManage ? `<a href="${link("csv")}">Download CSV</a>` : ""}</nav>
    <div class="table" tabindex="0" aria-label="Report data"><table role="table"><thead><tr>
    <th scope="col">Month (UTC)</th><th scope="col">Programme</th><th scope="col">Metric</th><th scope="col">Result</th></tr></thead>
    <tbody role="rowgroup">${rows.map((row) => {
      const [month, programme, , metric, currency, type, count, gross, refunded, net] = row;
      const detail = [10, 11, 12, 13, 14].flatMap((index) => row[index] === null ? [] : [`${columns[index]} ${row[index]}`]);
      const result = currency && net !== null ? `${currency} ${net} net minor units (gross ${gross}, refunded ${refunded})` : count ?? row[18];
      if (row[18] && row[18] !== result) detail.push(String(row[18]));
      return `<tr role="row"><td role="cell">${escapeHtml(month ? `${month}${row[17] === "Yes" ? " (in progress)" : ""}` : "Undated")}</td>
        <td role="cell">${escapeHtml(String(programme))}</td><td role="cell">${escapeHtml(`${metric}${type ? ` · ${type}` : ""}`)}</td>
        <td role="cell">${escapeHtml(String(result ?? ""))}${detail.length ? `<small>${escapeHtml(detail.join(" · "))}</small>` : ""}</td></tr>`;
    }).join("")}</tbody></table></div>
    ${reportCharts(report)}
    <ul>${report.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul></section>`;
}

function reportCharts(report: NeoProgrammeReport): string {
  const chart = (title: string, values: { name: string; value: bigint }[]) => {
    if (!values.length) return "";
    const abs = (value: bigint) => value < 0n ? -value : value;
    const max = values.reduce((largest, entry) => abs(entry.value) > largest ? abs(entry.value) : largest, 1n);
    return `<details open><summary>${escapeHtml(title)}</summary><ul class="chart">${values.map(({ name, value }) =>
      `<li><span>${escapeHtml(name)} · ${value}</span><meter aria-label="${escapeHtml(name)} magnitude" min="0" max="1000" value="${abs(value) * 1000n / max}"></meter></li>`,
    ).join("")}</ul></details>`;
  };
  const currencies = new Set(report.rows.flatMap((row) => (row.revenue ?? []).map((money) => money.currency)));
  const revenue = [...currencies].map((currency) => chart(`Net payment movement magnitude (${currency} minor units)`, report.rows.flatMap((row) => {
    const money = row.revenue?.find((entry) => entry.currency === currency);
    return money?.netMinor != null ? [{ name: `${row.month} · ${row.programme}`, value: BigInt(money.netMinor) }] : [];
  }))).join("");
  return chart("Approved applications", report.rows.flatMap((row) => row.completion
    ? [{ name: `${row.month} · ${row.programme}`, value: BigInt(row.completion.approvedApplications) }] : [])) + revenue;
}

function html(body: string, title = "Programme reports"): WebResponse {
  return { status: 200, headers, contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${escapeHtml(title)} · Neo</title><style>
      *{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#182730;font:1rem/1.5 system-ui,sans-serif}
      main{max-width:78rem;margin:auto;padding:clamp(1rem,4vw,3rem)}a{color:#006a62}h1,h2{line-height:1.15}
      form,section,details{background:white;border:1px solid #dce4e9;border-radius:.75rem;padding:1rem;margin:1rem 0}
      .stop-schedule{padding:0;margin:0;border:0;background:none}.stop-schedule button{margin:0}
      fieldset{margin:0 0 .75rem;border:1px solid #dce4e9}label{display:block;margin:.35rem 0}input,button{font:inherit}
      button{background:#006a62;color:white;border:0;border-radius:.35rem;padding:.55rem .8rem;margin-top:.5rem}
      nav{display:flex;gap:1rem;margin:.5rem 0}.table{overflow-x:auto}table{border-collapse:collapse;width:100%}
      td,th{padding:.5rem;border-bottom:1px solid #dce4e9;text-align:left;vertical-align:top}td small{display:block;color:#49626e}
      meter{display:block;width:min(100%,24rem)}.chart{display:grid;gap:.4rem;padding-left:1.25rem}
      @media(max-width:640px){
        .table table,.table tbody{display:block}.table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
        .table tbody tr{display:grid;grid-template-columns:6.5rem 1fr;gap:.2rem;border-bottom:1px solid #dce4e9;padding:.65rem 0}
        .table td{border:0;padding:0 .25rem;overflow-wrap:anywhere}.table td:nth-child(n+3){grid-column:1/-1}.table td:nth-child(3){font-weight:650}
      }
      </style><main>${body}</main></html>` };
}

function failure(status: number, message = "Programme report unavailable."): WebResponse {
  return { status, headers, contentType: "text/plain; charset=utf-8", body: message };
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
