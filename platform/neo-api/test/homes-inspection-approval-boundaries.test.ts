import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { agentCoversArea, listEligibleInspectionAgents, registerInspectionAgent } from "../src/homes/mobile-inspection-trust/agents";
import { assignInspectionAgent, confirmInspectionBooking, getInspectionBooking, getInspectionRequest, requestInspection, rescheduleInspectionBooking } from "../src/homes/mobile-inspection-trust/requests";
import { handleInspectionTrustRequest } from "../src/homes/mobile-inspection-trust/routes";
import { staffInspectionRequests } from "../src/homes/mobile-staff-operations/inspections";
import { NOW, seedAgent, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

test("recorded district coverage cannot be widened by a city or partial-name match", () => {
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Wuse" }, "Jabi, Abuja"), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Wuse" }, "Jabi, Abuja near Wuse market"), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Wuse" }, "Jabi, Abuja, Wuse"), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Jabi" }, "Jabi, Abuja near Wuse"), true);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Wuse 2" }, "Wuse 2, Abuja near Jabi"), true);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Abuja" }, "Jabi near Abuja"), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Jabi" }, "Jabia, Abuja"), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Jabi" }, "Jabi, Abuja near FMC"), true);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Abuja" }, "Jabi, Abuja"), true);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "Abuja" }, null), false);
  assert.equal(agentCoversArea({ city: "Abuja", serviceArea: "*" }, "Ikeja, Lagos"), true);
});

test("listing inspection supply rechecks area and approved service for discovery, offer, request and confirmation", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000072001", "Jabi, Abuja near Wuse market");
    const supply = await seedAgent(db, { phone: "+2348000072010", name: "Ibrahim Lawal", city: "Abuja", serviceArea: "Wuse", fee: 0 });
    const person = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000072011", now: NOW });
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: person.id });
    const pending = await requestInspection(db, actor, { listingId: listing.id, scope: "Check the listing condition", sourceEventId: "pending", traceId: "pending", now: NOW });
    const offer = (key: string, version: number) => assignInspectionAgent(db, supply.staff, { requestId: pending.id, agentId: supply.agent.id, expectedAgentVersion: version, sourceEventId: key, traceId: key, now: NOW });
    assert.deepEqual(await listEligibleInspectionAgents(db, { tenantId: TENANT, listingId: listing.id, now: NOW }), []);
    await assert.rejects(() => offer("wrong-area", supply.agent.version), /eligible|cover/i);
    await assert.rejects(() => requestInspection(db, actor, { listingId: listing.id, agentId: supply.agent.id, scope: "Check condition", sourceEventId: "wrong-area-request", traceId: "wrong-area-request", now: NOW }), /eligible|cover/i);

    let agent = await registerInspectionAgent(db, supply.staff, { ...supply.agent, status: "active", serviceArea: "Jabi", now: NOW });
    const quoted = await requestInspection(db, actor, { listingId: listing.id, agentId: agent.id, scope: "Check condition", sourceEventId: "quoted", traceId: "quoted", now: NOW });
    agent = await registerInspectionAgent(db, supply.staff, { ...agent, status: "active", serviceArea: "Wuse", now: NOW });
    const confirm = async (key: string) => confirmInspectionBooking(db, actor, { requestId: quoted.id, slotId: supply.slots[0].id, expectedQuoteVersion: (await getInspectionRequest(db, actor, quoted.id)).quote!.quoteVersion, sourceEventId: key, traceId: key, now: NOW });
    await assert.rejects(() => confirm("changed-area"), /eligible|cover/i);
    agent = await registerInspectionAgent(db, supply.staff, { ...agent, status: "active", serviceArea: "Jabi", services: ["condition_report"], now: NOW });
    assert.deepEqual(await listEligibleInspectionAgents(db, { tenantId: TENANT, listingId: listing.id, now: NOW }), []);
    await assert.rejects(() => offer("wrong-service", agent.version), /eligible|service/i);
    await assert.rejects(() => confirm("changed-service"), /eligible|service/i);
    await assert.rejects(() => requestInspection(db, actor, { listingId: listing.id, agentId: agent.id, scope: "Check condition", sourceEventId: "wrong-service-request", traceId: "wrong-service-request", now: NOW }), /eligible|service/i);
    const staffActor = { tenantId: TENANT, role: "ops_admin" as const, userId: "ops-review", sessionId: "ops-session", phoneNumber: "+2348000072020" };
    const requests = await staffInspectionRequests(db, staffActor);
    assert.deepEqual(requests.find(request => request.id === pending.id)?.eligibleAgentIds, []);
    agent = await registerInspectionAgent(db, supply.staff, { ...agent, status: "active", services: ["listing_inspection"], now: NOW });
    assert.deepEqual((await staffInspectionRequests(db, staffActor)).find(request => request.id === pending.id)?.eligibleAgentIds, [agent.id]);
  } finally { await db.close(); }
});

test("legacy staff mutation routes cannot bypass the reviewed staff action", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const supply = await seedAgent(db, { phone: "+2348000072110", name: "Chika Okoro", city: "Abuja", serviceArea: "Jabi", fee: 0 });
    for (const path of ["/operations/agents", `/operations/agents/${supply.agent.id}/slots`]) {
      const response = await handleInspectionTrustRequest(db, new Request(`http://local/api/homes/inspection-trust${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { actor: { tenantId: TENANT, staffRole: "operations" } });
      assert.equal(response, undefined, "unreviewed write endpoint must not remain registered");
    }
    assert.equal(Number((await db.queryOne<{ count: string | number }>("SELECT COUNT(*) AS count FROM homes_inspection_agent_slots WHERE agent_id=$1", [supply.agent.id]))?.count), 3);
  } finally { await db.close(); }
});

test("rescheduling rechecks current area and service approval without changing the saved booking on denial", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000072201", "Jabi, Abuja near Wuse");
    const supply = await seedAgent(db, { phone: "+2348000072210", name: "Aisha Musa", city: "Abuja", serviceArea: "Jabi", fee: 0 });
    const person = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000072211", now: NOW });
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: person.id });
    const request = await requestInspection(db, actor, { listingId: listing.id, agentId: supply.agent.id, scope: "Check apartment condition", sourceEventId: "request", traceId: "request", now: NOW });
    const { booking } = await confirmInspectionBooking(db, actor, { requestId: request.id, slotId: supply.slots[0].id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "booking", traceId: "booking", now: NOW });
    const move = (key: string) => rescheduleInspectionBooking(db, actor, { bookingId: booking.id, slotId: supply.slots[1].id, sourceEventId: key, traceId: key, now: NOW });
    let agent = await registerInspectionAgent(db, supply.staff, { ...supply.agent, status: "active", serviceArea: "Wuse", now: NOW });
    await assert.rejects(() => move("wrong-area"), /eligible|cover/i);
    agent = await registerInspectionAgent(db, supply.staff, { ...agent, status: "active", serviceArea: "Jabi", services: ["condition_report"], now: NOW });
    await assert.rejects(() => move("wrong-service"), /eligible|service/i);
    assert.equal((await getInspectionBooking(db, actor, booking.id)).slotId, supply.slots[0].id);
    await registerInspectionAgent(db, supply.staff, { ...agent, status: "active", services: ["listing_inspection"], now: NOW });
    assert.equal((await move("current-approval")).slotId, supply.slots[1].id);
  } finally { await db.close(); }
});
