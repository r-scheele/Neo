import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createUser } from "../src/commerce/commerce";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { getInspectionAgent, publishInspectionAgentSlots, registerInspectionAgent } from "../src/homes/mobile-inspection-trust/agents";
import { getInspectionRequest, requestInspection } from "../src/homes/mobile-inspection-trust/requests";
import { staffInspectionActor, staffInspectionAgents, staffInspectionRequests } from "../src/homes/mobile-staff-operations/inspections";
import { findParticipantForStaff } from "../src/homes/mobile-staff-operations/passes";
import { stageStaffOperation, confirmStaffOperation } from "../src/homes/mobile-staff-operations/service";
import type { StaffActor, StaffActionType } from "../src/homes/mobile-staff-operations/types";
import { NOW, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

test("staff approval, availability and offers preserve authority, reviewed versions and the requester's booking choice", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const user = await createUser(db, { phoneNumber: "+2348000001005", name: "Emeka Okafor", roles: ["ops_admin"] });
    const actor: StaffActor = { userId: user.id, phoneNumber: user.phoneNumber, role: "ops_admin", sessionId: "operations-session", tenantId: TENANT };
    const support = { ...actor, role: "support_admin" as const };
    const otherTenant = { ...actor, tenantId: "another-tenant" };
    const person = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000001007", now: NOW });
    const found = await findParticipantForStaff(db, actor, "0800 000 1007");
    assert.equal(found.participantId, person.id);
    assert.match(found.phoneMasked, /007$/);
    await assert.rejects(() => findParticipantForStaff(db, support, "08000001007"), /capability/i);
    await assert.rejects(() => findParticipantForStaff(db, otherTenant, "08000001007"), /No Homes participant/);
    const stage = (actionType: StaffActionType, subjectId: string, options: Record<string, string>) => stageStaffOperation(db, actor, { actionType, subjectId, options, reason: "Reviewed the approved local record", now: NOW, expiresAt: "2026-08-03T10:10:00.000Z" });
    const confirm = (actionType: StaffActionType, subjectId: string, token: string, sourceEventId: string) => confirmStaffOperation(db, actor, { actionType, subjectId, token, sourceEventId, traceId: sourceEventId, now: NOW });
    const profile = { displayName: "Ibrahim Bello", city: "Abuja", serviceArea: "Jabi", services: ["listing_inspection"], languages: ["English"],
      inspectionFeeMinorUnits: 0, feeCadence: "per_inspection", cancellationWindowHours: 24, cancellationFeeMinorUnits: 0,
      scopeSummary: "Condition report on power, water, road access and security, with approved simulation evidence.",
      approvalReference: "rehearsal-approval-04", approvedAt: "2026-08-01T09:00:00.000Z", approvalExpiresAt: "2027-08-01T09:00:00.000Z", status: "active" };
    await assert.rejects(() => stageStaffOperation(db, support, { actionType: "register_inspection_agent", subjectId: person.id, reason: "Denied", options: { profile: JSON.stringify(profile), expectedVersion: "0" }, now: NOW, expiresAt: "2026-08-03T10:10:00.000Z" }), /capability/i);
    const approval = await stage("register_inspection_agent", person.id, { profile: JSON.stringify(profile), expectedVersion: "0" });
    assert.deepEqual(await staffInspectionAgents(db, actor), [], "reviewing must not grant inspector access");
    assert.equal((await resolveInspectionActor(db, { tenantId: TENANT, participantId: person.id })).roles.includes("inspection_agent"), false);
    await assert.rejects(() => confirmStaffOperation(db, otherTenant, { actionType: "register_inspection_agent", subjectId: person.id, token: approval.token, sourceEventId: "foreign", traceId: "foreign", now: NOW }));
    await confirm("register_inspection_agent", person.id, approval.token, "approved");
    const [agent] = await staffInspectionAgents(db, actor);
    assert.ok(agent);
    assert.deepEqual(await db.query("SELECT subject_type, subject_id FROM homes_staff_action_events WHERE action_type='register_inspection_agent' AND outcome='approval_recorded'"), [{ subject_type: "homes_inspection_agent", subject_id: agent.id }]);
    assert.equal((await db.queryOne<{ entity_id: string }>("SELECT entity_id FROM audit_logs WHERE action='register_inspection_agent'"))?.entity_id, agent.id);
    // Staff history and audit keep IDs, versions and status, never the agent's profile or scope text.
    assert.deepEqual(JSON.parse((await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM homes_staff_action_events WHERE action_type='register_inspection_agent'"))!.metadata_json),
      { id: agent.id, version: agent.version, status: "active" });
    assert.deepEqual(JSON.parse((await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action='register_inspection_agent'"))!.after_snapshot),
      { id: agent.id, version: agent.version, status: "active" });
    assert.equal((await resolveInspectionActor(db, { tenantId: TENANT, participantId: person.id })).agentId, agent.id);
    assert.equal((await staffInspectionAgents(db, otherTenant)).length, 0);

    const times = [{ startsAt: "2026-08-10T09:00:00.000Z", endsAt: "2026-08-10T10:00:00.000Z" }];
    const availability = await stage("publish_inspection_slots", agent.id, { slots: JSON.stringify(times), expectedVersion: String(agent.version) });
    assert.equal((await staffInspectionAgents(db, actor))[0].slots.length, 0);
    await confirm("publish_inspection_slots", agent.id, availability.token, "time-published");
    assert.equal((await staffInspectionAgents(db, actor))[0].slots.length, 1);
    await assert.rejects(() => publishInspectionAgentSlots(db, staffInspectionActor(actor), { agentId: agent.id, slots: [{ startsAt: "2027-08-01T08:00:00.000Z", endsAt: "2027-08-01T10:00:00.000Z" }], now: NOW }), /approval dates/);

    const listing = await seedListing(db, "+2348000001002", "Jabi, Abuja near FMC");
    const renter = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000001003", now: NOW });
    const otherRenter = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000001008", now: NOW });
    const renterActor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: renter.id });
    const otherActor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: otherRenter.id });
    const input = { listingId: listing.id, scope: "Check the power, water and access road", note: "Local rehearsal only", traceId: "inspection-operations-flow", now: NOW };
    const request = await requestInspection(db, renterActor, { ...input, sourceEventId: "renter-request" });
    const untouched = await requestInspection(db, otherActor, { ...input, sourceEventId: "other-request" });
    const staleOffer = await stage("assign_inspection_agent", request.id, { agentId: agent.id });
    const staleApproval = await stage("register_inspection_agent", person.id, { profile: JSON.stringify(profile), expectedVersion: String(agent.version) });
    await registerInspectionAgent(db, staffInspectionActor(actor), { ...profile, participantId: person.id, services: ["listing_inspection"], feeCadence: "per_inspection", status: "active", inspectionFeeMinorUnits: 10_000, now: NOW });
    await assert.rejects(() => confirm("assign_inspection_agent", request.id, staleOffer.token, "stale-offer"), /terms changed/);
    await assert.rejects(() => confirm("register_inspection_agent", person.id, staleApproval.token, "stale-approval"), /changed after review/);
    await assert.rejects(() => stage("register_inspection_agent", person.id, { profile: JSON.stringify(profile), expectedVersion: String(agent.version) }), /record changed/);
    const offer = await stage("assign_inspection_agent", request.id, { agentId: agent.id });
    assert.match(offer.displayedSummary, /Ibrahim Bello/);
    assert.match(offer.displayedSummary, /₦100/);
    assert.equal((await getInspectionRequest(db, renterActor, request.id)).status, "pending_assignment");
    await confirm("assign_inspection_agent", request.id, offer.token, "offer-confirmed");
    const quoted = await getInspectionRequest(db, renterActor, request.id);
    assert.equal(quoted.status, "awaiting_confirmation");
    assert.equal(quoted.agentId, agent.id);
    assert.equal(quoted.quote?.feeMinorUnits, 10_000);
    assert.equal(quoted.chosenSlotId, undefined);
    assert.equal((await getInspectionRequest(db, otherActor, untouched.id)).status, "pending_assignment");
    await assert.rejects(() => getInspectionRequest(db, otherActor, request.id), { code: "forbidden" });
    assert.ok((await staffInspectionRequests(db, actor)).some(item => item.id === request.id && item.status === "awaiting_confirmation"));
    await assert.rejects(() => confirm("assign_inspection_agent", request.id, offer.token, "duplicate-offer"));
    assert.equal((await getInspectionAgent(db, staffInspectionActor(actor), agent.id))?.version, agent.version + 1);
    const audits = await db.query<{ subject_type: string; subject_id: string }>("SELECT subject_type, subject_id FROM homes_staff_action_events WHERE action_type = 'assign_inspection_agent' AND outcome = 'agent_offered'");
    assert.deepEqual(audits, [{ subject_type: "homes_inspection_request", subject_id: request.id }]);
  } finally { await db.close(); }
});
