import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { homesRewardEvidenceFromRecords } from "../src/homes/homes-mover-evidence";
import { prepareHomesRewardDisclosure, reportHomesRewardProblem } from "../src/homes/homes-mover-rewards";
import { sandboxPolicyVersion } from "./homes-distance-mover-fixture";
import { distanceMoverFixture, seedHomesRewardInspection } from "./homes-distance-mover-fixture";

test("canonical phone proof survives sign-out; identity revocation, duplicates and disputed inspections are held", async () => {
  const f = await distanceMoverFixture();
  const now = new Date().toISOString();
  const future = new Date(Date.now()+86400000).toISOString();
  const input={tenantId:f.tenantId,listingId:f.listingId,matchId:f.matchId,seekerParticipantId:f.seeker.participantId,moverParticipantId:f.mover.participantId};
  try {
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).inspectionComplete,false);
    for(const participantId of [f.seeker.participantId,f.mover.participantId]) {
      const person=await f.db.queryOne<{canonical_phone:string}>("SELECT canonical_phone FROM homes_participants WHERE id=$1",[participantId]);
      const sessionId=randomUUID();
      await f.db.execute("INSERT INTO homes_mobile_sessions (id,tenant_id,route_id,participant_id,canonical_phone,token_hash,platform,expires_at,created_at,last_seen_at) VALUES ($1,$2,'fixture-homes',$3,$4,$1,'native',$5,$6,$6)",[sessionId,f.tenantId,participantId,person!.canonical_phone,future,now]);
      await f.db.execute("INSERT INTO homes_mobile_auth_challenges (id,tenant_id,route_id,canonical_phone,mode,code_hash,attempts,expires_at,consumed_at,created_at) VALUES ($1,$2,'fixture-homes',$3,'whatsapp_code',$1,0,$4,$5,$5)",[randomUUID(),f.tenantId,person!.canonical_phone,future,now]);
    }
    const {reviewId,requestId}=await seedHomesRewardInspection(f);
    await f.introduce();
    const disclosure=await prepareHomesRewardDisclosure(f.db,{...f.seeker,matchId:f.matchId,policyVersion:sandboxPolicyVersion,environment:"test",sourceEventId:"dispute-review"});
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).introductionDisputed,false);
    await reportHomesRewardProblem(f.db,{...f.mover,rewardId:disclosure.rewardId,disclosureDigest:disclosure.digest,confirmed:true,sourceEventId:"introduction-dispute"});
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).introductionDisputed,true);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,{...input,matchId:randomUUID()})).introductionDisputed,false);
    let proof=await homesRewardEvidenceFromRecords(f.db,input);
    assert.equal(proof.seekerVerified,true);assert.equal(proof.moverVerified,true);assert.equal(proof.inspectionComplete,true);
    assert.equal(proof.verificationReference,reviewId);
    assert.equal(proof.duplicateParticipantSignal,false);
    for(const participantId of [f.seeker.participantId,f.mover.participantId]) await f.db.execute(
      "INSERT INTO homes_identity_checks (id,tenant_id,participant_id,level,status,method,evidence_reference,created_at,updated_at) VALUES ($1,$2,$3,'document_reviewed','verified','fixture-document','same-fictional-person',$4,$4)",
      [randomUUID(),f.tenantId,participantId,now]);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).duplicateParticipantSignal,true);
    await f.db.execute("UPDATE homes_identity_checks SET evidence_reference='different-fictional-person' WHERE participant_id=$1",[f.mover.participantId]);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).duplicateParticipantSignal,false);
    assert.equal(proof.outgoingOccupancyVerified,false);
    await f.db.execute("UPDATE homes_mover_declarations SET status='verified',verification_reference=$1,property_identity=$2 WHERE listing_id=$3",[reviewId,proof.propertyIdentity,f.listingId]);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).outgoingOccupancyVerified,true);
    await f.db.execute("UPDATE homes_mobile_sessions SET revoked_at=$1 WHERE participant_id=$2",[now,f.mover.participantId]);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).moverVerified,true,"signing out revokes a device session, not the person's phone verification");
    await f.db.execute("UPDATE homes_identity_checks SET status='revoked' WHERE participant_id=$1",[f.mover.participantId]);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,input)).moverVerified,false);
    await f.db.execute("UPDATE homes_inspection_requests SET status='disputed' WHERE id=$1",[requestId]);
    proof=await homesRewardEvidenceFromRecords(f.db,input);
    assert.equal(proof.inspectionComplete,false);assert.equal(proof.inspectionDisputed,true);
    assert.equal((await homesRewardEvidenceFromRecords(f.db,{...input,tenantId:"another-tenant"})).inspectionComplete,false);
  } finally {await f.db.close();}
});
