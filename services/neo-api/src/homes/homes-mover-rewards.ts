import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { getUser } from "../commerce/commerce";
import { publicHomesAreaLabel } from "./homes-listings";
import type { HomesWorkplaceScope } from "./homes-workplaces";
import { enqueueHomesDeviceNotification } from "./mobile-privacy-notifications/notifications";

export type HomesRewardStaffScope = { sessionId: string; tenantId: string; participantId: string; userId: string };

export const HOMES_MOVER_DECLARATION = "I currently live here and I am moving out.";
export const HOMES_MOVER_DISCLOSURE = "No Neo agent fee applies to this mover-listed apartment. A small thank-you is due to the person moving out only after a successful handover.";

export type HomesRewardPolicy = {
  version: string; tenant_id: string; environment: "sandbox" | "production"; amount_minor_units: number | string | null;
  currency: "NGN"; effective_at: string; eligibility_milestone: string; max_rewards_per_person: number;
  max_rewards_per_property: number; cooling_seconds: number; payment_expiry_seconds: number;
  fraud_review_rules: string; cancellation_rule: string; reversal_rule: string; dispute_rule: string;
  payout_eligibility_rule: string; settlement_policy_version: string; active: boolean; production_activated: boolean;
};
export type HomesMoverReward = {
  id: string; tenant_id: string; listing_id: string; listing_version: number; match_id: string; introduction_id: string | null;
  seeker_participant_id: string; mover_participant_id: string; property_identity: string; policy_version: string;
  amount_minor_units: number | string; currency: "NGN"; disclosure_json: string; disclosure_digest: string;
  accepted_at: string | null; seeker_confirmed_at: string | null; mover_confirmed_at: string | null; expires_at: string | null;
  payment_status: "not_due" | "initializing" | "pending" | "failed" | "confirmed" | "review" | "refunded" | "cancelled";
  payment_attempt: number; provider: string | null; provider_reference: string | null; checkout_url: string | null;
  captured_minor_units: number | string | null; capture_journal_id: string | null; reversal_journal_id: string | null;
  payout_status: "not_eligible" | "earned" | "scheduled" | "paid" | "review" | "reversed";
  payout_reference: string | null; payout_journal_id: string | null; disputed: boolean; created_at: string; updated_at: string;
};

/** Supplied by the accepted identity/inspection services, never by a request body. */
export type HomesRewardEvidenceReader = (db: AppDatabase, input: {
  tenantId: string; listingId: string; matchId: string; seekerParticipantId: string; moverParticipantId: string;
}) => Promise<{
  seekerVerified: boolean; moverVerified: boolean; outgoingOccupancyVerified: boolean;
  inspectionComplete: boolean; inspectionDisputed: boolean; introductionDisputed: boolean;
  duplicateParticipantSignal: boolean;
  verificationReference: string; propertyIdentity: string;
}>;

export type HomesMoverThankYouDisclosureV1 = {
  schemaVersion: "homes-mover-thank-you-v1";
  notice: string; sandbox: boolean; policyVersion: string; listingId: string; listingVersion: number; matchId: string;
  publicApartmentLabel: string;
  neoAgentFeeMinorUnits: 0; thankYouMinorUnits: number; currency: "NGN";
  recipient: "The verified person moving out"; due: string; ifNoHandover: string;
  outsideTotalPackage: true;
  paymentAmountMinorUnits: number;
  thirdPartyFeesNotice: string;
};

export function homesRewardDisclosureForDisplay(disclosureJson: string): HomesMoverThankYouDisclosureV1 {
  const disclosure = JSON.parse(disclosureJson) as HomesMoverThankYouDisclosureV1;
  const label = disclosure?.publicApartmentLabel;
  const separator = typeof label === "string" ? label.indexOf(", ") : -1;
  // Refuse old signed sandbox disclosures with private addresses instead of silently rewriting them.
  if (separator < 0 || !publicHomesAreaLabel(label.slice(separator + 2))) throw new Error("This saved thank-you disclosure needs a new private review.");
  return disclosure;
}

export async function homesListingRelationships(db: AppDatabase) {
  return await db.query<{ code: string; label: string; outgoing_occupant: boolean }>("SELECT code,label,outgoing_occupant FROM homes_listing_relationships ORDER BY label");
}

export async function declareHomesListingRelationship(db: AppDatabase, input: HomesWorkplaceScope & {
  listingId: string; expectedVersion: number; relationshipCode: string; declaration?: string; sourceEventId: string;
}): Promise<void> {
  await db.withAdvisoryLock(`homes-mover-listing:${input.tenantId}:${input.listingId}`, async () => await db.transaction(async (tx) => {
    const listing = await tx.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE tenant_id=$1 AND id=$2 AND owner_participant_id=$3 AND status IN ('draft','review','published') FOR UPDATE", [input.tenantId, input.listingId, input.participantId]);
    if (!listing || listing.version !== input.expectedVersion) throw new Error("Review your current listing before choosing your relationship.");
    const relationship = await tx.queryOne<{ outgoing_occupant: boolean }>("SELECT outgoing_occupant FROM homes_listing_relationships WHERE code=$1", [input.relationshipCode]);
    if (!relationship) throw new Error("Choose a listing relationship.");
    if (relationship.outgoing_occupant && input.declaration !== HOMES_MOVER_DECLARATION) throw new Error("Confirm that you currently live here and are moving out.");
    if (await rewardEvent(tx, input, "relationship_declared", { listingId: input.listingId, version: input.expectedVersion, relationship: input.relationshipCode })) return;
    const locked = await tx.queryOne("SELECT id FROM homes_mover_rewards WHERE tenant_id=$1 AND listing_id=$2 AND capture_journal_id IS NOT NULL", [input.tenantId, input.listingId]);
    if (locked) throw new Error("Contact support to review a relationship after payment.");
    await tx.execute(`INSERT INTO homes_mover_declarations (tenant_id,listing_id,participant_id,relationship_code,declaration_accepted,listing_version,status,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,'declared',$7) ON CONFLICT (tenant_id,listing_id) DO UPDATE SET
      participant_id=EXCLUDED.participant_id,relationship_code=EXCLUDED.relationship_code,declaration_accepted=EXCLUDED.declaration_accepted,
      listing_version=EXCLUDED.listing_version,status='declared',verification_reference=NULL,property_identity=NULL,verified_by=NULL,verified_at=NULL,updated_at=EXCLUDED.updated_at`,
    [input.tenantId, input.listingId, input.participantId, input.relationshipCode, relationship.outgoing_occupant, listing.version, new Date().toISOString()]);
  }));
}

export async function reviewHomesMoverDeclaration(db: AppDatabase, input: {
  tenantId: string; listingId: string; matchId: string; staff: HomesRewardStaffScope;
  decision: "verify" | "reject" | "revoke"; currentOccupancyConfirmed?: boolean; sourceEventId: string; evidence: HomesRewardEvidenceReader;
}): Promise<void> {
  if (input.tenantId !== input.staff.tenantId) throw new Error("Current authorised staff access is required.");
  await db.withAdvisoryLock(`homes-mover-listing:${input.tenantId}:${input.listingId}`, async () => await db.transaction(async (tx) => {
    await requireRewardStaff(tx, input.staff, true);
    const row = await tx.queryOne<{ participant_id: string; listing_version: number; declaration_accepted: boolean; outgoing_occupant: boolean; live_version: number; seeker_participant_id: string }>(
      `SELECT d.*,r.outgoing_occupant,l.version AS live_version,m.seeker_participant_id FROM homes_mover_declarations d
       JOIN homes_listing_relationships r ON r.code=d.relationship_code JOIN homes_listings l ON l.id=d.listing_id AND l.tenant_id=d.tenant_id AND l.owner_participant_id=d.participant_id
       JOIN homes_matches m ON m.listing_id=l.id AND m.tenant_id=l.tenant_id AND m.lister_participant_id=d.participant_id
       WHERE d.tenant_id=$1 AND d.listing_id=$2 AND m.id=$3 FOR UPDATE OF d,l`, [input.tenantId, input.listingId, input.matchId]);
    if (!row) throw new Error("This mover declaration is unavailable.");
    if ([row.participant_id, row.seeker_participant_id].includes(input.staff.participantId)) throw new Error("Another operations staff member must review this handover.");
    let proof: Awaited<ReturnType<HomesRewardEvidenceReader>> | undefined;
    if (input.decision === "verify") {
      proof = await input.evidence(tx, { tenantId: input.tenantId, listingId: input.listingId, matchId: input.matchId, seekerParticipantId: row.seeker_participant_id, moverParticipantId: row.participant_id });
      if (!row.outgoing_occupant || !row.declaration_accepted || row.listing_version !== row.live_version
        || input.currentOccupancyConfirmed !== true || !proof.moverVerified || !proof.inspectionComplete || proof.inspectionDisputed || proof.duplicateParticipantSignal
        || !proof.verificationReference || !proof.propertyIdentity) {
        throw new Error("Verified current occupancy evidence is required.");
      }
    }
    const scope = { tenantId: input.tenantId, participantId: input.staff.userId, listingId: input.listingId, sourceEventId: input.sourceEventId };
    if (await rewardEvent(tx, scope, "declaration_reviewed", { decision: input.decision, currentOccupancyConfirmed: input.currentOccupancyConfirmed === true, reference: proof?.verificationReference ?? null })) return;
    await tx.execute("UPDATE homes_mover_declarations SET status=$1,verification_reference=$2,property_identity=$3,verified_by=$4,verified_at=$5,updated_at=$5 WHERE tenant_id=$6 AND listing_id=$7",
      [input.decision === "verify" ? "verified" : input.decision === "reject" ? "rejected" : "revoked", proof?.verificationReference ?? null, proof?.propertyIdentity ?? null, input.staff.userId, new Date().toISOString(), input.tenantId, input.listingId]);
  }));
}

export async function activeHomesSandboxPolicyVersion(db: AppDatabase, tenantId: string): Promise<string | null> {
  const row=await db.queryOne<{version:string}>("SELECT version FROM homes_reward_policies WHERE tenant_id=$1 AND environment='sandbox' AND active=TRUE AND effective_at<=$2 ORDER BY effective_at DESC,version DESC LIMIT 1",[tenantId,new Date().toISOString()]);
  return row?.version ?? null;
}
export async function homesMoverOfferAvailable(db:AppDatabase,input:HomesWorkplaceScope & {matchId:string;environment:string}):Promise<boolean> {
  if(!["local","test"].includes(input.environment) || !await eligibleHomesMoverListing(db,input)) return false;
  const version=await activeHomesSandboxPolicyVersion(db,input.tenantId);
  if(!version)return false;
  await homesRewardPolicy(db,input.tenantId,version);
  return true;
}
async function eligibleHomesMoverListing(db:AppDatabase,input:HomesWorkplaceScope & {matchId:string},lock=false) {
  return await db.queryOne<{id:string;owner_participant_id:string;version:number;apartment_type:string|null;area_label:string|null;property_identity:string}>(
    `SELECT l.id,l.owner_participant_id,l.version,l.apartment_type,l.area_label,d.property_identity FROM homes_matches m
     JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id AND l.version=m.listing_version AND l.owner_participant_id=m.lister_participant_id
     JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id AND s.participant_id=m.seeker_participant_id
     JOIN homes_mover_declarations d ON d.tenant_id=l.tenant_id AND d.listing_id=l.id AND d.participant_id=l.owner_participant_id AND d.listing_version=l.version AND d.status='verified'
     JOIN homes_listing_relationships r ON r.code=d.relationship_code AND r.outgoing_occupant=TRUE
     WHERE m.id=$1 AND m.tenant_id=$2 AND m.seeker_participant_id=$3 AND m.lister_participant_id<>$3 AND m.status IN ('eligible','interested','introduced')
       AND l.status='published' AND (l.expires_at IS NULL OR l.expires_at>$4) AND s.status<>'deleted' ${lock ? "FOR UPDATE OF l" : ""}`,
    [input.matchId,input.tenantId,input.participantId,new Date().toISOString()]);
}

export async function prepareHomesRewardDisclosure(db: AppDatabase, input: HomesWorkplaceScope & {
  matchId: string; policyVersion: string; sourceEventId: string; environment: "local" | "test" | "production";
}): Promise<{ rewardId: string; digest: string; disclosure: HomesMoverThankYouDisclosureV1 }> {
  if (!["local", "test"].includes(input.environment)) throw new Error("Mover thank-you production payments are not activated.");
  return await db.withAdvisoryLock(`homes-reward-match:${input.tenantId}:${input.matchId}`, async () => await db.transaction(async (tx) => {
    const listing = await eligibleHomesMoverListing(tx,input,true);
    if (!listing) throw new Error("This apartment is not eligible for a mover thank-you.");
    const policy = await homesRewardPolicy(tx, input.tenantId, input.policyVersion);
    const amount = minorUnits(policy.amount_minor_units);
    const disclosure: HomesMoverThankYouDisclosureV1 = { schemaVersion: "homes-mover-thank-you-v1", notice: HOMES_MOVER_DISCLOSURE,
      sandbox: true, policyVersion: policy.version, listingId: listing.id, listingVersion: listing.version, matchId: input.matchId,
      publicApartmentLabel: `${listing.apartment_type ?? "Apartment"}, ${publicHomesAreaLabel(listing.area_label) ?? "area not supplied"}`,
      neoAgentFeeMinorUnits: 0, thankYouMinorUnits: amount, currency: "NGN",
      recipient: "The verified person moving out", due: "Only after both people independently confirm a successful handover.",
      ifNoHandover: "If the handover does not happen, no thank-you is due. Do not pay before handover.",
      outsideTotalPackage: true, paymentAmountMinorUnits: amount,
      thirdPartyFeesNotice: "Landlords, estates, lawyers or other third parties may charge their separately disclosed fees." };
    const digest = rewardDigest({ disclosure, listingVersion: listing.version, seeker: input.participantId, mover: listing.owner_participant_id, property: listing.property_identity });
    let reward = await tx.queryOne<HomesMoverReward>("SELECT * FROM homes_mover_rewards WHERE tenant_id=$1 AND match_id=$2 AND listing_version=$3 AND policy_version=$4", [input.tenantId, input.matchId, listing.version, policy.version]);
    if (reward && reward.disclosure_digest !== digest) throw new Error("The disclosure changed. Ask support to review it before proceeding.");
    if (!reward) {
      const id = randomUUID();
      const now = new Date().toISOString();
      await tx.execute(`INSERT INTO homes_mover_rewards (id,tenant_id,listing_id,listing_version,match_id,seeker_participant_id,mover_participant_id,
        property_identity,policy_version,amount_minor_units,currency,disclosure_json,disclosure_digest,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'NGN',$11,$12,$13,$13)`,
      [id, input.tenantId, listing.id, listing.version, input.matchId, input.participantId, listing.owner_participant_id, listing.property_identity, policy.version, amount, JSON.stringify(disclosure), digest, now]);
      reward = await getHomesMoverReward(tx, input.tenantId, id);
    }
    await rewardEvent(tx, { ...input, listingId: listing.id }, "disclosure_prepared", { rewardId: reward.id, digest }, reward.id);
    return { rewardId: reward.id, digest, disclosure };
  }));
}

export async function acceptHomesRewardDisclosure(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; digest: string; accepted: true; sourceEventId: string;
}): Promise<void> {
  await withHomesRewardLock(db, input.rewardId, async (tx) => {
    const reward = await getHomesMoverReward(tx, input.tenantId, input.rewardId);
    if (reward.seeker_participant_id !== input.participantId || input.accepted !== true || input.digest !== reward.disclosure_digest) throw new Error("Review and explicitly accept this exact thank-you disclosure.");
    await validateHomesReward(tx, reward, false);
    if (await rewardEvent(tx, { ...input, listingId: reward.listing_id }, "disclosure_accepted", { digest: input.digest }, reward.id)) return;
    await tx.execute("UPDATE homes_mover_rewards SET accepted_at=COALESCE(accepted_at,$1),updated_at=$1 WHERE id=$2", [new Date().toISOString(), reward.id]);
  });
}

export async function homesRewardHandoverReview(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; evidence: HomesRewardEvidenceReader;
}): Promise<{ introductionId: string; handoverDigest: string }> {
  const reward = await getHomesMoverReward(db, input.tenantId, input.rewardId);
  requireRewardParty(reward, input.participantId);
  const context = await validateHomesReward(db, reward, true, input.evidence);
  return { introductionId: context.introductionId!, handoverDigest: handoverDigest(reward, context.introductionId!) };
}

export async function confirmHomesRewardHandover(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; handoverDigest: string; confirmed: true; sourceEventId: string; evidence: HomesRewardEvidenceReader;
}): Promise<void> {
  await withHomesRewardLock(db, input.rewardId, async (tx) => {
    const reward = await getHomesMoverReward(tx, input.tenantId, input.rewardId);
    requireRewardParty(reward, input.participantId);
    const context = await validateHomesReward(tx, reward, true, input.evidence);
    if (input.confirmed !== true || input.handoverDigest !== handoverDigest(reward, context.introductionId!)) throw new Error("Review this exact apartment handover before confirming.");
    if (await rewardEvent(tx, { ...input, listingId: reward.listing_id }, "handover_confirmed", { digest: input.handoverDigest }, reward.id)) return;
    const now = new Date().toISOString();
    const seeker = input.participantId === reward.seeker_participant_id;
    await tx.execute(`UPDATE homes_mover_rewards SET introduction_id=$1,
      seeker_confirmed_at=CASE WHEN $2 THEN COALESCE(seeker_confirmed_at,$3) ELSE seeker_confirmed_at END,
      mover_confirmed_at=CASE WHEN NOT $2 THEN COALESCE(mover_confirmed_at,$3) ELSE mover_confirmed_at END,updated_at=$3 WHERE id=$4`, [context.introductionId, seeker, now, reward.id]);
    const updated = await getHomesMoverReward(tx, input.tenantId, reward.id);
    if (updated.seeker_confirmed_at && updated.mover_confirmed_at && !updated.expires_at) {
      await tx.execute("UPDATE homes_mover_rewards SET expires_at=$1 WHERE id=$2", [new Date(Date.parse(now) + context.policy.payment_expiry_seconds * 1000).toISOString(), reward.id]);
    }
    await notifyHomesRewardUpdate(tx, updated, `handover:${input.participantId}`);
  });
}

export async function validateHomesReward(db: AppDatabase, reward: HomesMoverReward, requireHandover: boolean,
  evidence?: HomesRewardEvidenceReader): Promise<{ policy: HomesRewardPolicy; introductionId?: string }> {
  const policy = await homesRewardPolicy(db, reward.tenant_id, reward.policy_version);
  if (minorUnits(policy.amount_minor_units) !== minorUnits(reward.amount_minor_units) || reward.currency !== policy.currency) throw new Error("The accepted thank-you amount changed. Review is required.");
  if (reward.disputed || reward.payment_status === "cancelled" || reward.reversal_journal_id || (!reward.capture_journal_id && reward.expires_at && reward.expires_at <= new Date().toISOString())) throw new Error("This thank-you needs support review or has expired.");
  const row = await db.queryOne<{ listing_status: string; listing_version: number; owner_participant_id: string; match_listing_version: number; match_status: string; seeker: string; mover: string; declaration_status: string; declaration_version: number; property_identity: string | null; introduction_id: string | null; consent_count: number | string; duplicate_count: number | string }>(
    `SELECT l.status AS listing_status,l.version AS listing_version,l.owner_participant_id,m.listing_version AS match_listing_version,m.status AS match_status,
      m.seeker_participant_id AS seeker,m.lister_participant_id AS mover,d.status AS declaration_status,d.listing_version AS declaration_version,d.property_identity,i.id AS introduction_id,
      (SELECT COUNT(DISTINCT c.party) FROM homes_introduction_consents c WHERE c.tenant_id=m.tenant_id AND c.match_id=m.id AND c.status='consented' AND c.match_digest=m.eligibility_digest
        AND ((c.party='seeker' AND c.participant_id=m.seeker_participant_id) OR (c.party='lister' AND c.participant_id=m.lister_participant_id))) AS consent_count,
      (SELECT COUNT(*) FROM homes_listings ol LEFT JOIN homes_mover_declarations other ON other.listing_id=ol.id AND other.tenant_id=ol.tenant_id
       WHERE ol.tenant_id=d.tenant_id AND ol.id<>l.id AND ol.status='published'
       AND (other.property_identity=d.property_identity OR (ol.latitude=l.latitude AND ol.longitude=l.longitude AND lower(ol.apartment_type)=lower(l.apartment_type)))) AS duplicate_count
      FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id
      JOIN homes_search_subscriptions sub ON sub.id=m.subscription_id AND sub.tenant_id=m.tenant_id AND sub.participant_id=m.seeker_participant_id AND sub.status<>'deleted'
      JOIN homes_mover_declarations d ON d.listing_id=l.id AND d.tenant_id=l.tenant_id AND d.participant_id=l.owner_participant_id
      JOIN homes_listing_relationships r ON r.code=d.relationship_code AND r.outgoing_occupant=TRUE
      JOIN homes_participants s ON s.id=m.seeker_participant_id AND s.tenant_id=m.tenant_id AND s.canonical_phone NOT LIKE 'deleted:%'
      JOIN homes_participants o ON o.id=m.lister_participant_id AND o.tenant_id=m.tenant_id AND o.canonical_phone NOT LIKE 'deleted:%' AND o.canonical_phone<>s.canonical_phone
      LEFT JOIN homes_introductions i ON i.match_id=m.id AND i.tenant_id=m.tenant_id AND i.listing_id=l.id AND i.seeker_participant_id=s.id AND i.lister_participant_id=o.id
      WHERE m.id=$1 AND m.tenant_id=$2 AND l.id=$3 AND (l.expires_at IS NULL OR l.expires_at>$4)`, [reward.match_id, reward.tenant_id, reward.listing_id, new Date().toISOString()]);
  if (!row || row.listing_status !== "published" || row.listing_version !== reward.listing_version || row.match_listing_version !== reward.listing_version
    || !["eligible", "interested", "introduced"].includes(row.match_status) || row.seeker !== reward.seeker_participant_id || row.mover !== reward.mover_participant_id
    || row.owner_participant_id !== reward.mover_participant_id || row.declaration_status !== "verified" || row.declaration_version !== reward.listing_version
    || row.property_identity !== reward.property_identity || Number(row.duplicate_count) > 0) throw new Error("This thank-you is under review. Do not pay yet.");
  if (requireHandover) {
    if (!reward.accepted_at || !row.introduction_id || Number(row.consent_count) !== 2 || row.match_status !== "introduced"
      || (reward.introduction_id && reward.introduction_id !== row.introduction_id) || !evidence) throw new Error("Complete the verified inspection and mutual introduction before confirming handover.");
    const proof = await evidence(db, { tenantId: reward.tenant_id, listingId: reward.listing_id, matchId: reward.match_id, seekerParticipantId: reward.seeker_participant_id, moverParticipantId: reward.mover_participant_id });
    if (!proof.seekerVerified || !proof.moverVerified || !proof.outgoingOccupancyVerified || !proof.inspectionComplete || proof.inspectionDisputed || proof.introductionDisputed || proof.duplicateParticipantSignal
      || proof.propertyIdentity !== reward.property_identity || !proof.verificationReference) throw new Error("This handover needs review before a thank-you can be paid.");
  }
  return { policy, ...(row.introduction_id ? { introductionId: row.introduction_id } : {}) };
}

export async function homesRewardPolicy(db: AppDatabase, tenantId: string, version: string): Promise<HomesRewardPolicy> {
  const policy = await db.queryOne<HomesRewardPolicy>("SELECT * FROM homes_reward_policies WHERE tenant_id=$1 AND version=$2", [tenantId, version]);
  if (!policy || !policy.active || policy.environment !== "sandbox" || policy.production_activated || policy.effective_at > new Date().toISOString()
    || policy.settlement_policy_version !== "homes-mover-held-ngn-v1") throw new Error("No approved sandbox thank-you policy is available. Production payments are disabled.");
  minorUnits(policy.amount_minor_units);
  return policy;
}

export async function getHomesMoverReward(db: AppDatabase, tenantId: string, rewardId: string): Promise<HomesMoverReward> {
  const reward = await db.queryOne<HomesMoverReward>("SELECT * FROM homes_mover_rewards WHERE tenant_id=$1 AND id=$2", [tenantId, rewardId]);
  if (!reward) throw new Error("This thank-you is unavailable.");
  return reward;
}

export async function reportHomesRewardProblem(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; disclosureDigest: string; confirmed: true; sourceEventId: string; cancelBeforeHandover?: boolean;
}): Promise<void> {
  await withHomesRewardLock(db, input.rewardId, async (tx) => {
    const reward = await getHomesMoverReward(tx, input.tenantId, input.rewardId);
    requireRewardParty(reward, input.participantId);
    if (input.confirmed !== true || input.disclosureDigest !== reward.disclosure_digest) throw new Error("Review this exact thank-you before reporting a problem.");
    if (await rewardEvent(tx, { ...input, listingId: reward.listing_id }, "handover_problem_reported", { digest: input.disclosureDigest, cancel: input.cancelBeforeHandover === true }, reward.id)) return;
    if (reward.reversal_journal_id) return;
    const cancellable = input.cancelBeforeHandover === true && !reward.capture_journal_id && ["not_due", "failed"].includes(reward.payment_status);
    await tx.execute("UPDATE homes_mover_rewards SET disputed=TRUE,payment_status=$1,payout_status='review',updated_at=$2 WHERE id=$3",
      [cancellable ? "cancelled" : "review", new Date().toISOString(), reward.id]);
    await notifyHomesRewardUpdate(tx, reward, `problem:${input.sourceEventId}`);
  });
}

/** Reuse the private connection inbox. Lock screens carry no amount or review reason. */
export async function notifyHomesRewardUpdate(db: AppDatabase, reward: HomesMoverReward, eventId: string): Promise<void> {
  for (const participantId of [reward.seeker_participant_id, reward.mover_participant_id]) {
    await enqueueHomesDeviceNotification(db, { tenantId: reward.tenant_id, participantId, kind: "connection_update",
      targetType: reward.introduction_id ? "introduction" : "match", targetId: reward.introduction_id ?? reward.match_id,
      idempotencyKey: `homes-mover:${reward.id}:${eventId}:${participantId}` });
  }
}

export function requireRewardParty(reward: HomesMoverReward, participantId: string): void {
  if (![reward.seeker_participant_id, reward.mover_participant_id].includes(participantId)) throw new Error("This thank-you is unavailable for your account.");
}
export async function requireRewardStaff(db: AppDatabase, staff: HomesRewardStaffScope, operationsOnly: boolean): Promise<void> {
  const row = await db.queryOne<{ canonical_phone: string }>(`SELECT p.canonical_phone FROM homes_mobile_sessions s
    JOIN homes_participants p ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
    WHERE s.id=$1 AND s.tenant_id=$2 AND s.participant_id=$3 AND s.revoked_at IS NULL AND s.expires_at>$4`,
    [staff.sessionId, staff.tenantId, staff.participantId, new Date().toISOString()]);
  const user = row ? await getUser(db, staff.userId) : null;
  const allowed = operationsOnly ? ["ops_admin", "super_admin"] : ["support_admin", "ops_admin", "super_admin"];
  if (!row || user?.phoneNumber !== row.canonical_phone || !user.roles.some((role) => allowed.includes(role))) throw new Error("Current authorised staff access is required.");
}
export async function withHomesRewardLock<T>(db: AppDatabase, rewardId: string, action: (tx: AppDatabase) => Promise<T>): Promise<T> {
  return await db.withAdvisoryLock(`homes-reward:${rewardId}`, async () => await db.transaction(action));
}
export function minorUnits(value: unknown): number {
  if (value === null || value === undefined || (typeof value !== "number" && typeof value !== "string")) throw new Error("A fixed thank-you amount is required.");
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("A positive integer amount in minor units is required.");
  return amount;
}
export function rewardDigest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function handoverDigest(reward: HomesMoverReward, introductionId: string): string {
  return rewardDigest({ rewardId: reward.id, disclosureDigest: reward.disclosure_digest, listingId: reward.listing_id, matchId: reward.match_id,
    introductionId, seeker: reward.seeker_participant_id, mover: reward.mover_participant_id, policyVersion: reward.policy_version, amount: minorUnits(reward.amount_minor_units) });
}
async function rewardEvent(db: AppDatabase, scope: HomesWorkplaceScope & { listingId: string; sourceEventId: string }, eventType: string, payload: unknown, rewardId?: string): Promise<boolean> {
  if (!scope.sourceEventId?.trim()) throw new Error("A stable request identifier is required.");
  const digest = rewardDigest({ actor: scope.participantId, listing: scope.listingId, rewardId: rewardId ?? null, payload });
  const prior = await db.queryOne<{ payload_digest: string }>("SELECT payload_digest FROM homes_reward_events WHERE tenant_id=$1 AND event_type=$2 AND source_event_id=$3", [scope.tenantId, eventType, scope.sourceEventId]);
  if (prior) {
    if (prior.payload_digest !== digest) throw new Error("This request identifier was already used for a different action.");
    return true;
  }
  await db.execute("INSERT INTO homes_reward_events (id,tenant_id,reward_id,listing_id,actor_id,event_type,source_event_id,payload_digest,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [randomUUID(), scope.tenantId, rewardId ?? null, scope.listingId, scope.participantId, eventType, scope.sourceEventId, digest, new Date().toISOString()]);
  return false;
}
