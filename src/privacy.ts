import { randomBytes, randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { getUser } from "./commerce";
import type { AppDatabase } from "./db";
import { normalizeNigerianWhatsAppPhone } from "./phone";
import { fulfilRetentionPrivacyDeletion } from "./saved-intents";

export type PrivacyRequestStatus = "pending" | "in_review" | "completed" | "rejected";
export type PrivacyReviewStatus = Exclude<PrivacyRequestStatus, "pending">;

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
  return row ? mapPrivacyRequest(row) : undefined;
}

export async function privacyRequestsForReview(db: AppDatabase): Promise<PrivacyRequestRecord[]> {
  const rows = await db.query<PrivacyRequestRow>(
    "SELECT * FROM privacy_requests ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'in_review' THEN 1 ELSE 2 END, requested_at ASC, id ASC",
  );
  return rows.map(mapPrivacyRequest);
}

export async function reviewPrivacyRequest(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    requestId: string;
    status: PrivacyReviewStatus;
    notes: string;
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

    const resolvedAt = input.status === "completed" || input.status === "rejected" ? new Date().toISOString() : undefined;
    if (input.status === "completed") {
      await fulfilRetentionPrivacyDeletion(transaction, before.userId, resolvedAt);
    }
    const updated = await transaction.execute(
      "UPDATE privacy_requests SET status = $1, resolved_at = $2, resolution_notes = $3 WHERE id = $4 AND status = $5",
      [input.status, resolvedAt ?? null, notes, before.id, before.status],
    );
    if (updated.changes !== 1) throw new Error("Privacy request changed during review; reload and try again.");

    const after = await getPrivacyRequest(transaction, before.id);
    await insertAuditLogAsync(transaction, {
      actor: input.actor,
      action: `privacy_request.${input.status}`,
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
  return mapPrivacyRequest(row);
}

async function openPrivacyDeletionRequestForPhone(db: AppDatabase, phoneNumber: string): Promise<PrivacyRequestRecord | undefined> {
  const row = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM privacy_requests WHERE phone_number = $1 AND request_type = 'deletion' AND status IN ('pending', 'in_review') ORDER BY requested_at DESC, id DESC LIMIT 1",
    [phoneNumber],
  );
  return row ? mapPrivacyRequest(row) : undefined;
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
  completed: [],
  rejected: [],
};
