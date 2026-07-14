import { randomBytes, randomUUID } from "node:crypto";

import { insertAuditLog } from "./audit";
import type { AuditActor } from "./audit";
import type { AppDatabase } from "./db";

type PrivacyRequestRow = {
  id: string;
  user_id: string;
  phone_number: string;
  request_type: "deletion";
  status: "pending" | "in_review" | "completed" | "rejected";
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
  status: "pending" | "in_review" | "completed" | "rejected";
  confirmationCode: string;
  requestedAt: string;
  resolvedAt?: string;
  resolutionNotes?: string;
};

export function createPrivacyDeletionRequest(
  db: AppDatabase,
  input: { userId: string; phoneNumber: string },
): { request: PrivacyRequestRecord; duplicate: boolean } {
  const existing = db
    .prepare("SELECT * FROM privacy_requests WHERE phone_number = $1 AND request_type = 'deletion' AND status IN ('pending', 'in_review') ORDER BY requested_at DESC LIMIT 1")
    .get(input.phoneNumber) as PrivacyRequestRow | undefined;

  if (existing) return { request: mapPrivacyRequest(existing), duplicate: true };

  const request: PrivacyRequestRecord = {
    id: randomUUID(),
    userId: input.userId,
    phoneNumber: input.phoneNumber,
    requestType: "deletion",
    status: "pending",
    confirmationCode: `NEO-PRIV-${randomBytes(4).toString("hex").toUpperCase()}`,
    requestedAt: new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at)
     VALUES ($1, $2, $3, 'deletion', 'pending', $4, $5)`,
  ).run(request.id, request.userId, request.phoneNumber, request.confirmationCode, request.requestedAt);

  insertAuditLog(db, {
    actor: { actorType: "user", actorId: input.userId },
    action: "privacy_request.opened",
    entityType: "privacy_request",
    entityId: request.id,
    before: null,
    after: request,
  });

  return { request, duplicate: false };
}

export function privacyDeletionRequestForPhone(db: AppDatabase, phoneNumber: string): PrivacyRequestRecord | undefined {
  const row = db
    .prepare("SELECT * FROM privacy_requests WHERE phone_number = $1 AND request_type = 'deletion' ORDER BY requested_at DESC LIMIT 1")
    .get(phoneNumber) as PrivacyRequestRow | undefined;
  return row ? mapPrivacyRequest(row) : undefined;
}

export function privacyRequestsForReview(db: AppDatabase): PrivacyRequestRecord[] {
  return (db.prepare("SELECT * FROM privacy_requests ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'in_review' THEN 1 ELSE 2 END, requested_at ASC").all() as PrivacyRequestRow[]).map(mapPrivacyRequest);
}

export function reviewPrivacyRequest(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    requestId: string;
    status: "in_review" | "completed" | "rejected";
    notes: string;
  },
): PrivacyRequestRecord {
  const before = privacyRequestById(db, input.requestId);
  const notes = input.notes.trim();

  if (!notes) throw new Error("Review notes are required.");
  if (before.status === "completed" || before.status === "rejected") throw new Error("This privacy request is already closed.");

  const resolvedAt = input.status === "completed" || input.status === "rejected" ? new Date().toISOString() : undefined;
  db.prepare("UPDATE privacy_requests SET status = $1, resolved_at = $2, resolution_notes = $3 WHERE id = $4").run(input.status, resolvedAt ?? null, notes, before.id);
  const after = privacyRequestById(db, before.id);

  insertAuditLog(db, {
    actor: input.actor,
    action: `privacy_request.${input.status}`,
    entityType: "privacy_request",
    entityId: before.id,
    before,
    after,
  });

  return after;
}

function privacyRequestById(db: AppDatabase, id: string): PrivacyRequestRecord {
  const row = db.prepare("SELECT * FROM privacy_requests WHERE id = $1").get(id) as PrivacyRequestRow | undefined;
  if (!row) throw new Error(`Privacy request not found: ${id}`);
  return mapPrivacyRequest(row);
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
