import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import {
  NEO_FOOTBALL_COMPETITION_EXAMPLE,
  NEO_TRAINING_ACADEMY_EXAMPLE,
} from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft,
  previewNeoApplicationDefinition,
  publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  acceptNeoWorkspaceInvitation,
  createNeoWorkspaceInvitation,
  createNeoWorkspaceRole,
} from "../src/neo-core/membership";
import {
  createProgrammeInstance,
  createProgrammeSubmission,
  decideProgrammeCapacityChange,
  getProgrammeCapacitySummary,
  getProgrammeInstance,
  getProgrammeSubmission,
  listProgrammeInstances,
  NeoProgrammeRuntimeError,
  proposeProgrammeCapacityChange,
  recordProgrammePaymentEvent,
  transitionProgrammeInstanceStatus,
  transitionProgrammeSubmissionStatus,
  updateProgrammeSubmissionDraft,
} from "../src/neo-core/programme-runtime";

const NOW = "2026-12-15T10:00:00.000Z";

function cloneFixture<T>(fixture: T): T {
  return JSON.parse(JSON.stringify(fixture)) as T;
}

function expectsCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof NeoProgrammeRuntimeError, `expected NeoProgrammeRuntimeError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

async function ownerAndWorkspace(db: AppDatabase, phoneNumber: string, name: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW });
  return { user, workspace };
}

async function publishedDefinition(db: AppDatabase, ownerId: string, workspaceId: string, key: string, definition: unknown) {
  const draft = await createNeoApplicationDraft(db, { actorUserId: ownerId, workspaceId, key, name: key, definition, now: NOW });
  const preview = await previewNeoApplicationDefinition(db, { actorUserId: ownerId, workspaceId, definitionId: draft.id });
  const published = await publishNeoApplicationDefinition(db, { actorUserId: ownerId, workspaceId, definitionId: draft.id, expectedDigest: preview.digestSha256, now: NOW });
  return { draft, version: published.version };
}

async function openInstance(db: AppDatabase, ownerId: string, workspaceId: string, definitionId: string, versionId: string, key: string, closesAt?: string) {
  const instance = await createProgrammeInstance(db, { actorUserId: ownerId, workspaceId, definitionId, versionId, key, name: `Programme ${key}`, closesAt, now: NOW });
  return await transitionProgrammeInstanceStatus(db, { actorUserId: ownerId, workspaceId, instanceId: instance.id, to: "open", now: "2026-12-15T10:00:01.000Z" });
}

async function addMember(db: AppDatabase, ownerId: string, workspaceId: string, phoneNumber: string, name: string, roleKey: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["buyer"] });
  const { token } = await createNeoWorkspaceInvitation(db, {
    actorUserId: ownerId, workspaceId, invitedPhoneNumber: phoneNumber, roleKey,
    expiresAt: "2026-12-16T10:00:00.000Z", now: NOW,
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token, now: "2026-12-15T10:02:00.000Z" });
  return user;
}

test("instances bind published versions, persist and enforce lifecycle/idempotent transitions", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100001", "Runtime Owner");
    const other = await ownerAndWorkspace(db, "+2348014100002", "Runtime Other");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", NEO_FOOTBALL_COMPETITION_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026", "2031-01-01T00:00:00.000Z");
    assert.equal(instance.status, "open");
    assert.equal(instance.effectiveMaxApplications, 32);
    assert.equal(instance.definitionId, published.draft.id);
    assert.equal(instance.versionId, published.version.id);
    const again = await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "open" });
    assert.equal(again.status, "open");
    assert.equal((await listProgrammeInstances(db, { actorUserId: owner.id, workspaceId: workspace.id })).length, 1);
    assert.deepEqual(await getProgrammeInstance(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id }), instance);
    await assert.rejects(
      () => transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "draft" }),
      expectsCode("invalid_transition"),
    );
    await assert.rejects(
      () => getProgrammeInstance(db, { actorUserId: other.user.id, workspaceId: workspace.id, instanceId: instance.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => createProgrammeInstance(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: published.draft.id, versionId: published.version.id, key: "football-2026", name: "Duplicate", now: NOW }),
      expectsCode("conflict"),
    );
    const closed = await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "closed", now: "2026-12-15T12:00:00.000Z" });
    assert.equal(closed.status, "closed");
    assert.ok(closed.closedAt);
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" }),
      expectsCode("instance_closed"),
    );
  } finally {
    await db.close();
  }
});

test("submission lifecycle, participant limits, capacity changes and payment events converge deterministically", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100003", "Flow Owner");
    const academy = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    academy.capacity.maxRecords = 2;
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academy);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application", answers: { student_name: "Ada" }, now: NOW });
    assert.equal(app.status, "draft");
    assert.equal(app.paymentStatus, "not_recorded");
    const updated = await updateProgrammeSubmissionDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, answers: { student_name: "Ada Okafor" } });
    assert.equal(updated.answers.student_name, "Ada Okafor");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" })).status, "submitted");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted" })).status, "submitted");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "under_review", now: "2026-12-15T10:02:00.000Z" })).status, "under_review");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "approved", now: "2026-12-15T10:03:00.000Z" })).status, "approved");
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "withdrawn" }),
      expectsCode("invalid_transition"),
    );
    const second = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: second.id, to: "submitted", now: "2026-12-15T10:04:00.000Z" });
    const third = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: third.id, to: "submitted", now: "2026-12-15T10:05:00.000Z" }),
      expectsCode("capacity_full"),
    );
    const summary = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(summary.effectiveMaxApplications, 2);
    assert.equal(summary.occupiedApplications, 1);
    assert.equal(summary.acceptedApplications, 1);
    assert.equal(summary.availableApplications, 0);
    assert.equal(summary.maxAmountMinorUnits, 3_000_000_000);
    assert.equal(summary.acceptedAmountMinorUnits, 15_000_000);

    const proposal = await proposeProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, proposedMaxApplications: 1, now: "2026-12-15T10:06:00.000Z" });
    assert.equal(proposal.status, "proposed");
    assert.equal((await getProgrammeInstance(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id })).effectiveMaxApplications, 2);
    await assert.rejects(
      () => proposeProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, proposedMaxApplications: 3 }),
      expectsCode("conflict"),
    );
    await assert.rejects(
      () => decideProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, changeId: proposal.id, decision: "approved", now: "2026-12-15T10:07:00.000Z" }),
      expectsCode("conflict"),
    );
    await decideProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, changeId: proposal.id, decision: "rejected", now: "2026-12-15T10:07:00.000Z" });
    const increase = await proposeProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, proposedMaxApplications: 3, now: "2026-12-15T10:08:00.000Z" });
    const approvedChange = await decideProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, changeId: increase.id, decision: "approved", now: "2026-12-15T10:09:00.000Z" });
    assert.equal(approvedChange.status, "approved");
    assert.equal((await getProgrammeInstance(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id })).effectiveMaxApplications, 3);
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: third.id, to: "submitted", now: "2026-12-15T10:10:00.000Z" })).status, "submitted");

    const verified = await recordProgrammePaymentEvent(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: second.id,
      providerEventKey: "pay-1", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:11:00.000Z",
    });
    assert.equal(verified.duplicate, false);
    assert.equal(verified.submission.paymentStatus, "verified");
    const duplicate = await recordProgrammePaymentEvent(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: second.id,
      providerEventKey: "pay-1", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:12:00.000Z",
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE provider_event_key = 'pay-1'"))?.count, 1);
    const concurrentDeliveries = await Promise.all([0, 1].map(() => recordProgrammePaymentEvent(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: third.id,
      providerEventKey: "pay-race", status: "failed", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:12:30.000Z",
    })));
    assert.deepEqual(concurrentDeliveries.map((delivery) => delivery.duplicate).sort(), [false, true]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE provider_event_key = 'pay-race'"))?.count, 1);
    await assert.rejects(
      () => recordProgrammePaymentEvent(db, {
        actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: second.id,
        providerEventKey: "pay-1", status: "verified", amountMinorUnits: 15_000_001, currency: "NGN",
      }),
      expectsCode("payment_mismatch"),
    );
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: second.id, to: "withdrawn", now: "2026-12-15T10:13:00.000Z" });
    const delayed = await recordProgrammePaymentEvent(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: second.id,
      providerEventKey: "pay-delayed", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:14:00.000Z",
    });
    assert.equal(delayed.submission.paymentStatus, "refund_required");
    const after = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(after.acceptedApplications, 1);
    assert.equal(after.occupiedApplications, 1);
    assert.equal(after.refundRequiredCount, 1);
    assert.equal(after.verifiedPaymentCount, 0);
    assert.equal((await getProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: second.id })).paymentStatus, "refund_required");
  } finally {
    await db.close();
  }
});

test("concurrent submissions cannot exceed capacity and cross-workspace access fails closed", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100004", "Race Owner");
    const other = await ownerAndWorkspace(db, "+2348014100005", "Race Other");
    const small = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    small.capacity.maxRecords = 3;
    const published = await publishedDefinition(db, owner.id, workspace.id, "race", small);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "race-2026");
    const submissions = [];
    for (let index = 0; index < 5; index += 1) {
      submissions.push(await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application", answers: { index } }));
    }
    const results = await Promise.allSettled(submissions.map((submission, index) =>
      transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: submission.id, to: "submitted", now: `2026-12-15T10:1${index}:00.000Z` })));
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 3);
    assert.equal(rejected.length, 2);
    for (const result of rejected) {
      assert.ok(result.status === "rejected");
      assert.ok(result.reason instanceof NeoProgrammeRuntimeError);
      assert.equal((result.reason as NeoProgrammeRuntimeError).code, "capacity_full");
    }
    const summary = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(summary.occupiedApplications, 3);
    assert.equal(summary.availableApplications, 0);
    await assert.rejects(
      () => getProgrammeCapacitySummary(db, { actorUserId: other.user.id, workspaceId: workspace.id, instanceId: instance.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: other.user.id, workspaceId: owner.id, instanceId: instance.id, kind: "application" }),
      expectsCode("forbidden"),
    );
  } finally {
    await db.close();
  }
});

test("football invariants derive from records and team 33 is rejected for capacity", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100006", "Football Owner");
    const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", definition);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026", "2031-01-01T00:00:00.000Z");

    // Derive the expected invariants from the stored definition, not from engine constants.
    const maxRecords = definition.capacity.maxRecords; // 32 teams
    const limit = definition.capacity.participantLimits[0];
    assert.ok(limit);
    const maxPerRecord = limit.maxPerRecord; // 18 players per team
    const teamFee = definition.payments.rules[0]!.amountMinorUnits; // one-off fee per team

    // Register every team through the public service API, each with its full 18-player squad.
    const teams: string[] = [];
    for (let teamNumber = 1; teamNumber <= maxRecords; teamNumber += 1) {
      const team = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
      teams.push(team.id);
      for (let index = 0; index < maxPerRecord; index += 1) {
        await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: team.id });
      }
    }
    assert.equal(teams.length, maxRecords);

    // Exercise the participant limit through the service API: a 19th player is rejected.
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: teams[0]! }),
      expectsCode("participant_limit"),
    );

    // Submit and approve all 32 teams through the service API.
    for (let index = 0; index < teams.length; index += 1) {
      await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: teams[index]!, to: "submitted", now: `2026-12-15T11:${String(index).padStart(2, "0")}:00.000Z` });
      await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: teams[index]!, to: "approved", now: `2026-12-15T12:${String(index).padStart(2, "0")}:00.000Z` });
    }

    // Team 33 must be rejected for capacity without oversubscribing.
    const thirtyThird = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: thirtyThird.id, to: "submitted", now: "2026-12-15T13:00:00.000Z" }),
      expectsCode("capacity_full"),
    );

    // All invariants are derived from records/definition, not hardcoded in the engine.
    const summary = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(summary.effectiveMaxApplications, maxRecords);
    assert.equal(summary.acceptedApplications, maxRecords);
    assert.equal(summary.acceptedParticipants, maxRecords * maxPerRecord);
    assert.equal(summary.maxParticipants, maxRecords * maxPerRecord);
    assert.equal(summary.maxAmountMinorUnits, definition.capacity.maxAmountMinorUnits);
    assert.equal(summary.acceptedAmountMinorUnits, teamFee * maxRecords);

    // The football maxima are 32 teams, 576 players and ₦3,200,000 = 320,000,000 kobo.
    assert.equal(summary.acceptedApplications, 32);
    assert.equal(summary.acceptedParticipants, 576);
    assert.equal(summary.maxAmountMinorUnits, 320_000_000);
    assert.equal(summary.acceptedAmountMinorUnits, 320_000_000);

    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application", recordKey: "wrong" }),
      expectsCode("invalid_input"),
    );
  } finally {
    await db.close();
  }
});

test("registration window rejects submissions before open and after close using the injected clock", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100007", "Window Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-window", "2026-12-15T11:00:00.000Z");
    assert.equal(instance.status, "open");

    const beforeOpen = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: beforeOpen.id, to: "submitted", now: "2026-12-15T09:00:00.000Z" }),
      expectsCode("instance_closed"),
    );

    const inWindow = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: inWindow.id, to: "submitted", now: "2026-12-15T10:30:00.000Z" })).status, "submitted");

    const afterClose = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: afterClose.id, to: "submitted", now: "2026-12-15T11:30:00.000Z" }),
      expectsCode("instance_closed"),
    );

    // Pausing the instance also closes registration, regardless of the window.
    await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "paused", now: "2026-12-15T10:40:00.000Z" });
    const pausedDraft = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: pausedDraft.id, to: "submitted", now: "2026-12-15T10:45:00.000Z" }),
      expectsCode("instance_closed"),
    );
  } finally {
    await db.close();
  }
});

test("programme survives reconnection and every transition is audited", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_persist_${randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(url, { schema, dropSchemaOnClose: false });
  await runMigrations(first);
  let ownerId = "";
  let workspaceId = "";
  let instanceId = "";
  let submissionId = "";
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(first, "+2348014100008", "Persist Owner");
    ownerId = owner.id;
    workspaceId = workspace.id;
    const published = await publishedDefinition(first, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(first, owner.id, workspace.id, published.draft.id, published.version.id, "academy-persist");
    instanceId = instance.id;
    const team = await createProgrammeSubmission(first, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    submissionId = team.id;
    await transitionProgrammeSubmissionStatus(first, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: team.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });
  } finally {
    await first.close();
  }

  // Reopen the same schema on a fresh connection to prove restart persistence.
  const second = openDatabase(url, { schema, dropSchemaOnClose: true });
  try {
    const loaded = await getProgrammeInstance(second, { actorUserId: ownerId, workspaceId: workspaceId, instanceId });
    assert.equal(loaded.status, "open");
    assert.equal(loaded.effectiveMaxApplications, 200);
    const submission = await getProgrammeSubmission(second, { actorUserId: ownerId, workspaceId: workspaceId, submissionId });
    assert.equal(submission.status, "submitted");

    const rows = await second.query<{ action: string }>(
      "SELECT action FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number ASC",
      [workspaceId],
    );
    const actions = new Set(rows.map((row) => row.action));
    assert.ok(actions.has("neo.programme_instance.created"));
    assert.ok(actions.has("neo.programme_instance.status_changed"));
    assert.ok(actions.has("neo.programme_submission.created"));
    assert.ok(actions.has("neo.programme_submission.transitioned"));
  } finally {
    await second.close();
  }
});

test("payment and withdraw/reject converge to refund_required regardless of order, including a concurrent race", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_payrace_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100011", "Converge Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-converge");
    const total = 15_000_000;

    // Order 1: verified payment first, then withdraw.
    const paidFirst = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: paidFirst.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });
    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: paidFirst.id, providerEventKey: "conv-pay-a", status: "verified", amountMinorUnits: total, currency: "NGN", now: "2026-12-15T10:02:00.000Z" })).submission.paymentStatus, "verified");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: paidFirst.id, to: "withdrawn", now: "2026-12-15T10:03:00.000Z" })).paymentStatus, "refund_required");

    // Order 2: reject first, then verified payment.
    const rejectedFirst = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: rejectedFirst.id, to: "submitted", now: "2026-12-15T10:04:00.000Z" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: rejectedFirst.id, to: "under_review", now: "2026-12-15T10:05:00.000Z" });
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: rejectedFirst.id, to: "rejected", now: "2026-12-15T10:06:00.000Z" })).paymentStatus, "not_recorded");
    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: rejectedFirst.id, providerEventKey: "conv-pay-b", status: "verified", amountMinorUnits: total, currency: "NGN", now: "2026-12-15T10:07:00.000Z" })).submission.paymentStatus, "refund_required");

    // Concurrent payment-vs-withdraw on two connections converge to the same final state.
    const raced = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: raced.id, to: "submitted", now: "2026-12-15T10:08:00.000Z" });
    const second = openDatabase(url, { schema, dropSchemaOnClose: false });
    try {
      await Promise.all([
        recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: raced.id, providerEventKey: "conv-race", status: "verified", amountMinorUnits: total, currency: "NGN", now: "2026-12-15T10:09:00.000Z" }),
        transitionProgrammeSubmissionStatus(second, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: raced.id, to: "withdrawn", now: "2026-12-15T10:09:00.000Z" }),
      ]);
      const final = await getProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: raced.id });
      assert.equal(final.status, "withdrawn");
      assert.equal(final.paymentStatus, "refund_required");
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE submission_id = $1", [raced.id]))?.count, 1);
    } finally {
      await second.close();
    }
  } finally {
    await db.close();
  }
});

test("payment status reflects cumulative verified amount against the required total", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100012", "Amount Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-amount");

    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });

    // One kobo (1 minor unit) must not mark a ₦150,000 application paid.
    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "amt-1", status: "verified", amountMinorUnits: 1, currency: "NGN", now: "2026-12-15T10:02:00.000Z" })).submission.paymentStatus, "partially_paid");
    // Instalment-sized partial payments accumulate toward the required total.
    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "amt-2", status: "verified", amountMinorUnits: 5_000_000, currency: "NGN", now: "2026-12-15T10:03:00.000Z" })).submission.paymentStatus, "partially_paid");
    // Exact total marks the application verified.
    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "amt-3", status: "verified", amountMinorUnits: 9_999_999, currency: "NGN", now: "2026-12-15T10:04:00.000Z" })).submission.paymentStatus, "verified");
    // Overpayment stays verified and keeps every event as evidence (no auto-refund).
    const over = await recordProgrammePaymentEvent(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "amt-4", status: "verified", amountMinorUnits: 5_000_000, currency: "NGN", now: "2026-12-15T10:05:00.000Z" });
    assert.equal(over.submission.paymentStatus, "verified");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE submission_id = $1", [app.id]))?.count, 4);
  } finally {
    await db.close();
  }
});

test("capacity summary stays internally consistent under concurrent approvals", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100013", "Snapshot Owner");
    const academy = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    academy.capacity.maxRecords = 5;
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academy);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-snapshot");

    const apps: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
      await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: `2026-12-15T10:1${index}:00.000Z` });
      await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "under_review", now: `2026-12-15T10:2${index}:00.000Z` });
      apps.push(app.id);
    }
    // Concurrent approvals and summary reads must never double-count a place.
    await Promise.all([
      ...apps.map((id, index) => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: id, to: "approved", now: `2026-12-15T10:3${index}:00.000Z` })),
      ...Array.from({ length: 20 }, async () => {
        const summary = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
        assert.ok(summary.occupiedApplications + summary.acceptedApplications <= 5, `double-counted: ${summary.occupiedApplications} + ${summary.acceptedApplications}`);
      }),
    ]);
    const summary = await getProgrammeCapacitySummary(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(summary.acceptedApplications, 5);
    assert.equal(summary.occupiedApplications, 0);
    assert.equal(summary.availableApplications, 0);
  } finally {
    await db.close();
  }
});

test("participant transitions enforce an open parent application but still allow withdrawal", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100014", "Parent Owner");
    const fixture = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    fixture.capacity.participantLimits = [{ key: "players_per_team", recordKey: "team", minPerRecord: 0, maxPerRecord: 18 }];
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", fixture);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-parent", "2031-01-01T00:00:00.000Z");

    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const participant = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: participant.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" })).status, "submitted");

    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "withdrawn", now: "2026-12-15T10:02:00.000Z" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: participant.id, to: "approved", now: "2026-12-15T10:03:00.000Z" }),
      expectsCode("invalid_transition"),
    );
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: participant.id, to: "withdrawn", now: "2026-12-15T10:04:00.000Z" })).status, "withdrawn");

    const app2 = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const participant2 = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app2.id });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app2.id, to: "submitted", now: "2026-12-15T10:05:00.000Z" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app2.id, to: "under_review", now: "2026-12-15T10:06:00.000Z" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app2.id, to: "rejected", now: "2026-12-15T10:07:00.000Z" });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: participant2.id, to: "submitted", now: "2026-12-15T10:08:00.000Z" }),
      expectsCode("invalid_transition"),
    );
  } finally {
    await db.close();
  }
});

test("a withdrawn participant reuses its slot for a replacement", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100015", "Slot Owner");
    const fixture = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    fixture.capacity.participantLimits = [{ key: "one_per_team", recordKey: "team", minPerRecord: 0, maxPerRecord: 1 }];
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", fixture);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-slot", "2031-01-01T00:00:00.000Z");

    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const first = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    assert.equal(first.participantIndex, 0);
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id }),
      expectsCode("participant_limit"),
    );
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: first.id, to: "withdrawn", now: "2026-12-15T10:01:00.000Z" });
    const replacement = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    assert.equal(replacement.participantIndex, 0);
  } finally {
    await db.close();
  }
});

test("programme/submission/summary reads require the specific permission, not just workspace.read", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100016", "Read Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-read");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });

    await createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "limited_reader", name: "Limited reader", permissions: ["workspace.read"], now: NOW });
    const limited = await addMember(db, owner.id, workspace.id, "+2348014100017", "Limited Reader", "limited_reader");
    await assert.rejects(() => getProgrammeInstance(db, { actorUserId: limited.id, workspaceId: workspace.id, instanceId: instance.id }), expectsCode("forbidden"));
    await assert.rejects(() => listProgrammeInstances(db, { actorUserId: limited.id, workspaceId: workspace.id }), expectsCode("forbidden"));
    await assert.rejects(() => getProgrammeSubmission(db, { actorUserId: limited.id, workspaceId: workspace.id, submissionId: app.id }), expectsCode("forbidden"));
    await assert.rejects(() => getProgrammeCapacitySummary(db, { actorUserId: limited.id, workspaceId: workspace.id, instanceId: instance.id }), expectsCode("forbidden"));

    const reviewer = await addMember(db, owner.id, workspace.id, "+2348014100018", "Read Reviewer", "reviewer");
    assert.equal((await getProgrammeInstance(db, { actorUserId: reviewer.id, workspaceId: workspace.id, instanceId: instance.id })).id, instance.id);
    assert.equal((await getProgrammeSubmission(db, { actorUserId: reviewer.id, workspaceId: workspace.id, submissionId: app.id })).id, app.id);
    await assert.rejects(() => getProgrammeCapacitySummary(db, { actorUserId: reviewer.id, workspaceId: workspace.id, instanceId: instance.id }), expectsCode("forbidden"));
  } finally {
    await db.close();
  }
});

test("submission.review / submission.approve / programme.manage / payment.manage are enforced per permission", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100019", "Perm Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-perm");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });

    const reviewer = await addMember(db, owner.id, workspace.id, "+2348014100020", "Perm Reviewer", "reviewer");
    const finance = await addMember(db, owner.id, workspace.id, "+2348014100021", "Perm Finance", "finance");

    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: reviewer.id, workspaceId: workspace.id, submissionId: app.id, to: "under_review", now: "2026-12-15T10:02:00.000Z" })).status, "under_review");
    await assert.rejects(() => createProgrammeSubmission(db, { actorUserId: reviewer.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" }), expectsCode("forbidden"));
    await assert.rejects(() => recordProgrammePaymentEvent(db, { actorUserId: reviewer.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "perm-1", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN" }), expectsCode("forbidden"));

    assert.equal((await recordProgrammePaymentEvent(db, { actorUserId: finance.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id, providerEventKey: "perm-2", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:03:00.000Z" })).submission.paymentStatus, "verified");
    await assert.rejects(() => transitionProgrammeSubmissionStatus(db, { actorUserId: finance.id, workspaceId: workspace.id, submissionId: app.id, to: "approved", now: "2026-12-15T10:04:00.000Z" }), expectsCode("forbidden"));

    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: reviewer.id, workspaceId: workspace.id, submissionId: app.id, to: "approved", now: "2026-12-15T10:05:00.000Z" })).status, "approved");
  } finally {
    await db.close();
  }
});

test("audit failure rolls back state changes and idempotent transitions write no extra audit row", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100022", "Audit Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-audit");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });

    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:02:00.000Z" });
    const transitionAudits = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_type = 'neo_programme_submission' AND subject_id = $2 AND action = 'neo.programme_submission.transitioned'",
      [workspace.id, app.id],
    );
    assert.equal(transitionAudits?.count, 1);

    let failingDb: AppDatabase;
    failingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes("INSERT INTO neo_workspace_audit_events")) throw new Error("injected immutable audit failure");
            return await target.execute(sql, params);
          };
        }
        if (property === "transaction") {
          return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(failingDb));
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(failingDb, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "under_review", now: "2026-12-15T10:03:00.000Z" }),
      /injected immutable audit failure/,
    );
    assert.equal((await getProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id })).status, "submitted");
    const postFailureAudits = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_type = 'neo_programme_submission' AND subject_id = $2 AND action = 'neo.programme_submission.transitioned'",
      [workspace.id, app.id],
    );
    assert.equal(postFailureAudits?.count, 1);
  } finally {
    await db.close();
  }
});

test("archived and closed instances reject instance transitions and capacity decisions", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100023", "Archive Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-archive");

    const proposal = await proposeProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, proposedMaxApplications: 100, now: "2026-12-15T10:01:00.000Z" });
    await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "closed", now: "2026-12-15T10:02:00.000Z" });
    await assert.rejects(
      () => decideProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, changeId: proposal.id, decision: "approved", now: "2026-12-15T10:03:00.000Z" }),
      expectsCode("conflict"),
    );

    await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "archived", now: "2026-12-15T10:04:00.000Z" });
    await assert.rejects(
      () => transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "archived", closesAt: "2026-12-16T10:00:00.000Z", now: "2026-12-15T10:05:00.000Z" }),
      expectsCode("conflict"),
    );
    const archived = await getProgrammeInstance(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id });
    assert.equal(archived.status, "archived");
    assert.equal(archived.closesAt, undefined);
    assert.equal(archived.effectiveMaxApplications, 200);
    await assert.rejects(
      () => decideProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, changeId: proposal.id, decision: "rejected", now: "2026-12-15T10:06:00.000Z" }),
      expectsCode("conflict"),
    );
    await assert.rejects(
      () => proposeProgrammeCapacityChange(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, proposedMaxApplications: 200, now: "2026-12-15T10:07:00.000Z" }),
      expectsCode("conflict"),
    );
  } finally {
    await db.close();
  }
});

test("a withdrawn non-last participant reuses the lowest unused index for its replacement", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100030", "Lowest Slot Owner");
    const fixture = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    fixture.capacity.participantLimits = [{ key: "two_per_team", recordKey: "team", minPerRecord: 0, maxPerRecord: 2 }];
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", fixture);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-lowest", "2031-01-01T00:00:00.000Z");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const first = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    const second = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    assert.equal(first.participantIndex, 0);
    assert.equal(second.participantIndex, 1);
    // Withdraw the NON-last participant (index 0) so index 1 stays active and index 0 is freed.
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: first.id, to: "withdrawn", now: "2026-12-15T10:01:00.000Z" });
    const replacement = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    assert.equal(replacement.participantIndex, 0);
    // Both slots (0 = replacement, 1 = second) are active again, so another participant must be rejected.
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id }),
      expectsCode("participant_limit"),
    );
  } finally {
    await db.close();
  }
});

test("concurrent replacements fill distinct freed slots under the instance lock", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100031", "Concurrent Slot Owner");
    const fixture = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    fixture.capacity.participantLimits = [{ key: "three_per_team", recordKey: "team", minPerRecord: 0, maxPerRecord: 3 }];
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", fixture);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-concurrent-slots", "2031-01-01T00:00:00.000Z");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const createParticipant = () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id });
    const first = await createParticipant();
    const second = await createParticipant();
    const third = await createParticipant();
    assert.deepEqual([first.participantIndex, second.participantIndex, third.participantIndex], [0, 1, 2]);
    for (const withdrawn of [first, second]) {
      await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: withdrawn.id, to: "withdrawn", now: "2026-12-15T10:01:00.000Z" });
    }
    const replacements = await Promise.all([createParticipant(), createParticipant()]);
    assert.deepEqual(replacements.map((replacement) => replacement.participantIndex).sort(), [0, 1]);
    await assert.rejects(() => createParticipant(), expectsCode("participant_limit"));
  } finally {
    await db.close();
  }
});

test("archived instances reject submission transitions and draft edits but still record payment evidence", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100031", "Archive Mutation Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-archived-mut");
    const draft = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const submitted = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: submitted.id, to: "submitted", now: "2026-12-15T10:01:00.000Z" });
    await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "archived", now: "2026-12-15T10:02:00.000Z" });

    // Draft edits are rejected on an archived instance.
    await assert.rejects(
      () => updateProgrammeSubmissionDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: draft.id, answers: { student_name: "Changed" } }),
      expectsCode("conflict"),
    );
    // Submission transitions are rejected on an archived instance.
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: submitted.id, to: "under_review", now: "2026-12-15T10:03:00.000Z" }),
      expectsCode("conflict"),
    );
    // Documented rule: withdrawal is also rejected on an archived instance (the lifecycle is terminal).
    await assert.rejects(
      () => transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: submitted.id, to: "withdrawn", now: "2026-12-15T10:03:00.000Z" }),
      expectsCode("conflict"),
    );
    // Provider evidence is never dropped: payment evidence is still recorded and reconciled on archived instances.
    const payment = await recordProgrammePaymentEvent(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: submitted.id,
      providerEventKey: "arch-pay", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:04:00.000Z",
    });
    assert.equal(payment.duplicate, false);
    assert.equal(payment.submission.paymentStatus, "verified");
  } finally {
    await db.close();
  }
});

test("limited custom roles operate under their own permission without workspace.read", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100032", "Limited Perm Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-limited");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });

    // payment.manage only: recording evidence must not re-check workspace.read.
    await createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "payment_only", name: "Payment only", permissions: ["payment.manage"], now: NOW });
    const payer = await addMember(db, owner.id, workspace.id, "+2348014100033", "Payment Only", "payment_only");
    assert.equal((await recordProgrammePaymentEvent(db, {
      actorUserId: payer.id, workspaceId: workspace.id, instanceId: instance.id, submissionId: app.id,
      providerEventKey: "lim-pay", status: "verified", amountMinorUnits: 15_000_000, currency: "NGN", now: "2026-12-15T10:01:00.000Z",
    })).submission.paymentStatus, "verified");

    // submission.review only: the reject path (which reconciles payment) must not re-check workspace.read.
    await transitionProgrammeSubmissionStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, submissionId: app.id, to: "submitted", now: "2026-12-15T10:02:00.000Z" });
    await createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "review_only", name: "Review only", permissions: ["submission.review"], now: NOW });
    const reviewer = await addMember(db, owner.id, workspace.id, "+2348014100034", "Review Only", "review_only");
    assert.equal((await transitionProgrammeSubmissionStatus(db, { actorUserId: reviewer.id, workspaceId: workspace.id, submissionId: app.id, to: "rejected", now: "2026-12-15T10:03:00.000Z" })).status, "rejected");

    // programme.read + payment.read only: the summary must not re-check workspace.read.
    await createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "summary_reader", name: "Summary reader", permissions: ["programme.read", "payment.read"], now: NOW });
    const summariser = await addMember(db, owner.id, workspace.id, "+2348014100035", "Summary Reader", "summary_reader");
    assert.equal((await getProgrammeCapacitySummary(db, { actorUserId: summariser.id, workspaceId: workspace.id, instanceId: instance.id })).effectiveMaxApplications, 200);
  } finally {
    await db.close();
  }
});

test("explicit duplicate participant index is rejected with a domain error", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100036", "Duplicate Index Owner");
    const fixture = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    fixture.capacity.participantLimits = [{ key: "two_per_team", recordKey: "team", minPerRecord: 0, maxPerRecord: 2 }];
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", fixture);
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-dupindex", "2031-01-01T00:00:00.000Z");
    const app = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "application" });
    const first = await createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id, participantIndex: 0 });
    assert.equal(first.participantIndex, 0);
    await assert.rejects(
      () => createProgrammeSubmission(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, kind: "participant", parentSubmissionId: app.id, participantIndex: 0 }),
      expectsCode("conflict"),
    );
  } finally {
    await db.close();
  }
});

test("concurrent instance creation with the same key returns conflict, not a raw unique violation", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_keyrace_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014100037", "Key Race Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", NEO_TRAINING_ACADEMY_EXAMPLE);
    const makeInput = () => ({ actorUserId: owner.id, workspaceId: workspace.id, definitionId: published.draft.id, versionId: published.version.id, key: "academy-race", name: "Race Academy", now: NOW });
    const second = openDatabase(url, { schema, dropSchemaOnClose: false });
    try {
      const results = await Promise.allSettled([createProgrammeInstance(db, makeInput()), createProgrammeInstance(second, makeInput())]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      for (const result of rejected) {
        assert.ok(result.status === "rejected");
        assert.ok(result.reason instanceof NeoProgrammeRuntimeError, `expected NeoProgrammeRuntimeError, got ${String(result.reason)}`);
        assert.equal((result.reason as NeoProgrammeRuntimeError).code, "conflict");
      }
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_programme_instances WHERE workspace_id = $1 AND key = 'academy-race'", [workspace.id]))?.count, 1);
    } finally {
      await second.close();
    }
  } finally {
    await db.close();
  }
});
