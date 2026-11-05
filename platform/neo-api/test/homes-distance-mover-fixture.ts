import { randomUUID } from "node:crypto";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { HOMES_MOVER_DECLARATION, declareHomesListingRelationship, rewardDigest, type HomesRewardEvidenceReader } from "../src/homes/homes-mover-rewards";

// Fictional records and a test-only ₦1,000 amount. Never a production price.
export const sandboxAmountMinorUnits = 100_000;
export const sandboxPolicyVersion = "homes-mover-sandbox-fixture-v1";
export const fixtureEvidence: HomesRewardEvidenceReader = async (_db, input) => ({ seekerVerified: true, moverVerified: true,
  outgoingOccupancyVerified: true, inspectionComplete: true, inspectionDisputed: false, introductionDisputed: false,
  duplicateParticipantSignal: false,
  verificationReference: `fixture-inspection:${input.listingId}`, propertyIdentity: `fixture-apartment:${input.listingId}` });

export async function distanceMoverFixture(existing?: AppDatabase, moverParticipantId?: string) {
  const db = existing ?? openTestDatabase();
  await runMigrations(db);
  const tenantId = "neo-homes";
  const seekerId = randomUUID();
  const moverId = moverParticipantId ?? randomUUID();
  const outsiderId = randomUUID();
  const listingId = randomUUID();
  const searchId = randomUUID();
  const matchId = randomUUID();
  const now = new Date().toISOString();
  for (const id of [seekerId, moverId, outsiderId]) await db.execute(
    "INSERT INTO homes_participants (id,tenant_id,canonical_phone,source_channel,created_at,updated_at) VALUES ($1,$2,$3,'whatsapp',$4,$4) ON CONFLICT DO NOTHING",
    [id, tenantId, `fixture:${id}`, now]);
  await db.execute(`INSERT INTO homes_listings (id,tenant_id,owner_participant_id,conversation_identity,source_route_id,source_event_id,status,
    apartment_type,rent_minor_units,currency,rent_period,rent_periods_due_upfront,fees_confirmed,availability_date,latitude,longitude,location_source,location_provenance_event_id,area_label,version,published_at,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'fixture-homes',$1,'published','1 bedroom flat',200000000,'NGN','annual',1,TRUE,'2026-11-01',9.0676,7.4210,'whatsapp_pinned_location',$1,'Jabi near FMC, Abuja',1,$5,$5,$5)`,
  [listingId, tenantId, moverId, `fixture:${moverId}`, now]);
  await db.execute(`INSERT INTO homes_search_subscriptions (id,tenant_id,participant_id,conversation_identity,source_route_id,source_event_id,status,apartment_type,area_label,version,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'fixture-homes',$1,'active','1 bedroom flat','Jabi, Abuja',1,$5,$5)`, [searchId, tenantId, seekerId, `fixture:${seekerId}`, now]);
  await db.execute(`INSERT INTO homes_matches (id,tenant_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,lister_participant_id,status,eligibility_digest,reason_json,annual_total_minor_units,created_at,updated_at)
    VALUES ($1,$2,$3,1,$4,1,$5,$6,'eligible',$7,'["area"]',200000000,$8,$8)`, [matchId, tenantId, listingId, searchId, seekerId, moverId, "a".repeat(64), now]);
  await db.execute(`INSERT INTO homes_reward_policies (version,tenant_id,environment,amount_minor_units,currency,effective_at,eligibility_milestone,
    max_rewards_per_person,max_rewards_per_property,cooling_seconds,payment_expiry_seconds,fraud_review_rules,cancellation_rule,reversal_rule,dispute_rule,payout_eligibility_rule,settlement_policy_version,active)
    VALUES ($1,$2,'sandbox',$3,'NGN','2026-01-01T00:00:00.000Z','mutual_verified_handover',1,1,0,86400,
    'hold_duplicates_and_revocations','no_handover_no_payment','reverse_original_allocation','hold_until_review','settled_net_and_existing_gates','homes-mover-held-ngn-v1',TRUE) ON CONFLICT DO NOTHING`, [sandboxPolicyVersion, tenantId, sandboxAmountMinorUnits]);
  const seeker = { tenantId, participantId: seekerId };
  const mover = { tenantId, participantId: moverId };
  await declareHomesListingRelationship(db, { ...mover, listingId, expectedVersion: 1, relationshipCode: "outgoing_occupant", declaration: HOMES_MOVER_DECLARATION, sourceEventId: `declaration:${listingId}` });
  // This fixture substitutes for the unmerged inspection/operations boundary. It is not app evidence.
  await db.execute("UPDATE homes_mover_declarations SET status='verified',verification_reference=$1,property_identity=$2,verified_by='fixture-operations',verified_at=$3 WHERE listing_id=$4", [`fixture-inspection:${listingId}`, `fixture-apartment:${listingId}`, now, listingId]);
  async function introduce() {
    const interestId = randomUUID();
    const introductionId = randomUUID();
    await db.execute(`INSERT INTO homes_interests (id,tenant_id,match_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,status,review_digest,expressed_at,created_at,updated_at)
      VALUES ($1,$2,$3,$4,1,$5,1,$6,'expressed',$7,$8,$8,$8)`, [interestId, tenantId, matchId, listingId, searchId, seekerId, "a".repeat(64), now]);
    for (const [party, id] of [["seeker", seekerId], ["lister", moverId]]) await db.execute(`INSERT INTO homes_introduction_consents
      (id,tenant_id,match_id,interest_id,participant_id,party,status,match_digest,consented_at,source_event_id,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,'consented',$7,$8,$1,$8,$8)`, [randomUUID(), tenantId, matchId, interestId, id, party, "a".repeat(64), now]);
    await db.execute(`INSERT INTO homes_introductions (id,tenant_id,match_id,interest_id,listing_id,subscription_id,seeker_participant_id,lister_participant_id,status,introduction_digest,introduced_at,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'introduced',$9,$10,$10)`, [introductionId, tenantId, matchId, interestId, listingId, searchId, seekerId, moverId, rewardDigest({matchId,introductionId}), now]);
    await db.execute("UPDATE homes_matches SET status='introduced' WHERE id=$1", [matchId]);
    return introductionId;
  }
  return { db, tenantId, seeker, mover, outsiderId, listingId, matchId, searchId, introduce };
}

/** Canonical synthetic inspection prerequisite, never evidence of a visible inspection journey. */
export async function seedHomesRewardInspection(f: Awaited<ReturnType<typeof distanceMoverFixture>>) {
  const now=new Date().toISOString(),future=new Date(Date.now()+86400000).toISOString(),end=new Date(Date.now()+3600000).toISOString();
  const agentId=randomUUID(),slotId=randomUUID(),requestId=randomUUID(),bookingId=randomUUID(),reportId=randomUUID(),reviewId=randomUUID();
    await f.db.execute(`INSERT INTO homes_inspection_agents (id,tenant_id,participant_id,display_name,status,city,service_area,services,
      inspection_fee_minor_units,currency,fee_cadence,cancellation_window_hours,scope_summary,approval_reference,approved_at,approval_expires_at,created_at,updated_at)
      VALUES ($1,$2,$3,'Fictional inspector','active','Abuja','Abuja','["listing_inspection"]',0,'NGN','per_inspection',0,'Fictional inspection','fixture-approval',$4,$5,$4,$4)`,[agentId,f.tenantId,f.outsiderId,now,future]);
    await f.db.execute("INSERT INTO homes_inspection_agent_slots (id,tenant_id,agent_id,starts_at,ends_at,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'booked',$4,$4)",[slotId,f.tenantId,agentId,now,end]);
    await f.db.execute("INSERT INTO homes_inspection_requests (id,listing_version,tenant_id,listing_id,requester_participant_id,agent_id,status,scope,source_event_id,created_at,updated_at) VALUES ($1,1,$2,$3,$4,$5,'completed','Fictional inspection',$1,$6,$6)",[requestId,f.tenantId,f.listingId,f.seeker.participantId,agentId,now]);
    await f.db.execute(`INSERT INTO homes_inspection_bookings (id,tenant_id,request_id,agent_id,slot_id,listing_id,requester_participant_id,status,starts_at,ends_at,fee_minor_units,currency,cancellation_window_hours,scope,confirmed_at,listing_version,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'completed',$8,$9,0,'NGN',0,'Fictional inspection',$8,1,$8,$8)`,[bookingId,f.tenantId,requestId,agentId,slotId,f.listingId,f.seeker.participantId,now,end]);
    await f.db.execute("INSERT INTO homes_inspection_reports (id,tenant_id,request_id,booking_id,listing_id,agent_participant_id,status,summary,findings,checklist_json,submitted_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,'submitted','Fictional report','Fictional checked findings','{}',$7,$7,$7)",[reportId,f.tenantId,requestId,bookingId,f.listingId,f.outsiderId,now]);
    await f.db.execute("INSERT INTO homes_verification_reviews (id,tenant_id,listing_id,inspection_report_id,status,evidence_version,reviewed_by_staff_id,valid_from,expires_at,created_at,updated_at) VALUES ($1,$2,$3,$4,'verified',1,'fixture-operations',$5,$6,$5,$5)",[reviewId,f.tenantId,f.listingId,reportId,now,future]);
  return {reviewId,requestId};
}
