import { randomBytes, randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { hasTaskErasureStarted } from "../neo-core/task-privacy";
import { getUser } from "../commerce/commerce";
import { homesParticipantsOf } from "../homes/homes-privacy";
import type { AppDatabase } from "./db";
import { canonicalParticipantPhoneKeyOf, withCanonicalParticipantLock } from "./identity";
import { withHomesCapabilityDispatchGate } from "./platform/homes-capability-dispatch";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import type { UploadStorage } from "./uploads";
import { createPlatformLifecycleRecorder } from "./platform/domain-observability";
import {
  PRIVACY_FULFILMENT_PLAN_VERSION,
  applyPrivacyLegalHold,
  privacyFulfilmentRegistry,
  privacyFulfilmentTasksForRequest,
  recordPrivacyProviderFulfilmentEvidence,
  releasePrivacyLegalHold,
  runPrivacyFulfilment,
  type PrivacyFulfilmentCategory,
  type PrivacyFulfilmentReasonCode,
} from "./privacy-fulfilment";

export {
  PRIVACY_FULFILMENT_PLAN_VERSION,
  applyPrivacyLegalHold,
  privacyFulfilmentRegistry,
  privacyFulfilmentTasksForRequest,
  recordPrivacyProviderFulfilmentEvidence,
  releasePrivacyLegalHold,
};
export type { PrivacyFulfilmentTask, PrivacyLegalHold } from "./privacy-fulfilment";

export type PrivacyRequestStatus = "pending" | "in_review" | "fulfilment_blocked" | "completed" | "rejected";
export type PrivacyReviewStatus = Exclude<PrivacyRequestStatus, "pending" | "fulfilment_blocked">;
export type PrivacyFulfilmentCategoryOutcome = "fulfilled" | "blocked";

export type PrivacyFulfilmentCategoryResult = {
  category: PrivacyFulfilmentCategory | "historical_completion";
  outcome: PrivacyFulfilmentCategoryOutcome;
  reasonCode: PrivacyFulfilmentReasonCode;
};

export type PrivacyFulfilmentAssessment = {
  id: string;
  requestId: string;
  planVersion: string;
  outcome: "complete" | "blocked" | "review_required";
  categoryResults: PrivacyFulfilmentCategoryResult[];
  assessedAt: string;
};

type PrivacyRequestRow = {
  id: string;
  user_id: string;
  phone_number: string;
  request_type: "deletion";
  status: PrivacyRequestStatus;
  confirmation_code: string;
  requested_at: string;
  resolved_at: string | null;
  resolution_notes: string | null;
};

export type PrivacyRequestRecord = {
  id: string;
  userId: string;
  phoneNumber: string;
  requestType: "deletion";
  status: PrivacyRequestStatus;
  confirmationCode: string;
  requestedAt: string;
  resolvedAt?: string;
  resolutionNotes?: string;
  fulfilmentAssessment?: PrivacyFulfilmentAssessment;
};

export function canTransitionPrivacyRequestStatus(from: PrivacyRequestStatus, to: PrivacyReviewStatus): boolean {
  return (PRIVACY_REQUEST_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

export async function createPrivacyDeletionRequest(
  db: AppDatabase,
  input: { userId: string; phoneNumber: string },
): Promise<{ request: PrivacyRequestRecord; duplicate: boolean }> {
  const phoneNumber = normalizeNigerianWhatsAppPhone(input.phoneNumber);

  return await db.withAdvisoryLock(`privacy-deletion:${phoneNumber}`, async () => await db.transaction(async (transaction) => {
    const user = await getUser(transaction, input.userId);
    if (normalizeNigerianWhatsAppPhone(user.phoneNumber) !== phoneNumber) {
      throw new Error("This deletion request must use the verified WhatsApp phone for the user.");
    }

    const existing = await openPrivacyDeletionRequestForPhone(transaction, phoneNumber);
    if (existing) return { request: existing, duplicate: true };

    const requestedAt = new Date().toISOString();
    const id = randomUUID();
    const confirmationCode = `NEO-PRIV-${randomBytes(8).toString("hex").toUpperCase()}`;
    const inserted = await transaction.execute(
      `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
       VALUES ($1, $2, $3, 'deletion', 'pending', $4, $5)
       ON CONFLICT DO NOTHING`,
      [id, user.id, phoneNumber, confirmationCode, requestedAt],
    );

    if (inserted.changes !== 1) {
      const duplicate = await openPrivacyDeletionRequestForPhone(transaction, phoneNumber);
      if (duplicate) return { request: duplicate, duplicate: true };
      throw new Error("Privacy deletion request could not be recorded.");
    }

    const request = await getPrivacyRequest(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: user.id },
      action: "privacy_request.opened",
      entityType: "privacy_request",
      entityId: request.id,
      before: null,
      after: request,
    });

    return { request, duplicate: false };
  }));
}

export async function privacyDeletionRequestForPhone(db: AppDatabase, phoneNumber: string): Promise<PrivacyRequestRecord | undefined> {
  const row = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM privacy_requests WHERE phone_number = $1 AND request_type = 'deletion' ORDER BY requested_at DESC, id DESC LIMIT 1",
    [normalizeNigerianWhatsAppPhone(phoneNumber)],
  );
  if (!row) return undefined;
  return await attachLatestFulfilmentAssessment(db, mapPrivacyRequest(row));
}

export async function privacyRequestsForReview(db: AppDatabase): Promise<PrivacyRequestRecord[]> {
  const rows = await db.query<PrivacyRequestRow & { assessment: PrivacyAssessmentRow | null }>(
    `SELECT r.*, row_to_json(latest) AS assessment
     FROM privacy_requests r
     LEFT JOIN (
       SELECT DISTINCT ON (privacy_request_id) *
       FROM privacy_fulfilment_assessments
       ORDER BY privacy_request_id, assessed_at DESC, id DESC
     ) latest ON latest.privacy_request_id = r.id
     ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'in_review' THEN 1 WHEN 'fulfilment_blocked' THEN 2 ELSE 3 END,
              r.requested_at ASC, r.id ASC`,
  );
  return rows.map((row) => withFulfilmentAssessment(mapPrivacyRequest(row), row.assessment));
}

export async function reviewPrivacyRequest(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    requestId: string;
    status: PrivacyReviewStatus;
    notes: string;
    executionEnabled?: boolean;
    enforceFulfilmentProof?: boolean;
    now?: string;
    uploadStorage?: UploadStorage;
  },
): Promise<PrivacyRequestRecord> {
  if (input.actor.actorType !== "admin") throw new Error("Only admins can review privacy requests.");
  if (!PRIVACY_REVIEW_STATUSES.includes(input.status)) throw new Error(`Invalid privacy review status: ${input.status}`);
  const notes = input.notes.trim();
  if (!notes) throw new Error("Review notes are required.");

  const review = () => db.withAdvisoryLock(`privacy-request:${input.requestId}`, async () => await db.transaction(async (transaction) => {
    const before = await getPrivacyRequest(transaction, input.requestId);
    if (input.status === "rejected") {
      const assertRejectable = async (db: AppDatabase) => {
        if (await hasTaskErasureStarted(db, before.userId, before.id)) {
          throw new Error("Erasure has already started. Resolve any remaining hold or fulfilment blocker, then retry completion.");
        }
      };
      // Keep the canonical lock through the status update, so a Homes erase and rejection agree on the hold.
      if (canonicalParticipantPhoneKeyOf(before.phoneNumber)) {
        await withCanonicalParticipantLock(transaction, before.phoneNumber, assertRejectable);
      } else {
        await assertRejectable(transaction);
      }
    }
    const historicalCompletionNeedsRemediation = before.status === "completed"
      && input.status === "completed"
      && (before.fulfilmentAssessment?.planVersion !== PRIVACY_FULFILMENT_PLAN_VERSION
        || before.fulfilmentAssessment.outcome !== "complete");
    if (before.status === "completed" && input.status === "completed" && !historicalCompletionNeedsRemediation) return before;
    if (!historicalCompletionNeedsRemediation && !canTransitionPrivacyRequestStatus(before.status, input.status)) {
      if (before.status === "completed" || before.status === "rejected") throw new Error("This privacy request is already closed.");
      throw new Error(`Cannot move privacy request from ${before.status} to ${input.status}.`);
    }

    const reviewedAt = input.now ?? new Date().toISOString();
    let nextStatus: PrivacyRequestStatus = input.status;
    let resolutionNotes = notes;
    let auditAction = `privacy_request.${input.status}`;
    if (input.status === "completed") {
      const tasks = await runPrivacyFulfilment(transaction, {
        actor: input.actor,
        subject: { requestId: before.id, userId: before.userId, phoneNumber: before.phoneNumber },
        executionEnabled: input.executionEnabled !== false,
        uploadStorage: input.uploadStorage,
        now: reviewedAt,
      });
      const assessment = await recordPrivacyFulfilmentAssessment(transaction, before, reviewedAt, tasks);
      if (assessment.outcome !== "complete") {
        nextStatus = "fulfilment_blocked";
        resolutionNotes = "Completion is blocked because the full deletion and anonymisation postconditions are not yet proved. Review the category assessment before retrying.";
        auditAction = "privacy_request.fulfilment_blocked";
      }
    }
    const resolvedAt = nextStatus === "completed" || nextStatus === "rejected" ? reviewedAt : undefined;
    const updated = await transaction.execute(
      "UPDATE privacy_requests SET status = $1, resolved_at = $2, resolution_notes = $3 WHERE id = $4 AND status = $5",
      [nextStatus, resolvedAt ?? null, resolutionNotes, before.id, before.status],
    );
    if (updated.changes !== 1) throw new Error("Privacy request changed during review; reload and try again.");
    // A rejected request never runs again, so its chat step does not keep a number for later.
    if (nextStatus === "rejected") {
      await transaction.execute("UPDATE privacy_fulfilment_tasks SET evidence_json = evidence_json::jsonb - ARRAY['erasedNumber', 'erasedAt'] WHERE privacy_request_id = $1", [before.id]);
    }

    const after = await getPrivacyRequest(transaction, before.id);
    if (input.status === "completed") {
      const lifecycle = createPlatformLifecycleRecorder(transaction, {
        traceId: `privacy:${before.id}`,
        tenantId: "neo",
        domain: "commerce",
        sourceType: "privacy_request",
        sourceId: before.id,
        actorId: before.userId,
        executionId: before.id,
      });
      await lifecycle.record({
        eventKey: `${before.id}:request:${nextStatus}`,
        stage: "response",
        outcome: nextStatus === "completed" ? "completed" : "blocked",
        code: nextStatus === "completed"
          ? "privacy.request.user_visible.completed"
          : "privacy.request.user_visible.fulfilment_blocked",
        occurredAt: reviewedAt,
        metadata: {
          planVersion: PRIVACY_FULFILMENT_PLAN_VERSION,
          requestStatus: nextStatus,
        },
      });
    }
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: auditAction,
      entityType: "privacy_request",
      entityId: before.id,
      before: input.status === "completed" ? privacyRequestAuditSnapshot(before) : before,
      after: input.status === "completed" ? privacyRequestAuditSnapshot(after) : after,
    });

    return after;
  }));
  if (input.status !== "completed" || input.executionEnabled === false) return review();
  const request = await db.queryOne<{ user_id: string }>("SELECT user_id FROM privacy_requests WHERE id = $1", [input.requestId]);
  const participants = request ? (await homesParticipantsOf(db, request.user_id)).filter(({ erasable }) => erasable) : [];
  // Dispatch takes these gates in ID order before the participant lock, so the deletion does too. The last one here is taken first.
  return participants.sort((a, b) => b.tenant_id.localeCompare(a.tenant_id) || (a.id < b.id ? 1 : -1)).reduce<() => Promise<PrivacyRequestRecord>>((run, { id, tenant_id }) =>
    () => withHomesCapabilityDispatchGate(db, tenant_id, [id], run), review)();
}

function privacyRequestAuditSnapshot(request: PrivacyRequestRecord): Record<string, unknown> {
  return {
    id: request.id,
    userId: request.userId,
    requestType: request.requestType,
    status: request.status,
    requestedAt: request.requestedAt,
    resolvedAt: request.resolvedAt ?? null,
    fulfilmentOutcome: request.fulfilmentAssessment?.outcome ?? null,
    fulfilmentPlanVersion: request.fulfilmentAssessment?.planVersion ?? null,
  };
}

export async function getPrivacyRequest(db: AppDatabase, id: string): Promise<PrivacyRequestRecord> {
  const row = await db.queryOne<PrivacyRequestRow>("SELECT * FROM privacy_requests WHERE id = $1", [id]);
  if (!row) throw new Error(`Privacy request not found: ${id}`);
  return await attachLatestFulfilmentAssessment(db, mapPrivacyRequest(row));
}

async function openPrivacyDeletionRequestForPhone(db: AppDatabase, phoneNumber: string): Promise<PrivacyRequestRecord | undefined> {
  const row = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM privacy_requests WHERE phone_number = $1 AND request_type = 'deletion' AND status IN ('pending', 'in_review', 'fulfilment_blocked') ORDER BY requested_at DESC, id DESC LIMIT 1",
    [phoneNumber],
  );
  if (!row) return undefined;
  return await attachLatestFulfilmentAssessment(db, mapPrivacyRequest(row));
}

async function recordPrivacyFulfilmentAssessment(
  db: AppDatabase,
  request: PrivacyRequestRecord,
  assessedAt: string,
  tasks: Awaited<ReturnType<typeof privacyFulfilmentTasksForRequest>>,
): Promise<PrivacyFulfilmentAssessment> {
  const categoryResults: PrivacyFulfilmentCategoryResult[] = privacyFulfilmentRegistry.map((handler) => {
    const categoryTasks = tasks.filter((task) => task.category === handler.category);
    const fulfilled = categoryTasks.length > 0 && categoryTasks.every((task) => task.status === "completed" || task.status === "cancelled");
    const reasonCode = fulfilled
      ? (categoryTasks.find((task) => task.reasonCode === "legal_hold_applied")?.reasonCode
        ?? (categoryTasks.every((task) => task.operation === "verify_postcondition") ? "no_records" : "handler_complete"))
      : (categoryTasks.find((task) => task.status === "blocked")?.reasonCode ?? "postcondition_failed");
    return {
      category: handler.category,
      outcome: fulfilled ? "fulfilled" : "blocked",
      reasonCode: reasonCode as PrivacyFulfilmentReasonCode,
    };
  });
  const assessment: PrivacyFulfilmentAssessment = {
    id: randomUUID(),
    requestId: request.id,
    planVersion: PRIVACY_FULFILMENT_PLAN_VERSION,
    outcome: categoryResults.every((result) => result.outcome === "fulfilled") ? "complete" : "blocked",
    categoryResults,
    assessedAt,
  };
  const latest = await db.queryOne<{
    id: string;
    outcome: "complete" | "blocked" | "review_required";
    category_results_json: string;
    assessed_at: string;
  }>(
    `SELECT id, outcome, category_results_json, assessed_at
     FROM privacy_fulfilment_assessments
     WHERE privacy_request_id = $1 AND plan_version = $2
     ORDER BY assessed_at DESC, id DESC LIMIT 1`,
    [request.id, PRIVACY_FULFILMENT_PLAN_VERSION],
  );
  if (
    latest
    && latest.outcome === assessment.outcome
    && latest.category_results_json === JSON.stringify(assessment.categoryResults)
  ) {
    return {
      ...assessment,
      id: latest.id,
      assessedAt: latest.assessed_at,
    };
  }
  await db.execute(
    `INSERT INTO privacy_fulfilment_assessments (
      id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at
    ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [assessment.id, assessment.requestId, assessment.planVersion, assessment.outcome, JSON.stringify(assessment.categoryResults), assessment.assessedAt],
  );
  return assessment;
}

type PrivacyAssessmentRow = {
  id: string;
  privacy_request_id: string;
  plan_version: string;
  outcome: "complete" | "blocked" | "review_required";
  category_results_json: string;
  assessed_at: string;
};

async function attachLatestFulfilmentAssessment(db: AppDatabase, request: PrivacyRequestRecord): Promise<PrivacyRequestRecord> {
  const row = await db.queryOne<PrivacyAssessmentRow>(
    `SELECT * FROM privacy_fulfilment_assessments
     WHERE privacy_request_id = $1
     ORDER BY assessed_at DESC, id DESC LIMIT 1`,
    [request.id],
  );
  return withFulfilmentAssessment(request, row);
}

function withFulfilmentAssessment(request: PrivacyRequestRecord, row: PrivacyAssessmentRow | null | undefined): PrivacyRequestRecord {
  if (!row) return request;
  return {
    ...request,
    fulfilmentAssessment: {
      id: row.id,
      requestId: row.privacy_request_id,
      planVersion: row.plan_version,
      outcome: row.outcome,
      categoryResults: JSON.parse(row.category_results_json) as PrivacyFulfilmentCategoryResult[],
      assessedAt: row.assessed_at,
    },
  };
}

function mapPrivacyRequest(row: PrivacyRequestRow): PrivacyRequestRecord {
  return {
    id: row.id,
    userId: row.user_id,
    phoneNumber: row.phone_number,
    requestType: row.request_type,
    status: row.status,
    confirmationCode: row.confirmation_code,
    requestedAt: row.requested_at,
    resolvedAt: row.resolved_at ?? undefined,
    resolutionNotes: row.resolution_notes ?? undefined,
  };
}

const PRIVACY_REVIEW_STATUSES: readonly PrivacyReviewStatus[] = ["in_review", "completed", "rejected"];
const PRIVACY_REQUEST_STATUS_TRANSITIONS: Record<PrivacyRequestStatus, readonly PrivacyReviewStatus[]> = {
  pending: ["in_review", "completed", "rejected"],
  in_review: ["completed", "rejected"],
  fulfilment_blocked: ["in_review", "completed", "rejected"],
  completed: [],
  rejected: [],
};
