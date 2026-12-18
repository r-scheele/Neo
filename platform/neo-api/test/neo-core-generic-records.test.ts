import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import type { NeoApplicationDefinition } from "../src/neo-core/application-definition";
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
  changeNeoWorkspaceMemberRole,
  type NeoWorkspaceScope,
} from "../src/neo-core/membership";
import { createNeoFormDraft, saveNeoFormDraft, submitNeoFormDraft } from "../src/neo-core/form-drafts";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import {
  createProgrammeInstance,
  getProgrammeSubmission,
  transitionProgrammeInstanceStatus,
} from "../src/neo-core/programme-runtime";
import {
  archiveGenericRecord,
  bulkSetRecordsArchived,
  commitRecordCsvImport,
  createGenericRecord,
  encodeCsv,
  exportRecordsCsv,
  getGenericRecord,
  linkRecordRelationships,
  listRecordHistory,
  listRelatedRecords,
  NeoGenericRecordError,
  parseCsv,
  previewRecordCsvImport,
  queryGenericRecords,
  restoreGenericRecord,
  unlinkRecordRelationships,
  updateGenericRecord,
} from "../src/neo-core/generic-records";

const NOW = "2026-12-15T10:00:00.000Z";

function cloneFixture<T>(fixture: T): T {
  return JSON.parse(JSON.stringify(fixture)) as T;
}

function expectsCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof NeoGenericRecordError, `expected NeoGenericRecordError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

// Custom football definition with two record types (team/player) and a player->team reference,
// exercising definition-driven records/relationships without touching engine code.
function footballDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records = [
    {
      key: "team", label: "Team",
      fields: [
        { key: "team_name", label: "Team name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "manager_phone", label: "Manager phone", type: "phone", required: true },
        { key: "city", label: "City", type: "text", required: false },
      ],
    },
    {
      key: "player", label: "Player",
      fields: [
        { key: "player_name", label: "Player name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "player_age", label: "Player age", type: "number", required: true, min: 10, max: 80 },
        { key: "team_ref", label: "Team", type: "reference", required: false, referenceRecord: "team" },
      ],
    },
  ];
  definition.forms = [
    { key: "team_registration", title: "Team registration", recordKey: "team", sections: [{ key: "details", fields: ["team_name", "manager_phone", "city"] }] },
    { key: "player_registration", title: "Player registration", recordKey: "player", sections: [{ key: "details", fields: ["player_name", "player_age"] }] },
  ];
  return definition;
}

// Custom academy definition with student/course/payment record types and course->student,
// payment->student references for relationship traversal.
function academyDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_TRAINING_ACADEMY_EXAMPLE);
  definition.records = [
    {
      key: "student", label: "Student",
      fields: [
        { key: "student_name", label: "Student name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "guardian_phone", label: "Guardian phone", type: "phone", required: true },
        { key: "programme", label: "Programme", type: "select", required: true, options: [
          { value: "junior", label: "Junior programme" },
          { value: "senior", label: "Senior programme" },
        ] },
      ],
    },
    {
      key: "course", label: "Course",
      fields: [
        { key: "course_name", label: "Course name", type: "text", required: true, minLength: 2, maxLength: 120 },
        { key: "student_ref", label: "Student", type: "reference", required: false, referenceRecord: "student" },
      ],
    },
    {
      key: "payment", label: "Payment",
      fields: [
        { key: "amount", label: "Amount", type: "number", required: true, min: 1, max: 100_000_000 },
        { key: "status", label: "Status", type: "select", required: true, options: [{ value: "pending", label: "Pending" }, { value: "paid", label: "Paid" }] },
        { key: "student_ref", label: "Student", type: "reference", required: false, referenceRecord: "student" },
      ],
    },
  ];
  definition.forms = [
    { key: "student_registration", title: "Student registration", recordKey: "student", sections: [{ key: "details", fields: ["student_name", "guardian_phone", "programme"] }] },
    { key: "course_registration", title: "Course registration", recordKey: "course", sections: [{ key: "details", fields: ["course_name"] }] },
    { key: "payment_record", title: "Payment record", recordKey: "payment", sections: [{ key: "details", fields: ["amount", "status"] }] },
  ];
  return definition;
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

async function openInstance(db: AppDatabase, ownerId: string, workspaceId: string, definitionId: string, versionId: string, key: string) {
  const instance = await createProgrammeInstance(db, { actorUserId: ownerId, workspaceId, definitionId, versionId, key, name: `Programme ${key}`, closesAt: "2031-01-01T00:00:00.000Z", now: NOW });
  return await transitionProgrammeInstanceStatus(db, { actorUserId: ownerId, workspaceId, instanceId: instance.id, to: "open", now: "2026-12-15T10:00:01.000Z" });
}

async function addMember(db: AppDatabase, ownerId: string, workspaceId: string, phoneNumber: string, name: string, roleKey: string, scopes?: NeoWorkspaceScope[]) {
  const user = await createUser(db, { phoneNumber, name, roles: ["buyer"] });
  const { token } = await createNeoWorkspaceInvitation(db, {
    actorUserId: ownerId, workspaceId, invitedPhoneNumber: phoneNumber, roleKey, scopes,
    expiresAt: "2026-12-16T10:00:00.000Z", now: NOW,
  });
  const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token, now: "2026-12-15T10:02:00.000Z" });
  return { ...user, memberId: member.id };
}

test("record types, fields and relationships validate from the immutable definition without code changes", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200001", "Record Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    const team = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
      data: { team_name: "Eagles FC", manager_phone: "+2348012345678", city: "Abuja" }, now: NOW,
    });
    assert.equal(team.recordType, "team");
    assert.equal(team.data.team_name, "Eagles FC");

    const player = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player",
      data: { player_name: "Ada Okafor", player_age: 22 }, now: NOW,
    });
    assert.equal(player.data.player_age, 22);

    // Unknown record type / unknown field / missing required field / invalid field type fail with field paths.
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "unknown", data: {} }),
      expectsCode("validation_failed"),
    );
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { bogus: "x" } }),
      expectsCode("validation_failed"),
    );
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { manager_phone: "+2348012345678" } }),
      expectsCode("validation_failed"),
    );
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "A", player_age: "old" } }),
      expectsCode("validation_failed"),
    );

    // Relationship link validates reference field and target record type.
    const relationship = await linkRecordRelationships(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id,
      fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW,
    });
    assert.equal(relationship.fieldKey, "team_ref");
    const related = await listRelatedRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: player.id, fieldKey: "team_ref" });
    assert.equal(related.length, 1);
    assert.equal(related[0]!.id, team.id);

    // Linking a player to a player (wrong target type for team_ref) is rejected.
    const otherPlayer = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player",
      data: { player_name: "Bola Ade", player_age: 19 }, now: NOW,
    });
    await assert.rejects(
      () => linkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: otherPlayer.id }),
      expectsCode("relationship_invalid"),
    );
  } finally {
    await db.close();
  }
});

test("search filter sort group pagination respect bounds and default-exclude archived records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200002", "Query Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");

    const names = ["Ada", "Bola", "Chidi", "Dare", "Efe"];
    const students: Awaited<ReturnType<typeof createGenericRecord>>[] = [];
    for (const name of names) {
      students.push(await createGenericRecord(db, {
        actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
        data: { student_name: name, guardian_phone: "+2348010000000", programme: name === "Ada" ? "junior" : "senior" }, now: NOW,
      }));
    }

    const filtered = await queryGenericRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      filters: [{ field: "programme", op: "eq", value: "senior" }],
    });
    assert.equal(filtered.total, 4);

    const sorted = await queryGenericRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      sort: { field: "student_name", direction: "desc" }, limit: 2,
    });
    assert.deepEqual(sorted.records.map((record) => record.data.student_name), ["Efe", "Dare"]);

    const paged = await queryGenericRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      sort: { field: "student_name" }, limit: 2, offset: 2,
    });
    assert.deepEqual(paged.records.map((record) => record.data.student_name), ["Chidi", "Dare"]);

    const grouped = await queryGenericRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      groupBy: "programme",
    });
    assert.deepEqual(grouped.groups, [
      { key: "junior", count: 1 },
      { key: "senior", count: 4 },
    ]);

    await assert.rejects(
      () => queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student", limit: 101 }),
      expectsCode("invalid_input"),
    );

    // Archive excludes from default views; restore includes again; bulk actions are bounded.
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: students[0]!.id, now: NOW });
    const excludingArchived = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" });
    assert.equal(excludingArchived.total, 4);
    const includingArchived = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student", includeArchived: true });
    assert.equal(includingArchived.total, 5);
    const invalidFlag = {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      includeArchived: "false" as unknown as boolean,
    };
    await assert.rejects(queryGenericRecords(db, invalidFlag), expectsCode("invalid_input"));
    await assert.rejects(exportRecordsCsv(db, invalidFlag), expectsCode("invalid_input"));
    const activeOnly = await exportRecordsCsv(db, { ...invalidFlag, includeArchived: false });
    assert.equal(activeOnly.rowCount, 4);
    assert.equal((await exportRecordsCsv(db, { ...invalidFlag, includeArchived: true })).rowCount, 5);

    const bulk = await bulkSetRecordsArchived(db, {
      actorUserId: owner.id, workspaceId: workspace.id, recordIds: students.slice(1).map((record) => record.id), action: "archive", now: NOW,
    });
    assert.equal(bulk.length, 4);
    assert.equal((await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" })).total, 0);

    await assert.rejects(
      () => bulkSetRecordsArchived(db, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: Array.from({ length: 101 }, () => students[0]!.id), action: "archive" }),
      expectsCode("invalid_input"),
    );

    const restored = await restoreGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: students[0]!.id, now: NOW });
    assert.equal(restored.archivedAt, undefined);
    assert.equal((await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" })).total, 1);
  } finally {
    await db.close();
  }
});

test("record filters compare structured fields by their saved values", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200314", "Filter Owner");
    const definition = academyDefinition();
    definition.records.find((record) => record.key === "student")!.fields.push(
      { key: "subjects", label: "Subjects", type: "multi_select", required: false, options: [
        { value: "english", label: "English" }, { value: "maths", label: "Maths" },
      ] },
      { key: "document", label: "Document", type: "file_upload", required: false,
        allowedMimeTypes: ["application/pdf"], maxFileSizeBytes: 10_000 },
    );
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "structured-filter", definition);
    const instance = await openInstance(db, user.id, workspace.id, draft.id, version.id, "structured-filter");
    const scope = { actorUserId: user.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" };
    const data = { guardian_phone: "+2348010000099", programme: "senior" };
    const matching = await createGenericRecord(db, { ...scope, data: {
      ...data, student_name: "Ada", subjects: ["english", "maths"],
      document: { name: "results.pdf", mimeType: "application/pdf", sizeBytes: 256 },
    } });
    const different = await createGenericRecord(db, { ...scope, data: {
      ...data, student_name: "Bola", subjects: ["maths"],
      document: { name: "results.pdf", mimeType: "application/pdf", sizeBytes: 512 },
    } });
    const absent = await createGenericRecord(db, { ...scope, data: { ...data, student_name: "Chidi" } });

    for (const [field, matchingValue, otherValue] of [
      ["subjects", ["maths", "english"], ["english"]],
      ["document", { sizeBytes: 256, mimeType: "application/pdf", name: " results.pdf " },
        { name: "results.pdf", sizeBytes: 1024, mimeType: "application/pdf" }],
    ] as const) {
      for (const [op, value] of [["eq", matchingValue], ["in", [otherValue, matchingValue]]] as const) {
        const found = await queryGenericRecords(db, { ...scope, filters: [{ field, op, value }] });
        assert.deepEqual(found.records.map((record) => record.id), [matching.id]);
      }
      const excluded = await queryGenericRecords(db, { ...scope, filters: [{ field, op: "not_eq", value: matchingValue }] });
      assert.deepEqual(new Set(excluded.records.map((record) => record.id)), new Set([different.id, absent.id]));
      await assert.rejects(queryGenericRecords(db, { ...scope, filters: [{ field, op: "eq", value: "invalid" }] }),
        expectsCode("validation_failed"));
      await assert.rejects(queryGenericRecords(db, { ...scope, filters: [{ field, op: "contains", value: "maths" }] }),
        expectsCode("invalid_input"));
    }
  } finally {
    await db.close();
  }
});

test("custom fields use their own values even when names overlap inherited properties or record metadata", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200301", "Custom fields");
    const definition = footballDefinition();
    definition.records[0]!.fields.push(
      { key: "constructor", label: "Constructor", type: "text", required: false },
      { key: "created_at", label: "Founding year", type: "number", required: true },
    );
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "custom", definition);
    const instance = await openInstance(db, user.id, workspace.id, draft.id, version.id, "custom-2026");
    const context = { actorUserId: user.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team" };
    const data = { team_name: "Eagles", manager_phone: "+2348012345678", created_at: 2010 };
    await createGenericRecord(db, { ...context, data, now: NOW });
    await createGenericRecord(db, {
      ...context, data: { ...data, team_name: "Lions", constructor: "A", created_at: 2005 }, now: "2026-12-15T10:01:00.000Z",
    });
    const csv = parseCsv((await exportRecordsCsv(db, context)).csv);
    assert.deepEqual(csv.rows.map((row) => row[csv.headers.indexOf("constructor")]), ["", "A"]);
    const result = await queryGenericRecords(db, { ...context, groupBy: "constructor", sort: { field: "created_at" } });
    assert.deepEqual(result.groups, [{ key: "", count: 1 }, { key: "A", count: 1 }]);
    assert.deepEqual(result.records.map((row) => row.data.team_name), ["Lions", "Eagles"]);
  } finally {
    await db.close();
  }
});

test("duplicate detection and archived-record immutability are enforced", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200003", "Duplicate Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    const team = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
      data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, duplicateFields: ["team_name"], now: NOW,
    });
    await assert.rejects(
      () => createGenericRecord(db, {
        actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
        data: { team_name: "Eagles FC", manager_phone: "+2348011111111" }, duplicateFields: ["team_name"],
      }),
      expectsCode("duplicate"),
    );

    // Archived records are immutable except explicit restore.
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: NOW });
    await assert.rejects(
      () => updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, data: { team_name: "Hawks FC", manager_phone: "+2348012345678" } }),
      expectsCode("conflict"),
    );
    await restoreGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: NOW });
    const updated = await updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, data: { team_name: "Hawks FC", manager_phone: "+2348012345678" } });
    assert.equal(updated.data.team_name, "Hawks FC");
  } finally {
    await db.close();
  }
});

test("record history is append-only and readable", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200004", "History Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    const team = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
      data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW,
    });
    await updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, data: { team_name: "Eagles United", manager_phone: "+2348012345678" } });
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: "2026-12-15T11:00:00.000Z" });

    const history = await listRecordHistory(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id });
    assert.deepEqual(history.map((entry) => entry.action), ["created", "updated", "archived"]);
    assert.deepEqual(history.map((entry) => entry.revision), [1, 2, 3]);
    assert.equal(history[0]!.after.team_name, "Eagles FC");
    assert.equal(history[1]!.before!.team_name, "Eagles FC");
    assert.equal(history[1]!.after.team_name, "Eagles United");

    // The history table rejects UPDATE and DELETE at the database level.
    await assert.rejects(
      () => db.execute("UPDATE neo_record_history SET action = 'updated' WHERE record_id = $1", [team.id]),
      /immutable/,
    );
    await assert.rejects(
      () => db.execute("DELETE FROM neo_record_history WHERE record_id = $1", [team.id]),
      /immutable/,
    );
  } finally {
    await db.close();
  }
});

test("CSV import preview rejects invalid rows and duplicate keys; commit is idempotent and export round-trips", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200005", "Import Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");

    const csv = encodeCsv([
      ["student_name", "guardian_phone", "programme"],
      ["Ada", "+2348010000001", "junior"],
      ["Bola", "+2348010000002", "senior"],
    ]);

    // Invalid rows and duplicate keys are reported without writing anything.
    const badCsv = encodeCsv([
      ["student_name", "guardian_phone", "programme"],
      ["A", "+2348010000001", "junior"],        // student_name below minLength
      ["Bola", "not-a-phone", "senior"],         // invalid phone
      ["Chidi", "+2348010000003", "unknown"],    // unknown select option
    ]);
    const badPreview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "import-bad", csv: badCsv, now: NOW,
    });
    assert.equal(badPreview.canCommit, false);
    assert.ok(badPreview.errors.length >= 3);
    assert.equal((await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" })).total, 0);

    const dupCsv = encodeCsv([
      ["student_name", "guardian_phone", "programme"],
      ["Ada", "+2348010000001", "junior"],
      ["Ada", "+2348010000002", "junior"],
    ]);
    const dupPreview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "import-dup", csv: dupCsv, duplicateFields: ["student_name"], now: NOW,
    });
    assert.equal(dupPreview.canCommit, false);
    assert.ok(dupPreview.duplicateRows.some((row) => row.row === 3));

    // A clean preview then an idempotent commit.
    const preview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "import-clean", csv, now: NOW,
    });
    assert.equal(preview.canCommit, true);
    const committed = await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "import-clean", csv, now: "2026-12-15T10:05:00.000Z",
    });
    assert.equal(committed.duplicate, false);
    assert.equal(committed.importedCount, 2);

    const replay = await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "import-clean", csv, now: "2026-12-15T10:06:00.000Z",
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.importedCount, 2);
    assert.equal((await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" })).total, 2);

    // Export round-trips into a fresh instance of the same workspace.
    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student" });
    assert.equal(exported.rowCount, 2);
    const second = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026-b");
    const secondPreview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "student",
      idempotencyKey: "import-roundtrip", csv: exported.csv, now: NOW,
    });
    assert.equal(secondPreview.canCommit, true);
    await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "student",
      idempotencyKey: "import-roundtrip", csv: exported.csv, now: NOW,
    });
    const roundTripped = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "student", sort: { field: "student_name" } });
    assert.deepEqual(roundTripped.records.map((record) => record.data.student_name), ["Ada", "Bola"]);
    assert.deepEqual(roundTripped.records.map((record) => record.data.programme), ["junior", "senior"]);
  } finally {
    await db.close();
  }
});

test("CSV export neutralizes spreadsheet formula prefixes and is tenant-scoped", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200006", "Export Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
      data: { team_name: "=SUM(A1)", manager_phone: "+2348012345678", city: "@cmd" }, now: NOW,
    });
    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team" });
    assert.ok(exported.csv.includes("'=SUM(A1)"));
    assert.ok(exported.csv.includes("'@cmd"));
    // Leading `+` is legitimate (E.164 phone numbers) and must round-trip unmodified.
    assert.ok(exported.csv.includes("+2348012345678"));
    assert.ok(!exported.csv.includes("'+234"));
  } finally {
    await db.close();
  }
});

test("same engine holds football teams/players and academy students/courses/payments with workspace isolation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: footballOwner, workspace: footballWorkspace } = await ownerAndWorkspace(db, "+2348014200007", "Football WS");
    const { user: academyOwner, workspace: academyWorkspace } = await ownerAndWorkspace(db, "+2348014200008", "Academy WS");

    const footballPub = await publishedDefinition(db, footballOwner.id, footballWorkspace.id, "football", footballDefinition());
    const footballInstance = await openInstance(db, footballOwner.id, footballWorkspace.id, footballPub.draft.id, footballPub.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: footballOwner.id, workspaceId: footballWorkspace.id, instanceId: footballInstance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const player = await createGenericRecord(db, { actorUserId: footballOwner.id, workspaceId: footballWorkspace.id, instanceId: footballInstance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 }, now: NOW });
    await linkRecordRelationships(db, { actorUserId: footballOwner.id, workspaceId: footballWorkspace.id, instanceId: footballInstance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW });

    const academyPub = await publishedDefinition(db, academyOwner.id, academyWorkspace.id, "academy", academyDefinition());
    const academyInstance = await openInstance(db, academyOwner.id, academyWorkspace.id, academyPub.draft.id, academyPub.version.id, "academy-2026");
    const student = await createGenericRecord(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, recordType: "student", data: { student_name: "Bola", guardian_phone: "+2348010000001", programme: "senior" }, now: NOW });
    const course = await createGenericRecord(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, recordType: "course", data: { course_name: "Algebra" }, now: NOW });
    const payment = await createGenericRecord(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, recordType: "payment", data: { amount: 5000000, status: "paid" }, now: NOW });
    await linkRecordRelationships(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, fromRecordId: course.id, fieldKey: "student_ref", toRecordId: student.id, now: NOW });
    await linkRecordRelationships(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, fromRecordId: payment.id, fieldKey: "student_ref", toRecordId: student.id, now: NOW });

    // Traversal across academy scenarios.
    assert.equal((await listRelatedRecords(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, recordId: student.id, fieldKey: "student_ref", direction: "incoming" })).length, 2);

    // Cross-workspace reads fail closed: a foreign record/instance id returns the same safe
    // not-found domain error (no cross-tenant data is leaked).
    await assert.rejects(
      () => getGenericRecord(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, recordId: team.id }),
      expectsCode("not_found"),
    );
    await assert.rejects(
      () => queryGenericRecords(db, { actorUserId: footballOwner.id, workspaceId: footballWorkspace.id, instanceId: academyInstance.id, recordType: "student" }),
      expectsCode("not_found"),
    );
    // Export never includes another workspace's data.
    const academyExport = await exportRecordsCsv(db, { actorUserId: academyOwner.id, workspaceId: academyWorkspace.id, instanceId: academyInstance.id, recordType: "student" });
    assert.ok(academyExport.csv.includes("Bola"));
    assert.ok(!academyExport.csv.includes("Eagles FC"));
  } finally {
    await db.close();
  }
});

test("per-operation permissions deny same-workspace members and cross-workspace access", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200009", "Permission Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });

    // coordinator role holds programme.read but not programme.manage.
    const reader = await addMember(db, owner.id, workspace.id, "+2348014200010", "Reader", "coordinator");
    // customer role holds no permissions at all.
    const none = await addMember(db, owner.id, workspace.id, "+2348014200011", "None", "customer");

    // programme.read is sufficient for reads.
    const read = await getGenericRecord(db, { actorUserId: reader.id, workspaceId: workspace.id, recordId: team.id });
    assert.equal(read.id, team.id);

    // programme.manage is required for mutations and import; reader is denied each.
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: reader.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks FC", manager_phone: "+2348012345678" } }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => updateGenericRecord(db, { actorUserId: reader.id, workspaceId: workspace.id, recordId: team.id, data: { team_name: "Hawks FC", manager_phone: "+2348012345678" } }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => archiveGenericRecord(db, { actorUserId: reader.id, workspaceId: workspace.id, recordId: team.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => previewRecordCsvImport(db, { actorUserId: reader.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", idempotencyKey: "perm-import", csv: encodeCsv([["team_name", "manager_phone"]]) }),
      expectsCode("forbidden"),
    );

    // A member with no permission is denied reads too.
    await assert.rejects(
      () => getGenericRecord(db, { actorUserId: none.id, workspaceId: workspace.id, recordId: team.id }),
      expectsCode("forbidden"),
    );

    // Cross-workspace access is denied even for a workspace owner.
    const { user: other, workspace: otherWorkspace } = await ownerAndWorkspace(db, "+2348014200012", "Other WS");
    await assert.rejects(
      () => getGenericRecord(db, { actorUserId: other.id, workspaceId: workspace.id, recordId: team.id }),
      expectsCode("forbidden"),
    );
    assert.equal(otherWorkspace.id !== workspace.id, true);
  } finally {
    await db.close();
  }
});

test("idempotent retries write no extra audit row and audit failure rolls back the whole mutation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200013", "Audit Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });

    // Archive twice -> single archive audit row; update with unchanged data -> no extra audit row.
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: NOW });
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: "2026-12-15T10:10:00.000Z" });
    const archiveAudits = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_type = 'neo_record' AND subject_id = $2 AND action = 'neo.record.archived'",
      [workspace.id, team.id],
    );
    assert.equal(archiveAudits?.count, 1);

    // A separate non-archived record exercises the audit-failure rollback path.
    const other = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks FC", manager_phone: "+2348015555555" }, now: NOW });

    const failingDb: AppDatabase = new Proxy(db, {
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
      () => updateGenericRecord(failingDb, { actorUserId: owner.id, workspaceId: workspace.id, recordId: other.id, data: { team_name: "Hawks United", manager_phone: "+2348015555555" }, now: "2026-12-15T10:20:00.000Z" }),
      /injected immutable audit failure/,
    );
    // The rollback left the record unchanged.
    const afterFailure = await getGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: other.id });
    assert.equal(afterFailure.data.team_name, "Hawks FC");
    assert.equal(afterFailure.updatedAt, NOW);
  } finally {
    await db.close();
  }
});

test("two-connection races for duplicate detection and concurrent imports converge without raw errors", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const dbA = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(dbA);
  // Open the second connection only after the schema exists so the workers never race the
  // CREATE SCHEMA IF NOT EXISTS (which would surface a raw 23505 from pg_namespace).
  const dbB = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(dbA, "+2348014200014", "Race Owner");
    const published = await publishedDefinition(dbA, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    // Two real connections race to create the same duplicate key.
    const duplicateResults = await Promise.allSettled([
      createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, duplicateFields: ["team_name"], now: NOW }),
      createGenericRecord(dbB, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012222222" }, duplicateFields: ["team_name"], now: NOW }),
    ]);
    const fulfilled = duplicateResults.filter((result) => result.status === "fulfilled");
    const rejected = duplicateResults.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as unknown;
    assert.ok(reason instanceof NeoGenericRecordError, "expected a domain error, not a raw Postgres error");
    assert.equal((reason as NeoGenericRecordError).code, "duplicate");
    assert.equal((await dbA.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_records WHERE workspace_id = $1 AND record_type = 'team'", [workspace.id]))?.count, 1);

    // Two real connections commit the same import key; exactly one commits and the other replays.
    const csv = encodeCsv([
      ["team_name", "manager_phone"],
      ["Rangers FC", "+2348013333333"],
      ["Sharks FC", "+2348014444444"],
    ]);
    await previewRecordCsvImport(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", idempotencyKey: "import-race", csv, now: NOW });
    const importResults = await Promise.allSettled([
      commitRecordCsvImport(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", idempotencyKey: "import-race", csv, now: "2026-12-15T10:05:00.000Z" }),
      commitRecordCsvImport(dbB, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", idempotencyKey: "import-race", csv, now: "2026-12-15T10:05:00.000Z" }),
    ]);
    assert.ok(importResults.every((result) => result.status === "fulfilled"));
    const importValues = importResults.map((result) => (result as PromiseFulfilledResult<{ duplicate: boolean; importedCount: number }>).value);
    assert.deepEqual(importValues.map((value) => value.duplicate).sort(), [false, true]);
    assert.equal(importValues[0]!.importedCount, 2);
    // No duplicate records were written by the racing commits.
    assert.equal((await dbA.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_records WHERE workspace_id = $1 AND record_type = 'team'", [workspace.id]))?.count, 3);
  } finally {
    await dbB.close();
    await dbA.close();
  }
});

test("CSV parser/encoder round-trips quoting, commas, newlines and BOM safely", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const withCommaNewline = encodeCsv([
      ["a", "b"],
      ["hello, world", "line1\nline2"],
    ]);
    const parsed = parseCsv(withCommaNewline);
    assert.deepEqual(parsed.headers, ["a", "b"]);
    assert.deepEqual(parsed.rows, [["hello, world", "line1\nline2"]]);

    const bom = "\uFEFF" + encodeCsv([["a"], ["b"]]);
    assert.deepEqual(parseCsv(bom).headers, ["a"]);

    assert.throws(() => parseCsv('"unterminated'), /unterminated/);
    assert.throws(() => parseCsv('name\n"Ada"extra'), /quote/i);
    assert.deepEqual(parseCsv('name\n\n""\nAda\n""').rows, [[""], ["Ada"], [""]]);
  } finally {
    await db.close();
  }
});

test("CSV preserves empty single-field records and rejects impossible dates and blank numbers", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200310", "Calendar Owner");
    const definition = academyDefinition();
    definition.records.push(
      { key: "visit", label: "Visit", fields: [{ key: "day", label: "Day", type: "date", required: false }] },
      { key: "score", label: "Score", fields: [{ key: "points", label: "Points", type: "number", required: true }] },
    );
    const published = await publishedDefinition(db, user.id, workspace.id, "calendar", definition);
    const instance = await openInstance(db, user.id, workspace.id, published.draft.id, published.version.id, "calendar-2026");
    const scope = { actorUserId: user.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "visit" };
    await createGenericRecord(db, { ...scope, data: {} });
    await createGenericRecord(db, { ...scope, data: { day: "2028-02-29" } });
    await assert.rejects(
      createGenericRecord(db, { ...scope, data: { day: "2028-02-29" + " ".repeat(22_000) } }),
      expectsCode("validation_failed"),
    );
    const exported = await exportRecordsCsv(db, scope);
    const input = { ...scope, csv: exported.csv, idempotencyKey: "visits" };
    assert.equal((await previewRecordCsvImport(db, input)).validRowCount, 2);
    assert.equal((await commitRecordCsvImport(db, input)).importedCount, 2);
    const invalid = await previewRecordCsvImport(db, { ...scope, csv: "day\n2025-02-29\n2026-04-31", idempotencyKey: "dates" });
    assert.equal(invalid.errors.length, 2);
    assert.equal(invalid.canCommit, false);
    const scores = await previewRecordCsvImport(db, { ...scope, recordType: "score", csv: "points\n0\n   ", idempotencyKey: "scores" });
    assert.equal(scores.validRowCount, 1);
    assert.equal(scores.canCommit, false);
  } finally {
    await db.close();
  }
});

function csvFormulaDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  // Keep the built-in "team" record (capacity/forms reference it) and add a csvtest record type
  // with string/phone/number fields for formula-neutralization round-trip coverage.
  definition.records = [
    ...definition.records,
    {
      key: "csvtest", label: "CSV formula test",
      fields: [
        { key: "text_a", label: "Text A", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "text_b", label: "Text B", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "text_c", label: "Text C", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "text_d", label: "Text D", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "phone_value", label: "Phone", type: "phone", required: true },
        { key: "phone_loose", label: "Phone loose", type: "phone", required: true },
        { key: "number_value", label: "Number", type: "number", required: true, min: -1000, max: 1000 },
      ],
    },
  ];
  return definition;
}

test("CSV export neutralizes formula triggers type-aware and import reverses them round-trip", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200201", "Formula Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "csvtest", csvFormulaDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "csvtest-2026");

    const dangerous = "-2+3+cmd|' /C calc'!A0";
    const hyperlink = '+HYPERLINK("http://evil.example","click")';
    await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "csvtest",
      data: {
        text_a: dangerous, text_b: hyperlink, text_c: "=SUM(A1)", text_d: "@x",
        phone_value: "+2348012345678", phone_loose: "+234 801 234 5678", number_value: -5,
      }, now: NOW,
    });

    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "csvtest" });
    // Formula triggers are neutralized with a leading apostrophe; E.164 phone and number are preserved.
    assert.ok(exported.csv.includes("'" + dangerous));
    assert.ok(exported.csv.includes("'+HYPERLINK("));
    assert.ok(exported.csv.includes("'=SUM(A1)"));
    assert.ok(exported.csv.includes("'@x"));
    assert.ok(exported.csv.includes("+2348012345678"));
    assert.ok(!exported.csv.includes("'+2348012345678"));
    assert.ok(exported.csv.includes("-5"));
    assert.ok(!exported.csv.includes("'-5"));

    // Import into a fresh instance reverses the neutralization prefix exactly for the same field types.
    const second = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "csvtest-2026-b");
    const preview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "csvtest",
      idempotencyKey: "csv-formula-roundtrip", csv: exported.csv, now: NOW,
    });
    assert.equal(preview.canCommit, true);
    await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "csvtest",
      idempotencyKey: "csv-formula-roundtrip", csv: exported.csv, now: NOW,
    });
    const roundTripped = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "csvtest" });
    assert.equal(roundTripped.records.length, 1);
    const data = roundTripped.records[0]!.data;
    assert.equal(data.text_a, dangerous);
    assert.equal(data.text_b, hyperlink);
    assert.equal(data.text_c, "=SUM(A1)");
    assert.equal(data.text_d, "@x");
    assert.equal(data.phone_value, "+2348012345678");
    assert.equal(data.phone_loose, "+234 801 234 5678");
    assert.equal(data.number_value, -5);
  } finally {
    await db.close();
  }
});

test("commit rejects duplicate fields that differ from the stored preview", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200202", "Bind Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");

    const csv = encodeCsv([
      ["student_name", "guardian_phone", "programme"],
      ["Ada", "+2348010000001", "junior"],
      ["Bola", "+2348010000002", "senior"],
    ]);
    await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "bind-dup", csv, duplicateFields: ["student_name"], now: NOW,
    });
    // Commit without the bound duplicateFields, or with different fields, must be rejected.
    await assert.rejects(
      () => commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student", idempotencyKey: "bind-dup", csv, now: NOW }),
      expectsCode("import_invalid"),
    );
    await assert.rejects(
      () => commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student", idempotencyKey: "bind-dup", csv, duplicateFields: ["guardian_phone"], now: NOW }),
      expectsCode("import_invalid"),
    );
    const committed = await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "bind-dup", csv, duplicateFields: ["student_name"], now: "2026-12-15T10:05:00.000Z",
    });
    assert.equal(committed.importedCount, 2);
  } finally {
    await db.close();
  }
});

test("archived instances and records reject unlink and archive/restore mutations", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200203", "Immutability Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const player = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 }, now: NOW });
    await linkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW });

    // Unlinking against an archived record is rejected (immutability applies to relationships too).
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: NOW });
    await assert.rejects(
      () => unlinkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW }),
      expectsCode("conflict"),
    );

    // Archive the instance; both archive and restore of its records are rejected (single and bulk).
    await transitionProgrammeInstanceStatus(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, to: "archived", now: NOW });
    await assert.rejects(() => restoreGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: team.id, now: NOW }), expectsCode("conflict"));
    await assert.rejects(() => archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: player.id, now: NOW }), expectsCode("conflict"));
    await assert.rejects(() => bulkSetRecordsArchived(db, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [player.id], action: "archive", now: NOW }), expectsCode("conflict"));
  } finally {
    await db.close();
  }
});

test("update re-runs duplicate enforcement on the record's own rule", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200204", "Update Dup Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, duplicateFields: ["team_name"], now: NOW });
    const hawks = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks FC", manager_phone: "+2348012222222" }, duplicateFields: ["team_name"], now: NOW });

    await assert.rejects(
      () => updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: hawks.id, data: { team_name: "Eagles FC", manager_phone: "+2348012222222" } }),
      expectsCode("duplicate"),
    );
    const updated = await updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: hawks.id, data: { team_name: "Hawks United", manager_phone: "+2348012222222" } });
    assert.equal(updated.data.team_name, "Hawks United");
  } finally {
    await db.close();
  }
});

test("preview replay keeps canCommit consistent with fresh diagnostics", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200205", "Replay Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");

    const csv = encodeCsv([
      ["student_name", "guardian_phone", "programme"],
      ["Ada", "+2348010000001", "junior"],
    ]);
    const preview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "replay", csv, duplicateFields: ["student_name"], now: NOW,
    });
    assert.equal(preview.canCommit, true);

    // After the preview, a workspace record makes the same CSV a duplicate; the replay must report
    // it consistently (canCommit false, matching the fresh duplicate diagnostic) rather than a stale true.
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student", data: { student_name: "Ada", guardian_phone: "+2348019999999", programme: "senior" }, duplicateFields: ["student_name"], now: NOW });
    const replay = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      idempotencyKey: "replay", csv, duplicateFields: ["student_name"], now: "2026-12-15T10:05:00.000Z",
    });
    assert.equal(replay.canCommit, false);
    assert.equal(replay.canCommit, replay.errors.length === 0 && replay.duplicateRows.length === 0);
    assert.ok(replay.duplicateRows.length >= 1);
  } finally {
    await db.close();
  }
});

test("record history FK is ON DELETE RESTRICT, so records with history cannot be deleted", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200206", "FK Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    await assert.rejects(
      () => db.execute("DELETE FROM neo_records WHERE workspace_id = $1 AND id = $2", [workspace.id, team.id]),
      /foreign key|violates/i,
    );
  } finally {
    await db.close();
  }
});

test("duplicate detection stays complete beyond 5000 rows via the indexed duplicate key", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200207", "Completeness Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "TARGET TEAM", manager_phone: "+2348010000000" }, duplicateFields: ["team_name"], now: NOW });

    // 5001 rule-less noise rows (single fast statement) — with a 5001-row scan these could crowd out the target.
    await db.execute(
      `INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, duplicate_fields_json, duplicate_key, archived_at, created_by_user_id, updated_by_user_id, created_at, updated_at)
       SELECT 'noise-' || g, $1, $2, 'team', '{"team_name":"noise","manager_phone":"+2348010000000"}', NULL, NULL, NULL, $3, $3, $4, $4
       FROM generate_series(1, 5001) AS g`,
      [workspace.id, instance.id, owner.id, NOW],
    );

    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "TARGET TEAM", manager_phone: "+2348019999999" }, duplicateFields: ["team_name"], now: NOW }),
      expectsCode("duplicate"),
    );
    const unique = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "UNIQUE TEAM", manager_phone: "+2348018888888" }, duplicateFields: ["team_name"], now: NOW });
    assert.equal(unique.recordType, "team");
  } finally {
    await db.close();
  }
});

test("export requires programme.manage and writes a counts-only audit event", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200208", "Export Perm Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });

    // A programme.read-only member (coordinator) is denied export.
    const reader = await addMember(db, owner.id, workspace.id, "+2348014200209", "Export Reader", "coordinator");
    await assert.rejects(
      () => exportRecordsCsv(db, { actorUserId: reader.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team" }),
      expectsCode("forbidden"),
    );

    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team" });
    assert.equal(exported.rowCount, 1);
    const audit = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_type = 'neo_record_instance' AND subject_id = $2 AND action = 'neo.record.exported'",
      [workspace.id, instance.id],
    );
    assert.equal(audit?.count, 1);
    const auditRow = await db.queryOne<{ metadata_json: string }>(
      "SELECT metadata_json FROM neo_workspace_audit_events WHERE workspace_id = $1 AND action = 'neo.record.exported' LIMIT 1",
      [workspace.id],
    );
    assert.ok(!auditRow!.metadata_json.includes("Eagles FC"));
  } finally {
    await db.close();
  }
});

test("two-connection unlink and update on the same record never leak raw revision errors", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const dbA = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(dbA);
  const dbB = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(dbA, "+2348014200210", "Unlink Race Owner");
    const published = await publishedDefinition(dbA, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const player = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 }, now: NOW });
    await linkRecordRelationships(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW });

    const results = await Promise.allSettled([
      unlinkRecordRelationships(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW }),
      updateGenericRecord(dbB, { actorUserId: owner.id, workspaceId: workspace.id, recordId: player.id, data: { player_name: "Ada Updated", player_age: 23 } }),
    ]);
    assert.ok(results.every((result) => result.status === "fulfilled"), `expected both to fulfil, got ${results.map((r) => r.status).join(",")}`);
  } finally {
    await dbB.close();
    await dbA.close();
  }
});

test("two-connection update and link serialize without raw deadlock errors", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const dbA = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(dbA);
  const dbB = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(dbA, "+2348014200211", "Lock Order Owner");
    const published = await publishedDefinition(dbA, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const player1 = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 }, now: NOW });
    const player2 = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Bola", player_age: 19 }, now: NOW });

    const results = await Promise.allSettled([
      updateGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, recordId: player1.id, data: { player_name: "Ada Updated", player_age: 24 } }),
      linkRecordRelationships(dbB, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player2.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW }),
    ]);
    for (const result of results) {
      if (result.status === "rejected") assert.ok(result.reason instanceof NeoGenericRecordError, `expected domain error, got ${String(result.reason)}`);
    }
    assert.ok(results.every((result) => result.status === "fulfilled"));
  } finally {
    await dbB.close();
    await dbA.close();
  }
});

test("two-connection update race to the same duplicate key converges to a domain duplicate error", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const dbA = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(dbA);
  const dbB = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(dbA, "+2348014200212", "Update Race Owner");
    const published = await publishedDefinition(dbA, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const eagles = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, duplicateFields: ["team_name"], now: NOW });
    const hawks = await createGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks FC", manager_phone: "+2348012222222" }, duplicateFields: ["team_name"], now: NOW });

    const results = await Promise.allSettled([
      updateGenericRecord(dbA, { actorUserId: owner.id, workspaceId: workspace.id, recordId: eagles.id, data: { team_name: "SAME NAME", manager_phone: "+2348012345678" } }),
      updateGenericRecord(dbB, { actorUserId: owner.id, workspaceId: workspace.id, recordId: hawks.id, data: { team_name: "SAME NAME", manager_phone: "+2348012222222" } }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as unknown;
    assert.ok(reason instanceof NeoGenericRecordError, "expected a domain error, not a raw Postgres error");
    assert.equal((reason as NeoGenericRecordError).code, "duplicate");
  } finally {
    await dbB.close();
    await dbA.close();
  }
});

function csvEscapeDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records = [
    ...definition.records,
    {
      key: "escapetest", label: "CSV escape test",
      fields: [
        { key: "space_eq", label: "Space eq", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "nbsp_eq", label: "NBSP eq", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "tab_at", label: "Tab at", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "apos_legit", label: "Apostrophe legit", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "apos_abc", label: "Apostrophe abc", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "apos_apos_x", label: "Apostrophe apostrophe x", type: "text", required: true, minLength: 1, maxLength: 500 },
        { key: "opt", label: "Option", type: "select", required: true, options: [{ value: "'=legit", label: "legit" }, { value: "plain", label: "plain" }] },
      ],
    },
  ];
  return definition;
}

function longTextDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records = [
    ...definition.records,
    {
      key: "longtext", label: "Long text",
      fields: [
        { key: "body", label: "Body", type: "long_text", required: true },
      ],
    },
  ];
  return definition;
}

test("CSV formula escaping is bijective: whitespace, apostrophes and select options round-trip", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200213", "Escape Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "escapetest", csvEscapeDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "escapetest-2026");

    const spaceEq = " =1+1";
    const nbspEq = "\u00a0=1+1";
    const tabAt = "\t@x";
    const aposLegit = "'=legit";
    const aposAbc = "'abc";
    const aposAposX = "''x";

    await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest",
      data: {
        space_eq: spaceEq, nbsp_eq: nbspEq, tab_at: tabAt,
        apos_legit: aposLegit, apos_abc: aposAbc, apos_apos_x: aposAposX, opt: "'=legit",
      }, now: NOW,
    });

    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest" });
    assert.ok(exported.csv.includes(`'${spaceEq}`));
    assert.ok(exported.csv.includes(`'${nbspEq}`));
    assert.ok(exported.csv.includes(`'${tabAt}`));
    assert.ok(exported.csv.includes("''=legit"));
    assert.ok(exported.csv.includes("''abc"));
    assert.ok(exported.csv.includes("'''x"));

    // Round-trip through a fresh instance restores the exact values, including the select option.
    const second = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "escapetest-2026-b");
    const preview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "escapetest",
      idempotencyKey: "escape-roundtrip", csv: exported.csv, now: NOW,
    });
    assert.equal(preview.canCommit, true);
    await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "escapetest",
      idempotencyKey: "escape-roundtrip", csv: exported.csv, now: NOW,
    });
    const roundTripped = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "escapetest" });
    const data = roundTripped.records[0]!.data;
    assert.equal(data.space_eq, spaceEq);
    assert.equal(data.nbsp_eq, nbspEq);
    assert.equal(data.tab_at, tabAt);
    assert.equal(data.apos_legit, aposLegit);
    assert.equal(data.apos_abc, aposAbc);
    assert.equal(data.apos_apos_x, aposAposX);
    assert.equal(data.opt, "'=legit");
  } finally {
    await db.close();
  }
});

test("hand-written apostrophe cells import literally; attacker `'=1+1` stays neutralized on re-export", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200214", "Attacker Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "escapetest", csvEscapeDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "escapetest-2026");

    // Hand-written CSV (not produced by our encoder): apos_abc cell is `'abc` and space_eq is `'=1+1`.
    const handWritten = [
      "space_eq,nbsp_eq,tab_at,apos_legit,apos_abc,apos_apos_x,opt",
      "'=1+1,x,x,x,'abc,x,plain",
    ].join("\r\n") + "\r\n";
    const handPreview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest",
      idempotencyKey: "handwritten", csv: handWritten, now: NOW,
    });
    assert.equal(handPreview.canCommit, true);
    await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest",
      idempotencyKey: "handwritten", csv: handWritten, now: NOW,
    });
    const imported = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest" });
    assert.equal(imported.records[0]!.data.space_eq, "=1+1");
    assert.equal(imported.records[0]!.data.apos_abc, "'abc");

    // Re-export: the imported `=1+1` is neutralized again; the literal `'abc` is preserved with a prefix.
    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "escapetest" });
    assert.ok(exported.csv.includes("'=1+1"));
    assert.ok(exported.csv.includes("''abc"));
  } finally {
    await db.close();
  }
});

test("listRelatedRecords filters archived targets before applying the limit", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200215", "Traversal Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "academy-2026");
    const student = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "student",
      data: { student_name: "Ada", guardian_phone: "+2348010000001", programme: "senior" }, now: NOW,
    });
    const course1 = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "course",
      data: { course_name: "Algebra" }, now: "2026-12-15T10:03:00.000Z",
    });
    const course2 = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "course",
      data: { course_name: "Geometry" }, now: "2026-12-15T10:04:00.000Z",
    });
    await linkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: course1.id, fieldKey: "student_ref", toRecordId: student.id, now: "2026-12-15T10:03:00.000Z" });
    await linkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: course2.id, fieldKey: "student_ref", toRecordId: student.id, now: "2026-12-15T10:04:00.000Z" });
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: course1.id, now: NOW });

    // The archived edge (course1) is created first; with limit 1 the live course2 must be returned.
    const related = await listRelatedRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: student.id,
      fieldKey: "student_ref", direction: "incoming", limit: 1,
    });
    assert.equal(related.length, 1);
    assert.equal(related[0]!.id, course2.id);

    // includeArchived opts into the archived edge.
    const withArchived = await listRelatedRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: student.id,
      fieldKey: "student_ref", direction: "incoming", limit: 2, includeArchived: true,
    });
    assert.equal(withArchived.length, 2);
    await assert.rejects(listRelatedRecords(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: student.id,
      fieldKey: "student_ref", direction: "incoming", includeArchived: "false" as unknown as boolean,
    }), expectsCode("invalid_input"));
  } finally {
    await db.close();
  }
});

test("bulk archive requires a single instance and serializes concurrent bulk/single mutations", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const dbA = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(dbA);
  const dbB = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(dbA, "+2348014200216", "Bulk Owner");
    const published = await publishedDefinition(dbA, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const otherInstance = await openInstance(dbA, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026-b");

    const teams: Awaited<ReturnType<typeof createGenericRecord>>[] = [];
    for (const [index, name] of ["Eagles FC", "Hawks FC", "Sharks FC"].entries()) {
      teams.push(await createGenericRecord(dbA, {
        actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team",
        data: { team_name: name, manager_phone: `+23480100000${index}` }, now: NOW,
      }));
    }
    const otherTeam = await createGenericRecord(dbA, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: otherInstance.id, recordType: "team",
      data: { team_name: "Rangers FC", manager_phone: "+2348010000099" }, now: NOW,
    });

    // A record from another instance is unavailable to a single-instance batch.
    await assert.rejects(
      () => bulkSetRecordsArchived(dbA, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [teams[0]!.id, otherTeam.id], action: "archive" }),
      expectsCode("not_found"),
    );

    // Two concurrent bulk calls over overlapping records in the same instance serialize (no 40P01).
    const bulkResults = await Promise.allSettled([
      bulkSetRecordsArchived(dbA, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [teams[0]!.id, teams[1]!.id], action: "archive", now: NOW }),
      bulkSetRecordsArchived(dbB, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [teams[1]!.id, teams[2]!.id], action: "archive", now: NOW }),
    ]);
    assert.ok(bulkResults.every((result) => result.status === "fulfilled"), `expected both bulk calls to fulfil, got ${bulkResults.map((r) => r.status).join(",")}`);

    // Bulk vs single-record mutation in the same instance also serializes (no 40P01).
    const mixedResults = await Promise.allSettled([
      bulkSetRecordsArchived(dbA, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [teams[0]!.id, teams[1]!.id], action: "restore", now: "2026-12-15T10:10:00.000Z" }),
      archiveGenericRecord(dbB, { actorUserId: owner.id, workspaceId: workspace.id, recordId: teams[2]!.id, now: "2026-12-15T10:10:00.000Z" }),
    ]);
    assert.ok(mixedResults.every((result) => result.status === "fulfilled"), `expected bulk and single to fulfil, got ${mixedResults.map((r) => r.status).join(",")}`);
  } finally {
    await dbB.close();
    await dbA.close();
  }
});

test("CSV round-trips a max-length long_text value (parser cell limit >= validation max)", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200217", "Long Text Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "longtext", longTextDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "longtext-2026");

    // 10_000 characters (the validation max) with quotes to exercise the worst-case quoting path.
    const longValue = "\"".repeat(10_000);
    await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "longtext",
      data: { body: longValue }, now: NOW,
    });

    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "longtext" });
    const second = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "longtext-2026-b");
    const preview = await previewRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "longtext",
      idempotencyKey: "longtext-roundtrip", csv: exported.csv, now: NOW,
    });
    assert.equal(preview.canCommit, true);
    await commitRecordCsvImport(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "longtext",
      idempotencyKey: "longtext-roundtrip", csv: exported.csv, now: NOW,
    });
    const roundTripped = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "longtext" });
    assert.equal(roundTripped.records[0]!.data.body, longValue);
  } finally {
    await db.close();
  }
});

test("relationship_added/removed history rows record the relationship descriptor", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200218", "Rel History Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    const team = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const player = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 }, now: NOW });
    await linkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: NOW });
    await unlinkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id, now: "2026-12-15T10:10:00.000Z" });

    const history = await listRecordHistory(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: player.id });
    const added = history.find((entry) => entry.action === "relationship_added")!;
    const removed = history.find((entry) => entry.action === "relationship_removed")!;
    assert.ok(added);
    assert.ok(removed);
    assert.equal(added.after.fieldKey, "team_ref");
    assert.equal(added.after.toRecordId, team.id);
    assert.equal(removed.before!.fieldKey, "team_ref");
    assert.equal(removed.before!.toRecordId, team.id);
    assert.equal(removed.after.fieldKey, "team_ref");
    assert.equal(removed.after.toRecordId, team.id);
  } finally {
    await db.close();
  }
});

test("duplicate keys normalize trim, Unicode NFC, case and empty-vs-absent across API and CSV", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200219", "Normalize Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    // Case-insensitive, trimmed and NFC-normalized text keys collide.
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Ada", manager_phone: "+2348012345678" }, duplicateFields: ["team_name"], now: NOW });
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "ada", manager_phone: "+2348011111111" }, duplicateFields: ["team_name"] }), expectsCode("duplicate"));
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: " Ada ", manager_phone: "+2348012222222" }, duplicateFields: ["team_name"] }), expectsCode("duplicate"));

    // NFC vs NFD collide.
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Café", manager_phone: "+2348013333333" }, duplicateFields: ["team_name"], now: NOW });
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Cafe\u0301", manager_phone: "+2348014444444" }, duplicateFields: ["team_name"] }), expectsCode("duplicate"));

    // Empty string and absent are identical in the API path.
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "City Empty", manager_phone: "+2348015555555", city: "" }, duplicateFields: ["city"], now: NOW });
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "City Absent", manager_phone: "+2348016666666" }, duplicateFields: ["city"] }), expectsCode("duplicate"));

    // CSV path: two empty cells in the duplicate field are the same key (empty == absent).
    const csv = encodeCsv([
      ["team_name", "manager_phone", "city"],
      ["Alpha FC", "+2348017777777", ""],
      ["Beta FC", "+2348018888888", ""],
    ]);
    const preview = await previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", idempotencyKey: "norm-csv", csv, duplicateFields: ["city"], now: NOW });
    assert.equal(preview.canCommit, false);
    assert.ok(preview.duplicateRows.some((row) => row.row === 3));
  } finally {
    await db.close();
  }
});

test("CSV export rejects record types with only link fields without logging success", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200883", "Interclub League");
    const definition = footballDefinition();
    definition.records.push({
      key: "fixture", label: "Fixture", fields: [
        { key: "home", label: "Home team", type: "reference", referenceRecord: "team", required: true },
        { key: "away", label: "Away team", type: "reference", referenceRecord: "team", required: true },
      ],
    });
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "fixtures", definition);
    const instance = await openInstance(db, user.id, workspace.id, draft.id, version.id, "fixtures");
    const scope = { actorUserId: user.id, workspaceId: workspace.id, instanceId: instance.id };
    const home = await createGenericRecord(db, { ...scope, recordType: "team", data: { team_name: "Eagles", manager_phone: "+2348012345678" } });
    const away = await createGenericRecord(db, { ...scope, recordType: "team", data: { team_name: "Lions", manager_phone: "+2348023456789" } });
    await createGenericRecord(db, { ...scope, recordType: "fixture", data: {}, links: { home: [home.id], away: [away.id] } });

    await assert.rejects(exportRecordsCsv(db, { ...scope, recordType: "fixture" }), expectsCode("validation_failed"));
    const audit = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND action = 'neo.record.exported'",
      [workspace.id],
    );
    assert.equal(audit?.count, 0);
    assert.equal((await exportRecordsCsv(db, { ...scope, recordType: "team" })).rowCount, 2);
  } finally {
    await db.close();
  }
});

test("export reports truncated when the row cap is exceeded", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200220", "Truncate Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");
    for (const [index, name] of ["Eagles FC", "Hawks FC", "Sharks FC"].entries()) {
      await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: name, manager_phone: `+23480100000${index}` }, now: NOW });
    }
    const truncated = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", limit: 2 });
    assert.equal(truncated.rowCount, 2);
    assert.equal(truncated.truncated, true);
    const full = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team" });
    assert.equal(full.truncated, false);
  } finally {
    await db.close();
  }
});

test("CSV export bounds UTF-8 bytes across batches and audits only the complete rows returned", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200311", "Export Owner");
    const definition = footballDefinition();
    definition.records.push({ key: "note", label: "Note", fields: [
      { key: "body", label: "Body", type: "long_text", required: true },
    ] });
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "large-export", definition);
    const instance = await openInstance(db, user.id, workspace.id, draft.id, version.id, "large-export");
    const body = "é".repeat(9_997);
    const note = (ordinal: number) => String(ordinal).padStart(3, "0") + body;
    await db.execute(
      `INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, created_by_user_id, updated_by_user_id, created_at, updated_at)
       SELECT 'note-' || lpad(g::text, 3, '0'), $1, $2, 'note', json_build_object('body', lpad(g::text, 3, '0') || $3::text)::text, $4, $4, $5, $5
       FROM generate_series(1, 430) AS g`,
      [workspace.id, instance.id, body, user.id, NOW],
    );

    const scope = { actorUserId: user.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note" };
    const result = await exportRecordsCsv(db, scope);
    const parsed = parseCsv(result.csv);
    const expectedRows = Math.floor((8_000_000 - Buffer.byteLength("body\r\n")) / Buffer.byteLength(note(1) + "\r\n"));
    assert.equal(result.truncated, true);
    assert.equal(result.rowCount, expectedRows);
    assert.equal(parsed.rows.length, expectedRows);
    assert.ok(parsed.rows.every(([value], index) => value === note(index + 1)));
    const { metadata_json } = (await db.queryOne<{ metadata_json: string }>(
      "SELECT metadata_json FROM neo_workspace_audit_events WHERE workspace_id = $1 AND action = 'neo.record.exported'",
      [workspace.id],
    ))!;
    assert.deepEqual(JSON.parse(metadata_json).after, { rowCount: expectedRows, recordType: "note", truncated: true, includeArchived: false });

    const exact = await exportRecordsCsv(db, { ...scope, limit: 1 });
    assert.equal(exact.csv, "body\r\n" + note(1) + "\r\n");
    assert.equal(exact.rowCount, 1);
    assert.equal(exact.truncated, true);
  } finally {
    await db.close();
  }
});

test("relationship endpoints and history cannot name another instance in the same workspace", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200312", "Programme Owner");
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "instance-boundary", footballDefinition());
    const a = await openInstance(db, user.id, workspace.id, draft.id, version.id, "instance-a");
    const b = await openInstance(db, user.id, workspace.id, draft.id, version.id, "instance-b");
    const scope = { actorUserId: user.id, workspaceId: workspace.id };
    const team = await createGenericRecord(db, { ...scope, instanceId: a.id, recordType: "team", data: { team_name: "Eagles", manager_phone: "+2348012345678" } });
    const player = await createGenericRecord(db, { ...scope, instanceId: b.id, recordType: "player", data: { player_name: "Ada", player_age: 22 } });
    for (const instanceId of [a.id, b.id]) {
      await assert.rejects(db.execute(
        `INSERT INTO neo_record_relationships (id, workspace_id, instance_id, from_record_id, field_key, to_record_id, created_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, 'team_ref', $5, $6, $7)`,
        [randomUUID(), workspace.id, instanceId, player.id, team.id, user.id, NOW],
      ), { code: "23503" });
    }
    await assert.rejects(db.execute(
      `INSERT INTO neo_record_history (id, workspace_id, instance_id, record_id, revision, action, actor_user_id, after_json, created_at)
       VALUES ($1, $2, $3, $4, 2, 'updated', $5, '{}', $6)`,
      [randomUUID(), workspace.id, b.id, team.id, user.id, NOW],
    ), { code: "23503" });
    assert.equal((await listRecordHistory(db, { ...scope, recordId: team.id })).length, 1);
  } finally {
    await db.close();
  }
});

test("relationship mutations reject targets from another instance without waiting for their row lock", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  const other = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { user, workspace } = await ownerAndWorkspace(db, "+2348014200313", "Programme Owner");
    const { draft, version } = await publishedDefinition(db, user.id, workspace.id, "link-lock-scope", footballDefinition());
    const a = await openInstance(db, user.id, workspace.id, draft.id, version.id, "instance-a");
    const b = await openInstance(db, user.id, workspace.id, draft.id, version.id, "instance-b");
    const scope = { actorUserId: user.id, workspaceId: workspace.id };
    const team = await createGenericRecord(db, { ...scope, instanceId: a.id, recordType: "team", data: { team_name: "Eagles", manager_phone: "+2348012345678" } });
    const playerInput = { ...scope, instanceId: b.id, recordType: "player", data: { player_name: "Ada", player_age: 22 } };
    const player = await createGenericRecord(db, playerInput);
    const edge = { ...scope, instanceId: b.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team.id };

    await db.transaction(async (holder) => {
      await holder.queryOne("SELECT id FROM neo_records WHERE id = $1 FOR UPDATE", [team.id]);
      const mutations = [
        (tx: AppDatabase) => createGenericRecord(tx, { ...playerInput, links: { team_ref: [team.id] } }),
        (tx: AppDatabase) => linkRecordRelationships(tx, edge),
        (tx: AppDatabase) => unlinkRecordRelationships(tx, edge),
      ];
      for (const mutate of mutations) {
        await assert.rejects(other.transaction(async (tx) => {
          await tx.execute("SET LOCAL lock_timeout = '250ms'");
          await mutate(tx);
        }), expectsCode("not_found"));
      }
    });
    assert.ok((await archiveGenericRecord(db, { ...scope, recordId: team.id })).archivedAt);
  } finally {
    await other.close();
    await db.close();
  }
});

test("migration indexes match query and export orderings", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const indexes = await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'neo_records' ORDER BY indexname");
    const names = indexes.map((row) => row.indexname);
    assert.ok(names.includes("idx_neo_records_instance_type"));
    assert.ok(names.includes("idx_neo_records_instance_type_created"));
  } finally {
    await db.close();
  }
});

function requiredReferenceDefinition(): NeoApplicationDefinition {
  const definition = footballDefinition();
  const player = definition.records.find((record) => record.key === "player")!;
  player.fields.find((field) => field.key === "team_ref")!.required = true;
  return definition;
}

function emptyTextDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records = [
    ...definition.records,
    {
      key: "note", label: "Note",
      fields: [
        { key: "title", label: "Title", type: "text", required: true },
        { key: "body", label: "Body", type: "long_text", required: false },
        { key: "subject", label: "Subject", type: "text", required: false },
      ],
    },
  ];
  return definition;
}

function contactDefinition(): NeoApplicationDefinition {
  const definition = cloneFixture(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records = [
    ...definition.records,
    {
      key: "contact", label: "Contact",
      fields: [
        { key: "email", label: "Email", type: "email", required: true, minLength: 6, maxLength: 20 },
        { key: "phone", label: "Phone", type: "phone", required: true, minLength: 10, maxLength: 16 },
      ],
    },
  ];
  return definition;
}

test("required reference fields are satisfied by initial links and reject unlinking the last link", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200300", "Required Ref Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", requiredReferenceDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    const team1 = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles FC", manager_phone: "+2348012345678" }, now: NOW });
    const team2 = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks FC", manager_phone: "+2348012222222" }, now: NOW });

    // An inline reference value is rejected (never silently dropped), even when links are supplied.
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22, team_ref: [team1.id] }, links: { team_ref: [team1.id] } }),
      expectsCode("validation_failed"),
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_records WHERE workspace_id = $1 AND record_type = 'player'", [workspace.id]))?.count, 0);

    // A required reference is rejected when no initial link satisfies it.
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player", data: { player_name: "Ada", player_age: 22 } }),
      expectsCode("validation_failed"),
    );

    // The initial link satisfies the required reference and writes the edge + history + audit.
    const player = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player",
      data: { player_name: "Ada", player_age: 22 }, links: { team_ref: [team1.id] }, now: NOW,
    });
    const related = await listRelatedRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: player.id, fieldKey: "team_ref" });
    assert.deepEqual(related.map((record) => record.id), [team1.id]);
    const history = await listRecordHistory(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: player.id });
    assert.ok(history.some((entry) => entry.action === "relationship_added" && entry.after.fieldKey === "team_ref" && entry.after.toRecordId === team1.id));
    const edge = await db.queryOne<{ id: string }>("SELECT id FROM neo_record_relationships WHERE workspace_id = $1 AND from_record_id = $2", [workspace.id, player.id]);
    const relAudit = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_type = 'neo_record_relationship' AND subject_id = $2 AND action = 'neo.record.relationship_added'", [workspace.id, edge!.id]);
    assert.equal(relAudit?.count, 1);

    // Unlinking the last remaining link of a required reference is rejected.
    await assert.rejects(
      () => unlinkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player.id, fieldKey: "team_ref", toRecordId: team1.id }),
      expectsCode("validation_failed"),
    );

    // With two links, unlinking one (non-last) is allowed.
    const player2 = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "player",
      data: { player_name: "Bola", player_age: 19 }, links: { team_ref: [team1.id, team2.id] }, now: NOW,
    });
    await unlinkRecordRelationships(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, fromRecordId: player2.id, fieldKey: "team_ref", toRecordId: team1.id });
    const remaining = await listRelatedRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordId: player2.id, fieldKey: "team_ref" });
    assert.deepEqual(remaining.map((record) => record.id), [team2.id]);
  } finally {
    await db.close();
  }
});

test("CSV import rejects required-reference record types and optional references still import", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200301", "Ref Import Owner");

    const requiredPub = await publishedDefinition(db, owner.id, workspace.id, "reqref", requiredReferenceDefinition());
    const requiredInstance = await openInstance(db, owner.id, workspace.id, requiredPub.draft.id, requiredPub.version.id, "reqref-2026");
    const playerCsv = encodeCsv([["player_name", "player_age"], ["Ada", "22"]]);
    await assert.rejects(
      () => previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: requiredInstance.id, recordType: "player", idempotencyKey: "req-preview", csv: playerCsv, now: NOW }),
      expectsCode("import_invalid"),
    );
    await assert.rejects(
      () => commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: requiredInstance.id, recordType: "player", idempotencyKey: "req-commit", csv: playerCsv, now: NOW }),
      expectsCode("import_invalid"),
    );

    // An optional-reference record type still imports (reference column absent; no links created).
    const academyPub = await publishedDefinition(db, owner.id, workspace.id, "academy", academyDefinition());
    const academyInstance = await openInstance(db, owner.id, workspace.id, academyPub.draft.id, academyPub.version.id, "academy-2026");
    const courseCsv = encodeCsv([["course_name"], ["Algebra"]]);
    const preview = await previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: academyInstance.id, recordType: "course", idempotencyKey: "course-preview", csv: courseCsv, now: NOW });
    assert.equal(preview.canCommit, true);
    const committed = await commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: academyInstance.id, recordType: "course", idempotencyKey: "course-preview", csv: courseCsv, now: NOW });
    assert.equal(committed.importedCount, 1);
  } finally {
    await db.close();
  }
});

test("empty and whitespace-only text values are stored as absent; required-empty is rejected on API and CSV", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200302", "Empty Text Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "notes", emptyTextDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "notes-2026");

    // Optional "" and whitespace-only values are stored as absent.
    const note = await createGenericRecord(db, {
      actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note",
      data: { title: "Hello", body: "", subject: "   " }, now: NOW,
    });
    assert.equal(note.data.body, undefined);
    assert.equal(note.data.subject, undefined);

    // Required empty/whitespace is rejected as missing.
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", data: { title: "" } }), expectsCode("validation_failed"));
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", data: { title: "   " } }), expectsCode("validation_failed"));

    // Update clears an optional field to absent.
    const withBody = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", data: { title: "Hello", body: "kept" }, now: NOW });
    const cleared = await updateGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: withBody.id, data: { title: "Hello", body: "" } });
    assert.equal(cleared.data.body, undefined);

    // CSV: optional empty cell -> absent; required empty cell -> error.
    const csvOk = encodeCsv([["title", "body", "subject"], ["Hi", "", "   "]]);
    const okPreview = await previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", idempotencyKey: "empty-ok", csv: csvOk, now: NOW });
    assert.equal(okPreview.canCommit, true);
    await commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", idempotencyKey: "empty-ok", csv: csvOk, now: NOW });
    const imported = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", sort: { field: "title" } });
    assert.equal(imported.records[0]!.data.body, undefined);
    assert.equal(imported.records[0]!.data.subject, undefined);

    const csvBad = encodeCsv([["title", "body"], ["", "x"]]);
    const badPreview = await previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note", idempotencyKey: "empty-bad", csv: csvBad, now: NOW });
    assert.equal(badPreview.canCommit, false);
    assert.ok(badPreview.errors.some((error) => error.message.includes("required")));

    // Export -> import round-trip keeps the absent optional field absent.
    const exported = await exportRecordsCsv(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "note" });
    const second = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "notes-2026-b");
    const rtPreview = await previewRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "note", idempotencyKey: "empty-rt", csv: exported.csv, now: NOW });
    assert.equal(rtPreview.canCommit, true);
    await commitRecordCsvImport(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "note", idempotencyKey: "empty-rt", csv: exported.csv, now: NOW });
    const roundTripped = await queryGenericRecords(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: second.id, recordType: "note" });
    assert.equal(roundTripped.records.every((record) => record.data.body === undefined), true);
  } finally {
    await db.close();
  }
});

test("email and phone fields enforce minLength and maxLength", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200303", "Contact Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "contact", contactDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "contact-2026");

    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "contact", data: { email: "a@b.c", phone: "+2348012345678" } }), expectsCode("validation_failed"));
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "contact", data: { email: "averyverylongemail@example.com", phone: "+2348012345678" } }), expectsCode("validation_failed"));
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "contact", data: { email: "ab@cd.ef", phone: "+23480123" } }), expectsCode("validation_failed"));
    await assert.rejects(() => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "contact", data: { email: "ab@cd.ef", phone: "+2348012345678901" } }), expectsCode("validation_failed"));

    const ok = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "contact", data: { email: "ab@cd.ef", phone: "+2348012345678" } });
    assert.equal(ok.data.email, "ab@cd.ef");
    assert.equal(ok.data.phone, "+2348012345678");
  } finally {
    await db.close();
  }
});

test("parseCsv enforces the 2000 data-row cap at end of input", () => {
  const header = "a";
  const ok = [header, ...Array.from({ length: 2000 }, () => "x")].join("\n");
  assert.equal(parseCsv(ok).rows.length, 2000);
  const tooMany = [header, ...Array.from({ length: 2001 }, () => "x")].join("\n");
  assert.throws(() => parseCsv(tooMany), /too many rows/);
});

test("restoring a record that collides with an active duplicate key throws duplicate (single and bulk)", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200304", "Restore Dup Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    // Single restore collision: an archived record whose key is now held by an active record.
    const archivedTeam = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Same Name", manager_phone: "+2348010000001" }, duplicateFields: ["team_name"], now: NOW });
    await archiveGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: archivedTeam.id, now: NOW });
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Same Name", manager_phone: "+2348010000002" }, duplicateFields: ["team_name"], now: NOW });
    await assert.rejects(() => restoreGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, recordId: archivedTeam.id, now: NOW }), expectsCode("duplicate"));

    // Bulk restore collision: the whole batch is rejected before any restore commits.
    const c = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "C Team", manager_phone: "+2348010000003" }, duplicateFields: ["team_name"], now: NOW });
    const d = await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "D Team", manager_phone: "+2348010000004" }, duplicateFields: ["team_name"], now: NOW });
    await bulkSetRecordsArchived(db, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [c.id, d.id], action: "archive", now: NOW });
    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "C Team", manager_phone: "+2348010000005" }, duplicateFields: ["team_name"], now: NOW });
    await assert.rejects(() => bulkSetRecordsArchived(db, { actorUserId: owner.id, workspaceId: workspace.id, recordIds: [c.id, d.id], action: "restore", now: NOW }), expectsCode("duplicate"));
  } finally {
    await db.close();
  }
});

test("phone duplicate keys treat a leading + as insignificant", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200305", "Phone Norm Owner");
    const published = await publishedDefinition(db, owner.id, workspace.id, "football", footballDefinition());
    const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, "football-2026");

    await createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Eagles", manager_phone: "+2348012345678" }, duplicateFields: ["manager_phone"], now: NOW });
    await assert.rejects(
      () => createGenericRecord(db, { actorUserId: owner.id, workspaceId: workspace.id, instanceId: instance.id, recordType: "team", data: { team_name: "Hawks", manager_phone: "2348012345678" }, duplicateFields: ["manager_phone"] }),
      expectsCode("duplicate"),
    );
  } finally {
    await db.close();
  }
});


test("scoped bulk archive and restore treat other applications like missing records", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200640", "Bulk Scope Owner");
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    async function setup(key: string) {
      const published = await publishedDefinition(db, owner.id, workspace.id, key, footballDefinition());
      const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, key);
      const record = await createGenericRecord(db, {
        ...actor, instanceId: instance.id, recordType: "team",
        data: { team_name: "Eagles FC", manager_phone: "+2348014200642" }, now: NOW,
      });
      return { definitionId: published.draft.id, record };
    }
    const left = await setup("first-bulk");
    const right = await setup("second-bulk");
    // Authorize the first sorted ID so the denied ID exercises the remaining lookups.
    const [first, second] = left.record.id < right.record.id ? [left, right] : [right, left];
    const manager = await addMember(db, owner.id, workspace.id, "+2348014200641", "Bulk Scope Manager", "administrator",
      [{ type: "application", ref: first.definitionId }]);
    const secondManager = await addMember(db, owner.id, workspace.id, "+2348014200644", "Other Bulk Scope Manager", "administrator",
      [{ type: "application", ref: second.definitionId }]);
    const allowed = first.record;
    const denied = second.record;
    const staff = { ...actor, actorUserId: manager.id };
    const extra = await createGenericRecord(db, {
      ...staff, instanceId: allowed.instanceId, recordType: "team",
      data: { team_name: "Hawks FC", manager_phone: "+2348014200643" }, now: NOW,
    });
    const allowedIds = [allowed.id, extra.id];
    const recordIds = [...allowedIds, denied.id];
    const readRecords = () => Promise.all(recordIds.map((recordId) => getGenericRecord(db, { ...actor, recordId })));
    const readHistory = () => Promise.all(recordIds.map((recordId) => listRecordHistory(db, { ...actor, recordId })));

    for (const action of ["archive", "restore"] as const) {
      const before = await readRecords();
      const history = await readHistory();
      const audit = await listNeoWorkspaceAuditEvents(db, actor);
      for (const recordId of ["missing-record", denied.id]) {
        await assert.rejects(bulkSetRecordsArchived(db, { ...staff, action, recordIds: [recordId, allowed.id], now: NOW }), {
          name: "NeoGenericRecordError", code: "not_found", message: "Record not found.",
        });
      }
      for (const recordId of ["!missing-record", allowed.id]) {
        await assert.rejects(bulkSetRecordsArchived(db, {
          ...actor, actorUserId: secondManager.id, action, recordIds: [denied.id, recordId], now: NOW,
        }), {
          name: "NeoGenericRecordError", code: "forbidden", message: "Access denied.",
        });
      }
      assert.deepEqual(await readRecords(), before);
      assert.deepEqual(await readHistory(), history);
      assert.deepEqual(await listNeoWorkspaceAuditEvents(db, actor), audit);

      const changed = await bulkSetRecordsArchived(db, { ...staff, action, recordIds: allowedIds, now: NOW });
      assert.deepEqual(changed.map(({ id }) => id), [...allowedIds].sort());
      assert.ok(changed.every(({ archivedAt }) => archivedAt === (action === "archive" ? NOW : undefined)));
      assert.deepEqual(await getGenericRecord(db, { ...actor, recordId: denied.id }), denied);
    }
  } finally {
    await db.close();
  }
});

test("scoped record and form operations use the stored application and owner-visible audit", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { user: owner, workspace } = await ownerAndWorkspace(db, "+2348014200601", "Matrix Owner");
    const auditViewer = { actorUserId: owner.id, workspaceId: workspace.id };
    const other = await ownerAndWorkspace(db, "+2348014200602", "Other Matrix Owner");
    const source = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    async function setup(key: string) {
      const published = await publishedDefinition(db, owner.id, workspace.id, key, source);
      const instance = await openInstance(db, owner.id, workspace.id, published.draft.id, published.version.id, key);
      return { definitionId: published.draft.id, instanceId: instance.id, versionId: published.version.id };
    }
    const first = await setup("first-academy");
    const second = await setup("second-academy");
    const scope: NeoWorkspaceScope[] = [{ type: "application", ref: first.definitionId }];
    const recordType = source.records[0]!.key;
    const form = source.forms.find(({ recordKey }) => recordKey === recordType)!;
    const recordRef = { workspaceId: workspace.id, instanceId: first.instanceId, recordType };
    const manager = await addMember(db, owner.id, workspace.id, "+2348014200603", "Matrix Admin", "administrator", scope);
    const staff = { ...recordRef, actorUserId: manager.id };
    const name = "Ada Example";
    const data = { student_name: name, guardian_phone: "+2348014200610", student_identifier: "NEO-ACAD-000001", programme: "junior" };
    const create = { ...staff, data };
    const record = await createGenericRecord(db, create);
    await assert.rejects(createGenericRecord(db, { ...create, instanceId: second.instanceId }), { code: "forbidden" });
    const foreign = await createGenericRecord(db, { ...create, actorUserId: owner.id, instanceId: second.instanceId });
    const recordIdentity = { workspaceId: workspace.id, recordId: record.id };
    await assert.rejects(updateGenericRecord(db, {
      actorUserId: manager.id, workspaceId: workspace.id, recordId: foreign.id, data: { student_name: "Wrong application" },
    }), { code: "forbidden" });
    assert.equal((await updateGenericRecord(db, {
      ...recordIdentity, actorUserId: manager.id, data: { ...data, student_name: "Ada Example Updated" },
    })).data.student_name, "Ada Example Updated");
    await assert.rejects(getGenericRecord(db, { ...recordIdentity, actorUserId: other.user.id }), { code: "forbidden" });
    await assert.rejects(getGenericRecord(db, { ...recordIdentity, actorUserId: other.user.id, workspaceId: other.workspace.id }), { code: "not_found" });
    assert.match((await exportRecordsCsv(db, staff)).csv, /Ada Example Updated/);
    await assert.rejects(exportRecordsCsv(db, { ...staff, instanceId: second.instanceId }), { code: "forbidden" });

    for (const [offset, role, expected] of [
      [4, "reviewer", true], [5, "coordinator", true], [6, "customer", false], [7, "branch_manager", false],
    ] as const) {
      const user = await addMember(db, owner.id, workspace.id, `+234801420060${offset}`, role, role,
        role === "branch_manager" ? [{ type: "branch", ref: first.definitionId }] : scope);
      const actor = { ...recordRef, actorUserId: user.id };
      if (expected) assert.equal((await queryGenericRecords(db, actor)).records[0]?.id, record.id);
      else await assert.rejects(queryGenericRecords(db, actor), { code: "forbidden" });
      await assert.rejects(queryGenericRecords(db, { ...actor, instanceId: second.instanceId }), { code: "forbidden" });
      await assert.rejects(exportRecordsCsv(db, actor), { code: "forbidden" });
      await assert.rejects(listNeoWorkspaceAuditEvents(db, { workspaceId: workspace.id, actorUserId: user.id }), { code: "forbidden" });
    }

    const formInput = { workspaceId: workspace.id, instanceId: first.instanceId, formKey: form.key };
    const draft = await createNeoFormDraft(db, manager.id, formInput);
    const save = { workspaceId: workspace.id, instanceId: first.instanceId, submissionId: draft.submissionId,
      expectedRevision: 1, answers: { student_details: create.data } };
    await assert.rejects(saveNeoFormDraft(db, manager.id, { ...save, instanceId: second.instanceId }), { code: "forbidden" });
    assert.equal((await saveNeoFormDraft(db, manager.id, save)).revision, 2);
    const submitted = await submitNeoFormDraft(db, manager.id, { ...save, expectedRevision: 2 });
    assert.equal(submitted.status, "submitted");
    assert.equal((await getProgrammeSubmission(db, { actorUserId: manager.id, workspaceId: workspace.id, submissionId: submitted.id })).id, submitted.id);

    await changeNeoWorkspaceMemberRole(db, {
      ...auditViewer, memberId: manager.memberId, roleKey: "administrator", scopes: [{ type: "application", ref: second.definitionId }],
    });
    await assert.rejects(getGenericRecord(db, { ...recordIdentity, actorUserId: manager.id }), { code: "forbidden" });
    const events = await listNeoWorkspaceAuditEvents(db, auditViewer);
    for (const [action, subjectId] of [
      ["neo.application_version.published", first.versionId],
      ["neo.workspace_member.role_changed", manager.memberId],
      ["neo.record.updated", record.id], ["neo.record.exported", first.instanceId],
      ["neo.programme_submission.transitioned", draft.submissionId],
    ]) {
      assert.ok(events.some((event) => event.action === action && event.subjectId === subjectId), action);
    }
    assert.doesNotMatch(JSON.stringify(events), /Ada Example|2348014200610/);
    assert.equal((await verifyNeoWorkspaceAuditChain(db, auditViewer)).valid, true);
  } finally {
    await db.close();
  }
});
