import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { getJournalTransaction, postJournalTransaction, reverseJournalTransaction } from "../shared/finance/ledger";
import { createPaystackPaymentProvider, type PaymentProvider, type PaymentProviderEvent } from "../shared/payments";
import { getInboxEvent, receiveInboxEvent } from "../shared/durable-queue";
import type { HomesWorkplaceScope } from "./homes-workplaces";
import {
  getHomesMoverReward, minorUnits, notifyHomesRewardUpdate, validateHomesReward,
  type HomesMoverReward, type HomesRewardPolicy, type HomesRewardEvidenceReader,
} from "./homes-mover-rewards";

const sandboxProviders = new WeakSet<PaymentProvider>();
type HomesRewardPaymentReceipt = { schemaVersion: "homes-mover-payment-receipt-v1"; rewardId: string; event: PaymentProviderEvent };

/** Read-only readiness boundary. Missing ownership contracts must remain explicit holds. */
export type HomesRewardPayoutEvidenceReader = (db: AppDatabase, input: {
  tenantId: string; participantId: string; rewardId: string;
}) => Promise<{ blockers: string[] }>;

/** Reuses the hosted Paystack adapter while refusing live keys before any request. */
export function createHomesRewardSandboxPaymentProvider(input: { secretKey: string; baseUrl?: string }): PaymentProvider {
  if (!input.secretKey.startsWith("sk_test_")) throw new Error("A Paystack test key is required. Live mover payments are disabled.");
  const provider = createPaystackPaymentProvider(input);
  sandboxProviders.add(provider);
  return provider;
}

export async function initializeHomesRewardPayment(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; acceptedDigest: string; environment: "local" | "test" | "production"; provider: PaymentProvider;
  evidence: HomesRewardEvidenceReader; callbackUrl: string;
}): Promise<{ status: string; checkoutUrl: string | null }> {
  requireSandbox(input.environment, input.provider);
  const callback = new URL(input.callbackUrl);
  if (callback.protocol !== "https:" && !(callback.protocol === "http:" && ["127.0.0.1", "localhost"].includes(callback.hostname))) throw new Error("A secure payment return address is required.");
  return await db.withAdvisoryLock(`homes-reward:${input.rewardId}`, async () => {
    let reward = await getHomesMoverReward(db, input.tenantId, input.rewardId);
    if (reward.seeker_participant_id !== input.participantId || reward.disclosure_digest !== input.acceptedDigest) throw new Error("Only the seeker who accepted this exact disclosure can pay.");
    await validateHomesReward(db, reward, true, input.evidence);
    if (reward.payment_status === "confirmed") return { status: reward.payment_status, checkoutUrl: null };
    if (["pending", "initializing", "review"].includes(reward.payment_status)) return { status: reward.payment_status, checkoutUrl: reward.payment_status === "pending" ? reward.checkout_url : null };
    if (!reward.seeker_confirmed_at || !reward.mover_confirmed_at || !reward.expires_at) throw new Error("Both people must independently confirm a successful handover before payment.");
    await db.withAdvisoryLock(`homes-reward-cap:${reward.tenant_id}`, async () => await db.transaction(async (tx) => {
      reward = await getHomesMoverReward(tx, input.tenantId, input.rewardId);
      const { policy } = await validateHomesReward(tx, reward, true, input.evidence);
      await assertRewardCapacity(tx, reward, policy);
      const reference = `homes_thank_you_${reward.id.replaceAll("-", "")}_${reward.payment_attempt + 1}`;
      await tx.execute("UPDATE homes_mover_rewards SET payment_status='initializing',payment_attempt=payment_attempt+1,provider='paystack',provider_reference=$1,checkout_url=NULL,updated_at=$2 WHERE id=$3", [reference, new Date().toISOString(), reward.id]);
      await tx.execute("INSERT INTO homes_reward_payment_attempts (provider_reference,reward_id,attempt_number,provider,status,created_at,updated_at) VALUES ($1,$2,$3,'paystack','initializing',$4,$4)", [reference, reward.id, reward.payment_attempt + 1, new Date().toISOString()]);
    }));
    reward = await getHomesMoverReward(db, input.tenantId, reward.id);
    try {
      const started = await input.provider.initiatePayment({ orderId: reward.id, orderNumber: reward.provider_reference!,
        amount: minorUnits(reward.amount_minor_units), currency: "NGN", method: "payment_link",
        idempotencyKey: reward.provider_reference!, callbackUrl: input.callbackUrl });
      if (started.providerReference !== reward.provider_reference || !started.checkoutUrl) throw new Error("The sandbox provider did not bind this checkout to the reviewed thank-you.");
      const hosted = new URL(started.checkoutUrl);
      if (hosted.protocol !== "https:" || hosted.hostname !== "checkout.paystack.com") throw new Error("The sandbox provider returned an unexpected checkout address.");
      await db.execute("UPDATE homes_mover_rewards SET payment_status='pending',checkout_url=$1,updated_at=$2 WHERE id=$3 AND payment_status='initializing'", [hosted.toString(), new Date().toISOString(), reward.id]);
      await db.execute("UPDATE homes_reward_payment_attempts SET status='pending',updated_at=$1 WHERE provider_reference=$2", [new Date().toISOString(), reward.provider_reference]);
      return { status: "pending", checkoutUrl: hosted.toString() };
    } catch {
      // An ambiguous initialization must be reconciled before another provider request.
      await db.execute("UPDATE homes_mover_rewards SET payment_status='review',updated_at=$1 WHERE id=$2 AND payment_status='initializing'", [new Date().toISOString(), reward.id]);
      await db.execute("UPDATE homes_reward_payment_attempts SET status='review',updated_at=$1 WHERE provider_reference=$2 AND status='initializing'", [new Date().toISOString(), reward.provider_reference]);
      throw new Error("Secure checkout needs review. No second payment request will be sent automatically.");
    }
  });
}

export async function receiveHomesRewardPayment(db: AppDatabase, input: {
  environment: "local" | "test" | "production"; provider: PaymentProvider; rawBody: string; signature?: string;
  evidence: HomesRewardEvidenceReader;
}): Promise<{ accepted: true; inboxEventId: string; duplicate: boolean }> {
  requireSandbox(input.environment, input.provider);
  // The shared adapter verifies the exact raw body before parsing any event.
  const event = input.provider.parseWebhook({ rawBody: input.rawBody, signature: input.signature });
  const reward = await db.queryOne<HomesMoverReward>("SELECT r.* FROM homes_mover_rewards r JOIN homes_reward_payment_attempts a ON a.reward_id=r.id WHERE a.provider=$1 AND a.provider_reference=$2", [input.provider.name, event.providerReference]);
  if (!reward) throw new Error("This payment does not belong to a mover thank-you.");
  const digest = createHash("sha256").update(input.rawBody).digest("hex");
  const redacted: PaymentProviderEvent = event.kind === "adjustment"
    ? { kind: "adjustment", eventId: event.eventId, providerReference: event.providerReference, providerCaseReference: event.providerCaseReference,
      adjustmentType: event.adjustmentType, status: event.status, amount: event.amount, currency: event.currency, occurredAt: event.occurredAt, rawPayload: {} }
    : { kind: "payment", eventId: event.eventId, providerReference: event.providerReference, providerTransactionId: event.providerTransactionId,
      orderId: event.orderId, orderNumber: event.orderNumber, status: event.status, amount: event.amount, currency: event.currency,
      providerFee: event.providerFee, confirmedAt: event.confirmedAt, rawPayload: {} };
  const receipt = await receiveInboxEvent<HomesRewardPaymentReceipt, "homes_mover_payment_callback">(db, {
    tenantId: reward.tenant_id, domain: "homes", eventContractVersion: "neo-homes-provider-events-v1", provider: input.provider.name,
    eventType: "homes_mover_payment_callback", providerEventId: event.eventId, conversationKey: `homes-reward:${reward.id}`,
    payload: { schemaVersion: "homes-mover-payment-receipt-v1", rewardId: reward.id, event: redacted }, payloadHashSource: input.rawBody,
  });
  if (receipt.event.payloadHash !== digest || receipt.event.payload.rewardId !== reward.id || receipt.event.tenantId !== reward.tenant_id) throw new Error("This payment event was reused with different details.");
  return { accepted: true, inboxEventId: receipt.event.id, duplicate: receipt.duplicate };
}

/** Register this with the durable worker when the accepted mobile composition is integrated. */
export async function processHomesRewardPaymentInbox(db: AppDatabase, input: {
  inboxEventId: string; evidence: HomesRewardEvidenceReader;
}): Promise<{ status: string; rewardId: string }> {
  const receipt = await getInboxEvent<HomesRewardPaymentReceipt, "homes_mover_payment_callback">(db, input.inboxEventId);
  if (!receipt.writeEligible || receipt.domain !== "homes" || receipt.eventType !== "homes_mover_payment_callback" || receipt.eventContractVersion !== "neo-homes-provider-events-v1" || receipt.payload.schemaVersion !== "homes-mover-payment-receipt-v1"
    || receipt.provider !== "paystack" || receipt.status !== "processing") throw new Error("A claimed, verified mover payment receipt is required.");
  const event = receipt.payload.event;
  const reward = await getHomesMoverReward(db, receipt.tenantId, receipt.payload.rewardId);
  const digest = receipt.payloadHash;
  return await db.withAdvisoryLock(`homes-reward:${reward.id}`, async () =>
    await db.withAdvisoryLock(`homes-reward-cap:${reward.tenant_id}`, async () => await db.transaction(async (tx) => {
    const current = await getHomesMoverReward(tx, reward.tenant_id, reward.id);
    const attempt = await tx.queryOne<{ capture_journal_id: string | null; captured_minor_units: number | string | null; refunded_minor_units: number | string }>("SELECT capture_journal_id,captured_minor_units,refunded_minor_units FROM homes_reward_payment_attempts WHERE provider_reference=$1 AND reward_id=$2", [event.providerReference, current.id]);
    if (!attempt) throw new Error("This payment attempt is unavailable.");
    const prior = await tx.queryOne<{ reward_id: string; payload_digest: string }>("SELECT reward_id,payload_digest FROM homes_reward_provider_events WHERE provider=$1 AND event_id=$2", [receipt.provider, event.eventId]);
    if (prior) {
      if (prior.reward_id !== current.id || prior.payload_digest !== digest) throw new Error("This payment event was reused with different details.");
      return { status: current.payment_status, rewardId: current.id };
    }
    let journalId: string | null = null;
    let status = current.payment_status;
    if (event.kind === "adjustment") {
      if (event.currency !== current.currency) throw new Error("The adjustment currency does not match this thank-you.");
      const final = event.adjustmentType === "refund" && event.status === "succeeded" || event.adjustmentType === "chargeback" && event.status === "lost";
      if (final) {
        await tx.execute(`INSERT INTO homes_reward_adjustments (provider_reference,adjustment_type,provider_case_reference,amount_minor_units,currency,source_event_id,occurred_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [event.providerReference,event.adjustmentType,event.providerCaseReference,minorUnits(event.amount),event.currency,event.eventId,event.occurredAt]);
        const adjustment = await tx.queryOne<{amount_minor_units:number|string}>("SELECT amount_minor_units FROM homes_reward_adjustments WHERE provider_reference=$1 AND adjustment_type=$2 AND provider_case_reference=$3",[event.providerReference,event.adjustmentType,event.providerCaseReference]);
        if (Number(adjustment?.amount_minor_units) !== event.amount) await tx.execute("UPDATE homes_reward_adjustments SET review_required=TRUE WHERE provider_reference=$1 AND adjustment_type=$2 AND provider_case_reference=$3",[event.providerReference,event.adjustmentType,event.providerCaseReference]);
      }
      // Opened/won disputes also stay held for operations review; neither proves a money movement.
      await tx.execute("UPDATE homes_mover_rewards SET disputed=TRUE,payment_status='review',payout_status='review',updated_at=$1 WHERE id=$2", [new Date().toISOString(), current.id]);
      journalId = await applyPendingAdjustments(tx,current,event.providerReference);
      status = (await getHomesMoverReward(tx,current.tenant_id,current.id)).payment_status;
    } else if (event.status === "confirmed") {
      if (attempt.capture_journal_id) throw new Error("This payment attempt already has a captured payment.");
      const captured = minorUnits(event.amount);
      if (event.currency !== "NGN" || event.orderId !== current.id || event.orderNumber !== event.providerReference) throw new Error("The signed payment has a different currency or recipient binding.");
      const providerFeeKnown = typeof event.providerFee === "number" && Number.isSafeInteger(event.providerFee) && event.providerFee >= 0 && event.providerFee <= captured;
      let eligible = providerFeeKnown && !current.capture_journal_id && event.providerReference === current.provider_reference
        && captured === Number(current.amount_minor_units) && !!current.seeker_confirmed_at && !!current.mover_confirmed_at && !!current.accepted_at;
      try { const {policy} = await validateHomesReward(tx, current, true, input.evidence); await assertRewardCapacity(tx,current,policy); } catch { eligible = false; }
      const journal = await postJournalTransaction(tx, { transactionType: "homes_mover_capture", sourceType: "homes_mover_reward", sourceId: current.id,
        sourceEventId: event.eventId, idempotencyKey: `homes-mover-capture:${event.providerReference}`, policyVersion: "homes-mover-held-ngn-v1", currency: "NGN",
        description: "Sandbox thank-you captured and allocated in full", occurredAt: event.confirmedAt ?? new Date().toISOString(), entries: [
          { account: rewardAccount(current, "provider_clearing", "asset", "debit"), direction: "debit", amount: captured, memo: "Provider-confirmed sandbox capture" },
          { account: rewardAccount(current, eligible ? "mover_held" : "review_suspense", "liability", "credit"), direction: "credit", amount: captured, memo: "Held until payout eligibility and reconciliation pass" },
        ] });
      journalId = journal.id;
      if (providerFeeKnown && event.providerFee! > 0) await postJournalTransaction(tx, {
        transactionType: "homes_mover_provider_fee", sourceType: "homes_mover_reward", sourceId: current.id, sourceEventId: event.eventId,
        idempotencyKey: `homes-mover-provider-fee:${event.providerReference}`, policyVersion: "homes-mover-held-ngn-v1", currency: "NGN",
        description: "Neo absorbs the actual sandbox provider fee", occurredAt: event.confirmedAt ?? new Date().toISOString(), entries: [
          { account: rewardAccount(current, "provider_fee", "expense", "debit"), direction: "debit", amount: event.providerFee!, memo: "Actual provider fee borne by Neo" },
          { account: rewardAccount(current, "provider_clearing", "asset", "debit"), direction: "credit", amount: event.providerFee!, memo: "Provider fee withheld from clearing" },
        ],
      });
      status = eligible ? "confirmed" : "review";
      await tx.execute("UPDATE homes_reward_payment_attempts SET status='confirmed',captured_minor_units=$1,capture_journal_id=$2,updated_at=$3 WHERE provider_reference=$4", [captured, journal.id, new Date().toISOString(), event.providerReference]);
      await tx.execute("UPDATE homes_mover_rewards SET payment_status=$1,captured_minor_units=COALESCE(captured_minor_units,0)+$2,capture_journal_id=COALESCE(capture_journal_id,$3),reversal_journal_id=NULL,payout_status=$4,updated_at=$5 WHERE id=$6",
        [status, captured, journal.id, eligible ? "earned" : "review", new Date().toISOString(), current.id]);
      await applyPendingAdjustments(tx,current,event.providerReference);
      status = (await getHomesMoverReward(tx,current.tenant_id,current.id)).payment_status;
    } else if (!current.capture_journal_id && event.providerReference === current.provider_reference && ["initializing", "pending", "review"].includes(current.payment_status)) {
      status = "failed";
      await tx.execute("UPDATE homes_mover_rewards SET payment_status='failed',updated_at=$1 WHERE id=$2", [new Date().toISOString(), current.id]);
      await tx.execute("UPDATE homes_reward_payment_attempts SET status='failed',updated_at=$1 WHERE provider_reference=$2", [new Date().toISOString(), event.providerReference]);
    }
    await tx.execute("INSERT INTO homes_reward_provider_events (provider,event_id,reward_id,payload_digest,journal_id,created_at) VALUES ($1,$2,$3,$4,$5,$6)", [receipt.provider, event.eventId, current.id, digest, journalId, new Date().toISOString()]);
    await notifyHomesRewardUpdate(tx, current, `provider:${event.eventId}`);
    return { status, rewardId: current.id };
  })));
}

async function assertRewardCapacity(db:AppDatabase,reward:HomesMoverReward,policy:HomesRewardPolicy):Promise<void> {
  const counts=await db.queryOne<{person_count:string|number;property_count:string|number}>(
    `SELECT COUNT(*) FILTER (WHERE mover_participant_id=$2) AS person_count,
      COUNT(*) FILTER (WHERE property_identity=$3) AS property_count FROM homes_mover_rewards
     WHERE tenant_id=$1 AND id<>$4 AND (payment_status IN ('initializing','pending','confirmed','review') OR capture_journal_id IS NOT NULL)`,
    [reward.tenant_id,reward.mover_participant_id,reward.property_identity,reward.id]);
  if(Number(counts?.person_count ?? 0)>=policy.max_rewards_per_person || Number(counts?.property_count ?? 0)>=policy.max_rewards_per_property)
    throw new Error("This thank-you needs review before payment.");
}

async function applyPendingAdjustments(db:AppDatabase,reward:HomesMoverReward,reference:string):Promise<string|null> {
  const attempt=await db.queryOne<{capture_journal_id:string|null;captured_minor_units:string|number|null;refunded_minor_units:string|number}>(
    "SELECT capture_journal_id,captured_minor_units,refunded_minor_units FROM homes_reward_payment_attempts WHERE provider_reference=$1 AND reward_id=$2",[reference,reward.id]);
  if(!attempt?.capture_journal_id)return null;
  const pending=await db.query<{adjustment_type:string;provider_case_reference:string;amount_minor_units:string|number;source_event_id:string;occurred_at:string}>(
    "SELECT * FROM homes_reward_adjustments WHERE provider_reference=$1 AND journal_id IS NULL AND review_required=FALSE ORDER BY occurred_at,source_event_id",[reference]);
  const original=await getJournalTransaction(db,attempt.capture_journal_id);
  const captured=Number(attempt.captured_minor_units);
  let adjusted=Number(attempt.refunded_minor_units),lastJournal:string|null=null;
  for(const item of pending) {
    const amount=minorUnits(item.amount_minor_units);
    if(amount>captured-adjusted) {
      await db.execute("UPDATE homes_reward_adjustments SET review_required=TRUE WHERE provider_reference=$1 AND adjustment_type=$2 AND provider_case_reference=$3",[reference,item.adjustment_type,item.provider_case_reference]);
      continue;
    }
    const identity={sourceType:"homes_mover_refund",sourceId:reward.id,sourceEventId:item.source_event_id,
      idempotencyKey:`homes-mover-adjustment:${reference}:${item.adjustment_type}:${item.provider_case_reference}`,
      description:"Provider-confirmed sandbox thank-you refund or chargeback loss",occurredAt:item.occurred_at};
    const reversal=adjusted===0 && amount===captured
      ? await reverseJournalTransaction(db,{...identity,transactionId:original.id})
      : await postJournalTransaction(db,{...identity,transactionType:"homes_mover_adjustment_reversal",policyVersion:original.policyVersion,currency:reward.currency,
        entries:original.entries.map(entry=>({account:{ownerType:entry.account.ownerType,ownerId:entry.account.ownerId,accountCode:entry.account.accountCode,
          accountClass:entry.account.accountClass,normalSide:entry.account.normalSide,currency:entry.account.currency},
          direction:entry.direction==="credit"?"debit":"credit",amount,memo:"Reversal of original thank-you allocation"}))});
    adjusted+=amount;lastJournal=reversal.id;
    await db.execute("UPDATE homes_reward_adjustments SET journal_id=$1 WHERE provider_reference=$2 AND adjustment_type=$3 AND provider_case_reference=$4",[reversal.id,reference,item.adjustment_type,item.provider_case_reference]);
    await db.execute("UPDATE homes_reward_payment_attempts SET refunded_minor_units=$1,refund_journal_id=$2,updated_at=$3 WHERE provider_reference=$4",[adjusted,reversal.id,new Date().toISOString(),reference]);
  }
  if(lastJournal) {
    const remaining=await db.queryOne<{amount:string|number}>("SELECT COALESCE(SUM(COALESCE(captured_minor_units,0)-refunded_minor_units),0) AS amount FROM homes_reward_payment_attempts WHERE reward_id=$1",[reward.id]);
    const unresolved=await db.queryOne("SELECT a.provider_reference FROM homes_reward_adjustments a JOIN homes_reward_payment_attempts p ON p.provider_reference=a.provider_reference WHERE p.reward_id=$1 AND a.journal_id IS NULL LIMIT 1",[reward.id]);
    const fullyReversed=Number(remaining?.amount ?? 0)===0 && !unresolved;
    await db.execute("UPDATE homes_mover_rewards SET payment_status=$1,payout_status=$2,disputed=TRUE,reversal_journal_id=$3,updated_at=$4 WHERE id=$5",
      [fullyReversed?"refunded":"review",fullyReversed?"reversed":"review",fullyReversed?lastJournal:null,new Date().toISOString(),reward.id]);
  }
  return lastJournal;
}

export async function homesRewardEligibleNetBalance(db: AppDatabase, input: HomesWorkplaceScope & {
  rewardId: string; evidence: HomesRewardEvidenceReader; payoutEvidence?: HomesRewardPayoutEvidenceReader;
}): Promise<{ eligibleMinorUnits: number; heldMinorUnits: number; blockers: string[]; productionEnabled: false }> {
  const reward = await getHomesMoverReward(db, input.tenantId, input.rewardId);
  if (reward.mover_participant_id !== input.participantId) throw new Error("Only the outgoing occupant can see this balance.");
  const balance = await txBalance(db, reward, "mover_held");
  const blockers: string[] = [];
  try {
    const { policy } = await validateHomesReward(db, reward, true, input.evidence);
    const receipt = await db.queryOne<{ created_at: string }>("SELECT created_at FROM homes_reward_provider_events WHERE reward_id=$1 AND journal_id=$2", [reward.id, reward.capture_journal_id]);
    if (!receipt || Date.parse(receipt.created_at) + policy.cooling_seconds * 1000 > Date.now()) blockers.push("cooling_period");
  } catch { blockers.push("eligibility_review"); }
  if (reward.payment_status !== "confirmed" || !reward.capture_journal_id || reward.reversal_journal_id || reward.disputed || balance <= 0) blockers.push("settled_balance_required");
  if (reward.payout_status === "scheduled" || reward.payout_status === "paid") blockers.push("payout_already_allocated");
  const rails = input.payoutEvidence ? await input.payoutEvidence(db, { tenantId: reward.tenant_id, participantId: reward.mover_participant_id, rewardId: reward.id }) : null;
  blockers.push(...(rails?.blockers ?? ["payout_readiness_unavailable"]));
  return { eligibleMinorUnits: blockers.length ? 0 : balance, heldMinorUnits: Math.max(0, balance), blockers, productionEnabled: false };
}

export function rewardAccount(reward: HomesMoverReward, code: string, accountClass: "asset" | "liability" | "expense", normalSide: "debit" | "credit") {
  return { ownerType: "platform" as const, ownerId: `homes:${reward.tenant_id}:${reward.id}`, accountCode: code, accountClass, normalSide, currency: "NGN" as const };
}
export async function txBalance(db: AppDatabase, reward: HomesMoverReward, code: string): Promise<number> {
  const row = await db.queryOne<{ balance: number | string }>(`SELECT COALESCE(SUM(CASE WHEN e.direction='credit' THEN e.amount ELSE -e.amount END),0) AS balance
    FROM financial_journal_entries e JOIN financial_accounts a ON a.id=e.account_id
    WHERE a.owner_type='platform' AND a.owner_id=$1 AND a.account_code=$2 AND a.currency='NGN'`, [`homes:${reward.tenant_id}:${reward.id}`, code]);
  const balance = Number(row?.balance ?? 0);
  if (!Number.isSafeInteger(balance)) throw new Error("The thank-you ledger balance needs review.");
  return balance;
}
function requireSandbox(environment: string, provider: PaymentProvider): void {
  if (!["local", "test"].includes(environment) || !sandboxProviders.has(provider)) throw new Error("Only the explicitly configured sandbox payment provider is available.");
}
