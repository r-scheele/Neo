import type { AppDatabase } from "../../shared/db";
import { inspectionConflict, inspectionNotFound } from "./authorization";
import { getListingTrustSummary, reviewListingVerification } from "./trust";

type EvidenceInput = { tenantId: string; listingId: string; listingVersion: number };
type DecisionInput = EvidenceInput & {
  actorUserId: string;
  decision: "approve_verified" | "reject_verified" | "revoke_verified";
  reason: string;
  expiresAt?: string;
  sourceEventId: string;
  traceId: string;
  now?: string;
};

/** Inject only into the staff service, after its tenant, capability and confirmation checks. */
export function createInspectionTrustStaffPort(db: AppDatabase) {
  async function getListingTrustEvidence(input: EvidenceInput) {
    const listing = await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE tenant_id = $1 AND id = $2", [input.tenantId, input.listingId]);
    if (!listing) return undefined;
    if (listing.version !== input.listingVersion) throw inspectionConflict("The listing changed. Review it again.", "stale_evidence");
    const trust = await getListingTrustSummary(db, input);
    const review = await db.queryOne<{ id: string; evidence_version: number; updated_at: string; summary: string | null; display_name: string | null }>(
      `SELECT v.id, v.evidence_version, v.updated_at, r.summary, a.display_name
       FROM homes_verification_reviews v
       LEFT JOIN homes_inspection_reports r ON r.id = v.inspection_report_id AND r.tenant_id = v.tenant_id
       LEFT JOIN homes_inspection_bookings b ON b.id = r.booking_id AND b.tenant_id = r.tenant_id
       LEFT JOIN homes_inspection_agents a ON a.id = b.agent_id AND a.tenant_id = b.tenant_id
       WHERE v.tenant_id = $1 AND v.listing_id = $2 ORDER BY v.created_at DESC, v.id DESC LIMIT 1`, [input.tenantId, input.listingId]);
    const media = await db.queryOne<{ count: string }>("SELECT COUNT(*) AS count FROM homes_inspection_evidence WHERE tenant_id = $1 AND listing_id = $2 AND kind = 'photo'", [input.tenantId, input.listingId]);
    const signals = await db.query<{ kind: string; status: string }>("SELECT kind, status FROM homes_listing_risk_signals WHERE tenant_id = $1 AND listing_id = $2 AND status IN ('open','in_review','confirmed') ORDER BY id", [input.tenantId, input.listingId]);
    return {
      listingId: input.listingId,
      listingVersion: listing.version,
      inspectionStatus: trust.inspections.completed > 0 ? "completed" as const : trust.inspections.total > 0 ? "requested" as const : "none" as const,
      verifiedBadgeStatus: trust.verification.state,
      evidenceMediaCount: Number(media?.count ?? 0),
      duplicateOrFraudSignals: signals.map((signal) => `${signal.kind}: ${signal.status}`),
      ...(review ? { inspectionId: review.id, updatedAt: review.updated_at } : {}),
      ...(review?.summary ? { reportSummary: review.summary } : {}),
      ...(review?.display_name ? { inspectorName: review.display_name } : {}),
      ...(trust.verification.expiresAt ? { verifiedExpiresAt: trust.verification.expiresAt } : {}),
    };
  }
  async function reviewVerifiedBadge(input: DecisionInput) {
    return await db.transaction(async (transaction) => {
      const listing = await transaction.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [input.tenantId, input.listingId]);
      if (!listing) throw inspectionNotFound("That listing was not found.");
      if (listing.version !== input.listingVersion) throw inspectionConflict("The listing changed. Review it again.", "stale_evidence");
      const review = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_verification_reviews WHERE tenant_id = $1 AND listing_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [input.tenantId, input.listingId]);
      if (!review) throw inspectionNotFound("No inspection review is available for this listing.");
      const decision = { approve_verified: "verified", reject_verified: "rejected", revoke_verified: "revoked" } as const;
      await reviewListingVerification(transaction, { tenantId: input.tenantId, staffRole: "operations", staffUserId: input.actorUserId, roles: ["staff_operations"] }, {
        reviewId: review.id, decision: decision[input.decision], note: input.reason, validUntil: input.expiresAt, sourceEventId: input.sourceEventId, now: input.now,
      });
      return (await getListingTrustEvidence(input))!;
    });
  }
  return { getListingTrustEvidence, reviewVerifiedBadge };
}
