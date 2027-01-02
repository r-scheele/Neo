import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { homesMetrics } from "../src/homes/homes-matching";
import { createOrResumeHomesListingDraft, reportHomesListing } from "../src/homes/homes-listings";
import { createHomesAccessProduct } from "../src/homes/homes-access";
import { StaffCapabilityError } from "../src/homes/mobile-staff-operations/capability";
import { listActivityHistory } from "../src/homes/mobile-staff-operations/activity";
import { listAbuseReports } from "../src/homes/mobile-staff-operations/abuse";
import { staffPerformanceDashboard } from "../src/homes/mobile-staff-operations/dashboard";
import { listModerationListings } from "../src/homes/mobile-staff-operations/moderation";
import { listAccessGrants, listAccessProducts, maskPhone } from "../src/homes/mobile-staff-operations/passes";
import { addApprovedTester, readLaunchControls, updateLaunchFlags } from "../src/homes/mobile-staff-operations/launch";
import { confirmStaffOperation, stageStaffOperation, staffOperationsOverview } from "../src/homes/mobile-staff-operations/service";
import { handleHomesStaffOperationsRoute } from "../src/homes/mobile-staff-operations/routes";
import type { HomesMobileRouteContext, StaffActor } from "../src/homes/mobile-staff-operations/types";

const TENANT = "neo";

/** A confirmation window that is always in the future while the test runs. */
const confirmationWindow = () => new Date(Date.now() + 10 * 60_000).toISOString();

type Staff = { id: string; phoneNumber: string };

async function staffFixture(db: Awaited<ReturnType<typeof openTestDatabase>>): Promise<{
  superAdmin: Staff;
  opsAdmin: Staff;
  supportAdmin: Staff;
  actorFor: (staff: Staff, role: StaffActor["role"]) => StaffActor;
}> {
  const superAdmin = await createUser(db, { phoneNumber: "+2348000000901", roles: ["super_admin"], name: "Super Admin" });
  const opsAdmin = await createUser(db, { phoneNumber: "+2348000000902", roles: ["ops_admin"], name: "Ops Admin" });
  const supportAdmin = await createUser(db, { phoneNumber: "+2348000000903", roles: ["support_admin"], name: "Support Admin" });
  return {
    superAdmin: { id: superAdmin.id, phoneNumber: superAdmin.phoneNumber },
    opsAdmin: { id: opsAdmin.id, phoneNumber: opsAdmin.phoneNumber },
    supportAdmin: { id: supportAdmin.id, phoneNumber: supportAdmin.phoneNumber },
    actorFor: (staff, role) => ({
      userId: staff.id,
      role,
      tenantId: TENANT,
      phoneNumber: staff.phoneNumber,
      sessionId: `session-${staff.id}`,
    }),
  };
}

async function draftListing(db: Awaited<ReturnType<typeof openTestDatabase>>, phone: string, sourceEventId: string) {
  const created = await createOrResumeHomesListingDraft(db, {
    tenantId: TENANT,
    actorId: phone,
    phoneNumber: phone,
    conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary",
    sourceEventId,
    traceId: `inbox:${sourceEventId}`,
    now: "2026-10-01T09:00:00.000Z",
  });
  return created;
}

test("staff authority is resolved on the server, not by the client", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { supportAdmin, opsAdmin, actorFor } = await staffFixture(db);
    const support = actorFor(supportAdmin, "support_admin");
    const ops = actorFor(opsAdmin, "ops_admin");

    await assert.rejects(
      () => listModerationListings(db, support),
      (error: unknown) => error instanceof StaffCapabilityError && error.code === "capability_required",
    );
    const reports = await listAbuseReports(db, support);
    assert.deepEqual(reports, []);
    const opsListings = await listModerationListings(db, ops);
    assert.deepEqual(opsListings, []);

    await assert.rejects(
      () => updateLaunchFlags(db, {
        actor: ops,
        flags: { homesEnabled: false, supplyEnabled: false, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: false, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false },
        reason: "nope",
        expectedVersion: 0,
        sourceEventId: "e1",
        traceId: "t1",
      }),
      (error: unknown) => error instanceof StaffCapabilityError && error.code === "capability_required",
    );
  } finally {
    await db.close();
  }
});

test("listing moderation rejects once, records the actor, reason, time and outcome, and the record cannot be rewritten", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(opsAdmin, "ops_admin");
    const draft = await draftListing(db, "+2348000000911", "wamid.listing-review-1");
    const listingId = draft.listing.id;

    const queue = await listModerationListings(db, actor);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].id, listingId);
    assert.equal(queue[0].status, "draft");
    assert.equal(queue[0].inspectionTrust.verifiedBadgeStatus, "unverified");

    await assert.rejects(
      () => stageStaffOperation(db, actor, { actionType: "reject_listing", subjectId: listingId, reason: "  ", expiresAt: confirmationWindow() }),
      /reason/i,
    );

    const staged = await stageStaffOperation(db, actor, {
      actionType: "reject_listing",
      subjectId: listingId,
      reason: "Photos do not show the apartment.",
      expiresAt: confirmationWindow(),
    });
    assert.equal(staged.actionType, "reject_listing");
    assert.match(staged.displayedSummary, /Reject listing/);

    const confirmed = await confirmStaffOperation(db, actor, {
      actionType: "reject_listing",
      subjectId: listingId,
      token: staged.token,
      sourceEventId: "staff-reject-1",
      traceId: "homes-staff:reject",
    });
    assert.equal(confirmed.outcome, "rejected");

    const after = await listModerationListings(db, actor);
    assert.equal(after[0].status, "rejected");

    await assert.rejects(
      () => confirmStaffOperation(db, actor, {
        actionType: "reject_listing",
        subjectId: listingId,
        token: staged.token,
        sourceEventId: "staff-reject-1",
        traceId: "homes-staff:reject",
      }),
      /no longer open|changed/i,
    );

    const events = await db.query<{
      id: string; actor_user_id: string; actor_role: string; action_type: string; reason: string; outcome: string; created_at: string;
    }>("SELECT * FROM homes_staff_action_events WHERE subject_id = $1", [listingId]);
    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, actor.userId);
    assert.equal(events[0].actor_role, "ops_admin");
    assert.equal(events[0].action_type, "reject_listing");
    assert.equal(events[0].reason, "Photos do not show the apartment.");
    assert.equal(events[0].outcome, "rejected");
    assert.ok(events[0].created_at);

    await assert.rejects(
      () => db.execute("UPDATE homes_staff_action_events SET reason = 'changed' WHERE id = $1", [events[0].id]),
      /immutable/i,
    );
    await assert.rejects(
      () => db.execute("DELETE FROM homes_staff_action_events WHERE id = $1", [events[0].id]),
      /immutable/i,
    );
  } finally {
    await db.close();
  }
});

test("abuse report review records an outcome exactly once", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { supportAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(supportAdmin, "support_admin");
    const listing = await draftListing(db, "+2348000000912", "wamid.listing-reported-1");
    const reporter = await draftListing(db, "+2348000000913", "wamid.reporter-1");
    const report = await reportHomesListing(db, {
      tenantId: TENANT,
      listingId: listing.listing.id,
      reporterParticipantId: reporter.participant.id,
      reason: "Wrong rent",
      details: "The listing says 500k but the agent said 350k.",
      sourceEventId: "wamid.report-1",
      now: "2026-10-02T09:00:00.000Z",
    });

    const staged = await stageStaffOperation(db, actor, {
      actionType: "resolve_abuse_report",
      subjectId: report.id,
      reason: "The rent was corrected by the owner.",
      options: { outcome: "resolved" },
      expiresAt: confirmationWindow(),
    });
    assert.match(staged.displayedSummary, /Record abuse report/);

    const confirmed = await confirmStaffOperation(db, actor, {
      actionType: "resolve_abuse_report",
      subjectId: report.id,
      token: staged.token,
      sourceEventId: "staff-report-review-1",
      traceId: "homes-staff:report",
    });
    assert.equal(confirmed.outcome, "resolved");

    const reports = await listAbuseReports(db, actor);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].status, "resolved");
    assert.equal(reports[0].outcomeReason, "The rent was corrected by the owner.");
    assert.equal(reports[0].reviewedByUserId, actor.userId);
    assert.ok(reports[0].reviewedAt);

    const second = await stageStaffOperation(db, actor, {
      actionType: "resolve_abuse_report",
      subjectId: report.id,
      reason: "Trying to overwrite the recorded outcome.",
      options: { outcome: "dismissed" },
      expiresAt: confirmationWindow(),
    });
    await confirmStaffOperation(db, actor, {
      actionType: "resolve_abuse_report",
      subjectId: report.id,
      token: second.token,
      sourceEventId: "staff-report-review-2",
      traceId: "homes-staff:report",
    });
    const after = await listAbuseReports(db, actor);
    assert.equal(after[0].status, "resolved");
    assert.equal(after[0].outcomeReason, "The rent was corrected by the owner.");
  } finally {
    await db.close();
  }
});

test("an inspection dispute can be escalated without a false final outcome or changing another case", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { opsAdmin, supportAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(opsAdmin, "ops_admin");
    const concurrentActor = actorFor(supportAdmin, "support_admin");
    const listing = await draftListing(db, "+2348000000914", "listing-for-dispute-escalation");
    const reporter = await draftListing(db, "+2348000000915", "reporter-for-dispute-escalation");
    const reportInput = { tenantId: TENANT, listingId: listing.listing.id, reporterParticipantId: reporter.participant.id };
    const report = await reportHomesListing(db, { ...reportInput, reason: "inspection_dispute:Water reliability", sourceEventId: "escalated-report" });
    const other = await reportHomesListing(db, { ...reportInput, reason: "Separate complaint", sourceEventId: "untouched-report" });
    const reason = "Rehearsal only. Water source, storage and backup need clarification; no physical property approval.";
    const staged = await stageStaffOperation(db, actor, { actionType: "resolve_abuse_report", subjectId: report.id,
      reason, options: { outcome: "escalated" }, expiresAt: confirmationWindow() });
    const stale = await stageStaffOperation(db, concurrentActor, { actionType: "resolve_abuse_report", subjectId: report.id,
      reason: "A concurrent decision before escalation.", options: { outcome: "resolved" }, expiresAt: confirmationWindow() });
    assert.equal((await listAbuseReports(db, actor)).find(row => row.id === report.id)?.status, "open", "review alone must not write an outcome");
    const confirmed = await confirmStaffOperation(db, actor, { actionType: "resolve_abuse_report", subjectId: report.id,
      token: staged.token, sourceEventId: "confirm-escalation", traceId: "escalation" });
    assert.equal(confirmed.outcome, "escalated");
    const reports = await listAbuseReports(db, actor);
    const escalated = reports.find(row => row.id === report.id)!;
    assert.equal(escalated.status, "reviewing", "escalation must stay in open-case queues and safety checks");
    assert.equal(escalated.escalation?.reason, reason);
    assert.equal(escalated.escalation?.actorUserId, actor.userId);
    assert.ok(escalated.escalation?.createdAt);
    assert.equal(escalated.outcomeReason, undefined, "escalation must not claim a final decision");
    assert.equal(escalated.reviewedAt, undefined);
    assert.equal(reports.find(row => row.id === other.id)?.status, "open");
    assert.equal(reports.find(row => row.id === other.id)?.version, 1);
    await assert.rejects(() => confirmStaffOperation(db, concurrentActor, { actionType: "resolve_abuse_report", subjectId: report.id,
      token: stale.token, sourceEventId: "stale-final-decision", traceId: "escalation" }), /changed/i);
    const final = await stageStaffOperation(db, actor, { actionType: "resolve_abuse_report", subjectId: report.id,
      reason: "Rehearsal clarification recorded, no property certification.", options: { outcome: "resolved" }, expiresAt: confirmationWindow() });
    await confirmStaffOperation(db, actor, { actionType: "resolve_abuse_report", subjectId: report.id,
      token: final.token, sourceEventId: "final-after-escalation", traceId: "escalation" });
    const resolved = (await listAbuseReports(db, actor)).find(row => row.id === report.id)!;
    assert.equal(resolved.status, "resolved");
    assert.deepEqual(resolved.escalation, escalated.escalation, "the recorded escalation remains attributable after a final decision");
    assert.equal((await db.query<{ outcome: string }>("SELECT outcome FROM homes_staff_action_events WHERE subject_id = $1 AND outcome = 'escalated'", [report.id])).length, 1);
  } finally {
    await db.close();
  }
});

test("access passes reuse the Homes access rules and stay closed while urgency access is disabled", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { superAdmin, opsAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(opsAdmin, "ops_admin");
    const superActor = actorFor(superAdmin, "super_admin");
    const participant = await draftListing(db, "+2348000000914", "wamid.pass-participant-1");
    const product = await createHomesAccessProduct(db, {
      tenantId: TENANT,
      code: "urgency-24h",
      version: 1,
      durationHours: 24,
      benefits: ["instant_alerts"],
      status: "active",
    });

    const products = await listAccessProducts(db, actor);
    assert.equal(products.length, 1);
    assert.equal(products[0].code, "urgency-24h");

    await assert.rejects(
      () => stageStaffOperation(db, actor, {
        actionType: "activate_access_grant",
        subjectId: participant.participant.id,
        reason: "Supportive pass for a returning renter.",
        options: { participantId: participant.participant.id, productId: product.id },
        expiresAt: confirmationWindow(),
      }),
      /urgency access is disabled/i,
    );

    await updateLaunchFlags(db, {
      actor: superActor,
      flags: { homesEnabled: true, supplyEnabled: true, demandEnabled: true, matchingEnabled: false, urgencyAccessEnabled: true, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false },
      reason: "Opening urgency access for the closed beta.",
      expectedVersion: 0,
      sourceEventId: "staff-flags-pass-1",
      traceId: "homes-staff:flags",
    });

    const enabled = await stageStaffOperation(db, actor, {
      actionType: "activate_access_grant",
      subjectId: participant.participant.id,
      reason: "Supportive pass for a returning renter.",
      options: { participantId: participant.participant.id, productId: product.id },
      expiresAt: confirmationWindow(),
    });
    const activated = await confirmStaffOperation(db, actor, {
      actionType: "activate_access_grant",
      subjectId: participant.participant.id,
      token: enabled.token,
      sourceEventId: "staff-pass-2",
      traceId: "homes-staff:pass",
    });
    assert.equal(activated.outcome, "active");

    const grants = await listAccessGrants(db, actor);
    assert.equal(grants.length, 1);
    assert.equal(grants[0].grant.status, "active");
    assert.equal(grants[0].productCode, "urgency-24h");
    assert.equal(grants[0].participantPhoneMasked, maskPhone("+2348000000914"));
    assert.ok(!grants[0].participantPhoneMasked.includes("8000000914"));
  } finally {
    await db.close();
  }
});

test("activity history only contains recorded events", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(opsAdmin, "ops_admin");
    const draft = await draftListing(db, "+2348000000915", "wamid.activity-listing-1");
    const staged = await stageStaffOperation(db, actor, {
      actionType: "reject_listing",
      subjectId: draft.listing.id,
      reason: "Duplicate of another listing.",
      expiresAt: confirmationWindow(),
    });
    await confirmStaffOperation(db, actor, {
      actionType: "reject_listing",
      subjectId: draft.listing.id,
      token: staged.token,
      sourceEventId: "staff-activity-1",
      traceId: "homes-staff:activity",
    });

    const entries = await listActivityHistory(db, actor, { limit: 50 });
    assert.ok(entries.length > 0);
    assert.ok(entries.every((entry) => entry.sourceEventId && entry.createdAt && entry.eventType));
    assert.ok(entries.some((entry) => entry.category === "listing" && entry.eventType === "listing_draft_created"));
    assert.ok(entries.some((entry) => entry.category === "listing" && entry.eventType === "listing_rejected"));
    assert.ok(entries.some((entry) => entry.category === "staff" && entry.eventType === "reject_listing"));

    const filtered = await listActivityHistory(db, actor, { subjectId: draft.listing.id, limit: 50 });
    assert.ok(filtered.length > 0);
    assert.ok(filtered.every((entry) => entry.subjectId === draft.listing.id));
  } finally {
    await db.close();
  }
});

test("the performance dashboard reports recorded numbers and matches the Homes metrics", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db);
    const actor = actorFor(opsAdmin, "ops_admin");
    const listing = await draftListing(db, "+2348000000916", "wamid.dashboard-listing-1");
    const reporter = await draftListing(db, "+2348000000917", "wamid.dashboard-reporter-1");
    await reportHomesListing(db, {
      tenantId: TENANT,
      listingId: listing.listing.id,
      reporterParticipantId: reporter.participant.id,
      reason: "Wrong photos",
      sourceEventId: "wamid.dashboard-report-1",
      now: "2026-10-05T09:00:00.000Z",
    });

    const dashboard = await staffPerformanceDashboard(db, actor);
    const shared = await homesMetrics(db, TENANT);
    assert.equal(dashboard.metrics.listingsCreated, 2);
    assert.equal(dashboard.metrics.abuseReportsTotal, 1);
    assert.equal(dashboard.metrics.abuseReportsOpen, 1);
    assert.equal(dashboard.metrics.qualifiedMatches, shared.qualifiedMatches);
    assert.equal(dashboard.metrics.deliveredAlerts, shared.deliveredAlerts);
    assert.equal(dashboard.metrics.interestsExpressed, shared.interests);
    assert.equal(dashboard.metrics.introductionsCompleted, shared.introductions);
    assert.equal(dashboard.metrics.notificationOptOuts, shared.notificationOptOuts);
    assert.equal(dashboard.metrics.duplicateOrAbuseRate, shared.duplicateOrAbuseRate);
    assert.equal(dashboard.metrics.notificationOptOutRate, shared.notificationOptOutRate);
    assert.equal(dashboard.metrics.qualifiedMatchRate, shared.qualifiedMatchRate);
    assert.equal(dashboard.metrics.alertToInterestRate, shared.alertToInterestRate);
    assert.equal(dashboard.metrics.introductionRate, shared.introductionRate);
    assert.equal(dashboard.metrics.listingCompletionSecondsAverage, null);
    assert.equal(dashboard.metrics.publicationToFirstInterestSecondsAverage, null);

    const definitions = new Map(dashboard.definitions.map((definition) => [definition.key, definition]));
    for (const [key, value] of Object.entries(dashboard.metrics)) {
      const definition = definitions.get(key);
      assert.ok(definition, `missing definition for ${key}`);
      assert.ok(definition.formula.length > 0);
      assert.ok(definition.sourceTable.length > 0);
      if (typeof value === "number") assert.equal(definition.value, value);
    }

    const windowed = await staffPerformanceDashboard(db, actor, { fromTimestamp: "2020-01-01T00:00:00.000Z", toTimestamp: "2020-01-02T00:00:00.000Z" });
    assert.equal(windowed.metrics.listingsCreated, 0);
    assert.equal(windowed.metrics.abuseReportsTotal, 0);
    assert.equal(windowed.filter.fromTimestamp, "2020-01-01T00:00:00.000Z");
  } finally {
    await db.close();
  }
});

test("launch controls default to production safe and every tester change is audited", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { superAdmin, opsAdmin, actorFor } = await staffFixture(db);
    const superActor = actorFor(superAdmin, "super_admin");
    const opsActor = actorFor(opsAdmin, "ops_admin");

    const initial = await readLaunchControls(db, opsActor);
    assert.equal(initial.flags.homesEnabled, false);
    assert.equal(initial.flags.openBetaEnabled, false);
    assert.equal(initial.flags.closedBetaEnabled, true);
    assert.equal(initial.productionDefaultSafe, true);
    assert.equal(initial.betaAccessMode, "allowlist");
    assert.equal(initial.activeTesterCount, 0);
    assert.equal(initial.qualificationStatus.qualified, false);
    assert.ok(initial.qualificationStatus.issues.some(issue => issue.includes("evidence")));
    assert.ok(initial.qualificationStatus.rollbackSteps.length > 0);

    await assert.rejects(
      () => updateLaunchFlags(db, {
        actor: superActor,
        flags: { homesEnabled: true, supplyEnabled: false, demandEnabled: false, matchingEnabled: true, urgencyAccessEnabled: false, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false },
        reason: "Matching without demand.",
        expectedVersion: 0,
        sourceEventId: "staff-flags-1",
        traceId: "homes-staff:flags",
      }),
      /inconsistent/i,
    );

    const updated = await updateLaunchFlags(db, {
      actor: superActor,
      flags: { homesEnabled: true, supplyEnabled: true, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: false, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false },
      reason: "Opening supply to the closed beta.",
      expectedVersion: 0,
      sourceEventId: "staff-flags-2",
      traceId: "homes-staff:flags",
      now: "2026-10-06T09:00:00.000Z",
    });
    assert.equal(updated.flags.homesEnabled, true);
    assert.equal(updated.flags.supplyEnabled, true);
    assert.equal(updated.version, 1);
    assert.equal(updated.productionDefaultSafe, false);
    assert.equal(updated.updatedByUserId, superActor.userId);

    await assert.rejects(
      () => updateLaunchFlags(db, {
        actor: superActor,
        flags: updated.flags,
        reason: "Stale version.",
        expectedVersion: 0,
        sourceEventId: "staff-flags-3",
        traceId: "homes-staff:flags",
      }),
      /changed since they were reviewed/i,
    );

    const tester = await addApprovedTester(db, {
      actor: superActor,
      phoneNumber: "+2348000000918",
      note: "Closed beta reviewer.",
      sourceEventId: "staff-tester-1",
      traceId: "homes-staff:tester",
    });
    assert.equal(tester.status, "active");
    // Staff history names the tester entry, not its number: erasure clears the number on the entry.
    assert.deepEqual(await db.query("SELECT subject_id, metadata_json FROM homes_staff_action_events WHERE action_type = 'add_approved_tester'"),
      [{ subject_id: tester.id, metadata_json: JSON.stringify({ testerVersion: 1 }) }]);
    const withTester = await readLaunchControls(db, opsActor);
    assert.equal(withTester.activeTesterCount, 1);
    assert.equal(withTester.approvedTesters.length, 1);

    const staged = await stageStaffOperation(db, superActor, {
      actionType: "revoke_approved_tester",
      subjectId: tester.id,
      reason: "The review window closed.",
      expiresAt: confirmationWindow(),
    });
    const revoked = await confirmStaffOperation(db, superActor, {
      actionType: "revoke_approved_tester",
      subjectId: tester.id,
      token: staged.token,
      sourceEventId: "staff-tester-revoke-1",
      traceId: "homes-staff:tester",
    });
    assert.equal(revoked.outcome, "revoked");
    const afterRevoke = await readLaunchControls(db, opsActor);
    assert.equal(afterRevoke.activeTesterCount, 0);
    assert.equal(afterRevoke.approvedTesters[0].revokeReason, "The review window closed.");

    const events = await db.query<{ action_type: string }>(
      "SELECT action_type FROM homes_staff_action_events WHERE tenant_id = $1 ORDER BY created_at, id",
      [TENANT],
    );
    const actions = events.map((event) => event.action_type);
    assert.ok(actions.includes("update_launch_flags"));
    assert.ok(actions.includes("add_approved_tester"));
    assert.ok(actions.includes("revoke_approved_tester"));
  } finally {
    await db.close();
  }
});

test("the staff route refuses a session without a staff role and gates capabilities", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { supportAdmin, actorFor } = await staffFixture(db);
    const support = actorFor(supportAdmin, "support_admin");

    const responses: Array<{ status: number; payload: unknown }> = [];
    const ctx = {
      req: { headers: {} },
      res: { headersSent: false },
      url: new URL("http://localhost/api/homes/staff-operations/moderation"),
      method: "GET",
      pathname: "/api/homes/staff-operations/moderation",
      db,
      config: {},
      requireSession: async () => { throw new Error("session required"); },
      requireStaffSession: async () => ({
        sessionId: "session-1",
        tenantId: TENANT,
        routeId: "homes-primary",
        participantId: "participant-1",
        canonicalPhone: "+2348000000903",
        conversationIdentity: "whatsapp:+2348000000903",
        displayName: null,
        userId: support.userId,
        staffRole: "support_admin",
        isStaff: true,
        createdAt: "2026-10-01T00:00:00.000Z",
        expiresAt: confirmationWindow(),
      }),
      readJsonBody: async () => ({}),
      sendJson: (status: number, payload: unknown) => { responses.push({ status, payload }); },
    } as unknown as HomesMobileRouteContext;

    const handled = await handleHomesStaffOperationsRoute(ctx);
    assert.equal(handled, true);
    assert.equal(responses[0].status, 403);

    const notStaff = {
      ...ctx,
      requireStaffSession: async () => ({
        sessionId: "session-2",
        tenantId: TENANT,
        routeId: "homes-primary",
        participantId: "participant-2",
        canonicalPhone: "+2348000000904",
        conversationIdentity: "whatsapp:+2348000000904",
        displayName: null,
        userId: null,
        staffRole: null,
        isStaff: false,
        createdAt: "2026-10-01T00:00:00.000Z",
        expiresAt: confirmationWindow(),
      }),
    } as unknown as HomesMobileRouteContext;
    const handledWithoutStaff = await handleHomesStaffOperationsRoute(notStaff);
    assert.equal(handledWithoutStaff, true);
    assert.equal(responses[1].status, 403);

    const otherPath = {
      ...ctx,
      pathname: "/api/homes/search-agent/query",
      url: new URL("http://localhost/api/homes/search-agent/query"),
    } as unknown as HomesMobileRouteContext;
    assert.equal(await handleHomesStaffOperationsRoute(otherPath), false);
  } finally {
    await db.close();
  }
});

test("the overview only exposes what the staff role may see", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { supportAdmin, opsAdmin, actorFor } = await staffFixture(db);
    const support = actorFor(supportAdmin, "support_admin");
    const ops = actorFor(opsAdmin, "ops_admin");

    const supportOverview = await staffOperationsOverview(db, support);
    assert.equal(supportOverview.capability.canModerateListings, false);
    assert.equal(supportOverview.capability.canManageAccessPasses, false);
    assert.equal(supportOverview.capability.canManageLaunchControls, false);
    assert.deepEqual(supportOverview.listings, []);
    assert.deepEqual(supportOverview.accessGrants, []);
    assert.deepEqual(supportOverview.accessProducts, []);

    const opsOverview = await staffOperationsOverview(db, ops);
    assert.equal(opsOverview.capability.canModerateListings, true);
    assert.equal(opsOverview.capability.canManageLaunchControls, false);
    assert.ok(opsOverview.dashboard.definitions.length > 0);
    assert.equal(opsOverview.launchControls.productionDefaultSafe, true);
  } finally {
    await db.close();
  }
});

test("staff confirmations deny capability escalation, cross-tenant subjects and cross-session replay before any write", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, supportAdmin, actorFor } = await staffFixture(db);
    const ops = actorFor(opsAdmin, "ops_admin");
    const support = actorFor(supportAdmin, "support_admin");
    const { listing } = await draftListing(db, "+2348000000921", "binding-listing");
    await assert.rejects(() => stageStaffOperation(db, support, { actionType: "reject_listing", subjectId: listing.id, reason: "Not allowed", expiresAt: confirmationWindow() }), StaffCapabilityError);
    await assert.rejects(() => stageStaffOperation(db, { ...ops, tenantId: "another-tenant" }, { actionType: "reject_listing", subjectId: listing.id, reason: "Wrong tenant", expiresAt: confirmationWindow() }), /not available/);
    await assert.rejects(() => stageStaffOperation(db, ops, { actionType: "update_launch_flags", subjectId: "another-tenant", reason: "Wrong capability", expiresAt: confirmationWindow() }), StaffCapabilityError);
    const staged = await stageStaffOperation(db, ops, { actionType: "reject_listing", subjectId: listing.id, reason: "Duplicate", expiresAt: confirmationWindow() });
    const input = { actionType: "reject_listing" as const, subjectId: listing.id, token: staged.token, sourceEventId: "binding-confirm", traceId: "binding-test" };
    await assert.rejects(() => confirmStaffOperation(db, { ...ops, sessionId: "other-session" }, input), /exact actor, subject, session/);
    assert.equal((await listModerationListings(db, ops))[0].status, "draft");
    const results = await Promise.allSettled([confirmStaffOperation(db, ops, input), confirmStaffOperation(db, ops, input)]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal((await db.query("SELECT id FROM homes_staff_action_events WHERE subject_id = $1", [listing.id])).length, 1);
    assert.ok((await listActivityHistory(db, ops)).some(entry => entry.category === "confirmation" && entry.eventType === "reject_listing:completed"));
  } finally { await db.close(); }
});

test("stale versions and audit failures leave the listing and confirmation unchanged", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db); const actor = actorFor(opsAdmin, "ops_admin");
    const { listing } = await draftListing(db, "+2348000000922", "atomic-listing");
    const staged = await stageStaffOperation(db, actor, { actionType: "reject_listing", subjectId: listing.id, reason: "Duplicate", expiresAt: confirmationWindow() });
    await db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [listing.id]);
    await assert.rejects(() => confirmStaffOperation(db, actor, { actionType: "reject_listing", subjectId: listing.id, token: staged.token, sourceEventId: "stale-confirm", traceId: "stale-test" }), /changed after review/);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE id = $1", [staged.confirmationId]))!.status, "awaiting_confirmation");
    const fresh = await stageStaffOperation(db, actor, { actionType: "reject_listing", subjectId: listing.id, reason: "Duplicate", expiresAt: confirmationWindow() });
    // Force the immutable staff audit insertion to fail after the domain update.
    const failing = new Proxy(db, { get(target, property) {
      if (property === "transaction") return async (fn: (db: typeof target) => unknown) => await target.transaction(async transaction => await fn(new Proxy(transaction, { get(tx, key) {
        if (key === "execute") return async (sql: string, params?: unknown[]) => { if (sql.includes("INSERT INTO homes_staff_action_events")) throw new Error("audit unavailable"); return await tx.execute(sql, params); };
        const value = Reflect.get(tx, key); return typeof value === "function" ? value.bind(tx) : value;
      } })));
      const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
    } });
    await assert.rejects(() => confirmStaffOperation(failing, actor, { actionType: "reject_listing", subjectId: listing.id, token: fresh.token, sourceEventId: "atomic-confirm", traceId: "atomic-test" }), /audit unavailable/);
    assert.equal((await listModerationListings(db, actor))[0].status, "draft");
    assert.equal((await db.query("SELECT id FROM homes_listing_events WHERE listing_id = $1 AND event_type = 'listing_rejected'", [listing.id])).length, 0);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE id = $1", [fresh.confirmationId]))!.status, "awaiting_confirmation");
  } finally { await db.close(); }
});

test("confirmed product creation, grant expiry and revocation preserve existing access rules and the supplied reason", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { superAdmin, actorFor } = await staffFixture(db); const actor = actorFor(superAdmin, "super_admin");
    const operation = async (actionType: import("../src/homes/mobile-staff-operations/types").StaffActionType, subjectId: string, options: Record<string, string> = {}) => {
      const staged = await stageStaffOperation(db, actor, { actionType, subjectId, options, reason: "Approved support request", expiresAt: confirmationWindow() });
      return await confirmStaffOperation(db, actor, { actionType, subjectId, token: staged.token, sourceEventId: `test:${staged.confirmationId}`, traceId: "pass-lifecycle" });
    };
    await operation("create_access_product", TENANT, { code: "staff-day", durationHours: "24", benefits: '["instant_alerts"]' });
    const products = await listAccessProducts(db, actor); assert.equal(products.length, 1);
    await operation("update_launch_flags", TENANT, { flags: JSON.stringify({ homesEnabled: true, supplyEnabled: false, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: true, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false }) });
    const first = await draftListing(db, "+2348000000923", "expire-participant");
    const second = await draftListing(db, "+2348000000924", "revoke-participant");
    await operation("activate_access_grant", first.participant.id, { productId: products[0].id });
    await operation("activate_access_grant", second.participant.id, { productId: products[0].id });
    let grants = await listAccessGrants(db, actor);
    const expiring = grants.find(item => item.grant.participantId === first.participant.id)!;
    const revoking = grants.find(item => item.grant.participantId === second.participant.id)!;
    assert.equal((await operation("expire_access_grant", expiring.grant.id)).outcome, "expired");
    assert.equal((await operation("revoke_access_grant", revoking.grant.id)).outcome, "revoked");
    grants = await listAccessGrants(db, actor); assert.deepEqual(grants.map(item => item.grant.status).sort(), ["expired", "revoked"]);
    const audit = await db.query<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE action_type = 'activate_access_grant'");
    assert.ok(audit.every(event => event.reason === "Approved support request"));
    // The platform audit of a revocation holds IDs and status only; the staff reason stays on the staff action event.
    const revokedAudit = await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action = 'homes.access_grant.revoked' AND entity_id = $1", [revoking.grant.id]);
    assert.deepEqual(JSON.parse(revokedAudit!.after_snapshot), { status: "revoked", participantId: second.participant.id });
  } finally { await db.close(); }
});

test("dashboard area filters include reports and invalid windows fail instead of silently changing the sample", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db); const actor = actorFor(opsAdmin, "ops_admin");
    const first = await draftListing(db, "+2348000000925", "area-first");
    const second = await draftListing(db, "+2348000000926", "area-second");
    await db.execute("UPDATE homes_listings SET area_label = 'Central' WHERE id = $1", [first.listing.id]);
    await db.execute("UPDATE homes_listings SET area_label = 'North' WHERE id = $1", [second.listing.id]);
    await reportHomesListing(db, { tenantId: TENANT, listingId: first.listing.id, reporterParticipantId: second.participant.id, reason: "Wrong rent", sourceEventId: "area-report" });
    assert.equal((await staffPerformanceDashboard(db, actor, { areaLabel: "Central" })).metrics.abuseReportsTotal, 1);
    const north = await staffPerformanceDashboard(db, actor, { areaLabel: "North" });
    assert.equal(north.metrics.abuseReportsTotal, 0); assert.equal(north.metrics.abuseReportsOpen, 0); assert.equal(north.metrics.listingsCreated, 1); assert.equal(north.metrics.activeAccessGrants, null);
    await assert.rejects(() => staffPerformanceDashboard(db, actor, { fromTimestamp: "bad-date" }), /ISO timestamps/);
    await assert.rejects(() => staffPerformanceDashboard(db, actor, { fromTimestamp: "2026-11-01T00:00:00Z", toTimestamp: "2026-10-01T00:00:00Z" }), /precede/);
  } finally { await db.close(); }
});

test("time to first interest uses each listing's earliest expressed interest and reads the interests once", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db); const actor = actorFor(opsAdmin, "ops_admin");
    const day = (n: number, hour = 0) => new Date(Date.UTC(2026, 9, n, hour)).toISOString();
    const ids: string[] = [];
    for (const [index, area] of ["Central", "Central", "North", "North", "North"].entries()) {
      const { listing } = await draftListing(db, `+23480000009${30 + index}`, `first-interest-${index}`);
      ids.push(listing.id);
      await db.execute("UPDATE homes_listings SET area_label=$1,published_at=$2 WHERE id=$3", [area, index === 4 ? null : day(1 + index), listing.id]);
    }
    const interest = (listing: number, expressedAt: string | null, status = "expressed", tenantId = TENANT) => db.transaction(async tx => {
      await tx.execute("SET LOCAL session_replication_role = replica");
      const id = `interest-${listing}-${expressedAt}-${tenantId}`;
      await tx.execute(`INSERT INTO homes_interests(id,tenant_id,match_id,listing_id,listing_version,subscription_id,subscription_version,seeker_participant_id,status,review_digest,expressed_at,created_at,updated_at)
        VALUES($1,$2,$1,$3,1,'search',1,'seeker',$4,'digest',$5,$6,$6)`, [id, tenantId, ids[listing], status, expressedAt, day(1)]);
    });
    await interest(0, day(1, 9)); await interest(0, day(1, 2), "expired"); await interest(0, null, "review"); await interest(0, day(1, 1), "expressed", "other");
    await interest(1, day(2, 6), "withdrawn");
    await interest(2, null, "review");
    await interest(4, day(5, 1));
    const average = async (filter = {}) => (await staffPerformanceDashboard(db, actor, filter)).metrics.publicationToFirstInterestSecondsAverage;
    assert.equal(await average(), 4 * 3600, "2 hours and 6 hours; an erased or withdrawn person's recorded interest still counts");
    assert.equal(await average({ areaLabel: "Central" }), 4 * 3600);
    assert.equal(await average({ areaLabel: "North" }), null, "no expressed interest, or never published");
    assert.equal(await average({ fromTimestamp: day(2) }), 6 * 3600);
    assert.equal(await average({ toTimestamp: day(1) }), 2 * 3600);
    assert.equal(await average({ fromTimestamp: day(20), toTimestamp: day(21) }), null);

    let captured: { sql: string; params: unknown[] } | undefined;
    await staffPerformanceDashboard(new Proxy(db, { get(target, name) {
      const member = Reflect.get(target, name, target) as unknown;
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => { if (name === "queryOne" && String(args[0]).includes("first_interest")) captured = { sql: String(args[0]), params: args[1] as unknown[] }; return member.apply(target, args); };
    } }), actor);
    await db.execute("ANALYZE homes_listings"); await db.execute("ANALYZE homes_interests");
    const plan = await db.query<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${captured!.sql}`, captured!.params);
    const scans = plan.map(row => Object.values(row)[0]!).filter(line => line.includes("on homes_interests"));
    assert.equal(scans.length, 1); assert.match(scans[0]!, /loops=1\)/, "one read of the interests, not one per listing");
  } finally { await db.close(); }
});

test("badge review requires explicit expiry, binds current evidence and forwards the exact decision to the inspection port", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db); const actor = actorFor(opsAdmin, "ops_admin");
    const { listing } = await draftListing(db, "+2348000000927", "badge-listing");
    const evidence = { listingId: listing.id, listingVersion: listing.version, inspectionId: "inspection-review", inspectionStatus: "completed" as const, verifiedBadgeStatus: "pending_review" as const, evidenceMediaCount: 2, duplicateOrFraudSignals: [] as string[] };
    const calls: Record<string, unknown>[] = [];
    const port: import("../src/homes/mobile-staff-operations/types").StaffInspectionTrustPort = {
      getListingTrustEvidence: async () => evidence,
      reviewVerifiedBadge: async input => { calls.push(input); return { ...evidence, verifiedBadgeStatus: "verified" }; },
    };
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const input = { actionType: "approve_verified" as const, subjectId: listing.id, reason: "Inspection evidence reviewed", expiresAt: confirmationWindow(), inspectionTrust: port };
    await assert.rejects(() => stageStaffOperation(db, actor, input), /explicit future expiry/);
    await assert.rejects(() => stageStaffOperation(db, actor, { ...input, options: { expiresAt }, inspectionTrust: undefined }), /unavailable/);
    const first = await stageStaffOperation(db, actor, { ...input, options: { expiresAt } });
    evidence.evidenceMediaCount = 3;
    await assert.rejects(() => confirmStaffOperation(db, actor, { actionType: input.actionType, subjectId: listing.id, token: first.token, sourceEventId: "badge-stale", traceId: "badge-test", inspectionTrust: port }), /evidence changed/);
    assert.equal(calls.length, 0);
    const current = await stageStaffOperation(db, actor, { ...input, options: { expiresAt } });
    await confirmStaffOperation(db, actor, { actionType: input.actionType, subjectId: listing.id, token: current.token, sourceEventId: "badge-current", traceId: "badge-test", inspectionTrust: port });
    assert.equal(calls.length, 1); assert.equal(calls[0].expiresAt, expiresAt); assert.equal(calls[0].actorUserId, actor.userId); assert.equal(calls[0].tenantId, TENANT); assert.equal(calls[0].listingVersion, listing.version); assert.equal(calls[0].reason, input.reason);
  } finally { await db.close(); }
});

test("staff expiry affects only the selected pass when another pass is already due", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { superAdmin, actorFor } = await staffFixture(db); const actor = actorFor(superAdmin, "super_admin");
    const product = await createHomesAccessProduct(db, { tenantId: TENANT, code: "scoped-expiry", version: 1, durationHours: 24, benefits: ["instant_alerts"], status: "active" });
    await updateLaunchFlags(db, { actor, flags: { homesEnabled: true, supplyEnabled: false, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: true, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false }, reason: "Local test access", expectedVersion: 0, sourceEventId: "expiry-flags", traceId: "expiry-test" });
    for (const [phone, event] of [["+2348000000928", "due-first"], ["+2348000000929", "due-second"]]) {
      const participant = (await draftListing(db, phone, event)).participant;
      const staged = await stageStaffOperation(db, actor, { actionType: "activate_access_grant", subjectId: participant.id, reason: "Local test grant", options: { productId: product.id }, expiresAt: confirmationWindow() });
      await confirmStaffOperation(db, actor, { actionType: "activate_access_grant", subjectId: participant.id, token: staged.token, sourceEventId: event, traceId: "expiry-test" });
    }
    const grants = await listAccessGrants(db, actor);
    await db.execute("UPDATE homes_access_grants SET expires_at = '2020-01-01T00:00:00.000Z' WHERE tenant_id = $1", [TENANT]);
    const chosen = grants[0].grant.id; const untouched = grants[1].grant.id;
    const staged = await stageStaffOperation(db, actor, { actionType: "expire_access_grant", subjectId: chosen, reason: "Expire selected pass only", expiresAt: confirmationWindow() });
    await confirmStaffOperation(db, actor, { actionType: "expire_access_grant", subjectId: chosen, token: staged.token, sourceEventId: "chosen-expiry", traceId: "expiry-test" });
    const statuses = new Map((await listAccessGrants(db, actor)).map(item => [item.grant.id, item.grant.status]));
    assert.equal(statuses.get(chosen), "expired"); assert.equal(statuses.get(untouched), "active");
    const events = await db.query<{ grant_id: string }>("SELECT grant_id FROM homes_access_events WHERE event_type = 'grant_expired'");
    assert.deepEqual(events.map(event => event.grant_id), [chosen]);
    const audit = await db.query<{ subject_id: string; reason: string }>("SELECT subject_id, reason FROM homes_staff_action_events WHERE action_type = 'expire_access_grant'");
    assert.deepEqual(audit.map(event => ({ subject: event.subject_id, reason: event.reason })), [{ subject: chosen, reason: "Expire selected pass only" }]);
  } finally { await db.close(); }
});

test("launch changes reject non-booleans and cannot claim open beta while active approved testers remain", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { superAdmin, actorFor } = await staffFixture(db); const actor = actorFor(superAdmin, "super_admin");
    const flags = { homesEnabled: true, supplyEnabled: false, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: false, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false };
    await addApprovedTester(db, { actor, phoneNumber: "+2348000000930", note: "Local QA tester", sourceEventId: "tester-open", traceId: "launch-validation" });
    await assert.rejects(() => updateLaunchFlags(db, { actor, flags: { ...flags, homesEnabled: "false" } as unknown as typeof flags, reason: "Invalid flag", expectedVersion: 0, sourceEventId: "invalid-flag", traceId: "launch-validation" }), /explicit boolean/);
    await assert.rejects(() => updateLaunchFlags(db, { actor, flags: { ...flags, openBetaEnabled: true }, reason: "Open beta", expectedVersion: 0, sourceEventId: "invalid-open", traceId: "launch-validation" }), /empty closed beta allowlist/);
    assert.equal((await readLaunchControls(db, actor)).flags.homesEnabled, false);
  } finally { await db.close(); }
});

test("old approval cannot restore a tester revoked after the approval was staged", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { superAdmin, actorFor } = await staffFixture(db); const first = actorFor(superAdmin, "super_admin"); const second = { ...first, sessionId: "second-staff-session" };
    const phoneNumber = "+2348000000931";
    const tester = await addApprovedTester(db, { actor: first, phoneNumber, note: "Local tester", sourceEventId: "stale-tester-add", traceId: "tester-binding" });
    const oldApproval = await stageStaffOperation(db, first, { actionType: "add_approved_tester", subjectId: TENANT, reason: "Old approval", options: { phoneNumber }, expiresAt: confirmationWindow() });
    const revocation = await stageStaffOperation(db, second, { actionType: "revoke_approved_tester", subjectId: tester.id, reason: "Tester access revoked", expiresAt: confirmationWindow() });
    await confirmStaffOperation(db, second, { actionType: "revoke_approved_tester", subjectId: tester.id, token: revocation.token, sourceEventId: "newer-revocation", traceId: "tester-binding" });
    await assert.rejects(() => confirmStaffOperation(db, first, { actionType: "add_approved_tester", subjectId: TENANT, token: oldApproval.token, sourceEventId: "old-approval", traceId: "tester-binding" }), /changed after review/);
    const current = await readLaunchControls(db, first); assert.equal(current.approvedTesters[0].status, "revoked"); assert.equal(current.approvedTesters[0].revokeReason, "Tester access revoked");
  } finally { await db.close(); }
});

test("shared audit preserves original listing and report states, and rejection uses domain event metadata", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { opsAdmin, actorFor } = await staffFixture(db); const actor = actorFor(opsAdmin, "ops_admin");
    const { listing, participant } = await draftListing(db, "+2348000000932", "audit-transition");
    const report = await reportHomesListing(db, { tenantId: TENANT, listingId: listing.id, reporterParticipantId: participant.id, reason: "Wrong rent", sourceEventId: "audit-report" });
    for (const [actionType, subjectId, options] of [["reject_listing", listing.id, {}], ["resolve_abuse_report", report.id, { outcome: "resolved" }]] as const) {
      const stage = await stageStaffOperation(db, actor, { actionType, subjectId, options, reason: "Reviewed evidence", expiresAt: confirmationWindow() });
      await confirmStaffOperation(db, actor, { actionType, subjectId, token: stage.token, sourceEventId: actionType, traceId: "audit-transition" });
    }
    const rows = await db.query<{ action: string; before_snapshot: string; after_snapshot: string }>("SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE entity_id IN ($1,$2)", [listing.id, report.id]);
    const rejection = rows.find(row => row.action === "homes.listing.rejected")!;
    const resolution = rows.find(row => row.action === "homes.abuse_report.reviewed")!;
    assert.equal(JSON.parse(rejection.before_snapshot).status, "draft"); assert.equal(JSON.parse(rejection.after_snapshot).status, "rejected");
    assert.equal(JSON.parse(resolution.before_snapshot).status, "open");
    // IDs and status only: the staff outcome reason stays on the report and the staff action event.
    assert.deepEqual(JSON.parse(resolution.after_snapshot), { status: "resolved", listingId: listing.id });
    const event = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM homes_listing_events WHERE listing_id = $1 AND event_type = 'listing_rejected'", [listing.id]);
    assert.equal(JSON.parse(event!.metadata_json).terminal, true);
  } finally { await db.close(); }
});

test("one-time operations product versions fail closed at review and confirm with clear new-version guidance", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { superAdmin, actorFor } = await staffFixture(db); const actor = actorFor(superAdmin, "super_admin");
    const participant = (await draftListing(db, "+2348000000933", "one-time-participant")).participant;
    const product = await createHomesAccessProduct(db, { tenantId: TENANT, code: "one-time-pass", version: 1, durationHours: 24, benefits: ["instant_alerts"], status: "active" });
    await updateLaunchFlags(db, { actor, flags: { homesEnabled: true, supplyEnabled: false, demandEnabled: false, matchingEnabled: false, urgencyAccessEnabled: true, inspectionHiringEnabled: false, closedBetaEnabled: true, openBetaEnabled: false }, reason: "Local test access", expectedVersion: 0, sourceEventId: "one-time-flags", traceId: "one-time" });
    const input = { actionType: "activate_access_grant" as const, subjectId: participant.id, reason: "Local test grant", options: { productId: product.id }, expiresAt: confirmationWindow() };
    const first = await stageStaffOperation(db, actor, input);
    const otherActor = { ...actor, sessionId: "other-grant-session" };
    const concurrent = await stageStaffOperation(db, otherActor, input);
    await confirmStaffOperation(db, actor, { actionType: input.actionType, subjectId: participant.id, token: first.token, sourceEventId: "one-time-first", traceId: "one-time" });
    await assert.rejects(() => stageStaffOperation(db, actor, input), /already active.*Create a new product version/);
    await assert.rejects(() => confirmStaffOperation(db, otherActor, { actionType: input.actionType, subjectId: participant.id, token: concurrent.token, sourceEventId: "one-time-concurrent", traceId: "one-time" }), /Create a new product version/);
    const grant = (await listAccessGrants(db, actor))[0].grant;
    const expiry = await stageStaffOperation(db, actor, { actionType: "expire_access_grant", subjectId: grant.id, reason: "Local test expiry", expiresAt: confirmationWindow() });
    await confirmStaffOperation(db, actor, { actionType: "expire_access_grant", subjectId: grant.id, token: expiry.token, sourceEventId: "one-time-expiry", traceId: "one-time" });
    await assert.rejects(() => stageStaffOperation(db, actor, input), /already expired.*Create a new product version/);
    assert.equal((await listAccessGrants(db, actor)).length, 1); assert.equal((await listAccessGrants(db, actor))[0].grant.status, "expired");
    const next = await createHomesAccessProduct(db, { tenantId: TENANT, code: "one-time-pass", version: 2, durationHours: 24, benefits: ["instant_alerts"], status: "active" });
    const nextStage = await stageStaffOperation(db, actor, { ...input, options: { productId: next.id } });
    await confirmStaffOperation(db, actor, { actionType: input.actionType, subjectId: participant.id, token: nextStage.token, sourceEventId: "one-time-next", traceId: "one-time" });
    assert.deepEqual((await listAccessGrants(db, actor)).map(item => item.grant.status).sort(), ["active", "expired"]);
    const nextGrant = (await listAccessGrants(db, actor)).find(item => item.grant.status === "active")!.grant;
    const revoke = await stageStaffOperation(db, actor, { actionType: "revoke_access_grant", subjectId: nextGrant.id, reason: "Local test revoke", expiresAt: confirmationWindow() });
    await confirmStaffOperation(db, actor, { actionType: "revoke_access_grant", subjectId: nextGrant.id, token: revoke.token, sourceEventId: "one-time-revoke", traceId: "one-time" });
    await assert.rejects(() => stageStaffOperation(db, actor, { ...input, options: { productId: next.id } }), /already revoked.*Create a new product version/);
  } finally { await db.close(); }
});
