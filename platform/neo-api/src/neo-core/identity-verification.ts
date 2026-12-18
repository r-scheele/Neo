import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { NinVerificationProvider } from "../shared/nin-verification";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import type { NeoWorkspacePermission } from "./membership";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export const NEO_VERIFICATION_CHECK_KINDS = ["document", "government_id", "phone", "business"] as const;
type CheckKind = typeof NEO_VERIFICATION_CHECK_KINDS[number];
type Status = "awaiting_consent" | "ready" | "checking" | "retry" | "review" | "verified" | "rejected" | "withdrawn" | "expired";
export type NeoVerificationEvidenceResult = "verified" | "rejected" | "retry" | "review";
export type NeoApplicationVerificationScope = { instanceId: string; submissionId: string };
type RequestRef = { workspaceId: string; requestId: string; application?: NeoApplicationVerificationScope };
type RequestRow = {
  id: string; workspace_id: string; definition_id: string | null; subject_user_id: string;
  application_instance_id: string | null; application_submission_id: string | null;
  check_kind: CheckKind; purpose: string; policy_version: string; status: Status; attempts: number;
  consented_at: Date | string | null; expires_at: Date | string; retry_at: Date | string | null;
  active_attempt_id: string | null; claim_expires_at: Date | string | null;
};
export type NeoVerificationEvidenceContext = RequestRef & {
  definitionId: string | null; subjectUserId: string; kind: CheckKind; purpose: string; policyVersion: string; attemptId: string;
};
type EvidenceAdapter = (context: NeoVerificationEvidenceContext, capture: unknown) => Promise<NeoVerificationEvidenceResult>;
export type NeoVerificationOptions = {
  adapters?: Partial<Record<CheckKind, EvidenceAdapter>>;
  reviewEvidence?: (db: AppDatabase, context: Omit<NeoVerificationEvidenceContext, "attemptId">, evidence: unknown) => Promise<"verified" | "rejected" | undefined>;
  clock?: () => Date;
};
export type NeoVerificationRequestDetails = { kind: CheckKind; purpose: string; policyVersion: string };
type OpenRequest = NeoVerificationRequestDetails & { workspaceId: string; actorUserId: string } & (
  { subjectUserId: string; definitionId?: string; application?: never; idempotencyKey?: never }
  | { application: NeoApplicationVerificationScope; idempotencyKey: string; subjectUserId?: never; definitionId?: never }
);

const MAX_ATTEMPTS = 3;
const CLAIM_MS = 30_000;
const RETRY_MS = 60_000;
const REQUEST_MS = 30 * 24 * 60 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const KEY = /^[a-z][a-z0-9_.-]{0,63}$/;

export class NeoVerificationError extends Error {
  constructor(public readonly code: "invalid_input" | "not_found" | "forbidden" | "blocked", message: string) {
    super(message);
    this.name = "NeoVerificationError";
  }
}

export function assertIndependentVerificationReviewer(subjectUserId: string, actorUserId: string) {
  if (subjectUserId === actorUserId) {
    throw new NeoVerificationError("forbidden", "You cannot approve or reject your own verification.");
  }
}

export function createNeoGovernmentIdEvidenceAdapter(
  provider: NinVerificationProvider,
  verifiedPhoneForSubject: (subjectUserId: string) => Promise<string | undefined>,
): EvidenceAdapter {
  return async (context, capture) => {
    if (context.kind !== "government_id" || typeof capture !== "string" || !/^\d{11}$/.test(capture)) return "review";
    const phone = await verifiedPhoneForSubject(context.subjectUserId);
    if (!phone) return "review";
    const result = await provider.verifyNin({ nin: capture, requestId: context.attemptId, subjectPhone: phone });
    const expected = normalizeNigerianWhatsAppPhone(phone);
    const registered = normalizeNigerianWhatsAppPhone(result.registeredPhone);
    return registered === expected ? "verified" : "review";
  };
}

export function createNeoVerificationService(db: AppDatabase, options: NeoVerificationOptions = {}) {
  const clock = options.clock ?? (() => new Date());

  async function check(ref: RequestRef, actorUserId: string, capture: unknown) {
    const claim = await db.transaction(async (tx) => {
      const row = await lockRequest(tx, ref);
      await requireSubject(tx, row, actorUserId);
      const at = clock();
      if (isExpired(row, at) || !canAttempt(row, at)) {
        throw new NeoVerificationError("blocked", "This verification cannot start a check.");
      }
      const adapter = options.adapters?.[row.check_kind];
      if (!adapter) throw new NeoVerificationError("blocked", "No trusted evidence checker is configured.");
      if (row.attempts >= MAX_ATTEMPTS) throw new NeoVerificationError("blocked", "The verification attempt limit has been reached.");
      const attemptId = randomUUID();
      const attemptNumber = row.attempts + 1;
      await tx.execute(
        `INSERT INTO neo_verification_attempts (id, workspace_id, request_id, sequence, result, created_at)
         VALUES ($1,$2,$3,$4,'checking',$5)`,
        [attemptId, ref.workspaceId, ref.requestId, attemptNumber, at.toISOString()],
      );
      await tx.execute(
        `UPDATE neo_verification_requests SET status = 'checking', attempts = $3, retry_at = NULL,
           active_attempt_id = $4, claim_expires_at = $5, updated_at = $6 WHERE workspace_id = $1 AND id = $2`,
        [ref.workspaceId, ref.requestId, attemptNumber, attemptId, new Date(at.getTime() + CLAIM_MS).toISOString(), at.toISOString()],
      );
      await audit(tx, row, "check_started", at, actorUserId);
      return { row, adapter, attemptId };
    });

    let observed: NeoVerificationEvidenceResult;
    try {
      observed = await claim.adapter({ ...evidenceContext(claim.row), attemptId: claim.attemptId }, capture);
    } catch {
      observed = "review";
    }
    return await db.transaction(async (tx) => {
      const row = await lockRequest(tx, ref);
      const at = clock();
      if (row.active_attempt_id !== claim.attemptId) return project(row, at);
      if (isExpired(row, at)) return await settle(tx, row, "expired", at);
      if (at >= new Date(row.claim_expires_at!)) return await settle(tx, row, "review", at);
      await requireSubject(tx, row, actorUserId);
      const result = observed === "verified" || observed === "rejected" ? observed
        : observed === "retry" && row.attempts < MAX_ATTEMPTS ? "retry" : "review";
      return await settle(tx, row, result, at);
    });
  }

  return {
    async open(input: OpenRequest) {
      if (!NEO_VERIFICATION_CHECK_KINDS.includes(input.kind)
        || typeof input.purpose !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.purpose)
        || typeof input.policyVersion !== "string" || !KEY.test(input.policyVersion)) {
        throw new NeoVerificationError("invalid_input", "Select a supported check and policy.");
      }
      if (input.application && (typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey))) {
        throw new NeoVerificationError("invalid_input", "Provide a verification request key.");
      }
      return await db.transaction(async (tx) => {
        const application = input.application;
        const [instanceId, submissionId] = applicationIds(application);
        // Match payment reservations and callbacks by locking the programme before its submission.
        const programme = application && await tx.queryOne<{ definition_id: string }>(
          "SELECT definition_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR SHARE",
          [input.workspaceId, instanceId],
        );
        const submission = programme && await tx.queryOne<{ created_by_user_id: string | null }>(
          `SELECT created_by_user_id FROM neo_programme_submissions
           WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application' FOR SHARE`,
          [input.workspaceId, instanceId, submissionId],
        );
        if (application && !submission) throw requestUnavailable();
        const scope = {
          workspace_id: input.workspaceId,
          definition_id: programme?.definition_id ?? input.definitionId ?? null,
          application_instance_id: instanceId,
        };
        await authorize(tx, scope, input.actorUserId, "verification.request");
        const subjectUserId = submission ? submission.created_by_user_id : input.subjectUserId;
        if (!subjectUserId) throw new NeoVerificationError("blocked", "The application has no signed-in creator.");
        const subject = await tx.queryOne("SELECT id FROM users WHERE id = $1 FOR SHARE", [subjectUserId]);
        if (!subject) throw new NeoVerificationError("not_found", "The verification subject is unavailable.");
        const at = clock();
        const row = await tx.queryOne<RequestRow>(
          `INSERT INTO neo_verification_requests (id, workspace_id, definition_id, subject_user_id, check_kind,
             purpose, policy_version, status, expires_at, created_at, updated_at, application_instance_id,
             application_submission_id, application_open_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'awaiting_consent',$8,$9,$9,$10,$11,$12)
           ON CONFLICT (workspace_id, application_instance_id, application_submission_id, application_open_key)
             WHERE application_open_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [randomUUID(), input.workspaceId, scope.definition_id, subjectUserId, input.kind, input.purpose,
            input.policyVersion, new Date(at.getTime() + REQUEST_MS).toISOString(), at.toISOString(),
            instanceId, submissionId, input.idempotencyKey ?? null],
        );
        if (!row) {
          const existing = await tx.queryOne<RequestRow>(
            `SELECT * FROM neo_verification_requests
             WHERE workspace_id = $1 AND application_instance_id = $2 AND application_submission_id = $3
               AND application_open_key = $4 FOR SHARE`,
            [input.workspaceId, instanceId, submissionId, input.idempotencyKey],
          );
          if (!existing) throw requestUnavailable();
          if (existing.subject_user_id !== subjectUserId || existing.check_kind !== input.kind
            || existing.purpose !== input.purpose || existing.policy_version !== input.policyVersion) {
            throw new NeoVerificationError("blocked", "This request key already belongs to a different verification.");
          }
          // Replay the opening receipt. Reading the current result requires separate authorization.
          return { ...project(existing, at), status: "awaiting_consent" as const, attempts: 0 };
        }
        await audit(tx, row, "opened", at, input.actorUserId);
        return project(row, at);
      });
    },
    async read(ref: RequestRef, actorUserId: string) {
      return await db.transaction(async (tx) => {
        const row = await lockRequest(tx, ref, false);
        if (row.subject_user_id === actorUserId) await requireSubject(tx, row, actorUserId);
        else await authorize(tx, row, actorUserId, "verification.read");
        return project(row, clock());
      });
    },
    async consent(ref: RequestRef, subjectUserId: string, decision: "grant" | "withdraw", policyVersion: string) {
      if (decision !== "grant" && decision !== "withdraw") throw new NeoVerificationError("invalid_input", "Choose grant or withdraw.");
      return await db.transaction(async (tx) => {
        const row = await lockRequest(tx, ref);
        await requireSubject(tx, row, subjectUserId);
        const at = clock();
        if (policyVersion !== row.policy_version) throw new NeoVerificationError("blocked", "The consent policy changed.");
        if (row.status === "withdrawn" && decision === "withdraw") return project(row, at);
        if (decision === "withdraw") return await settle(tx, row, "withdrawn", at, subjectUserId);
        if (isExpired(row, at) || row.status === "withdrawn") throw new NeoVerificationError("blocked", "The request is no longer available.");
        if (row.consented_at) return project(row, at);
        const updated = (await tx.queryOne<RequestRow>(
          `UPDATE neo_verification_requests SET status = 'ready', consented_at = $3, updated_at = $3
           WHERE workspace_id = $1 AND id = $2 RETURNING *`,
          [ref.workspaceId, ref.requestId, at.toISOString()],
        ))!;
        await audit(tx, updated, "consented", at, subjectUserId);
        return project(updated, at);
      });
    },
    verify: check,
    async review(ref: RequestRef, actorUserId: string, evidence: unknown) {
      return await db.transaction(async (tx) => {
        const row = await lockRequest(tx, ref);
        await authorize(tx, row, actorUserId, "verification.review");
        assertIndependentVerificationReviewer(row.subject_user_id, actorUserId);
        const at = clock();
        if (!canReview(row, at)) throw new NeoVerificationError("blocked", "The request is not awaiting review.");
        let result: "verified" | "rejected" | undefined;
        try {
          result = await options.reviewEvidence?.(tx, evidenceContext(row), evidence);
        } catch {
          throw new NeoVerificationError("blocked", "Trusted review evidence is unavailable.");
        }
        if (result !== "verified" && result !== "rejected") throw new NeoVerificationError("blocked", "Trusted review evidence is unavailable.");
        const completed = clock();
        return await settle(tx, row, isExpired(row, completed) ? "expired" : result, completed, actorUserId);
      });
    },
    async reject(ref: RequestRef, actorUserId: string) {
      return await db.transaction(async (tx) => {
        const row = await lockRequest(tx, ref);
        await authorize(tx, row, actorUserId, "verification.review");
        assertIndependentVerificationReviewer(row.subject_user_id, actorUserId);
        const at = clock();
        if (row.status === "rejected") return project(row, at);
        if (!canReview(row, at)) throw new NeoVerificationError("blocked", "The request is not awaiting review.");
        return await settle(tx, row, "rejected", at, actorUserId);
      });
    },
    async erase(ref: RequestRef, actorUserId: string) {
      return await db.transaction(async (tx) => {
        const row = await lockRequest(tx, ref);
        await authorize(tx, row, actorUserId, "verification.erase");
        await audit(tx, row, "erased", clock(), actorUserId);
        await tx.execute("DELETE FROM neo_verification_requests WHERE workspace_id = $1 AND id = $2", [ref.workspaceId, ref.requestId]);
      });
    },
    async sweep() {
      return await db.transaction(async (tx) => {
        const at = clock();
        const rows = await tx.query<RequestRow>(
          `SELECT * FROM neo_verification_requests
           WHERE (expires_at <= $1 AND status NOT IN ('expired','withdrawn')) OR (status = 'checking' AND claim_expires_at <= $1)
           ORDER BY workspace_id, expires_at, id LIMIT 50 FOR UPDATE SKIP LOCKED`, [at.toISOString()],
        );
        for (const row of rows) {
          const status = isExpired(row, at) ? "expired" : "review";
          await settle(tx, row, status, at);
        }
        return rows.length;
      });
    },
  };
}

function canAttempt(row: RequestRow, at: Date) {
  return row.status === "ready" || (row.status === "retry" && Boolean(row.retry_at && new Date(row.retry_at) <= at));
}

function canReview(row: RequestRow, at: Date) {
  return !isExpired(row, at) && (row.status === "ready" || row.status === "review");
}

function isExpired(row: RequestRow, at: Date) {
  return at >= new Date(row.expires_at);
}

function project(row: RequestRow, at: Date) {
  const status = row.status !== "withdrawn" && isExpired(row, at) ? "expired" : row.status;
  return { requestId: row.id, kind: row.check_kind, purpose: row.purpose, policyVersion: row.policy_version, status, attempts: row.attempts };
}

function evidenceContext(row: RequestRow): Omit<NeoVerificationEvidenceContext, "attemptId"> {
  return {
    workspaceId: row.workspace_id, requestId: row.id, definitionId: row.definition_id, subjectUserId: row.subject_user_id,
    kind: row.check_kind, purpose: row.purpose, policyVersion: row.policy_version,
    ...(row.application_instance_id && row.application_submission_id ? {
      application: { instanceId: row.application_instance_id, submissionId: row.application_submission_id },
    } : {}),
  };
}

async function lockRequest(db: AppDatabase, ref: RequestRef, write = true) {
  const [instanceId, submissionId] = applicationIds(ref.application);
  const row = await db.queryOne<RequestRow>(
    `SELECT * FROM neo_verification_requests WHERE workspace_id = $1 AND id = $2
       AND application_instance_id IS NOT DISTINCT FROM $3 AND application_submission_id IS NOT DISTINCT FROM $4
       ${write ? "FOR UPDATE" : "FOR SHARE"}`,
    [ref.workspaceId, ref.requestId, instanceId, submissionId],
  );
  if (!row) throw requestUnavailable();
  return row;
}

function applicationIds(application: NeoApplicationVerificationScope | undefined): [string | null, string | null] {
  if (application === undefined) return [null, null];
  const { instanceId, submissionId } = application;
  const validId = /^[A-Za-z0-9_-]{1,200}$/;
  if (typeof instanceId !== "string" || !validId.test(instanceId) || typeof submissionId !== "string" || !validId.test(submissionId)) {
    throw new NeoVerificationError("invalid_input", "Select an application submission.");
  }
  return [instanceId, submissionId];
}

function requestUnavailable() {
  return new NeoVerificationError("not_found", "The verification request is unavailable.");
}

async function requireSubject(db: AppDatabase, row: RequestRow, actorUserId: string) {
  if (row.subject_user_id !== actorUserId) {
    if (row.application_instance_id) throw requestUnavailable();
    throw new NeoVerificationError("forbidden", "Only the subject can use this verification capture.");
  }
  const workspace = await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [row.workspace_id]);
  if (!workspace) {
    if (row.application_instance_id) throw requestUnavailable();
    throw new NeoVerificationError("forbidden", "The workspace is unavailable.");
  }
}

async function authorize(
  db: AppDatabase, row: Pick<RequestRow, "workspace_id" | "definition_id" | "application_instance_id">, actorUserId: string, permission: NeoWorkspacePermission,
) {
  const workspaceId = row.workspace_id;
  const member = await db.queryOne<{ role_id: string }>(
    "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE", [workspaceId, actorUserId],
  );
  if (member) await db.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [workspaceId, member.role_id]);
  await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
  if (row.definition_id && !await db.queryOne(
    "SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2", [workspaceId, row.definition_id],
  )) {
    if (row.application_instance_id) throw requestUnavailable();
    throw new NeoVerificationError("not_found", "The verification scope is unavailable.");
  }
  try {
    await resolveNeoCoreTenantContext(db, {
      actorUserId, workspaceId, permission,
      scope: row.definition_id ? { type: "application", ref: row.definition_id } : { type: "workspace", ref: workspaceId },
    });
  } catch (error) {
    if (row.application_instance_id && error instanceof NeoTenantIsolationError
      && (error.code === "forbidden" || error.code === "not_found" || error.code === "workspace_inactive")) {
      throw requestUnavailable();
    }
    throw error;
  }
}

async function settle(db: AppDatabase, row: RequestRow, status: Status, at: Date, actorUserId?: string) {
  const now = at.toISOString();
  if (row.active_attempt_id) {
    const result = status === "withdrawn" || status === "expired" ? "discarded" : status;
    await db.execute(
      `UPDATE neo_verification_attempts SET result = $4, finished_at = $5
       WHERE workspace_id = $1 AND request_id = $2 AND id = $3 AND result = 'checking'`,
      [row.workspace_id, row.id, row.active_attempt_id, result, now],
    );
  }
  const updated = (await db.queryOne<RequestRow>(
    `UPDATE neo_verification_requests SET status = $3, active_attempt_id = NULL, claim_expires_at = NULL,
       retry_at = $4, verified_at = $5, updated_at = $6 WHERE workspace_id = $1 AND id = $2 RETURNING *`,
    [row.workspace_id, row.id, status, status === "retry" ? new Date(at.getTime() + RETRY_MS).toISOString() : null,
      status === "verified" ? now : null, now],
  ))!;
  await audit(db, updated, status, at, actorUserId);
  return project(updated, at);
}

async function audit(db: AppDatabase, row: RequestRow, event: string, at: Date, actorUserId?: string) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: row.workspace_id, actor: actorUserId ? { type: "user", userId: actorUserId } : { type: "system" },
    action: `neo.verification.${event}`, subjectType: "neo_verification_request", subjectId: row.id,
    now: at.toISOString(), metadata: { checkKind: row.check_kind },
  });
}
