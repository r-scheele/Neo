import { NeoProgrammeRuntimeError } from "../neo-core/programme-runtime";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { createNeoWorkflowEngine } from "../neo-core/workflow-engine";
import { NeoWorkflowError } from "../neo-core/workflow-store";
import type { AppDatabase } from "../shared/db";
import { PlatformDomainConfirmationError } from "../shared/platform/domain-confirmation";
import { englishFallbackAttributes, escapeHtml, neoProgrammeReviewsHref, programmeHtmlResponse, webText, type NeoWebCopy } from "./neo-programme-pages";
import { neoProgrammeFormProof, readNeoProgrammeForm, resolveNeoProgrammeSession } from "./neo-programme-session";
import { readNeoWorkspaceLocale, workspaceWebCopy } from "./neo-public-registration-copy";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import type { WebResponse } from "./web";

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const DECISIONS = { approve: "Approve", request_changes: "Request changes", reject: "Reject" } as const;
const CONFIRM_DECISIONS = { approve: "Confirm approve", request_changes: "Confirm request changes", reject: "Confirm reject" } as const;
const DEFAULT_COPY = workspaceWebCopy();
// These pages cannot deliver a step-up code, so a step that needs one is decided elsewhere.
const STEP_UP_UNAVAILABLE = "This step needs extra verification, which these pages cannot send yet.";
const FRESH_PREVIEW = "This preview is no longer valid. Open a fresh preview.";
type Decision = keyof typeof DECISIONS;
type Engine = ReturnType<typeof createNeoWorkflowEngine>;
type Reviewer = { userId: string; sessionId: string };
type ReviewRequest = { cookie?: string; secret?: string; body?: string; contentType?: string; copyConfig?: string };

/**
 * Organiser review pages: queue, approval card, decision preview and confirmation.
 * The workflow engine authorises every read and decision; this layer adds CSRF and rendering.
 */
export async function neoProgrammeReviewResponse(
  db: AppDatabase, method: string, parts: string[], search: URLSearchParams, request: ReviewRequest,
  engine: Engine = createNeoWorkflowEngine(db),
): Promise<WebResponse> {
  // parts: [seller|workspace, "reviews", workspaceId, instanceId, taskId?, "preview" | "confirm"?]
  const [area, , workspaceId, instanceId, taskId, step] = parts;
  if (!workspaceId || !instanceId || !ID.test(workspaceId) || !ID.test(instanceId)
    || (taskId !== undefined && !ID.test(taskId)) || parts.length > 6
    || (step !== undefined && step !== "preview" && step !== "confirm")) return unavailable();
  if (!request.secret) return reviewMessage(503, "Reviews are unavailable until the server session secret is configured");
  const seller = area === "seller";
  const session = await resolveNeoProgrammeSession(db, seller, request.cookie, request.secret);
  if (!session) return reviewMessage(401, "Sign in to review applications");
  const reviewer = { userId: session.actorUserId, sessionId: session.sessionId };
  const queuePath = neoProgrammeReviewsHref(seller ? "seller" : "workspace", workspaceId, instanceId);
  const taskPath = taskId ? `${queuePath}/${encodeURIComponent(taskId)}` : queuePath;
  const loadCopy = async () => workspaceWebCopy(request.copyConfig, await readNeoWorkspaceLocale(db, workspaceId) ?? undefined);
  let copy = DEFAULT_COPY;
  try {
    if (!taskId) {
      if (method !== "GET") return reviewMessage(405, "This page is read-only");
      return await queuePage(engine, reviewer, { workspaceId, instanceId }, queuePath, search, loadCopy);
    }
    const ref = { workspaceId, taskId };
    const proof = neoProgrammeFormProof(request.secret, ["neo-review", workspaceId, taskId, session.sessionId]);
    if (step && method !== "POST") return reviewMessage(405, "Submit this step from the review page");
    if (!step && method !== "GET") return reviewMessage(405, "Choose a decision first");
    let form: URLSearchParams | undefined;
    if (step) {
      const read = readNeoProgrammeForm(request, proof);
      if ("error" in read) {
        return read.error === "invalid"
          ? reviewMessage(400, "Invalid review request", DEFAULT_COPY, taskPath)
          : reviewMessage(403, "Refresh the review page and try again", DEFAULT_COPY, taskPath);
      }
      form = read.form;
    }
    // The task must belong to the programme in the path, for reads and decisions alike.
    const card = await engine.getApprovalCard(reviewer, ref);
    if (card.instanceId !== instanceId) return unavailable();
    copy = await loadCopy();
    if (!form) return cardPage(card, taskPath, maskNeoWebCsrf(proof), queuePath, copy);
    if (step === "preview") {
      const decision = form.get("decision");
      if (decision !== "approve" && decision !== "request_changes" && decision !== "reject") {
        return reviewMessage(400, "Choose a decision", copy, taskPath);
      }
      // Reasons are single-line in the engine; fold pasted line breaks into spaces.
      const reason = (form.get("reason") ?? "").replace(/\s+/g, " ").trim();
      const preview = await engine.previewDecision(reviewer, { ...ref, decision, ...(reason ? { reason } : {}) });
      return previewPage(decision, reason, preview, taskPath, maskNeoWebCsrf(proof), copy);
    }
    const result = await engine.confirmDecision(reviewer, {
      ...ref, confirmationId: form.get("confirmation") ?? "", token: form.get("token") ?? "",
    });
    const t = webText(copy);
    return reviewHtml(200, `<header><h1>${t("Decision recorded")}</h1></header><section class="panel">
      <dl class="metrics"><div><dt>${t("Application")}</dt><dd>${t(label(result.submissionStatus))}</dd></div>
      <div><dt>${t("Review")}</dt><dd>${t(label(result.runStatus))}</dd></div></dl>
      <p><a href="${escapeHtml(queuePath)}">${t("Back to the review queue")}</a></p></section>`, copy, "Decision recorded");
  } catch (error) {
    return failure(error, taskPath, copy);
  }
}

async function queuePage(
  engine: Engine, reviewer: Reviewer, scope: { workspaceId: string; instanceId: string }, path: string, search: URLSearchParams,
  loadCopy: () => Promise<NeoWebCopy>,
) {
  const stage = search.get("stage") || undefined;
  const offsetText = search.get("offset");
  const offset = offsetText === null ? 0 : Number(offsetText);
  if ((stage !== undefined && stage !== "submitted" && stage !== "under_review")
    || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) {
    return reviewMessage(400, "Invalid review filter or page");
  }
  const pageSize = 25;
  // One extra row shows whether another page exists without a count query.
  const tasks = await engine.listReviewQueue(reviewer, { ...scope, limit: pageSize + 1, offset, ...(stage ? { stageKind: stage } : {}) });
  const copy = await loadCopy();
  const t = webText(copy);
  const rows = tasks.slice(0, pageSize).map((task) => `<tr><td class="applicant-reference">${escapeHtml(task.submissionId)}</td>
    <td>${escapeHtml(label(task.step ?? ""))}</td><td>${task.dueAt ? `<time datetime="${escapeHtml(task.dueAt)}">${escapeHtml(copy.date(task.dueAt))}</time>` : t("No deadline")}</td>
    <td><a href="${escapeHtml(`${path}/${encodeURIComponent(task.taskId)}`)}">${t("Review")}</a></td></tr>`).join("");
  const next = tasks.length > pageSize
    ? `<nav aria-label="${escapeHtml(copy.web("Review pages"))}"><a href="${escapeHtml(`${path}?${new URLSearchParams({ ...(stage ? { stage } : {}), offset: String(offset + pageSize) })}`)}">${t("Next page")}</a></nav>`
    : "";
  const stages = [["", "All stages"], ["submitted", "Submitted"], ["under_review", "Under review"]] as const;
  return reviewHtml(200, `<header><h1>${t("Applications to review")}</h1></header><section class="panel">
    <form action="${escapeHtml(path)}" method="get"><label>${t("Stage")}
      <select name="stage">${stages.map(([value, label]) => {
        const message = copy.localized(`web.${label}`, label);
        return `<option value="${value}"${value === stage ? " selected" : ""}${englishFallbackAttributes(message)}>${escapeHtml(message.value)}</option>`;
      }).join("")}</select></label><button>${t("Apply filter")}</button></form>
    ${rows ? `<div class="table-wrap"><table><thead><tr><th scope="col">${t("Application")}</th><th scope="col">${t("Step")}</th>
      <th scope="col">${t("Due")}</th><th scope="col">${t("Action")}</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p>${t("No applications are waiting for your review on this page.")}</p>`}${next}</section>`, copy);
}

function cardPage(card: Awaited<ReturnType<Engine["getApprovalCard"]>>, path: string, csrf: string, queuePath: string, copy: NeoWebCopy) {
  const t = webText(copy);
  const pending = card.state === "pending" && card.runStatus === "pending";
  const choices = (Object.keys(DECISIONS) as Decision[]).map((decision, index) =>
    `<label><input type="radio" name="decision" value="${decision}"${index === 0 ? " required" : ""}> ${t(DECISIONS[decision])}</label>`).join("");
  const decide = !pending ? `<section class="panel"><p>${t("This review is no longer open for decisions.")}</p></section>`
    : card.stepUpRequired ? `<section class="panel"><p>${t(STEP_UP_UNAVAILABLE)}</p></section>`
      : `<section class="panel"><h2>${t("Decision")}</h2>
    <form action="${escapeHtml(`${path}/preview`)}" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <fieldset><legend>${t("Choose a decision")}</legend>${choices}</fieldset>
      <label>${t("Reason")} <small>${t("Required to reject or request changes. The applicant may see it.")}</small>
        <input type="text" name="reason" maxlength="1000"></label>
      <button>${t("Preview decision")}</button></form></section>`;
  const approvals = t(card.requiredApprovals === 1 ? "{count} approval required" : "{count} approvals required",
    { count: copy.number(card.requiredApprovals) });
  return programmeHtmlResponse(200, `<header><p><a href="${escapeHtml(queuePath)}">${t("Review queue")}</a></p>
    <h1>${escapeHtml(card.title)}</h1><p>${t("Application {reference}", { reference: card.submissionId })} · ${approvals}</p></header>
    <section class="panel"><h2>${t("Answers")}</h2>${renderNeoReviewAnswers(card.answers, copy)}</section>${decide}`, card.title, copy);
}

function previewPage(
  decision: Decision, reason: string, preview: { id: string; token: string; expiresAt: string }, path: string, csrf: string, copy: NeoWebCopy,
) {
  const t = webText(copy);
  return reviewHtml(200, `<header><h1>${t("Confirm decision")}</h1></header><section class="panel">
    <dl><div><dt>${t("Decision")}</dt><dd>${t(DECISIONS[decision])}</dd></div>${reason ? `<div><dt>${t("Reason")}</dt><dd>${escapeHtml(reason)}</dd></div>` : ""}
    <div><dt>${t("Confirm before")}</dt><dd><time datetime="${escapeHtml(preview.expiresAt)}">${escapeHtml(copy.date(preview.expiresAt))}</time></dd></div></dl>
    <form action="${escapeHtml(`${path}/confirm`)}" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <input type="hidden" name="confirmation" value="${escapeHtml(preview.id)}"><input type="hidden" name="token" value="${escapeHtml(preview.token)}">
      <button>${t(CONFIRM_DECISIONS[decision])}</button></form>
    <p><a href="${escapeHtml(path)}">${t("Change the decision")}</a></p></section>`, copy, "Confirm decision");
}

/** Renders submitted answers; repeatable sections arrive together under $form_rows. */
export function renderNeoReviewAnswers(answers: Record<string, unknown>, copy = DEFAULT_COPY): string {
  const t = webText(copy);
  const sections = Object.entries(answers).map(([key, value]) => {
    if (key === "$form_rows" && value && typeof value === "object" && !Array.isArray(value)) {
      return renderNeoReviewAnswers(value as Record<string, unknown>, copy);
    }
    if (Array.isArray(value) && value.some(isRow)) {
      const rows = value.filter(isRow);
      const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      return `<h3>${escapeHtml(label(key))} · ${copy.number(rows.length)}</h3><div class="table-wrap"><table>
        <thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(label(header))}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((row) => `<tr>${headers.map((header) => `<td>${display(row[header], t)}</td>`).join("")}</tr>`).join("")}</tbody>
        </table></div>`;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return `<h3>${escapeHtml(label(key))}</h3><dl>${Object.entries(value).map(([field, item]) =>
        `<div><dt>${escapeHtml(label(field))}</dt><dd>${display(item, t)}</dd></div>`).join("")}</dl>`;
    }
    return `<dl><div><dt>${escapeHtml(label(key))}</dt><dd>${display(value, t)}</dd></div></dl>`;
  }).join("");
  return sections || `<p>${t("No answers were submitted.")}</p>`;
}

function isRow(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function display(value: unknown, t: ReturnType<typeof webText>): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return t(value ? "Yes" : "No");
  // Multi-select and similar answers are lists of plain values.
  if (Array.isArray(value)) return value.length ? value.map((item) => display(item, t)).join(", ") : "—";
  return escapeHtml(typeof value === "object" ? JSON.stringify(value) : String(value));
}

function label(key: string): string {
  const words = key.replaceAll("_", " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : words;
}

function reviewHtml(status: number, body: string, copy: NeoWebCopy, title = "Reviews") {
  return programmeHtmlResponse(status, body, copy.localized(`web.${title}`, title), copy);
}

function backLink(path: string, t: ReturnType<typeof webText>) {
  return `<p><a href="${escapeHtml(path)}">${t("Back")}</a></p>`;
}

function reviewMessage(status: number, message: string, copy = DEFAULT_COPY, backPath?: string) {
  const t = webText(copy);
  return reviewHtml(status, `<h1>${t(message)}</h1>${backPath ? backLink(backPath, t) : ""}`, copy);
}

function unavailable() {
  return reviewMessage(404, "Review unavailable");
}

function refused(status: number, message: string, backPath: string, copy: NeoWebCopy) {
  const t = webText(copy);
  return reviewHtml(status, `<h1>${t("Decision not recorded")}</h1><p role="alert">${t(message)}</p>${backLink(backPath, t)}`, copy);
}

function failure(error: unknown, backPath: string, copy: NeoWebCopy): WebResponse {
  if (error instanceof NeoWorkflowError) {
    if (error.code === "not_found" || error.code === "forbidden") return unavailable();
    if (error.code === "integrity_error") throw error;
    if (error.code === "invalid_input") return refused(400, error.message, backPath, copy);
    if (error.code === "step_up_required") return refused(403, STEP_UP_UNAVAILABLE, backPath, copy);
    if (error.code === "expired") return refused(409, "This review or preview has expired. Open a fresh preview.", backPath, copy);
    return refused(409, "This application changed. Open a fresh preview.", backPath, copy);
  }
  // Confirmation store: unknown or mismatched confirmations look like a missing page; stale ones need a new preview.
  if (error instanceof PlatformDomainConfirmationError) {
    if (error.code === "not_found" || error.code === "invalid_token" || error.code === "binding_mismatch") return unavailable();
    if (error.code === "expired" || error.code === "not_open") return refused(409, FRESH_PREVIEW, backPath, copy);
    throw error;
  }
  // Approval prerequisites (verified payment, accepted documents, capacity) are enforced by the runtime.
  if (error instanceof NeoProgrammeRuntimeError && (error.code === "invalid_transition" || error.code === "conflict")) {
    return refused(409, error.message, backPath, copy);
  }
  if (error instanceof NeoTenantIsolationError) return unavailable();
  throw error;
}
