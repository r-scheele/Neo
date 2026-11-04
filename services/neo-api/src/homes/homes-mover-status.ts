import type { AppDatabase } from "../shared/db";
import type { HomesWorkplaceScope } from "./homes-workplaces";
import {
  getHomesMoverReward, homesRewardDisclosureForDisplay, minorUnits, requireRewardParty, requireRewardStaff, validateHomesReward,
  type HomesMoverThankYouDisclosureV1, type HomesRewardEvidenceReader, type HomesRewardStaffScope,
} from "./homes-mover-rewards";

export type HomesMoverState = "not_eligible" | "potential_thank_you" | "waiting_for_successful_handover"
  | "waiting_for_seeker_confirmation" | "waiting_for_payment" | "under_review" | "earned" | "payout_scheduled" | "paid" | "rejected_or_reversed";
export type HomesSeekerThankYouState = "not_due_yet" | "ready_to_pay" | "secure_payment_pending"
  | "payment_confirmed" | "payment_failed" | "disputed" | "refunded";
export type HomesMoverThankYouStatusV1 = {
  schemaVersion: "homes-mover-thank-you-status-v1";
  rewardId: string; listingId: string; matchId: string; viewer: "seeker" | "outgoing_occupant";
  disclosure: HomesMoverThankYouDisclosureV1; disclosureDigest: string; accepted: boolean;
  seekerConfirmedHandover: boolean; outgoingOccupantConfirmedHandover: boolean;
  seekerState: HomesSeekerThankYouState; moverState: HomesMoverState;
  explanation: string; canPay: boolean; canConfirmHandover: boolean; paymentAmountMinorUnits: number;
  outsideTotalPackage: true; productionPaymentEnabled: false; productionPayoutEnabled: false;
};

export async function homesMoverThankYouStatus(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; evidence: HomesRewardEvidenceReader;
}): Promise<HomesMoverThankYouStatusV1> {
  const reward = await getHomesMoverReward(db, input.tenantId, input.rewardId);
  requireRewardParty(reward, input.participantId);
  let current = true;
  try { await validateHomesReward(db, reward, false); } catch { current = false; }
  let handoverAllowed = false;
  try { await validateHomesReward(db, reward, true, input.evidence); handoverAllowed = true; } catch { /* The projection explains the review state without exposing fraud signals. */ }
  const both = !!reward.seeker_confirmed_at && !!reward.mover_confirmed_at;
  let seekerState: HomesSeekerThankYouState = "not_due_yet";
  let moverState: HomesMoverState = reward.accepted_at ? "waiting_for_successful_handover" : "potential_thank_you";
  let explanation = "The thank-you is not due until both people independently confirm a successful handover.";
  if (reward.mover_confirmed_at && !reward.seeker_confirmed_at) moverState = "waiting_for_seeker_confirmation";
  if (both && current && handoverAllowed) { seekerState = "ready_to_pay"; moverState = "waiting_for_payment"; explanation = "Both people confirmed the handover. The seeker can now pay the separate thank-you."; }
  if (reward.payment_status === "pending" || reward.payment_status === "initializing") {
    seekerState = "secure_payment_pending"; explanation = "Secure payment is pending. Provider acceptance does not confirm payment.";
  }
  if (reward.payment_status === "failed") { seekerState = "payment_failed"; explanation = "The provider reported payment failure. Review the current handover before retrying."; }
  if (reward.payment_status === "confirmed" && current && handoverAllowed) {
    seekerState = "payment_confirmed"; moverState = "earned"; explanation = "The provider confirmed the thank-you payment. Payout still needs its eligibility checks.";
    if (reward.payout_status === "scheduled") moverState = "payout_scheduled";
    if (reward.payout_status === "paid" && reward.payout_journal_id) moverState = "paid";
  }
  if (!current || reward.payment_status === "review" || reward.disputed || (reward.capture_journal_id && !handoverAllowed)) {
    moverState = "under_review"; seekerState = "disputed"; explanation = "This thank-you needs review. Do not make another payment while support checks it.";
  }
  if (reward.payment_status === "refunded") {
    moverState = "rejected_or_reversed"; seekerState = "refunded"; explanation = "The payment was reversed. The original reward allocation was reversed.";
  }
  if (reward.payment_status === "cancelled") { moverState = "rejected_or_reversed"; seekerState = "not_due_yet"; explanation = "This thank-you was cancelled. No new payment is due."; }
  const seeker = reward.seeker_participant_id === input.participantId;
  return { schemaVersion: "homes-mover-thank-you-status-v1", rewardId: reward.id, listingId: reward.listing_id, matchId: reward.match_id,
    viewer: seeker ? "seeker" : "outgoing_occupant", disclosure: homesRewardDisclosureForDisplay(reward.disclosure_json),
    disclosureDigest: reward.disclosure_digest, accepted: !!reward.accepted_at, seekerConfirmedHandover: !!reward.seeker_confirmed_at,
    outgoingOccupantConfirmedHandover: !!reward.mover_confirmed_at, seekerState, moverState, explanation,
    canPay: seeker && both && current && handoverAllowed && ["not_due", "failed"].includes(reward.payment_status),
    canConfirmHandover: handoverAllowed && (seeker ? !reward.seeker_confirmed_at : !reward.mover_confirmed_at),
    paymentAmountMinorUnits: minorUnits(reward.amount_minor_units), outsideTotalPackage: true,
    productionPaymentEnabled: false, productionPayoutEnabled: false };
}

export async function homesMoverListingEligibility(db: AppDatabase, scope: HomesWorkplaceScope & { listingId: string }) {
  const row = await db.queryOne<{ version: number; relationship_code: string | null; outgoing_occupant: boolean | null; status: string | null; declaration_accepted: boolean | null }>(
    `SELECT l.version,d.relationship_code,r.outgoing_occupant,d.status,d.declaration_accepted FROM homes_listings l
     LEFT JOIN homes_mover_declarations d ON d.listing_id=l.id AND d.tenant_id=l.tenant_id AND d.participant_id=l.owner_participant_id
     LEFT JOIN homes_listing_relationships r ON r.code=d.relationship_code
     WHERE l.id=$1 AND l.tenant_id=$2 AND l.owner_participant_id=$3`, [scope.listingId, scope.tenantId, scope.participantId]);
  if (!row) throw new Error("This listing is unavailable for your account.");
  const state: HomesMoverState = row.status === "rejected" || row.status === "revoked" ? "rejected_or_reversed"
    : row.outgoing_occupant && row.declaration_accepted ? "potential_thank_you" : "not_eligible";
  return { schemaVersion: "homes-mover-eligibility-v1" as const, listingId: scope.listingId, listingVersion: row.version, relationshipCode: row.relationship_code, state,
    verified: row.status === "verified", explanation: state === "not_eligible" ? "Only the verified person currently living here and moving out is eligible for a thank-you."
      : state === "rejected_or_reversed" ? "This listing is not currently approved for a thank-you. Contact support if it needs another review."
        : "This is a potential thank-you. Nothing is earned before successful handover, separate confirmations and provider-confirmed payment." };
}

export async function homesRewardOperationsQueue(db: AppDatabase, input: { tenantId: string; staff: HomesRewardStaffScope }) {
  if (input.tenantId !== input.staff.tenantId) throw new Error("Current authorised staff access is required.");
  await requireRewardStaff(db, input.staff, false);
  return await db.query<{ reward_id: string; listing_id: string; payment_status: string; payout_status: string }>(
    `SELECT id AS reward_id,listing_id,payment_status,payout_status FROM homes_mover_rewards
     WHERE tenant_id=$1 AND (disputed=TRUE OR payment_status IN ('pending','confirmed','review') OR payout_status='review')
     ORDER BY CASE WHEN disputed=TRUE OR payment_status='review' OR payout_status='review' THEN 0
       WHEN payment_status='pending' THEN 1 ELSE 2 END,updated_at DESC,id LIMIT 100`, [input.tenantId]);
}

export async function homesMoverDeclarationsQueue(db: AppDatabase, input: { tenantId: string; staff: HomesRewardStaffScope }) {
  if (input.tenantId !== input.staff.tenantId) throw new Error("Current authorised staff access is required.");
  await requireRewardStaff(db, input.staff, false);
  return await db.query<{ listing_id: string; match_id: string; apartment_type: string | null; area_label: string | null; status: string }>(
    `SELECT d.listing_id,m.id AS match_id,l.apartment_type,l.area_label,d.status FROM homes_mover_declarations d
     JOIN homes_listings l ON l.id=d.listing_id AND l.tenant_id=d.tenant_id AND l.owner_participant_id=d.participant_id AND l.version=d.listing_version
     JOIN homes_listing_relationships r ON r.code=d.relationship_code AND r.outgoing_occupant=TRUE
     JOIN homes_matches m ON m.listing_id=l.id AND m.tenant_id=l.tenant_id AND m.listing_version=l.version AND m.status IN ('eligible','interested','introduced')
     WHERE d.tenant_id=$1 AND d.status IN ('declared','verified') AND l.status='published'
     ORDER BY CASE WHEN d.status='declared' THEN 0 ELSE 1 END,d.updated_at DESC,d.listing_id,m.id LIMIT 100`, [input.tenantId]);
}

export async function homesRewardLedgerForOperations(db: AppDatabase, input: { tenantId: string; staff: HomesRewardStaffScope; rewardId: string }) {
  if (input.tenantId !== input.staff.tenantId) throw new Error("Current authorised staff access is required.");
  await requireRewardStaff(db, input.staff, true);
  const reward = await getHomesMoverReward(db, input.tenantId, input.rewardId);
  const transactions = await db.query<{ id: string; transaction_type: string; policy_version: string; debit_total: number | string; credit_total: number | string; reversal_of_transaction_id: string | null }>(
    "SELECT id,transaction_type,policy_version,debit_total,credit_total,reversal_of_transaction_id FROM financial_journal_transactions WHERE source_id=$1 AND source_type IN ('homes_mover_reward','homes_mover_refund') ORDER BY created_at,id", [reward.id]);
  return { rewardId: reward.id, paymentStatus: reward.payment_status, payoutStatus: reward.payout_status,
    acceptedMinorUnits: minorUnits(reward.amount_minor_units), capturedMinorUnits: Number(reward.captured_minor_units ?? 0), currency: reward.currency,
    transactions: transactions.map((entry) => ({ ...entry, debit_total: Number(entry.debit_total), credit_total: Number(entry.credit_total) })),
    balanced: transactions.every((entry) => Number(entry.debit_total) === Number(entry.credit_total)), productionPayoutEnabled: false as const };
}
