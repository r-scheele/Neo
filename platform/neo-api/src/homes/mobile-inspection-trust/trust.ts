import { inspectionMutation } from "./mutation";
import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { cutHeldNumbersFromStaffText } from "../homes-privacy";
import { inspectionBadRequest, inspectionConflict, inspectionNotFound, requireStaff } from "./authorization";
import { boundedText, isoTimestamp, normalizeArea, optionalText, parseJsonObject, sha256 } from "./support";
import type {
  IdentityCheck,
  IdentityCheckLevel,
  IdentityCheckStatus,
  ListingRiskSignal,
  ListingRiskSignalKind,
  ListingTrustSummary,
  ResolvedInspectionActor,
  VerificationReview,
  VerificationReviewStatus,
} from "./types";

type ReviewRow = {
  id: string;
  tenant_id: string;
  listing_id: string;
  inspection_report_id: string | null;
  status: string;
  evidence_version: number;
  reviewed_by_staff_id: string | null;
  review_note: string | null;
  valid_from: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
};

type SignalRow = {
  id: string;
  tenant_id: string;
  listing_id: string;
  kind: string;
  severity: string;
  summary: string;
  evidence_json: string;
  evidence_hash: string;
  status: string;
  reviewed_by_staff_id: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
};

type IdentityRow = {
  version: number;
  id: string;
  tenant_id: string;
  participant_id: string;
  level: string;
  status: string;
  method: string;
  evidence_reference: string;
  reviewed_by_staff_id: string | null;
  review_note: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
};

async function currentIdentity(db: AppDatabase, tenantId: string, participantId: string, now: string): Promise<IdentityRow | undefined> {
  const row = await db.queryOne<IdentityRow>("SELECT * FROM homes_identity_checks WHERE tenant_id = $1 AND participant_id = $2 ORDER BY updated_at DESC, id DESC LIMIT 1", [tenantId, participantId]);
  if (row?.status === "verified" && row.expires_at && Date.parse(row.expires_at) <= Date.parse(now)) return { ...row, status: "expired" };
  return row;
}

function mapReview(row: ReviewRow): VerificationReview {
  return {
    id: row.id,
    listingId: row.listing_id,
    ...(row.inspection_report_id ? { inspectionReportId: row.inspection_report_id } : {}),
    status: row.status as VerificationReviewStatus,
    evidenceVersion: row.evidence_version,
    ...(row.reviewed_by_staff_id ? { reviewedByStaffId: row.reviewed_by_staff_id } : {}),
    ...(row.review_note ? { reviewNote: row.review_note } : {}),
    ...(row.valid_from ? { validFrom: row.valid_from } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSignal(row: SignalRow): ListingRiskSignal {
  return {
    id: row.id,
    listingId: row.listing_id,
    kind: row.kind as ListingRiskSignalKind,
    severity: row.severity as ListingRiskSignal["severity"],
    summary: row.summary,
    evidence: parseJsonObject(row.evidence_json),
    status: row.status as ListingRiskSignal["status"],
    ...(row.reviewed_by_staff_id ? { reviewedByStaffId: row.reviewed_by_staff_id } : {}),
    ...(row.review_note ? { reviewNote: row.review_note } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapIdentity(row: IdentityRow): IdentityCheck {
  return {
    id: row.id,
    version: row.version,
    participantId: row.participant_id,
    level: row.level as IdentityCheckLevel,
    status: row.status as IdentityCheckStatus,
    method: row.method,
    evidenceReference: row.evidence_reference,
    ...(row.reviewed_by_staff_id ? { reviewedByStaffId: row.reviewed_by_staff_id } : {}),
    ...(row.review_note ? { reviewNote: row.review_note } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Staff decide a verification review.
 *
 * A verified listing always carries the evidence version it was verified
 * against and an expiry. Nothing becomes verified without this step.
 */
export async function reviewListingVerification(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { reviewId: string; decision: "verified" | "rejected" | "revoked"; note?: string; validUntil?: string; sourceEventId: string; now?: string },
): Promise<VerificationReview> {
  return await inspectionMutation(db, actor, "reviewListingVerification", input, async (db) => {
    requireStaff(actor);
    const now = input.now ?? new Date().toISOString();
    const staffId = actor.staffUserId ?? actor.staffRole ?? "staff";
    // Staff notes are cut of every held number before the row and the mutation-result cache store them.
    const note = await cutHeldNumbersFromStaffText(db, actor.tenantId, optionalText(input.note, "Review note", 1_000));
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    const validUntil = input.validUntil ? isoTimestamp(input.validUntil, "Validity end") : undefined;
    const row = await db.queryOne<ReviewRow>("SELECT * FROM homes_verification_reviews WHERE tenant_id = $1 AND id = $2", [actor.tenantId, input.reviewId]);
    if (!row) throw inspectionNotFound("That verification review was not found.");
    if (!["verified", "rejected", "revoked"].includes(input.decision)) throw inspectionBadRequest("That verification decision is not supported.");
    if (input.decision === "verified") {
      if (!validUntil || Date.parse(validUntil) <= Date.parse(now)) throw inspectionBadRequest("Verification expiry must be in the future.");
      const listing = await db.queryOne<{ version: number; status: string }>("SELECT version, status FROM homes_listings WHERE tenant_id = $1 AND id = $2 FOR SHARE", [actor.tenantId, row.listing_id]);
      if (!listing || listing.status !== "published" || listing.version !== row.evidence_version || !row.inspection_report_id) {
        throw inspectionConflict("The listing changed or has no inspection evidence. A new review is required.", "stale_evidence");
      }
    }
    if (row.status !== "pending" && !(input.decision === "revoked" && row.status === "verified")) {
      throw inspectionConflict("This verification review was already decided.", "review_decided");
    }
    const changed = await db.execute(
      `UPDATE homes_verification_reviews SET status = $1, reviewed_by_staff_id = $2, review_note = $3,
        valid_from = CASE WHEN $1 = 'verified' THEN $4 ELSE valid_from END,
        expires_at = CASE WHEN $1 = 'verified' THEN $5 ELSE expires_at END,
        updated_at = $6
       WHERE id = $7 AND tenant_id = $8 AND status = $9`,
      [input.decision, staffId, note ?? null, now, validUntil ?? null, now, row.id, actor.tenantId, row.status],
    );
    if (Number(changed.changes) !== 1) throw inspectionConflict("This verification review changed while you were deciding it.");
    return mapReview((await db.queryOne<ReviewRow>("SELECT * FROM homes_verification_reviews WHERE id = $1", [row.id]))!);
  });
}

/**
 * Looks for signals that need a human to look.
 *
 * A signal never bans a listing and never accuses anyone. It records what
 * was seen, so staff can review it and decide.
 */
export async function evaluateListingRiskSignals(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; now?: string },
): Promise<ListingRiskSignal[]> {
  const now = input.now ?? new Date().toISOString();
  const listing = await db.queryOne<{
    id: string; status: string; area_label: string | null; apartment_type: string | null; rent_minor_units: string | number | null;
    rent_period: string | null; owner_participant_id: string;
  }>("SELECT id, status, area_label, apartment_type, rent_minor_units, rent_period, owner_participant_id FROM homes_listings WHERE tenant_id = $1 AND id = $2", [input.tenantId, input.listingId]);
  if (!listing) throw inspectionNotFound("That listing was not found.");
  const found: { kind: ListingRiskSignalKind; severity: "low" | "medium" | "high"; summary: string; evidence: Record<string, unknown> }[] = [];

  const area = normalizeArea(listing.area_label);
  if (area && listing.rent_minor_units && listing.apartment_type) {
    const duplicates = await db.query<{ id: string; rent_minor_units: string | number; apartment_type: string | null }>(
      `SELECT id, rent_minor_units, apartment_type FROM homes_listings
        WHERE tenant_id = $1 AND id <> $2 AND status = 'published' AND rent_period IS NOT DISTINCT FROM $3
          AND rent_minor_units = $4 AND LOWER(area_label) = LOWER($5) AND LOWER(apartment_type) = LOWER($6)`,
      [input.tenantId, listing.id, listing.rent_period, listing.rent_minor_units, listing.area_label, listing.apartment_type],
    );
    if (duplicates.length > 0) {
      found.push({
        kind: "duplicate_listing",
        severity: duplicates.length > 1 ? "high" : "medium",
        summary: `${duplicates.length} other published listing${duplicates.length > 1 ? "s" : ""} in this area ask the same rent for the same apartment type.`,
        evidence: { duplicateListingIds: duplicates.map((row) => row.id), areaLabel: listing.area_label, rentMinorUnits: Number(listing.rent_minor_units) },
      });
    }
  }

  const sharedMedia = await db.query<{ listing_id: string; content_sha256: string; id: string }>(
    `SELECT other.listing_id, other.content_sha256, other.id FROM homes_listing_media other
      JOIN homes_listing_media mine ON mine.content_sha256 = other.content_sha256 AND mine.id <> other.id
        AND mine.tenant_id = other.tenant_id AND mine.listing_id = $2 AND mine.tenant_id = $1
     WHERE other.tenant_id = $1 AND other.listing_id <> $2`,
    [input.tenantId, listing.id],
  );
  if (sharedMedia.length > 0) {
    found.push({
      kind: "duplicate_media",
      severity: "high",
      summary: "The same media file is used by more than one listing.",
      evidence: { mediaIds: [...new Set(sharedMedia.map((row) => row.id))], otherListingIds: [...new Set(sharedMedia.map((row) => row.listing_id))] },
    });
  }

  if (area && listing.rent_minor_units && listing.rent_period) {
    const peers = await db.query<{ rent_minor_units: string | number }>(
      `SELECT rent_minor_units FROM homes_listings
        WHERE tenant_id = $1 AND status = 'published' AND id <> $2 AND rent_period = $3 AND LOWER(area_label) = LOWER($4) AND rent_minor_units IS NOT NULL`,
      [input.tenantId, listing.id, listing.rent_period, listing.area_label],
    );
    if (peers.length >= 3) {
      const rents = peers.map((row) => Number(row.rent_minor_units)).sort((a, b) => a - b);
      const median = rents[Math.floor(rents.length / 2)]!;
      const rent = Number(listing.rent_minor_units);
      if (median > 0 && rent < median * 0.4) {
        found.push({
          kind: "price_outlier",
          severity: "medium",
          summary: "The rent is far below the usual rent for this area.",
          evidence: { medianRentMinorUnits: median, listingRentMinorUnits: rent, comparableListings: peers.length },
        });
      }
    }
  }

  const openReports = await db.queryOne<{ count: string }>(
    "SELECT COUNT(*) AS count FROM homes_listing_reports WHERE tenant_id = $1 AND listing_id = $2 AND status IN ('open','reviewing')",
    [input.tenantId, listing.id],
  );
  if (Number(openReports?.count ?? 0) >= 2) {
    found.push({
      kind: "report_cluster",
      severity: "high",
      summary: `${openReports?.count} people reported this listing.`,
      evidence: { openReports: Number(openReports?.count ?? 0) },
    });
  }

  const identity = await currentIdentity(db, input.tenantId, listing.owner_participant_id, now);
  if (identity?.status !== "verified") {
    found.push({
      kind: "identity_unverified",
      severity: "low",
      summary: "The person who listed this apartment has no verified identity check yet.",
      evidence: { ownerParticipantId: listing.owner_participant_id },
    });
  }

  const created: ListingRiskSignal[] = [];
  for (const signal of found) {
    const evidenceHash = sha256(JSON.stringify({ kind: signal.kind, evidence: signal.evidence }));
    const existing = await db.queryOne<SignalRow>(
      "SELECT * FROM homes_listing_risk_signals WHERE tenant_id = $1 AND listing_id = $2 AND kind = $3 AND evidence_hash = $4",
      [input.tenantId, listing.id, signal.kind, evidenceHash],
    );
    if (existing) {
      created.push(mapSignal(existing));
      continue;
    }
    const id = randomUUID();
    await db.execute(
      `INSERT INTO homes_listing_risk_signals (id, tenant_id, listing_id, kind, severity, summary, evidence_json, evidence_hash, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9,$9)`,
      [id, input.tenantId, listing.id, signal.kind, signal.severity, signal.summary, JSON.stringify(signal.evidence), evidenceHash, now],
    );
    created.push(mapSignal((await db.queryOne<SignalRow>("SELECT * FROM homes_listing_risk_signals WHERE id = $1", [id]))!));
  }
  return created;
}

/** Staff record what they decided about a signal. */
export async function reviewListingRiskSignal(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { signalId: string; decision: "in_review" | "dismissed" | "confirmed"; note?: string; sourceEventId: string; now?: string },
): Promise<ListingRiskSignal> {
  return await inspectionMutation(db, actor, "reviewListingRiskSignal", input, async (db) => {
    requireStaff(actor);
    const now = input.now ?? new Date().toISOString();
    const note = await cutHeldNumbersFromStaffText(db, actor.tenantId, optionalText(input.note, "Review note", 1_000));
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    const row = await db.queryOne<SignalRow>("SELECT * FROM homes_listing_risk_signals WHERE tenant_id = $1 AND id = $2", [actor.tenantId, input.signalId]);
    if (!row) throw inspectionNotFound("That review signal was not found.");
    const changed = await db.execute(
      "UPDATE homes_listing_risk_signals SET status = $1, reviewed_by_staff_id = $2, review_note = $3, updated_at = $4 WHERE id = $5 AND tenant_id = $6 AND status = $7",
      [input.decision, actor.staffUserId ?? actor.staffRole ?? "staff", note ?? null, now, row.id, actor.tenantId, row.status],
    );
    if (Number(changed.changes) !== 1) throw inspectionConflict("This review signal changed while you were deciding it.");
    return mapSignal((await db.queryOne<SignalRow>("SELECT * FROM homes_listing_risk_signals WHERE id = $1", [row.id]))!);
  });
}

/**
 * Records an identity check for a Homes participant.
 *
 * Only the method and a staff reference are stored. No document number, no
 * scan of an identity paper, nothing that can identify a person.
 */
export async function recordIdentityCheck(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: {
    participantId: string;
    level: IdentityCheckLevel;
    method: string;
    evidenceReference: string;
    status: IdentityCheckStatus;
    expectedVersion?: number;
    expiresAt?: string;
    note?: string;
    sourceEventId: string;
    now?: string;
  },
): Promise<IdentityCheck> {
  return await inspectionMutation(db, actor, "recordIdentityCheck", input, async (db) => {
    requireStaff(actor);
    const now = input.now ?? new Date().toISOString();
    const participantId = boundedText(input.participantId, "Participant", 120);
    const participant = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = $2", [actor.tenantId, participantId]);
    if (!participant) throw inspectionNotFound("That participant is not a Homes participant in this tenant.");
    const level = input.level;
    if (level !== "phone_linked" && level !== "document_reviewed") throw inspectionBadRequest("Identity check level is not supported.");
    const status = input.status;
    if (!["pending", "verified", "rejected", "expired", "revoked"].includes(status)) throw inspectionBadRequest("Identity check status is not supported.");
    const method = await cutHeldNumbersFromStaffText(db, actor.tenantId, boundedText(input.method, "Identity method", 80));
    const evidenceReference = await cutHeldNumbersFromStaffText(db, actor.tenantId, boundedText(input.evidenceReference, "Evidence reference", 120));
    const expiresAt = input.expiresAt ? isoTimestamp(input.expiresAt, "Expiry") : undefined;
    const note = await cutHeldNumbersFromStaffText(db, actor.tenantId, optionalText(input.note, "Review note", 1_000));
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`inspection-identity:${actor.tenantId}:${participantId}:${level}:${method}`]);
    const existing = await db.queryOne<IdentityRow>(
      "SELECT * FROM homes_identity_checks WHERE tenant_id = $1 AND participant_id = $2 AND level = $3 AND method = $4",
      [actor.tenantId, participantId, level, method],
    );
    if (existing) {
      if (input.expectedVersion !== existing.version) throw inspectionConflict("The identity check changed. Review its current state.", "stale_identity");
      const changed = await db.execute(
        `UPDATE homes_identity_checks SET status = $1, evidence_reference = $2, reviewed_by_staff_id = $3, review_note = $4,
          expires_at = $5, updated_at = $6, version = version + 1 WHERE id = $7 AND tenant_id = $8 AND version = $9`,
        [status, evidenceReference, actor.staffUserId ?? actor.staffRole ?? "staff", note ?? null, expiresAt ?? null, now, existing.id, actor.tenantId, existing.version],
      );
      if (Number(changed.changes) !== 1) throw inspectionConflict("This identity check changed while you were updating it.");
      return mapIdentity((await db.queryOne<IdentityRow>("SELECT * FROM homes_identity_checks WHERE id = $1", [existing.id]))!);
    }
    const id = randomUUID();
    await db.execute(
      `INSERT INTO homes_identity_checks (id, tenant_id, participant_id, level, status, method, evidence_reference,
        reviewed_by_staff_id, review_note, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
      [id, actor.tenantId, participantId, level, status, method, evidenceReference, actor.staffUserId ?? actor.staffRole ?? "staff", note ?? null, expiresAt ?? null, now],
    );
    return mapIdentity((await db.queryOne<IdentityRow>("SELECT * FROM homes_identity_checks WHERE id = $1", [id]))!);
  });
}

/**
 * The trust picture of a listing.
 *
 * It reports what was checked and when. It never names a risk signal kind
 * and it never says that anyone committed fraud.
 */
export async function getListingTrustSummary(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; now?: string; includeReview?: boolean },
): Promise<ListingTrustSummary> {
  const now = input.now ?? new Date().toISOString();
  const listing = await db.queryOne<{ id: string; owner_participant_id: string; version: number }>(
    "SELECT id, owner_participant_id, version FROM homes_listings WHERE tenant_id = $1 AND id = $2",
    [input.tenantId, input.listingId],
  );
  if (!listing) throw inspectionNotFound("That listing was not found.");

  const review = await db.queryOne<ReviewRow>(
    "SELECT * FROM homes_verification_reviews WHERE tenant_id = $1 AND listing_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1",
    [input.tenantId, listing.id],
  );
  let verificationState: ListingTrustSummary["verification"]["state"] = "unverified";
  let evidenceVersion: number | undefined;
  let validFrom: string | undefined;
  let expiresAt: string | undefined;
  let reviewedAt: string | undefined;
  if (review) {
    reviewedAt = review.updated_at;
    evidenceVersion = review.evidence_version;
    validFrom = review.valid_from ?? undefined;
    expiresAt = review.expires_at ?? undefined;
    if (review.status === "verified" && (!review.expires_at || Date.parse(review.expires_at) <= Date.parse(now) || review.evidence_version !== listing.version)) verificationState = "expired";
    else if (review.status === "pending") verificationState = "pending_review";
    else verificationState = review.status as ListingTrustSummary["verification"]["state"];
  }

  const inspections = await db.queryOne<{ total: string; completed: string; last_at: string | null }>(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE r.status = 'completed') AS completed,
            MAX(b.ends_at) AS last_at
       FROM homes_inspection_requests r
       LEFT JOIN homes_inspection_bookings b ON b.request_id = r.id AND b.tenant_id = r.tenant_id
      WHERE r.tenant_id = $1 AND r.listing_id = $2`,
    [input.tenantId, listing.id],
  );
  const report = await db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_reports WHERE tenant_id = $1 AND listing_id = $2 LIMIT 1", [input.tenantId, listing.id]);
  const identity = await currentIdentity(db, input.tenantId, listing.owner_participant_id, now);
  const publishedListings = await db.queryOne<{ count: string }>(
    "SELECT COUNT(*) AS count FROM homes_listings WHERE tenant_id = $1 AND owner_participant_id = $2 AND status = 'published'",
    [input.tenantId, listing.owner_participant_id],
  );
  const completedInspections = await db.queryOne<{ count: string }>(
    `SELECT COUNT(*) AS count FROM homes_inspection_bookings b
       JOIN homes_inspection_requests r ON r.id = b.request_id AND r.tenant_id = b.tenant_id
      WHERE b.tenant_id = $1 AND r.listing_id = $2 AND b.status = 'completed'`,
    [input.tenantId, listing.id],
  );
  const summary: ListingTrustSummary = {
    listingId: listing.id,
    verification: {
      state: verificationState,
      ...(evidenceVersion ? { evidenceVersion } : {}),
      ...(validFrom ? { validFrom } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(reviewedAt ? { reviewedAt } : {}),
    },
    inspections: {
      total: Number(inspections?.total ?? 0),
      completed: Number(inspections?.completed ?? 0),
      ...(inspections?.last_at ? { lastInspectedAt: inspections.last_at } : {}),
      reportAvailable: Boolean(report),
    },
    identity: identity
      ? { level: identity.level as IdentityCheckLevel, status: identity.status === "verified" && identity.expires_at && Date.parse(identity.expires_at) <= Date.parse(now) ? "expired" : identity.status as IdentityCheckStatus }
      : { level: "none", status: "none" },
    reputation: {
      publishedListings: Number(publishedListings?.count ?? 0),
      completedInspections: Number(completedInspections?.count ?? 0),
    },
  };

  if (input.includeReview) {
    const open = await db.queryOne<{ count: string }>(
      "SELECT COUNT(*) AS count FROM homes_listing_risk_signals WHERE tenant_id = $1 AND listing_id = $2 AND status = 'open'",
      [input.tenantId, listing.id],
    );
    const inReview = await db.queryOne<{ count: string }>(
      "SELECT COUNT(*) AS count FROM homes_listing_risk_signals WHERE tenant_id = $1 AND listing_id = $2 AND status = 'in_review'",
      [input.tenantId, listing.id],
    );
    summary.review = { openSignals: Number(open?.count ?? 0), underReview: Number(inReview?.count ?? 0) };
  }
  return summary;
}

/**
 * The staff review queue.
 *
 * The staff operations lane reads this instead of building a second shell.
 */
export async function listOperationsReviewQueue(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { limit?: number } = {},
): Promise<{
  pendingVerifications: VerificationReview[];
  openSignals: ListingRiskSignal[];
  pendingIdentityChecks: IdentityCheck[];
  disputedInspections: { requestId: string; listingId: string; status: string }[];
}> {
  requireStaff(actor);
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const reviews = await db.query<ReviewRow>(
    "SELECT * FROM homes_verification_reviews WHERE tenant_id = $1 AND status = 'pending' ORDER BY created_at, id LIMIT $2",
    [actor.tenantId, limit],
  );
  const signals = await db.query<SignalRow>(
    "SELECT * FROM homes_listing_risk_signals WHERE tenant_id = $1 AND status IN ('open','in_review') ORDER BY created_at, id LIMIT $2",
    [actor.tenantId, limit],
  );
  const identityChecks = await db.query<IdentityRow>(
    "SELECT * FROM homes_identity_checks WHERE tenant_id = $1 AND status = 'pending' ORDER BY created_at, id LIMIT $2",
    [actor.tenantId, limit],
  );
  const disputes = await db.query<{ id: string; listing_id: string; status: string }>(
    "SELECT id, listing_id, status FROM homes_inspection_requests WHERE tenant_id = $1 AND status = 'disputed' ORDER BY updated_at, id LIMIT $2",
    [actor.tenantId, limit],
  );
  return {
    pendingVerifications: reviews.map(mapReview),
    openSignals: signals.map(mapSignal),
    pendingIdentityChecks: identityChecks.map(mapIdentity),
    disputedInspections: disputes.map((row) => ({ requestId: row.id, listingId: row.listing_id, status: row.status })),
  };
}
