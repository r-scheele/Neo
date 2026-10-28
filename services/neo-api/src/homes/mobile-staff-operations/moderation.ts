import type { AppDatabase } from "../../shared/db";
import { rejectHomesListing, homesListingMissingFields, listHomesListingMedia } from "../homes-listings";

import { recordPlatformAudit, recordStaffActionEvent } from "./audit";
import { assertStaffTenant, requireStaffCapability } from "./capability";
import type { StaffActor, StaffInspectionEvidenceSummary, StaffInspectionTrustPort, StaffModerationListingItem } from "./types";

type ModerationListingRow = {
  id: string;
  tenant_id: string;
  owner_participant_id: string;
  conversation_identity: string;
  status: StaffModerationListingItem["status"];
  apartment_type: string | null;
  area_label: string | null;
  rent_minor_units: string | number | null;
  currency: string | null;
  rent_period: "monthly" | "annual" | null;
  fees_confirmed: boolean;
  availability_date: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  location_source: string | null;
  version: number;
  review_digest: string | null;
  published_at: string | null;
  rejected_at: string | null;
  withdrawn_at: string | null;
  created_at: string;
  updated_at: string;
};

export const STAFF_MODERATION_STATUSES = ["draft", "review", "published", "rejected", "withdrawn", "expired"] as const;

export function emptyTrustEvidence(listingId: string, listingVersion: number): StaffInspectionEvidenceSummary {
  return {
    listingId,
    listingVersion,
    inspectionStatus: "none",
    verifiedBadgeStatus: "unverified",
    evidenceMediaCount: 0,
    duplicateOrFraudSignals: [],
  };
}

export async function listModerationListings(
  db: AppDatabase,
  actor: StaffActor,
  input: { status?: string; areaLabel?: string; limit?: number; offset?: number; inspectionTrust?: StaffInspectionTrustPort } = {},
): Promise<StaffModerationListingItem[]> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canModerateListings");
  const status = input.status?.trim();
  if (status && !(STAFF_MODERATION_STATUSES as readonly string[]).includes(status)) {
    throw new Error("Homes moderation status filter is not supported.");
  }
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const rows = await db.query<ModerationListingRow>(
    `SELECT * FROM homes_listings
     WHERE tenant_id = $1
       AND ($2::text IS NULL OR status = $2)
       AND ($3::text IS NULL OR area_label = $3)
     ORDER BY updated_at DESC, id DESC
     LIMIT $4 OFFSET $5`,
    [actor.tenantId, status ?? null, input.areaLabel?.trim() || null, limit, input.offset ?? 0],
  );
  const items: StaffModerationListingItem[] = [];
  for (const row of rows) {
    items.push(await moderationItem(db, actor, row, input.inspectionTrust));
  }
  return items;
}

export async function getModerationListing(
  db: AppDatabase,
  actor: StaffActor,
  listingId: string,
  inspectionTrust?: StaffInspectionTrustPort,
): Promise<StaffModerationListingItem> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canModerateListings");
  const row = await db.queryOne<ModerationListingRow>("SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2", [listingId, actor.tenantId]);
  if (!row) throw new Error("Homes listing is not available in this tenant.");
  return await moderationItem(db, actor, row, inspectionTrust);
}

/**
 * Staff rejection. The owner never published a listing that staff has to
 * approve, so rejection is the only supply-side decision a staff member makes
 * here. It is idempotent on the listing state and always audited.
 */
export async function rejectStaffListing(
  db: AppDatabase,
  input: {
    actor: StaffActor;
    listingId: string;
    reason: string;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<StaffModerationListingItem> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canModerateListings");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Homes staff rejection requires a reason.");
  if (!input.sourceEventId.trim()) throw new Error("Homes staff rejection requires a source event id.");
  const now = input.now ?? new Date().toISOString();
  const outcome = await db.transaction(async (transaction) => {
    const current = await transaction.queryOne<ModerationListingRow>(
      "SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [input.listingId, actor.tenantId],
    );
    if (!current) throw new Error("Homes listing is not available in this tenant.");
    if (current.status === "rejected") {
      return { listing: current, alreadyRejected: true, fromStatus: current.status };
    }
    if (current.status === "withdrawn" || current.status === "expired") {
      throw new Error(`Homes listing is already ${current.status}.`);
    }
    await rejectHomesListing(transaction, {
      tenantId: actor.tenantId, actorId: actor.userId, listingId: current.id,
      ownerParticipantId: current.owner_participant_id, conversationIdentity: current.conversation_identity,
      sourceEventId: input.sourceEventId, traceId: input.traceId, now,
    });
    const updated = await transaction.queryOne<ModerationListingRow>(
      "SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2",
      [current.id, actor.tenantId],
    );
    return { listing: updated ?? current, alreadyRejected: false, fromStatus: current.status };
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "reject_listing",
    subjectType: "homes_listing",
    subjectId: input.listingId,
    reason,
    outcome: outcome.alreadyRejected ? "already_rejected" : "rejected",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { listingVersion: outcome.listing.version, fromStatus: outcome.fromStatus },
    now,
  });
  await recordPlatformAudit(db, actor, {
    action: "homes.listing.rejected",
    entityType: "homes_listing",
    entityId: input.listingId,
    before: { status: outcome.fromStatus },
    after: { status: "rejected", reason, version: outcome.listing.version },
  });
  const row = await db.queryOne<ModerationListingRow>("SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2", [input.listingId, actor.tenantId]);
  if (!row) throw new Error("Homes listing is not available in this tenant.");
  return await moderationItem(db, actor, row);
}

async function moderationItem(
  db: AppDatabase,
  actor: StaffActor,
  row: ModerationListingRow,
  inspectionTrust?: StaffInspectionTrustPort,
): Promise<StaffModerationListingItem> {
  const scope = {
    tenantId: actor.tenantId,
    actorId: actor.userId,
    ownerParticipantId: row.owner_participant_id,
    listingId: row.id,
    conversationIdentity: row.conversation_identity,
  };
  const media = await listHomesListingMedia(db, scope);
  const missingFields = await homesListingMissingFields(db, scope);
  const openReports = await db.queryOne<{ value: number }>(
    `SELECT COUNT(*) AS value FROM homes_listing_reports WHERE tenant_id = $1 AND listing_id = $2 AND status IN ('open','reviewing')`,
    [actor.tenantId, row.id],
  );
  const trust = inspectionTrust
    ? await inspectionTrust.getListingTrustEvidence({ tenantId: actor.tenantId, listingId: row.id, listingVersion: row.version })
    : undefined;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerParticipantId: row.owner_participant_id,
    status: row.status,
    ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}),
    ...(row.area_label ? { areaLabel: row.area_label } : {}),
    ...(row.rent_minor_units === null || row.rent_minor_units === undefined ? {} : { rentMinorUnits: Number(row.rent_minor_units) }),
    ...(row.currency ? { currency: row.currency } : {}),
    ...(row.rent_period ? { rentPeriod: row.rent_period } : {}),
    feesConfirmed: row.fees_confirmed,
    ...(row.availability_date ? { availabilityDate: row.availability_date } : {}),
    hasCanonicalLocation: row.latitude !== null && row.longitude !== null,
    ...(row.location_source ? { locationSource: row.location_source } : {}),
    version: row.version,
    ...(row.review_digest ? { reviewDigest: row.review_digest } : {}),
    missingFields,
    mediaSummary: {
      total: media.length,
      approved: media.filter((item) => item.status === "approved").length,
      privateDraft: media.filter((item) => item.status === "private_draft").length,
      interiorOrWalkthrough: media.filter((item) => item.classification === "interior" || item.classification === "walkthrough").length,
      exteriorOrSurroundings: media.filter((item) => item.classification === "exterior" || item.classification === "surroundings").length,
      items: media.map((item) => ({
        id: item.id,
        classification: item.classification,
        mediaType: item.mediaType,
        status: item.status,
      })),
    },
    openReportCount: Number(openReports?.value ?? 0),
    inspectionTrust: trust ?? emptyTrustEvidence(row.id, row.version),
    ...(row.published_at ? { publishedAt: row.published_at } : {}),
    ...(row.rejected_at ? { rejectedAt: row.rejected_at } : {}),
    ...(row.withdrawn_at ? { withdrawnAt: row.withdrawn_at } : {}),
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}
