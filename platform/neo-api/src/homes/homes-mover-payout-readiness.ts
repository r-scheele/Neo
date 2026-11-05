import type { RuntimeEnv } from "../shared/env";
import { assertFinancialReconciliationClear } from "../shared/finance/reconciliation";
import { homesRewardEvidenceFromRecords } from "./homes-mover-evidence";
import { getHomesMoverReward } from "./homes-mover-rewards";
import type { HomesRewardPayoutEvidenceReader } from "./homes-mover-payments";

/** Commerce recipients are merchant/creator owned. A Homes participant cannot borrow either identity. */
export function createHomesMoverPayoutReadiness(env: RuntimeEnv): HomesRewardPayoutEvidenceReader {
  return async (db,input) => {
    const reward=await getHomesMoverReward(db,input.tenantId,input.rewardId);
    if(reward.mover_participant_id!==input.participantId)throw new Error("Only the outgoing occupant can see payout readiness.");
    const evidence=await homesRewardEvidenceFromRecords(db,{tenantId:reward.tenant_id,listingId:reward.listing_id,matchId:reward.match_id,
      seekerParticipantId:reward.seeker_participant_id,moverParticipantId:reward.mover_participant_id});
    const blockers:string[]=[];
    if(!evidence.moverVerified || !evidence.outgoingOccupancyVerified)blockers.push("verified_identity_required");
    if(!env.CLOSED_BETA_REAL_MONEY_ENABLED && !env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED)blockers.push("payout_mode_disabled");
    if(!env.PAYOUT_TRANSFERS_ENABLED)blockers.push("payout_transfers_disabled");
    try { await assertFinancialReconciliationClear(db,"NGN"); } catch { blockers.push("reconciliation_divergence"); }
    // No matching Homes recipient contract exists in the existing rails, so none of its commerce evidence can clear these holds.
    blockers.push("homes_recipient_contract_required","registered_business_required","verified_recipient_required",
      "settled_funds_required","funded_balance_required","operations_review_required","reconciliation_required","certification_required");
    return {blockers};
  };
}
