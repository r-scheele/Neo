import { requireInspectionOpportunity } from "../mobile-inspection-trust/offers";
import { publicHomesAreaLabel } from "../homes-listings";
import type { AppDatabase } from "../../shared/db";

export type HomesNotificationTargetSummary = {
  targetType: string;
  targetId: string;
  screen: string;
  headline: string;
  detail?: string;
};

/**
 * Reauthorizes the record a notification points at.
 *
 * A deep link only works after this check. The summary carries the public
 * part of the record, so opening a notification never reveals another
 * person's contact details, coordinates or private notes.
 */
export async function authorizeHomesNotificationTarget(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; targetType: string; targetId: string },
): Promise<HomesNotificationTargetSummary> {
  if (input.targetType === "inspection_request") {
    const { row } = await requireInspectionOpportunity(db, { tenantId: input.tenantId, participantId: input.participantId, roles: ["homes_user"] }, input.targetId, true);
    return { targetType: input.targetType, targetId: row.id, screen: "inspection_opportunity", headline: publicHomesAreaLabel(row.area_label) ?? "Inspection opportunity", detail: "Apartment inspection with agreed findings and report. Exact location and private access notes are not broadcast." };
  }
  if (input.targetType === "match") {
    const match = await db.queryOne<{
      id: string; status: string; listing_id: string; apartment_type: string | null; area_label: string | null;
      seeker_participant_id: string; lister_participant_id: string;
    }>(
      `SELECT m.id, m.status, m.listing_id, l.apartment_type, l.area_label, m.seeker_participant_id, m.lister_participant_id
         FROM homes_matches m JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
        WHERE m.id = $1 AND m.tenant_id = $2`,
      [input.targetId, input.tenantId],
    );
    if (!match) throw new Error("Homes match is not available.");
    if (match.seeker_participant_id !== input.participantId && match.lister_participant_id !== input.participantId) {
      throw new Error("Homes match is not available for this participant.");
    }
    return {
      targetType: input.targetType,
      targetId: match.id,
      screen: "match",
      headline: match.area_label ?? "Apartment match",
      ...(match.apartment_type ? { detail: match.apartment_type } : {}),
    };
  }
  if (input.targetType === "interest") {
    const interest = await db.queryOne<{
      id: string; status: string; listing_id: string; apartment_type: string | null; area_label: string | null;
      seeker_participant_id: string;
    }>(
      `SELECT i.id, i.status, i.listing_id, l.apartment_type, l.area_label, i.seeker_participant_id
         FROM homes_interests i JOIN homes_listings l ON l.id = i.listing_id AND l.tenant_id = i.tenant_id
        WHERE i.id = $1 AND i.tenant_id = $2`,
      [input.targetId, input.tenantId],
    );
    if (!interest) throw new Error("Homes interest is not available.");
    const lister = await db.queryOne<{ lister_participant_id: string }>(
      "SELECT lister_participant_id FROM homes_matches WHERE id = (SELECT match_id FROM homes_interests WHERE id = $1 AND tenant_id = $2)",
      [input.targetId, input.tenantId],
    );
    if (interest.seeker_participant_id !== input.participantId && lister?.lister_participant_id !== input.participantId) {
      throw new Error("Homes interest is not available for this participant.");
    }
    return {
      targetType: input.targetType,
      targetId: interest.id,
      screen: "interest",
      headline: interest.area_label ?? "Apartment",
      ...(interest.apartment_type ? { detail: interest.apartment_type } : {}),
    };
  }
  if (input.targetType === "introduction") {
    const introduction = await db.queryOne<{
      id: string; status: string; area_label: string | null; apartment_type: string | null;
      seeker_participant_id: string; lister_participant_id: string;
    }>(
      `SELECT i.id, i.status, l.area_label, l.apartment_type, i.seeker_participant_id, i.lister_participant_id
         FROM homes_introductions i JOIN homes_listings l ON l.id = i.listing_id AND l.tenant_id = i.tenant_id
        WHERE i.id = $1 AND i.tenant_id = $2`,
      [input.targetId, input.tenantId],
    );
    if (!introduction) throw new Error("Homes introduction is not available.");
    if (introduction.seeker_participant_id !== input.participantId && introduction.lister_participant_id !== input.participantId) {
      throw new Error("Homes introduction is not available for this participant.");
    }
    return {
      targetType: input.targetType,
      targetId: introduction.id,
      screen: "introduction",
      headline: introduction.area_label ?? "Introduction",
      ...(introduction.apartment_type ? { detail: introduction.apartment_type } : {}),
    };
  }
  if (input.targetType === "search") {
    const search = await db.queryOne<{ id: string; status: string; area_label: string | null; apartment_type: string | null }>(
      "SELECT id, status, area_label, apartment_type FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
      [input.targetId, input.tenantId, input.participantId],
    );
    if (!search) throw new Error("Homes search is not available for this participant.");
    return {
      targetType: input.targetType,
      targetId: search.id,
      screen: "search",
      headline: search.area_label ?? "Your search",
      ...(search.apartment_type ? { detail: search.apartment_type } : {}),
    };
  }
  throw new Error("Homes notification target is not supported.");
}
