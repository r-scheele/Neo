import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import {
  NEO_FOOTBALL_COMPETITION_EXAMPLE,
  NEO_TRAINING_ACADEMY_EXAMPLE,
} from "../src/neo-core/application-examples";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import {
  analyzeNeoApplicationDefinitionCompatibility,
  createNeoApplicationDraft,
  getNeoApplicationDefinitionVersion,
  listNeoApplicationDefinitionVersions,
  NeoApplicationLifecycleError,
  previewNeoApplicationDefinition,
  publishNeoApplicationDefinition,
  replayNeoApplicationDefinitionVersion,
  retireNeoApplicationDefinition,
  updateNeoApplicationDraft,
} from "../src/neo-core/application-lifecycle";
import { listNeoWorkspaceAuditEvents } from "../src/neo-core/workspace-audit";

const NOW = "2026-12-15T10:00:00.000Z";

async function ownerAndWorkspace(db: AppDatabase, phoneNumber: string, name: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW });
  return { user, workspace };
}

function cloneFixture<T>(fixture: T): T {
  return JSON.parse(JSON.stringify(fixture)) as T;
}

function expectsCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof NeoApplicationLifecycleError, `expected NeoApplicationLifecycleError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function withOptionalSponsorField() {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records[0]!.fields.push({ key: "sponsor_name", label: "Sponsor name", type: "text", required: false, minLength: 1, maxLength: 120 });
  definition.forms[0]!.sections[0]!.fields.push("sponsor_name");
  return definition;
}

test("draft edit isolation, preview-confirmed publish, idempotency, immutability and replay", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014000001", "Lifecycle Owner");
    const other = await ownerAndWorkspace(db, "+2348014000002", "Lifecycle Other");
    const draft = await createNeoApplicationDraft(db, {
      actorUserId: owner.id, workspaceId: workspace.id, key: "football", name: "Football Competition",
      definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW,
    });
    const preview1 = await previewNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id });
    assert.equal(preview1.compatibility.compatible, true);
    assert.equal(preview1.digestSha256.length, 64);
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: "0".repeat(64), now: NOW }),
      expectsCode("stale_preview"),
    );
    const published1 = await publishNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview1.digestSha256, now: "2026-12-15T10:01:00.000Z",
    });
    assert.equal(published1.created, true);
    assert.equal(published1.version.versionNumber, 1);
    assert.equal(published1.version.digestSha256, preview1.digestSha256);
    const repeat = await publishNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview1.digestSha256, now: "2026-12-15T10:02:00.000Z",
    });
    assert.equal(repeat.created, false);
    assert.equal(repeat.version.id, published1.version.id);
    assert.equal((await listNeoApplicationDefinitionVersions(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id })).length, 1);

    const nextDraft = withOptionalSponsorField();
    const updated = await updateNeoApplicationDraft(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, definition: nextDraft, now: "2026-12-15T10:03:00.000Z",
    });
    assert.notEqual(updated.draftDigestSha256, preview1.digestSha256);
    const originalVersion = await getNeoApplicationDefinitionVersion(db, { actorUserId: owner.id, workspaceId: workspace.id, versionId: published1.version.id });
    assert.equal(originalVersion.digestSha256, preview1.digestSha256);
    assert.equal(originalVersion.definition.records[0]?.fields.some((field) => field.key === "sponsor_name"), false);
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview1.digestSha256, now: NOW }),
      expectsCode("stale_preview"),
    );
    const preview2 = await previewNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id });
    assert.equal(preview2.compatibility.compatible, true);
    assert.ok(preview2.compatibility.changes.some((change) => change.path === "records.team.fields.sponsor_name" && change.kind === "additive"));
    const published2 = await publishNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview2.digestSha256, now: "2026-12-15T10:04:00.000Z",
    });
    assert.equal(published2.created, true);
    assert.equal(published2.version.versionNumber, 2);
    const replayed1 = await replayNeoApplicationDefinitionVersion(db, { actorUserId: owner.id, workspaceId: workspace.id, versionId: published1.version.id });
    assert.equal(replayed1.compiled.digestSha256, preview1.digestSha256);
    assert.equal(replayed1.compiled.canonicalJson, published1.version.canonicalJson);
    const replayed2 = await replayNeoApplicationDefinitionVersion(db, { actorUserId: owner.id, workspaceId: workspace.id, versionId: published2.version.id });
    assert.equal(replayed2.compiled.digestSha256, preview2.digestSha256);
    assert.ok(replayed2.version.definition.records[0]?.fields.some((field) => field.key === "sponsor_name"));

    await updateNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: "2026-12-15T10:04:30.000Z" });
    const revertPreview = await previewNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id });
    assert.equal(revertPreview.digestSha256, preview1.digestSha256);
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview1.digestSha256, now: "2026-12-15T10:04:40.000Z" }),
      expectsCode("conflict"),
    );
    await updateNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, definition: nextDraft, now: "2026-12-15T10:04:50.000Z" });

    await assert.rejects(
      () => db.execute("UPDATE neo_application_definition_versions SET digest_sha256 = $1 WHERE id = $2", ["f".repeat(64), published1.version.id]),
      /immutable/,
    );
    await assert.rejects(
      () => db.execute("DELETE FROM neo_application_definition_versions WHERE id = $1", [published1.version.id]),
      /immutable/,
    );
    await assert.rejects(
      () => previewNeoApplicationDefinition(db, { actorUserId: other.user.id, workspaceId: workspace.id, definitionId: draft.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => listNeoApplicationDefinitionVersions(db, { actorUserId: owner.id, workspaceId: other.workspace.id, definitionId: draft.id }),
      expectsCode("forbidden"),
    );
    const auditEvents = await listNeoWorkspaceAuditEvents(db, { actorUserId: owner.id, workspaceId: workspace.id, limit: 100 });
    assert.ok(auditEvents.some((event) => event.action === "neo.application_version.published"));
    assert.ok(auditEvents.some((event) => event.action === "neo.application_definition.draft_updated"));

    const retired = await retireNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, now: "2026-12-15T10:05:00.000Z" });
    assert.equal(retired.status, "retired");
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview2.digestSha256 }),
      expectsCode("retired"),
    );
    assert.equal((await replayNeoApplicationDefinitionVersion(db, { actorUserId: owner.id, workspaceId: workspace.id, versionId: published1.version.id })).compiled.digestSha256, preview1.digestSha256);
  } finally {
    await db.close();
  }
});

test("compatibility analyzer supports additive, rename and incompatible changes and publish fails closed without exact acknowledgement", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014000003", "Compatibility Owner");
    const draft = await createNeoApplicationDraft(db, {
      actorUserId: owner.id, workspaceId: workspace.id, key: "academy", name: "Training Academy",
      definition: NEO_TRAINING_ACADEMY_EXAMPLE, now: NOW,
    });
    const preview1 = await previewNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id });
    const version1 = await publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: preview1.digestSha256 });

    const renamed = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    const studentRecord = renamed.records[0]!;
    const field = studentRecord.fields.find((candidate) => candidate.key === "student_name")!;
    field.key = "learner_name";
    studentRecord.nameFieldKey = field.key;
    renamed.forms[0]!.sections[0]!.fields = renamed.forms[0]!.sections[0]!.fields.map((key) => key === "student_name" ? "learner_name" : key);
    const renamedCompiled = compileNeoApplicationDefinition(renamed).definition;
    const report = analyzeNeoApplicationDefinitionCompatibility(version1.version.definition, renamedCompiled, {
      renameMappings: [{ recordKey: "student", fromFieldKey: "student_name", toFieldKey: "learner_name" }],
    });
    assert.equal(report.compatible, true);
    assert.ok(report.changes.some((change) => change.kind === "rename" && change.path === "records.student.fields.student_name"));
    assert.throws(
      () => analyzeNeoApplicationDefinitionCompatibility(version1.version.definition, renamedCompiled, {
        renameMappings: [{ recordKey: "student", fromFieldKey: "student_name", toFieldKey: "missing_field" }],
      }),
      expectsCode("invalid_mapping"),
    );
    await updateNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, definition: renamed });
    const previewRename = await previewNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id,
      renameMappings: [{ recordKey: "student", fromFieldKey: "student_name", toFieldKey: "learner_name" }],
    });
    assert.equal(previewRename.compatibility.compatible, true);
    const publishedRename = await publishNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: previewRename.digestSha256,
      renameMappings: [{ recordKey: "student", fromFieldKey: "student_name", toFieldKey: "learner_name" }],
    });
    assert.equal(publishedRename.created, true);
    assert.equal(publishedRename.version.versionNumber, 2);

    const relaxedFootball = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    const relaxedAge = relaxedFootball.records[0]!.fields.find((candidate) => candidate.key === "player_age")!;
    delete (relaxedAge as unknown as Record<string, unknown>).max;
    const footballReport = analyzeNeoApplicationDefinitionCompatibility(
      compileNeoApplicationDefinition(relaxedFootball).definition,
      compileNeoApplicationDefinition(NEO_FOOTBALL_COMPETITION_EXAMPLE).definition,
    );
    assert.equal(footballReport.compatible, false);
    assert.ok(footballReport.incompatiblePaths.includes("records.team.fields.player_age.max"));

    const optionalName = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    delete optionalName.records[0]!.nameFieldKey;
    optionalName.records[0]!.fields.find((candidate) => candidate.key === "student_name")!.required = false;
    const renamedRequired = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    renamedRequired.records[0]!.fields.find((candidate) => candidate.key === "student_name")!.key = "learner_name";
    renamedRequired.records[0]!.nameFieldKey = "learner_name";
    renamedRequired.forms[0]!.sections[0]!.fields = renamedRequired.forms[0]!.sections[0]!.fields.map((key) => key === "student_name" ? "learner_name" : key);
    const renamedRequiredReport = analyzeNeoApplicationDefinitionCompatibility(
      compileNeoApplicationDefinition(optionalName).definition,
      compileNeoApplicationDefinition(renamedRequired).definition,
      { renameMappings: [{ recordKey: "student", fromFieldKey: "student_name", toFieldKey: "learner_name" }] },
    );
    assert.equal(renamedRequiredReport.compatible, false);
    assert.ok(renamedRequiredReport.incompatiblePaths.includes("records.student.fields.student_name.required"));

    const removedCapacity = cloneFixture(renamed);
    removedCapacity.records[0]!.fields = removedCapacity.records[0]!.fields.filter((candidate) => candidate.key !== "programme");
    removedCapacity.forms[0]!.sections[0]!.fields = removedCapacity.forms[0]!.sections[0]!.fields.filter((key) => key !== "programme");
    removedCapacity.capacity.maxRecords = 100;
    const incompatibleReport = analyzeNeoApplicationDefinitionCompatibility(publishedRename.version.definition, compileNeoApplicationDefinition(removedCapacity).definition);
    assert.equal(incompatibleReport.compatible, false);
    assert.ok(incompatibleReport.incompatiblePaths.includes("records.student.fields.programme"));
    assert.ok(incompatibleReport.incompatiblePaths.includes("capacity"));
    await updateNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, definition: removedCapacity });
    const previewBad = await previewNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id });
    assert.equal(previewBad.compatibility.compatible, false);
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, { actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: previewBad.digestSha256 }),
      expectsCode("incompatible_change"),
    );
    await assert.rejects(
      () => publishNeoApplicationDefinition(db, {
        actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: previewBad.digestSha256,
        acknowledgeIncompatiblePaths: previewBad.compatibility.incompatiblePaths.slice(1).sort(),
      }),
      expectsCode("incompatible_change"),
    );
    const acknowledged = await publishNeoApplicationDefinition(db, {
      actorUserId: owner.id, workspaceId: workspace.id, definitionId: draft.id, expectedDigest: previewBad.digestSha256,
      acknowledgeIncompatiblePaths: previewBad.compatibility.incompatiblePaths,
    });
    assert.equal(acknowledged.created, true);
    assert.equal(acknowledged.version.versionNumber, 3);
    assert.equal((await replayNeoApplicationDefinitionVersion(db, { actorUserId: owner.id, workspaceId: workspace.id, versionId: version1.version.id })).compiled.digestSha256, preview1.digestSha256);
  } finally {
    await db.close();
  }
});

test("redirecting the printed student name requires explicit publication acknowledgement", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014000081", "Academy owner");
    const actor = { actorUserId: user.id, workspaceId: workspace.id };
    const definition = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
    const record = definition.records[0]!;
    record.fields.push({ key: "previous_name", label: "Previous name", type: "text", required: true });
    definition.forms[0]!.sections[0]!.fields.push("previous_name");
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Academy", definition });
    const scope = { ...actor, definitionId: draft.id };
    const initial = await previewNeoApplicationDefinition(db, scope);
    await publishNeoApplicationDefinition(db, { ...scope, expectedDigest: initial.digestSha256 });
    record.nameFieldKey = "previous_name";
    await updateNeoApplicationDraft(db, { ...scope, definition });
    const preview = await previewNeoApplicationDefinition(db, scope);
    assert.deepEqual(preview.compatibility.incompatiblePaths, ["records.student.nameFieldKey"]);
    const publish = { ...scope, expectedDigest: preview.digestSha256 };
    await assert.rejects(publishNeoApplicationDefinition(db, publish), expectsCode("incompatible_change"));
    const result = await publishNeoApplicationDefinition(db, { ...publish, acknowledgeIncompatiblePaths: preview.compatibility.incompatiblePaths });
    assert.equal(result.version.versionNumber, 2);
  } finally {
    await db.close();
  }
});

test("definition keys are workspace-unique and retired or foreign drafts remain protected", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014000004", "Keys Owner");
    const other = await ownerAndWorkspace(db, "+2348014000005", "Keys Other");
    const draft = await createNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "football", name: "Football", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW });
    await assert.rejects(
      () => createNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "football", name: "Duplicate", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW }),
      expectsCode("conflict"),
    );
    const otherDraft = await createNeoApplicationDraft(db, { actorUserId: other.user.id, workspaceId: other.workspace.id, key: "football", name: "Other Football", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW });
    assert.notEqual(otherDraft.id, draft.id);
    const raced = await Promise.allSettled([
      createNeoApplicationDraft(db, { actorUserId: other.user.id, workspaceId: other.workspace.id, key: "race", name: "Race A", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW }),
      createNeoApplicationDraft(db, { actorUserId: other.user.id, workspaceId: other.workspace.id, key: "race", name: "Race B", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE, now: NOW }),
    ]);
    assert.equal(raced.filter((result) => result.status === "fulfilled").length, 1);
    const raceFailure = raced.find((result) => result.status === "rejected");
    assert.ok(raceFailure && raceFailure.status === "rejected");
    assert.equal((raceFailure.reason as NeoApplicationLifecycleError).code, "conflict");
    await assert.rejects(
      () => updateNeoApplicationDraft(db, { actorUserId: owner.id, workspaceId: other.workspace.id, definitionId: otherDraft.id, definition: NEO_FOOTBALL_COMPETITION_EXAMPLE }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => retireNeoApplicationDefinition(db, { actorUserId: other.user.id, workspaceId: workspace.id, definitionId: draft.id }),
      expectsCode("forbidden"),
    );
  } finally {
    await db.close();
  }
});
