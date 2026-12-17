import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { NeoFieldDefinition } from "../neo-core/application-definition";
import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import {
  createPublicNeoFormDraft, NeoFormDraftError, readNeoPublicRegistrationForm, readNeoPublicRegistrationStatus,
  recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft, uploadPublicNeoFormDocument,
} from "../neo-core/form-drafts";
import { getNeoRegistrationDocuments, NeoDocumentCollectionError, type NeoDocumentInspection } from "../neo-core/document-collection";
import { NeoFormValidationError } from "../neo-core/form-validation";
import { NeoProgrammeRuntimeError, type NeoProgrammeSubmissionStatus } from "../neo-core/programme-runtime";
import { NeoPublicAccessError } from "../neo-core/public-access";
import { NeoBillingEntitlementError } from "../neo-core/workspace-billing";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import type { UploadStorage } from "../shared/uploads";
import type { WebResponse } from "./web";

import { enqueueNeoRegistrationConfirmation, exchangeNeoWhatsAppRegistration } from "../../../../whatsapp/neo-registration/src/registration";

type Draft = Awaited<ReturnType<typeof recoverNeoFormDraft>>;
type Documents = NonNullable<Awaited<ReturnType<typeof getNeoRegistrationDocuments>>>;
const MAX_BROWSER_DOCUMENT_BYTES = 5_000_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = /^[a-z][a-z0-9_-]{0,63}$/;
const HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

export function isNeoPublicRegistrationPath(pathname: string): boolean {
  return pathname.startsWith("/register/");
}

export async function neoPublicRegistrationResponse(
  db: AppDatabase, env: RuntimeEnv, method: "GET" | "POST", parts: string[], query: URLSearchParams,
  request: { body?: string | Buffer; contentType?: string; cookie?: string; storage?: UploadStorage; inspect?: NeoDocumentInspection },
): Promise<WebResponse> {
  const [, workspaceId, instanceId, route, submissionId, operation] = parts;
  const secret = env.AUTH_SESSION_SECRET;
  if (!secret || secret.length < 32 || !workspaceId || !ID.test(workspaceId) || !instanceId || !ID.test(instanceId)) return unavailable();
  const programme = { workspaceId, instanceId };
  const root = `/register/${workspaceId}/${instanceId}`;
  const start = `${root}/start`;
  const secure = env.APP_ENV !== "local" && env.APP_ENV !== "test" ? "; Secure" : "";
  const stamp = (path: string, value: string) => createHmac("sha256", secret).update(JSON.stringify(["neo-portal-csrf", path, value])).digest();
  const nameFor = (path: string) => `neo_portal_${createHash("sha256").update(path).digest("hex").slice(0, 20)}`;
  const credentialFor = (path: string) => {
    const key = nameFor(path);
    return request.cookie?.split(";").map((pair) => pair.trim()).find((pair) => pair.startsWith(`${key}=`))?.slice(key.length + 1);
  };
  const redirect = (path: string, value?: string, maxAge = 600): WebResponse => ({
    status: 303, contentType: "text/plain; charset=utf-8", body: "",
    headers: { ...HEADERS, Location: path, ...(value ? {
      "Set-Cookie": `${nameFor(path)}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
    } : {}) },
  });
  const mediaType = request.contentType?.split(";")[0]?.trim().toLowerCase();
  const form = new URLSearchParams(typeof request.body === "string" ? request.body : undefined);
  function verifiedCsrf(path: string, credential: string, supplied: unknown) {
    return typeof supplied === "string" && TOKEN.test(supplied)
      && timingSafeEqual(Buffer.from(supplied, "base64url"), stamp(path, credential));
  }
  const verifiedWrite = (path: string, credential: string) =>
    mediaType === "application/x-www-form-urlencoded" && verifiedCsrf(path, credential, form.get("csrf"));
  const csrf = (path: string, credential: string) => hidden("csrf", stamp(path, credential).toString("base64url"));

  try {
    if (route === "join" && parts.length === 4 && method === "GET") {
      const token = query.get("token") ?? "";
      const pageKey = query.get("page") ?? "";
      const formKey = query.get("form") ?? "";
      if (!TOKEN.test(token) || !KEY.test(pageKey) || !KEY.test(formKey)) return unavailable();
      await readNeoPublicRegistrationForm(db, { ...programme, token, pageKey, formKey });
      return redirect(start, [token, randomBytes(32).toString("base64url"), pageKey, formKey].join("."));
    }

    if (route === "start" && parts.length === 4) {
      const credential = credentialFor(start) ?? "";
      const [token, operationKey, pageKey, formKey, extra] = credential.split(".");
      if (!token || !operationKey || !pageKey || !formKey || extra !== undefined
        || !TOKEN.test(token) || !TOKEN.test(operationKey) || !KEY.test(pageKey) || !KEY.test(formKey)) return unavailable();
      const scope = { ...programme, token, pageKey, formKey };
      if (method === "GET") {
        const preview = await readNeoPublicRegistrationForm(db, scope);
        return page(200, preview.title, `${preview.description ? `<p>${escapeHtml(preview.description)}</p>` : ""}
          <form method="post" action="${start}">${csrf(start, credential)}<button>Start registration</button></form>`);
      }
      if (!verifiedWrite(start, credential)) return forbidden();
      const draft = await createPublicNeoFormDraft(db, { ...scope, operationKey, secret });
      const path = `${root}/draft/${draft.submissionId}`;
      return redirect(path, `${draft.formToken}.${draft.statusToken}`, Math.max(1, Math.floor((Date.parse(draft.expiresAt) - Date.now()) / 1000)));
    }

    if (route !== "draft" || !submissionId || !ID.test(submissionId)) return unavailable();
    const path = `${root}/draft/${submissionId}`;
    const scope = { ...programme, submissionId };
    async function editableDraft(token: string | null, status: NeoProgrammeSubmissionStatus): Promise<Draft | undefined> {
      if (!token || !TOKEN.test(token) || (status !== "draft" && status !== "changes_requested")) return undefined;
      try {
        return await recoverNeoFormDraft(db, { ...scope, token });
      } catch (error) {
        if ((error instanceof NeoPublicAccessError && error.code === "invalid_token")
          || (error instanceof NeoFormDraftError && error.code === "not_found")) return undefined;
        throw error;
      }
    }
    if (operation === "whatsapp" && parts.length === 6 && method === "GET") {
      const access = await exchangeNeoWhatsAppRegistration(db, scope, query.get("handoff") ?? "", secret);
      if (!access) return unavailable();
      const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: access.statusToken });
      const draft = await editableDraft(access.formToken, status.status);
      return redirect(path, `${draft ? access.formToken : "-"}.${access.statusToken}`);
    }
    if (operation === "resume" && parts.length === 6 && method === "GET") {
      const formToken = query.get("form");
      const statusToken = query.get("status") ?? "";
      if (!TOKEN.test(statusToken)) return unavailable();
      const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
      const draft = await editableDraft(formToken, status.status);
      return redirect(path, `${draft ? formToken : "-"}.${statusToken}`);
    }
    const uploadPath = `${path}/upload`;
    const isUpload = operation === "upload" && parts.length === 6 && method === "POST";
    if (parts.length !== 5 && !isUpload) return unavailable();
    const credential = credentialFor(path) ?? "";
    const [formToken, statusToken, extra] = credential.split(".");
    if (!formToken || !statusToken || extra !== undefined || !TOKEN.test(statusToken) || (formToken !== "-" && !TOKEN.test(formToken))) return unavailable();
    const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
    const documentScope = { ...scope, token: statusToken };
    if (isUpload) {
      if (formToken === "-" || status.status !== "draft" && status.status !== "changes_requested") return forbidden();
      if (mediaType !== "multipart/form-data" || !request.contentType || !Buffer.isBuffer(request.body)) return forbidden();
      let upload: FormData;
      try {
        upload = await new Response(new Uint8Array(request.body), { headers: { "Content-Type": request.contentType } }).formData();
      } catch {
        return page(400, "Choose a document", `<p><a href="${path}">Return to registration</a></p>`);
      }
      if (!verifiedCsrf(uploadPath, credential, upload.get("csrf"))) return forbidden();
      const documents = await getNeoRegistrationDocuments(db, documentScope);
      if (!documents?.canUpload) return forbidden();
      const { inspect, storage } = request;
      if (!inspect || !storage) return uploadUnavailable(path);
      const fieldKey = upload.get("field");
      const operationKey = upload.get("uploadOperation");
      const revision = upload.get("currentDocument");
      const files = upload.getAll("document");
      const file = files[0];
      if (typeof fieldKey !== "string" || !KEY.test(fieldKey) || typeof operationKey !== "string" || !ID.test(operationKey)
        || (revision !== null && (typeof revision !== "string" || !ID.test(revision)))
        || files.length !== 1 || !file || typeof file === "string" || file.size === 0 || file.size > MAX_BROWSER_DOCUMENT_BYTES) {
        return page(400, "Choose a supported document", `<p><a href="${path}">Return to registration</a></p>`);
      }
      try {
        await uploadPublicNeoFormDocument(db, {
          ...documentScope, requestId: documents.requestId, formToken, fieldKey, operationKey,
          expectedRevisionId: revision ?? undefined,
          file: { fileName: file.name, contentType: file.type, data: Buffer.from(await file.arrayBuffer()) },
        }, {
          storage,
          async inspect(file) {
            try {
              return await inspect(file);
            } catch {
              throw new NeoDocumentCollectionError("unavailable", "Document inspection is unavailable.");
            }
          },
        });
      } catch (error) {
        if (error instanceof NeoDocumentCollectionError && error.code === "unavailable") return uploadUnavailable(path);
        if (error instanceof NeoDocumentCollectionError && (error.code === "invalid_file" || error.code === "conflict")) {
          return page(error.code === "conflict" ? 409 : 400, "Document upload could not finish",
            `<p role="alert">${escapeHtml(error.message)}</p><p><a href="${path}">Return to registration</a></p>`);
        }
        throw error;
      }
      return redirect(path);
    }
    if (method === "POST") {
      if (formToken === "-" || !verifiedWrite(path, credential)) return forbidden();
      const expectedRevision = Number(form.get("revision"));
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return page(400, "Registration", "<p>Open the latest revision and try again.</p>");
      if (form.get("action") === "submit") {
        await db.transaction(async (tx) => {
          await submitPublicNeoFormDraft(tx, { ...scope, token: formToken, expectedRevision });
          await enqueueNeoRegistrationConfirmation(tx, scope);
        });
      } else if (form.get("action") === "save" && (status.status === "draft" || status.status === "changes_requested")) {
        const draft = await recoverNeoFormDraft(db, { ...scope, token: formToken });
        const documents = await getNeoRegistrationDocuments(db, documentScope);
        await savePublicNeoFormDraft(db, {
          ...scope, token: formToken, expectedRevision, answers: submittedAnswers(draft, form, documents),
        });
      } else {
        return forbidden();
      }
      return redirect(path);
    }
    const draft = await editableDraft(formToken, status.status);
    const documents = await getNeoRegistrationDocuments(db, documentScope);
    if (!draft) {
      const label = status.status.replaceAll("_", " ");
      return page(200, "Registration status", `<dl><dt>Application</dt><dd>${escapeHtml(label)}</dd>
        <dt>Payment</dt><dd>${escapeHtml(status.paymentStatus.replaceAll("_", " "))}</dd></dl>${renderDocuments(documents)}`);
    }
    const guard = csrf(path, credential) + hidden("revision", String(draft.revision));
    const upload = documents?.canUpload && request.inspect && request.storage
      ? { path: uploadPath, guard: csrf(uploadPath, credential), replacementOnly: status.status === "changes_requested" } : undefined;
    const documentSection = renderDocuments(documents, upload, Boolean(documents?.canUpload && !upload));
    if (draft.replacement) {
      const submit = draft.replacement.canResubmit && documents?.canUpload
        ? `<form method="post" action="${path}">${guard}${hidden("action", "submit")}<button>Submit replacement</button></form>` : "";
      return page(200, "Replace requested documents", documentSection + submit);
    }
    return page(200, draft.form.title, renderDraft(draft, path, guard, documentSection));
  } catch (error) {
    if (error instanceof NeoBillingEntitlementError) {
      return page(409, "Registration temporarily unavailable", "<p role=\"alert\">Contact the programme organiser to submit your registration.</p>");
    }
    if (error instanceof NeoFormValidationError) return page(400, "Check your answers", `<p role="alert">${escapeHtml(error.message)}</p>`);
    if (error instanceof NeoFormDraftError && error.code === "conflict") {
      return page(409, "Draft changed", "<p role=\"alert\">Open the latest draft and try again.</p>");
    }
    if (error instanceof NeoFormDraftError || error instanceof NeoPublicAccessError
      || error instanceof NeoApplicationLifecycleError || error instanceof NeoProgrammeRuntimeError || error instanceof NeoDocumentCollectionError) return unavailable();
    throw error;
  }
}

function submittedAnswers(draft: Draft, form: URLSearchParams, documents?: Documents) {
  const byField = new Map(documents?.items.map((item) => [item.fieldKey, item]));
  return Object.fromEntries(draft.form.sections.map((section) => {
    const previous = draft.answers[section.key];
    const rowCount = section.repeatable?.max ?? 1;
    const rows: Record<string, unknown>[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      const row = Object.fromEntries(section.fields.flatMap((field) => {
        if (field.calculateSumOf) return [];
        if (field.type === "file_upload") {
          const item = byField.get(field.key);
          if (item) return item.documentId && (item.status === "awaiting_review" || item.status === "accepted")
            ? [[field.key, item.documentId]] : [];
          const previousRow = Array.isArray(previous) ? previous[index] : index === 0 ? previous : undefined;
          const value = previousRow && typeof previousRow === "object" && Object.hasOwn(previousRow, field.key)
            ? (previousRow as Record<string, unknown>)[field.key] : undefined;
          return typeof value === "string" ? [[field.key, value]] : [];
        }
        const values = form.getAll(fieldName(section.key, index, field.key)).filter((value) => value.trim() !== "");
        if (!values.length) return [];
        const value = field.type === "multi_select" ? values : field.type === "number" ? Number(values[0])
          : field.type === "boolean" ? values[0] === "yes" : values[0];
        return [[field.key, value]];
      }));
      if (Object.keys(row).length > 0) rows.push(row);
    }
    return [section.key, section.repeatable ? rows : rows[0] ?? {}];
  }));
}

const DOCUMENT_STATUS = {
  missing: "Missing", awaiting_review: "Awaiting review", accepted: "Accepted", rejected: "Rejected",
  replacement_requested: "Replacement requested",
};

const DOCUMENT_FORMAT = { "application/pdf": "PDF", "image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WebP" };

function renderDocuments(documents?: Documents, upload?: { path: string; guard: string; replacementOnly: boolean }, temporarilyUnavailable = false) {
  if (!documents?.items.length) return "";
  return `<section aria-labelledby="documents-heading"><h2 id="documents-heading">Documents</h2>
    ${temporarilyUnavailable ? "<p>Document upload is temporarily unavailable.</p>" : ""}
    ${documents.items.map((item) => {
      const label = escapeHtml(item.label);
      const replace = Boolean(item.currentRevisionId);
      const max = Math.min(item.maxFileSizeBytes, MAX_BROWSER_DOCUMENT_BYTES);
      const formats = item.allowedMimeTypes.map((type) => DOCUMENT_FORMAT[type as keyof typeof DOCUMENT_FORMAT] ?? type);
      return `<fieldset><legend>${label}</legend><p>${DOCUMENT_STATUS[item.status]}${item.required ? " · Required" : ""}</p>
        ${upload && (!upload.replacementOnly || item.status === "replacement_requested") ? `<form method="post" action="${upload.path}" enctype="multipart/form-data">
          ${upload.guard}${hidden("field", item.fieldKey)}${hidden("uploadOperation", randomUUID())}
          ${item.currentRevisionId ? hidden("currentDocument", item.currentRevisionId) : ""}
          <label>Choose file for ${label} <small>${escapeHtml(formats.join(", "))} · Up to ${max.toLocaleString("en")} bytes</small>
          <input type="file" name="document" accept="${escapeHtml(item.allowedMimeTypes.join(","))}" required></label>
          <button>${replace ? "Replace document" : "Upload document"}</button></form>` : ""}
        </fieldset>`;
    }).join("")}</section>`;
}

function renderDraft(draft: Draft, path: string, guard: string, documents: string) {
  const sections = draft.form.sections
    .filter(({ fields }) => fields.some(({ type }) => type !== "file_upload"))
    .sort((left, right) => left.step - right.step);
  const description = draft.form.description ? `<p>${escapeHtml(draft.form.description)}</p>` : "";
  const fields = sections.map((section) => {
    const current = draft.answers[section.key];
    const rows = Array.isArray(current) ? current : current ? [current] : [];
    const count = section.repeatable ? Math.min(section.repeatable.max, Math.max(section.repeatable.min, rows.length + 1)) : 1;
    return `<fieldset><legend>${escapeHtml(section.title ?? section.key)}</legend>
      ${Array.from({ length: count }, (_, index) => `<div class="row">
        ${section.repeatable ? `<h3>Entry ${index + 1}</h3>` : ""}
        ${section.fields.filter((field) => field.type !== "file_upload").map((field) => renderField(field, fieldName(section.key, index, field.key), rows[index]?.[field.key])).join("")}
      </div>`).join("")}</fieldset>`;
  }).join("");
  return `${description}<form method="post" action="${path}">${guard}${hidden("action", "save")}${fields}<button>Save draft</button></form>
    ${documents}
    <form method="post" action="${path}">${guard}${hidden("action", "submit")}<button>Submit saved draft</button></form>`;
}

function renderField(field: NeoFieldDefinition, name: string, value: unknown): string {
  const label = escapeHtml(field.label);
  if (field.calculateSumOf) return `<p>${label} <small>Calculated from your answers</small></p>`;
  const attr = `name="${name}"`;
  const text = typeof value === "string" || typeof value === "number" ? escapeHtml(String(value)) : "";
  let input: string;
  if (field.type === "select" || field.type === "multi_select" || field.type === "boolean") {
    const options = field.type === "boolean" ? [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }] : field.options ?? [];
    const selected = Array.isArray(value) ? value : [typeof value === "boolean" ? (value ? "yes" : "no") : value];
    input = `<select ${attr}${field.type === "multi_select" ? " multiple" : ""}><option value="">Choose</option>
      ${options.map((option) => `<option value="${escapeHtml(option.value)}"${selected.includes(option.value) ? " selected" : ""}>${escapeHtml(option.label)}</option>`).join("")}</select>`;
  } else if (field.type === "long_text") {
    input = `<textarea ${attr}>${text}</textarea>`;
  } else {
    const type = field.type === "phone" ? "tel" : ["date", "email", "number"].includes(field.type) ? field.type : "text";
    input = `<input type="${type}" ${attr} value="${text}"${type === "number" ? ' step="any"' : ""}>`;
  }
  return `<label>${label}${field.required ? " <small>Required to submit</small>" : ""}${input}</label>`;
}

function fieldName(section: string, index: number, field: string) {
  return `answer.${section}.${index}.${field}`;
}

function hidden(name: string, value: string) {
  return `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
}

function page(status: number, title: string, content: string): WebResponse {
  return {
    status, contentType: "text/html; charset=utf-8", headers: HEADERS,
    body: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${escapeHtml(title)} · Neo</title><style>
      *{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#182730;font:1rem/1.5 system-ui,sans-serif}
      main{max-width:40rem;margin:auto;padding:clamp(1rem,4vw,2.5rem)}fieldset{margin:0 0 1rem;padding:1rem;border:1px solid #b6c4cc;border-radius:.5rem;background:white}
      legend{font-weight:650}label{display:block;margin:0 0 1rem}input,textarea,select,button{font:inherit}
      input:not([type=hidden]),textarea,select{display:block;width:100%;padding:.5rem;border:1px solid #879aa5;border-radius:.25rem}
      button{margin:0 0 1rem;padding:.6rem 1rem;border:0;border-radius:.25rem;background:#006a62;color:white}
      :focus-visible{outline:3px solid #087a69;outline-offset:3px}dd{text-transform:capitalize}
      </style><main><h1>${escapeHtml(title)}</h1>${content}</main></html>`,
  };
}

function uploadUnavailable(path: string) {
  return page(503, "Document upload unavailable", `<p>Try again later.</p><p><a href="${path}">Return to registration</a></p>`);
}

function unavailable() { return page(404, "Registration unavailable", "<p>Check the link or request a new one.</p>"); }
function forbidden() { return page(403, "Registration action unavailable", "<p>Refresh your registration page and try again.</p>"); }
function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
