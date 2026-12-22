import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { reportHomesListing } from "../homes-listings";

export type HomesReportReason = {
  reasonCode: string;
  label: string;
  guidance: string;
  evidenceKinds: string[];
  requiresEvidence: boolean;
};

export type HomesListingReport = {
  id: string;
  listingId: string;
  reason: string;
  details?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  evidence: Array<{ kind: string; note: string }>;
};

export type HomesReportEvidenceInput = { kind: string; note?: string };

/**
 * The report reasons the database allows. The reasons live in the database so
 * the client, the backend and the staff tools all read the same list.
 */
export async function listHomesReportReasons(db: AppDatabase): Promise<HomesReportReason[]> {
  const rows = await db.query<{
    reason_code: string; label: string; guidance: string; evidence_kinds: string; requires_evidence: boolean; sort_order: number;
  }>(
    "SELECT reason_code, label, guidance, evidence_kinds, requires_evidence, sort_order FROM homes_report_reasons WHERE active = TRUE ORDER BY sort_order, reason_code",
  );
  return rows.map((row) => ({
    reasonCode: row.reason_code,
    label: row.label,
    guidance: row.guidance,
    evidenceKinds: parseEvidenceKinds(row.evidence_kinds),
    requiresEvidence: row.requires_evidence,
  }));
}

/**
 * Records a report against a listing with a reason from the database and the
 * evidence the participant supplied.
 */
export async function submitHomesListingReport(
  db: AppDatabase,
  input: {
    tenantId: string;
    listingId: string;
    reporterParticipantId: string;
    reasonCode: string;
    details?: string;
    evidence?: HomesReportEvidenceInput[];
    sourceEventId: string;
    now?: string;
  },
): Promise<HomesListingReport> {
  return db.withAdvisoryLock(`homes-mobile-report:${input.tenantId}:${input.reporterParticipantId}:${input.listingId}:${input.sourceEventId}`, () => db.transaction(async (db) => {
  if (!input.sourceEventId.trim()) throw new Error("Homes report needs a source event.");
  const reason = (await listHomesReportReasons(db)).find((option) => option.reasonCode === input.reasonCode);
  if (!reason) throw new Error("Homes report reason is not one the database allows.");
  const listing = await db.queryOne<{ id: string; owner_participant_id: string; status: string }>(
    "SELECT id, owner_participant_id, status FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [input.listingId, input.tenantId],
  );
  if (!listing) throw new Error("Homes listing is not available in this tenant.");
  if (listing.owner_participant_id === input.reporterParticipantId) throw new Error("You cannot report your own listing.");
  const evidence = (input.evidence ?? []).map((item) => ({
    kind: item.kind?.trim() ?? "",
    note: (item.note ?? "").trim().slice(0, 1_000),
  })).filter((item) => item.kind !== "");
  for (const item of evidence) {
    if (!reason.evidenceKinds.includes(item.kind)) throw new Error("Homes report evidence kind is not allowed for this reason.");
    if (!item.note) throw new Error("Homes report evidence needs a note.");
  }
  if (reason.requiresEvidence && evidence.length === 0) throw new Error("Homes report reason needs evidence.");
  const details = input.details?.trim() ? input.details.trim().slice(0, 1_000) : undefined;
  const report = await reportHomesListing(db, {
    tenantId: input.tenantId,
    listingId: input.listingId,
    reporterParticipantId: input.reporterParticipantId,
    reason: reason.reasonCode,
    ...(details ? { details } : {}),
    sourceEventId: input.sourceEventId,
    ...(input.now ? { now: input.now } : {}),
  });
  const now = input.now ?? new Date().toISOString();
  for (const item of evidence) {
    await db.execute(
      `INSERT INTO homes_listing_report_evidence (id, tenant_id, report_id, evidence_kind, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, report_id, evidence_kind, note) DO NOTHING`,
      [randomUUID(), input.tenantId, report.id, item.kind, item.note, now],
    );
  }
  return await readHomesListingReport(db, { tenantId: input.tenantId, reporterParticipantId: input.reporterParticipantId, reportId: report.id })
    .then((found) => {
      if (!found) throw new Error("Homes report could not be read back.");
      return found;
    });
  }));
}

export async function readHomesListingReport(
  db: AppDatabase,
  input: { tenantId: string; reporterParticipantId: string; reportId: string },
): Promise<HomesListingReport | undefined> {
  const row = await db.queryOne<{
    id: string; listing_id: string; reason: string; details: string | null; status: string; created_at: string; updated_at: string;
  }>(
    // While an erasure hold keeps this report for staff (the lister or agent it is about was
    // erased), a value naming the held number reads as erasure will leave it: held text is staff-only.
    `SELECT id, listing_id, status, created_at, updated_at,
        CASE WHEN homes_privacy_names_held_number(tenant_id, id, reason) THEN '[erased]' ELSE reason END AS reason,
        CASE WHEN homes_privacy_names_held_number(tenant_id, id, details) THEN '[erased]' ELSE details END AS details
      FROM homes_listing_reports WHERE id = $1 AND tenant_id = $2 AND reporter_participant_id = $3`,
    [input.reportId, input.tenantId, input.reporterParticipantId],
  );
  if (!row) return undefined;
  const evidence = await db.query<{ evidence_kind: string; note: string }>(
    `SELECT evidence_kind, CASE WHEN homes_privacy_names_held_number(tenant_id, report_id, note) THEN '[erased]' ELSE note END AS note
       FROM homes_listing_report_evidence WHERE tenant_id = $1 AND report_id = $2 ORDER BY created_at, id`,
    [input.tenantId, row.id],
  );
  return {
    id: row.id,
    listingId: row.listing_id,
    reason: row.reason,
    ...(row.details ? { details: row.details } : {}),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    evidence: evidence.map((item) => ({ kind: item.evidence_kind, note: item.note })),
  };
}

/** The reports this participant sent, newest first. */
export async function listHomesListingReports(
  db: AppDatabase,
  input: { tenantId: string; reporterParticipantId: string },
): Promise<HomesListingReport[]> {
  const rows = await db.query<{ id: string }>(
    "SELECT id FROM homes_listing_reports WHERE tenant_id = $1 AND reporter_participant_id = $2 ORDER BY created_at DESC, id DESC",
    [input.tenantId, input.reporterParticipantId],
  );
  const reports: HomesListingReport[] = [];
  for (const row of rows) {
    const report = await readHomesListingReport(db, { tenantId: input.tenantId, reporterParticipantId: input.reporterParticipantId, reportId: row.id });
    if (report) reports.push(report);
  }
  return reports;
}

function parseEvidenceKinds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
