import type { HomesRewardEvidenceReader } from "./homes-mover-rewards";
import { rewardDigest } from "./homes-mover-rewards";

/** Canonical phone challenges, inspections and identity reviews remain the authorities. */
export const homesRewardEvidenceFromRecords: HomesRewardEvidenceReader = async (db, input) => {
  const now = new Date().toISOString();
  const match = await db.queryOne<{ version: number; latitude: string | number | null; longitude: string | number | null; apartment_type: string | null }>(
    `SELECT l.version,l.latitude,l.longitude,l.apartment_type FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id
     WHERE m.tenant_id=$1 AND m.id=$2 AND l.id=$3 AND m.seeker_participant_id=$4 AND m.lister_participant_id=$5 AND l.owner_participant_id=$5
       AND l.version=m.listing_version AND l.status='published'`,
    [input.tenantId, input.matchId, input.listingId, input.seekerParticipantId, input.moverParticipantId]);
  const verified = async (participantId: string): Promise<boolean> => {
    const phoneProof = await db.queryOne(`SELECT c.id FROM homes_mobile_auth_challenges c
      JOIN homes_participants p ON p.tenant_id=c.tenant_id AND p.canonical_phone=c.canonical_phone
      WHERE c.tenant_id=$1 AND p.id=$2 AND c.consumed_at IS NOT NULL AND p.canonical_phone NOT LIKE 'deleted:%' LIMIT 1`, [input.tenantId, participantId]);
    const identities = await db.query<{ status: string; expires_at: string | null }>(
      "SELECT status,expires_at FROM homes_identity_checks WHERE tenant_id=$1 AND participant_id=$2", [input.tenantId, participantId]);
    return !!phoneProof && identities.every((identity) => identity.status === "verified" && (!identity.expires_at || identity.expires_at > now));
  };
  const [seekerVerified, moverVerified] = await Promise.all([verified(input.seekerParticipantId), verified(input.moverParticipantId)]);
  const duplicateParticipant = await db.queryOne(`SELECT a.id FROM homes_identity_checks a JOIN homes_identity_checks b
    ON b.tenant_id=a.tenant_id AND b.level=a.level AND b.method=a.method AND b.evidence_reference=a.evidence_reference AND b.participant_id<>a.participant_id
    WHERE a.tenant_id=$1 AND a.participant_id IN ($2,$3) AND a.level='document_reviewed' AND a.status='verified' AND b.status='verified'
      AND (a.expires_at IS NULL OR a.expires_at>$4) AND (b.expires_at IS NULL OR b.expires_at>$4)
      AND (b.participant_id IN ($2,$3) OR EXISTS (SELECT 1 FROM homes_mover_rewards r WHERE r.tenant_id=a.tenant_id AND r.mover_participant_id=b.participant_id
        AND (r.payment_status IN ('initializing','pending','confirmed','review') OR r.capture_journal_id IS NOT NULL))) LIMIT 1`,
    [input.tenantId,input.seekerParticipantId,input.moverParticipantId,now]);
  const review = match ? await db.queryOne<{ id: string }>(`SELECT v.id FROM homes_verification_reviews v
    JOIN homes_inspection_reports p ON p.id=v.inspection_report_id AND p.tenant_id=v.tenant_id AND p.listing_id=v.listing_id
    JOIN homes_inspection_requests r ON r.id=p.request_id AND r.tenant_id=p.tenant_id AND r.listing_id=p.listing_id
    JOIN homes_inspection_bookings b ON b.id=p.booking_id AND b.request_id=r.id AND b.tenant_id=r.tenant_id
    WHERE v.tenant_id=$1 AND v.listing_id=$2 AND v.status='verified' AND v.evidence_version=$3
      AND v.valid_from<=$4 AND v.expires_at>$4 AND v.reviewed_by_staff_id IS NOT NULL
      AND p.status IN ('submitted','closed') AND r.status='completed' AND r.listing_version=$3 AND r.requester_participant_id=$5
      AND b.status='completed' ORDER BY v.updated_at DESC,v.id DESC LIMIT 1`, [input.tenantId, input.listingId, match.version, now, input.seekerParticipantId]) : undefined;
  const dispute = await db.queryOne(`SELECT id FROM homes_inspection_requests WHERE tenant_id=$1 AND listing_id=$2 AND status='disputed'
    UNION ALL SELECT id FROM homes_listing_risk_signals WHERE tenant_id=$1 AND listing_id=$2 AND status IN ('open','in_review','confirmed') LIMIT 1`, [input.tenantId, input.listingId]);
  const introductionDispute = await db.queryOne(`SELECT r.id FROM homes_mover_rewards r JOIN homes_introductions i
    ON i.tenant_id=r.tenant_id AND i.match_id=r.match_id AND i.listing_id=r.listing_id
    WHERE r.tenant_id=$1 AND r.match_id=$2 AND r.listing_id=$3 AND r.disputed=TRUE
      AND i.seeker_participant_id=$4 AND i.lister_participant_id=$5 LIMIT 1`,
    [input.tenantId,input.matchId,input.listingId,input.seekerParticipantId,input.moverParticipantId]);
  const declaration = match ? await db.queryOne<{ status: string; property_identity: string | null; verification_reference: string | null }>(
    "SELECT status,property_identity,verification_reference FROM homes_mover_declarations WHERE tenant_id=$1 AND listing_id=$2 AND participant_id=$3 AND listing_version=$4",
    [input.tenantId, input.listingId, input.moverParticipantId, match.version]) : undefined;
  const propertyIdentity = match && match.latitude !== null && match.longitude !== null
    ? rewardDigest({ tenant: input.tenantId, latitude: Number(match.latitude).toFixed(5), longitude: Number(match.longitude).toFixed(5), apartmentType: match.apartment_type?.trim().toLowerCase() }) : "";
  return { seekerVerified, moverVerified, inspectionComplete: !!review, inspectionDisputed: !!dispute, introductionDisputed: !!introductionDispute,
    duplicateParticipantSignal: !!duplicateParticipant,
    outgoingOccupancyVerified: declaration?.status === "verified" && !!review && declaration.verification_reference === review.id,
    verificationReference: review?.id ?? "", propertyIdentity };
};
