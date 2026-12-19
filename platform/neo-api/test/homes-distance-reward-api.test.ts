import { grantHomesStaffProof } from "./homes-erasure-fixture";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type { HomesRewardStaffScope } from "../src/homes/homes-mover-rewards";
import { handleHomesDistanceRewardRequest, type HomesDistanceRewardDependencies } from "../src/homes/homes-distance-reward-api";
import { homesWorkplace } from "../src/homes/homes-workplaces";
import { distanceMoverFixture, fixtureEvidence } from "./homes-distance-mover-fixture";

async function apiFixture() {
  const f = await distanceMoverFixture();
  const deps: HomesDistanceRewardDependencies = { db: f.db, environment: "test", allowedOrigins: ["http://localhost:8099"],
    resolvePrincipal: async () => ({ ...f.seeker, verified: true, transport: "bearer" }),
    findPlaces: async () => [{ id: "fixture-jabi", label: "Jabi near FMC, Abuja (fixture)", point: { latitude: 9.0676, longitude: 7.421 }, attribution: "Fictional location fixture" }],
    evidence: fixtureEvidence, paymentReturnUrl: "http://localhost:8099/return" };
  const request = (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) => new Request(`http://localhost:9099/api/homes/${path}`, {
    method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { ...f, deps, request };
}

test("saved unsafe sandbox disclosures fail closed in list and status without rewriting signed records", async () => {
  const f = await apiFixture();
  try {
    const prepared = await handleHomesDistanceRewardRequest(f.request("mover-rewards/reviews", "POST", { matchId: f.matchId, sourceEventId: "private-review" }), f.deps);
    assert.equal(prepared?.status, 200);
    const review = await prepared!.json() as { rewardId: string; disclosure: Record<string, unknown> };
    assert.equal((await handleHomesDistanceRewardRequest(f.request("mover-rewards"), f.deps))?.status, 200);
    for (const label of ["1 bedroom flat at 12 Secret Street, Jabi, Abuja", "Apartment, Flat B, Secret Close, Jabi, Abuja", "Apartment, Apartment at ten Secret Street, Jabi, Abuja"]) {
      const unsafe = JSON.stringify({ ...review.disclosure, publicApartmentLabel: label });
      await f.db.execute("UPDATE homes_mover_rewards SET disclosure_json=$1 WHERE id=$2", [unsafe, review.rewardId]);
      const before = await f.db.queryOne("SELECT disclosure_json,disclosure_digest FROM homes_mover_rewards WHERE id=$1", [review.rewardId]);
      for (const path of ["mover-rewards", `mover-rewards/status?rewardId=${review.rewardId}`]) {
        const refused = await handleHomesDistanceRewardRequest(f.request(path), f.deps);
        assert.equal(refused?.status, 409);
        assert.doesNotMatch(await refused!.text(), /Secret Street|Secret Close|12 Secret/);
      }
      assert.deepEqual(await f.db.queryOne("SELECT disclosure_json,disclosure_digest FROM homes_mover_rewards WHERE id=$1", [review.rewardId]), before);
    }
  } finally { await f.db.close(); }
});

test("workplace API resolves the account from the session and ignores body/query account IDs", async () => {
  const f = await apiFixture();
  try {
    let response = await handleHomesDistanceRewardRequest(f.request("workplace", "PUT", { label: "My workplace", source: "manual", expectedVersion: 0, sourceEventId: "save",
      participantId: f.mover.participantId, tenantId: "other-tenant", point: { latitude: 9.0676, longitude: 7.421 } }), f.deps);
    assert.equal(response?.status, 200);
    assert.equal((await homesWorkplace(f.db, f.seeker)).label, "My workplace");
    assert.equal((await homesWorkplace(f.db, f.mover)).label, null);
    response = await handleHomesDistanceRewardRequest(f.request(`workplace?participantId=${f.seeker.participantId}`), { ...f.deps, resolvePrincipal: async () => ({ ...f.mover, verified: true, transport: "bearer" }) });
    assert.equal((await response!.json() as { workplace: { label: string | null } }).workplace.label, null);
    response = await handleHomesDistanceRewardRequest(f.request("workplace"), { ...f.deps, resolvePrincipal: async () => null });
    assert.equal(response?.status, 401);
    response = await handleHomesDistanceRewardRequest(f.request("workplace", "DELETE", { expectedVersion: 1, sourceEventId: "delete" }, { origin: "https://untrusted.example" }), f.deps);
    assert.equal(response?.status, 403);
    assert.equal((await homesWorkplace(f.db, f.seeker)).label, "My workplace");
    response = await handleHomesDistanceRewardRequest(f.request("workplace", "DELETE", { expectedVersion: 1, sourceEventId: "delete" }), { ...f.deps, resolvePrincipal: async () => ({ ...f.seeker, verified: true, transport: "cookie" }) });
    assert.equal(response?.status, 403);
  } finally { await f.db.close(); }
});

test("status/payment API keeps thank-you outside Total package, blocks unrelated viewers and never needs a payment key for workplace reads", async () => {
  const f = await apiFixture();
  try {
    const response = await handleHomesDistanceRewardRequest(f.request("mover-rewards/reviews", "POST", { matchId: f.matchId, sourceEventId: "review", amountMinorUnits: 1 }), f.deps);
    assert.equal(response?.status, 200);
    const review = await response!.json() as { rewardId: string; disclosure: { schemaVersion: string; outsideTotalPackage: boolean; thankYouMinorUnits: number } };
    assert.equal(review.disclosure.schemaVersion, "homes-mover-thank-you-v1");
    assert.equal(review.disclosure.outsideTotalPackage, true);
    assert.equal(review.disclosure.thankYouMinorUnits, 100000);
    const status = await handleHomesDistanceRewardRequest(f.request(`mover-rewards/status?rewardId=${review.rewardId}`), f.deps);
    assert.equal(status?.status, 200);
    assert.equal((await status!.json() as { seekerState: string }).seekerState, "not_due_yet");
    const outsider = await handleHomesDistanceRewardRequest(f.request(`mover-rewards/status?rewardId=${review.rewardId}`), { ...f.deps, resolvePrincipal: async () => ({ tenantId: f.tenantId, participantId: f.outsiderId, verified: true, transport: "bearer" }) });
    assert.equal(outsider?.status, 409);
    assert.doesNotMatch(await outsider!.text(), /property_identity|fixture-apartment|participant_id/);
    const payment = await handleHomesDistanceRewardRequest(f.request("mover-rewards/payment", "POST", { rewardId: review.rewardId, digest: "not-accepted" }), f.deps);
    assert.equal(payment?.status, 503);
    const workplace = await handleHomesDistanceRewardRequest(f.request("workplace"), { ...f.deps, environment: "production" });
    assert.equal(workplace?.status, 200);
    const noProd = await handleHomesDistanceRewardRequest(f.request("mover-rewards/reviews", "POST", { matchId: f.matchId, sourceEventId: "prod" }), { ...f.deps, environment: "production" });
    assert.equal(noProd?.status, 409);
  } finally { await f.db.close(); }
});

test("operations can review occupancy; support cannot, and revoked staff sessions stop working", async () => {
  const f = await apiFixture();
  async function staff(role: "ops_admin" | "support_admin"): Promise<HomesRewardStaffScope> {
    const id = randomUUID();
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    const expiry = new Date(Date.now() + 3600000).toISOString();
    const phone = role === "ops_admin" ? "+2348000071001" : "+2348000071002";
    await f.db.execute("INSERT INTO users (id,phone_number,name,roles_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)", [id, phone, role, JSON.stringify([role]), now]);
    const participantId = randomUUID();
    await f.db.execute("INSERT INTO homes_participants (id,tenant_id,canonical_phone,source_channel,user_id,created_at,updated_at) VALUES ($1,$2,$3,'whatsapp',$4,$5,$5)", [participantId, f.tenantId, phone, id, now]);
    await f.db.execute(`INSERT INTO homes_mobile_sessions (id,tenant_id,route_id,participant_id,canonical_phone,token_hash,platform,expires_at,created_at,last_seen_at)
      VALUES ($1,$2,'fixture-homes',$3,$4,$1,'native',$5,$6,$6)`, [sessionId, f.tenantId, participantId, phone, expiry, now]);
    const session = { sessionId, tenantId: f.tenantId, routeId: "fixture-homes", participantId, userId: id };
    const { authorizationId } = await grantHomesStaffProof(f.db, session);
    return { ...session, authorizationId };
  }
  try {
    const ops = await staff("ops_admin");
    const support = await staff("support_admin");
    const request = () => f.request("mover-rewards/staff/declaration", "POST", { listingId: f.listingId, matchId: f.matchId, decision: "verify", currentOccupancyConfirmed: true, sourceEventId: randomUUID() });
    const withStaff = (person: HomesRewardStaffScope): HomesDistanceRewardDependencies => ({ ...f.deps, resolvePrincipal: async () => ({ tenantId: f.tenantId, participantId: person.participantId, verified: true, transport: "bearer", staff: person }) });
    assert.equal((await handleHomesDistanceRewardRequest(request(), withStaff(support)))?.status, 409);
    assert.equal((await handleHomesDistanceRewardRequest(request(), withStaff(ops)))?.status, 200);
    // Synthetic completed rows exercise queue ordering, not payment or verification evidence.
    const reviewResponse=await handleHomesDistanceRewardRequest(f.request("mover-rewards/reviews","POST",{matchId:f.matchId,sourceEventId:"queue-review"}),f.deps);
    const review=await reviewResponse!.json() as {rewardId:string;digest:string};
    assert.equal((await handleHomesDistanceRewardRequest(f.request("mover-rewards/problem","POST",{rewardId:review.rewardId,digest:review.digest,confirmed:true,sourceEventId:"queue-dispute"}),f.deps))?.status,200);
    await f.db.execute(`INSERT INTO homes_reward_policies
      SELECT (jsonb_populate_record(NULL::homes_reward_policies,to_jsonb(p)||jsonb_build_object('version','queue-policy-'||n))).*
      FROM homes_reward_policies p CROSS JOIN generate_series(1,101) n WHERE p.version=(SELECT policy_version FROM homes_mover_rewards WHERE id=$1)`,[review.rewardId]);
    await f.db.execute(`INSERT INTO homes_mover_rewards
      SELECT (jsonb_populate_record(NULL::homes_mover_rewards,to_jsonb(r)||jsonb_build_object('id','queue-reward-'||n,'policy_version','queue-policy-'||n,
        'payment_status','confirmed','payout_status','earned','disputed',FALSE,'updated_at','2000-01-01T00:00:00.000Z'))).*
      FROM homes_mover_rewards r CROSS JOIN generate_series(1,101) n WHERE r.id=$1`,[review.rewardId]);
    const queue=await handleHomesDistanceRewardRequest(f.request("mover-rewards/staff/queue"),withStaff(ops));
    const items=(await queue!.json() as {items:{reward_id:string}[]}).items;
    assert.equal(items.length,100);assert.equal(items[0].reward_id,review.rewardId,"new dispute precedes 101 completed rows");
    await f.db.execute(`INSERT INTO homes_listings
      SELECT (jsonb_populate_record(NULL::homes_listings,to_jsonb(l)||jsonb_build_object('id','queue-listing-'||n,'source_event_id','queue-listing-'||n))).*
      FROM homes_listings l CROSS JOIN generate_series(1,101) n WHERE l.id=$1`,[f.listingId]);
    await f.db.execute(`INSERT INTO homes_matches
      SELECT (jsonb_populate_record(NULL::homes_matches,to_jsonb(m)||jsonb_build_object('id','queue-match-'||n,'listing_id','queue-listing-'||n))).*
      FROM homes_matches m CROSS JOIN generate_series(1,101) n WHERE m.id=$1`,[f.matchId]);
    await f.db.execute(`INSERT INTO homes_mover_declarations
      SELECT (jsonb_populate_record(NULL::homes_mover_declarations,to_jsonb(d)||jsonb_build_object('listing_id','queue-listing-'||n,'updated_at','2000-01-01T00:00:00.000Z'))).*
      FROM homes_mover_declarations d CROSS JOIN generate_series(1,101) n WHERE d.listing_id=$1`,[f.listingId]);
    await f.db.execute("UPDATE homes_mover_declarations SET status='declared' WHERE listing_id=$1",[f.listingId]);
    const declarations=await handleHomesDistanceRewardRequest(f.request("mover-rewards/staff/declarations"),withStaff(ops));
    const people=(await declarations!.json() as {declarations:{listing_id:string}[]}).declarations;
    assert.equal(people.length,100);assert.equal(people[0].listing_id,f.listingId,"new declaration precedes 101 previously verified rows");
    await f.db.execute("UPDATE homes_mobile_sessions SET revoked_at=$1 WHERE id=$2", [new Date().toISOString(), ops.sessionId]);
    assert.equal((await handleHomesDistanceRewardRequest(request(), withStaff(ops)))?.status, 409);
  } finally { await f.db.close(); }
});
