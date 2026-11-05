import type { AppDatabase } from "../shared/db";
import { commerceSupplyOperationsSummary, type CommerceSupplyOperationsSummary } from "./commerce-supply";
import { riskFlagsForMerchant, type RiskFlag } from "../shared/risk";
import {
  updateMerchantVerificationStatus,
  type AuditActor,
  type MerchantRecord,
} from "./commerce";
import type { DisputeStatus, DisputeType, MerchantVerificationStatus } from "../shared/domain";

export type MerchantVerificationDecision = "approve" | "reject" | "suspend";

export type AdminMerchantRow = {
  businessName: string;
  category: string;
  createdAt: string;
  id: string;
  orderCount: number;
  ownerPhone: string;
  status: string;
  storeSlug?: string;
  verificationStatus: string;
  whatsappNumber: string;
};

export type AdminOrderRow = {
  businessName: string;
  buyerPhone: string;
  createdAt: string;
  currency: string;
  orderNumber: string;
  status: string;
  total: number;
};

export type AdminPaymentRow = {
  amount: number;
  businessName: string;
  createdAt: string;
  currency: string;
  neoReference: string;
  orderNumber: string;
  provider: string;
  providerReference: string;
  status: string;
};

export type AdminPaymentReconciliationRow = AdminPaymentRow & {
  buyerPhone: string;
  confirmedAt?: string;
  id: string;
  orderStatus: string;
  orderTotal: number;
  receipt?: {
    id: string;
    receiptUrl: string;
    reviewNote?: string;
    status: string;
    submittedAt: string;
  };
  updatedAt: string;
};

export type AdminShipmentRow = {
  businessName: string;
  createdAt: string;
  orderNumber: string;
  provider: string;
  status: string;
  trackingNumber: string;
};

export type AdminAuditRow = {
  action: string;
  actorId: string;
  actorType: string;
  createdAt: string;
  entityId: string;
  entityType: string;
};

export type AdminDisputeRow = {
  buyerClaim: string;
  buyerPhone: string;
  businessName: string;
  createdAt: string;
  evidenceUrls: string[];
  id: string;
  merchantResponse?: string;
  orderNumber: string;
  resolution?: string;
  status: DisputeStatus;
  total: number;
  type: DisputeType;
  updatedAt: string;
  whatsappNumber: string;
};

export type AdminDashboardPage = {
  audits: AdminAuditRow[];
  counts: Record<"auditLogs" | "merchants" | "orders" | "payments" | "shipments", number>;
  merchants: AdminMerchantRow[];
  orders: AdminOrderRow[];
  payments: AdminPaymentRow[];
  query: string;
  shipments: AdminShipmentRow[];
  supply: CommerceSupplyOperationsSummary;
};

export type AdminVerificationMerchantRow = AdminMerchantRow & {
  kycLevel: string;
};

export type AdminVerificationQueuePage = {
  counts: Record<"pending" | "reviewQueue" | "rejected" | "suspended", number>;
  merchants: AdminVerificationMerchantRow[];
};

export type AdminPaymentReconciliationPage = {
  counts: Record<"reviewQueue" | "open" | "failed" | "expired", number>;
  payments: AdminPaymentReconciliationRow[];
};

export type AdminDisputeCentrePage = {
  counts: Record<"reviewQueue" | "opened" | "waiting" | "resolved", number>;
  disputes: AdminDisputeRow[];
};

export type AdminRiskMerchantRow = AdminMerchantRow & {
  flags: RiskFlag[];
  holdPayouts: boolean;
};

export type AdminRiskPage = {
  counts: Record<"flagged" | "payoutHolds" | "high" | "monitor", number>;
  merchants: AdminRiskMerchantRow[];
};

export async function adminDashboardPage(db: AppDatabase, query = ""): Promise<AdminDashboardPage> {
  const q = query.trim();
  const like = `%${q}%`;
  const audits = await auditRows(db, q, like);
  const auditLogs = await count(db, "audit_logs");
  const merchants = await merchantRows(db, q, like);
  const merchantCount = await count(db, "merchants");
  const orders = await orderRows(db, q, like);
  const orderCount = await count(db, "orders");
  const payments = await paymentRows(db, q, like);
  const paymentCount = await count(db, "payments");
  const shipments = await shipmentRows(db, q, like);
  const shipmentCount = await count(db, "shipments");
  const supply = await commerceSupplyOperationsSummary(db);

  return {
    audits,
    counts: {
      auditLogs,
      merchants: merchantCount,
      orders: orderCount,
      payments: paymentCount,
      shipments: shipmentCount,
    },
    merchants,
    orders,
    payments,
    query: q,
    shipments,
    supply,
  };
}

export async function adminVerificationQueuePage(db: AppDatabase): Promise<AdminVerificationQueuePage> {
  const pending = await merchantVerificationCount(db, "pending");
  const reviewQueue = await nonVerifiedMerchantCount(db);
  const rejected = await merchantVerificationCount(db, "rejected");
  const suspended = await merchantVerificationCount(db, "suspended");
  const merchants = await verificationMerchantRows(db);
  return {
    counts: { pending, reviewQueue, rejected, suspended },
    merchants,
  };
}

export async function adminPaymentReconciliationPage(db: AppDatabase): Promise<AdminPaymentReconciliationPage> {
  const reviewQueue = await paymentReconciliationCount(db);
  const open = await paymentStatusCount(db, ["initiated", "pending"]);
  const failed = await paymentStatusCount(db, ["failed"]);
  const expired = await paymentStatusCount(db, ["expired"]);
  const payments = await paymentReconciliationRows(db);
  return {
    counts: { reviewQueue, open, failed, expired },
    payments,
  };
}

export async function adminDisputeCentrePage(db: AppDatabase): Promise<AdminDisputeCentrePage> {
  const reviewQueue = await disputeReviewCount(db);
  const opened = await disputeStatusCount(db, ["opened", "under_review", "escalated"]);
  const waiting = await disputeStatusCount(db, ["evidence_requested", "merchant_response_requested"]);
  const resolved = await disputeStatusCount(db, ["approved", "rejected", "refunded", "replacement_pending", "closed"]);
  const disputes = await disputeRows(db);
  return {
    counts: { reviewQueue, opened, waiting, resolved },
    disputes,
  };
}

export async function adminRiskPage(db: AppDatabase): Promise<AdminRiskPage> {
  const merchants = await riskMerchantRows(db);
  const flags = merchants.flatMap((merchant) => merchant.flags);

  return {
    counts: {
      flagged: merchants.length,
      high: flags.filter((flag) => flag.severity === "high").length,
      monitor: flags.filter((flag) => !flag.holdPayouts).length,
      payoutHolds: merchants.filter((merchant) => merchant.holdPayouts).length,
    },
    merchants,
  };
}

export async function applyMerchantVerificationDecision(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    decision: MerchantVerificationDecision;
    merchantId: string;
    note?: string;
  },
): Promise<MerchantRecord> {
  const nextStatus = verificationStatusForDecision(input.decision);
  return await updateMerchantVerificationStatus(db, input.merchantId, nextStatus, input.actor, input.note);
}

export function merchantVerificationNotificationBody(merchant: MerchantRecord, decision: MerchantVerificationDecision, note?: string): string {
  const decisionCopy: Record<MerchantVerificationDecision, string> = {
    approve: `Good news. ${merchant.businessName} is now verified on Neo. Buyers will see your verified seller status.`,
    reject: `We reviewed ${merchant.businessName}, but it is not verified yet. Update the missing details and reply here for help.`,
    suspend: `${merchant.businessName} has been suspended from Neo verification while our ops team reviews the account.`,
  };
  const trimmedNote = note?.trim();
  return trimmedNote ? `${decisionCopy[decision]}\n\nOps note: ${trimmedNote}` : decisionCopy[decision];
}

async function merchantRows(db: AppDatabase, query: string, like: string, limit = 20): Promise<AdminMerchantRow[]> {
  const rows = await db.query<{
    business_name: string;
    category: string;
    created_at: string;
    id: string;
    order_count: number;
    owner_phone: string;
    status: string;
    store_slug: string | null;
    verification_status: string;
    whatsapp_number: string;
  }>(
      `SELECT
        m.id, m.business_name, m.category, m.whatsapp_number, m.verification_status, m.status, m.created_at,
        u.phone_number AS owner_phone,
        s.slug AS store_slug,
        (SELECT COUNT(*) FROM orders o WHERE o.merchant_id = m.id) AS order_count
       FROM merchants m
       JOIN users u ON u.id = m.owner_user_id
       LEFT JOIN stores s ON s.merchant_id = m.id
       WHERE $1 = '' OR m.business_name LIKE $2 OR m.whatsapp_number LIKE $3 OR u.phone_number LIKE $4
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT $5`,
      [query, like, like, like, limit],
  );
  return rows.map((item) => {
      return {
        businessName: item.business_name,
        category: item.category,
        createdAt: item.created_at,
        id: item.id,
        orderCount: item.order_count,
        ownerPhone: item.owner_phone,
        status: item.status,
        storeSlug: item.store_slug ?? undefined,
        verificationStatus: item.verification_status,
        whatsappNumber: item.whatsapp_number,
      };
    });
}

async function verificationMerchantRows(db: AppDatabase): Promise<AdminVerificationMerchantRow[]> {
  const rows = await db.query<{
    business_name: string;
    category: string;
    created_at: string;
    id: string;
    kyc_level: string;
    order_count: number;
    owner_phone: string;
    status: string;
    store_slug: string | null;
    verification_status: string;
    whatsapp_number: string;
  }>(
      `SELECT
        m.id, m.business_name, m.category, m.whatsapp_number, m.verification_status, m.kyc_level, m.status, m.created_at,
        u.phone_number AS owner_phone,
        s.slug AS store_slug,
        (SELECT COUNT(*) FROM orders o WHERE o.merchant_id = m.id) AS order_count
       FROM merchants m
       JOIN users u ON u.id = m.owner_user_id
       LEFT JOIN stores s ON s.merchant_id = m.id
       WHERE m.verification_status != 'verified'
       ORDER BY
        CASE m.verification_status
          WHEN 'pending' THEN 0
          WHEN 'unverified' THEN 1
          WHEN 'rejected' THEN 2
          ELSE 3
        END,
        m.created_at DESC,
        m.id DESC
       LIMIT 30`,
      [],
  );
  return rows.map((item) => {
      return {
        businessName: item.business_name,
        category: item.category,
        createdAt: item.created_at,
        id: item.id,
        kycLevel: item.kyc_level,
        orderCount: item.order_count,
        ownerPhone: item.owner_phone,
        status: item.status,
        storeSlug: item.store_slug ?? undefined,
        verificationStatus: item.verification_status,
        whatsappNumber: item.whatsapp_number,
      };
    });
}

async function orderRows(db: AppDatabase, query: string, like: string): Promise<AdminOrderRow[]> {
  const rows = await db.query<{ business_name: string; buyer_phone: string; created_at: string; currency: string; order_number: string; status: string; total: number }>(
      `SELECT o.order_number, o.status, o.total, o.currency, o.created_at, m.business_name, b.phone_number AS buyer_phone
       FROM orders o
       JOIN merchants m ON m.id = o.merchant_id
       JOIN users b ON b.id = o.buyer_id
       WHERE $1 = '' OR o.order_number LIKE $2 OR m.business_name LIKE $3 OR b.phone_number LIKE $4
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 20`,
      [query, like, like, like],
  );
  return rows.map((item) => {
      return {
        businessName: item.business_name,
        buyerPhone: item.buyer_phone,
        createdAt: item.created_at,
        currency: item.currency,
        orderNumber: item.order_number,
        status: item.status,
        total: item.total,
      };
    });
}

async function paymentRows(db: AppDatabase, query: string, like: string): Promise<AdminPaymentRow[]> {
  const rows = await db.query<{
    amount: number;
    business_name: string;
    created_at: string;
    currency: string;
    neo_reference: string;
    order_number: string;
    provider: string;
    provider_reference: string;
    status: string;
  }>(
      `SELECT p.provider, p.status, p.amount, p.currency, p.neo_reference, p.provider_reference, p.created_at, o.order_number, m.business_name
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       JOIN merchants m ON m.id = o.merchant_id
       WHERE $1 = '' OR p.neo_reference LIKE $2 OR p.provider_reference LIKE $3 OR o.order_number LIKE $4 OR m.business_name LIKE $5
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT 20`,
      [query, like, like, like, like],
  );
  return rows.map((item) => {
      return {
        amount: item.amount,
        businessName: item.business_name,
        createdAt: item.created_at,
        currency: item.currency,
        neoReference: item.neo_reference,
        orderNumber: item.order_number,
        provider: item.provider,
        providerReference: item.provider_reference,
        status: item.status,
      };
    });
}

async function paymentReconciliationRows(db: AppDatabase): Promise<AdminPaymentReconciliationRow[]> {
  const rows = await db.query<{
    amount: number;
    business_name: string;
    buyer_phone: string;
    confirmed_at: string | null;
    created_at: string;
    currency: string;
    id: string;
    neo_reference: string;
    order_number: string;
    order_status: string;
    order_total: number;
    provider: string;
    provider_reference: string;
    receipt_id: string | null;
    receipt_review_note: string | null;
    receipt_status: string | null;
    receipt_submitted_at: string | null;
    receipt_url: string | null;
    status: string;
    updated_at: string;
  }>(
      `SELECT
        p.id, p.provider, p.status, p.amount, p.currency, p.neo_reference, p.provider_reference,
        p.created_at, p.updated_at, p.confirmed_at,
        o.order_number, o.status AS order_status, o.total AS order_total,
        m.business_name,
        b.phone_number AS buyer_phone,
        pr.id AS receipt_id,
        pr.receipt_url,
        pr.status AS receipt_status,
        pr.review_note AS receipt_review_note,
        pr.submitted_at AS receipt_submitted_at
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       JOIN merchants m ON m.id = o.merchant_id
       JOIN users b ON b.id = o.buyer_id
       LEFT JOIN payment_receipts pr ON pr.id = (
        SELECT latest.id
        FROM payment_receipts latest
        WHERE latest.payment_id = p.id
        ORDER BY latest.submitted_at DESC, latest.id DESC
        LIMIT 1
       )
       WHERE p.status IN ('initiated', 'pending', 'failed', 'expired') OR pr.status = 'pending_review'
       ORDER BY
        CASE
          WHEN pr.status = 'pending_review' THEN 0
          WHEN p.status = 'failed' THEN 1
          WHEN p.status = 'expired' THEN 2
          WHEN p.status = 'pending' THEN 3
          ELSE 4
        END,
        COALESCE(pr.submitted_at, p.updated_at) DESC,
        p.id DESC
       LIMIT 30`,
      [],
  );
  return rows.map((item) => {
      return {
        amount: item.amount,
        businessName: item.business_name,
        buyerPhone: item.buyer_phone,
        confirmedAt: item.confirmed_at ?? undefined,
        createdAt: item.created_at,
        currency: item.currency,
        id: item.id,
        neoReference: item.neo_reference,
        orderNumber: item.order_number,
        orderStatus: item.order_status,
        orderTotal: item.order_total,
        provider: item.provider,
        providerReference: item.provider_reference,
        receipt: item.receipt_id
          ? {
              id: item.receipt_id,
              receiptUrl: item.receipt_url ?? "",
              reviewNote: item.receipt_review_note ?? undefined,
              status: item.receipt_status ?? "pending_review",
              submittedAt: item.receipt_submitted_at ?? item.updated_at,
            }
          : undefined,
        status: item.status,
        updatedAt: item.updated_at,
      };
    });
}

async function shipmentRows(db: AppDatabase, query: string, like: string): Promise<AdminShipmentRow[]> {
  const rows = await db.query<{ business_name: string; created_at: string; order_number: string; provider: string; status: string; tracking_number: string }>(
      `SELECT s.provider, s.status, s.tracking_number, s.created_at, o.order_number, m.business_name
       FROM shipments s
       JOIN orders o ON o.id = s.order_id
       JOIN merchants m ON m.id = o.merchant_id
       WHERE $1 = '' OR s.tracking_number LIKE $2 OR o.order_number LIKE $3 OR m.business_name LIKE $4
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT 20`,
      [query, like, like, like],
  );
  return rows.map((item) => {
      return {
        businessName: item.business_name,
        createdAt: item.created_at,
        orderNumber: item.order_number,
        provider: item.provider,
        status: item.status,
        trackingNumber: item.tracking_number,
      };
    });
}

async function disputeRows(db: AppDatabase): Promise<AdminDisputeRow[]> {
  const rows = await db.query<{
    business_name: string;
    buyer_claim: string;
    buyer_phone: string;
    created_at: string;
    evidence_urls_json: string;
    id: string;
    merchant_response: string | null;
    order_number: string;
    resolution: string | null;
    status: DisputeStatus;
    total: number;
    type: DisputeType;
    updated_at: string;
    whatsapp_number: string;
  }>(
      `SELECT
        rc.id, rc.type, rc.status, rc.buyer_claim, rc.merchant_response, rc.evidence_urls_json,
        rc.resolution, rc.created_at, rc.updated_at,
        o.order_number, o.total,
        m.business_name, m.whatsapp_number,
        b.phone_number AS buyer_phone
       FROM return_cases rc
       JOIN orders o ON o.id = rc.order_id
       JOIN merchants m ON m.id = rc.merchant_id
       JOIN users b ON b.id = rc.buyer_id
       ORDER BY
        CASE rc.status
          WHEN 'opened' THEN 0
          WHEN 'under_review' THEN 1
          WHEN 'merchant_response_requested' THEN 2
          WHEN 'evidence_requested' THEN 3
          WHEN 'escalated' THEN 4
          ELSE 5
        END,
        rc.updated_at DESC,
        rc.id DESC
       LIMIT 30`,
      [],
  );
  return rows.map((item) => {
      return {
        businessName: item.business_name,
        buyerClaim: item.buyer_claim,
        buyerPhone: item.buyer_phone,
        createdAt: item.created_at,
        evidenceUrls: JSON.parse(item.evidence_urls_json) as string[],
        id: item.id,
        merchantResponse: item.merchant_response ?? undefined,
        orderNumber: item.order_number,
        resolution: item.resolution ?? undefined,
        status: item.status,
        total: item.total,
        type: item.type,
        updatedAt: item.updated_at,
        whatsappNumber: item.whatsapp_number,
      };
    });
}

async function riskMerchantRows(db: AppDatabase): Promise<AdminRiskMerchantRow[]> {
  const flaggedMerchants: AdminRiskMerchantRow[] = [];
  for (const merchant of await merchantRows(db, "", "%%", 50)) {
    const flags = await riskFlagsForMerchant(db, merchant.id);
    if (flags.length > 0) {
      flaggedMerchants.push({
        ...merchant,
        flags,
        holdPayouts: flags.some((flag) => flag.holdPayouts),
      });
    }
  }
  return flaggedMerchants;
}

async function auditRows(db: AppDatabase, query: string, like: string): Promise<AdminAuditRow[]> {
  const rows = await db.query<{ action: string; actor_id: string; actor_type: string; created_at: string; entity_id: string; entity_type: string }>(
      `SELECT actor_type, actor_id, action, entity_type, entity_id, created_at
       FROM audit_logs
       WHERE $1 = '' OR action LIKE $2 OR entity_type LIKE $3 OR entity_id LIKE $4 OR actor_id LIKE $5
       ORDER BY created_at DESC, id DESC
       LIMIT 20`,
      [query, like, like, like, like],
  );
  return rows.map((item) => {
      return {
        action: item.action,
        actorId: item.actor_id,
        actorType: item.actor_type,
        createdAt: item.created_at,
        entityId: item.entity_id,
        entityType: item.entity_type,
      };
    });
}

async function count(db: AppDatabase, table: "audit_logs" | "merchants" | "orders" | "payments" | "shipments"): Promise<number> {
  const row = await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  if (!row) throw new Error(`Could not count ${table}.`);
  return row.count;
}

async function merchantVerificationCount(db: AppDatabase, status: MerchantVerificationStatus): Promise<number> {
  const row = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants WHERE verification_status = $1", [status]);
  if (!row) throw new Error(`Could not count merchants with verification status ${status}.`);
  return row.count;
}

async function nonVerifiedMerchantCount(db: AppDatabase): Promise<number> {
  const row = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants WHERE verification_status != 'verified'");
  if (!row) throw new Error("Could not count non-verified merchants.");
  return row.count;
}

async function paymentReconciliationCount(db: AppDatabase): Promise<number> {
  const row = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM payments p
       LEFT JOIN payment_receipts pr ON pr.id = (
        SELECT latest.id
        FROM payment_receipts latest
        WHERE latest.payment_id = p.id
        ORDER BY latest.submitted_at DESC, latest.id DESC
        LIMIT 1
       )
       WHERE p.status IN ('initiated', 'pending', 'failed', 'expired') OR pr.status = 'pending_review'`,
  );
  if (!row) throw new Error("Could not count payments requiring reconciliation.");
  return row.count;
}

async function paymentStatusCount(db: AppDatabase, statuses: string[]): Promise<number> {
  const placeholders = statuses.map((_, index) => `$${index + 1}`).join(", ");
  const row = await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM payments WHERE status IN (${placeholders})`, statuses);
  if (!row) throw new Error("Could not count payments by status.");
  return row.count;
}

async function disputeReviewCount(db: AppDatabase): Promise<number> {
  const row = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM return_cases WHERE status NOT IN ('approved', 'rejected', 'refunded', 'replacement_pending', 'closed')",
  );
  if (!row) throw new Error("Could not count disputes requiring review.");
  return row.count;
}

async function disputeStatusCount(db: AppDatabase, statuses: string[]): Promise<number> {
  const placeholders = statuses.map((_, index) => `$${index + 1}`).join(", ");
  const row = await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM return_cases WHERE status IN (${placeholders})`, statuses);
  if (!row) throw new Error("Could not count disputes by status.");
  return row.count;
}

function verificationStatusForDecision(decision: MerchantVerificationDecision): MerchantVerificationStatus {
  if (decision === "approve") {
    return "verified";
  }

  if (decision === "reject") {
    return "rejected";
  }

  if (decision === "suspend") {
    return "suspended";
  }

  throw new Error("Choose approve, reject, or suspend.");
}
