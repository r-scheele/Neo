import { createHash, randomUUID } from "node:crypto";
import { meterNeoSandboxOperation, NeoBillingEntitlementError } from "./workspace-billing";

import type { AppDatabase } from "../shared/db";
import { looksLikeContentType, UploadStorageTimeoutError, type IncomingUploadFile, type UploadStorage } from "../shared/uploads";
import type { NeoApplicationDefinition } from "./application-definition";
import { loadNeoApplicationDefinitionVersion, type NeoApplicationDefinitionVersionRecord } from "./application-lifecycle";
import { authorizeDocumentReviewer, lockDocumentStaff } from "./document-authority";
import {
  documentDigest, inspectDocument, MAX_DOCUMENT_SCAN_ATTEMPTS, NeoDocumentClearanceError,
  type LegacyDocumentScanReason,
  requireDocumentClearance, type NeoDocumentInspection, type RecordedClearance,
} from "./document-clearance";
import {
  compileNeoDocumentPolicy, NeoDocumentPolicyError, projectNeoDocumentRequirements, type NeoDocumentRule,
} from "./document-policy";
import {
  isNeoBrowserCorrectionAccessUnavailable, listNeoBrowserCorrectionAccessUnavailable, neoCurrentDocument, neoExpiredRecoveredDocument,
  readNeoDocumentCorrectionsBySubmission,
} from "./document-review-state";
import type { NeoFormUploadLookup } from "./form-drafts";
import { neoDocumentUploadTokenScope, readNeoPublicDocumentUploadReceipt, resolveNeoPublicAccessToken, resolveNeoRegistrationFormAccess } from "./public-access";
import {
  assertNeoCoreTenantStorageKey, NeoTenantIsolationError, resolveNeoCoreTenantContext, resolveNeoProgrammeTenantContext, tenantScopedStorageKey,
} from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export class NeoDocumentCollectionError extends Error {
  constructor(public readonly code: "not_found" | "conflict" | "unavailable" | "invalid_file", message: string) {
    super(message);
    this.name = "NeoDocumentCollectionError";
  }
}

type SubmissionRef = { workspaceId: string; instanceId: string; submissionId: string };
type RequestRef = SubmissionRef & { requestId: string };
type SubmissionDocumentFacts = {
  definition_id: string; version_id: string; programme_status: string;
  record_key: string; answers_json: string; submission_status: string; submitted_at: string | null; form_key: string | null; closes_at: string | null;
};
type PolicyRow = { rules_json: string; sealed_at: string };
type FileStatus = "awaiting_review" | "accepted" | "rejected" | "replacement_requested";
type DocumentRevisionSummary = { id: string; field_key: string; status: FileStatus; valid_until: string; review_sequence: number };
export type PublicNeoDocumentUpload = {
  token: string; fieldKey: string; operationKey: string; expectedRevisionId?: string; file: IncomingUploadFile;
};
export type { NeoDocumentInspection } from "./document-clearance";
type PublicUpload = RequestRef & PublicNeoDocumentUpload & { formToken?: never };
type RegistrationUpload = RequestRef & PublicNeoDocumentUpload & { formToken: string };
type DocumentUploadServices = {
  storage: UploadStorage;
  inspect?: NeoDocumentInspection;
};
type DocumentRevision = Omit<DocumentRevisionSummary, "status"> & RecordedClearance & {
  status: FileStatus | "staging" | "purge_pending" | "purged";
  replaces_revision_id: string | null; storage_key: string | null; scan_attempts: number;
  legacy_copy_prior_status: "awaiting_review" | "accepted" | null;
  legacy_copy_satisfied_at: string | null;
  legacy_loss_confirmed_at: string | null; legacy_recovery_attempted: boolean;
  capacity_reserved: boolean;
  uploaded_by_token_id: string | null;
  display_name: string | null; content_type: string | null; size_bytes: number | null; replaced_at: string | null;
};
const FINAL_SUBMISSION_STATUSES = ["approved", "rejected", "withdrawn"];
type LegacyScanFields = Pick<RecordedClearance, "scan_state" | "legacy_scan_reason">;
function legacyScanStatus(row: LegacyScanFields & { status: FileStatus }) {
  if (row.legacy_scan_reason && row.status === "replacement_requested") {
    return { state: "new_copy_needed" as const, reason: row.legacy_scan_reason };
  }
  if (row.scan_state === null && row.status !== "replacement_requested" && row.status !== "rejected") {
    return row.legacy_scan_reason ? { state: "check_unresolved" as const } : { state: "check_pending" as const };
  }
  return undefined;
}

const DAY_MS = 86_400_000;
const MAX_DOCUMENT_BYTES = 50_000_000;
const STAGING_GRACE_MS = 15 * 60_000;
const CLEANUP_RETRY_MS = 60_000;

export async function sealNeoDocumentPolicy(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; versionId: string; rules: unknown;
}) {
  return await db.transaction(async (tx) => {
    await lockDocumentStaff(tx, input.workspaceId, input.actorUserId);
    const context = await resolveNeoCoreTenantContext(tx, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "programme.manage" });
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: context.workspaceId, versionId: input.versionId });
    const rules = compileNeoDocumentPolicy(compiled.definition, input.rules);
    const json = JSON.stringify(rules);
    const now = new Date().toISOString();
    const inserted = await tx.execute(
      `INSERT INTO neo_document_policies (workspace_id, version_id, rules_json, sealed_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, version_id) DO NOTHING`,
      [context.workspaceId, input.versionId, json, now],
    );
    const saved = await readPolicy(tx, context.workspaceId, input.versionId);
    if (saved.rules_json !== json) throw new NeoDocumentCollectionError("conflict", "Changing the document policy requires a new published version.");
    if (Number(inserted.changes) === 1) {
      await auditDocument(tx, context.workspaceId, { type: "user", userId: context.actorUserId }, "neo.document_policy.sealed", input.versionId, {});
    }
    return { versionId: input.versionId, sealedAt: saved.sealed_at, rules };
  });
}

export async function carryForwardNeoDocumentPolicy(
  tx: AppDatabase, previousVersionId: string, { workspaceId, id, definition }: NeoApplicationDefinitionVersionRecord,
) {
  const policy = await findPolicy(tx, workspaceId, previousVersionId);
  if (!policy) return;
  try {
    compileNeoDocumentPolicy(definition, JSON.parse(policy.rules_json));
  } catch (error) {
    if (!(error instanceof NeoDocumentPolicyError || error instanceof SyntaxError)) throw error;
    throw new NeoDocumentPolicyError("Set up a compatible document policy before publishing this edit.");
  }
  await tx.execute(
    `INSERT INTO neo_document_policies (workspace_id, version_id, rules_json, sealed_at)
     VALUES ($1, $2, $3, $4)`,
    [workspaceId, id, policy.rules_json, policy.sealed_at],
  );
}

export async function openNeoDocumentRequest(db: AppDatabase, actorUserId: string, input: SubmissionRef) {
  return await db.transaction(async (tx) => {
    const located = await loadSubmissionFacts(tx, input, false);
    const actor = await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, located.definition_id, "document.review");
    const facts = await loadSubmissionFacts(tx, input, true);
    const requirements = await readRequirements(tx, input.workspaceId, facts);
    const request = await ensureDocumentRequest(tx, input, facts, requirements, { type: "user", userId: actor.actorUserId });
    return { requestId: request.id, versionId: facts.version_id, checklist: request.view };
  });
}

export async function openPublicRegistrationDocumentRequest(db: AppDatabase, input: SubmissionRef) {
  const facts = await loadSubmissionFacts(db, input, false);
  const policy = await db.queryOne("SELECT 1 FROM neo_document_policies WHERE workspace_id = $1 AND version_id = $2", [
    input.workspaceId, facts.version_id,
  ]);
  if (!policy) return;
  const requirements = await readRequirements(db, input.workspaceId, facts);
  if (!requirements.length) return;
  await ensureDocumentRequest(db, input, facts, requirements, { type: "public_token" });
}

async function ensureDocumentRequest(
  tx: AppDatabase, input: SubmissionRef, facts: SubmissionDocumentFacts, requirements: Awaited<ReturnType<typeof readRequirements>>,
  actor: { type: "user"; userId: string } | { type: "public_token" },
) {
  const requestId = randomUUID();
  const now = new Date().toISOString();
  const inserted = await tx.queryOne<{ id: string }>(
    `INSERT INTO neo_document_requests (id, workspace_id, instance_id, submission_id, created_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (workspace_id, instance_id, submission_id) DO NOTHING RETURNING id`,
    [requestId, input.workspaceId, input.instanceId, input.submissionId, now],
  );
  const existing = inserted ?? await tx.queryOne<{ id: string }>(
    "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  if (!existing) throw unavailable();
  const request = { ...input, requestId: existing.id };
  const view = await checklist(tx, request, requirements, now);
  await reserveInitiallyMissingDocuments(tx, request, view, now);
  if (inserted) {
    await auditDocument(tx, input.workspaceId, actor, "neo.document_request.opened", existing.id, {
      submissionId: input.submissionId, versionId: facts.version_id,
    });
  }
  return { id: existing.id, view };
}

export async function getNeoDocumentChecklist(db: AppDatabase, actorUserId: string, input: RequestRef, options?: { forResubmission: true }) {
  return await db.transaction(async (tx) => {
    const facts = await loadSubmissionFacts(tx, input, false);
    await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, facts.definition_id, "document.read");
    await requireDocumentRequest(tx, input);
    const requirements = await readRequirements(tx, input.workspaceId, facts);
    const fields = await checklist(tx, input, requirements, new Date().toISOString());
    return { versionId: facts.version_id, checklist: fields,
      ...(options?.forResubmission && {
        blockers: neoDocumentResubmissionBlockers(fields, JSON.parse(facts.answers_json)),
        browserAccessUnavailable: await isNeoBrowserCorrectionAccessUnavailable(tx, input, new Date().toISOString()),
      }) };
  });
}

export async function getPublicNeoDocumentChecklist(db: AppDatabase, input: RequestRef & { token: string }) {
  return await db.transaction(async (tx) => {
    await authorizeDocumentLink(tx, input, "status.read_own");
    const facts = await loadSubmissionFacts(tx, input, false);
    await requireDocumentRequest(tx, input);
    const requirements = await readRequirements(tx, input.workspaceId, facts);
    return { versionId: facts.version_id, checklist: await checklist(tx, input, requirements, new Date().toISOString()) };
  });
}

export async function getNeoRegistrationDocuments(
  db: AppDatabase, input: SubmissionRef & { token: string; allowExhausted?: boolean },
) {
  return await db.transaction(async (tx) => {
    const access = await resolveNeoPublicAccessToken(tx, {
      token: input.token, workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId,
      requiredCapability: "status.read_own", lockForRead: true, allowExhausted: input.allowExhausted,
    });
    const facts = await loadSubmissionFacts(tx, input, false);
    const request = await tx.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
      [input.workspaceId, input.instanceId, input.submissionId],
    );
    const now = new Date().toISOString();
    const hasUses = access.maxUses === undefined || access.usedCount < access.maxUses;
    return request && {
      requestId: request.id,
      canUpload: hasUses && access.capabilities.includes("document.upload") && registrationAcceptsDocuments(facts, now),
      items: await checklist(tx, { ...input, requestId: request.id }, await readRequirements(tx, input.workspaceId, facts), now),
    };
  });
}

export async function listNeoDocumentsForReview(
  db: AppDatabase, actorUserId: string, input: {
    workspaceId: string; instanceId: string; after?: string; limit?: number;
  },
) {
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (input.after !== undefined && !/^[a-f0-9-]{36}$/.test(input.after))) {
    throw new NeoDocumentCollectionError("conflict", "Supply a bounded review page and a valid cursor.");
  }
  return await db.transaction(async (tx) => {
    const instance = await tx.queryOne<{ definition_id: string }>(
      "SELECT definition_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2",
      [input.workspaceId, input.instanceId],
    );
    if (!instance) throw unavailable();
    await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, instance.definition_id, "document.review");
    const rows = await tx.query<{
      id: string; request_id: string; submission_id: string; field_key: string; created_at: string; valid_until: string;
      status: FileStatus; review_sequence: number; scan_state: RecordedClearance["scan_state"]; legacy_scan_reason: LegacyDocumentScanReason | null;
    }>(
      `SELECT revision.id, request.id AS request_id, request.submission_id,
         revision.field_key, revision.created_at, revision.valid_until, revision.review_sequence, revision.status,
         revision.scan_state, revision.legacy_scan_reason
       FROM neo_document_requests request
       JOIN neo_programme_submissions submission ON submission.workspace_id = request.workspace_id AND submission.id = request.submission_id
       JOIN neo_document_revisions revision ON revision.workspace_id = request.workspace_id AND revision.request_id = request.id
       WHERE request.workspace_id = $1 AND request.instance_id = $2 AND revision.id > $3
         AND (revision.status = 'awaiting_review'
           OR (revision.status IN ('accepted', 'replacement_requested') AND revision.scan_state IS NULL
             AND submission.status <> ALL($6::text[])))
         AND revision.replaced_at IS NULL AND revision.valid_until > $4
       ORDER BY revision.id LIMIT $5`,
      [input.workspaceId, input.instanceId, input.after ?? "", new Date().toISOString(), limit + 1, FINAL_SUBMISSION_STATUSES],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((row) => {
        const scan = legacyScanStatus(row);
        return {
          documentId: row.id, requestId: row.request_id, submissionId: row.submission_id,
          fieldKey: row.field_key, receivedAt: row.created_at, validUntil: row.valid_until,
          status: row.status, reviewSequence: row.review_sequence, ...(scan && { scan }),
        };
      }),
      nextCursor: rows.length > limit ? page.at(-1)?.id : undefined,
    };
  });
}

type DocumentCompletion = "complete" | "incomplete";
type ApplicantCompletion = { requestId: string; submissionId: string; completion: DocumentCompletion; canResubmitRecoveredForm?: true;
  documentBlockers?: ReturnType<typeof neoDocumentResubmissionBlockers>; browserAccessUnavailable?: true };

export function neoDocumentResubmissionBlockers(fields: readonly {
  fieldKey: string; label: string; required: boolean; expiredRecovery?: true; scan?: { state: string };
  documentId?: string; status: string;
}[], savedAnswers?: Record<string, unknown>): { fieldKey: string; label: string; message: string; applicantMayOmit?: boolean }[] {
  return fields.flatMap(({ fieldKey, label, required, expiredRecovery, scan, documentId, status }) => {
    const included = typeof savedAnswers?.[fieldKey] === "string";
    const staff = savedAnswers !== undefined;
    if (expiredRecovery) {
      if (required) return [{ fieldKey, label, message: "The file expired. A new copy is needed." }];
      return staff && included ? [{ fieldKey, label, message: "The file expired.", applicantMayOmit: true }] : [];
    }
    if (required || (staff && included)) {
      const message = scan?.state === "check_pending" ? "The file is waiting for a check."
        : scan?.state === "check_unresolved" ? "The file is unavailable while its check is reviewed."
          : status === "rejected" ? "Staff rejected this file."
            : staff && (!documentId || savedAnswers[fieldKey] !== documentId
              || (status !== "accepted" && status !== "awaiting_review")) ? "A checked copy is needed." : undefined;
      if (message) return [{ fieldKey, label, message, applicantMayOmit: !required && included }];
    }
    return [];
  });
}

export async function listNeoApplicantDocumentProgrammes(db: AppDatabase, actorUserId: string) {
  return await db.transaction(async (tx) => {
    const programmes = await tx.query<{
      workspace_id: string; workspace_name: string; definition_id: string; id: string; name: string;
    }>(
      `SELECT w.id AS workspace_id, w.name AS workspace_name, i.definition_id, i.id, i.name
       FROM neo_workspaces w
       JOIN neo_programme_instances i ON i.workspace_id = w.id
       JOIN neo_document_policies p ON p.workspace_id = i.workspace_id AND p.version_id = i.version_id
       WHERE w.status = 'active' AND (w.owner_user_id = $1 OR EXISTS (
         SELECT 1 FROM neo_workspace_members m WHERE m.workspace_id = w.id AND m.user_id = $1 AND m.status = 'active'
       ))
       ORDER BY w.id, i.definition_id, i.name, i.id`,
      [actorUserId],
    );
    const allowed = new Map<string, boolean>();
    const links: Array<{ workspaceId: string; workspaceName: string; instanceId: string; name: string }> = [];
    for (const programme of programmes) {
      const { workspace_id: workspaceId, workspace_name: workspaceName, definition_id: definitionId, id: instanceId, name } = programme;
      const key = `${workspaceId}/${definitionId}`;
      if (!allowed.has(key)) {
        try {
          await authorizeDocumentReviewer(tx, actorUserId, workspaceId, definitionId, "document.read");
          allowed.set(key, true);
        } catch (error) {
          if (!(error instanceof NeoTenantIsolationError)) throw error;
          allowed.set(key, false);
        }
      }
      if (allowed.get(key)) links.push({ workspaceId, workspaceName, instanceId, name });
    }
    return links;
  });
}

// The limit caps submissions checked per page. A filtered page can be empty and still have a next cursor.
export async function listNeoDocumentApplicants(db: AppDatabase, actorUserId: string, input: {
  workspaceId: string; instanceId: string; completion?: DocumentCompletion; after?: string; limit?: number;
}) {
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || (input.after !== undefined && !/^[a-f0-9-]{36}$/.test(input.after))
    || (input.completion !== undefined && input.completion !== "complete" && input.completion !== "incomplete")) {
    throw new NeoDocumentCollectionError("conflict", "Supply a bounded applicant page, a valid cursor and a valid completion filter.");
  }

  return await db.transaction(async (tx) => {
    const instance = await loadDocumentProgramme(tx, input, false);
    await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, instance.definition_id, "document.read");

    const rows = await tx.query<{ id: string; submission_id: string }>(
      `SELECT id, submission_id FROM neo_document_requests
       WHERE workspace_id = $1 AND instance_id = $2 AND submission_id > $3 ORDER BY submission_id LIMIT $4`,
      [input.workspaceId, input.instanceId, input.after ?? "", limit + 1],
    );
    if (!rows.length) return { items: [], nextCursor: undefined };

    const now = new Date().toISOString();
    const policy = await loadDocumentPolicyDefinition(tx, input.workspaceId, instance.version_id);
    const page = rows.slice(0, limit);
    const submissions = await loadDocumentSubmissions(tx, input, page.map((row) => row.submission_id));
    const files = await loadChecklistFiles(tx, input.workspaceId, page.map((row) => row.id), now);
    const listed = page.flatMap((row) => {
      const submission = submissions.get(row.submission_id);
      if (!submission) throw unavailable();
      const fields = checklistFields(files.get(row.id)!, projectDocumentRequirements(policy, submission), now);
      const completion: DocumentCompletion = fields.some(({ required, status, scan }) => required && (status !== "accepted" || scan)) ? "incomplete" : "complete";
      return input.completion === undefined || input.completion === completion ? [{ row, submission, fields, completion }] : [];
    });

    const returned = listed.filter(({ submission }) =>
      submission.submission_status === "changes_requested" && submission.form_key && instance.programme_status === "open");
    const corrections = await readNeoDocumentCorrectionsBySubmission(tx, input, returned.map(({ row }) => row.submission_id));
    const blockers = new Map(returned.filter(({ row }) => corrections.has(row.submission_id)).map(({ row, submission, fields }) =>
      [row.submission_id, neoDocumentResubmissionBlockers(fields, JSON.parse(submission.answers_json))]));
    const withoutAccess = await listNeoBrowserCorrectionAccessUnavailable(tx, input,
      [...blockers].filter(([id, found]) => found.length || !corrections.get(id)!.canResubmit).map(([id]) => id), now);
    const canManage = blockers.size > 0 && await canManageProgramme(tx, actorUserId, input);

    const items = listed.map(({ row, completion }) => {
      const item: ApplicantCompletion = { requestId: row.id, submissionId: row.submission_id, completion };
      const correction = corrections.get(row.submission_id);
      const found = blockers.get(row.submission_id) ?? [];
      if (withoutAccess.has(row.submission_id)) item.browserAccessUnavailable = true;
      if (found.length) item.documentBlockers = found;
      if (canManage && correction?.recovery && correction.canResubmit && !found.length) item.canResubmitRecoveredForm = true;
      return item;
    });
    return { items, nextCursor: rows.length > limit ? page.at(-1)?.submission_id : undefined };
  });
}

async function canManageProgramme(db: AppDatabase, actorUserId: string, { workspaceId, instanceId }: { workspaceId: string; instanceId: string }) {
  try {
    await resolveNeoProgrammeTenantContext(db, { workspaceId, actorUserId, permission: "programme.manage" }, { instanceId });
    return true;
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError)) throw error;
    return false;
  }
}

export async function exportNeoDocumentChecklist(db: AppDatabase, actorUserId: string, input: RequestRef) {
  return await db.transaction(async (tx) => {
    const view = await getNeoDocumentChecklist(tx, actorUserId, input);
    await auditDocument(tx, input.workspaceId, { type: "user", userId: actorUserId }, "neo.document_checklist.exported",
      input.requestId, { fieldCount: view.checklist.length });
    return {
      requestId: input.requestId, submissionId: input.submissionId, versionId: view.versionId,
      documents: view.checklist.map(({ fieldKey, label, required, status, documentId, validUntil, scan }) => ({
        fieldKey, label, required, status, ...(documentId ? { documentId, validUntil } : {}), ...(scan && { scan }),
      })),
    };
  });
}

type ChecklistFile = Omit<DocumentRevisionSummary, "valid_until"> & LegacyScanFields & {
  request_id: string; valid_until: string | null; submission_status: string; expired_recovery: boolean;
};

async function checklist(
  db: AppDatabase, input: RequestRef, requirements: ReturnType<typeof projectNeoDocumentRequirements>, now: string,
) {
  const files = await loadChecklistFiles(db, input.workspaceId, [input.requestId], now);
  return checklistFields(files.get(input.requestId)!, requirements, now);
}

async function loadChecklistFiles(db: AppDatabase, workspaceId: string, requestIds: string[], now: string) {
  const expiredRecovery = neoExpiredRecoveredDocument("$3");
  const files = await db.query<ChecklistFile>(
    `SELECT revision.request_id, revision.id, revision.field_key, revision.review_sequence, revision.scan_state, revision.legacy_scan_reason,
       submission.status AS submission_status, COALESCE(${expiredRecovery}, FALSE) AS expired_recovery,
       CASE WHEN revision.status IN ('purge_pending', 'purged') OR ${expiredRecovery} THEN 'replacement_requested' ELSE revision.status END AS status,
       CASE WHEN revision.status NOT IN ('purge_pending', 'purged') THEN revision.valid_until END AS valid_until
     FROM neo_document_revisions revision
     JOIN neo_document_requests request ON request.workspace_id = revision.workspace_id AND request.id = revision.request_id
     JOIN neo_programme_submissions submission ON submission.workspace_id = request.workspace_id AND submission.id = request.submission_id
     WHERE revision.workspace_id = $1 AND revision.request_id = ANY($2::text[]) AND (${neoCurrentDocument} OR ${expiredRecovery})`,
    [workspaceId, requestIds, now],
  );
  const byRequest = new Map<string, ChecklistFile[]>(requestIds.map((id) => [id, []]));
  for (const file of files) byRequest.get(file.request_id)!.push(file);
  return byRequest;
}

function checklistFields(files: ChecklistFile[], requirements: ReturnType<typeof projectNeoDocumentRequirements>, now: string) {
  const byField = new Map(files.map((file) => [file.field_key, file]));
  return requirements.filter(({ applicable }) => applicable).map((requirement) => {
    const file = byField.get(requirement.fieldKey);
    const available = file?.valid_until && file.valid_until > now;
    const scan = file && !FINAL_SUBMISSION_STATUSES.includes(file.submission_status)
      && (available || file.legacy_scan_reason) ? legacyScanStatus(file) : undefined;
    return {
      fieldKey: requirement.fieldKey, label: requirement.label, required: requirement.required,
      allowedMimeTypes: requirement.allowedMimeTypes, maxFileSizeBytes: requirement.maxFileSizeBytes,
      status: file && (available || file.status === "replacement_requested") ? file.status : "missing" as const,
      ...(file ? { currentRevisionId: file.id } : {}),
      ...(file?.expired_recovery && { expiredRecovery: true as const }),
      ...(scan && { scan }),
      ...(available ? { documentId: file.id, validUntil: file.valid_until, reviewSequence: file.review_sequence } : {}),
    };
  });
}

async function loadSubmissionFacts(db: AppDatabase, input: SubmissionRef, lock: boolean): Promise<SubmissionDocumentFacts> {
  const instance = await loadDocumentProgramme(db, input, lock);
  const submission = await loadDocumentSubmission(db, input, lock);
  return { ...instance, ...submission };
}

async function loadDocumentProgramme(db: AppDatabase, input: Pick<SubmissionRef, "workspaceId" | "instanceId">, lock: boolean) {
  const instance = await db.queryOne<Pick<SubmissionDocumentFacts, "definition_id" | "version_id" | "programme_status" | "closes_at">>(
    `SELECT i.definition_id, i.version_id, i.status AS programme_status, i.closes_at FROM neo_programme_instances i
     JOIN neo_workspaces w ON w.id = i.workspace_id
     WHERE i.workspace_id = $1 AND i.id = $2 AND w.status = 'active'${lock ? " FOR UPDATE OF i" : ""}`,
    [input.workspaceId, input.instanceId],
  );
  if (!instance) throw unavailable();
  return instance;
}

type DocumentSubmission = Pick<SubmissionDocumentFacts, "record_key" | "answers_json" | "submission_status" | "submitted_at" | "form_key">;
const documentSubmissionSql = `s.record_key, s.answers_json, s.status AS submission_status, s.submitted_at, draft.form_key FROM neo_programme_submissions s
     LEFT JOIN neo_form_drafts draft ON draft.workspace_id = s.workspace_id AND draft.instance_id = s.instance_id AND draft.submission_id = s.id
     WHERE s.workspace_id = $1 AND s.instance_id = $2 AND s.id =`;

async function loadDocumentSubmissions(db: AppDatabase, input: Pick<SubmissionRef, "workspaceId" | "instanceId">, submissionIds: string[]) {
  const rows = await db.query<DocumentSubmission & { id: string }>(
    `SELECT s.id, ${documentSubmissionSql} ANY($3::text[])`, [input.workspaceId, input.instanceId, submissionIds],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

async function loadDocumentSubmission(db: AppDatabase, input: SubmissionRef, lock: boolean) {
  const submission = await db.queryOne<DocumentSubmission>(
    `SELECT ${documentSubmissionSql} $3${lock ? " FOR UPDATE OF s" : ""}`,
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  if (!submission) throw unavailable();
  return submission;
}

async function authorizeDocumentLink(
  db: AppDatabase, input: RequestRef & { token: string },
  capability: "status.read_own" | "document.upload" | "document.download_own",
  consume = false,
) {
  const access = await resolveNeoPublicAccessToken(db, {
    token: input.token, workspaceId: input.workspaceId, scopeType: "document_request", scopeRef: input.requestId,
    requiredCapability: capability, lockForRead: !consume, consume,
  });
  const workspace = await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [access.workspaceId]);
  if (!workspace) throw unavailable();
  return access;
}

async function requireDocumentRequest(db: AppDatabase, input: RequestRef) {
  const request = await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND id = $4",
    [input.workspaceId, input.instanceId, input.submissionId, input.requestId],
  );
  if (!request) throw unavailable();
}

function findPolicy(db: AppDatabase, workspaceId: string, versionId: string) {
  return db.queryOne<PolicyRow>(
    "SELECT rules_json, sealed_at FROM neo_document_policies WHERE workspace_id = $1 AND version_id = $2",
    [workspaceId, versionId],
  );
}

async function readPolicy(db: AppDatabase, workspaceId: string, versionId: string): Promise<PolicyRow> {
  const policy = await findPolicy(db, workspaceId, versionId);
  if (!policy) throw new NeoDocumentCollectionError("unavailable", "Seal a policy for the published version before collecting files.");
  return policy;
}

async function readRequirements(db: AppDatabase, workspaceId: string, facts: SubmissionDocumentFacts) {
  return projectDocumentRequirements(await loadDocumentPolicyDefinition(db, workspaceId, facts.version_id), facts);
}

async function loadDocumentPolicyDefinition(db: AppDatabase, workspaceId: string, versionId: string) {
  const policy = await readPolicy(db, workspaceId, versionId);
  const { compiled } = await loadNeoApplicationDefinitionVersion(db, { workspaceId, versionId });
  return { definition: compiled.definition, rules: JSON.parse(policy.rules_json) as NeoDocumentRule[] };
}

function projectDocumentRequirements<Rule extends Pick<NeoDocumentRule, "recordKey" | "fieldKey">>(
  { definition, rules }: { definition: NeoApplicationDefinition; rules: readonly Rule[] },
  facts: Pick<SubmissionDocumentFacts, "record_key" | "answers_json" | "form_key">,
) {
  if (!facts.form_key) return projectNeoDocumentRequirements(definition, rules, facts.record_key, JSON.parse(facts.answers_json));
  const form = definition.forms.find(({ key, recordKey }) => key === facts.form_key && recordKey === facts.record_key);
  if (!form) throw unavailable();
  const fields = new Set(form.sections.flatMap((section) => section.repeatable ? [] : section.fields));
  return projectNeoDocumentRequirements(definition, rules.filter(({ fieldKey }) => fields.has(fieldKey)),
    facts.record_key, JSON.parse(facts.answers_json));
}

export async function refreshNeoMissingDocumentReminders(db: AppDatabase, input: SubmissionRef, now: string): Promise<void> {
  const request = await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_document_requests WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  if (!request) return;
  const ref = { ...input, requestId: request.id };
  const facts = await loadSubmissionFacts(db, input, false);
  const requirements = await readRequirements(db, input.workspaceId, facts);
  await reserveInitiallyMissingDocuments(db, ref, await checklist(db, ref, requirements, now), now);
}

async function reserveInitiallyMissingDocuments(
  db: AppDatabase, input: RequestRef, view: Awaited<ReturnType<typeof checklist>>, now: string,
) {
  for (const field of view) {
    if (!field.required || field.status !== "missing" || field.currentRevisionId) continue;
    const hadFile = await db.queryOne(
      "SELECT 1 FROM neo_document_revisions WHERE workspace_id = $1 AND request_id = $2 AND field_key = $3 AND finalized_at IS NOT NULL",
      [input.workspaceId, input.requestId, field.fieldKey],
    );
    if (!hadFile) await reserveDocumentReminder(db, input, field.fieldKey, "missing", now);
  }
}

async function reserveDocumentReminder(
  db: AppDatabase, input: RequestRef, fieldKey: string, purpose: "missing" | "expires_soon" | "replacement_requested",
  dueAt: string, revisionId?: string, reviewSequence?: number,
) {
  const id = createHash("sha256").update(JSON.stringify([
    input.workspaceId, input.requestId, fieldKey, purpose, revisionId ?? null, reviewSequence ?? null,
  ])).digest("hex");
  await db.execute(
    `INSERT INTO neo_document_reminders (id, workspace_id, request_id, field_key, revision_id, review_sequence, purpose, due_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
    [id, input.workspaceId, input.requestId, fieldKey, revisionId ?? null, reviewSequence ?? null, purpose, dueAt, new Date().toISOString()],
  );
}

async function auditDocument(
  db: AppDatabase, workspaceId: string, actor: { type: "user"; userId: string } | { type: "public_token" | "system" },
  action: string, subjectId: string, metadata: Record<string, unknown>,
) {
  await recordNeoWorkspaceAuditEvent(db, { workspaceId, actor, action, subjectType: "neo_document_collection", subjectId, metadata });
}

function unavailable() {
  return new NeoDocumentCollectionError("not_found", "The document request is unavailable.");
}

export function uploadPublicNeoDocument(db: AppDatabase, input: PublicUpload, services: DocumentUploadServices) {
  return uploadDocument(db, input, services);
}

export function uploadNeoRegistrationDocument(
  db: AppDatabase, input: RegistrationUpload, services: DocumentUploadServices, bindToDraft: (tx: AppDatabase, documentId: string) => Promise<void>,
) {
  return uploadDocument(db, input, services, bindToDraft);
}

function registrationAcceptsDocuments(facts: SubmissionDocumentFacts, now: string) {
  return Boolean(facts.form_key && facts.programme_status === "open" && (!facts.closes_at || facts.closes_at > now)
    && (facts.submission_status === "draft" || facts.submission_status === "changes_requested"));
}

type Upload = PublicUpload | RegistrationUpload;

async function authorizeRegistrationForm(db: AppDatabase, input: Upload) {
  if (input.formToken === undefined) return;
  await resolveNeoRegistrationFormAccess(db, { ...input, token: input.formToken });
}

async function authorizeDocumentUpload(db: AppDatabase, input: Upload, consume = false) {
  if (input.formToken === undefined) return await authorizeDocumentLink(db, input, "document.upload", consume);
  const access = await resolveNeoPublicAccessToken(db, {
    token: input.token, workspaceId: input.workspaceId, ...neoDocumentUploadTokenScope(input),
    requiredCapability: "document.upload", lockForRead: !consume, consume,
  });
  if (!access.capabilities.includes("status.read_own")) throw unavailable();
  await authorizeRegistrationForm(db, input);
  return access;
}

async function uploadDocument(
  db: AppDatabase, input: Upload, services: DocumentUploadServices, bindToDraft?: (tx: AppDatabase, documentId: string) => Promise<void>,
) {
  if (typeof input.operationKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.operationKey)) {
    throw new NeoDocumentCollectionError("conflict", "A valid upload operation key is required.");
  }
  const upload = prepareDocumentFile(input.file);
  const hash = documentDigest(upload.data);
  const reservation = await db.transaction(async (tx) => {
    const receipt = await readUploadRetry(tx, input, upload, hash);
    if (receipt) return { receipt } as const;
    const access = await authorizeDocumentUpload(tx, input);
    const facts = await loadSubmissionFacts(tx, input, true);
    await requireDocumentRequest(tx, input);
    const requirement = await requireUploadQuestion(tx, input, facts, upload);
    const existing = await tx.queryOne<DocumentRevision>(
      "SELECT * FROM neo_document_revisions WHERE workspace_id = $1 AND request_id = $2 AND operation_key = $3",
      [input.workspaceId, input.requestId, input.operationKey],
    );
    if (existing) {
      if (existing.uploaded_by_token_id !== access.id) throw unavailable();
      assertUploadIdentity(existing, input, upload, hash);
      if (existing.status !== "staging") throw unavailable();
      return { staged: existing } as const;
    }
    await confirmCurrentDocument(tx, input, facts);
    const now = new Date();
    const documentId = randomUUID();
    const storageKey = tenantScopedStorageKey({ tenantId: input.workspaceId }, `documents/${documentId}`);
    const created = await tx.queryOne<DocumentRevision>(
      `INSERT INTO neo_document_revisions
       (id, workspace_id, request_id, field_key, operation_key, content_hash, status, storage_key, uploaded_by_token_id,
        display_name, content_type, size_bytes, created_at, valid_until, retain_until, replaces_revision_id, scan_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'staging', $7, $8, $9, $10, $11, $12, $13, $14, $15, 'pending')
       RETURNING *`,
      [documentId, input.workspaceId, input.requestId, input.fieldKey, input.operationKey, hash, storageKey, access.id,
        upload.fileName, upload.contentType, upload.data.byteLength, now.toISOString(),
        new Date(now.getTime() + requirement.validityDays * DAY_MS).toISOString(),
        new Date(now.getTime() + requirement.retentionDays * DAY_MS).toISOString(),
        input.expectedRevisionId ?? null],
    );
    if (!created) throw unavailable();
    return { staged: created } as const;
  });
  if (reservation.receipt) return reservation.receipt;
  const { staged } = reservation;
  return await db.withAdvisoryLock(`neo-document-blob:${staged.id}`, async () => {
    const receipt = await readUploadRetry(db, input, upload, hash);
    if (receipt) return receipt;
    const current = await db.transaction(async (tx) => {
      await authorizeDocumentUpload(tx, input);
      return await loadDocumentRevision(tx, input, staged.id);
    });
    if (current.status !== "staging") throw unavailable();
    if (!current.storage_key || current.valid_until <= new Date().toISOString()) throw unavailable();
    if (current.scan_state === "infected" || current.scan_state === "rejected" || current.scan_state === "unsupported") {
      throw new NeoDocumentClearanceError(current.scan_state);
    }
    if (current.scan_attempts >= MAX_DOCUMENT_SCAN_ATTEMPTS) throw new NeoDocumentClearanceError("exhausted");
    const inspect = services.inspect;
    await db.execute(
      `UPDATE neo_document_revisions SET scan_state = $4, scan_attempts = scan_attempts + $5
       WHERE workspace_id = $1 AND request_id = $2 AND id = $3 AND status = 'staging'`,
      [input.workspaceId, input.requestId, staged.id, inspect ? "pending" : "unavailable", inspect ? 1 : 0],
    );
    if (!inspect) throw new NeoDocumentClearanceError("unavailable");
    const scan = await inspectDocument(upload, inspect);
    if (scan !== "accepted") {
      await db.execute(
        `UPDATE neo_document_revisions SET scan_state = $4,
           scan_attempts = scan_attempts - CASE WHEN $4::text = 'unavailable' THEN 1 ELSE 0 END
         WHERE workspace_id = $1 AND request_id = $2 AND id = $3 AND status = 'staging'`,
        [input.workspaceId, input.requestId, staged.id, scan],
      );
      throw new NeoDocumentClearanceError(scan);
    }
    if (!current.capacity_reserved) {
      await db.transaction(async (tx) => {
        await authorizeDocumentUpload(tx, input);
        const quota = await meterNeoSandboxOperation(tx, {
          workspaceId: input.workspaceId, source: "neo_document_upload", operationId: staged.id,
          metric: "storage_bytes", delta: upload.data.byteLength,
        });
        if (quota && !quota.allowed) throw new NeoBillingEntitlementError(quota.reason);
        await tx.execute("UPDATE neo_document_revisions SET capacity_reserved = TRUE WHERE workspace_id = $1 AND id = $2",
          [input.workspaceId, staged.id]);
      });
    }
    const key = assertNeoCoreTenantStorageKey({ tenantId: input.workspaceId }, current.storage_key);
    await storeDocumentOnce(services.storage, key, upload, hash);
    return await db.transaction(async (tx) => {
      const access = await authorizeDocumentUpload(tx, input, true);
      const facts = await loadSubmissionFacts(tx, input, true);
      const requirement = await requireUploadQuestion(tx, input, facts, upload);
      const prior = await confirmCurrentDocument(tx, input, facts);
      const now = new Date().toISOString();
      if (current.valid_until <= now) throw unavailable();
      const correctionAt = prior?.replacement_requested && input.formToken !== undefined ? facts.submitted_at : null;
      if (prior) {
        await tx.execute(
          "UPDATE neo_document_revisions SET replaced_at = $1 WHERE workspace_id = $2 AND request_id = $3 AND id = $4",
          [now, input.workspaceId, input.requestId, prior.id],
        );
      }
      const finalized = await tx.queryOne<DocumentRevision>(
        `UPDATE neo_document_revisions SET status = 'awaiting_review', finalized_at = $5, scan_state = 'accepted', scan_digest = $6,
           legacy_copy_satisfied_at = $8
         WHERE workspace_id = $1 AND request_id = $2 AND id = $3 AND uploaded_by_token_id = $4
           AND status = 'staging' AND scan_state = 'pending' AND storage_key = $7 AND content_hash = $6 RETURNING *`,
        [input.workspaceId, input.requestId, staged.id, access.id, now, hash, key, correctionAt],
      );
      if (!finalized) throw unavailable();
      await bindToDraft?.(tx, finalized.id);
      if (requirement.remindBeforeDays !== undefined) {
        const dueAt = new Date(Date.parse(finalized.valid_until) - requirement.remindBeforeDays * DAY_MS).toISOString();
        await reserveDocumentReminder(tx, input, input.fieldKey, "expires_soon", dueAt, finalized.id);
      }
      if (requirement.required || correctionAt) {
        await reserveDocumentReminder(tx, input, input.fieldKey, "missing", finalized.valid_until, finalized.id);
      }
      await auditDocument(tx, input.workspaceId, { type: "public_token" }, "neo.document.uploaded", finalized.id, {
        requestId: input.requestId, fieldKey: input.fieldKey, priorRevisionId: prior?.id ?? null,
      });
      return projectUploadReceipt(finalized);
    });
  });
}

type UploadIdentity = {
  field_key: string; content_hash: string | null; content_type: string | null; display_name: string | null; replaces_revision_id: string | null;
};

function assertUploadIdentity(existing: UploadIdentity, input: Upload, upload: IncomingUploadFile, hash: string): void {
  if (existing.field_key !== input.fieldKey || existing.content_hash !== hash || existing.content_type !== upload.contentType
    || existing.display_name !== upload.fileName || existing.replaces_revision_id !== (input.expectedRevisionId ?? null)) {
    throw new NeoDocumentCollectionError("conflict", "This upload operation belongs to a different file or revision.");
  }
}

async function readUploadRetry(db: AppDatabase, input: Upload, upload: IncomingUploadFile, hash: string) {
  const receipt = input.formToken === undefined
    ? await readNeoPublicDocumentUploadReceipt(db, input)
    : await db.transaction(async (tx) => {
      const saved = await readNeoPublicDocumentUploadReceipt(tx, input);
      await authorizeRegistrationForm(tx, input);
      return saved;
    });
  if (!receipt) return undefined;
  assertUploadIdentity(receipt, input, upload, hash);
  requireDocumentClearance(await loadDocumentRevision(db, input, receipt.id));
  return projectUploadReceipt(receipt);
}

async function requireUploadQuestion(db: AppDatabase, input: Upload, facts: SubmissionDocumentFacts, file: IncomingUploadFile) {
  if (input.formToken !== undefined && !registrationAcceptsDocuments(facts, new Date().toISOString())) throw unavailable();
  const requirements = await readRequirements(db, input.workspaceId, facts);
  const requirement = requirements.find(({ fieldKey, applicable }) => fieldKey === input.fieldKey && applicable);
  if (!requirement) throw unavailable();
  if (!requirement.allowedMimeTypes.includes(file.contentType) || file.data.byteLength > requirement.maxFileSizeBytes) {
    throw new NeoDocumentCollectionError("invalid_file", "The document type or size is outside the published limits.");
  }
  return requirement;
}

function prepareDocumentFile(file: IncomingUploadFile): IncomingUploadFile {
  if (!Buffer.isBuffer(file.data) || file.data.byteLength === 0 || file.data.byteLength > MAX_DOCUMENT_BYTES) {
    throw new NeoDocumentCollectionError("invalid_file", "The document file size is outside the allowed range.");
  }
  const contentType = typeof file.contentType === "string" ? file.contentType.trim().toLowerCase().split(";", 1)[0] ?? "" : "";
  if (!looksLikeContentType(file.data, contentType)) {
    throw new NeoDocumentCollectionError("invalid_file", "The file content does not match the selected document type.");
  }
  const suppliedName = typeof file.fileName === "string" ? file.fileName : "";
  const fileName = suppliedName.split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 200) || "document";
  return { contentType, fileName, data: Buffer.from(file.data) };
}

async function storeDocumentOnce(storage: UploadStorage, key: string, file: IncomingUploadFile, expectedHash: string) {
  let stored: Buffer;
  try {
    stored = await storage.get(key);
  } catch (error) {
    const reason = error as { code?: string; name?: string };
    if (reason.code !== "ENOENT" && !["NoSuchKey", "NotFound"].includes(reason.name ?? "")) throw error;
    await storage.put(key, { contentType: file.contentType, data: file.data });
    stored = await storage.get(key);
  }
  if (documentDigest(stored) !== expectedHash) {
    throw new NeoDocumentCollectionError("conflict", "The staged file does not match the requested upload.");
  }
}

async function confirmCurrentDocument(db: AppDatabase, input: Upload, facts: SubmissionDocumentFacts) {
  const expiredRecovery = neoExpiredRecoveredDocument("$4");
  const current = await db.queryOne<{ id: string; replacement_requested: boolean }>(
    `SELECT revision.id, (revision.status IN ('replacement_requested', 'purge_pending', 'purged')
       OR ${expiredRecovery}) AS replacement_requested
     FROM neo_document_revisions revision
     JOIN neo_document_requests request ON request.workspace_id = revision.workspace_id AND request.id = revision.request_id
     JOIN neo_programme_submissions submission ON submission.workspace_id = request.workspace_id AND submission.id = request.submission_id
     WHERE revision.workspace_id = $1 AND revision.request_id = $2 AND revision.field_key = $3
       AND (${neoCurrentDocument} OR ${expiredRecovery}) FOR UPDATE OF revision`,
    [input.workspaceId, input.requestId, input.fieldKey, new Date().toISOString()],
  );
  if (current?.id !== input.expectedRevisionId) {
    throw new NeoDocumentCollectionError("conflict", "The document changed. Check the current revision before replacing it.");
  }
  if (input.formToken !== undefined && facts.submitted_at
    && !current?.replacement_requested) throw unavailable();
  return current;
}

async function loadDocumentRevision(db: AppDatabase, input: RequestRef, documentId: string, lock = false): Promise<DocumentRevision> {
  const row = await db.queryOne<DocumentRevision>(
    `SELECT * FROM neo_document_revisions WHERE workspace_id = $1 AND request_id = $2 AND id = $3${lock ? " FOR UPDATE" : ""}`,
    [input.workspaceId, input.requestId, documentId],
  );
  if (!row) throw unavailable();
  return row;
}

function projectUploadReceipt(revision: { id: string; field_key: string; status: string; valid_until: string }) {
  if (!["awaiting_review", "accepted", "rejected", "replacement_requested"].includes(revision.status)) throw unavailable();
  return { documentId: revision.id, fieldKey: revision.field_key, status: revision.status, validUntil: revision.valid_until };
}

export async function reviewNeoDocument(
  db: AppDatabase,
  actorUserId: string,
  input: RequestRef & {
    documentId: string; expectedStatus: FileStatus; expectedReviewSequence: number;
    decision: "accepted" | "rejected" | "replacement_requested";
  },
) {
  if (!Number.isInteger(input.expectedReviewSequence) || input.expectedReviewSequence < 0) {
    throw new NeoDocumentCollectionError("conflict", "Open the current document review before deciding.");
  }
  return await db.transaction(async (tx) => {
    const located = await loadSubmissionFacts(tx, input, false);
    const actor = await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, located.definition_id, "document.review");
    const facts = await loadSubmissionFacts(tx, input, true);
    await requireDocumentRequest(tx, input);
    const revision = await loadDocumentRevision(tx, input, input.documentId, true);
    const now = new Date().toISOString();
    const expiredRecovery = input.decision === "replacement_requested" && facts.submission_status === "changes_requested"
      && facts.submitted_at && revision.legacy_copy_satisfied_at && revision.legacy_copy_satisfied_at >= facts.submitted_at
      && (revision.status === "accepted" || revision.status === "awaiting_review");
    if (revision.replaced_at || (revision.valid_until <= now && !expiredRecovery)
      || ["staging", "purge_pending", "purged"].includes(revision.status)) throw unavailable();
    if (input.decision === "accepted") requireDocumentClearance(revision);
    if (revision.status === input.decision && revision.review_sequence === input.expectedReviewSequence + 1) {
      const replay = await tx.queryOne(
        `SELECT id FROM neo_document_review_events
         WHERE workspace_id = $1 AND request_id = $2 AND revision_id = $3 AND review_sequence = $4
           AND reviewer_user_id = $5 AND decision = $6`,
        [input.workspaceId, input.requestId, revision.id, revision.review_sequence, actor.actorUserId, input.decision],
      );
      if (replay) return { ...projectUploadReceipt(revision), reviewSequence: revision.review_sequence };
    }
    if (revision.status !== input.expectedStatus || revision.review_sequence !== input.expectedReviewSequence) {
      throw new NeoDocumentCollectionError("conflict", "The document decision changed. Review the latest status.");
    }
    if (revision.status === input.decision && !revision.legacy_copy_prior_status) {
      return { ...projectUploadReceipt(revision), reviewSequence: revision.review_sequence };
    }
    const reviewed = await tx.queryOne<DocumentRevision>(
      `UPDATE neo_document_revisions SET status = $1, review_sequence = review_sequence + 1,
         legacy_copy_prior_status = NULL,
         legacy_copy_satisfied_at = CASE WHEN $1 = 'rejected' THEN NULL ELSE legacy_copy_satisfied_at END
       WHERE workspace_id = $2 AND request_id = $3 AND id = $4 RETURNING *`,
      [input.decision, input.workspaceId, input.requestId, input.documentId],
    );
    if (!reviewed) throw unavailable();
    await tx.execute(
      `INSERT INTO neo_document_review_events (id, workspace_id, request_id, revision_id, reviewer_user_id, decision, review_sequence, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [randomUUID(), input.workspaceId, input.requestId, input.documentId, actor.actorUserId, input.decision, reviewed.review_sequence, now],
    );
    if (input.decision === "replacement_requested") {
      if (expiredRecovery && revision.valid_until <= now) await tx.execute(
        `DELETE FROM neo_document_reminders WHERE workspace_id = $1 AND request_id = $2 AND revision_id = $3 AND purpose = 'missing'`,
        [input.workspaceId, input.requestId, revision.id],
      );
      await reserveDocumentReminder(tx, input, revision.field_key, "replacement_requested", now, revision.id, reviewed.review_sequence);
    }
    await auditDocument(tx, input.workspaceId, { type: "user", userId: actor.actorUserId }, "neo.document.reviewed", reviewed.id, {
      requestId: input.requestId, fieldKey: revision.field_key, decision: input.decision,
    });
    return { ...projectUploadReceipt(reviewed), reviewSequence: reviewed.review_sequence };
  });
}

type DocumentRead = RequestRef & { documentId: string };

export async function readPublicNeoDocument(db: AppDatabase, storage: UploadStorage, input: DocumentRead & { token: string }) {
  return await readDocumentFile(db, storage, input, async (tx, final) => {
    await authorizeDocumentLink(tx, input, "document.download_own", final);
    return { type: "public_token" as const };
  }, true);
}

export async function readNeoDocumentForReviewer(db: AppDatabase, storage: UploadStorage, actorUserId: string, input: DocumentRead) {
  return await readDocumentFile(db, storage, input, async (tx) => {
    const facts = await loadSubmissionFacts(tx, input, false);
    const actor = await authorizeDocumentReviewer(tx, actorUserId, input.workspaceId, facts.definition_id, "document.read");
    return { type: "user" as const, userId: actor.actorUserId };
  }, false);
}

async function readDocumentFile(
  db: AppDatabase, storage: UploadStorage, input: DocumentRead,
  authorize: (tx: AppDatabase, final: boolean) => Promise<{ type: "user"; userId: string } | { type: "public_token" }>,
  currentOnly: boolean,
) {
  const verified = await db.transaction(async (tx) => {
    await authorize(tx, false);
    return await requireReadableDocument(tx, input, currentOnly);
  });
  const key = assertNeoCoreTenantStorageKey({ tenantId: input.workspaceId }, verified.storageKey);
  const data = Buffer.from(await storage.get(key));
  const digest = documentDigest(data);
  const confirmed = await db.transaction(async (tx) => {
    const actor = await authorize(tx, true);
    const file = await requireReadableDocument(tx, input, currentOnly, true);
    if (file.storageKey !== verified.storageKey || file.contentHash !== verified.contentHash || digest !== file.contentHash) {
      throw new NeoDocumentClearanceError("changed");
    }
    await auditDocument(tx, input.workspaceId, actor, "neo.document.opened", input.documentId, { requestId: input.requestId });
    return file;
  });
  return { data, fileName: confirmed.displayName, contentType: confirmed.contentType };
}

async function requireReadableDocument(db: AppDatabase, input: DocumentRead, currentOnly: boolean, lock = false) {
  await requireDocumentRequest(db, input);
  const facts = await loadSubmissionFacts(db, input, false);
  const revision = await loadDocumentRevision(db, input, input.documentId, lock);
  if (!revision.storage_key || !revision.content_hash || !revision.display_name || !revision.content_type || revision.valid_until <= new Date().toISOString()
    || (currentOnly && revision.replaced_at) || ["purge_pending", "purged"].includes(revision.status)) throw unavailable();
  const contentHash = requireDocumentClearance(revision);
  if (revision.status === "staging") throw unavailable();
  if (currentOnly) {
    const requirements = await readRequirements(db, input.workspaceId, facts);
    if (!requirements.some(({ fieldKey, applicable }) => fieldKey === revision.field_key && applicable)) throw unavailable();
  }
  return { storageKey: revision.storage_key, contentHash, displayName: revision.display_name, contentType: revision.content_type };
}

export const lookupNeoFormDocuments: NeoFormUploadLookup = async (db, scope) => {
  const rows = await db.query<{ id: string; field_key: string; display_name: string; content_type: string; size_bytes: number }>(
    `SELECT revision.id, revision.field_key, revision.display_name, revision.content_type, revision.size_bytes
     FROM neo_document_requests request
     JOIN neo_document_revisions revision ON revision.workspace_id = request.workspace_id AND revision.request_id = request.id
     WHERE request.workspace_id = $1 AND request.instance_id = $2 AND request.submission_id = $3
       AND revision.status IN ('awaiting_review', 'accepted') AND revision.replaced_at IS NULL
       AND revision.valid_until > $4 AND revision.scan_state = 'accepted' FOR SHARE OF revision`,
    [scope.workspaceId, scope.instanceId, scope.submissionId, new Date().toISOString()],
  );
  return new Map(rows.map((row) => [row.id, {
    name: row.display_name, mimeType: row.content_type, sizeBytes: row.size_bytes, fieldKey: row.field_key,
  }]));
};

// Called with the programme and submission locked, as in review and replacement.
export async function hasCurrentReviewedNeoDocuments(
  db: AppDatabase, scope: SubmissionRef, definition: NeoApplicationDefinition, fields: readonly string[], now: string,
): Promise<boolean> {
  const facts = await loadSubmissionFacts(db, scope, false);
  const rules = fields.map((fieldKey) => ({ recordKey: facts.record_key, fieldKey }));
  const applicableFields = projectDocumentRequirements({ definition, rules }, facts)
    .filter(({ applicable }) => applicable).map(({ fieldKey }) => fieldKey);
  if (!applicableFields.length) return true;
  const answers = JSON.parse(facts.answers_json) as Record<string, unknown>;
  const reviewed = await db.query<{ id: string; field_key: string }>(
    `SELECT revision.id, revision.field_key
     FROM neo_document_requests request
     JOIN neo_document_revisions revision ON revision.workspace_id = request.workspace_id AND revision.request_id = request.id
     WHERE request.workspace_id = $1 AND request.instance_id = $2 AND request.submission_id = $3
       AND revision.field_key = ANY($4::text[]) AND revision.status = 'accepted' AND revision.replaced_at IS NULL
       AND revision.valid_until > $5 AND revision.scan_state = 'accepted' FOR SHARE OF revision`,
    [scope.workspaceId, scope.instanceId, scope.submissionId, applicableFields, now],
  );
  return applicableFields.every((field) => reviewed.some((file) => file.field_key === field && file.id === answers[field]));
}

export async function purgeExpiredNeoDocuments(
  db: AppDatabase, storage: UploadStorage,
  input: { workspaceId?: string; limit?: number; now?: string; onRetry?: (error: unknown) => void } = {},
) {
  const now = input.now === undefined ? new Date() : new Date(input.now);
  const limit = input.limit ?? 20;
  if (!Number.isFinite(now.getTime()) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new NeoDocumentCollectionError("conflict", "Supply a bounded cleanup limit and a valid time.");
  }
  const expires = now.toISOString();
  const abandoned = new Date(now.getTime() - STAGING_GRACE_MS).toISOString();
  const retryAt = new Date(now.getTime() + CLEANUP_RETRY_MS).toISOString();
  const pending = await db.query<{ id: string; workspace_id: string }>(
    `SELECT id, workspace_id FROM neo_document_revisions WHERE ($1::text IS NULL OR workspace_id = $1) AND status <> 'purged'
       AND (cleanup_not_before IS NULL OR cleanup_not_before <= $2)
       AND (status = 'purge_pending' OR retain_until <= $2 OR (status = 'staging' AND created_at <= $3))
     ORDER BY retain_until, id LIMIT $4`,
    [input.workspaceId ?? null, expires, abandoned, limit],
  );
  let removed = 0;
  let retry = 0;
  let stalled = false;
  for (const { id, workspace_id: workspaceId } of pending) {
    // Storage that is not answering would hold up the worker once for every file.
    if (stalled) break;
    const cleaned = await db.withAdvisoryLock(`neo-document-blob:${id}`, async () => {
      const work = await db.queryOne<{ storage_key: string; request_id: string; size_bytes: number; capacity_reserved: boolean }>(
        `UPDATE neo_document_revisions SET status = 'purge_pending'
         WHERE workspace_id = $1 AND id = $2 AND status <> 'purged'
           AND (cleanup_not_before IS NULL OR cleanup_not_before <= $3)
           AND (status = 'purge_pending' OR retain_until <= $3 OR (status = 'staging' AND created_at <= $4))
         RETURNING storage_key, request_id, size_bytes, capacity_reserved`,
        [workspaceId, id, expires, abandoned],
      );
      if (!work) return false;
      try {
        const key = assertNeoCoreTenantStorageKey({ tenantId: workspaceId }, work.storage_key);
        await storage.remove(key);
        await db.transaction(async (tx) => {
          await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
          if (work.capacity_reserved) {
            const quota = await meterNeoSandboxOperation(tx, {
              workspaceId, source: "neo_document_purge", operationId: id, metric: "storage_bytes", delta: -work.size_bytes,
            }, () => now);
            if (quota && !quota.allowed) throw new NeoBillingEntitlementError(quota.reason);
          }
          await tx.execute(
            `UPDATE neo_document_revisions SET status = 'purged', purged_at = $1, storage_key = NULL,
               display_name = NULL, content_type = NULL, size_bytes = NULL, content_hash = NULL, cleanup_not_before = NULL,
               operation_key = NULL, uploaded_by_token_id = NULL, capacity_reserved = FALSE,
               scan_state = NULL, scan_attempts = 0, scan_digest = NULL, legacy_scan_retry_at = NULL
             WHERE workspace_id = $2 AND id = $3 AND status = 'purge_pending'`,
            [expires, workspaceId, id],
          );
          await auditDocument(tx, workspaceId, { type: "system" }, "neo.document.purged", id, { requestId: work.request_id });
        });
      } catch (error) {
        input.onRetry?.(error);
        try {
          await db.execute(
            "UPDATE neo_document_revisions SET cleanup_not_before = $1 WHERE workspace_id = $2 AND id = $3 AND status = 'purge_pending'",
            [retryAt, workspaceId, id],
          );
        } catch (deferError) {
          input.onRetry?.(deferError);
        }
        retry += 1;
        stalled = error instanceof UploadStorageTimeoutError;
        return false;
      }
      return true;
    });
    if (cleaned) removed += 1;
  }
  return { removed, retry };
}

type DocumentReminder = {
  field_key: string; revision_id: string | null; purpose: "missing" | "expires_soon" | "replacement_requested";
  due_at: string; request_id: string; instance_id: string; submission_id: string; review_sequence: number | null;
};

type DocumentReminderRef = { workspaceId: string; instanceId: string; reminderId: string; now: string };

export async function listDueNeoDocumentReminders(
  db: AppDatabase, input: { workspaceId?: string; now: string; limit?: number; submissionKind?: "application" | "participant" },
): Promise<DocumentReminderRef[]> {
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(Date.parse(input.now))) {
    throw new NeoDocumentCollectionError("conflict", "Supply a bounded reminder page and a valid time.");
  }
  const rows = await db.query<{ id: string; workspace_id: string; instance_id: string }>(
    `SELECT reminder.id, request.workspace_id, request.instance_id FROM neo_document_reminders reminder
     JOIN neo_document_requests request ON request.workspace_id = reminder.workspace_id AND request.id = reminder.request_id
     JOIN neo_programme_submissions submission ON submission.workspace_id = request.workspace_id
       AND submission.instance_id = request.instance_id AND submission.id = request.submission_id
     WHERE ($1::text IS NULL OR reminder.workspace_id = $1) AND reminder.due_at <= $2 AND reminder.handed_off_at IS NULL
       AND (reminder.next_check_at IS NULL OR reminder.next_check_at <= $2)
       AND ($4::text IS NULL OR submission.kind = $4)
     ORDER BY GREATEST(reminder.due_at, reminder.next_check_at), reminder.id LIMIT $3`,
    [input.workspaceId ?? null, input.now, limit, input.submissionKind ?? null],
  );
  return rows.map((row) => ({ workspaceId: row.workspace_id, instanceId: row.instance_id, reminderId: row.id, now: input.now }));
}

async function findDueDocumentReminder(db: AppDatabase, input: DocumentReminderRef, lock = false) {
  return await db.queryOne<DocumentReminder>(
    `SELECT reminder.field_key, reminder.revision_id, reminder.purpose, reminder.due_at, reminder.review_sequence,
       request.id AS request_id, request.instance_id, request.submission_id
     FROM neo_document_reminders reminder
     JOIN neo_document_requests request ON request.workspace_id = reminder.workspace_id AND request.id = reminder.request_id
     WHERE reminder.workspace_id = $1 AND request.instance_id = $2 AND reminder.id = $3
       AND reminder.due_at <= $4${lock ? `
       AND reminder.handed_off_at IS NULL AND (reminder.next_check_at IS NULL OR reminder.next_check_at <= $4)
       FOR UPDATE OF reminder` : ""}`,
    [input.workspaceId, input.instanceId, input.reminderId, input.now],
  );
}

export async function getEligibleNeoDocumentReminder(db: AppDatabase, input: DocumentReminderRef) {
  return await readEligibleDocumentReminder(db, input, false);
}

async function readEligibleDocumentReminder(db: AppDatabase, input: DocumentReminderRef, lock: boolean) {
  const reminder = await findDueDocumentReminder(db, input);
  if (!reminder) return undefined;
  const scope = {
    workspaceId: input.workspaceId, instanceId: input.instanceId, submissionId: reminder.submission_id, requestId: reminder.request_id,
  };
  const workspace = await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active'", [input.workspaceId]);
  if (!workspace) return undefined;
  const facts = await loadSubmissionFacts(db, scope, lock);
  if (lock) {
    const active = await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [input.workspaceId]);
    if (!active || !await findDueDocumentReminder(db, input, true)) return undefined;
  }
  if (facts.programme_status !== "open" || ["rejected", "withdrawn"].includes(facts.submission_status)) return undefined;
  const requirements = await readRequirements(db, input.workspaceId, facts);
  const field = (await checklist(db, scope, requirements, input.now)).find(({ fieldKey }) => fieldKey === reminder.field_key);
  if (!field) return undefined;
  const expiredCorrection = reminder.purpose === "missing" && field.expiredRecovery && field.currentRevisionId === reminder.revision_id;
  if (reminder.purpose === "missing") {
    if (!expiredCorrection && (!field.required || field.status !== "missing")) return undefined;
    const latestFile = await db.queryOne<{ id: string }>(
      `SELECT id FROM neo_document_revisions WHERE workspace_id = $1 AND request_id = $2 AND field_key = $3
         AND finalized_at IS NOT NULL ORDER BY finalized_at DESC, id DESC LIMIT 1`, [input.workspaceId, scope.requestId, reminder.field_key],
    );
    if ((latestFile?.id ?? null) !== reminder.revision_id) return undefined;
  }
  if (reminder.purpose === "replacement_requested") {
    if (FINAL_SUBMISSION_STATUSES.includes(facts.submission_status)) return undefined;
    if (field.status !== "replacement_requested" || !field.currentRevisionId || field.currentRevisionId !== reminder.revision_id) return undefined;
    const revision = await loadDocumentRevision(db, scope, field.currentRevisionId);
    if (revision.review_sequence !== reminder.review_sequence) return undefined;
  }
  if (reminder.purpose === "expires_soon"
    && (field.documentId !== reminder.revision_id || !["awaiting_review", "accepted"].includes(field.status))) return undefined;
  if (facts.submission_status === "changes_requested"
    && await isNeoBrowserCorrectionAccessUnavailable(db, scope, input.now)) return undefined;
  return { ...scope, reminderId: input.reminderId, versionId: facts.version_id, fieldKey: reminder.field_key,
    purpose: expiredCorrection ? "replacement_requested" as const : reminder.purpose, dueAt: reminder.due_at };
}

type EligibleDocumentReminder = NonNullable<Awaited<ReturnType<typeof getEligibleNeoDocumentReminder>>>;

export async function handoffNeoDocumentReminder(
  db: AppDatabase, input: DocumentReminderRef,
  enqueue: (transaction: AppDatabase, reminder: EligibleDocumentReminder) => Promise<void | boolean>,
) {
  return await db.transaction(async (tx) => {
    const eligible = await readEligibleDocumentReminder(tx, input, true);
    if (!eligible || await enqueue(tx, eligible) === false) {
      const nextCheckAt = new Date(Date.parse(input.now) + CLEANUP_RETRY_MS).toISOString();
      await tx.execute(
        `UPDATE neo_document_reminders reminder SET next_check_at = $1
         FROM neo_document_requests request WHERE request.workspace_id = reminder.workspace_id AND request.id = reminder.request_id
           AND reminder.workspace_id = $2 AND request.instance_id = $3 AND reminder.id = $4 AND reminder.handed_off_at IS NULL
           AND (reminder.next_check_at IS NULL OR reminder.next_check_at <= $5)`,
        [nextCheckAt, input.workspaceId, input.instanceId, input.reminderId, input.now],
      );
      return false;
    }
    await tx.execute("UPDATE neo_document_reminders SET handed_off_at = $1 WHERE workspace_id = $2 AND id = $3",
      [input.now, input.workspaceId, input.reminderId]);
    return true;
  });
}

const LEGACY_SCAN_RETRY_MS = 5 * 60_000;
const LEGACY_PUBLISHED = "revision.status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')";
type LegacyStorage = Pick<UploadStorage, "get">;
type LegacyBatch = { workspaceId: string; limit?: number; now?: string };
type ConfirmedLoss = { documentIds: readonly string[]; operator: string; reason: string };
const LEGACY_DOCUMENT_ID = /^[a-f0-9-]{36}$/;
type LegacyCandidate = DocumentRevision & {
  instance_id: string; submission_id: string; request_id: string; legacy_scan_retry_at: string | null;
};

function legacyBatch(input: LegacyBatch) {
  const limit = input.limit ?? 5;
  if (!input.workspaceId || !Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new NeoDocumentCollectionError("conflict", "Supply a workspace and a batch size from 1 to 10.");
  }
  return { now: new Date(input.now ?? Date.now()).toISOString(), limit };
}

async function confirmLegacyLossScope(db: AppDatabase, storage: LegacyStorage, workspaceId: string, loss?: ConfirmedLoss) {
  if (!loss) return [];
  if (!loss.operator || !loss.reason.trim() || loss.reason.length > 160 || !loss.documentIds.length
    || loss.documentIds.length > 10 || new Set(loss.documentIds).size !== loss.documentIds.length
    || loss.documentIds.some((id) => !LEGACY_DOCUMENT_ID.test(id))) {
    throw new NeoDocumentCollectionError("conflict", "Confirm up to ten specific lost documents with an operator and a reason.");
  }
  await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId: loss.operator, permission: "document.review" });
  const rows = await db.query<{ storage_key: string; content_hash: string }>(
    `SELECT revision.storage_key, revision.content_hash FROM neo_document_revisions revision WHERE revision.workspace_id = $1
       AND revision.id = ANY($2::text[]) AND revision.scan_state IS NULL AND ${LEGACY_PUBLISHED}`, [workspaceId, loss.documentIds],
  );
  if (rows.length !== loss.documentIds.length) throw unavailable();
  for (const { storage_key, content_hash } of rows) {
    const key = assertNeoCoreTenantStorageKey({ tenantId: workspaceId }, storage_key);
    const object = await readLegacyObject(storage, key);
    if (object === "unavailable" || (Buffer.isBuffer(object) && documentDigest(object) === content_hash)) {
      throw new NeoDocumentCollectionError("unavailable", "Could not confirm loss of the original bytes for every named file. No files were updated.");
    }
  }
  return loss.documentIds;
}

type LegacyStorageCheck = { now?: string; confirmedLoss?: ConfirmedLoss; allowPartial?: boolean };

export async function checkLegacyNeoDocumentStorage(
  db: AppDatabase, storage: LegacyStorage, workspaceId: string, options: LegacyStorageCheck = {},
) {
  const excluded = await confirmLegacyLossScope(db, storage, workspaceId, options.confirmedLoss);
  return await sampleLegacyDocumentStorage(db, storage, workspaceId, excluded, options);
}

async function sampleLegacyDocumentStorage(
  db: AppDatabase, storage: LegacyStorage, workspaceId: string, excluded: readonly string[], options: LegacyStorageCheck,
) {
  const now = options.now ?? new Date().toISOString();
  const sample = await db.query<{ id: string; storage_key: string; content_hash: string }>(
    `WITH retained AS NOT MATERIALIZED (
       SELECT revision.id, revision.storage_key, revision.content_hash, revision.finalized_at
       FROM neo_document_revisions revision
       JOIN neo_workspaces workspace ON workspace.id = revision.workspace_id AND workspace.status = 'active'
       WHERE revision.workspace_id = $1 AND ${LEGACY_PUBLISHED} AND revision.retain_until > $2 AND revision.id <> ALL($3::text[])
         AND revision.legacy_loss_confirmed_at IS NULL
     )
     (SELECT id, storage_key, content_hash FROM retained ORDER BY finalized_at DESC NULLS LAST, id DESC LIMIT 5)
     UNION
     (SELECT id, storage_key, content_hash FROM retained ORDER BY id LIMIT 5)`,
    [workspaceId, now, excluded],
  );
  const counts = { matched: 0, missing: 0, changed: 0, excluded };
  const unmatched = [];
  for (const { id, storage_key, content_hash } of sample) {
    const key = assertNeoCoreTenantStorageKey({ tenantId: workspaceId }, storage_key);
    const object = await readLegacyObject(storage, key);
    if (object === "unavailable") throw new NeoDocumentCollectionError("unavailable", "Document storage is unavailable. No files were updated.");
    if (object === "missing") {
      counts.missing++;
      unmatched.push(id);
    } else if (documentDigest(object) !== content_hash) {
      counts.changed++;
      unmatched.push(id);
    } else counts.matched++;
  }
  const confirmedOnly = sample.length === 0 && (excluded.length > 0 || Boolean(await db.queryOne(
    `SELECT 1 FROM neo_document_revisions revision
     JOIN neo_workspaces workspace ON workspace.id = revision.workspace_id AND workspace.status = 'active'
     WHERE revision.workspace_id = $1 AND ${LEGACY_PUBLISHED}
       AND revision.retain_until > $2 AND revision.legacy_loss_confirmed_at IS NOT NULL LIMIT 1`,
    [workspaceId, now],
  )));
  if ((!counts.matched && !confirmedOnly) || (!options.allowPartial && (counts.missing || counts.changed))) {
    throw new NeoDocumentCollectionError("unavailable",
      `Document storage check failed (${counts.matched} matched, ${counts.missing} missing, ${counts.changed} changed). No files were updated. Unmatched revision IDs: ${unmatched.join(", ") || "none"}.`);
  }
  return counts;
}

export async function rescanLegacyNeoDocuments(
  db: AppDatabase, services: { storage: LegacyStorage; inspect: NeoDocumentInspection }, input: LegacyBatch & { signal?: AbortSignal },
) {
  const { now, limit } = legacyBatch(input);
  const eligible = `revision.scan_state IS NULL AND (revision.legacy_scan_reason IS NULL OR revision.legacy_scan_reason IN ('missing', 'changed'))
    AND (revision.scan_attempts < $3 OR (NOT revision.legacy_recovery_attempted
      AND (revision.legacy_scan_reason IN ('missing', 'changed') OR revision.legacy_loss_confirmed_at IS NOT NULL)))
    AND revision.valid_until > $2 AND revision.retain_until > $2
    AND (revision.legacy_scan_retry_at IS NULL OR revision.legacy_scan_retry_at <= $2) AND ${LEGACY_PUBLISHED}`;
  await checkLegacyNeoDocumentStorage(db, services.storage, input.workspaceId, { now, allowPartial: true });
  const base = [input.workspaceId, now, MAX_DOCUMENT_SCAN_ATTEMPTS];
  const candidates = await db.query<{ id: string }>(
    `SELECT revision.id FROM neo_document_revisions revision
     WHERE revision.workspace_id = $1 AND ${eligible}
     ORDER BY revision.legacy_scan_retry_at NULLS FIRST, revision.id LIMIT $4`, [...base, limit],
  );
  const counts = {
    cleared: 0, pending: 0, reasons: { infected: 0, unsupported: 0, missing: 0, changed: 0 },
    stopped: null as "scanner_unavailable" | "storage_unavailable" | null,
  };
  const retryAt = new Date(Date.parse(now) + LEGACY_SCAN_RETRY_MS).toISOString();
  for (const { id } of candidates) {
    if (input.signal?.aborted) break;
    await db.withAdvisoryLock(`neo-document-blob:${id}`, async () => {
      if (input.signal?.aborted) return;
      // Save a retry window before inspection, without charging an attempt for a crash or scanner outage.
      const claimed = await db.queryOne<LegacyCandidate>(
        `UPDATE neo_document_revisions revision SET legacy_scan_retry_at = $5
         FROM neo_document_requests request, neo_workspaces workspace
         WHERE revision.workspace_id = $1 AND revision.id = $4 AND ${eligible}
           AND request.workspace_id = revision.workspace_id AND request.id = revision.request_id
           AND workspace.id = revision.workspace_id AND workspace.status = 'active'
         RETURNING revision.*, request.instance_id, request.submission_id`, [...base, id, retryAt],
      );
      if (!claimed?.storage_key || !claimed.content_hash) return;
      const key = assertNeoCoreTenantStorageKey({ tenantId: input.workspaceId }, claimed.storage_key);
      const result = await inspectLegacyDocument(services, key, claimed, input.signal);
      if (input.signal?.aborted) return;
      if (result === "scanner_unavailable" || result === "storage_unavailable") {
        counts.stopped = result;
        counts.pending++;
        return;
      }
      const accepted = result === "accepted";
      const reason = result === "infected" || result === "unsupported" || result === "missing" || result === "changed" ? result : null;
      const recoveredAttempt = claimed.scan_attempts >= MAX_DOCUMENT_SCAN_ATTEMPTS && reason !== "missing" && reason !== "changed";
      const attempt = !recoveredAttempt && result !== "pending" && reason !== "missing" && reason !== "changed" ? 1 : 0;
      const finishedAt = input.now ? now : new Date().toISOString();
      const saved = await db.transaction(async (tx) => {
        const scope = { workspaceId: input.workspaceId, requestId: claimed.request_id,
          instanceId: claimed.instance_id, submissionId: claimed.submission_id };
        const facts = accepted ? await loadSubmissionFacts(tx, scope, true) : undefined;
        const current = await loadDocumentRevision(tx, scope, id, true);
        const restore = accepted && !current.replaced_at && current.status === "replacement_requested" && current.legacy_copy_prior_status
          && await tx.queryOne(
            `SELECT 1 FROM neo_document_review_events
             WHERE workspace_id = $1 AND request_id = $2 AND revision_id = $3 AND review_sequence = $4
               AND decision = 'replacement_requested' AND reviewer_user_id IS NULL`,
            [input.workspaceId, claimed.request_id, id, current.review_sequence],
          )
          ? current.legacy_copy_prior_status : null;
        const revision = await tx.queryOne<{ id: string }>(
          `UPDATE neo_document_revisions revision SET scan_state = $4, scan_digest = $5,
             legacy_scan_reason = $6, legacy_scan_retry_at = $7, scan_attempts = scan_attempts + $8,
             status = COALESCE($13, status), review_sequence = review_sequence + CASE WHEN $13::text IS NULL THEN 0 ELSE 1 END,
             legacy_copy_prior_status = CASE WHEN $4::text = 'accepted' THEN NULL ELSE legacy_copy_prior_status END,
             legacy_copy_satisfied_at = CASE WHEN $13::text IS NOT NULL THEN $12 ELSE legacy_copy_satisfied_at END,
             legacy_loss_confirmed_at = CASE WHEN $4::text = 'accepted' THEN NULL ELSE legacy_loss_confirmed_at END,
             legacy_recovery_attempted = legacy_recovery_attempted OR $14
           WHERE workspace_id = $1 AND request_id = $2 AND id = $3 AND scan_state IS NULL
             AND legacy_scan_retry_at = $9 AND storage_key = $10 AND content_hash = $11
             AND valid_until > $12 AND ${LEGACY_PUBLISHED} RETURNING id`,
          [input.workspaceId, claimed.request_id, id, accepted ? "accepted" : null, accepted ? claimed.content_hash : null,
            accepted ? null : reason ?? current.legacy_scan_reason,
            accepted || reason === "infected" || reason === "unsupported" ? null : retryAt, attempt, retryAt, key, claimed.content_hash, finishedAt,
            restore, recoveredAttempt],
        );
        if (revision && restore) {
          // Give the applicant a fresh submit revision even when no new upload changed their answers.
          await tx.execute(
            `UPDATE neo_form_drafts SET revision = revision + 1
             WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3`,
            [scope.workspaceId, scope.instanceId, scope.submissionId],
          );
          await tx.execute(
            `DELETE FROM neo_document_reminders WHERE workspace_id = $1 AND request_id = $2 AND revision_id = $3
             AND purpose = 'replacement_requested' AND review_sequence = $4`,
            [input.workspaceId, claimed.request_id, id, current.review_sequence],
          );
          if (facts?.submitted_at) {
            await reserveDocumentReminder(tx, scope, current.field_key, "missing", current.valid_until, id);
          }
        }
        if (revision && (accepted || reason)) {
          await auditDocument(tx, input.workspaceId, { type: "system" }, "neo.document.legacy_scan_resolved", id,
            { requestId: claimed.request_id, result, copyRequestWithdrawn: Boolean(restore) });
        }
        return revision;
      });
      if (saved) {
        if (reason) counts.reasons[reason]++;
        else if (accepted) counts.cleared++;
        else counts.pending++;
      }
    });
    if (counts.stopped) break;
  }
  return counts;
}

export async function requestLegacyNeoDocumentCopies(
  db: AppDatabase, storage: LegacyStorage, input: LegacyBatch & { apply?: boolean; confirmedLoss?: ConfirmedLoss; after?: string },
) {
  const { now, limit } = legacyBatch(input);
  if (input.after && !LEGACY_DOCUMENT_ID.test(input.after)) throw unavailable();
  const loss = input.confirmedLoss;
  const excluded = await confirmLegacyLossScope(db, storage, input.workspaceId, loss);
  // Record explicit losses independently so a strict mismatch can block requests without losing the operator's confirmation.
  const recorded = input.apply && loss ? await db.transaction(async (tx) => {
    await resolveNeoCoreTenantContext(tx, { workspaceId: input.workspaceId, actorUserId: loss.operator, permission: "document.review" });
    let count = 0;
    for (const id of excluded) {
      const confirmed = await tx.queryOne(
        `UPDATE neo_document_revisions revision SET legacy_loss_confirmed_at = $3
         WHERE revision.workspace_id = $1 AND revision.id = $2 AND ${LEGACY_PUBLISHED}
           AND revision.scan_state IS NULL AND revision.legacy_loss_confirmed_at IS NULL RETURNING id`,
        [input.workspaceId, id, now],
      );
      if (confirmed) {
        await auditDocument(tx, input.workspaceId, { type: "user", userId: loss.operator }, "neo.document.legacy_loss_confirmed", id, { reason: loss.reason });
        count++;
      }
    }
    return count;
  }) : 0;
  try {
    await sampleLegacyDocumentStorage(db, storage, input.workspaceId, excluded, { now });
  } catch (error) {
    if (!recorded || !(error instanceof NeoDocumentCollectionError)) throw error;
    throw new NeoDocumentCollectionError(error.code,
      `Recorded ${recorded} confirmed storage losses. ${error.message.replace("No files were updated.", "No copies were requested.")}`);
  }
  const candidates = await db.query<LegacyCandidate>(
    `SELECT revision.*, request.instance_id, request.submission_id FROM neo_document_revisions revision
     JOIN neo_document_requests request ON request.workspace_id = revision.workspace_id AND request.id = revision.request_id
     JOIN neo_programme_submissions submission ON submission.workspace_id = request.workspace_id AND submission.id = request.submission_id
     WHERE revision.workspace_id = $1 AND revision.scan_state IS NULL
       AND (revision.legacy_scan_reason IS NOT NULL OR revision.legacy_loss_confirmed_at IS NOT NULL OR revision.id = ANY($5::text[]))
       AND revision.replaced_at IS NULL AND revision.status IN ('awaiting_review', 'accepted')
       AND submission.status <> ALL($4::text[]) AND revision.valid_until > $2 AND ($6::text IS NULL OR revision.id > $6)
     ORDER BY revision.id LIMIT $3`, [input.workspaceId, now, limit, FINAL_SUBMISSION_STATUSES, excluded, input.after ?? null],
  );

  const reasons = { infected: 0, unsupported: 0, missing: 0, changed: 0 };
  // Validate the whole bounded selection before writing. An outage cannot become "missing".
  const verified: { candidate: LegacyCandidate; reason: LegacyDocumentScanReason; key: string }[] = [];
  const skipped: { documentId: string; reason: "confirm_loss" | "storage_changed" | "revision_changed" | "rescan_available" }[] = [];
  for (const candidate of candidates) {
    if (!candidate.storage_key) continue;
    const key = assertNeoCoreTenantStorageKey({ tenantId: input.workspaceId }, candidate.storage_key);
    const object = await readLegacyObject(storage, key);
    if (object === "unavailable") throw new NeoDocumentCollectionError("unavailable", "Document storage is unavailable. No copies were requested.");
    const recordedReason = candidate.legacy_scan_reason;
    const confirmedLoss = excluded.includes(candidate.id) || candidate.legacy_loss_confirmed_at;
    const reason = recordedReason === "infected" || recordedReason === "unsupported" ? recordedReason
      : confirmedLoss ? (object === "missing" ? "missing" : "changed")
        : recordedReason === "missing" ? null : recordedReason;
    if (!reason || !matchesLegacyReason(object, reason, candidate.content_hash)) {
      skipped.push({ documentId: candidate.id, reason: object === "missing" ? "confirm_loss" : confirmedLoss ? "rescan_available" : "storage_changed" });
      continue;
    }
    reasons[reason]++;
    verified.push({ candidate, reason, key });
  }
  const report = {
    reasons, skipped, requested: 0, confirmedLoss: input.confirmedLoss,
    nextAfter: candidates.length === limit ? candidates.at(-1)?.id : undefined,
  };
  if (!input.apply) return report;
  for (const { candidate, reason, key } of verified) {
    const scope = {
      workspaceId: input.workspaceId, requestId: candidate.request_id,
      instanceId: candidate.instance_id, submissionId: candidate.submission_id, documentId: candidate.id,
    };
    const saved = await db.withAdvisoryLock(`neo-document-blob:${candidate.id}`, async () => {
      const object = await readLegacyObject(storage, key);
      if (object === "unavailable") throw new NeoDocumentCollectionError("unavailable", "Document storage became unavailable. No further copies were requested.");
      if (!matchesLegacyReason(object, reason, candidate.content_hash)) return false;
      return db.transaction(async (tx) => {
        const facts = await loadSubmissionFacts(tx, scope, true);
        if (FINAL_SUBMISSION_STATUSES.includes(facts.submission_status)) return false;
        const current = await loadDocumentRevision(tx, scope, scope.documentId, true);
        const finishedAt = input.now ? now : new Date().toISOString();
        if (current.scan_state !== null || current.legacy_scan_reason !== candidate.legacy_scan_reason || current.replaced_at
          || (current.status !== "awaiting_review" && current.status !== "accepted") || current.valid_until <= finishedAt
          || current.storage_key !== candidate.storage_key || current.content_hash !== candidate.content_hash) return false;
        const sequence = current.review_sequence + 1;
        await tx.execute(
          `UPDATE neo_document_revisions SET status = 'replacement_requested', review_sequence = $4, legacy_scan_retry_at = NULL,
             legacy_copy_prior_status = status, legacy_copy_satisfied_at = NULL, legacy_scan_reason = $5
           WHERE workspace_id = $1 AND request_id = $2 AND id = $3`,
          [scope.workspaceId, scope.requestId, current.id, sequence, reason],
        );
        await tx.execute(
          `INSERT INTO neo_document_review_events (id, workspace_id, request_id, revision_id, decision, review_sequence, recorded_at)
           VALUES ($1, $2, $3, $4, 'replacement_requested', $5, $6)`,
          [randomUUID(), scope.workspaceId, scope.requestId, current.id, sequence, finishedAt],
        );
        await reserveDocumentReminder(tx, scope, current.field_key, "replacement_requested", finishedAt, current.id, sequence);
        const loss = excluded.includes(current.id) ? input.confirmedLoss : undefined;
        if (loss) {
          await resolveNeoCoreTenantContext(tx, { workspaceId: scope.workspaceId, actorUserId: loss.operator, permission: "document.review" });
        }
        await auditDocument(tx, scope.workspaceId, loss ? { type: "user", userId: loss.operator } : { type: "system" },
          "neo.document.legacy_copy_requested", current.id, { requestId: scope.requestId, reason, ...(loss && { confirmedLoss: loss.reason }) });
        return true;
      });
    });
    if (saved) report.requested++;
    else skipped.push({ documentId: candidate.id, reason: "revision_changed" });
  }
  return report;
}

function matchesLegacyReason(object: Buffer | "missing", reason: LegacyDocumentScanReason, expectedDigest: string | null) {
  if (reason === "infected" || reason === "unsupported") return true;
  if (reason === "missing") return object === "missing";
  if (!Buffer.isBuffer(object)) return false;
  const digest = documentDigest(object);
  return reason === "changed" ? digest !== expectedDigest : digest === expectedDigest;
}

async function readLegacyObject(storage: LegacyStorage, key: string): Promise<Buffer | "missing" | "unavailable"> {
  try {
    return Buffer.from(await storage.get(key));
  } catch (error) {
    const details = error as { code?: string; name?: string };
    return details.code === "ENOENT" || details.name === "NoSuchKey" ? "missing" : "unavailable";
  }
}

async function inspectLegacyDocument(
  services: { storage: LegacyStorage; inspect: NeoDocumentInspection }, key: string, revision: DocumentRevision, signal?: AbortSignal,
) {
  const data = await readLegacyObject(services.storage, key);
  if (data === "unavailable") return "storage_unavailable";
  if (data === "missing") return "missing";
  if (documentDigest(data) !== revision.content_hash) return "changed";
  if (!data.length || data.length > MAX_DOCUMENT_BYTES || !revision.content_type || !revision.display_name
    || !looksLikeContentType(data, revision.content_type)) return "unsupported";
  const result = await inspectDocument({ data, contentType: revision.content_type, fileName: revision.display_name }, services.inspect, undefined, signal);
  if (result === "accepted") {
    const checked = await readLegacyObject(services.storage, key);
    if (checked === "unavailable") return "storage_unavailable";
    if (checked === "missing") return "missing";
    return documentDigest(checked) === revision.content_hash ? "accepted" : "changed";
  }
  if (result === "unavailable") return "scanner_unavailable";
  return result === "rejected" ? "infected" : result;
}
