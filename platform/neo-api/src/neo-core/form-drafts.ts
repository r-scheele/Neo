import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import {
  lookupNeoFormDocuments, openPublicRegistrationDocumentRequest, refreshNeoMissingDocumentReminders, uploadNeoRegistrationDocument,
  type NeoDocumentInspection, type PublicNeoDocumentUpload,
} from "./document-collection";
import { readNeoDocumentCorrections } from "./document-review-state";
import type { UploadStorage } from "../shared/uploads";
import { NeoFormValidationError, numberedNeoFormFields, projectNeoForm, validateNeoFormAnswers, type NeoVerifiedFormUpload } from "./form-validation";
import {
  commitPreparedProgrammeForm, createStaffProgrammeFormApplication, createPublicProgrammeApplication, NEO_PROGRAMME_LIFECYCLE_ACTIONS,
  type NeoProgrammeInstanceStatus, type NeoProgrammeSubmissionStatus,
} from "./programme-runtime";
import { insertNeoCoreAuditLog, recordNeoWorkspaceAuditEvent } from "./workspace-audit";
import { resolveNeoPublicAccessToken, resolveNeoRegistrationFormAccess, startWithNeoPublicProgrammeAccess, submitWithNeoPublicFormAccess } from "./public-access";
import { resolveNeoProgrammeTenantContext } from "./tenant-isolation";

type Programme = { workspaceId: string; instanceId: string };
type DraftRef = Programme & { submissionId: string };
type DraftUpdate = DraftRef & { expectedRevision: number; answers: unknown };
export type NeoFormUploadLookup = (db: AppDatabase, scope: DraftRef) => Promise<ReadonlyMap<string, NeoVerifiedFormUpload>>;
type Instance = { version_id: string; status: NeoProgrammeInstanceStatus; closes_at: string | null };
type Binding = {
  form_key: string;
  revision: number;
  definition_id: string;
  version_id: string;
  answers_json: string;
  status: NeoProgrammeSubmissionStatus;
  submitted_at: string | null;
  created_by_user_id: string | null;
};
const PUBLIC_FORM_COMPONENTS = new Set(["text", "form", "registration", "upload", "payment"]);

export class NeoFormDraftError extends Error {
  constructor(public readonly code: "not_found" | "conflict" | "closed" | "invalid_input", message: string) {
    super(message);
    this.name = "NeoFormDraftError";
  }
}

export async function createNeoFormDraft(db: AppDatabase, actorUserId: string, input: Programme & { formKey: string; linkedRecordId?: string }) {
  return await db.transaction(async (tx) => {
    const context = await resolveNeoProgrammeTenantContext(tx, {
      actorUserId, workspaceId: input.workspaceId, permission: "programme.manage",
    }, { instanceId: input.instanceId });
    const instance = await lockOpenInstance(tx, input);
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: context.workspaceId, versionId: instance.version_id });
    const form = projectNeoForm(compiled.definition, input.formKey);
    const submission = await createStaffProgrammeFormApplication(tx, {
      actorUserId: context.actorUserId, workspaceId: context.workspaceId, instanceId: input.instanceId,
      formKey: form.formKey, recordKey: form.recordKey, linkedRecordId: input.linkedRecordId,
    });
    return { submissionId: submission.id, versionId: instance.version_id, form, revision: 1, status: submission.status };
  });
}

export async function createPublicNeoFormDraft(db: AppDatabase, input: Programme & {
  pageKey: string; formKey: string; token: string; operationKey: string; secret: string; whatsappOriginEventId?: string;
}) {
  return await startWithNeoPublicProgrammeAccess(db, input, async (tx, mayUpload) => {
    const instance = await lockOpenInstance(tx, input);
    const form = await loadPublicRegistrationForm(tx, input, instance.version_id);
    const submission = await createPublicProgrammeApplication(tx, {
      workspaceId: input.workspaceId, instanceId: input.instanceId, recordKey: form.recordKey, programmeToken: input.token,
    });
    await tx.execute(
      "INSERT INTO neo_form_drafts (workspace_id, instance_id, submission_id, form_key) VALUES ($1,$2,$3,$4)",
      [input.workspaceId, input.instanceId, submission.id, form.formKey],
    );
    if (mayUpload && form.sections.some(({ repeatable, fields }) => !repeatable && fields.some(({ type }) => type === "file_upload"))) {
      await openPublicRegistrationDocumentRequest(tx, { ...input, submissionId: submission.id });
    }
    return { submissionId: submission.id };
  });
}

export async function readNeoPublicRegistrationForm(db: AppDatabase, input: Programme & {
  pageKey: string; formKey: string; token: string;
}) {
  return await db.transaction(async (tx) => {
    await resolveNeoPublicAccessToken(tx, {
      token: input.token, workspaceId: input.workspaceId, scopeType: "programme", scopeRef: input.instanceId,
      requiredCapability: "form.submit", lockForRead: true,
    });
    const instance = await tx.queryOne<Instance>(
      `SELECT i.version_id, i.status, i.closes_at FROM neo_programme_instances i
       JOIN neo_workspaces w ON w.id = i.workspace_id AND w.status = 'active'
       WHERE i.workspace_id = $1 AND i.id = $2`, [input.workspaceId, input.instanceId],
    );
    if (!instance || instance.status !== "open" || (instance.closes_at && instance.closes_at <= new Date().toISOString())) throw unavailable();
    const { title, description } = await loadPublicRegistrationForm(tx, input, instance.version_id);
    return { title, description };
  });
}

async function loadPublicRegistrationForm(db: AppDatabase, input: Programme & { pageKey: string; formKey: string }, versionId: string) {
  const { compiled } = await loadNeoApplicationDefinitionVersion(db, { workspaceId: input.workspaceId, versionId });
  const page = compiled.definition.pages.find(({ key }) => key === input.pageKey);
  if (compiled.definition.capacity.linkedRecordKey || !page || !page.components.every(({ type }) => PUBLIC_FORM_COMPONENTS.has(type))
    || !page.components.some(({ type, binding }) => ["form", "registration"].includes(type) && binding?.formKey === input.formKey)) throw unavailable();
  return projectNeoForm(compiled.definition, input.formKey);
}

export async function readNeoPublicRegistrationStatus(db: AppDatabase, input: DraftRef & { token: string }) {
  return await db.transaction(async (tx) => {
    await resolveNeoPublicAccessToken(tx, {
      token: input.token, workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId,
      requiredCapability: "status.read_own", lockForRead: true, allowExhausted: true,
    });
    const row = await tx.queryOne<{ status: NeoProgrammeSubmissionStatus; payment_status: string; submitted_at: string | null }>(
      `SELECT submission.status, submission.payment_status, submission.submitted_at FROM neo_programme_submissions submission
       JOIN neo_workspaces workspace ON workspace.id = submission.workspace_id AND workspace.status = 'active'
       WHERE submission.workspace_id = $1 AND submission.instance_id = $2 AND submission.id = $3 AND submission.kind = 'application'`,
      [input.workspaceId, input.instanceId, input.submissionId],
    );
    if (!row) throw unavailable();
    return { submissionId: input.submissionId, status: row.status, paymentStatus: row.payment_status, submittedAt: row.submitted_at };
  });
}

export async function recoverNeoFormDraft(
  db: AppDatabase, input: DraftRef & { token: string },
) {
  return await db.transaction(async (tx) => {
    const replacement = await resolveNeoRegistrationFormAccess(tx, input);
    const draft = await readBoundDraft(tx, input);
    if (draft.status !== "draft" && draft.status !== "changes_requested") throw unavailable();
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: draft.version_id });
    const form = projectNeoForm(compiled.definition, draft.form_key);
    const generated = new Set(numberedNeoFormFields(form).map(({ key }) => key));
    form.sections = form.sections.map((section) => section.repeatable ? section : {
      ...section, fields: section.fields.filter(({ key }) => !generated.has(key)),
    });
    return {
      ...(replacement && { replacement }),
      versionId: draft.version_id, revision: draft.revision, status: draft.status, form,
      answers: unpackSections(form, JSON.parse(draft.answers_json) as Record<string, unknown>),
    };
  });
}

export async function saveNeoFormDraft(db: AppDatabase, actorUserId: string, input: DraftUpdate, lookupUploads?: NeoFormUploadLookup) {
  return await db.transaction(async (tx) => {
    const context = await resolveNeoProgrammeTenantContext(tx, {
      actorUserId, workspaceId: input.workspaceId, permission: "programme.manage",
    }, { instanceId: input.instanceId });
    await lockOpenInstance(tx, input, input.submissionId);
    const draft = await readBoundDraft(tx, input);
    if (draft.created_by_user_id !== context.actorUserId) throw unavailable();
    const saved = await saveFormRevision(tx, input, draft, lookupUploads);
    await insertNeoCoreAuditLog(tx, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionUpdated, entityType: "neo_programme_submission", entityId: input.submissionId,
      before: { formKey: draft.form_key, revision: draft.revision }, after: { formKey: draft.form_key, revision: saved.revision },
    });
    return saved;
  });
}

export async function savePublicNeoFormDraft(db: AppDatabase, input: DraftUpdate & { token: string }, lookupUploads?: NeoFormUploadLookup) {
  return await db.transaction(async (tx) => {
    const token = await resolveNeoPublicAccessToken(tx, {
      token: input.token, workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId,
      requiredCapability: "form.submit", lockForRead: true,
    });
    await lockOpenInstance(tx, input, input.submissionId);
    const draft = await readBoundDraft(tx, input);
    const saved = await saveFormRevision(tx, input, draft, lookupUploads);
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: token.workspaceId, actor: { type: "public_token" },
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionUpdated,
      subjectType: "neo_programme_submission", subjectId: input.submissionId,
      metadata: { formKey: draft.form_key, previousRevision: draft.revision, revision: saved.revision },
    });
    return saved;
  });
}

export function uploadPublicNeoFormDocument(
  db: AppDatabase, input: DraftRef & PublicNeoDocumentUpload & { requestId: string; formToken: string },
  services: { storage: UploadStorage; inspect: NeoDocumentInspection },
) {
  return uploadNeoRegistrationDocument(db, input, services, async (tx, documentId) => {
    const draft = await readBoundDraft(tx, input);
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: draft.version_id });
    const form = projectNeoForm(compiled.definition, draft.form_key);
    const answers = unpackSections(form, JSON.parse(draft.answers_json));
    const uploads = await verifiedFormUploads(tx, input);
    for (const section of form.sections) {
      if (section.repeatable) continue;
      const row = answers[section.key] as Record<string, unknown>;
      if (section.fields.some(({ key, type }) => key === input.fieldKey && type === "file_upload")) {
        row[input.fieldKey] = documentId;
      }
    }
    const saved = await saveFormRevision(tx, { ...input, expectedRevision: draft.revision, answers }, draft, async () => uploads);
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: input.workspaceId, actor: { type: "public_token" },
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionUpdated,
      subjectType: "neo_programme_submission", subjectId: input.submissionId,
      metadata: { formKey: draft.form_key, previousRevision: draft.revision, revision: saved.revision },
    });
  });
}

async function saveFormRevision(tx: AppDatabase, input: DraftUpdate, draft: Binding, lookupUploads?: NeoFormUploadLookup) {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new NeoFormDraftError("invalid_input", "A valid draft revision is required.");
  }
  if (draft.revision !== input.expectedRevision) {
    throw new NeoFormDraftError("conflict", "The form draft changed. Open the latest revision before saving.");
  }
  if (draft.status !== "draft" && draft.status !== "changes_requested") throw unavailable();
  const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: draft.version_id });
  const form = projectNeoForm(compiled.definition, draft.form_key);
  const retainedIdentifiers = new Map<string, string | null>();
  const previous = JSON.parse(draft.answers_json) as Record<string, unknown>;
  const retainedDraftUploads = new Map<string, string>();
  for (const section of form.sections) {
    if (section.repeatable) continue;
    for (const field of section.fields) {
      const value = previous[field.key];
      if (field.type === "file_upload" && typeof value === "string") retainedDraftUploads.set(field.key, value);
    }
  }
  for (const { key } of numberedNeoFormFields(form)) {
    const value = draft.submitted_at ? previous[key] : undefined;
    retainedIdentifiers.set(key, typeof value === "string" && value ? value : null);
  }
  const answers = validateNeoFormAnswers({
    definition: compiled.definition, formKey: draft.form_key, answers: input.answers, mode: "draft",
    verifiedUploads: await verifiedFormUploads(tx, input, lookupUploads),
    retainedIdentifiers, retainedDraftUploads,
  });
  const stored: Record<string, unknown> = Object.create(null);
  const repeated: Record<string, unknown> = Object.create(null);
  for (const section of form.sections) {
    if (section.repeatable) repeated[section.key] = answers[section.key];
    else Object.assign(stored, answers[section.key]);
  }
  // The reserved key cannot conflict with a compiled question. Root values remain
  // addressable by the programme's version-bound approval conditions.
  stored.$form_rows = repeated;
  const now = new Date().toISOString();
  await tx.execute(
    "UPDATE neo_programme_submissions SET answers_json = $1, updated_at = $2 WHERE workspace_id = $3 AND instance_id = $4 AND id = $5",
    [JSON.stringify(stored), now, input.workspaceId, input.instanceId, input.submissionId],
  );
  await tx.execute(
    "UPDATE neo_form_drafts SET revision = revision + 1 WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  await refreshNeoMissingDocumentReminders(tx, input, now);
  return { versionId: draft.version_id, revision: draft.revision + 1, status: draft.status, answers };
}

type DraftSubmission = DraftRef & { expectedRevision: number; omitUncheckedDocuments?: readonly string[] };

export async function submitNeoFormDraft(db: AppDatabase, actorUserId: string, input: DraftSubmission, lookupUploads?: NeoFormUploadLookup) {
  return await submitStaffFormDraft(db, actorUserId, input, false, lookupUploads);
}

export async function readNeoRecoveredFormResubmission(db: AppDatabase, actorUserId: string, input: DraftRef) {
  await resolveNeoProgrammeTenantContext(db, { actorUserId, workspaceId: input.workspaceId, permission: "programme.manage" },
    { instanceId: input.instanceId });
  const corrections = await readNeoDocumentCorrections(db, input);
  if (!corrections?.recovery) throw unavailable();
  return { revision: (await readBoundDraft(db, input)).revision, canResubmit: corrections.canResubmit, recovered: corrections.recovered };
}

export async function resubmitNeoRecoveredForm(db: AppDatabase, actorUserId: string, input: DraftSubmission) {
  return await submitStaffFormDraft(db, actorUserId, input, true);
}

async function submitStaffFormDraft(
  db: AppDatabase, actorUserId: string, input: DraftSubmission, recovered: boolean, lookupUploads?: NeoFormUploadLookup,
) {
  if (input.omitUncheckedDocuments?.length) throw new NeoFormDraftError("invalid_input", "Only the applicant can omit a document.");
  return await db.transaction(async (tx) => {
    const context = await resolveNeoProgrammeTenantContext(tx, {
      actorUserId, workspaceId: input.workspaceId, permission: "programme.manage",
    }, { instanceId: input.instanceId });
    await lockOpenInstance(tx, input, input.submissionId);
    const draft = await readBoundDraft(tx, input);
    if (recovered) {
      if (!(await readNeoRecoveredFormResubmission(tx, context.actorUserId, input)).canResubmit) throw unavailable();
    }
    else if (draft.created_by_user_id !== context.actorUserId) throw unavailable();
    const prepared = await prepareFormSubmission(tx, input, draft, lookupUploads);
    return await commitPreparedProgrammeForm(tx, {
      workspaceId: input.workspaceId, instanceId: input.instanceId, submissionId: input.submissionId,
      ...prepared, actorUserId: context.actorUserId,
    });
  });
}

export async function submitPublicNeoFormDraft(
  db: AppDatabase, input: DraftSubmission & { token: string; allowReplacement?: boolean }, lookupUploads?: NeoFormUploadLookup,
) {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || input.expectedRevision > 2_147_483_647) {
    throw new NeoFormDraftError("invalid_input", "A valid draft revision is required.");
  }
  return await submitWithNeoPublicFormAccess(db, input, async (tx) => {
    await lockOpenInstance(tx, input, input.submissionId);
    const draft = await readBoundDraft(tx, input);
    if (draft.status === "submitted") throw unavailable();
    const prepared = await prepareFormSubmission(tx, input, draft, lookupUploads);
    const submitted = await commitPreparedProgrammeForm(tx, {
      workspaceId: input.workspaceId, instanceId: input.instanceId, submissionId: input.submissionId,
      ...prepared, token: input.token, validatedDocumentOmissions: input.omitUncheckedDocuments,
    });
    if (submitted.status !== "submitted" || !submitted.submittedAt) {
      throw new NeoFormDraftError("conflict", "The submission receipt is unavailable.");
    }
    return submitted.submittedAt;
  });
}

async function prepareFormSubmission(tx: AppDatabase, input: DraftSubmission, draft: Binding, lookupUploads?: NeoFormUploadLookup) {
  if (draft.revision !== input.expectedRevision) throw new NeoFormDraftError("conflict", "Review the latest draft before submitting.");
  if (draft.status === "submitted") return { roster: [] };
  if (draft.status !== "draft" && draft.status !== "changes_requested") throw unavailable();

  const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: draft.version_id });
  const form = projectNeoForm(compiled.definition, draft.form_key);
  const stored = JSON.parse(draft.answers_json) as Record<string, unknown>;
  const scope = [input.workspaceId, input.instanceId, input.submissionId];
  const pending = numberedNeoFormFields(form).filter(({ key }) => {
    const value = stored[key];
    return !draft.submitted_at || typeof value !== "string" || !value;
  });
  if (pending.length) {
    // Lock the intake first, then all sequences in its definition with one transaction lock.
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`neo-form-numbering:${input.workspaceId}:${draft.definition_id}`]);
  }
  for (const { key, identifierPrefix, identifierPadding } of pending) {
    const rows = await tx.query<{ value: string }>(
      `SELECT lower((s.answers_json::jsonb ->> $4::text) COLLATE "C") AS value
       FROM neo_programme_instances i
       JOIN neo_programme_submissions s ON s.workspace_id = i.workspace_id AND s.instance_id = i.id
       WHERE i.workspace_id = $1 AND i.definition_id = $2 AND s.record_key = $3 AND s.kind = 'application'
         AND s.submitted_at IS NOT NULL AND s.answers_json::jsonb ? $4::text`,
      [input.workspaceId, draft.definition_id, form.recordKey, key],
    );
    const used = new Set(rows.map(({ value }) => value));
    let number = 1;
    let value: string;
    do {
      value = identifierPrefix + String(number++).padStart(identifierPadding, "0");
    } while (used.has(value.toLowerCase()));
    stored[key] = value;
  }
  const verifiedUploads = await verifiedFormUploads(tx, input, lookupUploads);
  const omit = new Set(input.omitUncheckedDocuments ?? []);
  const omitted = omit.size;
  for (const section of form.sections) {
    if (section.repeatable) continue;
    for (const field of section.fields) {
      const value = stored[field.key];
      if (field.type === "file_upload" && !field.required && typeof value === "string"
        && omit.has(value) && !verifiedUploads.has(value)) {
        delete stored[field.key];
        omit.delete(value);
      }
    }
  }
  if (omit.size) throw new NeoFormValidationError("form", "Review the latest document status before submitting.", {
    reason: "documentChoiceChanged", template: "Review the latest document status before submitting.",
  });
  const answers = validateNeoFormAnswers({
    definition: compiled.definition, formKey: draft.form_key, mode: "submit",
    answers: unpackSections(form, stored), verifiedUploads,
  });
  if (pending.length || omitted) {
    await tx.execute(
      "UPDATE neo_programme_submissions SET answers_json = $4 WHERE workspace_id = $1 AND instance_id = $2 AND id = $3",
      [...scope, JSON.stringify(stored)],
    );
  }
  const limit = compiled.definition.capacity.participantLimits.find((item) => item.recordKey === form.recordKey);
  const repeating = form.sections.filter((section) => section.repeatable);
  if (limit && repeating.length !== 1) {
    throw new NeoFormDraftError("invalid_input", "Participant forms must define one repeating roster section.");
  }
  const players = limit ? answers[repeating[0]!.key] as Record<string, unknown>[] : [];
  if (limit && (players.length < limit.minPerRecord || players.length > limit.maxPerRecord)) {
    throw new NeoFormDraftError("invalid_input", "The roster does not meet the programme participant limit.");
  }
  const { duplicateFields, duplicateParticipantField } = compiled.definition.forms.find((candidate) => candidate.key === draft.form_key)!;
  let participantIds: string[] = [];
  for (const field of repeating[0]?.fields ?? []) {
    if (field.type !== "identifier") continue;
    const ids = players.flatMap((row) => typeof row[field.key] === "string" ? [String(row[field.key]).toLowerCase()] : []);
    if (ids.length !== new Set(ids).size) throw new NeoFormDraftError("invalid_input", "The roster contains duplicate participant identifiers.");
    if (field.key === duplicateParticipantField) participantIds = ids;
  }
  const duplicateKey = duplicateFields && formDuplicateKey(form, answers, duplicateFields);
  const activeApplications = `s.workspace_id = $1 AND s.instance_id = $2 AND s.id <> $3
    AND s.status IN ('submitted', 'under_review', 'changes_requested', 'approved')`;
  const duplicateRegistration = duplicateKey && await tx.queryOne(
    `SELECT 1 FROM neo_form_drafts f
     JOIN neo_programme_submissions s ON s.workspace_id = f.workspace_id AND s.instance_id = f.instance_id AND s.id = f.submission_id
     WHERE ${activeApplications} AND f.form_key = $4 AND f.duplicate_key = $5 LIMIT 1`,
    [...scope, draft.form_key, duplicateKey],
  );
  // Use the committed roster while an active team's correction is still a draft.
  const duplicateParticipant = !duplicateRegistration && participantIds.length > 0 && await tx.queryOne(
    `SELECT 1 FROM neo_programme_submissions p
     JOIN neo_programme_submissions s ON s.workspace_id = p.workspace_id AND s.instance_id = p.instance_id AND s.id = p.parent_submission_id
     WHERE ${activeApplications} AND s.record_key = $4
       AND p.kind = 'participant' AND p.status NOT IN ('withdrawn', 'rejected')
       AND lower((p.answers_json::jsonb ->> $5::text) COLLATE "C") = ANY($6::text[]) LIMIT 1`,
    [...scope, form.recordKey, duplicateParticipantField, participantIds],
  );
  if (duplicateRegistration || duplicateParticipant) {
    throw new NeoFormDraftError("conflict", "A matching registration already exists.");
  }
  await tx.execute(
    "UPDATE neo_form_drafts SET ready_to_submit = TRUE, duplicate_key = $4 WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
    [input.workspaceId, input.instanceId, input.submissionId, duplicateKey ?? null],
  );
  return { roster: players, version: { id: draft.version_id, definition: compiled.definition } };
}

function formDuplicateKey(
  form: ReturnType<typeof projectNeoForm>, answers: ReturnType<typeof validateNeoFormAnswers>, fields: string[],
) {
  const values = new Map<string, string>();
  for (const section of form.sections) {
    const row = answers[section.key];
    if (!row || Array.isArray(row)) continue;
    for (const field of section.fields) {
      if (!fields.includes(field.key)) continue;
      const value = row[field.key];
      if (typeof value !== "string") throw new NeoFormDraftError("invalid_input", "Complete the required duplicate-check questions.");
      values.set(field.key, field.type === "phone" ? value.replace(/[ -]/g, "") : value.trim().toLowerCase());
    }
  }
  return createHash("sha256").update(JSON.stringify(fields.map((key) => values.get(key)))).digest("hex");
}

async function verifiedFormUploads(db: AppDatabase, { workspaceId, instanceId, submissionId }: DraftRef, lookup = lookupNeoFormDocuments) {
  return await lookup(db, { workspaceId, instanceId, submissionId });
}

async function lockOpenInstance(db: AppDatabase, input: Programme, submissionId?: string): Promise<Instance> {
  const instance = await db.queryOne<Instance>(
    `SELECT i.version_id, i.status, i.closes_at FROM neo_programme_instances i
     WHERE i.workspace_id = $1 AND i.id = $2 AND ($3::text IS NULL OR EXISTS (
       SELECT 1 FROM neo_form_drafts f WHERE f.workspace_id = i.workspace_id AND f.instance_id = i.id AND f.submission_id = $3
     )) FOR UPDATE OF i`,
    [input.workspaceId, input.instanceId, submissionId ?? null],
  );
  if (!instance) throw unavailable();
  if (instance.status !== "open" || (instance.closes_at && Date.parse(instance.closes_at) <= Date.now())) {
    throw new NeoFormDraftError("closed", "This programme is closed to form changes.");
  }
  return instance;
}

async function readBoundDraft(db: AppDatabase, input: DraftRef): Promise<Binding> {
  const draft = await db.queryOne<Binding>(
    `SELECT f.form_key, f.revision, i.definition_id, i.version_id, s.answers_json, s.status, s.submitted_at, s.created_by_user_id
     FROM neo_form_drafts f
     JOIN neo_programme_submissions s ON s.workspace_id = f.workspace_id AND s.instance_id = f.instance_id AND s.id = f.submission_id
     JOIN neo_programme_instances i ON i.workspace_id = f.workspace_id AND i.id = f.instance_id
     WHERE f.workspace_id = $1 AND f.instance_id = $2 AND f.submission_id = $3`,
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  if (!draft) throw unavailable();
  return draft;
}

function unpackSections(form: ReturnType<typeof projectNeoForm>, stored: Record<string, unknown>): Record<string, unknown> {
  const rows = stored.$form_rows;
  const sections = rows && typeof rows === "object" && !Array.isArray(rows) ? rows as Record<string, unknown> : {};
  return Object.fromEntries(form.sections.map((section) => {
    const fields = section.fields.filter((field) => !field.calculateSumOf);
    const pickAnswers = (row: Record<string, unknown>) => Object.fromEntries(
      fields.filter(({ key }) => Object.hasOwn(row, key)).map(({ key }) => [key, row[key]]),
    );
    const savedRows = sections[section.key];
    return [section.key, section.repeatable
      ? (Array.isArray(savedRows) ? savedRows.map(pickAnswers) : [])
      : pickAnswers(stored)];
  }));
}

function unavailable(): NeoFormDraftError {
  return new NeoFormDraftError("not_found", "The selected form draft is unavailable.");
}
