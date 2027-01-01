import { TYPOGRAPHY_CSS } from "../shared/typography";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "../neo-core/tenant-isolation";
import { readOperatingCostReport, type CustomerRevenue } from "../shared/costs/reports";
import type { AppDatabase } from "../shared/db";
import type { UserRole } from "../shared/domain";
import { escapeHtml } from "./neo-programme-pages";
import type { WebResponse } from "./web";

type CostReport = Awaited<ReturnType<typeof readOperatingCostReport>>;
type CostGroup = CostReport["groups"][number];

const NOT_AVAILABLE = "not available";
const LAGOS_UTC_OFFSET_MS = 3_600_000; // Africa/Lagos is UTC+1 with no daylight saving.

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
    // Date.parse rolls 30 February into March, so the day has to survive a round trip.
    if (![fromRaw, untilRaw].every((raw) => /^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(Date.parse(raw))
      && new Date(raw).toISOString().startsWith(raw))) {
      return { ok: false, error: "The from and until values must be valid dates." };
    }
    if (from.getTime() > until.getTime()) {
      return { ok: false, error: "The from date must not be after the until date." };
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

// Exact minor-unit arithmetic (strings may carry up to 18 decimal places, and
// contribution can be negative, so Number is not used for money comparisons).
export function scaleMinor(value: string): bigint {
  const negative = value.startsWith("-");
  const abs = negative ? value.slice(1) : value;
  const [int = "0", frac = ""] = abs.split(".");
  const scaled = BigInt(int) * 10n ** 18n + BigInt((frac + "0".repeat(18)).slice(0, 18));
  return negative ? -scaled : scaled;
}

export function subtractMinor(a: string, b: string): string {
  const diff = scaleMinor(a) - scaleMinor(b);
  const negative = diff < 0n;
  const abs = negative ? -diff : diff;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** RFC4180 cell encoding plus spreadsheet formula-injection neutralization (plain numbers keep their sign). */
export function encodeCsvCell(value: string): string {
  let cell = value;
  const bare = cell.replace(/^\s+/u, "");
  const formulaLike = cell.startsWith("'") || /^[=+@]/.test(bare)
    || (/^-/.test(bare) && !Number.isFinite(Number(bare)));
  if (formulaLike) cell = `'${cell}`;
  if (/[",\r\n]/.test(cell) || /^\s|\s$/.test(cell)) {
    return `"${cell.replace(/"/g, "\"\"")}"`;
  }
  return cell;
}

function encodeCsv(rows: string[][]): string {
  return rows.map((row) => row.map(encodeCsvCell).join(",")).join("\r\n") + "\r\n";
}

function csvMoney(value: string | null | undefined): string {
  return value === null || value === undefined ? NOT_AVAILABLE : value;
}

type WorkspaceOption = { id: string; name: string };

async function listCostWorkspaces(db: AppDatabase, actorUserId: string): Promise<WorkspaceOption[]> {
  const rows = await db.query<{ id: string; name: string }>(`
    SELECT w.id,w.name FROM neo_workspaces w
    WHERE w.owner_user_id=$1
       OR EXISTS (SELECT 1 FROM neo_workspace_members m
                  JOIN neo_workspace_roles r ON r.id=m.role_id AND r.workspace_id=m.workspace_id
                  WHERE m.workspace_id=w.id AND m.user_id=$1 AND m.status='active'
                    AND r.permissions_json::jsonb ?& ARRAY['workspace.view_audit','workspace.manage_billing'])
    ORDER BY CASE w.status WHEN 'active' THEN 0 ELSE 1 END, w.created_at ASC, w.id ASC`, [actorUserId]);
  return rows.map((row) => ({ id: row.id, name: row.name }));
}

function lagosDay(now: Date): { year: number; month: number; day: number } {
  const text = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const [year, month, day] = text.split("-").map(Number);
  return { year, month, day };
}

export function resolveWindow(selection: CostSelection, now: Date): { from: Date; until: Date } {
  if (selection.period === "custom") {
    // Date inputs name Lagos calendar days, like today and month.
    const from = new Date(selection.from!.getTime() - LAGOS_UTC_OFFSET_MS);
    const untilExclusive = new Date(selection.until!.getTime() + 86_400_000 - LAGOS_UTC_OFFSET_MS);
    return { from, until: untilExclusive.getTime() > now.getTime() ? now : untilExclusive };
  }
  const { year, month, day } = lagosDay(now);
  if (selection.period === "today") {
    return { from: new Date(Date.UTC(year, month - 1, day) - LAGOS_UTC_OFFSET_MS), until: now };
  }
  return { from: new Date(Date.UTC(year, month - 1, 1) - LAGOS_UTC_OFFSET_MS), until: now };
}

type CustomerView = {
  ref: string;
  cost: string | null;
  revenue: string | null;
  contribution: string | null;
  negative: boolean;
  unpriced: number;
};

function customerView(report: CostReport, revenue: CustomerRevenue | null): CustomerView[] {
  const revenueByRef = new Map((revenue?.rows ?? []).map((row) => [row.customerRef, row.revenueNgnMinor]));
  const groups = new Map(report.groups.filter((group) => group.group === "customer").map((group) => [group.key ?? "", group]));
  // A customer can earn in a window with no cost of their own in it, so revenue-only customers are listed too.
  return [...new Set([...groups.keys(), ...revenueByRef.keys()])].map((ref) => {
    const group = groups.get(ref);
    const rev = revenueByRef.get(ref);
    const cost = group ? group.ngnMinor : "0";
    return {
      ref,
      cost,
      revenue: rev ?? null,
      contribution: rev !== undefined && cost !== null ? subtractMinor(rev, cost) : null,
      negative: cost !== null && scaleMinor(rev ?? "0") < scaleMinor(cost),
      unpriced: group ? group.missing + group.pending + group.missingFx : 0,
    };
  });
}

/** Contribution and margin are shown or withheld together, identically in HTML and CSV. */
function headline(report: CostReport, revenue: CustomerRevenue | null) {
  const { contributionNgnMinor, marginPercent } = report.economics;
  const complete = contributionNgnMinor !== null && revenue !== null
    && revenue.ambiguousTasks === 0 && revenue.untaggedTaskCosts === 0;
  return { complete, contribution: complete ? contributionNgnMinor : null, margin: complete ? marginPercent : null };
}

const CSV_COLUMNS = [
  "section", "dimension", "key", "workspace", "from", "until", "as_of", "metering_gaps",
  "ngn_minor", "event_count", "actual_minor", "estimated_minor", "adjusted_minor", "direct_minor", "allocated_minor",
  "overhead_minor", "failure_minor", "retry_minor", "avoided_minor", "missing", "pending", "missing_fx", "unpriced_events",
  "revenue_minor", "contribution_minor", "negative_contribution", "margin_percent", "cost_per_outcome_minor", "median_minor", "p95_minor",
] as const;
type CsvRow = Partial<Record<(typeof CSV_COLUMNS)[number], string>>;

function csvTotals(totals: CostReport["totals"]): CsvRow {
  return {
    ngn_minor: csvMoney(totals.ngnMinor), event_count: count(totals.eventCount),
    actual_minor: csvMoney(totals.actualNgnMinor), estimated_minor: csvMoney(totals.estimatedNgnMinor),
    adjusted_minor: csvMoney(totals.adjustedNgnMinor), direct_minor: csvMoney(totals.directNgnMinor),
    allocated_minor: csvMoney(totals.allocatedNgnMinor), overhead_minor: csvMoney(totals.overheadNgnMinor),
    failure_minor: csvMoney(totals.failureNgnMinor), retry_minor: csvMoney(totals.retryNgnMinor),
    avoided_minor: csvMoney(totals.avoidedNgnMinor), missing: count(totals.missing), pending: count(totals.pending),
    missing_fx: count(totals.missingFx), unpriced_events: count(totals.missing + totals.pending + totals.missingFx),
  };
}

export function renderCostCsv(report: CostReport, revenue: CustomerRevenue | null, selection: CostSelection): string {
  const context: CsvRow = {
    workspace: selection.workspaceId, from: report.from, until: report.until, as_of: report.asOf,
    metering_gaps: count(report.meteringGaps),
  };
  const { complete, contribution, margin } = headline(report, revenue);
  const { economics } = report;
  const rows: CsvRow[] = [{
    section: "total", ...csvTotals(report.totals),
    revenue_minor: csvMoney(economics.recognisedRevenueNgnMinor), contribution_minor: csvMoney(contribution),
    negative_contribution: complete ? "" : NOT_AVAILABLE, margin_percent: csvMoney(margin),
    cost_per_outcome_minor: csvMoney(economics.costPerSuccessfulOutcomeNgnMinor),
    median_minor: csvMoney(economics.medianSuccessfulOutcomeNgnMinor), p95_minor: csvMoney(economics.p95SuccessfulOutcomeNgnMinor),
  }];
  for (const group of report.groups) {
    if (group.group === "customer") continue; // customers get their own rows below
    rows.push({ section: "group", dimension: group.group, key: group.key ?? "", ...csvTotals(group) });
  }
  for (const customer of customerView(report, revenue)) {
    rows.push({
      section: "customer", dimension: "customer", key: customer.ref, ngn_minor: csvMoney(customer.cost),
      unpriced_events: count(customer.unpriced), revenue_minor: csvMoney(customer.revenue),
      contribution_minor: complete ? csvMoney(customer.contribution) : NOT_AVAILABLE,
      negative_contribution: complete ? (customer.negative ? "yes" : "no") : NOT_AVAILABLE,
    });
  }
  if (revenue?.unattributedNgnMinor) rows.push({ section: "unattributed", revenue_minor: revenue.unattributedNgnMinor });
  return encodeCsv([[...CSV_COLUMNS], ...rows.map((row) => CSV_COLUMNS.map((name) => ({ ...context, ...row })[name] ?? ""))]);
}

export function renderCostDashboardHtml(
  report: CostReport, revenue: CustomerRevenue | null, selection: CostSelection,
  workspaces: WorkspaceOption[], completeness: string[],
): string {
  const { totals, economics, reservations } = report;
  const { complete, contribution, margin } = headline(report, revenue);
  const warning = completeness.length
    ? `<div class="warning" role="alert"><strong>Completeness warning.</strong> Some figures are not available because the evidence is incomplete: ${completeness.map(escapeHtml).join(", ")}.</div>` : "";
  const body = `<h1>Operating costs</h1>${selectionForm(selection, workspaces)}${warning}
    <section><h2>Window</h2><p>From <strong>${escapeHtml(report.from)}</strong> to <strong>${escapeHtml(report.until)}</strong> · snapshot ${escapeHtml(report.asOf)}</p></section>
    ${totalsHtml(totals, reservations)}
    ${economicsHtml({ ...economics, contributionNgnMinor: contribution, marginPercent: margin })}
    ${groupSections(report.groups)}
    ${customerSection(report, revenue, complete, selection)}
    ${unpricedHtml(report)}
    ${budgetTargetsHtml(report)}`;
  return htmlShell("Operating costs", body);
}

function selectionForm(selection: CostSelection, workspaces: WorkspaceOption[]): string {
  const dateValue = (value: Date | undefined) => value ? value.toISOString().slice(0, 10) : "";
  const options = workspaces.some((workspace) => workspace.id === selection.workspaceId)
    ? workspaces
    : [{ id: selection.workspaceId, name: selection.workspaceId }, ...workspaces];
  const workspaceOptions = options
    .map((ws) => `<option value="${escapeHtml(ws.id)}"${ws.id === selection.workspaceId ? " selected" : ""}>${escapeHtml(ws.name)}</option>`)
    .join("");
  return `<form method="get" action="/admin/operating-costs">
    <fieldset><legend>Workspace</legend><select name="workspace">${workspaceOptions || `<option value="">No workspaces</option>`}</select></fieldset>
    <fieldset><legend>Period</legend>
      <label><input type="radio" name="period" value="today"${selection.period === "today" ? " checked" : ""}> Today</label>
      <label><input type="radio" name="period" value="month"${selection.period === "month" ? " checked" : ""}> This month</label>
      <label><input type="radio" name="period" value="custom"${selection.period === "custom" ? " checked" : ""}> Custom range</label>
      <label>From <input type="date" name="from" value="${escapeHtml(dateValue(selection.from))}"></label>
      <label>Until <input type="date" name="until" value="${escapeHtml(dateValue(selection.until))}"></label>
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
      <tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.key ?? NOT_AVAILABLE)}</td><td>${formatNaira(row.ngnMinor)}</td>
        <td>${count(row.eventCount)}</td><td>${formatNaira(row.actualNgnMinor)}</td><td>${formatNaira(row.estimatedNgnMinor)}</td>
        <td>${formatNaira(row.failureNgnMinor)}</td><td>${formatNaira(row.retryNgnMinor)}</td>
        <td>${count(row.missing + row.pending + row.missingFx)}</td></tr>`).join("")}</tbody></table></div></section>`);
  }
  return sections.join("");
}

function customerSection(report: CostReport, revenue: CustomerRevenue | null, complete: boolean, selection: CostSelection): string {
  const filtered = Boolean(selection.capability || selection.correlationId);
  const customers = customerView(report, revenue).sort((a, b) => Number(b.cost ?? 0) - Number(a.cost ?? 0));
  const unattributed = revenue?.unattributedNgnMinor
    ? `<p>Revenue not attributed to a customer: ${formatNaira(revenue.unattributedNgnMinor)}</p>` : "";
  if (!customers.length) return `<section><h2>Customers</h2><p>No customer cost recorded.</p>${unattributed}</section>`;
  const showHighCost = customers.length > 10;
  const top = showHighCost ? customers.slice(0, 10).map((c) => c.ref) : [];
  const negatives = complete ? customers.filter((c) => c.negative) : [];
  const body = customers.map((row) => {
    const highCost = top.includes(row.ref) ? " high-cost" : "";
    const negative = complete && row.negative ? " negative" : "";
    return `<tr class="${highCost}${negative}"><td><code>${escapeHtml(row.ref.slice(0, 16))}…</code></td>
      <td>${formatNaira(row.cost)}</td><td>${formatNaira(row.revenue)}</td>
      <td>${complete ? formatNaira(row.contribution) : NOT_AVAILABLE}</td><td>${count(row.unpriced)}</td></tr>`;
  }).join("");
  const highCostList = top.map((ref) => `<li><code>${escapeHtml(ref.slice(0, 16))}…</code></li>`).join("");
  const negativeList = negatives.map((row) =>
    `<li><code>${escapeHtml(row.ref.slice(0, 16))}…</code> · cost ${formatNaira(row.cost)} · revenue ${formatNaira(row.revenue)} · contribution ${formatNaira(row.contribution)}</li>`).join("");
  const reason = filtered
    ? "with a capability or correlation filter"
    : revenue && revenue.untaggedTaskCosts ? `${count(revenue.untaggedTaskCosts)} task costs have no customer`
      : revenue && revenue.ambiguousTasks ? `${count(revenue.ambiguousTasks)} tasks are split across customers`
        : "until cost and revenue evidence is complete";
  return `<section><h2>Customers</h2>
    ${complete ? "" : `<p>Contribution is ${escapeHtml(NOT_AVAILABLE)} ${escapeHtml(reason)}.</p>`}
    ${unattributed}
    <div class="table" tabindex="0"><table><thead><tr><th scope="col">Customer</th><th scope="col">Cost</th><th scope="col">Revenue</th><th scope="col">Contribution</th><th scope="col">Unpriced events</th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <h3>High-cost customers</h3><ul>${highCostList || `<li>${showHighCost ? "None" : "Fewer than 10 customers"}</li>`}</ul>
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
  const workspaces = await listCostWorkspaces(db, input.actorUserId);
  const workspaceId = selection.workspaceId || workspaces[0]?.id;
  if (!workspaceId) return failure(404, "No workspaces are available to this admin.");
  const resolved = { ...selection, workspaceId };
  const filtered = Boolean(resolved.capability || resolved.correlationId);
  const now = new Date();
  const window = resolveWindow(resolved, now);
  try {
    // The report itself only needs view_audit; this money view also needs billing authority.
    await resolveNeoCoreTenantContext(db, {
      actorUserId: input.actorUserId, workspaceId, permission: "workspace.manage_billing",
      scope: { type: "workspace", ref: workspaceId },
    });
    const report = await readOperatingCostReport(db, {
      actorUserId: input.actorUserId, workspaceId, period: "custom",
      from: window.from, until: window.until, asOf: now,
      capability: resolved.capability, correlationId: resolved.correlationId,
    });
    const revenue = filtered ? null : report.customers;
    const completeness = completenessNotes(report, revenue);
    if (input.search.get("format") === "csv") {
      const csv = renderCostCsv(report, revenue, resolved);
      return { status: 200, body: csv, contentType: "text/csv; charset=utf-8",
        headers: { ...headers, "Content-Disposition": 'attachment; filename="operating-costs.csv"' } };
    }
    return { status: 200, compress: true, headers: { ...headers, "Content-Language": "en-NG" },
      contentType: "text/html; charset=utf-8", body: renderCostDashboardHtml(report, revenue, resolved, workspaces, completeness) };
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) {
      if (error.code === "not_found" || error.code === "workspace_inactive") return failure(404, "That workspace is not available.");
      return failure(403, "You are not authorised to view operating costs for this workspace.");
    }
    if (error instanceof Error && /Invalid operating cost report window/.test(error.message)) return failure(400, error.message);
    throw error;
  }
}

function completenessNotes(report: CostReport, revenue: CustomerRevenue | null): string[] {
  const notes: string[] = [];
  const totals = report.totals;
  if (totals.missing) notes.push(`${totals.missing} cost events have no price`);
  if (totals.pending) notes.push(`${totals.pending} cost events are pending`);
  if (totals.missingFx) notes.push(`${totals.missingFx} cost events have no exchange rate`);
  if (report.meteringGaps) notes.push(`${report.meteringGaps} observation gaps`);
  if (report.economics.tasksMissingRevenue) notes.push(`${report.economics.tasksMissingRevenue} tasks have no recognised revenue`);
  if (report.economics.revenueTasksWithoutCost) notes.push(`${report.economics.revenueTasksWithoutCost} tasks have revenue but no cost evidence`);
  if (revenue?.ambiguousTasks) notes.push(`${revenue.ambiguousTasks} tasks are split across customers`);
  if (revenue?.untaggedTaskCosts) notes.push(`${revenue.untaggedTaskCosts} task costs have no customer`);
  if (!headline(report, revenue).complete) notes.push("contribution and margin are not available");
  return notes;
}

function htmlShell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · Neo</title><style>
    ${TYPOGRAPHY_CSS}h1,h2,h3,th,strong,b{font-weight:600}
    *{box-sizing:border-box}body{overflow-wrap:anywhere;margin:0;background:#f4f6f8;color:#182730;font:var(--neo-text-body)/1.5 var(--neo-font-sans)}
    main{max-width:78rem;margin:auto;padding:clamp(1rem,4vw,3rem)}a{color:#006a62}h1,h2{line-height:1.15;font-weight:600;letter-spacing:var(--neo-tracking-heading)}
    form,section{background:white;border:1px solid #dce4e9;border-radius:.75rem;padding:1rem;margin:1rem 0}
    fieldset{min-inline-size:0;margin:0 0 .75rem;border:1px solid #dce4e9}label{display:block;margin:.35rem 0}input,select,button{font:inherit}
    button,a.button{background:#006a62;color:white;border:0;border-radius:.35rem;padding:.55rem .8rem;margin-top:.5rem;display:inline-block;text-decoration:none}
    .totals{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.5rem;margin:0;padding:0}
    .totals div{background:#f4f6f8;border-radius:.5rem;padding:.6rem}.totals dt{color:#49626e;font-size:.85rem}.totals dd{margin:.2rem 0 0;font-size:1.05rem}
    .table{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:44rem}td,th{padding:.5rem;border-bottom:1px solid #dce4e9;text-align:start;vertical-align:top}
    code{font-family:var(--neo-font-mono);font-size:.9rem}.warning{background:#fff4e5;border:1px solid #e6a23c;border-radius:.5rem;padding:.75rem;margin:1rem 0}
    tr.high-cost td{background:#fdf1f1}tr.negative td{color:#9e1b1b;font-weight:600}
    @media(max-width:640px){main{padding:1rem}td,th{padding:.4rem}}
    </style><main>${body}</main></html>`;
}

function failure(status: number, message: string): WebResponse {
  return { status, headers, contentType: "text/html; charset=utf-8",
    body: htmlShell("Operating costs", `<p class="warning" role="alert">${escapeHtml(message)}</p><p><a href="/admin/operating-costs">Back to operating costs</a></p>`) };
}
