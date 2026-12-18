import { sellerSessionContext } from "../commerce/seller-auth";
import { NeoApplicationCreationError } from "../neo-core/application-creation";
import { NeoApplicationDefinitionError } from "../neo-core/application-definition";
import { NeoApplicationEditError } from "../neo-core/application-edit-request";
import { authorizeNeoApplicationPaymentReport, confirmNeoApplicationEdit, loadNeoApplicationEditor, previewNeoApplicationEdit, reportUnpaidRegistrations } from "../neo-core/application-editing";
import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import { NeoFormEditError } from "../neo-core/form-editing";
import { NeoFormValidationError } from "../neo-core/form-validation";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { NeoWorkflowError } from "../neo-core/workflow-store";
import type { AppDatabase } from "../shared/db";
import { escapeHtml as escape, neoApplicationDefinitionHref, programmeHtmlResponse, webText, type NeoWebCopy } from "./neo-programme-pages";
import { workspaceWebCopy, readNeoWorkspaceLocale } from "./neo-public-registration-copy";
import type { WebResponse } from "./web";

export async function neoApplicationEditingResponse(db: AppDatabase, secret: string | undefined, input: {
  workspaceId: string; definitionId: string; method: "GET" | "POST"; step?: string; versionId?: string;
  report: boolean; copyConfig?: string; offset?: string; body: string; cookie?: string; contentType?: string;
}): Promise<WebResponse> {
  const definitionHref = neoApplicationDefinitionHref(input.workspaceId, input.definitionId);
  const base = `${definitionHref}/edit`;
  const reportHref = `${definitionHref}/payments`;
  const backHref = input.report ? reportHref : base;
  const backLabel = input.report ? "Back to incomplete payments" : "Back to application editing";
  const contentType = input.contentType?.split(";")[0]?.trim().toLowerCase();
  const html = input.method === "GET" || contentType === "application/x-www-form-urlencoded";
  const errorReply = (status: number, message: string) => html
    ? programmeHtmlResponse(status, `<h1>${escape(message)}</h1><p><a href="${status === 401 ? "/seller" : backHref}">${status === 401 ? "Sign in" : backLabel}</a></p>`, "Application editing")
    : json(status, { message });
  const session = secret ? await sellerSessionContext(db, input.cookie, secret) : undefined;
  if (!session || !secret) return errorReply(401, input.report ? "Sign in to view incomplete payments." : "Sign in to edit an application.");
  const actor = {
    workspaceId: input.workspaceId, definitionId: input.definitionId, actorUserId: session.user.id, sessionId: session.session.id,
  };
  const loadCopy = async () => workspaceWebCopy(input.copyConfig, await readNeoWorkspaceLocale(db, actor.workspaceId) ?? undefined);
  try {
    if (input.method === "GET") {
      if (input.report) {
        if (input.offset === undefined) {
          await authorizeNeoApplicationPaymentReport(db, actor);
          const copy = await loadCopy();
          const t = webText(copy);
          return programmeHtmlResponse(200, `<h1>${t("Incomplete payments")}</h1><section class="panel">
            <a href="${reportHref}?offset=0">${t("View incomplete payments")}</a></section>`, copy.localized("web.Incomplete payments", "Incomplete payments"), copy);
        }
        const offset = /^\d{1,5}$/.test(input.offset) ? Number(input.offset) : NaN;
        const report = await reportUnpaidRegistrations(db, actor, offset);
        const copy = await loadCopy();
        return programmeHtmlResponse(200, renderReport(reportHref, report, copy), copy.localized("web.Incomplete payments", "Incomplete payments"), copy);
      }
      const editor = await loadNeoApplicationEditor(db, actor, input.versionId);
      const copy = await loadCopy();
      return programmeHtmlResponse(200, renderEditor(base, editor, copy), copy.localized("web.Edit application", "Edit application"), copy);
    }
    if (!html && contentType !== "application/json") return errorReply(415, "Use the editing form or send JSON.");
    if (Buffer.byteLength(input.body) > 8_192) return errorReply(413, "The request is too large.");
    let data: Record<string, unknown>;
    try {
      if (html) {
        const fields = new URLSearchParams(input.body);
        data = Object.fromEntries(fields);
        if (Object.keys(data).length !== fields.size) throw new Error();
      } else {
        const parsed = JSON.parse(input.body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        data = parsed;
      }
      if (typeof data.request !== "string" || typeof data.formKey !== "string" || data.formKey.length > 64) throw new Error();
    } catch {
      return errorReply(400, "Send a valid application editing request.");
    }
    const edit = { request: data.request as string, formKey: data.formKey as string };
    if (input.step === "preview" && Object.keys(data).every((key) => ["request", "formKey", "offset"].includes(key))) {
      const offset = data.offset === undefined ? undefined
        : typeof data.offset === "number" ? data.offset
          : html && /^\d{1,5}$/.test(String(data.offset)) ? Number(data.offset) : NaN;
      const result = await previewNeoApplicationEdit(db, actor, { ...edit, offset }, secret);
      if (!html) return json(200, result);
      const copy = await loadCopy();
      const title = result.kind === "report" ? "Incomplete payments" : "Review application change";
      return programmeHtmlResponse(200, result.kind === "report"
        ? renderReport(reportHref, result, copy)
        : renderReview(base, edit, result, copy), copy.localized(`web.${title}`, title), copy);
    }
    if (input.step === "publish" && Object.keys(data).length === 4 && Object.hasOwn(data, "token") && Object.hasOwn(data, "action")) {
      const { version } = await confirmNeoApplicationEdit(db, actor, { ...edit, token: data.token, action: data.action }, secret);
      return html
        ? programmeHtmlResponse(201, `<header><h1>Application changes published</h1><p>${escape(version.definition.identity.name)} · Version ${version.versionNumber}</p></header>
          <section class="panel"><p>New programme runs can use this version. Existing runs and their submissions keep their original version.</p>
          <a href="${base}">Back to application editing</a></section>`, "Application changes published")
        : json(201, { definitionId: version.definitionId, versionId: version.id, versionNumber: version.versionNumber });
    }
    return errorReply(400, "Choose preview or confirm the exact change you previewed.");
  } catch (error) {
    if (error instanceof NeoTenantIsolationError || error instanceof NeoApplicationLifecycleError && error.code === "forbidden") {
      return errorReply(403, "You do not have permission for this application request.");
    }
    if (error instanceof NeoApplicationLifecycleError) {
      if (error.code === "integrity_error") throw error;
      return errorReply(error.code === "not_found" ? 404 : 409, error.message);
    }
    if (error instanceof NeoApplicationEditError || error instanceof NeoApplicationCreationError) {
      return errorReply(error.code === "invalid_request" || error.code === "invalid_input" ? 400 : 409, error.message);
    }
    if (error instanceof NeoFormEditError || error instanceof NeoFormValidationError || error instanceof NeoApplicationDefinitionError) {
      return errorReply(400, error.message);
    }
    if (error instanceof NeoWorkflowError) return errorReply(409, "Check that the approval roles are still available before publishing.");
    throw error;
  }
}

function renderEditor(base: string, { version, versions, historic, editable }: Awaited<ReturnType<typeof loadNeoApplicationEditor>>, copy: NeoWebCopy) {
  const t = webText(copy);
  const { definition } = version;
  return `<header><h1>${t(historic ? "Application version" : "Edit application")}</h1>
    <p>${escape(definition.identity.name)} · ${t("Version {number}", { number: copy.number(version.versionNumber) })}</p></header>
    ${historic
    ? `<section class="panel"><a href="${base}">${t("Back to the latest version")}</a>
      <details open><summary>${t("Published definition")}</summary><pre>${escape(JSON.stringify(definition, null, 2))}</pre></details></section>`
    : `<section class="panel">${editable ? `<form action="${base}/preview" method="post">
      <label>${t("Form")}<select name="formKey">${definition.forms.map(({ key, title }) => `<option value="${escape(key)}">${escape(title)}</option>`).join("")}</select></label>
      <label class="application-description">${t("What would you like to change or check?")}<textarea name="request" rows="4" maxlength="500" required></textarea></label>
      <button>${t("Preview request")}</button></form>` : `<p>${t("This application is retired.")}</p>`}</section>`}
    <section class="panel"><h2>${t("Published versions")}</h2><ul>${versions.map(({ id, version_number }) =>
      `<li><a href="${base}?version=${encodeURIComponent(id)}">${t("Version {number}", { number: copy.number(version_number) })}</a></li>`).join("")}</ul></section>`;
}

type Preview = Extract<Awaited<ReturnType<typeof previewNeoApplicationEdit>>, { kind: "preview" }>;
type Report = Extract<Awaited<ReturnType<typeof previewNeoApplicationEdit>>, { kind: "report" }>;
type EditInput = { request: string; formKey: string };

function editFields(edit: EditInput) {
  return `<input type="hidden" name="request" value="${escape(edit.request)}">
    <input type="hidden" name="formKey" value="${escape(edit.formKey)}">`;
}

function renderReview(base: string, edit: EditInput, result: Preview, copy: NeoWebCopy) {
  const t = webText(copy);
  const { summary, affectedPages, migrationPaths, compatibility, publish } = result;
  return `<header><h1>${t("Review application change")}</h1><p>${escape(result.definition.identity.name)}</p></header>
    <section class="panel"><h2>${t("Proposed change")}</h2><p>${t(summary)}</p>
    <p>${t("Published changes apply to future programme runs. Existing runs and submissions keep their original version.")}</p>
    ${migrationPaths.length ? `<p role="status"><strong>${t("This change needs a migration before it can be published.")}</strong></p>` : ""}
    ${compatibility.changes.length ? `<ul>${compatibility.changes.map(({ description, path }) =>
      `<li>${t(description)}${migrationPaths.includes(path) ? ` <code style="overflow-wrap:anywhere">${escape(path)}</code>` : ""}</li>`).join("")}</ul>` : ""}
    ${affectedPages.length ? `<h2>${t("Affected pages")}</h2><ul>${affectedPages.map(({ title }) => `<li>${escape(title)}</li>`).join("")}</ul>` : ""}
    ${publish ? `<form action="${base}/publish" method="post">${editFields(edit)}
      <input type="hidden" name="action" value="${publish.action}"><input type="hidden" name="token" value="${escape(publish.token)}">
      <button>${t("Publish changes")}</button></form>` : ""}
    <p><a href="${base}">${t(publish ? "Cancel" : "Back to application editing")}</a></p></section>`;
}

function renderReport(reportHref: string, { rows, hasMore, offset }: Report, copy: NeoWebCopy) {
  const t = webText(copy);
  const page = (next: number, label: string) => `<p><a href="${reportHref}?offset=${next}">${t(label)}</a></p>`;
  return `<header><h1>${t("Incomplete payments")}</h1></header><section class="panel">
    ${rows.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">${t("Registration")}</th><th scope="col">${t("Programme")}</th><th scope="col">${t("Payment")}</th></tr></thead>
    <tbody>${rows.map(({ id, programme, paymentStatus }) => `<tr><td>${escape(id)}</td><td>${escape(programme)}</td>
    <td>${t(paymentStatus.replaceAll("_", " "))}</td></tr>`).join("")}</tbody></table></div>` : `<p>${t("No registrations with incomplete payments on this page.")}</p>`}
    ${offset ? page(Math.max(0, offset - 100), "Previous results") : ""}
    ${hasMore && offset < 10_000 ? page(offset + 100, "Next results") : ""}
    ${hasMore && offset >= 10_000 ? `<p>${t("The report has more matching registrations than can be displayed here.")}</p>` : ""}
    <p><a href="${reportHref}">${t("Back to incomplete payments")}</a></p></section>`;
}

function json(status: number, body: unknown): WebResponse {
  return { status, contentType: "application/json; charset=utf-8", body: JSON.stringify(body),
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } };
}
