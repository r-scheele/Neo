import { randomBytes, randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { getUser } from "./commerce";
import type { AppDatabase } from "./db";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import { fulfilRetentionPrivacyDeletion } from "./saved-intents";

export const PRIVACY_FULFILMENT_PLAN_VERSION = "neo-privacy-fulfilment-v1" as const;

export type PrivacyRequestStatus = "pending" | "in_review" | "fulfilment_blocked" | "completed" | "rejected";
export type PrivacyReviewStatus = Exclude<PrivacyRequestStatus, "pending" | "fulfilment_blocked">;
export type PrivacyFulfilmentCategoryOutcome = "fulfilled" | "blocked";

export type PrivacyFulfilmentCategoryResult = {
  category: "identity_profile" | "conversation_records" | "private_uploads" | "commerce_records" | "provider_records" | "retention_preferences" | "historical_completion";
  outcome: PrivacyFulfilmentCategoryOutcome;
  reasonCode: "handler_complete" | "no_records" | "handler_not_implemented" | "historical_completion_unassessed";
};

export type PrivacyFulfilmentAssessment = {
  id: string;
  requestId: string;
  planVersion: typeof PRIVACY_FULFILMENT_PLAN_VERSION;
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
  const rows = await db.query<PrivacyRequestRow>(
    "SELECT * FROM privacy_requests ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'in_review' THEN 1 WHEN 'fulfilment_blocked' THEN 2 ELSE 3 END, requested_at ASC, id ASC",
  );
  const requests: PrivacyRequestRecord[] = [];
  for (const row of rows) requests.push(await attachLatestFulfilmentAssessment(db, mapPrivacyRequest(row)));
  return requests;
}

export async function reviewPrivacyRequest(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    requestId: string;
    status: PrivacyReviewStatus;
    notes: string;
    enforceFulfilmentProof?: boolean;
  },
): Promise<PrivacyRequestRecord> {
  if (input.actor.actorType !== "admin") throw new Error("Only admins can review privacy requests.");
  if (!PRIVACY_REVIEW_STATUSES.includes(input.status)) throw new Error(`Invalid privacy review status: ${input.status}`);
  const notes = input.notes.trim();
  if (!notes) throw new Error("Review notes are required.");

  return await db.withAdvisoryLock(`privacy-request:${input.requestId}`, async () => await db.transaction(async (transaction) => {
    const before = await getPrivacyRequest(transaction, input.requestId);
    if (!canTransitionPrivacyRequestStatus(before.status, input.status)) {
      if (before.status === "completed" || before.status === "rejected") throw new Error("This privacy request is already closed.");
      throw new Error(`Cannot move privacy request from ${before.status} to ${input.status}.`);
    }

    if (before.status === "fulfilment_blocked" && input.status === "completed"
      && before.fulfilmentAssessment?.planVersion === PRIVACY_FULFILMENT_PLAN_VERSION
      && before.fulfilmentAssessment.outcome === "blocked") {
      return before;
    }

    const reviewedAt = new Date().toISOString();
    let nextStatus: PrivacyRequestStatus = input.status;
    let resolutionNotes = notes;
    let auditAction = `privacy_request.${input.status}`;
    if (input.status === "completed") {
      await fulfilRetentionPrivacyDeletion(transaction, before.userId, reviewedAt);
      const assessment = await recordPrivacyFulfilmentAssessment(transaction, before, reviewedAt);
      if (input.enforceFulfilmentProof !== false && assessment.outcome !== "complete") {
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

    const after = await getPrivacyRequest(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: auditAction,
      entityType: "privacy_request",
      entityId: before.id,
      before,
      after,
    });

    return after;
  }));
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
): Promise<PrivacyFulfilmentAssessment> {
  const presence = await db.queryOne<{
    conversation_records: boolean;
    private_uploads: boolean;
    commerce_records: boolean;
    provider_records: boolean;
  }>(
    `SELECT
      EXISTS (SELECT 1 FROM chat_sessions WHERE user_id = $1 OR phone_number = $2) AS conversation_records,
      EXISTS (SELECT 1 FROM private_uploads WHERE owner_user_id = $1) AS private_uploads,
      (EXISTS (SELECT 1 FROM addresses WHERE user_id = $1)
        OR EXISTS (SELECT 1 FROM carts WHERE buyer_id = $1)
        OR EXISTS (SELECT 1 FROM orders WHERE buyer_id = $1)
        OR EXISTS (SELECT 1 FROM merchants WHERE owner_user_id = $1)) AS commerce_records,
      EXISTS (
        SELECT 1 FROM whatsapp_webhook_events wwe
        JOIN message_events me ON me.id = wwe.message_event_id
        JOIN chat_sessions cs ON cs.id = me.chat_session_id
        WHERE cs.user_id = $1 OR cs.phone_number = $2
      ) AS provider_records`,
    [request.userId, request.phoneNumber],
  );
  if (!presence) throw new Error("Privacy fulfilment inventory could not be evaluated.");

  const unresolved = (category: PrivacyFulfilmentCategoryResult["category"], recordsPresent: boolean): PrivacyFulfilmentCategoryResult => ({
    category,
    outcome: recordsPresent ? "blocked" : "fulfilled",
    reasonCode: recordsPresent ? "handler_not_implemented" : "no_records",
  });
  const categoryResults: PrivacyFulfilmentCategoryResult[] = [
    { category: "identity_profile", outcome: "blocked", reasonCode: "handler_not_implemented" },
    unresolved("conversation_records", presence.conversation_records),
    unresolved("private_uploads", presence.private_uploads),
    unresolved("commerce_records", presence.commerce_records),
    unresolved("provider_records", presence.provider_records),
    { category: "retention_preferences", outcome: "fulfilled", reasonCode: "handler_complete" },
  ];
  const assessment: PrivacyFulfilmentAssessment = {
    id: randomUUID(),
    requestId: request.id,
    planVersion: PRIVACY_FULFILMENT_PLAN_VERSION,
    outcome: categoryResults.every((result) => result.outcome === "fulfilled") ? "complete" : "blocked",
    categoryResults,
    assessedAt,
  };
  await db.execute(
    `INSERT INTO privacy_fulfilment_assessments (
      id, privacy_request_id, plan_version, outcome, category_results_json, assessed_at
    ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [assessment.id, assessment.requestId, assessment.planVersion, assessment.outcome, JSON.stringify(assessment.categoryResults), assessment.assessedAt],
  );
  return assessment;
}

async function attachLatestFulfilmentAssessment(db: AppDatabase, request: PrivacyRequestRecord): Promise<PrivacyRequestRecord> {
  const row = await db.queryOne<{
    id: string;
    privacy_request_id: string;
    plan_version: string;
    outcome: "complete" | "blocked" | "review_required";
    category_results_json: string;
    assessed_at: string;
  }>(
    `SELECT * FROM privacy_fulfilment_assessments
     WHERE privacy_request_id = $1
     ORDER BY assessed_at DESC, id DESC LIMIT 1`,
    [request.id],
  );
  if (!row) return request;
  if (row.plan_version !== PRIVACY_FULFILMENT_PLAN_VERSION) throw new Error(`Unsupported privacy fulfilment plan version: ${row.plan_version}`);
  return {
    ...request,
    fulfilmentAssessment: {
      id: row.id,
      requestId: row.privacy_request_id,
      planVersion: PRIVACY_FULFILMENT_PLAN_VERSION,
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
