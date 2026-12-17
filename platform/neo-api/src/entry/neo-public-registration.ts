import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { NeoFieldDefinition } from "../neo-core/application-definition";
import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import {
  createPublicNeoFormDraft, NeoFormDraftError, readNeoPublicRegistrationForm, readNeoPublicRegistrationStatus,
  recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft,
} from "../neo-core/form-drafts";
import { NeoFormValidationError } from "../neo-core/form-validation";
import { NeoProgrammeRuntimeError, type NeoProgrammeSubmissionStatus } from "../neo-core/programme-runtime";
import { NeoProgrammePaymentError, readPublicNeoProgrammePayments, startPublicNeoProgrammeSandboxCheckout } from "../neo-core/programme-payment-intents";
import { publicCheckoutProof, renderPublicProgrammePayments } from "./neo-public-payment";
import type { PaymentProvider } from "../shared/payments";
import { NeoPublicAccessError } from "../neo-core/public-access";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import type { WebResponse } from "./web";

type Draft = Awaited<ReturnType<typeof recoverNeoFormDraft>>;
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
  request: { body: string; contentType?: string; cookie?: string; programmeSandboxPayments?: PaymentProvider },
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
  const form = new URLSearchParams(request.body);
  function verifiedWrite(path: string, credential: string) {
    if (request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return false;
    const supplied = form.get("csrf");
    return Boolean(supplied && TOKEN.test(supplied) && timingSafeEqual(Buffer.from(supplied, "base64url"), stamp(path, credential)));
  }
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
    if (operation === "resume" && parts.length === 6 && method === "GET") {
      const formToken = query.get("form");
      const statusToken = query.get("status") ?? "";
      if (!TOKEN.test(statusToken)) return unavailable();
      const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
      const draft = await editableDraft(formToken, status.status);
      return redirect(path, `${draft ? formToken : "-"}.${statusToken}`);
    }
    const checkoutPath = `${path}/checkout`;
    const isCheckout = operation === "checkout" && parts.length === 6 && method === "POST";
    if (parts.length !== 5 && !isCheckout) return unavailable();
    const credential = credentialFor(path) ?? "";
    const [formToken, statusToken, extra] = credential.split(".");
    if (!formToken || !statusToken || extra !== undefined || !TOKEN.test(statusToken) || (formToken !== "-" && !TOKEN.test(formToken))) return unavailable();
    const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
    const publicPayment = { ...scope, token: statusToken };
    if (isCheckout) {
      const provider = request.programmeSandboxPayments;
      const ruleKey = form.get("rule") ?? "";
      const instalmentKey = form.get("instalment") ?? "";
      const operationKey = form.get("checkout") ?? "";
      if (!provider || !KEY.test(ruleKey) || (instalmentKey && !KEY.test(instalmentKey))
        || !/^public-checkout-[A-Za-z0-9_-]{43}$/.test(operationKey)
        || !verifiedWrite(checkoutPath, publicCheckoutProof(credential, ruleKey, instalmentKey, operationKey))) return forbidden();
      const result = await startPublicNeoProgrammeSandboxCheckout(db, {
        ...publicPayment, ruleKey, instalmentKey: instalmentKey || undefined, operationKey,
      }, { environment: env.APP_ENV, provider });
      if (!result.checkoutUrl) return redirect(path);
      return page(200, "Sandbox checkout", `<p>This is a test checkout. No real payment is due here.</p>
        <p><a href="${escapeHtml(result.checkoutUrl)}">Open Paystack sandbox</a></p>
        <p><a href="${path}">Back to registration status</a></p>`);
    }
    if (method === "POST") {
      if (formToken === "-" || !verifiedWrite(path, credential)) return forbidden();
      const expectedRevision = Number(form.get("revision"));
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return page(400, "Registration", "<p>Open the latest revision and try again.</p>");
      if (form.get("action") === "submit") {
        await submitPublicNeoFormDraft(db, { ...scope, token: formToken, expectedRevision });
      } else if (form.get("action") === "save" && (status.status === "draft" || status.status === "changes_requested")) {
        const draft = await recoverNeoFormDraft(db, { ...scope, token: formToken });
        await savePublicNeoFormDraft(db, { ...scope, token: formToken, expectedRevision, answers: submittedAnswers(draft, form) });
      } else {
        return forbidden();
      }
      return redirect(path);
    }
    const draft = await editableDraft(formToken, status.status);
    const payments = await readPublicNeoProgrammePayments(db, publicPayment, Boolean(request.programmeSandboxPayments));
    const paymentSection = renderPublicProgrammePayments(payments, checkoutPath, (slot, operationKey) => {
      const instalmentKey = slot.instalmentKey ?? "";
      return csrf(checkoutPath, publicCheckoutProof(credential, slot.ruleKey, instalmentKey, operationKey))
        + hidden("rule", slot.ruleKey) + hidden("instalment", instalmentKey) + hidden("checkout", operationKey);
    }, escapeHtml);
    if (!draft) {
      const label = (payments?.submissionStatus ?? status.status).replaceAll("_", " ");
      return page(200, "Registration status", `<dl><dt>Application</dt><dd>${escapeHtml(label)}</dd>
        <dt>Payment</dt><dd>${escapeHtml((payments?.paymentStatus ?? status.paymentStatus).replaceAll("_", " "))}</dd></dl>${paymentSection}`);
    }
    const guard = csrf(path, credential) + hidden("revision", String(draft.revision));
    return page(200, draft.form.title, renderDraft(draft, path, guard) + paymentSection);
  } catch (error) {
    if (error instanceof NeoProgrammePaymentError) {
      if (error.code === "not_found") return unavailable();
      return page(409, "Sandbox checkout unavailable", "<p>Return to your registration status and check the payment details before trying again.</p>");
    }
    if (error instanceof NeoFormValidationError) return page(400, "Check your answers", `<p role="alert">${escapeHtml(error.message)}</p>`);
    if (error instanceof NeoFormDraftError && error.code === "conflict") {
      return page(409, "Draft changed", "<p role=\"alert\">Open the latest draft and try again.</p>");
    }
    if (error instanceof NeoFormDraftError || error instanceof NeoPublicAccessError
      || error instanceof NeoApplicationLifecycleError || error instanceof NeoProgrammeRuntimeError) return unavailable();
    throw error;
  }
}

function submittedAnswers(draft: Draft, form: URLSearchParams) {
  return Object.fromEntries(draft.form.sections.map((section) => {
    const previous = draft.answers[section.key];
    const rowCount = section.repeatable?.max ?? 1;
    const rows: Record<string, unknown>[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      const row = Object.fromEntries(section.fields.flatMap((field) => {
        if (field.calculateSumOf) return [];
        if (field.type === "file_upload") {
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

function renderDraft(draft: Draft, path: string, guard: string) {
  const sections = [...draft.form.sections].sort((left, right) => left.step - right.step);
  const description = draft.form.description ? `<p>${escapeHtml(draft.form.description)}</p>` : "";
  const fields = sections.map((section) => {
    const current = draft.answers[section.key];
    const rows = Array.isArray(current) ? current : current ? [current] : [];
    const count = section.repeatable ? Math.min(section.repeatable.max, Math.max(section.repeatable.min, rows.length + 1)) : 1;
    return `<fieldset><legend>${escapeHtml(section.title ?? section.key)}</legend>
      ${Array.from({ length: count }, (_, index) => `<div class="row">
        ${section.repeatable ? `<h3>Entry ${index + 1}</h3>` : ""}
        ${section.fields.map((field) => renderField(field, fieldName(section.key, index, field.key), rows[index]?.[field.key])).join("")}
      </div>`).join("")}</fieldset>`;
  }).join("");
  return `${description}<form method="post" action="${path}">${guard}${hidden("action", "save")}${fields}<button>Save draft</button></form>
    <form method="post" action="${path}">${guard}${hidden("action", "submit")}<button>Submit saved draft</button></form>`;
}

function renderField(field: NeoFieldDefinition, name: string, value: unknown): string {
  const label = escapeHtml(field.label);
  if (field.calculateSumOf) return `<p>${label} <small>Calculated from your answers</small></p>`;
  if (field.type === "file_upload") return `<p>${label} <small>${value ? "Upload saved" : "No upload saved"}</small></p>`;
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

function unavailable() { return page(404, "Registration unavailable", "<p>Check the link or request a new one.</p>"); }
function forbidden() { return page(403, "Registration action unavailable", "<p>Refresh your registration page and try again.</p>"); }
function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
