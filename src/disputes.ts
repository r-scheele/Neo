import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLog } from "./audit";
import { getUser } from "./commerce";
import { runInTransaction, type AppDatabase } from "./db";
import { type DisputeStatus, type DisputeType, isDisputeStatus, isDisputeType } from "./domain";
import { getOrder, transitionOrderStatus } from "./orders";
import { privateUploadPath, requirePrivateUpload } from "./uploads";

type ReturnCaseRow = {
  id: string;
  order_id: string;
  buyer_id: string;
  merchant_id: string;
  type: DisputeType;
  status: DisputeStatus;
  buyer_claim: string;
  merchant_response: string | null;
  evidence_urls_json: string;
  resolution: string | null;
  created_at: string;
  updated_at: string;
};

export type ReturnCaseRecord = {
  id: string;
  orderId: string;
  buyerId: string;
  merchantId: string;
  type: DisputeType;
  status: DisputeStatus;
  buyerClaim: string;
  merchantResponse?: string;
  evidenceUrls: string[];
  resolution?: string;
  createdAt: string;
  updatedAt: string;
};

export function canTransitionReturnCaseStatus(from: DisputeStatus, to: DisputeStatus): boolean {
  return (RETURN_CASE_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

export async function openReturnCase(
  db: AppDatabase,
  input: {
    orderId: string;
    buyerPhoneNumber: string;
    type: DisputeType;
    buyerClaim: string;
    evidenceUrls: string[];
  },
): Promise<ReturnCaseRecord> {
  assertDisputeType(input.type);
  const buyerClaim = required(input.buyerClaim, "Issue details");
  const evidencePaths = input.evidenceUrls.map((url) => required(url, "Evidence file")).filter(Boolean);

  if (evidencePaths.length === 0) {
    throw new Error("Add at least one evidence photo or video file.");
  }

  return await db.transaction(async () => {
    const order = await getOrder(db, input.orderId);
    const buyer = await getUser(db, order.buyerId);

    if (!samePhoneNumber(buyer.phoneNumber, input.buyerPhoneNumber)) {
      throw new Error("This phone number does not match the buyer on this order.");
    }

    if (!order.items.some((item) => item.returnEligible)) {
      throw new Error("This order has no return-eligible items.");
    }

    if (order.status !== "paid" && order.status !== "delivered") {
      throw new Error("You can open a case after payment is confirmed.");
    }

    const evidenceUrls = evidencePaths.map((path) =>
      privateUploadPath(
        requirePrivateUpload(db, path, {
          label: "Evidence file",
          orderId: order.id,
          ownerUserId: order.buyerId,
          purpose: "dispute_evidence",
        }),
      ),
    );
    const now = new Date().toISOString();
    const id = randomUUID();

    db.prepare(
      `INSERT INTO return_cases (
        id, order_id, buyer_id, merchant_id, type, status, buyer_claim,
        merchant_response, evidence_urls_json, resolution, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'opened', $6, NULL, $7, NULL, $8, $9)`,
    ).run(id, order.id, order.buyerId, order.merchantId, input.type, buyerClaim, JSON.stringify(evidenceUrls), now, now);

    const returnCase = getReturnCase(db, id);
    const actor: AuditActor = { actorType: "user", actorId: order.buyerId };
    await transitionOrderStatus(db, order.id, "disputed", actor);
    insertAuditLog(db, {
      actor,
      action: "return_case.opened",
      entityType: "return_case",
      entityId: id,
      before: null,
      after: returnCase,
    });
    return returnCase;
  });
}

export function resolveReturnCase(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    merchantResponse?: string;
    nextStatus: DisputeStatus;
    resolution: string;
    returnCaseId: string;
  },
): ReturnCaseRecord {
  assertDisputeStatus(input.nextStatus);
  const resolution = required(input.resolution, "Resolution");
  const merchantResponse = optional(input.merchantResponse);

  return runInTransaction(db, () => {
    const before = getReturnCase(db, input.returnCaseId);

    if (!canTransitionReturnCaseStatus(before.status, input.nextStatus)) {
      throw new Error(`Cannot move case from ${before.status} to ${input.nextStatus}.`);
    }

    db.prepare(
      `UPDATE return_cases
       SET status = $1, merchant_response = $2, resolution = $3, updated_at = $4
       WHERE id = $5`,
    ).run(input.nextStatus, merchantResponse ?? before.merchantResponse ?? null, resolution, new Date().toISOString(), before.id);

    const after = getReturnCase(db, before.id);
    insertAuditLog(db, {
      actor: input.actor,
      action: "return_case.status_changed",
      entityType: "return_case",
      entityId: before.id,
      before,
      after,
    });
    return after;
  });
}

export function getReturnCase(db: AppDatabase, id: string): ReturnCaseRecord {
  const row = db.prepare("SELECT * FROM return_cases WHERE id = $1").get(id) as ReturnCaseRow | undefined;

  if (!row) {
    throw new Error(`Return case not found: ${id}`);
  }

  return mapReturnCase(row);
}

export function latestReturnCaseForOrder(db: AppDatabase, orderId: string): ReturnCaseRecord | undefined {
  const row = db.prepare("SELECT * FROM return_cases WHERE order_id = $1 ORDER BY created_at DESC, rowid DESC LIMIT 1").get(orderId) as ReturnCaseRow | undefined;
  return row ? mapReturnCase(row) : undefined;
}

function mapReturnCase(row: ReturnCaseRow): ReturnCaseRecord {
  assertDisputeType(row.type);
  assertDisputeStatus(row.status);

  return {
    id: row.id,
    orderId: row.order_id,
    buyerId: row.buyer_id,
    merchantId: row.merchant_id,
    type: row.type,
    status: row.status,
    buyerClaim: row.buyer_claim,
    merchantResponse: row.merchant_response ?? undefined,
    evidenceUrls: JSON.parse(row.evidence_urls_json) as string[],
    resolution: row.resolution ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const RETURN_CASE_STATUS_TRANSITIONS: Record<DisputeStatus, DisputeStatus[]> = {
  opened: ["evidence_requested", "under_review", "merchant_response_requested", "approved", "rejected", "replacement_pending", "escalated"],
  evidence_requested: ["under_review", "merchant_response_requested", "approved", "rejected", "replacement_pending", "escalated"],
  under_review: ["evidence_requested", "merchant_response_requested", "approved", "rejected", "replacement_pending", "escalated"],
  merchant_response_requested: ["under_review", "approved", "rejected", "replacement_pending", "escalated"],
  approved: ["replacement_pending", "closed"],
  rejected: ["closed"],
  refunded: ["closed"],
  replacement_pending: ["closed"],
  escalated: ["under_review", "approved", "rejected", "closed"],
  closed: [],
};

function assertDisputeType(value: string): asserts value is DisputeType {
  if (!isDisputeType(value)) {
    throw new Error(`Invalid issue type: ${value}`);
  }
}

function assertDisputeStatus(value: string): asserts value is DisputeStatus {
  if (!isDisputeStatus(value)) {
    throw new Error(`Invalid case status: ${value}`);
  }
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function samePhoneNumber(left: string, right: string): boolean {
  return digits(left) === digits(right);
}

function digits(value: string): string {
  return value.replace(/\D/g, "");
}
