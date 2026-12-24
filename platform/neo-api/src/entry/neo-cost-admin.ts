import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { listNeoWorkspacesForActor, type NeoWorkspaceRecord } from "../neo-core/workspaces";
import type { UserRole } from "../shared/domain";
import { readCustomerEconomics, type CustomerEconomicsRow } from "../shared/costs/customer-economics";
import { readOperatingCostReport } from "../shared/costs/reports";
import type { AppDatabase } from "../shared/db";
import { escapeHtml } from "./neo-programme-pages";
import type { WebResponse } from "./web";

type CostReport = Awaited<ReturnType<typeof readOperatingCostReport>>;
type CostGroup = CostReport["groups"][number];

const NOT_AVAILABLE = "not available";

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

export type CostSelection = {
  workspaceId: string;
  period: "today" | "month" | "custom";
  from?: Date;
  until?: Date;
  capability?: string;
  correlationId?: string;
};

/** Role gate reused by web.ts so the auth boundary lives in one tested place. */
export function costAdminGate(role: UserRole | undefined): "claim" | "forbidden" | "ok" {
  if (role === undefined) return "claim";
  if (role === "ops_admin" || role === "super_admin") return "ok";
  return "forbidden";
}

export type ParseResult = { ok: true; selection: CostSelection } | { ok: false; error: string };

export function parseCostSelection(search: URLSearchParams): ParseResult {
  const period = search.get("period") ?? "month";
  if (period !== "today" && period !== "month" && period !== "custom") {
    return { ok: false, error: "Choose today, month or a custom range." };
  }
  const workspaceId = (search.get("workspace") ?? "").trim();
  if (workspaceId && !/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId)) {
    return { ok: false, error: "That workspace reference is not valid." };
  }
  const capability = textParam(search.get("capability"));
  const correlationId = textParam(search.get("correlationId"));
  let from: Date | undefined;
  let until: Date | undefined;
  if (period === "custom") {
    const fromRaw = search.get("from");
    const untilRaw = search.get("until");
    if (!fromRaw || !untilRaw) return { ok: false, error: "A custom range needs both a from and an until date." };
    from = new Date(fromRaw);
    until = new Date(untilRaw);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(until.getTime())) {
      return { ok: false, error: "The from and until values must be valid dates." };
    }
    if (from.getTime() >= until.getTime()) {
      return { ok: false, error: "The from date must be before the until date." };
    }
  }
  return { ok: true, selection: { workspaceId, period: period as CostSelection["period"], from, until, capability, correlationId } };
}

function textParam(value: string | null): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

/** NGN minor units (kobo) to a naira display string; null renders "not available", never ₦0. */
export function formatNaira(value: string | null | undefined): string {
  if (value === null || value === undefined) return NOT_AVAILABLE;
  const n = Number(value);
  if (!Number.isFinite(n)) return NOT_AVAILABLE;
  const sign = n < 0 ? "-" : "";
  const naira = Math.abs(n) / 100;
  return `${sign}₦${naira.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatPercent(value: string | null | undefined): string {
  if (value === null || value === undefined) return NOT_AVAILABLE;
  const n = Number(value);
  if (!Number.isFinite(n)) return NOT_AVAILABLE;
  return `${n.toFixed(2)}%`;
}

function count(value: number): string {
  return String(value);
}

/** RFC4180 cell encoding plus spreadsheet formula-injection neutralization. */
export function encodeCsvCell(value: string): string {
  let cell = value;
  if (cell.startsWith("'") || /^[=+\-@]/.test(cell.replace(/^\s+/u, ""))) {
    cell = `'${cell}`;
  }
  if (/[",\r\n]/.test(cell) || /^\s|\s$/.test(cell)) {
    return `"${cell.replace(/"/g, "\"\"")}"`;
  }
  return cell;
}

function encodeCsv(rows: string[][]): string {
  return rows.map((row) => row.map(encodeCsvCell).join(",")).join("\r\n") + "\r\n";
}

function minor(value: string | null | undefined): string {
  return value === null || value === undefined ? "" : value;
}

export function renderCostCsv(report: CostReport, customers: CustomerEconomicsRow[], selection: CostSelection): string {
  const rows: string[][] = [
    ["section", "dimension", "key", "ngn_minor", "event_count", "actual_minor", "estimated_minor", "adjusted_minor",
      "direct_minor", "allocated_minor", "overhead_minor", "failure_minor", "retry_minor", "avoided_minor",
      "missing", "pending", "missing_fx", "revenue_minor", "contribution_minor", "negative_contribution",
      "margin_percent", "cost_per_outcome_minor", "median_minor", "p95_minor"],
  ];
  const total = report.totals;
  rows.push(["total", "", "", minor(total.ngnMinor), count(total.eventCount), minor(total.actualNgnMinor),
    minor(total.estimatedNgnMinor), minor(total.adjustedNgnMinor), minor(total.directNgnMinor),
    minor(total.allocatedNgnMinor), minor(total.overheadNgnMinor), minor(total.failureNgnMinor),
    minor(total.retryNgnMinor), minor(total.avoidedNgnMinor), count(total.missing), count(total.pending),
    count(total.missingFx), minor(report.economics.recognisedRevenueNgnMinor),
    minor(report.economics.contributionNgnMinor), "", minor(report.economics.marginPercent),
    minor(report.economics.costPerSuccessfulOutcomeNgnMinor), minor(report.economics.medianSuccessfulOutcomeNgnMinor),
    minor(report.economics.p95SuccessfulOutcomeNgnMinor)]);
  for (const group of report.groups) {
    rows.push(["group", group.group, group.key ?? "", minor(group.ngnMinor), count(group.eventCount),
      minor(group.actualNgnMinor), minor(group.estimatedNgnMinor), minor(group.adjustedNgnMinor),
      minor(group.directNgnMinor), minor(group.allocatedNgnMinor), minor(group.overheadNgnMinor),
      minor(group.failureNgnMinor), minor(group.retryNgnMinor), minor(group.avoidedNgnMinor),
      count(group.missing), count(group.pending), count(group.missingFx), "", "", "", "", "", "", ""]);
  }
  for (const customer of customers) {
    rows.push(["customer", "customer", customer.customerRef, minor(customer.costNgnMinor), "", "", "", "", "", "",
      "", "", "", "", "", "", "", minor(customer.revenueNgnMinor), minor(customer.contributionNgnMinor),
      customer.negativeContribution ? "yes" : "no", "", "", "", ""]);
  }
  return encodeCsv(rows);
}

export function renderCostDashboardHtml(
  report: CostReport, customers: CustomerEconomicsRow[], selection: CostSelection,
  workspaces: NeoWorkspaceRecord[], completeness: string[],
): string {
  const { totals, economics, reservations } = report;
  const complete = economics.contributionNgnMinor !== null;
  const warning = completeness.length
    ? `<div class="warning" role="alert"><strong>Completeness warning.</strong> Some figures are not available because the evidence is incomplete: ${completeness.map(escapeHtml).join(", ")}.</div>` : "";
  const form = selectionForm(selection, workspaces);
  const groupsHtml = groupSections(report.groups);
  const customersHtml = customerSection(report, customers, complete, selection);
  const body = `<h1>Operating costs</h1>${form}${warning}
    <section><h2>Window</h2><p>From <strong>${escapeHtml(report.from)}</strong> to <strong>${escapeHtml(report.until)}</strong> · snapshot ${escapeHtml(report.asOf)}</p></section>
    ${totalsHtml(totals, reservations)}
    ${economicsHtml(economics)}
    ${groupsHtml}
    ${customersHtml}
    ${unpricedHtml(report)}
    ${budgetTargetsHtml(report)}`;
  return htmlShell("Operating costs", body);
}

function selectionForm(selection: CostSelection, workspaces: NeoWorkspaceRecord[]): string {
  const period = selection.period;
  const custom = period === "custom";
  const dateValue = (value: Date | undefined) => value ? value.toISOString().slice(0, 10) : "";
  const workspaceOptions = workspaces
    .map((ws) => `<option value="${escapeHtml(ws.id)}"${ws.id === selection.workspaceId ? " selected" : ""}>${escapeHtml(ws.name)}</option>`)
    .join("");
  return `<form method="get" action="/admin/operating-costs">
    <fieldset><legend>Workspace</legend><select name="workspace">${workspaceOptions || `<option value="">No workspaces</option>`}</select></fieldset>
    <fieldset><legend>Period</legend>
      <label><input type="radio" name="period" value="today"${period === "today" ? " checked" : ""}> Today</label>
      <label><input type="radio" name="period" value="month"${period === "month" ? " checked" : ""}> This month</label>
      <label><input type="radio" name="period" value="custom"${custom ? " checked" : ""}> Custom range</label>
      <label>From <input type="date" name="from" value="${escapeHtml(dateValue(selection.from))}"${custom ? "" : " disabled"}></label>
      <label>Until <input type="date" name="until" value="${escapeHtml(dateValue(selection.until))}"${custom ? "" : " disabled"}></label>
    </fieldset>
    <fieldset><legend>Optional filters</legend>
      <label>Capability <input type="text" name="capability" value="${escapeHtml(selection.capability ?? "")}"></label>
      <label>Correlation <input type="text" name="correlationId" value="${escapeHtml(selection.correlationId ?? "")}"></label>
    </fieldset>
    <button type="submit">Run report</button> <a class="button" href="/admin/operating-costs?format=csv&amp;${escapedQuery(selection)}">Download CSV</a>
  </form>`;
}

function escapedQuery(selection: CostSelection): string {
  const query = new URLSearchParams();
  query.set("workspace", selection.workspaceId);
  query.set("period", selection.period);
  if (selection.from) query.set("from", selection.from.toISOString().slice(0, 10));
  if (selection.until) query.set("until", selection.until.toISOString().slice(0, 10));
  if (selection.capability) query.set("capability", selection.capability);
  if (selection.correlationId) query.set("correlationId", selection.correlationId);
  return escapeHtml(query.toString());
}

function totalsHtml(totals: CostReport["totals"], reservations: CostReport["reservations"]): string {
  const rows: Array<[string, string]> = [
    ["Known spend (NGN)", formatNaira(totals.ngnMinor)],
    ["Actual", formatNaira(totals.actualNgnMinor)],
    ["Estimated", formatNaira(totals.estimatedNgnMinor)],
    ["Adjusted", formatNaira(totals.adjustedNgnMinor)],
    ["Reserved (still held)", formatNaira(reservations.reservedNgnMinor)],
    ["Direct", formatNaira(totals.directNgnMinor)],
    ["Allocated shared", formatNaira(totals.allocatedNgnMinor)],
    ["Overhead", formatNaira(totals.overheadNgnMinor)],
    ["Failure spend", formatNaira(totals.failureNgnMinor)],
    ["Retry spend", formatNaira(totals.retryNgnMinor)],
    ["Avoided (evidence only)", formatNaira(totals.avoidedNgnMinor)],
  ];
  const unknown = [
    `${count(totals.missing)} missing price`,
    `${count(totals.pending)} pending`,
    `${count(totals.missingFx)} missing FX`,
    `${count(reservations.unpriced)} unpriced reservations`,
  ].join(" · ");
  return `<section><h2>Totals</h2><dl class="totals">${rows.map(([label, value]) =>
    `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>
    <p><strong>Unknown / unpriced:</strong> ${unknown}</p></section>`;
}

function economicsHtml(economics: CostReport["economics"]): string {
  const rows: Array<[string, string]> = [
    ["Recognised revenue", formatNaira(economics.recognisedRevenueNgnMinor)],
    ["Contribution", formatNaira(economics.contributionNgnMinor)],
    ["Margin", formatPercent(economics.marginPercent)],
    ["Cost per successful outcome", formatNaira(economics.costPerSuccessfulOutcomeNgnMinor)],
    ["Median successful outcome cost", formatNaira(economics.medianSuccessfulOutcomeNgnMinor)],
    ["p95 successful outcome cost", formatNaira(economics.p95SuccessfulOutcomeNgnMinor)],
  ];
  return `<section><h2>Economics</h2><dl class="totals">${rows.map(([label, value]) =>
    `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>
    <p>Successful outcomes: ${count(economics.completions)} · with priced cost: ${count(economics.completedTasksWithCost)} · tasks with revenue: ${count(economics.tasksWithRevenue)} · missing revenue: ${count(economics.tasksMissingRevenue)}</p></section>`;
}

function groupSections(groups: CostGroup[]): string {
  const byGroup = new Map<string, CostGroup[]>();
  for (const group of groups) {
    if (group.group === "customer") continue; // customers get their own richer section below
    const list = byGroup.get(group.group) ?? [];
    list.push(group);
    byGroup.set(group.group, list);
  }
  const labels: Record<string, string> = { capability: "Capability", provider: "Provider", model: "Model", budget_category: "Budget category" };
  const sections: string[] = [];
  for (const [group, rows] of byGroup) {
    rows.sort((a, b) => Number(b.ngnMinor ?? 0) - Number(a.ngnMinor ?? 0));
    const label = labels[group] ?? group;
    sections.push(`<section><h2>By ${escapeHtml(label)}</h2><div class="table" tabindex="0">
      <table><thead><tr><th scope="col">${escapeHtml(label)}</th><th scope="col">Known spend</th><th scope="col">Events</th>
      <th scope="col">Actual</th><th scope="col">Estimated</th><th scope="col">Failure</th><th scope="col">Retry</th><th scope="col">Unpriced</th></tr></thead>
      <tbody>${rows.map((row) => `<tr><td>${keyCell(group, row.key)}</td><td>${formatNaira(row.ngnMinor)}</td>
        <td>${count(row.eventCount)}</td><td>${formatNaira(row.actualNgnMinor)}</td><td>${formatNaira(row.estimatedNgnMinor)}</td>
        <td>${formatNaira(row.failureNgnMinor)}</td><td>${formatNaira(row.retryNgnMinor)}</td>
        <td>${count(row.missing + row.pending + row.missingFx)}</td></tr>`).join("")}</tbody></table></div></section>`);
  }
  return sections.join("");
}

function keyCell(group: string, key: string | null): string {
  const value = key ?? "";
  if (group === "customer") return `<code>${escapeHtml(value.slice(0, 16))}…</code>`;
  return escapeHtml(value || NOT_AVAILABLE);
}

function customerSection(report: CostReport, customers: CustomerEconomicsRow[], complete: boolean, selection: CostSelection): string {
  const filtered = Boolean(selection.capability || selection.correlationId);
  type Row = { ref: string; cost: string | null; revenue: string | null; contribution: string | null; negative: boolean; unpriced: number };
  const rows: Row[] = filtered
    ? report.groups.filter((g) => g.group === "customer").map((g) => ({
      ref: g.key ?? "", cost: g.ngnMinor, revenue: null, contribution: null, negative: false,
      unpriced: g.missing + g.pending + g.missingFx,
    }))
    : customers.map((c) => ({
      ref: c.customerRef, cost: c.costNgnMinor, revenue: c.revenueNgnMinor, contribution: c.contributionNgnMinor,
      negative: c.negativeContribution, unpriced: c.unpricedCostEvents,
    }));
  if (!rows.length) return `<section><h2>Customers</h2><p>No customer cost recorded.</p></section>`;
  const sorted = [...rows].sort((a, b) => Number(b.cost ?? 0) - Number(a.cost ?? 0));
  const top = sorted.slice(0, 10).map((c) => c.ref);
  const negatives = complete ? sorted.filter((c) => c.negative) : [];
  const body = sorted.map((row) => {
    const highCost = top.includes(row.ref) ? " high-cost" : "";
    const negative = complete && row.negative ? " negative" : "";
    return `<tr class="${highCost}${negative}"><td><code>${escapeHtml(row.ref.slice(0, 16))}…</code></td>
      <td>${formatNaira(row.cost)}</td><td>${complete && !filtered ? formatNaira(row.revenue) : NOT_AVAILABLE}</td>
      <td>${complete && !filtered ? formatNaira(row.contribution) : NOT_AVAILABLE}</td><td>${count(row.unpriced)}</td></tr>`;
  }).join("");
  const highCostList = top.map((ref) => `<li><code>${escapeHtml(ref.slice(0, 16))}…</code></li>`).join("");
  const negativeList = negatives.map((row) =>
    `<li><code>${escapeHtml(row.ref.slice(0, 16))}…</code> · cost ${formatNaira(row.cost)} · revenue ${formatNaira(row.revenue)} · contribution ${formatNaira(row.contribution)}</li>`).join("");
  return `<section><h2>Customers</h2>
    ${complete ? "" : `<p>Revenue and contribution are ${escapeHtml(NOT_AVAILABLE)} ${filtered ? "with a capability or correlation filter" : "until recognised revenue is complete"}.</p>`}
    <div class="table" tabindex="0"><table><thead><tr><th scope="col">Customer</th><th scope="col">Cost</th><th scope="col">Revenue</th><th scope="col">Contribution</th><th scope="col">Unpriced events</th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <h3>High-cost customers</h3><ul>${highCostList || "<li>None</li>"}</ul>
    <h3>Negative-contribution customers</h3><ul>${negativeList || `<li>${complete ? "None" : NOT_AVAILABLE}</li>`}</ul></section>`;
}

function unpricedHtml(report: CostReport): string {
  const { meteringGaps, unpricedUsage } = report;
  const rows = unpricedUsage.map((u) => `<tr><td>${escapeHtml(u.provider)}</td><td>${escapeHtml(u.unit)}</td>
    <td>${escapeHtml(u.quantity ?? NOT_AVAILABLE)}</td><td>${count(u.count)}</td></tr>`).join("");
  return `<section><h2>Unpriced usage and gaps</h2>
    <p>Unresolved observation gaps: ${count(meteringGaps)}</p>
    ${rows ? `<div class="table" tabindex="0"><table><thead><tr><th scope="col">Provider</th><th scope="col">Unit</th><th scope="col">Quantity</th><th scope="col">Events</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}</section>`;
}

function budgetTargetsHtml(report: CostReport): string {
  const targets = report.budgetTargets;
  const rows = targets.map((t) => `<tr><td>${escapeHtml(t.category ?? "")}</td><td>${escapeHtml(t.capability ?? "")}</td>
    <td>${escapeHtml(t.provider ?? "")}</td><td>${escapeHtml(t.period)}</td><td>${formatNaira(t.softNgnMinor)}</td><td>${formatNaira(t.hardNgnMinor)}</td></tr>`).join("");
  return `<section><h2>Active budget targets</h2>
    ${rows ? `<div class="table" tabindex="0"><table><thead><tr><th scope="col">Category</th><th scope="col">Capability</th><th scope="col">Provider</th><th scope="col">Period</th><th scope="col">Soft</th><th scope="col">Hard</th></tr></thead><tbody>${rows}</tbody></table></div>` : "<p>None</p>"}</section>`;
}

export async function neoCostAdminResponse(
  db: AppDatabase, input: { method: string; search: URLSearchParams; actorUserId: string },
): Promise<WebResponse> {
  if (input.method !== "GET") return failure(405, "Only GET is supported.");
  const parsed = parseCostSelection(input.search);
  if (!parsed.ok) return failure(400, parsed.error);
  const { selection } = parsed;
  const workspaces = await listNeoWorkspacesForActor(db, { actorUserId: input.actorUserId });
  const workspaceId = selection.workspaceId || workspaces[0]?.id;
  if (!workspaceId) return failure(404, "No workspaces are available to this admin.");
  const resolved = { ...selection, workspaceId };
  const filtered = Boolean(resolved.capability || resolved.correlationId);
  try {
    const report = await readOperatingCostReport(db, reportInput(resolved, input.actorUserId));
    const customers = filtered ? [] : await readCustomerEconomics(db, customerReportInput(resolved, input.actorUserId));
    const completeness = completenessNotes(report);
    if (input.search.get("format") === "csv") {
      const csv = renderCostCsv(report, customers, resolved);
      return { status: 200, body: csv, contentType: "text/csv; charset=utf-8",
        headers: { ...headers, "Content-Disposition": 'attachment; filename="operating-costs.csv"' } };
    }
    return { status: 200, compress: true, headers: { ...headers, "Content-Language": "en-NG" },
      contentType: "text/html; charset=utf-8", body: renderCostDashboardHtml(report, customers, resolved, workspaces, completeness) };
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) {
      if (error.code === "not_found" || error.code === "workspace_inactive") return failure(404, "That workspace is not available.");
      return failure(403, "You are not authorised to view operating costs for this workspace.");
    }
    if (error instanceof Error && /Invalid operating cost report window/.test(error.message)) return failure(400, error.message);
    throw error;
  }
}

function reportInput(selection: CostSelection, actorUserId: string) {
  const base = { actorUserId, workspaceId: selection.workspaceId, capability: selection.capability, correlationId: selection.correlationId };
  if (selection.period === "custom") return { ...base, period: "custom" as const, from: selection.from!, until: selection.until! };
  return { ...base, period: selection.period as "today" | "month" };
}

function customerReportInput(selection: CostSelection, actorUserId: string) {
  if (selection.period === "custom") {
    return { actorUserId, workspaceId: selection.workspaceId, period: "custom" as const, from: selection.from!, until: selection.until! };
  }
  return { actorUserId, workspaceId: selection.workspaceId, period: selection.period as "today" | "month" };
}

function completenessNotes(report: CostReport): string[] {
  const notes: string[] = [];
  const totals = report.totals;
  if (totals.missing) notes.push(`${totals.missing} cost events have no price`);
  if (totals.pending) notes.push(`${totals.pending} cost events are pending`);
  if (totals.missingFx) notes.push(`${totals.missingFx} cost events have no exchange rate`);
  if (report.meteringGaps) notes.push(`${report.meteringGaps} observation gaps`);
  if (report.economics.tasksMissingRevenue) notes.push(`${report.economics.tasksMissingRevenue} tasks have no recognised revenue`);
  if (report.economics.contributionNgnMinor === null) notes.push("contribution and margin are not available");
  return notes;
}

function htmlShell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · Neo</title><style>
    *{box-sizing:border-box}body{overflow-wrap:anywhere;margin:0;background:#f4f6f8;color:#182730;font:1rem/1.5 system-ui,sans-serif}
    main{max-width:78rem;margin:auto;padding:clamp(1rem,4vw,3rem)}a{color:#006a62}h1,h2{line-height:1.15}
    form,section{background:white;border:1px solid #dce4e9;border-radius:.75rem;padding:1rem;margin:1rem 0}
    fieldset{min-inline-size:0;margin:0 0 .75rem;border:1px solid #dce4e9}label{display:block;margin:.35rem 0}input,select,button{font:inherit}
    button,a.button{background:#006a62;color:white;border:0;border-radius:.35rem;padding:.55rem .8rem;margin-top:.5rem;display:inline-block;text-decoration:none}
    .totals{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.5rem;margin:0;padding:0}
    .totals div{background:#f4f6f8;border-radius:.5rem;padding:.6rem}.totals dt{color:#49626e;font-size:.85rem}.totals dd{margin:.2rem 0 0;font-size:1.05rem}
    .table{overflow-x:auto}table{border-collapse:collapse;width:100%}td,th{padding:.5rem;border-bottom:1px solid #dce4e9;text-align:start;vertical-align:top}
    code{font-family:ui-monospace,monospace;font-size:.9rem}.warning{background:#fff4e5;border:1px solid #e6a23c;border-radius:.5rem;padding:.75rem;margin:1rem 0}
    tr.high-cost td{background:#fdf1f1}tr.negative td{color:#9e1b1b;font-weight:600}
    @media(max-width:640px){.table table,.table tbody{display:block}.table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
      .table tbody tr{display:grid;grid-template-columns:1fr;gap:.2rem;border-bottom:1px solid #dce4e9;padding:.65rem 0}.table td{border:0;padding:0 .25rem}}
    </style><main>${body}</main></html>`;
}

function failure(status: number, message: string): WebResponse {
  return { status, headers, contentType: "text/html; charset=utf-8",
    body: htmlShell("Operating costs", `<p class="warning" role="alert">${escapeHtml(message)}</p><p><a href="/admin/operating-costs">Back to operating costs</a></p>`) };
}
