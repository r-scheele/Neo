import { NEO_FONT_SANS } from "../shared/typography";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

import type { NeoFieldDefinition } from "../neo-core/application-definition";
import { NeoApplicationLifecycleError } from "../neo-core/application-lifecycle";
import {
  createPublicNeoFormDraft, NeoFormDraftError, readNeoPublicRegistrationForm, readNeoPublicRegistrationStatus,
  recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft, uploadPublicNeoFormDocument,
} from "../neo-core/form-drafts";
import { getNeoRegistrationDocuments, NeoDocumentCollectionError, neoDocumentResubmissionBlockers, type NeoDocumentInspection } from "../neo-core/document-collection";
import { canSubmitNeoDocumentCorrections } from "../neo-core/document-review-state";
import { LEGACY_DOCUMENT_SCAN_REASON, NeoDocumentClearanceError } from "../neo-core/document-clearance";
import { NeoFormValidationError } from "../neo-core/form-validation";
import { NeoProgrammeRuntimeError, type NeoProgrammeSubmissionStatus } from "../neo-core/programme-runtime";
import { NeoProgrammePaymentError, readPublicNeoProgrammePayments, startPublicNeoProgrammeSandboxCheckout } from "../neo-core/programme-payment-intents";
import { publicCheckoutProof, renderPublicProgrammePayments } from "./neo-public-payment";
import type { PaymentProvider } from "../shared/payments";
import { isNeoWhatsAppStatusOnly, NeoPublicAccessError } from "../neo-core/public-access";
import { NeoBillingEntitlementError } from "../neo-core/workspace-billing";
import type { AppDatabase } from "../shared/db";
import { isRemoteDeployedEnv, type RuntimeEnv } from "../shared/env";
import type { UploadStorage } from "../shared/uploads";
import type { WebResponse } from "./web";
import { renderNeoCopyNotice } from "./neo-programme-pages";
import { maskNeoWebCsrf, verifyNeoWebCsrf } from "./neo-web-csrf";
import { interpolateRegistrationCopy, publicRegistrationCopy, readNeoWorkspaceLocale } from "./neo-public-registration-copy";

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
  request: { body?: string | Buffer; contentType?: string; cookie?: string; acceptLanguage?: string; storage?: UploadStorage; inspect?: NeoDocumentInspection; programmeSandboxPayments?: PaymentProvider; linkSubmission?: (scope: { workspaceId: string; submissionId: string }) => void },
): Promise<WebResponse> {
  const [, workspaceId, instanceId, route, submissionId, operation] = parts;
  let copy = publicRegistrationCopy(env.NEO_PUBLIC_REGISTRATION_COPY);
  const t: ReturnType<typeof escapedUi> = (...args) => escapedUi(copy)(...args);
  async function setProgrammeLocale(authorizedWorkspaceId: string) {
    const preference = await readNeoWorkspaceLocale(db, authorizedWorkspaceId);
    copy = publicRegistrationCopy(env.NEO_PUBLIC_REGISTRATION_COPY, preference ?? undefined, request.acceptLanguage, authorizedWorkspaceId);
  }
  const paymentText = (message: ReturnType<Copy["localized"]>, values: Record<string, string> = {}) => {
    const text = interpolateRegistrationCopy(escapeHtml(message.value), values);
    return message.englishFallback ? `<span lang="en" dir="ltr">${text}</span>` : text;
  };
  const paymentUi = (key: Parameters<Copy["ui"]>[0], values?: Record<string, string>) =>
    paymentText(copy.localizedUi(key), values);
  const data = (key: string, fallback: string) => copy.text(`data.${workspaceId}.${instanceId}.${key}`, fallback);
  function validationDetail(error: NeoFormValidationError, formKey?: string) {
    const { reason, template, field, values } = error.detail;
    const labelKey = field?.type === "file_upload" ? documentLabelKey(field.key)
      : field && formKey ? `form.${formKey}.field.${field.key}` : undefined;
    const localizedLabel = labelKey && field
      ? copy.localized(`data.${workspaceId}.${instanceId}.${labelKey}`, field.label) : undefined;
    const message = copy.localized(`validation.${reason}`, template);
    const labelText = escapeHtml(localizedLabel?.value ?? field?.label ?? "");
    const label = message.englishFallback && localizedLabel && !localizedLabel.englishFallback
      ? `<span lang="${escapeHtml(copy.locale)}" dir="${copy.direction}">${labelText}</span>` : labelText;
    const substitutions = Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) =>
      [key, escapeHtml(typeof value === "number" ? copy.number(value) : value)]));
    const text = interpolateRegistrationCopy(escapeHtml(message.value), { ...substitutions, label });
    return message.englishFallback ? `<span lang="en" dir="ltr">${text}</span>` : text;
  }
  const renderPage = (status: number, title: string | ReturnType<Copy["localized"]>, content: string) => page(copy, status, title, content, method === "GET");
  const returnLink = (path: string, label = t("returnToRegistration")) => `<p><a href="${path}">${label}</a></p>`;
  const unavailable = () => renderPage(404, copy.ui("unavailable"), `<p>${t("checkLink")}</p>`);
  const forbidden = () => renderPage(403, copy.ui("forbidden"), `<p>${t("refresh")}</p>`);
  const uploadUnavailable = (path: string) => renderPage(503, copy.ui("uploadUnavailable"),
    `<p>${t("tryLater")}</p>${returnLink(path)}`);
  const secret = env.AUTH_SESSION_SECRET;
  if (!secret || secret.length < 32 || !workspaceId || !ID.test(workspaceId) || !instanceId || !ID.test(instanceId)) return unavailable();
  const programme = { workspaceId, instanceId };
  const root = `/register/${workspaceId}/${instanceId}`;
  const start = `${root}/start`;
  const secure = isRemoteDeployedEnv(env) ? "; Secure" : "";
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
  const verifiedCsrf = (path: string, credential: string, supplied: unknown) =>
    verifyNeoWebCsrf(stamp(path, credential), supplied);
  const verifiedWrite = (path: string, credential: string) =>
    mediaType === "application/x-www-form-urlencoded" && verifiedCsrf(path, credential, form.get("csrf"));
  const csrf = (path: string, credential: string) => hidden("csrf", maskNeoWebCsrf(stamp(path, credential)));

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
        await setProgrammeLocale(workspaceId);
        const formText = (key: string, fallback: string) => data(`form.${formKey}.${key}`, fallback);
        const description = formText("description", preview.description ?? "");
        return renderPage(200, formText("title", preview.title), `${description ? `<p>${escapeHtml(description)}</p>` : ""}
          <form method="post" action="${start}">${csrf(start, credential)}<button>${t("start")}</button></form>`);
      }
      if (!verifiedWrite(start, credential)) return forbidden();
      const draft = await createPublicNeoFormDraft(db, { ...scope, operationKey, secret });
      request.linkSubmission?.({ workspaceId, submissionId: draft.submissionId });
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
      const handoff = query.get("handoff") ?? "";
      const access = await exchangeNeoWhatsAppRegistration(db, scope, handoff, secret);
      if (!access) return unavailable();
      const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: access.statusToken });
      request.linkSubmission?.(scope);
      // Keep the signed handoff in the read-only session instead of exposing the underlying grant.
      if (access.statusOnly) return redirect(path, `status.${handoff}`);
      const draft = await editableDraft(access.formToken, status.status);
      return redirect(path, draft ? `${access.formToken}.${access.statusToken}` : `register.${handoff}`);
    }
    if (operation === "resume" && parts.length === 6 && method === "GET") {
      const formToken = query.get("form");
      const statusToken = query.get("status") ?? "";
      if (!TOKEN.test(statusToken)) return unavailable();
      const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
      request.linkSubmission?.(scope);
      const draft = await editableDraft(formToken, status.status);
      return redirect(path, `${draft ? formToken : "-"}.${statusToken}`);
    }
    const uploadPath = `${path}/upload`;
    const isUpload = operation === "upload" && parts.length === 6 && method === "POST";
    const checkoutPath = `${path}/checkout`;
    const isCheckout = operation === "checkout" && parts.length === 6 && method === "POST";
    if (parts.length !== 5 && !isUpload && !isCheckout) return unavailable();
    const credential = credentialFor(path) ?? "";
    let statusOnly = credential.startsWith("status.");
    const [credentialForm, credentialStatus, extra] = credential.split(".");
    let formToken: string;
    let statusToken: string;
    if (statusOnly || credential.startsWith("register.")) {
      const access = await exchangeNeoWhatsAppRegistration(db, scope, credential.slice(credential.indexOf(".") + 1), secret);
      if (!access || access.statusOnly !== statusOnly) return unavailable();
      formToken = "-";
      statusToken = access.statusToken;
    } else {
      if (!credentialForm || !credentialStatus || extra !== undefined || !TOKEN.test(credentialStatus)
        || (credentialForm !== "-" && !TOKEN.test(credentialForm))) return unavailable();
      formToken = credentialForm;
      statusToken = credentialStatus;
      if (request.programmeSandboxPayments) {
        statusOnly = await isNeoWhatsAppStatusOnly(db, { ...scope, token: statusToken }, formToken);
      }
    }
    // Form operations check their own grant, including receipts for an already submitted revision.
    if (statusOnly && method === "POST" && (isCheckout || formToken === "-")) return forbidden();
    const status = await readNeoPublicRegistrationStatus(db, { ...scope, token: statusToken });
    request.linkSubmission?.(scope);
    await setProgrammeLocale(workspaceId);
    const documentScope = { ...scope, token: statusToken };
    if (isUpload) {
      if (formToken === "-" || status.status !== "draft" && status.status !== "changes_requested") return forbidden();
      if (mediaType !== "multipart/form-data" || !request.contentType || !Buffer.isBuffer(request.body)) return forbidden();
      let upload: FormData;
      try {
        upload = await new Response(new Uint8Array(request.body), { headers: { "Content-Type": request.contentType } }).formData();
      } catch {
        return renderPage(400, copy.ui("chooseDocument"), returnLink(path));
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
        return renderPage(400, copy.ui("supportedDocument"), returnLink(path));
      }
      try {
        await uploadPublicNeoFormDocument(db, {
          ...documentScope, requestId: documents.requestId, formToken, fieldKey, operationKey,
          expectedRevisionId: revision ?? undefined,
          file: { fileName: file.name, contentType: file.type, data: Buffer.from(await file.arrayBuffer()) },
        }, { storage, inspect });
      } catch (error) {
        if (error instanceof NeoBillingEntitlementError) {
          return renderPage(409, copy.ui("uploadUnavailable"),
            `<p role="alert">${t("contactOrganiserToUpload")}</p>${returnLink(path)}`);
        }
        if (error instanceof NeoDocumentClearanceError) {
          const refused = error.code === "invalid_file";
          const response = renderPage(refused ? 400 : 503, copy.ui(refused ? "uploadFailed" : "uploadUnavailable"),
            `<p role="alert">${t("uploadError", { detail: copy.web(error.message) })}</p>${returnLink(path)}`);
          return refused ? response : { ...response, operationError: error };
        }
        if (error instanceof NeoDocumentCollectionError && error.code === "unavailable") {
          return { ...uploadUnavailable(path), operationError: error };
        }
        if (error instanceof NeoDocumentCollectionError && (error.code === "invalid_file" || error.code === "conflict")) {
          return renderPage(error.code === "conflict" ? 409 : 400, copy.ui("uploadFailed"),
            `<p role="alert">${t("uploadError", { detail: copy.web(error.message) })}</p>${returnLink(path)}`);
        }
        throw error;
      }
      return redirect(path);
    }
    function draftPage(draft: Draft, documents?: Documents, validationError?: NeoFormValidationError, paymentSection = "") {
      const guard = csrf(path, credential) + hidden("revision", String(draft.revision));
      const upload = documents?.canUpload && request.inspect && request.storage
        ? { path: uploadPath, guard: csrf(uploadPath, credential), replacementOnly: status.status === "changes_requested" } : undefined;
      const documentSection = renderDocuments(copy, data, documents, upload, Boolean(documents?.canUpload && !upload));
      const choices = optionalDocumentChoices(copy, draft, documents);
      const optional = choices.size ? `<fieldset><legend>${escapeHtml(copy.web("Optional documents"))}</legend>${Array.from(choices.values()).join("")}</fieldset>` : "";
      if (draft.replacement) {
        const canSubmit = canSubmitNeoDocumentCorrections(draft.replacement, [...choices.keys()]);
        const recovered = draft.replacement.recovered && canSubmit;
        const blockers = neoDocumentResubmissionBlockers(documents?.items ?? []);
        const recoveredNotice = recovered
          ? `<p>${escapeHtml(copy.web("The original document was found and passed its file check."))}</p>` : "";
        const submitLabel = recovered ? escapeHtml(copy.web("Resubmit application")) : t("submitReplacement");
        const submit = !blockers.length && canSubmit && (documents?.canUpload || recovered)
          ? `<form method="post" action="${path}">${guard}${hidden("action", "submit")}${optional}<button>${submitLabel}</button></form>` : "";
        const blocked = blockers.map(({ fieldKey, label, message }) =>
          `<p><strong>${escapeHtml(data(documentLabelKey(fieldKey), label))}</strong> ${escapeHtml(copy.web(message))}</p>`).join("");
        return renderPage(200, copy.ui(recovered ? "registration" : "replaceDocuments"), recoveredNotice + blocked + documentSection + submit + paymentSection);
      }
      const formText = (key: string, fallback: string) => data(`form.${draft.form.formKey}.${key}`, fallback);
      const error = validationError ? `<div role="alert" tabindex="-1" autofocus><h2>${t("checkAnswers")}</h2><p>${t("answersNotSaved")} ${validationDetail(validationError, draft.form.formKey)}</p></div>` : "";
      return renderPage(validationError ? 400 : 200, formText("title", draft.form.title),
        error + renderDraft(copy, formText, draft, path, guard, documentSection, optional) + paymentSection);
    }
    if (isCheckout) {
      const provider = request.programmeSandboxPayments;
      const ruleKey = form.get("rule") ?? "";
      const instalmentKey = form.get("instalment") ?? "";
      const operationKey = form.get("checkout") ?? "";
      if (!provider || !KEY.test(ruleKey) || (instalmentKey && !KEY.test(instalmentKey))
        || !/^public-checkout-[A-Za-z0-9_-]{43}$/.test(operationKey)
        || !verifiedWrite(checkoutPath, publicCheckoutProof(credential, ruleKey, instalmentKey, operationKey))) return forbidden();
      const result = await startPublicNeoProgrammeSandboxCheckout(db, {
        ...documentScope, ruleKey, instalmentKey: instalmentKey || undefined, operationKey,
      }, { environment: env.APP_ENV, provider });
      if (!result.checkoutUrl) return redirect(path);
      return renderPage(200, copy.localizedUi("sandboxCheckout"), `<p>${paymentUi("testCheckout")}</p>
        <p><a href="${escapeHtml(result.checkoutUrl)}">${paymentUi("openSandbox")}</a></p>
        <p><a href="${path}">${paymentUi("backToStatus")}</a></p>`);
    }
    if (method === "POST") {
      if (formToken === "-" || !verifiedWrite(path, credential)) return forbidden();
      const expectedRevision = Number(form.get("revision"));
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return renderPage(400, copy.ui("registration"), returnLink(path, t("latestRevision")));
      if (form.get("action") === "submit") {
        const omitUncheckedDocuments = form.getAll("omitDocument");
        if (omitUncheckedDocuments.length > 50 || omitUncheckedDocuments.some((id) => !ID.test(id))) return forbidden();
        try {
          await db.transaction(async (tx) => {
            const documents = await getNeoRegistrationDocuments(tx, { ...documentScope, allowExhausted: true });
            await submitPublicNeoFormDraft(tx, { ...scope, token: formToken, expectedRevision, omitUncheckedDocuments, allowReplacement: documents?.canUpload });
            await enqueueNeoRegistrationConfirmation(tx, scope);
          });
        } catch (error) {
          if (!(error instanceof NeoFormValidationError)) throw error;
          const draft = await editableDraft(formToken, status.status);
          return renderPage(400, copy.ui("checkAnswers"),
            `<p role="alert">${validationDetail(error, draft?.form.formKey)}</p>${returnLink(path)}`);
        }
      } else if (form.get("action") === "save" && (status.status === "draft" || status.status === "changes_requested")) {
        const draft = await recoverNeoFormDraft(db, { ...scope, token: formToken });
        const documents = await getNeoRegistrationDocuments(db, documentScope);
        const answers = submittedAnswers(draft, form, documents);
        try {
          await savePublicNeoFormDraft(db, { ...scope, token: formToken, expectedRevision, answers });
        } catch (error) {
          if (error instanceof NeoFormValidationError && !draft.replacement) {
            return draftPage({ ...draft, answers, revision: expectedRevision }, documents, error);
          }
          throw error;
        }
      } else {
        return forbidden();
      }
      return redirect(path);
    }
    const draft = await editableDraft(formToken, status.status);
    const documents = await getNeoRegistrationDocuments(db, { ...documentScope, allowExhausted: true });
    const payments = await readPublicNeoProgrammePayments(db, documentScope, !statusOnly && Boolean(request.programmeSandboxPayments));
    const paymentSection = renderPublicProgrammePayments(payments, checkoutPath, (slot, operationKey) => {
      const instalmentKey = slot.instalmentKey ?? "";
      return csrf(checkoutPath, publicCheckoutProof(credential, slot.ruleKey, instalmentKey, operationKey))
        + hidden("rule", slot.ruleKey) + hidden("instalment", instalmentKey) + hidden("checkout", operationKey);
    }, copy, paymentUi, (key, label) => paymentText(copy.localized(`data.${workspaceId}.${instanceId}.payment.${key}`, label)), escapeHtml);
    if (!draft) {
      const label = (key: string, value: string) => escapeHtml(copy.text(`status.${key}.${value}`, value.replaceAll("_", " ")));
      const submitted = status.submittedAt ? `<dt>${t("submittedAt")}</dt><dd><time datetime="${escapeHtml(status.submittedAt)}"><bdi>${escapeHtml(copy.date(status.submittedAt))}</bdi></time></dd>` : "";
      return renderPage(200, copy.ui("status"), `<dl><dt>${t("application")}</dt><dd>${label("application", payments?.submissionStatus ?? status.status)}</dd>
        <dt>${t("payment")}</dt><dd>${label("payment", payments?.paymentStatus ?? status.paymentStatus)}</dd>${submitted}</dl>${renderDocuments(copy, data, documents)}${paymentSection}`);
    }
    return draftPage(draft, documents, undefined, paymentSection);
  } catch (error) {
    const path = submissionId && ID.test(submissionId) ? `${root}/draft/${submissionId}` : start;
    if (error instanceof NeoFormValidationError) return renderPage(400, copy.ui("checkAnswers"),
      `<p role="alert">${validationDetail(error)}</p>${returnLink(path)}`);
    if (error instanceof NeoBillingEntitlementError) {
      return renderPage(409, copy.ui("submissionUnavailable"), `<p role="alert">${t("contactOrganiser")}</p>`);
    }
    if (error instanceof NeoProgrammePaymentError) {
      if (error.code === "not_found") return unavailable();
      return renderPage(409, copy.localizedUi("checkoutUnavailable"), `<p role="alert">${paymentUi("checkPayment")}</p>`);
    }
    if (error instanceof NeoFormDraftError && error.code === "conflict") {
      return renderPage(409, copy.ui("draftChanged"), `<div role="alert">${returnLink(path, t("latestDraft"))}</div>`);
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

type Copy = ReturnType<typeof publicRegistrationCopy>;
type DataCopy = (key: string, fallback: string) => string;

function escapedUi(copy: Copy) {
  return (...args: Parameters<Copy["ui"]>) => escapeHtml(copy.ui(...args));
}

const documentLabelKey = (fieldKey: string) => `document.${fieldKey}`;

function renderDocuments(copy: Copy, data: DataCopy, documents?: Documents,
  upload?: { path: string; guard: string; replacementOnly: boolean }, temporarilyUnavailable = false) {
  if (!documents?.items.length) return "";
  const t = escapedUi(copy);
  return `<section aria-labelledby="documents-heading"><h2 id="documents-heading">${t("documents")}</h2>
    ${temporarilyUnavailable ? `<p>${t("uploadTemporarilyUnavailable")}</p>` : ""}
    ${upload ? `<p>${t("retryUpload")}</p>` : ""}
    ${upload && !upload.replacementOnly ? `<p>${t("saveBeforeUpload")}</p>` : ""}
    ${documents.items.map((item, index) => {
      const rawLabel = data(documentLabelKey(item.fieldKey), item.label);
      const max = Math.min(item.maxFileSizeBytes, MAX_BROWSER_DOCUMENT_BYTES);
      const formats = item.allowedMimeTypes.map((type) => DOCUMENT_FORMAT[type as keyof typeof DOCUMENT_FORMAT] ?? type);
      const status = item.scan?.state ?? item.status;
      const pendingLabel = upload && !upload.replacementOnly
        ? "File check pending. You can upload a fresh copy to continue." : "File check pending.";
      const label = status === "check_pending" ? pendingLabel
        : status === "check_unresolved" ? "File unavailable while we review the check."
          : status === "new_copy_needed" ? "New copy needed" : DOCUMENT_STATUS[status];
      const reason = item.scan?.state === "new_copy_needed" ? copy.web(LEGACY_DOCUMENT_SCAN_REASON[item.scan.reason]) : undefined;
      return `<fieldset><legend>${escapeHtml(rawLabel)}</legend><p>${escapeHtml(copy.text(`status.document.${status}`, label))}${item.required ? ` · ${t("required")}` : ""}</p>
        ${reason ? `<p>${escapeHtml(reason)}</p>` : ""}
        ${upload && (!upload.replacementOnly || item.status === "replacement_requested") ? `<form method="post" action="${upload.path}" enctype="multipart/form-data">
          ${upload.guard}${hidden("field", item.fieldKey)}${hidden("uploadOperation", randomUUID())}
          ${item.currentRevisionId ? hidden("currentDocument", item.currentRevisionId) : ""}
          <label for="document-${index}">${t("fileFor", { label: rawLabel })}</label>
          <small id="document-limit-${index}">${t("fileLimit", { formats: formats.join(", "), bytes: copy.number(max) })}</small>
          <input id="document-${index}" aria-describedby="document-limit-${index}" type="file" name="document" accept="${escapeHtml(item.allowedMimeTypes.join(","))}" required>
          <button>${item.currentRevisionId ? t("replaceDocument") : t("uploadDocument")}</button></form>` : ""}
        </fieldset>`;
    }).join("")}</section>`;
}

function optionalDocumentChoices(copy: Copy, draft: Draft, documents?: Documents) {
  const choices = new Map<string, string>();
  if (!documents) return choices;
  for (const section of draft.form.sections) {
    const row = draft.answers[section.key];
    if (!row || Array.isArray(row)) continue;
    for (const field of section.fields) {
      const id = (row as Record<string, unknown>)[field.key];
      if (field.type !== "file_upload" || field.required || typeof id !== "string") continue;
      const item = documents.items.find(({ fieldKey, currentRevisionId }) => fieldKey === field.key && currentRevisionId === id);
      if (!item || item.scan || (item.status !== "awaiting_review" && item.status !== "accepted")) {
        const message = item?.status === "rejected" ? "Submit without {label}. Staff rejected this file."
          : item?.expiredRecovery ? "Submit without {label}. The file expired."
            : item?.scan?.state === "check_pending" ? "Submit without {label}. The file is waiting for a check." : "Submit without {label}. This file is unavailable.";
        const text = copy.web(message, { label: item?.label ?? field.label });
        choices.set(id, `<label><input type="checkbox" name="omitDocument" value="${escapeHtml(id)}"> ${escapeHtml(text)}</label>`);
      }
    }
  }
  return choices;
}

function renderDraft(copy: Copy, data: DataCopy, draft: Draft, path: string, guard: string, documents: string, optional: string) {
  const t = escapedUi(copy);
  const sections = draft.form.sections
    .filter(({ fields }) => fields.some(({ type }) => type !== "file_upload"))
    .sort((left, right) => left.step - right.step);
  const description = data("description", draft.form.description ?? "");
  const fields = sections.map((section) => {
    const current = draft.answers[section.key];
    const rows = Array.isArray(current) ? current : current ? [current] : [];
    const count = section.repeatable ? Math.min(section.repeatable.max, Math.max(section.repeatable.min, rows.length + 1)) : 1;
    return `<fieldset><legend>${escapeHtml(data(`section.${section.key}`, section.title ?? section.key))}</legend>
      ${Array.from({ length: count }, (_, index) => `<div class="row">
        ${section.repeatable ? `<h3>${t("entry", { number: copy.number(index + 1) })}</h3>` : ""}
        ${section.fields.filter((field) => field.type !== "file_upload").map((field) =>
          renderField(copy, data, field, fieldName(section.key, index, field.key), rows[index]?.[field.key])).join("")}
      </div>`).join("")}</fieldset>`;
  }).join("");
  return `${description ? `<p>${escapeHtml(description)}</p>` : ""}<p id="save-help">${t("saveHelp")}</p>
    <form method="post" action="${path}" aria-describedby="save-help">${guard}${hidden("action", "save")}${fields}<button>${t("saveDraft")}</button></form>
    ${documents}
    <form method="post" action="${path}" aria-describedby="save-help">${guard}${hidden("action", "submit")}${optional}<button>${t("submitSavedDraft")}</button></form>`;
}

function renderField(copy: Copy, data: DataCopy, field: NeoFieldDefinition, name: string, value: unknown): string {
  const t = escapedUi(copy);
  const key = `field.${field.key}`;
  const label = escapeHtml(data(key, field.label));
  if (field.calculateSumOf) return `<p>${label} <small>${t("calculated")}</small></p>`;
  const description = data(`${key}.description`, field.description ?? "");
  const attr = `id="${name}" name="${name}"${description ? ` aria-describedby="${name}-help"` : ""}`;
  const text = typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? escapeHtml(String(value)) : "";
  let input: string;
  if (field.type === "select" || field.type === "multi_select" || field.type === "boolean") {
    const options = field.type === "boolean" ? [{ value: "yes", label: copy.ui("yes") }, { value: "no", label: copy.ui("no") }] : field.options ?? [];
    const selected = Array.isArray(value) ? value : [typeof value === "boolean" ? (value ? "yes" : "no") : value];
    const multiple = field.type === "multi_select";
    input = `<select ${attr}${multiple ? " multiple" : ""}>${multiple ? "" : `<option value="">${t("choose")}</option>`}
      ${options.map((option) => `<option value="${escapeHtml(option.value)}"${selected.includes(option.value) ? " selected" : ""}>${escapeHtml(data(`${key}.option.${option.value}`, option.label))}</option>`).join("")}</select>`;
  } else if (field.type === "long_text") {
    input = `<textarea ${attr}>${text}</textarea>`;
  } else {
    const type = field.type === "phone" ? "tel" : ["date", "email", "number"].includes(field.type) ? field.type : "text";
    input = `<input type="${type}" ${attr} value="${text}"${type === "number" ? ' step="any"' : ""}>`;
  }
  return `<div class="field"><label for="${name}">${label}${field.required ? ` <small>${t("requiredToSubmit")}</small>` : ""}</label>
    ${description ? `<small id="${name}-help">${escapeHtml(description)}</small>` : ""}${input}</div>`;
}

function fieldName(section: string, index: number, field: string) {
  return `answer.${section}.${index}.${field}`;
}

function hidden(name: string, value: string) {
  return `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
}

function page(copy: Copy, status: number, title: string | ReturnType<Copy["localized"]>, content: string, read: boolean): WebResponse {
  const t = escapedUi(copy);
  const titleText = escapeHtml(typeof title === "string" ? title : title.value);
  const titleLanguage = typeof title !== "string" && title.englishFallback ? ' lang="en" dir="ltr"' : "";
  return {
    status, contentType: "text/html; charset=utf-8", headers: { ...HEADERS, ...(!read && { "Cache-Control": "private, no-store, no-transform" }),
      "Content-Language": copy.locale, Vary: "Accept-Language" },
    compress: read && status === 200,
    body: `<!doctype html><html lang="${escapeHtml(copy.locale)}" dir="${copy.direction}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title${titleLanguage}>${titleText} · Neo</title><style>
      *{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#182730;font:1.0625rem/1.5 ${NEO_FONT_SANS};overflow-wrap:anywhere}h1,h2,h3,strong{font-weight:600;line-height:1.2}h1{font-size:1.75rem}h2{font-size:1.25rem}
      main{max-inline-size:40rem;margin-inline:auto;padding:clamp(1rem,4vw,2.5rem)}
      fieldset{min-inline-size:0;margin:0 0 1rem;padding:1rem;border:1px solid #687c89;border-radius:.5rem;background:white}
      legend{max-inline-size:100%;font-weight:600}label,small{display:block}small{font-size:.875rem}.field{margin-block-end:1rem}
      input,textarea,select,button{font:inherit}
      input:not([type=hidden]),textarea,select{display:block;inline-size:100%;min-block-size:44px;margin-block-start:.25rem;padding:.5rem;border:1px solid #687c89;border-radius:.25rem;background:white;color:inherit}
      input[type=file]{margin-block-end:.75rem}
      button{max-inline-size:100%;min-block-size:44px;margin-block-end:1rem;padding:.6rem 1rem;border:0;border-radius:.25rem;background:#006a62;color:white}
      a{display:inline-flex;align-items:center;min-block-size:44px;color:#005f55}
      :focus-visible{outline:3px solid #087a69;outline-offset:3px}
      dd{margin-inline-start:1rem}[role=alert]{border-inline-start:.25rem solid #a12622;padding-inline-start:.75rem}
      </style></head><body><main><h1${titleLanguage}>${titleText}</h1>${renderNeoCopyNotice(copy)}
      ${status === 200 ? `<p><small>${t("lowData")}</small></p>` : ""}${content}</main></body></html>`,
  };
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
