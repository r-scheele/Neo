import { randomUUID } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "../shared/audit";
import { getUser } from "./commerce";
import { type AppDatabase } from "../shared/db";
import { type DisputeStatus, type DisputeType, isDisputeStatus, isDisputeType } from "../shared/domain";
import { getOrder, transitionOrderStatus } from "./orders";
import { privateUploadPath, requirePrivateUpload } from "../shared/uploads";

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

  return await db.transaction(async (transaction) => {
    const order = await getOrder(transaction, input.orderId);
    const buyer = await getUser(transaction, order.buyerId);

    if (!samePhoneNumber(buyer.phoneNumber, input.buyerPhoneNumber)) {
      throw new Error("This phone number does not match the buyer on this order.");
    }

    if (!order.items.some((item) => item.returnEligible)) {
      throw new Error("This order has no return-eligible items.");
    }

    if (order.status !== "paid" && order.status !== "delivered") {
      throw new Error("You can open a case after payment is confirmed.");
    }

    const evidenceUrls: string[] = [];
    for (const path of evidencePaths) {
      evidenceUrls.push(privateUploadPath(await requirePrivateUpload(transaction, path, {
        label: "Evidence file",
        orderId: order.id,
        ownerUserId: order.buyerId,
        purpose: "dispute_evidence",
      })));
    }
    const now = new Date().toISOString();
    const id = randomUUID();

    await transaction.execute(
      `INSERT INTO return_cases (
        id, order_id, buyer_id, merchant_id, type, status, buyer_claim,
        merchant_response, evidence_urls_json, resolution, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'opened', $6, NULL, $7, NULL, $8, $9)`,
      [id, order.id, order.buyerId, order.merchantId, input.type, buyerClaim, JSON.stringify(evidenceUrls), now, now],
    );

    const returnCase = await getReturnCase(transaction, id);
    const actor: AuditActor = { actorType: "user", actorId: order.buyerId };
    await transitionOrderStatus(transaction, order.id, "disputed", actor);
    await insertAuditLogAsync(transaction, {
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

export async function resolveReturnCase(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    merchantResponse?: string;
    nextStatus: DisputeStatus;
    resolution: string;
    returnCaseId: string;
  },
): Promise<ReturnCaseRecord> {
  assertDisputeStatus(input.nextStatus);
  const resolution = required(input.resolution, "Resolution");
  const merchantResponse = optional(input.merchantResponse);

  return await db.transaction(async (transaction) => {
    // Two people can decide the same case. The second one waits here and is checked against the first one's decision.
    await transaction.queryOne("SELECT id FROM return_cases WHERE id = $1 FOR UPDATE", [input.returnCaseId]);
    const before = await getReturnCase(transaction, input.returnCaseId);

    if (!canTransitionReturnCaseStatus(before.status, input.nextStatus)) {
      throw new Error(`Cannot move case from ${before.status} to ${input.nextStatus}.`);
    }

    await transaction.execute(
      `UPDATE return_cases
       SET status = $1, merchant_response = $2, resolution = $3, updated_at = $4
       WHERE id = $5`,
      [input.nextStatus, merchantResponse ?? before.merchantResponse ?? null, resolution, new Date().toISOString(), before.id],
    );

    const after = await getReturnCase(transaction, before.id);
    await insertAuditLogAsync(transaction, {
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

export async function getReturnCase(db: AppDatabase, id: string): Promise<ReturnCaseRecord> {
  const row = await db.queryOne<ReturnCaseRow>("SELECT * FROM return_cases WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Return case not found: ${id}`);
  }

  return mapReturnCase(row);
}

export async function latestReturnCaseForOrder(db: AppDatabase, orderId: string): Promise<ReturnCaseRecord | undefined> {
  const row = await db.queryOne<ReturnCaseRow>(
    "SELECT * FROM return_cases WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
    [orderId],
  );
  return row ? mapReturnCase(row) : undefined;
}

/** The case `latestReturnCaseForOrder` returns, for every order of one merchant. Each is mapped when it is asked for, so one bad row affects only its own order. */
export async function latestReturnCasesForMerchant(db: AppDatabase, merchantId: string): Promise<Map<string, () => ReturnCaseRecord>> {
  const rows = await db.query<ReturnCaseRow>(
    `SELECT DISTINCT ON (return_cases.order_id) return_cases.*
     FROM return_cases
     INNER JOIN orders ON orders.id = return_cases.order_id
     WHERE orders.merchant_id = $1
     ORDER BY return_cases.order_id, return_cases.created_at DESC, return_cases.id DESC`,
    [merchantId],
  );
  return new Map(rows.map((row) => [row.order_id, () => mapReturnCase(row)]));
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
