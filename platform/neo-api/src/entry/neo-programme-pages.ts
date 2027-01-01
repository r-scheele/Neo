import { TYPOGRAPHY_CSS } from "../shared/typography";
import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import type { NeoFieldDefinition } from "../neo-core/application-definition";
import { exportNeoDocumentChecklist, getNeoDocumentChecklist, listNeoApplicantDocumentProgrammes, listNeoDocumentApplicants, NeoDocumentCollectionError } from "../neo-core/document-collection";
import { NeoFormDraftError, readNeoRecoveredFormResubmission, resubmitNeoRecoveredForm } from "../neo-core/form-drafts";
import { NeoFormValidationError } from "../neo-core/form-validation";
import { NeoProgrammeRuntimeError } from "../neo-core/programme-runtime";
import { loadNeoGeneratedPage, NeoGeneratedPageError, previewNeoGeneratedPage, type NeoGeneratedPage } from "../neo-core/generated-pages";
import { NeoTenantIsolationError, resolveNeoProgrammeTenantContext } from "../neo-core/tenant-isolation";
import { listNeoWorkspaceChangeHistory, NeoWorkspaceAuditError } from "../neo-core/workspace-audit";
import { listNeoWorkspacesForActor } from "../neo-core/workspaces";
import type { AppDatabase } from "../shared/db";
import { neoProgrammeFormProof, readNeoProgrammeForm, type NeoProgrammeSessionResolver } from "./neo-programme-session";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { interpolateRegistrationCopy, workspaceWebCopy, loadNeoWorkspaceWebCopy } from "./neo-public-registration-copy";
import type { WebResponse } from "./web";

export type NeoWebCopy = ReturnType<typeof workspaceWebCopy>;

const APPLICANT_DOCUMENTS_PATH = "document-checklists/applicants";
const BROWSER_CORRECTION_UNAVAILABLE = "The applicant's browser registration link is unavailable. This registration has no WhatsApp recovery link.";
type ProgrammeRequest = { secret?: string; body?: string; contentType?: string };

export type NeoProgrammePageExport = {
  definitionSlug: string;
  pageKey: string;
  path: string;
  label: string;
  filename: string;
  unavailable: string;
  download: (db: AppDatabase, actor: { actorUserId: string; workspaceId: string; instanceId: string }) => Promise<string>;
};

export function neoApplicationDefinitionHref(workspaceId: string, definitionId: string) {
  return `/seller/programmes/${encodeURIComponent(workspaceId)}/definitions/${encodeURIComponent(definitionId)}`;
}

export function neoProgrammeReviewsHref(area: "seller" | "workspace", workspaceId: string, instanceId: string) {
  return `/${area}/reviews/${encodeURIComponent(workspaceId)}/${encodeURIComponent(instanceId)}`;
}

export async function neoProgrammePageResponse(
  db: AppDatabase, method: string, parts: string[], search: URLSearchParams, resolveSession: NeoProgrammeSessionResolver,
  pageExports: readonly NeoProgrammePageExport[], copyConfig?: string, request: ProgrammeRequest = {},
): Promise<WebResponse> {
  const resubmission = parts.length === 9 && parts.slice(4, 6).join("/") === APPLICANT_DOCUMENTS_PATH && parts[8] === "resubmit";
  if (method !== "GET" && !(method === "POST" && resubmission)) return programmeHtmlResponse(405, "<h1>This page is read-only</h1>");
  const seller = parts[0] === "seller";
  const session = await resolveSession(seller);
  if (!session) return programmeHtmlResponse(401, seller
    ? '<h1>Sign in to view this programme</h1><a href="/seller">Sign in</a>'
    : "<h1>Sign in with your WhatsApp number to view this programme</h1>");
  const { actorUserId } = session;
  if (!seller && parts.length === 1) {
    const [programmes, workspaces] = await Promise.all([
      listNeoApplicantDocumentProgrammes(db, actorUserId),
      listNeoWorkspacesForActor(db, { actorUserId }),
    ]);
    const links = programmes.map(({ workspaceId, workspaceName, instanceId, name }) =>
      `<li><span>${escapeHtml(workspaceName)} · ${escapeHtml(name)}</span><br>
        <a href="/workspace/programmes/${encodeURIComponent(workspaceId)}/${encodeURIComponent(instanceId)}/${APPLICANT_DOCUMENTS_PATH}">Applicant documents</a></li>`,
    ).join("");
    const history = workspaces.filter(({ status }) => status === "active").map(({ id, name }) =>
      `<li><a href="/workspace/programmes/${encodeURIComponent(id)}/history">${escapeHtml(name)} change history</a></li>`,
    ).join("");
    return programmeHtmlResponse(200, `<header><h1>Workspace</h1></header><section class="panel">
      ${links ? `<ul>${links}</ul>` : "<p>No applicant document lists are available to you.</p>"}
      </section>${history ? `<section class="panel"><h2>Change history</h2><ul>${history}</ul></section>` : ""}`, "Workspace");
  }
  const actor = { actorUserId, workspaceId: parts[2] ?? "" };
  const isPreview = parts[3] === "preview";
  if (parts.slice(2).some((part) => !/^[A-Za-z0-9_-]{1,200}$/.test(part))) {
    return programmeHtmlResponse(404, "<h1>Programme page unavailable</h1>");
  }
  if (parts.length === 4 && parts[3] === "history") {
    return changeHistoryResponse(db, actor, "/" + parts.map(encodeURIComponent).join("/"), search);
  }
  if (!isPreview && parts.slice(4, 6).join("/") === APPLICANT_DOCUMENTS_PATH) {
    const scope = { ...actor, instanceId: parts[3]! };
    if (resubmission) return recoveredFormResponse(db, scope, parts, method, request, session.sessionId, copyConfig);
    return applicantDocumentsResponse(db, scope, parts, search, copyConfig, Boolean(request.secret));
  }
  const download = !isPreview && parts.length === 6
    ? pageExports.find((item) => item.pageKey === parts[4] && item.path === parts[5])
    : undefined;
  if (download) {
    try {
      const body = await download.download(db, { ...actor, instanceId: parts[3]! });
      return {
        status: 200, contentType: "text/csv; charset=utf-8", body,
        headers: {
          "Cache-Control": "private, no-store", "Content-Disposition": `attachment; filename="${download.filename}"`,
          "X-Content-Type-Options": "nosniff",
        },
      };
    } catch (error) {
      if (!(error instanceof NeoTenantIsolationError)) throw error;
      let copy = workspaceWebCopy();
      try {
        await resolveNeoProgrammeTenantContext(db, { ...actor, permission: "programme.read" }, { instanceId: parts[3]! });
        copy = await loadNeoWorkspaceWebCopy(db, actor.workspaceId, copyConfig);
      } catch (copyError) {
        if (!(copyError instanceof NeoTenantIsolationError)) throw copyError;
      }
      const title = copy.localized(`web.${download.unavailable}`, download.unavailable);
      return programmeHtmlResponse(404, `<h1>${webText(copy)(download.unavailable)}</h1>`, title, copy);
    }
  }
  if (parts.length !== (isPreview ? 6 : 5)) {
    return programmeHtmlResponse(404, "<h1>Programme page unavailable</h1>");
  }
  const base = "/" + parts.slice(0, -1).map(encodeURIComponent).join("/");
  const pageKey = parts.at(-1)!;
  const offset = search.has("offset") ? Number(search.get("offset")) : undefined;
  const params = { ...actor, pageKey, offset, search: search.get("q") ?? undefined, searchRecord: search.get("record") ?? undefined,
    status: search.get("status") ?? undefined };
  try {
    const page = isPreview
      ? await previewNeoGeneratedPage(db, { ...params, definitionId: parts[4]! })
      : await loadNeoGeneratedPage(db, { ...params, instanceId: parts[3]! });
    const reportHref = seller && page.paymentReportDefinitionId
      ? `${neoApplicationDefinitionHref(actor.workspaceId, page.paymentReportDefinitionId)}/payments`
      : undefined;
    const reviewsHref = isPreview ? undefined : neoProgrammeReviewsHref(seller ? "seller" : "workspace", actor.workspaceId, parts[3]!);
    const copy = await loadNeoWorkspaceWebCopy(db, actor.workspaceId, copyConfig);
    const dataKey = `data.${actor.workspaceId}.${parts[isPreview ? 4 : 3]}.page`;
    const t = webText(copy);
    const history = page.canViewChangeHistory
      ? `<a href="/${parts[0]}/programmes/${encodeURIComponent(actor.workspaceId)}/history">${t("Change history")}</a>` : "";
    const reporting = isPreview ? "" : `<nav><a href="/${parts[0]}/reports/${encodeURIComponent(actor.workspaceId)}">${t("Programme reports")}</a>${history}</nav>`;
    const pageExport = pageExports.find((item) => item.pageKey === pageKey && item.definitionSlug === page.recordExportDefinitionSlug);
    return programmeHtmlResponse(200, renderNeoGeneratedPage(page, base, pageKey, reportHref, reviewsHref, copy, dataKey, pageExport) + reporting,
      copy.text(`${dataKey}.${pageKey}.title`, page.title), copy);
  } catch (error) {
    const expected = error instanceof NeoGeneratedPageError || error instanceof NeoApplicationLifecycleError || error instanceof NeoTenantIsolationError;
    if (!expected) throw error;
    return programmeHtmlResponse(error.code === "invalid_page" ? 400 : 404, "<h1>Programme page unavailable</h1>");
  }
}

async function changeHistoryResponse(
  db: AppDatabase, actor: { actorUserId: string; workspaceId: string }, href: string, search: URLSearchParams,
): Promise<WebResponse> {
  try {
    const before = search.has("before") ? Number(search.get("before")) : undefined;
    const history = await listNeoWorkspaceChangeHistory(db, { ...actor, before });
    const entries = history.entries.map((event) => {
      const role = event.key ? escapeHtml(event.key) : "";
      const target = event.previousRole && event.previousRole !== event.key
        ? `${escapeHtml(event.previousRole)} → ${role}` : role;
      const date = escapeHtml(event.date.slice(0, 16).replace("T", " "));
      return `<li class="panel"><h2>${event.label}</h2>
        <p><time datetime="${escapeHtml(event.date)}">${date} UTC</time> · Event ${event.sequence}</p>
        ${target ? `<p class="applicant-reference">${target}${event.version ? ` · Version ${event.version}` : ""}</p>` : ""}
        ${event.memberChange ? `<p class="applicant-reference">Scope: ${escapeHtml(event.memberChange.scope)}</p>
        <p class="applicant-reference">${event.memberChange.subjectLabel}: ${escapeHtml(event.memberChange.member)}</p>
        <p class="applicant-reference">Changed by: ${escapeHtml(event.memberChange.actor)}</p>` : ""}
        ${event.grant ? `<p class="applicant-reference">Grant · ${event.grant.reference}</p>
        ${event.grant.scope ? `<p class="applicant-reference">Grant scope: ${escapeHtml(event.grant.scope)}</p>` : ""}
        ${event.grant.capabilities.length ? `<p class="applicant-reference">Capabilities: ${escapeHtml(event.grant.capabilities.join(", "))}</p>` : ""}` : ""}
        ${event.previousPermissions ? `<p class="applicant-reference">Previous permissions: ${escapeHtml(event.previousPermissions.join(", ") || "None")}</p>` : ""}
        ${event.permissions ? `<p class="applicant-reference">Permissions: ${escapeHtml(event.permissions.join(", ") || "None")}</p>` : ""}
      </li>`;
    }).join("");
    return programmeHtmlResponse(200, `<header><h1>Change history</h1><p>Permissions and application versions</p></header>
      ${entries ? `<ul class="history">${entries}</ul>` : '<p class="panel">No permission or version changes yet.</p>'}
      ${history.olderThan ? `<nav><a href="${href}?before=${history.olderThan}">Older changes</a></nav>` : ""}`, "Change history");
  } catch (error) {
    if (!(error instanceof NeoWorkspaceAuditError)) throw error;
    return programmeHtmlResponse(error.code === "invalid_input" ? 400 : 404, "<h1>Change history unavailable</h1>");
  }
}

async function applicantDocumentsResponse(
  db: AppDatabase, { actorUserId, ...scope }: { actorUserId: string; workspaceId: string; instanceId: string },
  parts: string[], search: URLSearchParams, copyConfig: string | undefined, canConfirm: boolean,
): Promise<WebResponse> {
  const unavailable = () => programmeHtmlResponse(404, "<h1>Applicant documents unavailable</h1>");
  try {
    if (parts.length === 8) {
      const result = await exportNeoDocumentChecklist(db, actorUserId, { ...scope, submissionId: parts[6]!, requestId: parts[7]! });
      return {
        status: 200,
        contentType: "application/json; charset=utf-8",
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Disposition": 'attachment; filename="document-checklist.json"',
          "X-Content-Type-Options": "nosniff",
        },
        body: JSON.stringify(result, null, 2),
      };
    }
    if (parts.length !== 6) return unavailable();

    const completion = search.get("completion") || undefined;
    const invalidPage = () => programmeHtmlResponse(400, "<h1>Invalid applicant filter or page</h1>");
    if (completion !== undefined && completion !== "complete" && completion !== "incomplete") return invalidPage();
    const limit = search.has("limit") ? Number(search.get("limit")) : undefined;
    const { items, nextCursor } = await listNeoDocumentApplicants(db, actorUserId, {
      ...scope, completion, limit, after: search.get("after") ?? undefined,
    });
    const copy = await loadNeoWorkspaceWebCopy(db, scope.workspaceId, copyConfig);
    const t = webText(copy);
    const path = "/" + parts.map(encodeURIComponent).join("/");
    const rows = items.map(({ submissionId, requestId, completion: status, canResubmitRecoveredForm, documentBlockers, browserAccessUnavailable }) => {
      const applicantPath = `${path}/${encodeURIComponent(submissionId)}/${encodeURIComponent(requestId)}`;
      return `<tr><td class="applicant-reference">${escapeHtml(submissionId)}</td><td>${t(status === "complete" ? "Complete" : "Incomplete")}</td>
      <td><a href="${applicantPath}">${t("Export checklist")}</a>
      ${canResubmitRecoveredForm && canConfirm ? `<a href="${applicantPath}/resubmit">${t("Resubmit application")}</a>` : ""}
      ${documentBlockers?.map(({ label, message, applicantMayOmit }) => `<p><strong>${escapeHtml(label)}</strong> ${t(message)}
         ${applicantMayOmit && !browserAccessUnavailable ? t("The applicant can leave it out when resubmitting.") : ""}</p>`).join("") ?? ""}
      ${browserAccessUnavailable ? `<p>${t(BROWSER_CORRECTION_UNAVAILABLE)}</p>` : ""}</td></tr>`;
    }).join("");
    const query = new URLSearchParams();
    if (completion) query.set("completion", completion);
    if (limit !== undefined) query.set("limit", String(limit));
    if (nextCursor) query.set("after", nextCursor);
    return programmeHtmlResponse(200, `<header><h1>${t("Applicant documents")}</h1></header><section class="panel">
      <form action="${path}" method="get"><label>${t("Completion status")}
        <select name="completion">${([["", "All applicants"], ["complete", "Complete"], ["incomplete", "Incomplete"]] as const).map(([value, label]) => {
          const message = copy.localized(`web.${label}`, label);
          return `<option value="${value}"${value === completion ? " selected" : ""}${englishFallbackAttributes(message)}>${escapeHtml(message.value)}</option>`;
        }).join("")}</select></label>
        ${limit === undefined ? "" : `<input type="hidden" name="limit" value="${limit}">`}<button>${t("Apply filter")}</button>
      </form>
      ${rows ? `<div class="table-wrap"><table><thead><tr><th scope="col">${t("Applicant reference")}</th>
        <th scope="col">${t("Completion")}</th><th scope="col">${t("Checklist")}</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p>${t(nextCursor ? "No matches on this page. More applicants are available." : "No matching applicants on this page.")}</p>`}
      ${nextCursor ? `<nav aria-label="${escapeHtml(copy.web("Applicant pages"))}"><a href="${path}?${escapeHtml(query.toString())}">${t("Next page")}</a></nav>` : ""}
      </section>`, copy.localized("web.Applicant documents", "Applicant documents"), copy);
  } catch (error) {
    if (error instanceof NeoDocumentCollectionError) {
      if (error.code === "conflict") return programmeHtmlResponse(400, "<h1>Invalid applicant filter or page</h1>");
      return unavailable();
    }
    if (error instanceof NeoTenantIsolationError) return unavailable();
    throw error;
  }
}

async function recoveredFormResponse(
  db: AppDatabase, actor: { actorUserId: string; workspaceId: string; instanceId: string }, parts: string[],
  method: string, request: ProgrammeRequest, sessionId: string, copyConfig?: string,
): Promise<WebResponse> {
  const unavailable = () => programmeHtmlResponse(404, "<h1>Application unavailable</h1>");
  if (!request.secret) return unavailable();
  const scope = { ...actor, submissionId: parts[6]!, requestId: parts[7]! };
  const path = "/" + parts.map(encodeURIComponent).join("/");
  const listPath = "/" + parts.slice(0, 6).map(encodeURIComponent).join("/");
  const proof = neoProgrammeFormProof(request.secret, ["neo-recovered-form", scope.workspaceId, scope.instanceId, scope.submissionId, sessionId]);
  try {
    const { blockers = [], browserAccessUnavailable } = await getNeoDocumentChecklist(db, actor.actorUserId, scope, { forResubmission: true });
    const { revision, canResubmit, recovered } = await readNeoRecoveredFormResubmission(db, actor.actorUserId, scope);
    const copy = await loadNeoWorkspaceWebCopy(db, scope.workspaceId, copyConfig);
    const t = webText(copy);
    if (!canResubmit || blockers.length) {
      const details = blockers.map(({ label, message, applicantMayOmit }) => `<p><strong>${escapeHtml(label)}</strong> ${t(message)}
        ${applicantMayOmit && !browserAccessUnavailable ? t("The applicant can leave it out when resubmitting.") : ""}</p>`).join("");
      return programmeHtmlResponse(method === "GET" ? 200 : 409, `<h1>${t("Application documents")}</h1>
        ${details || `<p>${t("There are still documents to replace.")}</p>`}
        ${browserAccessUnavailable ? `<p>${t(BROWSER_CORRECTION_UNAVAILABLE)}</p>` : ""}
        <a href="${listPath}">${t("Back to applicant documents")}</a>`, copy.localized("web.Application documents", "Application documents"), copy);
    }
    if (method === "POST") {
      const form = readNeoProgrammeForm(request, proof);
      if ("error" in form) return programmeHtmlResponse(403, `<h1>${t("Refresh the application page and try again")}</h1>`);
      if (form.form.get("revision") !== String(revision)) {
        return programmeHtmlResponse(409, `<h1>${t("The application changed")}</h1><a href="${path}">${t("Review the latest application")}</a>`);
      }
      await resubmitNeoRecoveredForm(db, actor.actorUserId, { ...scope, expectedRevision: revision });
      return { status: 303, contentType: "text/plain", body: "", headers: { Location: listPath, "Cache-Control": "private, no-store" } };
    }
    return programmeHtmlResponse(200, `<h1>${t("Resubmit application")}</h1><section class="panel">
      <p>${t(recovered ? "The original document was found and passed its file check. Confirm that the application is ready to resubmit."
        : "The required replacement was uploaded. Confirm that the application is ready to resubmit.")}</p>
      <p class="applicant-reference">${escapeHtml(scope.submissionId)}</p>
      <form method="post" action="${path}"><input type="hidden" name="csrf" value="${maskNeoWebCsrf(proof)}">
        <input type="hidden" name="revision" value="${revision}"><button>${t("Confirm resubmission")}</button></form>
      <a href="${listPath}">${t("Back to applicant documents")}</a></section>`, copy.localized("web.Resubmit application", "Resubmit application"), copy);
  } catch (error) {
    if (error instanceof NeoTenantIsolationError || error instanceof NeoDocumentCollectionError
      || (error instanceof NeoFormDraftError && error.code === "not_found")) return unavailable();
    if (error instanceof NeoFormDraftError || error instanceof NeoFormValidationError || error instanceof NeoProgrammeRuntimeError) {
      const label = error instanceof NeoFormValidationError ? error.detail.field?.label : undefined;
      return programmeHtmlResponse(409, `<h1>Application could not be resubmitted</h1><p>${label ? `<strong>${escapeHtml(label)}</strong> ` : ""}${escapeHtml(error.message)}</p><a href="${listPath}">Back to applicant documents</a>`);
    }
    throw error;
  }
}

export function renderNeoGeneratedPage(page: NeoGeneratedPage, base: string, key: string, reportHref?: string,
  reviewsHref?: string, copy = workspaceWebCopy(), dataKey = "page", pageExport?: Pick<NeoProgrammePageExport, "path" | "label">): string {
  const t = webText(copy);
  const data = (suffix: string, label: string) => escapeHtml(copy.text(`${dataKey}.${suffix}`, label));
  const pageData = (suffix: string, label: string) => data(`${key}.${suffix}`, label);
  const pageHref = `${base}/${encodeURIComponent(key)}`;
  const summaryLabel = (componentKey: string, label: string) =>
    copy.localized(`${dataKey}.${key}.component.${componentKey}.summary.${label}`, label, `web.${label}`);
  const components = page.components.map(({ key: componentKey, title, type, content }) => {
    const componentData = (suffix: string, label: string) => pageData(`component.${componentKey}.${suffix}`, label);
    let body: string;
    switch (content.kind) {
      case "text":
        body = content.text ? `<p>${componentData("text", content.text)}</p>` : "";
        break;
      case "navigation":
        return `<nav aria-label="${escapeHtml(copy.web("Programme pages"))}">${content.pages.map(({ key: itemKey, title: label }) =>
          `<a href="${escapeHtml(`${base}/${encodeURIComponent(itemKey)}`)}"${key === itemKey ? ' aria-current="page"' : ""}>${data(`${itemKey}.title`, label)}</a>`,
        ).join("")}</nav>`;
      case "search": {
        const allStatuses = copy.localized("web.All statuses", "All statuses");
        const statuses = content.statuses?.map(({ label, value }) => {
          const summary = page.components.find((component) => content.statusSummaryKeys?.includes(component.key)
            && component.content.kind === "summary" && component.content.items.some((item) => item.label === label));
          const message = summary ? summaryLabel(summary.key, label) : copy.localized(`web.${label}`, label);
          const selected = page.searchRecord === content.recordKey && page.status === value ? " selected" : "";
          return `<option value="${escapeHtml(String(value))}"${selected}${englishFallbackAttributes(message)}>${escapeHtml(message.value)}</option>`;
        });
        body = `<form method="get" action="${escapeHtml(pageHref)}"><label>${t("Search records")}
          <input type="search" name="q" value="${escapeHtml(content.search)}" maxlength="120"></label>
          ${statuses ? `<label>${t("Status")} <select name="status"><option value=""${englishFallbackAttributes(allStatuses)}>${escapeHtml(allStatuses.value)}</option>
          ${statuses.join("")}
          </select></label>` : ""}
          <input type="hidden" name="record" value="${escapeHtml(content.recordKey)}"><button>${statuses ? t("Apply filters") : t("Search")}</button></form>`;
        break;
      }
      case "summary":
        body = content.items.length
          ? `<dl class="${type === "kanban_board" ? "board" : "metrics"}">${content.items.map(({ label, value, date, money }) =>
            `<div><dt>${escapeHtml(summaryLabel(componentKey, label).value)}</dt><dd>${date
              ? `<time datetime="${escapeHtml(date)}">${escapeHtml(copy.date(date))}</time>` : money
                ? escapeHtml(copy.money(money.minorUnits, money.currency)) : typeof value === "number" ? copy.number(value) : escapeHtml(value)}${
              type === "chart" && typeof value === "number"
                ? `<meter min="0" max="${Math.max(1, ...content.items.map((item) => Number(item.value) || 0))}" value="${value}"></meter>` : ""
            }</dd></div>`,
          ).join("")}</dl>`
          : `<p>${t("No data to display yet.")}</p>`;
        break;
      case "timeline":
        body = content.entries.length ? `<ol>${content.entries.map(({ label, at }) =>
          `<li>${t(label.replaceAll("_", " "))} <time datetime="${escapeHtml(at)}">${escapeHtml(copy.date(at))}</time></li>`,
        ).join("")}</ol>` : `<p>${t("No workflow events yet.")}</p>`;
        break;
      case "approvals":
        body = content.entries.length ? `<ul>${content.entries.map(({ label, dueAt }) =>
          `<li>${escapeHtml(label)}${dueAt ? ` · ${t("Due")} <time datetime="${escapeHtml(dueAt)}">${escapeHtml(copy.date(dueAt))}</time>` : ""}</li>`,
        ).join("")}</ul>${reviewsHref ? `<p><a href="${escapeHtml(reviewsHref)}">${t("Review applications")}</a></p>` : ""}`
          : `<p>${t("No approvals assigned to you at this stage.")}</p>`;
        break;
      case "board": case "profiles": case "table": {
        const pageLink = (offset: number) => escapeHtml(`${pageHref}?${new URLSearchParams({
          offset: String(offset),
          ...(page.search ? { q: page.search } : {}),
          ...(page.searchRecord ? { record: page.searchRecord } : {}),
          ...(page.status ? { status: page.status } : {}),
        })}`);
        const previous = page.offset > 0 ? `<a href="${pageLink(Math.max(0, page.offset - page.pageSize))}">${t("Previous records")}</a>` : "";
        const hasNext = content.kind === "board" ? content.columns.some(({ table }) => table.hasNext) : content.table.hasNext;
        const next = hasNext && page.offset + page.pageSize <= 10_000 ? `<a href="${pageLink(page.offset + page.pageSize)}">${t("Next records")}</a>` : "";
        if (content.kind === "board") {
          body = `<div class="board">${content.columns.map(({ label, table }) =>
            `<div><h3>${escapeHtml(label)}</h3>${renderProfiles(table, t("No records at this stage."))}</div>`,
          ).join("")}</div>`;
        } else if (content.kind === "profiles") {
          body = renderProfiles(content.table, t("No matching profiles."));
        } else {
        const { table } = content;
        body = table.headers.length ? `<div class="table-wrap"><table>
          <thead><tr>${table.headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join("")}</tr></thead>
          <tbody>${table.rows.length ? table.rows.map((row) => `<tr>${row.map((value) => `<td>${escapeHtml(String(value))}</td>`).join("")}</tr>`).join("")
            : `<tr><td colspan="${table.headers.length}">${t("No matching records.")}</td></tr>`}</tbody>
          </table></div>` : `<p>${t("No display columns configured.")}</p>`;
        }
        if (previous || next) body += `<nav aria-label="${escapeHtml(copy.web("Record pages"))}">${previous}${next}</nav>`;
        break;
      }
      case "form": {
        const sections = content.form.sections.map((section) => ({
          ...section, fields: content.uploadsOnly ? section.fields.filter((field) => field.type === "file_upload") : section.fields,
        })).filter((section) => section.fields.length);
        const labels = new Map(content.form.sections.flatMap(({ fields }) => fields.map(({ key, label }) => [key, label] as const)));
        body = sections.length ? `${content.form.description ? `<p>${componentData("description", content.form.description)}</p>` : ""}
          ${[...content.form.steps].sort((a, b) => a.step - b.step).map(({ step }) => {
            const current = sections.filter((section) => section.step === step);
            if (!current.length) return "";
            return `${content.form.steps.length > 1 ? `<h3>${t("Step {number}", { number: copy.number(step) })}</h3>` : ""}
            ${current.map((section) => `<fieldset disabled><legend>${componentData(`section.${section.key}`, section.title ?? content.form.title)}</legend>
            ${section.repeatable ? `<p>${t("{min} to {max} entries", { min: copy.number(section.repeatable.min), max: copy.number(section.repeatable.max) })}</p>` : ""}
            ${section.fields.map((field) => renderField(field, labels, copy, componentData)).join("")}</fieldset>`).join("")}`;
          }).join("")}` : `<p>${t("No documents configured.")}</p>`;
        break;
      }
    }
    return `<section class="panel">${title ? `<h2>${componentData("title", title)}</h2>` : ""}${body}</section>`;
  }).join("");
  const applicantDocuments = !page.preview && page.components.some(({ type }) => type === "upload")
    ? `<nav aria-label="${escapeHtml(copy.web("Documents"))}"><a href="${escapeHtml(`${base}/${APPLICANT_DOCUMENTS_PATH}`)}">${t("Applicant documents")}</a></nav>` : "";
  return `<header><p>${escapeHtml(page.name)}${page.preview ? ` · ${t("Preview")}` : ""}</p><h1>${pageData("title", page.title)}</h1>
    ${reportHref ? `<p><a href="${escapeHtml(reportHref)}">${t("Incomplete payments")}</a></p>` : ""}
    ${pageExport ? `<p><a href="${escapeHtml(`${pageHref}/${pageExport.path}`)}">${t(pageExport.label)}</a></p>` : ""}
    ${page.description ? `<p>${pageData("description", page.description)}</p>` : ""}${applicantDocuments}</header>${components}`;
}

function renderProfiles(table: { headers: string[]; rows: Array<Array<string | number>> }, empty: string): string {
  return table.rows.length ? table.rows.map((row) => `<dl>${table.headers.map((label, index) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(row[index] ?? ""))}</dd></div>`,
  ).join("")}</dl>`).join("") : `<p>${empty}</p>`;
}

function renderField(field: NeoFieldDefinition, labels: Map<string, string>, copy: NeoWebCopy,
  data: (key: string, label: string) => string): string {
  const t = webText(copy);
  const condition = field.visibleWhen;
  const operator = { equals: "is", not_equals: "is not", in: "is one of", not_in: "is none of", exists: "has an answer", gt: "is greater than", lt: "is less than" };
  const visibility = condition ? `<small>${t("Shown when")} ${data(`field.${condition.field}`, labels.get(condition.field) ?? condition.field)}
    ${t(operator[condition.op])}${condition.value === undefined ? "" : ` ${escapeHtml(String(condition.value))}`}</small>` : "";
  return `${renderFieldControl(field, labels, copy, data)}${visibility}`;
}

function renderFieldControl(field: NeoFieldDefinition, labels: Map<string, string>, copy: NeoWebCopy,
  data: (key: string, label: string) => string): string {
  const t = webText(copy);
  const label = data(`field.${field.key}`, field.label);
  const required = field.required ? " required" : "";
  if (field.calculateSumOf) return `<p>${label}<br><small>${t("Calculated from {fields}", { fields: field.calculateSumOf.map((key) => labels.get(key) ?? key).join(", ") })}</small></p>`;
  if (field.type === "file_upload") return `<label>${label}<input type="file"${required}
    ${field.allowedMimeTypes?.length ? `accept="${escapeHtml(field.allowedMimeTypes.join(","))}"` : ""}>
    ${field.maxFileSizeBytes ? `<small>${t("Maximum file size {bytes} bytes", { bytes: copy.number(field.maxFileSizeBytes) })}</small>` : ""}</label>`;
  if (field.type === "boolean") return `<label><input type="checkbox"${required}> ${label}</label>`;
  if (field.type === "select" || field.type === "multi_select") return `<label>${label}<select${field.type === "multi_select" ? " multiple" : ""}${required}>
    ${(field.options ?? []).map((option) => `<option>${data(`field.${field.key}.option.${option.value}`, option.label)}</option>`).join("")}</select></label>`;
  if (field.type === "long_text") return `<label>${label}<textarea${required}></textarea></label>`;
  const inputTypes = { email: "email", phone: "tel", date: "date", number: "number", file_upload: "file" } as const;
  const type = Object.hasOwn(inputTypes, field.type) ? inputTypes[field.type as keyof typeof inputTypes] : "text";
  return `<label>${label}<input type="${type}"${required}></label>`;
}

export function programmeHtmlResponse(status: number, body: string, title: string | ReturnType<NeoWebCopy["localized"]> = "Programme",
  copy = workspaceWebCopy()): WebResponse {
  const titleMessage = typeof title === "string" ? { value: title, englishFallback: false } : title;
  const hasConfirmationToken = body.includes('name="token"');
  return {
    compress: status === 200 && !hasConfirmationToken,
    status, contentType: "text/html; charset=utf-8",
    headers: {
      "Cache-Control": hasConfirmationToken ? "private, no-store, no-transform" : "private, no-store",
      "Content-Language": copy.locale,
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
    body: `<!doctype html><html lang="${escapeHtml(copy.locale)}" dir="${copy.direction}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title${englishFallbackAttributes(titleMessage)}>${escapeHtml(titleMessage.value)} · Neo</title><style>
    ${TYPOGRAPHY_CSS}h1,h2,h3,th,strong,b{font-weight:600}
      *{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#182730;font:var(--neo-text-body)/1.55 var(--neo-font-sans)}
      main{max-inline-size:72rem;margin-inline:auto;min-inline-size:0;overflow-wrap:anywhere;padding:clamp(1rem,4vw,3rem)}header{margin-bottom:1.5rem}header>p:first-child{color:#49626e;margin:0}
      h1,h2,p,dl{margin:.25rem 0 1rem}h1{font-size:clamp(1.85rem,4vw,2.75rem);line-height:1.15;letter-spacing:var(--neo-tracking-heading)}h2{font-size:var(--neo-text-subhead)}h1,h2{font-weight:600}
      .panel{background:#fff;border:1px solid #dce4e9;border-radius:.75rem;margin:1rem 0;padding:clamp(.9rem,2vw,1.4rem)}
      .metrics,.board{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));gap:1rem;margin-bottom:0}
      .metrics>div,.board>div{border-inline-start:3px solid #087a69;padding-inline-start:.75rem}dt{color:#49626e}dd{font-size:1.25rem;font-weight:600;margin:0}
      meter{display:block;width:100%;height:1rem}nav,form{display:flex;gap:1rem;flex-wrap:wrap;align-items:end}a{color:#006a62}
      a[aria-current]{font-weight:600}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid #11858a;outline-offset:3px}
      .table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:start}td,th{padding:.65rem;border-bottom:1px solid #dce4e9}
      .applicant-reference{overflow-wrap:anywhere}
      .history{list-style:none;padding:0}
      .table-wrap+nav{margin-top:1rem}fieldset{min-inline-size:0;margin:.75rem 0;border:1px solid #dce4e9;border-radius:.4rem}legend{font-weight:600}
      label{display:block;margin:.35rem 0}input:not([type=checkbox]),select,textarea{display:block;max-width:100%;padding:.5rem;border:1px solid #a9bbc4;border-radius:.3rem;font:inherit}
      .application-description{width:min(100%,42rem)}.application-description textarea{width:100%}details{margin-top:1rem}pre{overflow:auto}
      button{padding:.55rem .9rem;background:#006a62;color:white;border:0;border-radius:.3rem;font:inherit}
      </style><main>${renderNeoCopyNotice(copy)}${body}</main></html>`,
  };
}

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}


export function webText(copy: NeoWebCopy) {
  return (label: string, values: Record<string, string> = {}) => {
    const message = copy.localized(`web.${label}`, label);
    const text = escapeHtml(interpolateRegistrationCopy(message.value, values));
    return message.englishFallback ? `<span${englishFallbackAttributes(message)}>${text}</span>` : text;
  };
}

export function englishFallbackAttributes(message: { englishFallback: boolean }) {
  return message.englishFallback ? ' lang="en" dir="ltr"' : "";
}

export function renderNeoCopyNotice(copy: NeoWebCopy) {
  if (!copy.notices.length) return "";
  return `<p>${copy.notices.map(({ value, lang }) =>
    lang ? `<span lang="${escapeHtml(lang)}" dir="ltr">${escapeHtml(value)}</span>` : escapeHtml(value),
  ).join(" ")}</p>`;
}
