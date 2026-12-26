import type { AppDatabase } from "../../shared/db";
import { releaseHomesErasureHoldsForReport } from "../homes-privacy";

import { recordPlatformAudit, recordStaffActionEvent } from "./audit";
import { assertStaffTenant, requireStaffCapability, staffCapabilitiesFor } from "./capability";
import type { StaffAbuseReportItem, StaffAbuseReportStatus, StaffActor } from "./types";

type AbuseReportRow = {
  id: string;
  tenant_id: string;
  listing_id: string;
  reporter_participant_id: string;
  reason: string;
  details: string | null;
  status: StaffAbuseReportStatus;
  escalation_reason: string | null;
  escalated_by_user_id: string | null;
  escalated_at: string | null;
  outcome_reason: string | null;
  reviewed_by_user_id: string | null;
  reviewed_at: string | null;
  version: number;
  source_event_id: string;
  created_at: string;
  updated_at: string;
  listing_status: StaffAbuseReportItem["listingStatus"];
  listing_area_label: string | null;
  listing_apartment_type: string | null;
  listing_version: number;
  inspection_request_id: string | null;
};

// While an erasure hold keeps a report, erasure has already replaced its listing's text on the
// listing; staff see the copy the hold keeps (read once per row).
const REPORT_WITH_LISTING = `SELECT reports.*, listings.status AS listing_status,
  COALESCE(held.text ->> 'area_label', listings.area_label) AS listing_area_label,
  COALESCE(held.text ->> 'apartment_type', listings.apartment_type) AS listing_apartment_type, listings.version AS listing_version,
  (SELECT event.request_id FROM homes_inspection_events event JOIN homes_inspection_requests request
    ON request.id = event.request_id AND request.tenant_id = event.tenant_id AND request.listing_id = reports.listing_id
    AND request.requester_participant_id = reports.reporter_participant_id
    WHERE event.tenant_id = reports.tenant_id AND event.listing_id = reports.listing_id
      AND event.event_type = 'inspection_disputed' AND (event.metadata_json::jsonb ->> 'reportId') = reports.id
    ORDER BY event.created_at DESC, event.id DESC LIMIT 1) AS inspection_request_id
  FROM homes_listing_reports reports JOIN homes_listings listings ON listings.id = reports.listing_id AND listings.tenant_id = reports.tenant_id
  LEFT JOIN LATERAL (SELECT hold.held_listing_text::jsonb AS text FROM homes_privacy_erasure_holds hold WHERE hold.tenant_id = listings.tenant_id
    AND hold.listing_id = listings.id AND hold.status = 'active' AND hold.held_listing_text IS NOT NULL ORDER BY hold.created_at, hold.id LIMIT 1) held ON TRUE`;

export const STAFF_ABUSE_OUTCOMES = ["resolved", "dismissed", "escalated"] as const;

export type StaffAbuseOutcome = (typeof STAFF_ABUSE_OUTCOMES)[number];

export async function listAbuseReports(
  db: AppDatabase,
  actor: StaffActor,
  input: { status?: string; listingId?: string; limit?: number; offset?: number } = {},
): Promise<StaffAbuseReportItem[]> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canReviewAbuseReports");
  const status = input.status?.trim();
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await db.query<AbuseReportRow>(
    `${REPORT_WITH_LISTING} WHERE reports.tenant_id = $1
       AND ($2::text IS NULL OR reports.status = $2)
       AND ($3::text IS NULL OR reports.listing_id = $3)
     ORDER BY reports.created_at DESC, reports.id DESC
     LIMIT $4 OFFSET $5`,
    [actor.tenantId, status || null, input.listingId?.trim() || null, limit, input.offset ?? 0],
  );
  return rows.map(row => mapReport(row, actor));
}

/**
 * Final decisions are immutable. Escalation records a separate reason and
 * keeps the report in review, including existing open-case safety checks.
 */
export async function resolveAbuseReport(
  db: AppDatabase,
  input: {
    actor: StaffActor;
    reportId: string;
    outcome: StaffAbuseOutcome;
    outcomeReason: string;
    shareFollowup?: boolean;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<StaffAbuseReportItem> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canReviewAbuseReports");
  if (!STAFF_ABUSE_OUTCOMES.includes(input.outcome)) throw new Error("Choose resolved, dismissed or escalated.");
  const outcomeReason = input.outcomeReason.trim();
  if (!outcomeReason) throw new Error("Homes abuse outcome requires a recorded reason.");
  if (!input.sourceEventId.trim()) throw new Error("Homes abuse outcome requires a source event id.");
  const now = input.now ?? new Date().toISOString();
  const result = await db.transaction(async (transaction) => {
    const current = await transaction.queryOne<AbuseReportRow>(
      `${REPORT_WITH_LISTING} WHERE reports.id = $1 AND reports.tenant_id = $2 FOR UPDATE OF reports`,
      [input.reportId, actor.tenantId],
    );
    if (!current) throw new Error("Homes abuse report is not available in this tenant.");
    // The reason comes from the staged confirmation, already cut of every held number in the tenant
    // (stageStaffOperation), so the report's own copy (a follow-up the renter and agent read) keeps it.
    if (current.status === "resolved" || current.status === "dismissed" || (input.outcome === "escalated" && current.escalated_at)) {
      return { report: current, changed: false, fromStatus: current.status };
    }
    if (input.outcome === "escalated" && current.inspection_request_id && !input.shareFollowup) {
      throw new Error("Review and agree to share this follow-up message with the renter and assigned inspection agent. Update the app if that review is not shown.");
    }
    const changed = input.outcome === "escalated" ? await transaction.execute(
      `UPDATE homes_listing_reports
       SET status = 'reviewing', escalation_reason = $1, escalated_by_user_id = $2, escalated_at = $3,
           version = version + 1, updated_at = $3
       WHERE id = $4 AND tenant_id = $5 AND status IN ('open','reviewing') AND escalated_at IS NULL`,
      [outcomeReason, actor.userId, now, current.id, actor.tenantId],
    ) : await transaction.execute(
      `UPDATE homes_listing_reports
       SET status = $1, outcome_reason = $2, reviewed_by_user_id = $3, reviewed_at = $4, version = version + 1, updated_at = $5
       WHERE id = $6 AND tenant_id = $7 AND status IN ('open','reviewing')`,
      [input.outcome, outcomeReason, actor.userId, now, now, current.id, actor.tenantId],
    );
    if (Number(changed.changes) !== 1) throw new Error("Homes abuse report changed before the outcome was recorded.");
    // A closed report ends any erasure hold on it, in this transaction: the erasure deferred for
    // the held rows runs now, including on the outcome reason just recorded.
    if (input.outcome !== "escalated") {
      await releaseHomesErasureHoldsForReport(transaction, { tenantId: actor.tenantId, reportId: current.id, actorId: `staff:${actor.userId}`, now });
    }
    const updated = await transaction.queryOne<AbuseReportRow>(
      `${REPORT_WITH_LISTING} WHERE reports.id = $1 AND reports.tenant_id = $2`,
      [current.id, actor.tenantId],
    );
    return { report: updated ?? current, changed: true, fromStatus: current.status };
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "resolve_abuse_report",
    subjectType: "homes_listing_report",
    subjectId: input.reportId,
    reason: outcomeReason,
    outcome: result.changed ? input.outcome : "already_recorded",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { listingId: result.report.listing_id, reportStatus: result.report.status },
    now,
  });
  if (result.changed) {
    await recordPlatformAudit(db, actor, {
      action: "homes.abuse_report.reviewed",
      entityType: "homes_listing_report",
      entityId: input.reportId,
      before: { status: result.fromStatus },
      // IDs and status only: the staff reason stays on the report and the staff action event.
      after: { status: result.report.status, listingId: result.report.listing_id },
    });
  }
  return mapReport(result.report, actor);
}

/**
 * Moving a report into review is a state change without a decision, so it is
 * recorded as a staff action but never as an outcome.
 */
export async function startAbuseReportReview(
  db: AppDatabase,
  input: { actor: StaffActor; reportId: string; sourceEventId: string; traceId: string; now?: string },
): Promise<StaffAbuseReportItem> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canReviewAbuseReports");
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE homes_listing_reports SET status = 'reviewing', version = version + 1, updated_at = $1
     WHERE id = $2 AND tenant_id = $3 AND status = 'open'`,
    [now, input.reportId, actor.tenantId],
  );
  const row = await db.queryOne<AbuseReportRow>(
    `${REPORT_WITH_LISTING} WHERE reports.id = $1 AND reports.tenant_id = $2`,
    [input.reportId, actor.tenantId],
  );
  if (!row) throw new Error("Homes abuse report is not available in this tenant.");
  if (Number(changed.changes) === 1) {
    await recordStaffActionEvent(db, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      actionType: "start_abuse_report_review",
      subjectType: "homes_listing_report",
      subjectId: input.reportId,
      reason: "Report moved into staff review.",
      outcome: "reviewing",
      sourceEventId: input.sourceEventId,
      traceId: input.traceId,
      metadata: { listingId: row.listing_id },
      now,
    });
  }
  return mapReport(row, actor);
}

function mapReport(row: AbuseReportRow, actor: StaffActor): StaffAbuseReportItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    listingId: row.listing_id,
    listingStatus: row.listing_status,
    ...(row.listing_area_label ? { listingAreaLabel: row.listing_area_label } : {}),
    ...(row.listing_apartment_type ? { listingApartmentType: row.listing_apartment_type } : {}),
    listingVersion: row.listing_version,
    reporterParticipantId: row.reporter_participant_id,
    reason: row.reason,
    ...(row.details ? { details: row.details } : {}),
    status: row.status,
    ...(row.inspection_request_id ? { inspectionDispute: {
      ...(staffCapabilitiesFor(actor.role).canManageInspections ? { requestId: row.inspection_request_id } : {}),
    } } : {}),
    ...(row.escalation_reason && row.escalated_by_user_id && row.escalated_at ? {
      escalation: { reason: row.escalation_reason, actorUserId: row.escalated_by_user_id, createdAt: row.escalated_at },
    } : {}),
    ...(row.outcome_reason ? { outcomeReason: row.outcome_reason } : {}),
    ...(row.reviewed_by_user_id ? { reviewedByUserId: row.reviewed_by_user_id } : {}),
    ...(row.reviewed_at ? { reviewedAt: row.reviewed_at } : {}),
    version: row.version,
    sourceEventId: row.source_event_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
