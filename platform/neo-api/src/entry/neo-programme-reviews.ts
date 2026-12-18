import { NeoProgrammeRuntimeError } from "../neo-core/programme-runtime";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import { createNeoWorkflowEngine } from "../neo-core/workflow-engine";
import { NeoWorkflowError } from "../neo-core/workflow-store";
import type { AppDatabase } from "../shared/db";
import { PlatformDomainConfirmationError } from "../shared/platform/domain-confirmation";
import { escapeHtml, neoProgrammeReviewsHref, programmeHtmlResponse } from "./neo-programme-pages";
import { neoProgrammeFormToken, readNeoProgrammeForm, resolveNeoProgrammeSession } from "./neo-programme-session";
import type { WebResponse } from "./web";

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const DECISIONS = { approve: "Approve", request_changes: "Request changes", reject: "Reject" } as const;
// These pages cannot deliver a step-up code, so a step that needs one is decided elsewhere.
const STEP_UP_UNAVAILABLE = "This step needs extra verification, which these pages cannot send yet.";
const FRESH_PREVIEW = "This preview is no longer valid. Open a fresh preview.";
type Decision = keyof typeof DECISIONS;
type Engine = ReturnType<typeof createNeoWorkflowEngine>;
type Reviewer = { userId: string; sessionId: string };
type ReviewRequest = { cookie?: string; secret?: string; body?: string; contentType?: string };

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
  if (!request.secret) return programmeHtmlResponse(503, "<h1>Reviews are unavailable until the server session secret is configured</h1>", "Reviews");
  const seller = area === "seller";
  const session = await resolveNeoProgrammeSession(db, seller, request.cookie, request.secret);
  if (!session) return programmeHtmlResponse(401, "<h1>Sign in to review applications</h1>", "Reviews");
  const reviewer = { userId: session.actorUserId, sessionId: session.sessionId };
  const queuePath = neoProgrammeReviewsHref(seller ? "seller" : "workspace", workspaceId, instanceId);
  const taskPath = taskId ? `${queuePath}/${encodeURIComponent(taskId)}` : queuePath;
  try {
    if (!taskId) {
      if (method !== "GET") return programmeHtmlResponse(405, "<h1>This page is read-only</h1>", "Reviews");
      return await queuePage(engine, reviewer, { workspaceId, instanceId }, queuePath, search);
    }
    const ref = { workspaceId, taskId };
    const csrf = neoProgrammeFormToken(request.secret, ["neo-review", workspaceId, taskId, session.sessionId]);
    if (step && method !== "POST") return programmeHtmlResponse(405, "<h1>Submit this step from the review page</h1>", "Reviews");
    if (!step && method !== "GET") return programmeHtmlResponse(405, "<h1>Choose a decision first</h1>", "Reviews");
    let form: URLSearchParams | undefined;
    if (step) {
      const read = readNeoProgrammeForm(request, csrf);
      if ("error" in read) {
        return read.error === "invalid"
          ? programmeHtmlResponse(400, `<h1>Invalid review request</h1>${backLink(taskPath)}`, "Reviews")
          : programmeHtmlResponse(403, `<h1>Refresh the review page and try again</h1>${backLink(taskPath)}`, "Reviews");
      }
      form = read.form;
    }
    // The task must belong to the programme in the path, for reads and decisions alike.
    const card = await engine.getApprovalCard(reviewer, ref);
    if (card.instanceId !== instanceId) return unavailable();
    if (!form) return cardPage(card, taskPath, csrf, queuePath);
    if (step === "preview") {
      const decision = form.get("decision");
      if (decision !== "approve" && decision !== "request_changes" && decision !== "reject") {
        return programmeHtmlResponse(400, `<h1>Choose a decision</h1>${backLink(taskPath)}`, "Reviews");
      }
      // Reasons are single-line in the engine; fold pasted line breaks into spaces.
      const reason = (form.get("reason") ?? "").replace(/\s+/g, " ").trim();
      const preview = await engine.previewDecision(reviewer, { ...ref, decision, ...(reason ? { reason } : {}) });
      return previewPage(decision, reason, preview, taskPath, csrf);
    }
    const result = await engine.confirmDecision(reviewer, {
      ...ref, confirmationId: form.get("confirmation") ?? "", token: form.get("token") ?? "",
    });
    return programmeHtmlResponse(200, `<header><h1>Decision recorded</h1></header><section class="panel">
      <dl class="metrics"><div><dt>Application</dt><dd>${escapeHtml(label(result.submissionStatus))}</dd></div>
      <div><dt>Review</dt><dd>${escapeHtml(label(result.runStatus))}</dd></div></dl>
      <p><a href="${escapeHtml(queuePath)}">Back to the review queue</a></p></section>`, "Decision recorded");
  } catch (error) {
    return failure(error, taskPath);
  }
}

async function queuePage(
  engine: Engine, reviewer: Reviewer, scope: { workspaceId: string; instanceId: string }, path: string, search: URLSearchParams,
) {
  const stage = search.get("stage") || undefined;
  const offsetText = search.get("offset");
  const offset = offsetText === null ? 0 : Number(offsetText);
  if ((stage !== undefined && stage !== "submitted" && stage !== "under_review")
    || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) {
    return programmeHtmlResponse(400, "<h1>Invalid review filter or page</h1>", "Reviews");
  }
  const pageSize = 25;
  // One extra row shows whether another page exists without a count query.
  const tasks = await engine.listReviewQueue(reviewer, { ...scope, limit: pageSize + 1, offset, ...(stage ? { stageKind: stage } : {}) });
  const rows = tasks.slice(0, pageSize).map((task) => `<tr><td class="applicant-reference">${escapeHtml(task.submissionId)}</td>
    <td>${escapeHtml(label(task.step ?? ""))}</td><td>${task.dueAt ? `<time datetime="${escapeHtml(task.dueAt)}">${escapeHtml(task.dueAt)}</time>` : "No deadline"}</td>
    <td><a href="${escapeHtml(`${path}/${encodeURIComponent(task.taskId)}`)}">Review</a></td></tr>`).join("");
  const next = tasks.length > pageSize
    ? `<nav aria-label="Review pages"><a href="${escapeHtml(`${path}?${new URLSearchParams({ ...(stage ? { stage } : {}), offset: String(offset + pageSize) })}`)}">Next page</a></nav>`
    : "";
  return programmeHtmlResponse(200, `<header><h1>Applications to review</h1></header><section class="panel">
    <form action="${escapeHtml(path)}" method="get"><label>Stage
      <select name="stage"><option value="">All stages</option>
        <option value="submitted"${stage === "submitted" ? " selected" : ""}>Submitted</option>
        <option value="under_review"${stage === "under_review" ? " selected" : ""}>Under review</option>
      </select></label><button>Apply filter</button></form>
    ${rows ? `<div class="table-wrap"><table><thead><tr><th scope="col">Application</th><th scope="col">Step</th>
      <th scope="col">Due</th><th scope="col">Action</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : "<p>No applications are waiting for your review on this page.</p>"}${next}</section>`, "Reviews");
}

function cardPage(card: Awaited<ReturnType<Engine["getApprovalCard"]>>, path: string, csrf: string, queuePath: string) {
  const pending = card.state === "pending" && card.runStatus === "pending";
  const choices = (Object.keys(DECISIONS) as Decision[]).map((decision, index) =>
    `<label><input type="radio" name="decision" value="${decision}"${index === 0 ? " required" : ""}> ${DECISIONS[decision]}</label>`).join("");
  const decide = !pending ? `<section class="panel"><p>This review is no longer open for decisions.</p></section>`
    : card.stepUpRequired ? `<section class="panel"><p>${STEP_UP_UNAVAILABLE}</p></section>`
      : `<section class="panel"><h2>Decision</h2>
    <form action="${escapeHtml(`${path}/preview`)}" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <fieldset><legend>Choose a decision</legend>${choices}</fieldset>
      <label>Reason <small>Required to reject or request changes. The applicant may see it.</small>
        <input type="text" name="reason" maxlength="1000"></label>
      <button>Preview decision</button></form></section>`;
  const approvals = `${card.requiredApprovals} approval${card.requiredApprovals === 1 ? "" : "s"} required`;
  return programmeHtmlResponse(200, `<header><p><a href="${escapeHtml(queuePath)}">Review queue</a></p>
    <h1>${escapeHtml(card.title)}</h1><p>Application ${escapeHtml(card.submissionId)} · ${approvals}</p></header>
    <section class="panel"><h2>Answers</h2>${renderNeoReviewAnswers(card.answers)}</section>${decide}`, card.title);
}

function previewPage(
  decision: Decision, reason: string, preview: { id: string; token: string; expiresAt: string }, path: string, csrf: string,
) {
  return programmeHtmlResponse(200, `<header><h1>Confirm decision</h1></header><section class="panel">
    <dl><div><dt>Decision</dt><dd>${DECISIONS[decision]}</dd></div>${reason ? `<div><dt>Reason</dt><dd>${escapeHtml(reason)}</dd></div>` : ""}
    <div><dt>Confirm before</dt><dd><time datetime="${escapeHtml(preview.expiresAt)}">${escapeHtml(preview.expiresAt)}</time></dd></div></dl>
    <form action="${escapeHtml(`${path}/confirm`)}" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <input type="hidden" name="confirmation" value="${escapeHtml(preview.id)}"><input type="hidden" name="token" value="${escapeHtml(preview.token)}">
      <button>Confirm ${DECISIONS[decision].toLowerCase()}</button></form>
    <p><a href="${escapeHtml(path)}">Change the decision</a></p></section>`, "Confirm decision");
}

/** Renders submitted answers; repeatable sections arrive together under $form_rows. */
export function renderNeoReviewAnswers(answers: Record<string, unknown>): string {
  const sections = Object.entries(answers).map(([key, value]) => {
    if (key === "$form_rows" && value && typeof value === "object" && !Array.isArray(value)) {
      return renderNeoReviewAnswers(value as Record<string, unknown>);
    }
    if (Array.isArray(value) && value.some(isRow)) {
      const rows = value.filter(isRow);
      const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      return `<h3>${escapeHtml(label(key))} · ${rows.length}</h3><div class="table-wrap"><table>
        <thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(label(header))}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((row) => `<tr>${headers.map((header) => `<td>${escapeHtml(display(row[header]))}</td>`).join("")}</tr>`).join("")}</tbody>
        </table></div>`;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return `<h3>${escapeHtml(label(key))}</h3><dl>${Object.entries(value).map(([field, item]) =>
        `<div><dt>${escapeHtml(label(field))}</dt><dd>${escapeHtml(display(item))}</dd></div>`).join("")}</dl>`;
    }
    return `<dl><div><dt>${escapeHtml(label(key))}</dt><dd>${escapeHtml(display(value))}</dd></div></dl>`;
  }).join("");
  return sections || "<p>No answers were submitted.</p>";
}

function isRow(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function display(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  // Multi-select and similar answers are lists of plain values.
  if (Array.isArray(value)) return value.length ? value.map(display).join(", ") : "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function label(key: string): string {
  const words = key.replaceAll("_", " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : words;
}

function backLink(path: string) {
  return `<p><a href="${escapeHtml(path)}">Back</a></p>`;
}

function unavailable() {
  return programmeHtmlResponse(404, "<h1>Review unavailable</h1>", "Reviews");
}

function refused(status: number, message: string, backPath: string) {
  return programmeHtmlResponse(status, `<h1>Decision not recorded</h1><p role="alert">${escapeHtml(message)}</p>${backLink(backPath)}`, "Reviews");
}

function failure(error: unknown, backPath: string): WebResponse {
  if (error instanceof NeoWorkflowError) {
    if (error.code === "not_found" || error.code === "forbidden") return unavailable();
    if (error.code === "integrity_error") throw error;
    if (error.code === "invalid_input") return refused(400, error.message, backPath);
    if (error.code === "step_up_required") return refused(403, STEP_UP_UNAVAILABLE, backPath);
    if (error.code === "expired") return refused(409, "This review or preview has expired. Open a fresh preview.", backPath);
    return refused(409, "This application changed. Open a fresh preview.", backPath);
  }
  // Confirmation store: unknown or mismatched confirmations look like a missing page; stale ones need a new preview.
  if (error instanceof PlatformDomainConfirmationError) {
    if (error.code === "not_found" || error.code === "invalid_token" || error.code === "binding_mismatch") return unavailable();
    if (error.code === "expired" || error.code === "not_open") return refused(409, FRESH_PREVIEW, backPath);
    throw error;
  }
  // Approval prerequisites (verified payment, accepted documents, capacity) are enforced by the runtime.
  if (error instanceof NeoProgrammeRuntimeError && (error.code === "invalid_transition" || error.code === "conflict")) {
    return refused(409, error.message, backPath);
  }
  if (error instanceof NeoTenantIsolationError) return unavailable();
  throw error;
}
