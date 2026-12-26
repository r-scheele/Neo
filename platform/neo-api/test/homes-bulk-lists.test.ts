import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { homesPropertyDetail } from "../src/homes/homes-renter-journey";
import type { HomesMobileSession } from "../src/homes/homes-mobile-auth";
import { inspectionListingContext, listerInspectionArrangements } from "../src/homes/mobile-inspection-trust/arrangements";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { connectionListingSummary, listInterestedPeople, listIntroducedConnections, listSeekerInterestRequests, loadConnectionRequest } from "../src/homes/mobile-connections/projections";
import type { HomesConnectionsScope } from "../src/homes/mobile-connections/types";
import { buildMatchesScreen, buildMatchExplanationCard, listMatchProjections } from "../src/homes/mobile-search-agent/service";
import { seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

const NOW = "2026-08-03T10:00:00.000Z";
const scopeOf = (participantId: string): HomesConnectionsScope => ({ tenantId: TENANT, participantId, conversationIdentity: `test:${participantId}`, displayName: null });

/** Listings from..to of one lister. Each has one interest from the same seeker and one introduction to a person of its own. */
async function grow(db: AppDatabase, listingId: string, seekerId: string, from: number, to: number) {
  const run = (sql: string, params: unknown[] = [], join = "") => db.execute(`${sql} FROM generate_series(${from},${to}) n ${params.length ? "JOIN homes_listings l ON l.id=$1" : ""} ${join}`, params);
  await run(`INSERT INTO homes_participants(id,tenant_id,canonical_phone,source_channel,created_at,updated_at,erased_at)
    SELECT 'person-'||n,'${TENANT}','+23480700'||lpad(n::text,5,'0'),'whatsapp','${NOW}','${NOW}',CASE WHEN n%4=0 THEN '${NOW}' END`);
  await run(`INSERT INTO homes_mobile_privacy_settings(tenant_id,participant_id,contact_visible_after_introduction,updated_at) SELECT '${TENANT}','person-'||n,n%4<>1,'${NOW}'`);
  await run(`INSERT INTO homes_listings SELECT (jsonb_populate_record(l,jsonb_build_object('id','listing-'||n,'source_event_id','listing-'||n,'updated_at','${NOW}','expires_at',NULL,
    'rental_costs_json',CASE WHEN n%3=0 THEN l.rental_costs_json END))).*`, [listingId]);
  // Added in the reverse of their label order: the lists follow the order the lister added them.
  await db.execute(`INSERT INTO homes_listing_fees(id,tenant_id,listing_id,owner_participant_id,label,amount_minor_units,currency,cadence,due_timing,upfront_periods,refundable,source_event_id,created_at,updated_at)
    SELECT 'fee-'||n||'-'||k,'${TENANT}','listing-'||n,l.owner_participant_id,(ARRAY['water','legal','agency'])[k],n*1000+k,'NGN',(ARRAY['one_time','annual','unknown'])[k],(ARRAY['upfront','upfront','later'])[k],CASE k WHEN 2 THEN 1 END,CASE k WHEN 1 THEN TRUE END,'fee-'||k,'2026-08-0'||k||'T00:00:00.000Z','${NOW}'
    FROM generate_series(${from},${to}) n CROSS JOIN generate_series(1,3) k JOIN homes_listings l ON l.id=$1`, [listingId]);
  await run(`INSERT INTO homes_inspection_arrangements(tenant_id,listing_id,available,access_note,viewing_charge_index,listing_version,version,updated_at)
    SELECT '${TENANT}','listing-'||n,n%4<>0,'note '||n,0,l.version+CASE WHEN n%5=0 THEN 1 ELSE 0 END,1,'${NOW}'`, [listingId]);
  // The same listing id under another tenant must never be picked up.
  await run(`INSERT INTO homes_inspection_arrangements(tenant_id,listing_id,available,access_note,listing_version,updated_at) SELECT 'another-tenant','listing-'||n,TRUE,'foreign note',1,'${NOW}'`);
  for (const [name, person, status] of [["sent", "$2", "interested"], ["met", "'person-'||n", "introduced"]] as const) {
    const params = name === "sent" ? [listingId, seekerId] : [listingId];
    await run(`INSERT INTO homes_search_subscriptions(id,tenant_id,participant_id,conversation_identity,source_route_id,source_event_id,status,notification_consent,notification_consent_at,notification_consent_event_id,version,created_at,updated_at)
      SELECT '${name}-s-'||n,'${TENANT}',${person},'test','homes-primary','${name}-s-'||n,'active',TRUE,'${NOW}','consent',1,'${NOW}','${NOW}'`, params);
    await run(`INSERT INTO homes_matches(id,tenant_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,lister_participant_id,status,eligibility_digest,reason_json,annual_total_minor_units,created_at,updated_at)
      SELECT '${name}-m-'||n,'${TENANT}','listing-'||n,l.version,'${name}-s-'||n,1,${person},l.owner_participant_id,'${status}','digest','["area"]',1000,'${NOW}','${NOW}'`, params);
    await run(`INSERT INTO homes_interests(id,tenant_id,match_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,status,review_digest,expressed_at,created_at,updated_at)
      SELECT '${name}-i-'||n,'${TENANT}','${name}-m-'||n,'listing-'||n,l.version,'${name}-s-'||n,1,${person},'expressed','digest','${NOW}','${NOW}','${NOW}'`, params);
  }
  await run(`INSERT INTO homes_introductions(id,tenant_id,match_id,interest_id,listing_id,subscription_id,seeker_participant_id,lister_participant_id,status,introduction_digest,introduced_at,created_at,disclosure_revoked_at)
    SELECT 'intro-'||n,'${TENANT}','met-m-'||n,'met-i-'||n,'listing-'||n,'met-s-'||n,'person-'||n,l.owner_participant_id,'introduced','intro-'||n,'${NOW}','${NOW}',CASE WHEN n%4=2 THEN '${NOW}' END`, [listingId]);
  // None of these may change what the lister sees: everyone also shares with somebody else, and has records in another tenant that say the opposite.
  await run(`INSERT INTO homes_matches SELECT (jsonb_populate_record(m,jsonb_build_object('id','other-m-'||n,'listing_version',m.listing_version+1,'lister_participant_id',$2::text))).*`, [listingId, seekerId], "JOIN homes_matches m ON m.id='met-m-'||n");
  await run(`INSERT INTO homes_interests SELECT (jsonb_populate_record(i,jsonb_build_object('id','other-i-'||n,'match_id','other-m-'||n))).*`, [listingId], "JOIN homes_interests i ON i.id='met-i-'||n");
  for (const [tenant, other] of [[TENANT, "$2"], ["another-tenant", "l.owner_participant_id"]] as const) {
    await run(`INSERT INTO homes_introductions(id,tenant_id,match_id,interest_id,listing_id,subscription_id,seeker_participant_id,lister_participant_id,status,introduction_digest,introduced_at,created_at)
      SELECT '${tenant}-'||n,'${tenant}','other-m-'||n,'other-i-'||n,'listing-'||n,'met-s-'||n,'person-'||n,${other},'introduced','${tenant}-'||n,'${NOW}','${NOW}'`, tenant === TENANT ? [listingId, seekerId] : [listingId]);
  }
  await run(`INSERT INTO homes_mobile_privacy_settings(tenant_id,participant_id,contact_visible_after_introduction,updated_at) SELECT 'another-tenant','person-'||n,n%4=1,'${NOW}'`);
}

test("Homes lists read a fixed number of statements and show what one-row reads show", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000009901", "Gwarinpa, Abuja");
    await db.execute("UPDATE homes_listings SET expires_at = NULL WHERE id = $1", [listing.id]);
    const seeker = (await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000009902" })).id;
    const lister = listing.ownerParticipantId;
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: lister });
    const session = { tenantId: TENANT, participantId: seeker } as HomesMobileSession;
    let statements = 0;
    const counted = new Proxy(db, { get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => { if (key === "query" || key === "queryOne") statements += 1; return value.apply(target, args); };
    } });
    const lists = {
      arrangements: () => listerInspectionArrangements(counted, actor),
      matches: () => buildMatchesScreen(counted, session),
      sent: () => listSeekerInterestRequests(counted, scopeOf(seeker)),
      people: () => listInterestedPeople(counted, scopeOf(lister)),
      connections: () => listIntroducedConnections(counted, scopeOf(lister)),
    };
    const count = async () => {
      const result: Record<string, number> = {};
      for (const [name, read] of Object.entries(lists)) { statements = 0; await read(); result[name] = statements; }
      return result;
    };
    await grow(db, listing.id, seeker, 1, 2);
    const small = await count();
    await grow(db, listing.id, seeker, 3, 12);
    assert.deepEqual(await count(), small, "more rows must not mean more statements");
    assert.deepEqual(small, { arrangements: 4, matches: 3, sent: 2, people: 2, connections: 3 });

    const arrangements = await lists.arrangements();
    assert.equal(arrangements.listings.length, 13);
    for (const item of arrangements.listings) assert.deepEqual(item, await inspectionListingContext(db, actor, item.listingId));
    assert.doesNotMatch(JSON.stringify(arrangements), /foreign note/);

    const projections = await listMatchProjections(db, session);
    assert.equal(projections.length, 12);
    const cards = [];
    for (const projection of projections) cards.push(buildMatchExplanationCard(projection, await homesPropertyDetail(db, session, projection.id)));
    assert.deepEqual((await lists.matches()).cards, cards);

    const [sent, people, connections] = [await lists.sent(), await lists.people(), await lists.connections()];
    assert.deepEqual([sent.length, people.length, connections.length], [12, 24, 12]);
    for (const [viewer, rows] of [[seeker, sent], [lister, people], [lister, connections]] as const) for (const row of rows) {
      assert.deepEqual(row.listing, await connectionListingSummary(db, scopeOf(viewer), (await loadConnectionRequest(db, TENANT, row.interestId))!));
    }
    const fees = sent.find((request) => request.listing.listingId === "listing-1")!.listing.upfront.lines.filter((line) => /^(water|legal|agency)/.test(line));
    assert.deepEqual(fees.map((line) => line.split(":")[0]), ["water", "legal", "agency"]);
    assert.doesNotMatch(JSON.stringify([arrangements, cards, sent, people, connections]), /latitude|longitude|9\.0765|7\.3986/);
    assert.doesNotMatch(JSON.stringify([sent, people]), /\+234/);
    // One list mixes every contact state: erased, hidden by the owner, disclosure revoked, and shared.
    for (const connection of connections) {
      const n = Number(connection.interestId.split("-").at(-1));
      assert.equal(connection.otherPartyPhone, n % 4 === 3 ? `+23480700${String(n).padStart(5, "0")}` : null);
      assert.deepEqual(connection.contact, { visible: n % 4 === 3, canonicalPhone: connection.otherPartyPhone, basis: n % 4 === 3 ? "completed_introduction" : "not_authorized" });
    }
  } finally { await db.close(); }
});
