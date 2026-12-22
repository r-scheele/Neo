import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

import { insertNeoCoreAuditLog, recordNeoWorkspaceAuditEvent } from "./workspace-audit";
import type { AppDatabase } from "../shared/db";
import { consumeRateLimit, type RateLimitRule } from "../shared/rate-limit";
import { authorizeDocumentReviewer, lockDocumentStaff } from "./document-authority";
import { canSubmitNeoDocumentCorrections, readNeoDocumentCorrections } from "./document-review-state";
import type { NeoWorkspacePermission } from "./membership";
import {
  NeoTenantIsolationError,
  resolveNeoCoreTenantContext,
  type NeoTenantIsolationErrorCode,
} from "./tenant-isolation";

export const NEO_PUBLIC_ACCESS_SCOPE_TYPES = ["programme", "submission", "document_request", "status_page", "generated_document_version"] as const;
export type NeoPublicAccessScopeType = (typeof NEO_PUBLIC_ACCESS_SCOPE_TYPES)[number];
export const NEO_PUBLIC_ACCESS_CAPABILITIES = ["record.read", "form.submit", "document.upload", "document.download_own", "payment.initiate", "status.read_own"] as const;
export type NeoPublicAccessCapability = (typeof NEO_PUBLIC_ACCESS_CAPABILITIES)[number];
export type NeoPublicAccessStatus = "active" | "revoked" | "expired";
export const NEO_PUBLIC_ACCESS_ENTITY_TYPE = "neo_public_access_token";
export const NEO_PUBLIC_ACCESS_ACTIONS = {
  issued: "neo.public_access_token.issued",
  revoked: "neo.public_access_token.revoked",
} as const;

export type NeoPublicAccessTokenRecord = {
  id: string;
  workspaceId: string;
  scopeType: NeoPublicAccessScopeType;
  scopeRef: string;
  capabilities: NeoPublicAccessCapability[];
  label?: string;
  status: NeoPublicAccessStatus;
  expiresAt: string;
  maxUses?: number;
  usedCount: number;
  createdByUserId: string;
  revokedByUserId?: string;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
};

type TokenRow = {
  id: string; workspace_id: string; token_hash: string; scope_type: NeoPublicAccessScopeType; scope_ref: string;
  capabilities_json: string; label: string | null; status: NeoPublicAccessStatus; expires_at: string;
  max_uses: number | null; used_count: number; created_by_user_id: string; revoked_by_user_id: string | null;
  revoked_at: string | null; created_at: string; updated_at: string;
  correction_form_grant_id: string | null; correction_submitted_at: string | null;
};

export type NeoPublicAccessErrorCode = NeoTenantIsolationErrorCode | "invalid_token" | "rate_limited";
export class NeoPublicAccessError extends Error {
  constructor(public readonly code: NeoPublicAccessErrorCode, message: string) {
    super(message);
    this.name = "NeoPublicAccessError";
  }
}

export async function issueNeoPublicAccessToken(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; scopeType: NeoPublicAccessScopeType; scopeRef: string;
  capabilities: readonly NeoPublicAccessCapability[]; label?: string; expiresAt: string; maxUses?: number; now?: string;
}): Promise<{ record: NeoPublicAccessTokenRecord; token: string }> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "scopeType", "scopeRef", "capabilities", "label", "expiresAt", "maxUses", "now"]), "Public token issue");
  const scopeType = validateScopeType(input.scopeType);
  const scopeRef = requiredText(input.scopeRef, "Token scope reference", 200);
  const capabilities = validateCapabilities(input.capabilities);
  const label = optionalText(input.label, "Token label", 120);
  const now = validateNow(input.now);
  const expiresAt = validateTokenExpiry(input.expiresAt, now);
  const maxUses = input.maxUses === undefined ? undefined : validateMaxUses(input.maxUses);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(token);
  const id = randomUUID();
  return await db.transaction(async (transaction) => {
    if (scopeType === "document_request") {
      try {
        await lockDocumentStaff(transaction, input.workspaceId, input.actorUserId);
      } catch (error) {
        if (error instanceof NeoTenantIsolationError) throw new NeoPublicAccessError(error.code, error.message);
        throw error;
      }
    }
    const context = await requireAuthorizedContext(transaction, input.actorUserId, input.workspaceId);
    if (scopeType === "document_request") {
      const request = await transaction.queryOne<{ definition_id: string }>(
        `SELECT instance.definition_id FROM neo_document_requests request
         JOIN neo_programme_instances instance ON instance.workspace_id = request.workspace_id AND instance.id = request.instance_id
         WHERE request.workspace_id = $1 AND request.id = $2 FOR SHARE OF request`, [context.workspaceId, scopeRef],
      );
      if (!request) throw new NeoPublicAccessError("not_found", "The document request is unavailable.");
      for (const capability of capabilities) {
        if (capability !== "document.upload" && capability !== "document.download_own" && capability !== "status.read_own") {
          throw new NeoPublicAccessError("invalid_payload", "This capability is unavailable for a document request.");
        }
        const permission = capability === "document.upload" ? "document.review" : "document.read";
        try {
          await authorizeDocumentReviewer(transaction, context.actorUserId, context.workspaceId, request.definition_id, permission);
        } catch (error) {
          if (error instanceof NeoTenantIsolationError) throw new NeoPublicAccessError(error.code, error.message);
          throw error;
        }
      }
    }
    if (scopeType !== "document_request") {
      const permissions: Record<NeoPublicAccessCapability, NeoWorkspacePermission> = {
        "record.read": scopeType === "programme" ? "programme.read" : "submission.read",
        "form.submit": "programme.manage",
        "document.upload": "document.review",
        "document.download_own": "document.read",
        "payment.initiate": "payment.manage",
        "status.read_own": "submission.read",
      };
      if (capabilities.some((capability) => !context.authorization.permissions.includes(permissions[capability]))) {
        throw new NeoPublicAccessError("forbidden", "Access denied.");
      }
    }
    if (scopeType === "programme" || scopeType === "submission") {
      const target = await transaction.queryOne<{ id: string }>(
        scopeType === "programme"
          ? "SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE"
          : "SELECT id FROM neo_programme_submissions WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
        [context.workspaceId, scopeRef],
      );
      if (!target) throw new NeoPublicAccessError("not_found", "The token target is unavailable.");
    }
    if (scopeType === "generated_document_version") {
      if (capabilities.length !== 1 || capabilities[0] !== "document.download_own" || maxUses !== 1) {
        throw new NeoPublicAccessError("invalid_payload", "A generated document token permits one download.");
      }
      const version = await transaction.queryOne(
        "SELECT 1 FROM neo_generated_document_versions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, scopeRef],
      );
      if (!version) throw new NeoPublicAccessError("not_found", "The generated document is unavailable.");
    }
    await transaction.execute(
      `INSERT INTO neo_public_access_tokens (
        id, workspace_id, token_hash, scope_type, scope_ref, capabilities_json, label, status, expires_at,
        max_uses, used_count, created_by_user_id, revoked_by_user_id, revoked_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, 0, $10, NULL, NULL, $11, $11)`,
      [id, context.workspaceId, tokenHash, scopeType, scopeRef, JSON.stringify(capabilities), label ?? null, expiresAt, maxUses ?? null, context.actorUserId, now],
    );
    const record = mapTokenRow((await loadTokenRow(transaction, context.workspaceId, id))!);
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_PUBLIC_ACCESS_ACTIONS.issued,
      entityType: NEO_PUBLIC_ACCESS_ENTITY_TYPE,
      entityId: id,
      before: null,
      after: tokenAuditSnapshot(record),
    });
    return { record, token };
  });
}

export async function listNeoPublicAccessTokens(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoPublicAccessTokenRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Public token list");
  const context = await requireAuthorizedContext(db, input.actorUserId, input.workspaceId);
  const rows = await db.query<TokenRow>(
    "SELECT * FROM neo_public_access_tokens WHERE workspace_id = $1 ORDER BY created_at DESC, id ASC",
    [context.workspaceId],
  );
  return rows.map(mapTokenRow);
}

export async function revokeNeoPublicAccessToken(db: AppDatabase, input: { actorUserId: string; workspaceId: string; tokenId: string; now?: string }): Promise<NeoPublicAccessTokenRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "tokenId", "now"]), "Public token revoke");
  const context = await requireAuthorizedContext(db, input.actorUserId, input.workspaceId);
  const tokenId = requiredText(input.tokenId, "Token id", 200);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<TokenRow>(
      "SELECT * FROM neo_public_access_tokens WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, tokenId],
    );
    if (!row) throw new NeoPublicAccessError("not_found", "Access token not found.");
    const before = mapTokenRow(row);
    if (before.status === "revoked") return before;
    await transaction.execute(
      `UPDATE neo_public_access_tokens SET status = 'revoked', revoked_by_user_id = $1, revoked_at = $2, updated_at = $2
       WHERE workspace_id = $3 AND id = $4`,
      [context.actorUserId, now, context.workspaceId, tokenId],
    );
    const updated = mapTokenRow((await loadTokenRow(transaction, context.workspaceId, tokenId))!);
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_PUBLIC_ACCESS_ACTIONS.revoked,
      entityType: NEO_PUBLIC_ACCESS_ENTITY_TYPE,
      entityId: tokenId,
      before: tokenAuditSnapshot(before),
      after: tokenAuditSnapshot(updated),
    });
    return updated;
  });
}

type PublicTokenLookup = {
  token: string;
  workspaceId?: string;
  scopeType?: NeoPublicAccessScopeType;
  scopeRef?: string;
  requiredCapability?: NeoPublicAccessCapability;
};

export async function resolveNeoPublicAccessToken(db: AppDatabase, input: PublicTokenLookup & {
  consume?: boolean;
  lockForRead?: boolean;
  allowExhausted?: boolean;
  rateLimit?: { bucketKey: string; rule: RateLimitRule };
  now?: string;
}): Promise<NeoPublicAccessTokenRecord> {
  const hash = publicTokenHash(input.token);
  const now = validateNow(input.now);
  if (input.rateLimit) {
    const bucketKey = requiredText(input.rateLimit.bucketKey, "Rate limit bucket", 200);
    const rule = input.rateLimit.rule;
    if (!rule || typeof rule.name !== "string" || !rule.name.trim() || !Number.isInteger(rule.max) || rule.max < 1 || !Number.isInteger(rule.windowMs) || rule.windowMs < 1) {
      throw new NeoPublicAccessError("invalid_input", "Rate limit rule is invalid.");
    }
    const decision = await consumeRateLimit(db, bucketKey, rule, new Date(now));
    if (!decision.allowed) throw new NeoPublicAccessError("rate_limited", "Too many attempts. Try again later.");
  }
  if (input.scopeType !== undefined) validateScopeType(input.scopeType);
  if (input.scopeRef !== undefined) requiredText(input.scopeRef, "Token scope reference", 200);
  if (input.requiredCapability !== undefined && !NEO_PUBLIC_ACCESS_CAPABILITIES.includes(input.requiredCapability)) {
    throw new NeoPublicAccessError("invalid_input", "Unknown public capability.");
  }
  return await db.transaction(async (transaction) => {
    const lock = input.consume ? " FOR UPDATE" : input.lockForRead === true ? " FOR SHARE" : "";
    const row = await readPublicToken(transaction, input, hash, now, lock);
    if (input.consume || !input.allowExhausted) assertPublicTokenHasUses(row);
    if (input.consume) await consumePublicTokenUse(transaction, row, now);
    return mapTokenRow(row);
  });
}

type RegistrationFormAccess = { workspaceId: string; instanceId: string; submissionId: string; token: string };

export async function resolveNeoRegistrationFormAccess(db: AppDatabase, input: RegistrationFormAccess) {
  return await db.transaction(async (tx) => {
    const now = new Date().toISOString();
    const row = await readPublicToken(tx, {
      workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId, requiredCapability: "form.submit",
    }, publicTokenHash(input.token), now, " FOR SHARE");
    return await readReplacementAccess(tx, input, row);
  });
}

async function readReplacementAccess(db: AppDatabase, input: RegistrationFormAccess, row: TokenRow) {
  if (row.max_uses === null || row.used_count < row.max_uses) return undefined;
  // The original form grant can re-open only a staff-reopened registration with a document correction.
  const corrections = await readNeoDocumentCorrections(db, input, row.correction_form_grant_id ?? row.id);
  if (!corrections) throw invalidToken();
  const { canResubmit, recovered, recovery, pendingDocumentIds, expiredDocumentIds } = corrections;
  return { canResubmit, recovered, recovery, pendingDocumentIds, expiredDocumentIds };
}

export async function submitWithNeoPublicFormAccess(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId: string; expectedRevision: number; token: string; allowReplacement?: boolean;
  omitUncheckedDocuments?: readonly string[];
}, submit: (transaction: AppDatabase) => Promise<string>) {
  const hash = publicTokenHash(input.token);
  return await db.transaction(async (transaction) => {
    const now = new Date().toISOString();
    const row = await readPublicToken(transaction, {
      workspaceId: input.workspaceId, scopeType: "submission",
      scopeRef: input.submissionId, requiredCapability: "form.submit",
    }, hash, now, " FOR UPDATE");
    const key = [row.workspace_id, input.instanceId, input.submissionId, input.expectedRevision, row.id];
    const receipt = await transaction.queryOne<{ submitted_at: string }>(
      `SELECT submitted_at FROM neo_form_submission_receipts
       WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND revision = $4 AND public_access_token_id = $5`,
      key,
    );
    if (receipt) return { submissionId: input.submissionId, status: "submitted" as const, submittedAt: receipt.submitted_at };
    const replacement = await readReplacementAccess(transaction, input, row);
    if (replacement && (!canSubmitNeoDocumentCorrections(replacement, input.omitUncheckedDocuments)
      || (!input.allowReplacement && !replacement.recovered))) throw invalidToken();
    const submittedAt = await submit(transaction);
    if (!replacement) await consumePublicTokenUse(transaction, row, submittedAt);
    await transaction.execute(
      `INSERT INTO neo_form_submission_receipts
       (workspace_id, instance_id, submission_id, revision, public_access_token_id, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [...key, submittedAt],
    );
    return { submissionId: input.submissionId, status: "submitted" as const, submittedAt };
  });
}

export function neoDocumentUploadTokenScope(input: { requestId: string; submissionId: string; formToken?: string }) {
  return input.formToken === undefined
    ? { scopeType: "document_request" as const, scopeRef: input.requestId }
    : { scopeType: "submission" as const, scopeRef: input.submissionId };
}

export async function readNeoPublicDocumentUploadReceipt(db: AppDatabase, input: {
  token: string; workspaceId: string; instanceId: string; submissionId: string; requestId: string; operationKey: string; formToken?: string;
}) {
  const hash = publicTokenHash(input.token);
  return await db.transaction(async (tx) => {
    const row = await readPublicToken(tx, {
      workspaceId: input.workspaceId, ...neoDocumentUploadTokenScope(input), requiredCapability: "document.upload",
    }, hash, new Date().toISOString(), " FOR SHARE");
    const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [row.workspace_id]);
    if (!workspace) throw invalidToken();
    return await tx.queryOne<{
      id: string; field_key: string; status: string; valid_until: string; content_hash: string;
      content_type: string; display_name: string; replaces_revision_id: string | null;
    }>(
      `SELECT revision.id, revision.field_key, revision.status, revision.valid_until, revision.content_hash,
         revision.content_type, revision.display_name, revision.replaces_revision_id
       FROM neo_document_revisions revision JOIN neo_document_requests request
         ON request.workspace_id = revision.workspace_id AND request.id = revision.request_id
       WHERE request.workspace_id = $1 AND request.instance_id = $2 AND request.submission_id = $3 AND request.id = $4
         AND revision.operation_key = $5 AND revision.uploaded_by_token_id = $6
         AND revision.status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
         AND revision.valid_until > $7`,
      [row.workspace_id, input.instanceId, input.submissionId, input.requestId, input.operationKey, row.id, new Date().toISOString()],
    );
  });
}

export async function startWithNeoPublicProgrammeAccess(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; formKey: string; token: string; operationKey: string; secret: string; whatsappOriginEventId?: string;
}, startDraft: (transaction: AppDatabase, mayUpload: boolean) => Promise<{ submissionId: string }>) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.operationKey) || typeof input.secret !== "string" || input.secret.length < 32) {
    throw new NeoPublicAccessError("invalid_input", "A valid registration operation is required.");
  }
  const hash = publicTokenHash(input.token);
  const operationDigest = hashToken(input.operationKey);
  return await db.transaction(async (tx) => {
    const now = new Date().toISOString();
    const parent = await readPublicToken(tx, {
      workspaceId: input.workspaceId, scopeType: "programme", scopeRef: input.instanceId, requiredCapability: "form.submit",
    }, hash, now, " FOR UPDATE");
    const key = [parent.workspace_id, input.instanceId, parent.id, operationDigest];
    const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active'", [parent.workspace_id]);
    if (!workspace) throw invalidToken();
    const { formToken, statusToken } = registrationTokens(input.secret, key);
    const previous = await tx.queryOne<{ submission_id: string; form_key: string; form_grant_id: string; status_grant_id: string }>(
      `SELECT receipt.submission_id, draft.form_key, receipt.form_grant_id, receipt.status_grant_id
       FROM neo_public_registration_starts receipt JOIN neo_form_drafts draft
         ON draft.workspace_id = receipt.workspace_id AND draft.instance_id = receipt.instance_id AND draft.submission_id = receipt.submission_id
       WHERE receipt.workspace_id = $1 AND receipt.instance_id = $2 AND receipt.programme_grant_id = $3 AND receipt.operation_digest = $4`, key,
    );
    if (previous) {
      if (previous.form_key !== input.formKey) throw invalidToken();
      const scope = { workspaceId: parent.workspace_id, scopeType: "submission" as const, scopeRef: previous.submission_id };
      const form = await readPublicToken(tx, { ...scope, requiredCapability: "form.submit" }, hashToken(formToken), now, " FOR SHARE");
      const status = await readPublicToken(tx, { ...scope, requiredCapability: "status.read_own" }, hashToken(statusToken), now, " FOR SHARE");
      if (form.id !== previous.form_grant_id || status.id !== previous.status_grant_id) throw invalidToken();
      return { submissionId: previous.submission_id, formToken, statusToken, expiresAt: status.expires_at, duplicate: true };
    }
    assertPublicTokenHasUses(parent);
    const capabilities = parseCapabilities(parent.capabilities_json);
    const { submissionId } = await startDraft(tx, capabilities.includes("document.upload"));
    const expiresAt = new Date(Date.parse(now) + 7 * 24 * 60 * 60 * 1000).toISOString();
    const formGrant = randomUUID();
    const statusGrant = randomUUID();
    const clientCapabilities = capabilities.filter((capability) =>
      capability === "document.upload" || capability === "document.download_own" || capability === "payment.initiate",
    );
    for (const [id, token, capabilities, maxUses] of [
      [formGrant, formToken, ["form.submit"], 1],
      [statusGrant, statusToken, ["status.read_own", ...clientCapabilities], null],
    ] as const) {
      await tx.execute(
        `INSERT INTO neo_public_access_tokens (id, workspace_id, token_hash, scope_type, scope_ref,
          capabilities_json, status, expires_at, max_uses, used_count, created_by_user_id, created_at, updated_at)
         VALUES ($1,$2,$3,'submission',$4,$5,'active',$6,$7,0,$8,$9,$9)`,
        [id, parent.workspace_id, hashToken(token), submissionId, JSON.stringify(capabilities), expiresAt, maxUses, parent.created_by_user_id, now],
      );
    }
    await tx.execute(
      `INSERT INTO neo_public_registration_starts
       (workspace_id, instance_id, programme_grant_id, operation_digest, submission_id, form_grant_id, status_grant_id, created_at, whatsapp_origin_event_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [...key, submissionId, formGrant, statusGrant, now, input.whatsappOriginEventId ?? null],
    );
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: parent.workspace_id, actor: { type: "public_token" }, action: "neo.public_registration.started",
      subjectType: "neo_programme_submission", subjectId: submissionId, now,
      metadata: { instanceId: input.instanceId, formKey: input.formKey },
    });
    return { submissionId, formToken, statusToken, expiresAt, duplicate: false };
  });
}

function registrationTokens(secret: string, key: string[]) {
  const tokenFor = (role: string) => createHmac("sha256", secret)
    .update(JSON.stringify(["neo-registration-v1", ...key, role])).digest("base64url");
  return { formToken: tokenFor("form"), statusToken: tokenFor("status") };
}

// Legacy WhatsApp STATUS cookies shared the registration's status token. Only the
// paired form secret distinguishes a REGISTER session from a copied status token.
export async function isNeoWhatsAppStatusOnly(db: AppDatabase, input: RegistrationFormAccess, formToken: string) {
  return Boolean(await db.queryOne(
    `SELECT start.submission_id FROM neo_public_registration_starts start
     JOIN neo_public_access_tokens status ON status.workspace_id = start.workspace_id AND status.id = start.status_grant_id
     WHERE start.workspace_id = $1 AND start.instance_id = $2 AND start.submission_id = $3
       AND start.whatsapp_origin_event_id IS NOT NULL AND status.token_hash = $4
       AND NOT EXISTS (
         SELECT 1 FROM neo_public_access_tokens form WHERE form.workspace_id = start.workspace_id
           AND form.id = start.form_grant_id AND form.token_hash = $5 AND form.status = 'active' AND form.expires_at > $6
       )`,
    [input.workspaceId, input.instanceId, input.submissionId, hashToken(input.token), hashToken(formToken), new Date().toISOString()],
  ));
}

export async function readNeoWhatsAppRegistrationAccess(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; operationKey: string; secret: string; submissionId?: string;
}) {
  const digest = hashToken(input.operationKey);
  const row = await db.queryOne<{ submission_id: string; programme_grant_id: string; status_grant_id: string; form_grant_id: string }>(
    `SELECT submission_id, programme_grant_id, status_grant_id, form_grant_id FROM neo_public_registration_starts
     WHERE workspace_id = $1 AND instance_id = $2 AND operation_digest = $3 AND whatsapp_origin_event_id IS NOT NULL
       AND ($4::text IS NULL OR submission_id = $4)`,
    [input.workspaceId, input.instanceId, digest, input.submissionId ?? null],
  );
  if (!row) return undefined;
  const { formToken, statusToken } = registrationTokens(input.secret, [input.workspaceId, input.instanceId, row.programme_grant_id, digest]);
  const scope = { workspaceId: input.workspaceId, scopeType: "submission" as const, scopeRef: row.submission_id };
  const now = new Date().toISOString();
  const status = await readPublicToken(db, { ...scope, requiredCapability: "status.read_own" }, hashToken(statusToken), now, "");
  if (status.id !== row.status_grant_id) throw invalidToken();
  assertPublicTokenHasUses(status);
  let usableFormToken: string | null = null;
  try {
    const form = await readPublicToken(db, { ...scope, requiredCapability: "form.submit" }, hashToken(formToken), now, "");
    if (form.id === row.form_grant_id) {
      await readReplacementAccess(db, { ...input, submissionId: row.submission_id, token: formToken }, form);
      usableFormToken = formToken;
    }
  } catch (error) {
    if (!(error instanceof NeoPublicAccessError && error.code === "invalid_token")) throw error;
  }
  return { submissionId: row.submission_id, statusToken, formToken: usableFormToken };
}

export async function readNeoWhatsAppCorrectionAccess(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; operationKey: string; secret: string; submissionId?: string;
  handoff?: { commandId: string; expiresAt: string; issue: boolean };
}) {
  return await db.transaction(async (tx) => {
    const now = new Date().toISOString();
    const original = await tx.queryOne<{ submission_id: string; form_grant_id: string; created_by_user_id: string }>(
      `SELECT start.submission_id, start.form_grant_id, form.created_by_user_id
       FROM neo_public_registration_starts start
       JOIN neo_workspaces workspace ON workspace.id = start.workspace_id AND workspace.status = 'active'
       JOIN neo_public_access_tokens form ON form.id = start.form_grant_id AND form.workspace_id = start.workspace_id
       JOIN neo_public_access_tokens status ON status.id = start.status_grant_id AND status.workspace_id = start.workspace_id
       JOIN neo_public_access_tokens programme ON programme.id = start.programme_grant_id AND programme.workspace_id = start.workspace_id
       WHERE start.workspace_id = $1 AND start.instance_id = $2 AND start.operation_digest = $3
         AND ($4::text IS NULL OR start.submission_id = $4) AND start.whatsapp_origin_event_id IS NOT NULL
         AND form.status <> 'revoked' AND status.status <> 'revoked' AND programme.status <> 'revoked'
         AND form.used_count = 1 AND status.capabilities_json::jsonb ? 'document.upload'
         AND (status.max_uses IS NULL OR status.used_count < status.max_uses)
         AND (form.status = 'expired' OR status.status = 'expired' OR form.expires_at <= $5 OR status.expires_at <= $5)
       FOR SHARE OF form, status, programme`,
      [input.workspaceId, input.instanceId, hashToken(input.operationKey), input.submissionId ?? null, now],
    );
    if (!original) return undefined;
    const submissionId = original.submission_id;
    const corrections = await readNeoDocumentCorrections(tx, { ...input, submissionId }, original.form_grant_id);
    if (!corrections || (corrections.canResubmit && !corrections.replacementUploaded)) return undefined;
    if (!input.handoff) return { submissionId, statusToken: null, formToken: null };
    const { commandId, expiresAt, issue } = input.handoff;
    if (expiresAt <= now) return undefined;
    const pair = (role: string) => createHmac("sha256", input.secret)
      .update(JSON.stringify(["neo-registration-correction-v1", input.workspaceId, input.instanceId, submissionId, commandId, role])).digest("base64url");
    const formToken = pair("form");
    const statusToken = pair("status");
    if (issue) {
      // An exhausted form grant always goes through the registration correction checks.
      for (const [token, capabilities, maxUses, usedCount] of [
        [formToken, ["form.submit"], 1, 1],
        [statusToken, ["status.read_own", "document.upload"], null, 0],
      ] as const) {
        const inserted = await tx.queryOne<{ id: string }>(
          `INSERT INTO neo_public_access_tokens (id, workspace_id, token_hash, scope_type, scope_ref, capabilities_json,
             status, expires_at, max_uses, used_count, created_by_user_id, created_at, updated_at, correction_form_grant_id, correction_submitted_at)
           VALUES ($1,$2,$3,'submission',$4,$5,'active',$6,$7,$8,$9,$10,$10,$11,$12)
           ON CONFLICT (token_hash) DO NOTHING RETURNING id`,
          [randomUUID(), input.workspaceId, hashToken(token), submissionId, JSON.stringify(capabilities), expiresAt, maxUses,
            usedCount, original.created_by_user_id, now, original.form_grant_id, corrections.submittedAt],
        );
        if (inserted && token === formToken) await recordNeoWorkspaceAuditEvent(tx, {
          workspaceId: input.workspaceId, actor: { type: "public_token" }, action: "neo.public_registration.correction_access_issued",
          subjectType: "neo_programme_submission", subjectId: submissionId, now, metadata: { instanceId: input.instanceId, expiresAt },
        });
      }
    }
    return { submissionId, statusToken, formToken };
  });
}

function publicTokenHash(value: unknown): string {
  const token = typeof value === "string" ? value.trim() : "";
  if (token.length < 20 || token.length > 200) throw invalidToken();
  return hashToken(token);
}

async function readPublicToken(
  db: AppDatabase,
  input: Omit<PublicTokenLookup, "token">,
  hash: string,
  now: string,
  lock: "" | " FOR SHARE" | " FOR UPDATE",
): Promise<TokenRow> {
  const row = await db.queryOne<TokenRow>(
    `SELECT * FROM neo_public_access_tokens
     WHERE token_hash = $1 AND status = 'active' AND expires_at > $2
       AND ($3::text IS NULL OR workspace_id = $3) AND ($4::text IS NULL OR scope_type = $4)
       AND ($5::text IS NULL OR scope_ref = $5)${lock}`,
    [hash, now, input.workspaceId ?? null, input.scopeType ?? null, input.scopeRef ?? null],
  );
  if (!row) throw invalidToken();
  if (input.requiredCapability !== undefined && !parseCapabilities(row.capabilities_json).includes(input.requiredCapability)) throw invalidToken();
  if (row.correction_form_grant_id) {
    const binding = await db.queryOne(
      `SELECT 1 FROM neo_public_registration_starts start
       JOIN neo_programme_submissions submission ON submission.workspace_id = start.workspace_id
         AND submission.instance_id = start.instance_id AND submission.id = start.submission_id
       JOIN neo_public_access_tokens form ON form.id = start.form_grant_id AND form.workspace_id = start.workspace_id
       JOIN neo_public_access_tokens status ON status.id = start.status_grant_id AND status.workspace_id = start.workspace_id
       JOIN neo_public_access_tokens programme ON programme.id = start.programme_grant_id AND programme.workspace_id = start.workspace_id
       WHERE start.workspace_id = $1 AND start.submission_id = $2 AND start.form_grant_id = $3
         AND form.status <> 'revoked' AND status.status <> 'revoked' AND programme.status <> 'revoked'
         AND (status.max_uses IS NULL OR status.used_count < status.max_uses)
         AND ((submission.status = 'changes_requested' AND submission.submitted_at = $4)
           OR (submission.status = 'submitted' AND $5::boolean))
       ${lock ? "FOR SHARE OF form, status, programme" : ""}`,
      [row.workspace_id, row.scope_ref, row.correction_form_grant_id, row.correction_submitted_at,
        input.requiredCapability === "status.read_own" || input.requiredCapability === "form.submit"],
    );
    if (!binding) throw invalidToken();
  }
  return row;
}

function assertPublicTokenHasUses(row: TokenRow): void {
  if (row.max_uses !== null && row.used_count >= row.max_uses) throw invalidToken();
}

async function consumePublicTokenUse(db: AppDatabase, row: TokenRow, now: string): Promise<void> {
  await db.execute(
    "UPDATE neo_public_access_tokens SET used_count = used_count + 1, updated_at = $1 WHERE workspace_id = $2 AND id = $3 AND status = 'active'",
    [now, row.workspace_id, row.id],
  );
  row.used_count += 1;
}

async function requireAuthorizedContext(db: AppDatabase, actorUserId: string, workspaceId: string) {
  try {
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission: "workspace.manage_members" });
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) throw new NeoPublicAccessError(error.code, error.message);
    throw error;
  }
}

async function loadTokenRow(db: AppDatabase, workspaceId: string, id: string): Promise<TokenRow | undefined> {
  return await db.queryOne<TokenRow>("SELECT * FROM neo_public_access_tokens WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
}

function mapTokenRow(row: TokenRow): NeoPublicAccessTokenRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeType: row.scope_type,
    scopeRef: row.scope_ref,
    capabilities: parseCapabilities(row.capabilities_json),
    ...(row.label ? { label: row.label } : {}),
    status: row.status,
    expiresAt: row.expires_at,
    ...(row.max_uses !== null ? { maxUses: row.max_uses } : {}),
    usedCount: row.used_count,
    createdByUserId: row.created_by_user_id,
    ...(row.revoked_by_user_id ? { revokedByUserId: row.revoked_by_user_id } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function tokenAuditSnapshot(record: NeoPublicAccessTokenRecord) {
  return {
    id: record.id, workspaceId: record.workspaceId, scopeType: record.scopeType, scopeRef: record.scopeRef,
    capabilities: record.capabilities, ...(record.label ? { label: record.label } : {}), status: record.status,
    expiresAt: record.expiresAt, ...(record.maxUses !== undefined ? { maxUses: record.maxUses } : {}),
    usedCount: record.usedCount, ...(record.revokedByUserId ? { revokedByUserId: record.revokedByUserId } : {}),
    ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}), createdAt: record.createdAt, updatedAt: record.updatedAt,
  };
}

function invalidToken(): NeoPublicAccessError {
  return new NeoPublicAccessError("invalid_token", "Access link is invalid or expired.");
}

function validateScopeType(value: unknown): NeoPublicAccessScopeType {
  if (typeof value !== "string" || !NEO_PUBLIC_ACCESS_SCOPE_TYPES.includes(value as NeoPublicAccessScopeType)) {
    throw new NeoPublicAccessError("invalid_input", "Public access scope type is invalid.");
  }
  return value as NeoPublicAccessScopeType;
}

function validateCapabilities(value: unknown): NeoPublicAccessCapability[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > NEO_PUBLIC_ACCESS_CAPABILITIES.length) {
    throw new NeoPublicAccessError("invalid_input", "At least one valid public capability is required.");
  }
  const seen = new Set<NeoPublicAccessCapability>();
  for (const item of value) {
    if (typeof item !== "string" || !NEO_PUBLIC_ACCESS_CAPABILITIES.includes(item as NeoPublicAccessCapability)) {
      throw new NeoPublicAccessError("invalid_input", "Public access capability is invalid.");
    }
    if (seen.has(item as NeoPublicAccessCapability)) throw new NeoPublicAccessError("invalid_input", "Public access capabilities must be unique.");
    seen.add(item as NeoPublicAccessCapability);
  }
  return NEO_PUBLIC_ACCESS_CAPABILITIES.filter((capability) => seen.has(capability));
}

function parseCapabilities(json: string): NeoPublicAccessCapability[] {
  try {
    return validateCapabilities(JSON.parse(json));
  } catch {
    return [];
  }
}

function validateExpiresAt(value: unknown, now: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoPublicAccessError("invalid_input", "Token expiry must be an ISO date string.");
  const expires = new Date(value).toISOString();
  return expires;
}

function validateTokenExpiry(value: unknown, now: string): string {
  const expires = validateExpiresAt(value, now);
  const difference = Date.parse(expires) - Date.parse(now);
  if (difference <= 0 || difference > 90 * 24 * 60 * 60 * 1000) {
    throw new NeoPublicAccessError("invalid_input", "Token expiry must be in the future and within 90 days.");
  }
  return expires;
}

function validateMaxUses(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000000) {
    throw new NeoPublicAccessError("invalid_input", "Token max uses must be an integer from 1 to 1000000.");
  }
  return value;
}

function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoPublicAccessError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoPublicAccessError("invalid_input", `${label} cannot set unknown or server-owned field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoPublicAccessError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoPublicAccessError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  }
  return trimmed;
}

function optionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new NeoPublicAccessError("invalid_input", `${label} must be text.`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new NeoPublicAccessError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  return trimmed;
}
