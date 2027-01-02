import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import { openDatabase, testPostgresDatabaseUrl } from "../src/shared/db";

import {
  acceptHomesRewardDisclosure, confirmHomesRewardHandover, declareHomesListingRelationship,
  getHomesMoverReward, homesRewardHandoverReview, prepareHomesRewardDisclosure,
  reportHomesRewardProblem,
} from "../src/homes/homes-mover-rewards";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createHomesRewardSandboxPaymentProvider, homesRewardEligibleNetBalance, initializeHomesRewardPayment, receiveHomesRewardPayment, processHomesRewardPaymentInbox, txBalance } from "../src/homes/homes-mover-payments";
import { claimNextInboxEvent, completeInboxEvent } from "../src/shared/durable-queue";
import { homesMoverThankYouStatus } from "../src/homes/homes-mover-status";
import { distanceMoverFixture, fixtureEvidence, sandboxAmountMinorUnits, sandboxPolicyVersion } from "./homes-distance-mover-fixture";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const secret = "sk_test_offline_fixture_only";

async function reviewed(f: Awaited<ReturnType<typeof distanceMoverFixture>>) {
  const review = await prepareHomesRewardDisclosure(f.db, { ...f.seeker, matchId: f.matchId, policyVersion: sandboxPolicyVersion, environment: "test", sourceEventId: `review:${f.matchId}` });
  await acceptHomesRewardDisclosure(f.db, { ...f.seeker, rewardId: review.rewardId, digest: review.digest, accepted: true, sourceEventId: `accept:${f.matchId}` });
  return review;
}
async function handedOver(f: Awaited<ReturnType<typeof distanceMoverFixture>>, rewardId: string) {
  await f.introduce();
  const handover = await homesRewardHandoverReview(f.db, { ...f.seeker, rewardId, evidence: fixtureEvidence });
  for (const [scope, event] of [[f.seeker, "seeker"], [f.mover, "mover"]] as const) await confirmHomesRewardHandover(f.db,
    { ...scope, rewardId, handoverDigest: handover.handoverDigest, confirmed: true, sourceEventId: `${event}:${rewardId}`, evidence: fixtureEvidence });
}
function checkoutMock(context: TestContext) {
  context.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(await new Response(init.body).text());
    return new Response(JSON.stringify({ status: true, data: { reference: request.reference, authorization_url: "https://checkout.paystack.com/offline-fixture" } }), { status: 200 });
  });
}
function callback(reference: string, rewardId: string, amount = sandboxAmountMinorUnits, id = "offline-charge-1") {
  const rawBody = JSON.stringify({ event: "charge.success", data: { id, reference, status: "success", amount, fees: 0, currency: "NGN", metadata: { orderId: rewardId, orderNumber: reference }, paid_at: new Date().toISOString() } });
  return { rawBody, signature: createHmac("sha512", secret).update(rawBody).digest("hex") };
}
async function processSigned(f: Awaited<ReturnType<typeof distanceMoverFixture>>, provider: ReturnType<typeof createHomesRewardSandboxPaymentProvider>, signed: { rawBody: string; signature: string }) {
  const receipt = await receiveHomesRewardPayment(f.db, { environment: "test", provider, ...signed, evidence: fixtureEvidence });
  const claimed = await claimNextInboxEvent(f.db, "fixture-worker");
  if (!claimed) return null;
  assert.equal(claimed.id, receipt.inboxEventId);
  const result = await processHomesRewardPaymentInbox(f.db, { inboxEventId: claimed.id, evidence: fixtureEvidence });
  await completeInboxEvent(f.db, claimed.id, result);
  return result;
}
function signEvent(event: unknown) {
  const rawBody = JSON.stringify(event);
  return { rawBody, signature: createHmac("sha512", secret).update(rawBody).digest("hex") };
}

test("database policy is versioned, fixed and immutable; production has no amount or activation", async () => {
  const f = await distanceMoverFixture();
  try {
    const prod = await f.db.queryOne("SELECT amount_minor_units,active,production_activated FROM homes_reward_policies WHERE environment='production'");
    assert.deepEqual(prod, { amount_minor_units: null, active: false, production_activated: false });
    await assert.rejects(f.db.execute("UPDATE homes_reward_policies SET amount_minor_units=5 WHERE version=$1", [sandboxPolicyVersion]), /immutable/);
    assert.throws(() => createHomesRewardSandboxPaymentProvider({ secretKey: "sk_live_refused_before_network" }), /test key/);
  } finally { await f.db.close(); }
});

test("stable typed disclosure keeps the test-only thank-you separate from Total package", async () => {
  const f = await distanceMoverFixture();
  try {
    const review = await reviewed(f);
    assert.equal(review.disclosure.thankYouMinorUnits, sandboxAmountMinorUnits);
    assert.equal(review.disclosure.neoAgentFeeMinorUnits, 0);
    assert.equal(review.disclosure.schemaVersion, "homes-mover-thank-you-v1");
    assert.equal(review.disclosure.outsideTotalPackage, true);
    assert.equal(review.disclosure.paymentAmountMinorUnits, sandboxAmountMinorUnits);
    assert.equal("rent" in review.disclosure, false);
    assert.equal("propertyCosts" in review.disclosure, false);
    assert.equal(review.disclosure.sandbox, true);
    assert.match(review.disclosure.ifNoHandover, /no thank-you is due/);
    assert.match(review.disclosure.thirdPartyFeesNotice, /separately disclosed/);
    assert.equal(review.disclosure.publicApartmentLabel, `Apartment ${f.listingId.slice(0, 8).toUpperCase()}`);
    await assert.rejects(acceptHomesRewardDisclosure(f.db, { ...f.seeker, rewardId: review.rewardId, digest: "changed", accepted: true, sourceEventId: "wrong" }), /exact/);
    await assert.rejects(acceptHomesRewardDisclosure(f.db, { tenantId: f.tenantId, participantId: f.outsiderId, rewardId: review.rewardId, digest: review.digest, accepted: true, sourceEventId: "outsider" }), /exact/);
    await declareHomesListingRelationship(f.db, { ...f.mover, listingId: f.listingId, expectedVersion: 1, relationshipCode: "landlord", sourceEventId: "landlord" });
    await assert.rejects(prepareHomesRewardDisclosure(f.db, { ...f.seeker, matchId: f.matchId, policyVersion: sandboxPolicyVersion, environment: "test", sourceEventId: "no-reward" }), /not eligible/);
  } finally { await f.db.close(); }
});

test("a prepared thank-you never discloses an exact address through its public apartment label", async () => {
  const f = await distanceMoverFixture();
  try {
    await f.db.execute("UPDATE homes_listings SET area_label='Flat B, Secret Close, Jabi, Abuja' WHERE id=$1", [f.listingId]);
    await f.db.execute("UPDATE homes_listings SET apartment_type='1 bedroom flat, 45 Hidden Road, Abuja' WHERE id=$1", [f.listingId]);
    const review = await reviewed(f);
    assert.equal(review.disclosure.publicApartmentLabel, `Apartment ${f.listingId.slice(0, 8).toUpperCase()}`);
    assert.doesNotMatch(JSON.stringify(review.disclosure), /Secret Close|Hidden Road/);
    const status = await homesMoverThankYouStatus(f.db, { ...f.seeker, rewardId: review.rewardId, evidence: fixtureEvidence });
    assert.equal(status.disclosure.publicApartmentLabel, review.disclosure.publicApartmentLabel);
  } finally { await f.db.close(); }
});

test("one-sided handover, missing inspection, withdrawn listing and revoked occupant cannot start payment", async (context) => {
  const f = await distanceMoverFixture();
  checkoutMock(context);
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    const review = await reviewed(f);
    const pay = () => initializeHomesRewardPayment(f.db, { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test", provider, evidence: fixtureEvidence, callbackUrl: "http://127.0.0.1:8099/return" });
    await assert.rejects(pay(), /inspection|introduction/);
    await f.introduce();
    const handover = await homesRewardHandoverReview(f.db, { ...f.seeker, rewardId: review.rewardId, evidence: fixtureEvidence });
    await confirmHomesRewardHandover(f.db, { ...f.seeker, rewardId: review.rewardId, handoverDigest: handover.handoverDigest, confirmed: true, sourceEventId: "only-seeker", evidence: fixtureEvidence });
    await assert.rejects(pay(), /Both people/);
    await assert.rejects(confirmHomesRewardHandover(f.db, { ...f.mover, rewardId: review.rewardId, handoverDigest: handover.handoverDigest, confirmed: true, sourceEventId: "bad-inspection", evidence: async (db, input) => ({ ...await fixtureEvidence(db, input), inspectionDisputed: true }) }), /review/);
    await confirmHomesRewardHandover(f.db, { ...f.mover, rewardId: review.rewardId, handoverDigest: handover.handoverDigest, confirmed: true, sourceEventId: "mover", evidence: fixtureEvidence });
    await f.db.execute("UPDATE homes_mover_declarations SET status='revoked' WHERE listing_id=$1", [f.listingId]);
    await assert.rejects(pay(), /review/);
    await f.db.execute("UPDATE homes_mover_declarations SET status='verified' WHERE listing_id=$1", [f.listingId]);
    await f.db.execute("UPDATE homes_listings SET status='withdrawn' WHERE id=$1", [f.listingId]);
    await assert.rejects(pay(), /review/);
    assert.equal((globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);
  } finally { await f.db.close(); }
});

test("signed sandbox capture allocates every minor unit once; invalid signatures and duplicate callbacks cannot mint a balance", async (context) => {
  const f = await distanceMoverFixture();
  checkoutMock(context);
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    const review = await reviewed(f);
    await handedOver(f, review.rewardId);
    const input = { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test" as const, provider, evidence: fixtureEvidence, callbackUrl: "http://127.0.0.1:8099/return" };
    assert.equal((await initializeHomesRewardPayment(f.db, input)).status, "pending");
    await initializeHomesRewardPayment(f.db, input);
    assert.equal((globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
    let reward = await getHomesMoverReward(f.db, f.tenantId, review.rewardId);
    assert.equal(reward.payout_status, "not_eligible");
    const signed = callback(reward.provider_reference!, reward.id);
    await assert.rejects(receiveHomesRewardPayment(f.db, { environment: "test", provider, ...signed, signature: "invalid", evidence: fixtureEvidence }), /signature/);
    const receipt = await receiveHomesRewardPayment(f.db, { environment: "test", provider, ...signed, evidence: fixtureEvidence });
    assert.equal((await getHomesMoverReward(f.db, f.tenantId, review.rewardId)).payment_status, "pending");
    const claimed = await claimNextInboxEvent(f.db, "fixture-worker");
    assert.equal(claimed?.id, receipt.inboxEventId);
    const captured = await processHomesRewardPaymentInbox(f.db, { inboxEventId: claimed!.id, evidence: fixtureEvidence });
    await completeInboxEvent(f.db, claimed!.id, captured);
    assert.equal(captured.status, "confirmed");
    await receiveHomesRewardPayment(f.db, { environment: "test", provider, ...signed, evidence: fixtureEvidence });
    await f.db.execute("UPDATE homes_mover_rewards SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=$1", [review.rewardId]);
    const held = await homesRewardEligibleNetBalance(f.db, { ...f.mover, rewardId: review.rewardId, evidence: fixtureEvidence });
    assert.equal(held.eligibleMinorUnits, 0);
    assert.ok(held.blockers.includes("payout_readiness_unavailable"));
    const balance = await homesRewardEligibleNetBalance(f.db, { ...f.mover, rewardId: review.rewardId, evidence: fixtureEvidence,
      payoutEvidence: async () => ({ blockers: [] }) });
    assert.equal(balance.eligibleMinorUnits, sandboxAmountMinorUnits);
    assert.equal(balance.productionEnabled, false);
    reward = await getHomesMoverReward(f.db, f.tenantId, reward.id);
    const ledger = await f.db.queryOne("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE id=$1", [reward.capture_journal_id]);
    assert.equal(Number(ledger?.debit_total), sandboxAmountMinorUnits);
    assert.equal(Number(ledger?.credit_total), sandboxAmountMinorUnits);
    const count = await f.db.queryOne<{ count: string }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_id=$1", [reward.id]);
    assert.equal(Number(count?.count), 1);
    const notifications = await f.db.query<{ participant_id: string; title: string; body: string; payload_json: string; target_id: string }>(
      "SELECT participant_id,title,body,payload_json,target_id FROM homes_mobile_notifications WHERE tenant_id=$1", [f.tenantId]);
    assert.equal(notifications.length, 6, "two handover updates and one captured-payment update, once per party");
    assert.deepEqual(new Set(notifications.map((row) => row.participant_id)), new Set([f.seeker.participantId, f.mover.participantId]));
    assert.ok(notifications.every((row) => row.target_id === reward.introduction_id && row.payload_json === "{}"));
    assert.ok(notifications.every((row) => !/workplace|fraud|1000|1,000|earned/i.test(row.title + row.body)));
    await assert.rejects(f.db.execute("UPDATE financial_journal_entries SET amount=1 WHERE journal_transaction_id=$1", [reward.capture_journal_id]), /immutable/);
  } finally { await f.db.close(); }
});

test("a problem reported after the other person was erased leaves that person no notification", async () => {
  const f = await distanceMoverFixture();
  try {
    const review = await reviewed(f);
    await deleteHomesParticipantData(f.db, { ...f.mover, actorId: "fixture", sourceEventId: "erase-mover", traceId: "test", authority: await homesErasureAuthority(f.db, f.tenantId, f.mover.participantId) });
    await reportHomesRewardProblem(f.db, { ...f.seeker, rewardId: review.rewardId, disclosureDigest: review.digest, confirmed: true, sourceEventId: "problem-after-erasure" });
    const rows = await f.db.query<{ participant_id: string }>("SELECT participant_id FROM homes_mobile_notifications WHERE tenant_id=$1", [f.tenantId]);
    assert.deepEqual(rows.map((row) => row.participant_id), [f.seeker.participantId]);
  } finally { await f.db.close(); }
});

test("self matches, changed accepted amounts, expiry, duplicate property and an open dispute cannot start checkout", async (context) => {
  const f = await distanceMoverFixture();
  checkoutMock(context);
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    await assert.rejects(prepareHomesRewardDisclosure(f.db, { ...f.mover, matchId: f.matchId, policyVersion: sandboxPolicyVersion, environment: "test", sourceEventId: "self" }), /not eligible/);
    const review = await reviewed(f);
    await handedOver(f, review.rewardId);
    const input = { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test" as const, provider, evidence: fixtureEvidence, callbackUrl: "http://localhost:8099/return" };
    await f.db.execute("UPDATE homes_mover_rewards SET amount_minor_units=amount_minor_units+1 WHERE id=$1", [review.rewardId]);
    await assert.rejects(initializeHomesRewardPayment(f.db, input), /amount changed/);
    await f.db.execute("UPDATE homes_mover_rewards SET amount_minor_units=$1,expires_at='2000-01-01T00:00:00.000Z' WHERE id=$2", [sandboxAmountMinorUnits, review.rewardId]);
    await assert.rejects(initializeHomesRewardPayment(f.db, input), /expired/);
    await f.db.execute("UPDATE homes_mover_rewards SET expires_at=$1 WHERE id=$2", [new Date(Date.now()+86400000).toISOString(), review.rewardId]);
    const duplicate = await distanceMoverFixture(f.db);
    await assert.rejects(initializeHomesRewardPayment(f.db, input), /review/);
    await f.db.execute("UPDATE homes_listings SET status='withdrawn' WHERE id=$1", [duplicate.listingId]);
    await reportHomesRewardProblem(f.db, { ...f.mover, rewardId: review.rewardId, disclosureDigest: review.digest, confirmed: true, sourceEventId: "dispute" });
    await assert.rejects(initializeHomesRewardPayment(f.db, input), /review/);
    assert.equal((globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);
  } finally { await f.db.close(); }
});

test("an ambiguous sandbox initialization is held for reconciliation without a blind retry", async (context) => {
  const f = await distanceMoverFixture();
  context.mock.method(globalThis, "fetch", async () => { throw new Error("simulated connection lost after send"); });
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    const review = await reviewed(f); await handedOver(f, review.rewardId);
    const input = { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test" as const, provider, evidence: fixtureEvidence, callbackUrl: "http://localhost:8099/return" };
    await assert.rejects(initializeHomesRewardPayment(f.db, input), /reconciled|review/);
    assert.equal((await initializeHomesRewardPayment(f.db, input)).status, "review");
    assert.equal((globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
  } finally { await f.db.close(); }
});

test("a captured amount different from acceptance is fully allocated to review suspense and cannot be paid out", async (context) => {
  const f = await distanceMoverFixture(); checkoutMock(context);
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    const review = await reviewed(f); await handedOver(f, review.rewardId);
    await initializeHomesRewardPayment(f.db, { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test", provider, evidence: fixtureEvidence, callbackUrl: "http://localhost:8099/return" });
    const reward = await getHomesMoverReward(f.db, f.tenantId, review.rewardId);
    assert.equal((await processSigned(f, provider, callback(reward.provider_reference!, reward.id, sandboxAmountMinorUnits + 1)))?.status, "review");
    const ledger = await f.db.queryOne<{ debit_total: string; credit_total: string }>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_id=$1", [reward.id]);
    assert.equal(Number(ledger?.debit_total), sandboxAmountMinorUnits+1);
    assert.equal(Number(ledger?.credit_total), sandboxAmountMinorUnits+1);
    assert.equal((await homesRewardEligibleNetBalance(f.db, { ...f.mover, rewardId: reward.id, evidence: fixtureEvidence })).eligibleMinorUnits, 0);
  } finally { await f.db.close(); }
});

test("late success after a failed attempt stays in review, and partial refunds append balanced reversals", async (context) => {
  const f = await distanceMoverFixture(); checkoutMock(context);
  const provider = createHomesRewardSandboxPaymentProvider({ secretKey: secret });
  try {
    const review = await reviewed(f); await handedOver(f, review.rewardId);
    const input = { ...f.seeker, rewardId: review.rewardId, acceptedDigest: review.digest, environment: "test" as const, provider, evidence: fixtureEvidence, callbackUrl: "http://localhost:8099/return" };
    await initializeHomesRewardPayment(f.db, input);
    const first = await getHomesMoverReward(f.db, f.tenantId, review.rewardId);
    await processSigned(f, provider, signEvent({ event: "charge.failed", data: { id: "failure-1", reference: first.provider_reference, status: "failed", amount: sandboxAmountMinorUnits, currency: "NGN" } }));
    await initializeHomesRewardPayment(f.db, input);
    const second = await getHomesMoverReward(f.db, f.tenantId, review.rewardId);
    assert.notEqual(second.provider_reference, first.provider_reference);
    assert.equal((await processSigned(f, provider, callback(first.provider_reference!, first.id)))?.status, "review");
    for (const id of ["half-1", "half-2"]) await processSigned(f, provider, signEvent({ event: "refund.processed", data: { id, transaction_reference: first.provider_reference, amount: sandboxAmountMinorUnits/2, currency: "NGN" } }));
    const refunded = await getHomesMoverReward(f.db, f.tenantId, review.rewardId);
    assert.equal(refunded.payment_status, "refunded");
    assert.ok(refunded.reversal_journal_id);
    const journals = await f.db.query<{ debit_total: string; credit_total: string }>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_id=$1", [first.id]);
    assert.equal(journals.length, 3);
    assert.ok(journals.every((j) => j.debit_total === j.credit_total));
    assert.equal((await processSigned(f, provider, callback(second.provider_reference!, second.id, sandboxAmountMinorUnits, "late-new-charge")))?.status, "review");
    assert.equal((await getHomesMoverReward(f.db, f.tenantId, first.id)).reversal_journal_id, null);
  } finally { await f.db.close(); }
});

test("late and concurrent successes across two properties cannot exceed one mover's reward cap", async(context)=>{
  const a=await distanceMoverFixture();checkoutMock(context);
  const provider=createHomesRewardSandboxPaymentProvider({secretKey:secret});
  try {
    const ra=await reviewed(a);await handedOver(a,ra.rewardId);
    const payment=(f:typeof a,r:typeof ra)=>initializeHomesRewardPayment(f.db,{...f.seeker,rewardId:r.rewardId,acceptedDigest:r.digest,environment:"test",provider,evidence:fixtureEvidence,callbackUrl:"http://localhost:8099/return"});
    await payment(a,ra);
    const first=await getHomesMoverReward(a.db,a.tenantId,ra.rewardId);
    await processSigned(a,provider,signEvent({event:"charge.failed",data:{id:"cap-failure",reference:first.provider_reference,status:"failed",amount:sandboxAmountMinorUnits,currency:"NGN"}}));
    const b=await distanceMoverFixture(a.db,a.mover.participantId);
    await a.db.execute("UPDATE homes_listings SET latitude=9.17,longitude=7.33 WHERE id=$1",[b.listingId]);
    const rb=await reviewed(b);await handedOver(b,rb.rewardId);await payment(b,rb);
    const second=await getHomesMoverReward(a.db,a.tenantId,rb.rewardId);
    const receipts=await Promise.all([first,second].map((r,i)=>receiveHomesRewardPayment(a.db,{environment:"test",provider,...callback(r.provider_reference!,r.id,sandboxAmountMinorUnits,`cap-success-${i}`),evidence:fixtureEvidence})));
    const claims=[];
    for(const receipt of receipts){const claimed=await claimNextInboxEvent(a.db,"cap-worker");assert.ok(claimed);claims.push(claimed);}
    await Promise.all(claims.map(async claimed=>{const result=await processHomesRewardPaymentInbox(a.db,{inboxEventId:claimed.id,evidence:fixtureEvidence});await completeInboxEvent(a.db,claimed.id,result);}));
    const rewards=await a.db.query<{id:string;payment_status:string}>("SELECT id,payment_status FROM homes_mover_rewards WHERE mover_participant_id=$1",[a.mover.participantId]);
    assert.ok(rewards.filter(r=>r.payment_status==="confirmed").length<=1);
    let held=0,suspense=0;
    for(const row of rewards){const reward=await getHomesMoverReward(a.db,a.tenantId,row.id);held+=await txBalance(a.db,reward,"mover_held");suspense+=await txBalance(a.db,reward,"review_suspense");}
    assert.ok(held<=sandboxAmountMinorUnits);assert.equal(held+suspense,2*sandboxAmountMinorUnits);
    const journals=await a.db.query<{debit_total:string;credit_total:string}>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_type='homes_mover_reward'");
    assert.equal(journals.length,2);assert.ok(journals.every(j=>Number(j.debit_total)===Number(j.credit_total)));
    assert.equal((globalThis.fetch as unknown as {mock:{calls:unknown[]}}).mock.calls.length,2);
  } finally {await a.db.close();}
});

test("refunds received before capture apply once after reconnect, including partial refunds and retained PSP fees",async(context)=>{
  checkoutMock(context);
  for(const amount of [sandboxAmountMinorUnits,sandboxAmountMinorUnits/2]){
    const schema=`homes_adjustments_${crypto.randomUUID().replaceAll("-","")}`;
    const f=await distanceMoverFixture(openDatabase(testPostgresDatabaseUrl(),{schema,dropSchemaOnClose:true}));
    const provider=createHomesRewardSandboxPaymentProvider({secretKey:secret});
    try {
      const review=await reviewed(f);await handedOver(f,review.rewardId);
      await initializeHomesRewardPayment(f.db,{...f.seeker,rewardId:review.rewardId,acceptedDigest:review.digest,environment:"test",provider,evidence:fixtureEvidence,callbackUrl:"http://localhost:8099/return"});
      const reward=await getHomesMoverReward(f.db,f.tenantId,review.rewardId);
      const refund=signEvent({event:"refund.processed",data:{id:`early-${amount}`,transaction_reference:reward.provider_reference,amount,currency:"NGN"}});
      await processSigned(f,provider,refund);
      assert.equal((await f.db.queryOne("SELECT journal_id FROM homes_reward_adjustments"))?.journal_id,null);
      const second=openDatabase(testPostgresDatabaseUrl(),{schema,dropSchemaOnClose:false});
      try{
        const reconnected={...f,db:second};
        const charge=signEvent({event:"charge.success",data:{id:`after-refund-${amount}`,reference:reward.provider_reference,status:"success",amount:sandboxAmountMinorUnits,fees:1500,currency:"NGN",metadata:{orderId:reward.id,orderNumber:reward.provider_reference}}});
        await processSigned(reconnected,provider,charge);await processSigned(reconnected,provider,refund);
        const current=await getHomesMoverReward(second,f.tenantId,reward.id);
        assert.equal(current.payment_status,amount===sandboxAmountMinorUnits?"refunded":"review");
        assert.equal(await txBalance(second,current,"review_suspense"),sandboxAmountMinorUnits-amount);
        assert.equal(await txBalance(second,current,"mover_held"),0);
        assert.equal(await txBalance(second,current,"provider_clearing"),-(sandboxAmountMinorUnits-amount-1500));
        assert.equal(await txBalance(second,current,"provider_fee"),-1500,"Neo retains the provider fee expense after refund");
        const journals=await second.query<{debit_total:string;credit_total:string}>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_id=$1",[reward.id]);
        assert.equal(journals.length,3);assert.ok(journals.every(j=>Number(j.debit_total)===Number(j.credit_total)));
        assert.ok((await second.queryOne("SELECT journal_id FROM homes_reward_adjustments"))?.journal_id);
      }finally{await second.close();}
    }finally{await f.db.close();}
  }
});

test("opened and won disputes hold funds; final partial losses and refunds reverse the original allocation only once",async(context)=>{
  const f=await distanceMoverFixture();checkoutMock(context);
  const provider=createHomesRewardSandboxPaymentProvider({secretKey:secret});
  try{
    const review=await reviewed(f);await handedOver(f,review.rewardId);
    await initializeHomesRewardPayment(f.db,{...f.seeker,rewardId:review.rewardId,acceptedDigest:review.digest,environment:"test",provider,evidence:fixtureEvidence,callbackUrl:"http://localhost:8099/return"});
    const reward=await getHomesMoverReward(f.db,f.tenantId,review.rewardId);
    await processSigned(f,provider,callback(reward.provider_reference!,reward.id));
    const dispute=(id:string,event:string,amount:number,resolution?:string)=>signEvent({event,data:{id,refund_amount:amount,currency:"NGN",resolution,transaction:{reference:reward.provider_reference}}});
    await processSigned(f,provider,dispute("won-case","charge.dispute.create",sandboxAmountMinorUnits));
    await processSigned(f,provider,dispute("won-case","charge.dispute.resolve",sandboxAmountMinorUnits,"won"));
    assert.equal(await txBalance(f.db,reward,"mover_held"),sandboxAmountMinorUnits);
    assert.equal((await getHomesMoverReward(f.db,f.tenantId,reward.id)).payment_status,"review");
    const loss=dispute("lost-case","charge.dispute.resolve",sandboxAmountMinorUnits/4,"lost");
    await processSigned(f,provider,loss);await processSigned(f,provider,loss);
    assert.equal(await txBalance(f.db,reward,"mover_held"),sandboxAmountMinorUnits*3/4);
    await processSigned(f,provider,signEvent({event:"refund.processed",data:{id:"other-refund",transaction_reference:reward.provider_reference,amount:sandboxAmountMinorUnits/4,currency:"NGN"}}));
    await processSigned(f,provider,dispute("accepted-case","charge.dispute.resolve",sandboxAmountMinorUnits/2,"merchant-accepted"));
    assert.equal(await txBalance(f.db,reward,"mover_held"),0);assert.equal(await txBalance(f.db,reward,"provider_clearing"),0);
    assert.equal((await getHomesMoverReward(f.db,f.tenantId,reward.id)).payment_status,"refunded");
    const reversed=await homesMoverThankYouStatus(f.db,{...f.seeker,rewardId:reward.id,evidence:fixtureEvidence});
    assert.equal(reversed.seekerState,"refunded");assert.match(reversed.explanation,/payment was reversed/i);assert.doesNotMatch(reversed.explanation,/confirmed a refund/i);
    await processSigned(f,provider,dispute("excess-case","charge.dispute.resolve",sandboxAmountMinorUnits,"lost"));
    assert.equal(await txBalance(f.db,reward,"mover_held"),0,"an overlapping loss cannot debit the original allocation twice");
    assert.equal((await f.db.queryOne("SELECT review_required FROM homes_reward_adjustments WHERE provider_case_reference='excess-case'"))?.review_required,true);
    assert.ok((await getHomesMoverReward(f.db,f.tenantId,reward.id)).reversal_journal_id,"historical reversal remains posted while a later adjustment needs review");
    const held=await homesMoverThankYouStatus(f.db,{...f.seeker,rewardId:reward.id,evidence:fixtureEvidence});
    assert.equal(held.seekerState,"disputed");assert.equal(held.moverState,"under_review");assert.match(held.explanation,/needs review/i);
    const journals=await f.db.query<{debit_total:string;credit_total:string}>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_id=$1",[reward.id]);
    assert.equal(journals.length,4);assert.ok(journals.every(j=>Number(j.debit_total)===Number(j.credit_total)));
  }finally{await f.db.close();}
});
