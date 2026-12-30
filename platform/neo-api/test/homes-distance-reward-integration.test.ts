import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAppServer } from "../src/entry/dev-server";
import { createUser } from "../src/commerce/commerce";
import { approveHomesStaffHandoff } from "../src/homes/homes-staff-authorization";
import { insertAdminSession } from "./homes-erasure-fixture";
import { reconcileFinancialPeriod } from "../src/shared/finance/reconciliation";
import type { RuntimeEnv } from "../src/shared/env";
import { distanceMoverFixture, sandboxAmountMinorUnits, seedHomesRewardInspection } from "./homes-distance-mover-fixture";

for (const mockPayments of [true, false]) test(mockPayments
  ? "mock payment mode never initializes a real sandbox checkout even when a TEST key exists"
  : "actual app routing resolves canonical accounts and the durable worker allocates a signed sandbox capture", async (context) => {
  const f=await distanceMoverFixture();
  const key="sk_test_integration_offline_only";
  const env:RuntimeEnv={APP_ENV:"local",APP_URL:"http://127.0.0.1:18092",HOMES_ENABLED:true,RUN_LIVE_INTEGRATION_TESTS:false,
    MOCK_WHATSAPP_PROVIDER:true,MOCK_AI_PROVIDER:true,MOCK_PAYMENT_PROVIDER:mockPayments,MOCK_LOGISTICS_PROVIDER:true,MOCK_IDENTITY_PROVIDER:true,MOCK_UPLOAD_PROVIDER:true,
    AUTH_SESSION_SECRET:"local-integration-fixture-only",PAYSTACK_SECRET_KEY:key,CLOSED_BETA_REAL_MONEY_ENABLED:false,PAYOUT_TRANSFERS_ENABLED:false};
  let workerEnabled=false;
  const server=createAppServer({db:f.db,env,workerEnabled:()=>workerEnabled,rateLimitNow:()=>new Date("2026-12-22T09:00:00.000Z")});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const base=`http://127.0.0.1:${address.port}`;
  // Staff authority needs an explicit proof; a web session carries it in the Homes-scoped cookie.
  const staffCookies=new Map<string,string>();
  const request=async(path:string,body?:unknown,token?:string)=>{
    const response=await fetch(base+path,{method:body===undefined?"GET":"POST",headers:{"content-type":"application/json",...(token?{authorization:`Bearer ${token}`}:{}),...(token&&staffCookies.has(token)?{cookie:staffCookies.get(token)!}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {response,data:await response.json() as any};
  };
  const signIn=async(phone:string)=>{
    const challenge=await request("/api/homes/auth/challenge",{phone});assert.equal(challenge.response.status,200);
    const result=await request("/api/homes/auth/verify",{challengeId:challenge.data.challengeId,code:challenge.data.verificationCodePreview,platform:"native"});
    assert.equal(result.response.status,200);return result.data.token as string;
  };
  const fetchOriginal=globalThis.fetch;
  let checkouts=0;
  context.mock.method(globalThis,"fetch",async(input:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    if(String(input).startsWith("https://api.paystack.co/transaction/initialize")){
      checkouts++;const body=JSON.parse(String(init?.body));
      return Response.json({status:true,data:{reference:body.reference,authorization_url:"https://checkout.paystack.com/offline-integration-fixture"}});
    }
    return fetchOriginal(input,init);
  });
  try {
    for(const [id,phone] of [[f.seeker.participantId,"+2348000001931"],[f.mover.participantId,"+2348000001932"]])
      await f.db.execute("UPDATE homes_participants SET canonical_phone=$1 WHERE id=$2",[phone,id]);
    const operator=await createUser(f.db,{phoneNumber:"+2348000001934",roles:["ops_admin"]});
    const seeker=await signIn("08000001931"),mover=await signIn("08000001932"),ops=await signIn("08000001934");
    assert.equal((await request("/api/homes/mover-rewards/staff/declaration",{listingId:f.listingId,matchId:f.matchId,decision:"verify",currentOccupancyConfirmed:true,sourceEventId:"ops-without-proof"},ops)).response.status,403);
    const verifier=randomBytes(32).toString("base64url");
    const staged=await request("/api/homes/staff/handoff",{verifierHash:createHash("sha256").update(verifier).digest("hex")},ops);assert.equal(staged.response.status,200);
    await approveHomesStaffHandoff(f.db,{handoffId:staged.data.handoffId,adminSessionId:await insertAdminSession(f.db,operator.id)});
    const redeemed=await request(`/api/homes/staff/handoff/${staged.data.handoffId}/redeem`,{verifier},ops);assert.equal(redeemed.response.status,200);
    staffCookies.set(ops,redeemed.response.headers.get("set-cookie")!.split(";")[0]!);
    assert.equal((await request("/api/homes/workplace")).response.status,401);
    const workplace=await fetch(base+"/api/homes/workplace",{method:"PUT",headers:{"content-type":"application/json",authorization:`Bearer ${seeker}`},body:JSON.stringify({label:"Private office",source:"manual",point:{latitude:9.0676,longitude:7.421},expectedVersion:0,sourceEventId:"save-workplace"})});
    assert.equal(workplace.status,200);
    assert.equal((await request("/api/homes/workplace",undefined,mover)).data.workplace.label,null);
    await seedHomesRewardInspection(f);
    assert.equal((await request(`/api/homes/mover-rewards/offer?matchId=${f.matchId}`,undefined,mover)).data.available,false);
    assert.equal((await request("/api/homes/mover-rewards/staff/declaration",{listingId:f.listingId,matchId:f.matchId,decision:"verify",currentOccupancyConfirmed:true,sourceEventId:"ops"},ops)).response.status,200);
    assert.equal((await request(`/api/homes/mover-rewards/offer?matchId=${f.matchId}`,undefined,seeker)).data.available,true);
    const review=await request("/api/homes/mover-rewards/reviews",{matchId:f.matchId,sourceEventId:"review"},seeker);assert.equal(review.response.status,200);
    const rewardId=review.data.rewardId;
    assert.equal(review.data.disclosure.thankYouMinorUnits,sandboxAmountMinorUnits);
    assert.equal((await request("/api/homes/mover-rewards/accept",{rewardId,digest:review.data.digest,accepted:true,sourceEventId:"accept"},seeker)).response.status,200);
    await f.introduce();
    const handover=await request(`/api/homes/mover-rewards/handover?rewardId=${rewardId}`,undefined,seeker);assert.equal(handover.response.status,200);
    const pay=()=>request("/api/homes/mover-rewards/payment",{rewardId,digest:review.data.digest},seeker);
    assert.notEqual((await pay()).response.status,200);
    for(const [token,sourceEventId] of [[seeker,"seeker"],[mover,"mover"]])
      assert.equal((await request("/api/homes/mover-rewards/handover/confirm",{rewardId,handoverDigest:handover.data.handoverDigest,confirmed:true,sourceEventId},token)).response.status,200);
    if (mockPayments) {
      const blocked = await pay();
      assert.equal(blocked.response.status, 503);
      assert.equal(blocked.data.error, "sandbox_unavailable");
      assert.equal(checkouts, 0);
      assert.equal((await f.db.queryOne<{ count: number }>("SELECT COUNT(*)::integer AS count FROM homes_reward_payment_attempts"))?.count, 0);
      return;
    }
    assert.equal((await pay()).data.status,"pending");assert.equal((await pay()).data.status,"pending");assert.equal(checkouts,1);
    const reward=await f.db.queryOne<{provider_reference:string}>("SELECT provider_reference FROM homes_mover_rewards WHERE id=$1",[rewardId]);
    const raw=JSON.stringify({event:"charge.success",data:{id:"offline-integration-charge",reference:reward!.provider_reference,status:"success",amount:sandboxAmountMinorUnits,fees:0,currency:"NGN",metadata:{orderId:rewardId,orderNumber:reward!.provider_reference},paid_at:new Date().toISOString()}});
    const callback=async(signature:string)=>fetch(base+"/api/homes/mover-rewards/provider/paystack",{method:"POST",headers:{"content-type":"application/json","x-paystack-signature":signature},body:raw});
    for (let attempt = 0; attempt < 20; attempt++) {
      const invalid = await callback("invalid");
      assert.equal(invalid.status, 400);
      await invalid.arrayBuffer();
    }
    const throttled = await callback("invalid");
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "60");
    await throttled.arrayBuffer();
    const signature=createHmac("sha512",key).update(raw).digest("hex");
    const [accepted, invalidDuringReceipt] = await Promise.all([callback(signature), callback("invalid")]);
    assert.equal(accepted.status, 200);
    assert.equal(invalidDuringReceipt.status, 429);
    await accepted.arrayBuffer();
    await invalidDuringReceipt.arrayBuffer();
    assert.equal((await request(`/api/homes/mover-rewards/status?rewardId=${rewardId}`,undefined,seeker)).data.seekerState,"secure_payment_pending");
    workerEnabled=true;
    let state="";
    for(let attempt=0;attempt<100;attempt++){
      state=(await request(`/api/homes/mover-rewards/status?rewardId=${rewardId}`,undefined,seeker)).data.seekerState;
      if(state==="payment_confirmed")break;await delay(25);
    }
    assert.equal(state,"payment_confirmed");assert.equal((await callback(signature)).status,200);
    const ledger=await request(`/api/homes/mover-rewards/staff/ledger?rewardId=${rewardId}`,undefined,ops);
    assert.equal(ledger.response.status,200);assert.equal(ledger.data.balanced,true);assert.equal(ledger.data.transactions.length,1);
    const balance=await request(`/api/homes/mover-rewards/balance?rewardId=${rewardId}`,undefined,mover);
    assert.equal(balance.data.eligibleMinorUnits,0);assert.ok(balance.data.blockers.includes("settled_funds_required"));assert.equal(balance.data.productionEnabled,false);
    assert.ok(balance.data.blockers.includes("homes_recipient_contract_required"));
    assert.ok(balance.data.blockers.includes("registered_business_required"));
    assert.ok(balance.data.blockers.includes("payout_mode_disabled"));assert.ok(balance.data.blockers.includes("payout_transfers_disabled"));
    assert.equal(balance.data.blockers.includes("verified_identity_required"),false,"actual canonical verification records are read");
    assert.equal(balance.data.blockers.includes("reconciliation_divergence"),false);
    await reconcileFinancialPeriod(f.db,{actor:{actorType:"system",actorId:"fixture-reconciliation"},environment:"sandbox-fixture",provider:"paystack",currency:"NGN",
      periodStart:"2026-01-01T00:00:00.000Z",periodEnd:"2026-01-02T00:00:00.000Z",providerOpeningBalance:0,providerMovementTotal:1,providerClosingBalance:1,
      providerReference:"fictional-divergence",operationsOwnerId:operator.id,evidence:{fixture:true}});
    const held=await request(`/api/homes/mover-rewards/balance?rewardId=${rewardId}`,undefined,mover);
    assert.ok(held.data.blockers.includes("reconciliation_divergence"));assert.equal(held.data.eligibleMinorUnits,0);
    assert.equal((await request("/api/homes/mover-rewards/problem",{rewardId,digest:review.data.digest,confirmed:true,sourceEventId:"introduction-dispute"},mover)).response.status,200);
    const disputed=await request(`/api/homes/mover-rewards/handover?rewardId=${rewardId}`,undefined,seeker);
    assert.notEqual(disputed.response.status,200,"canonical introduction dispute holds handover");
    assert.notEqual((await pay()).response.status,200,"a disputed introduction cannot collect another payment");
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await f.db.close();}
});
