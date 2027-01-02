import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { listNeoDocumentApplicants, sealNeoDocumentPolicy } from "../src/neo-core/document-collection";
import { loadNeoGeneratedPage } from "../src/neo-core/generated-pages";
import { NEO_WORKSPACE_ROLE_TEMPLATES, type NeoWorkspacePermission } from "../src/neo-core/membership";
import { authorizeNeoReport, type NeoReportSelection } from "../src/neo-core/programme-reporting";
import { createProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { NeoTenantIsolationError } from "../src/neo-core/tenant-isolation";
import { trainingAcademyTemplateDefinition } from "../src/neo-core/training-academy";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

const NOW = new Date().toISOString();
const LATER = new Date(Date.now() + 30 * 86_400_000).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let db: AppDatabase;
let owner: { actorUserId: string; workspaceId: string };
let instanceId: string;
let definitionId: string;
let formKey: string;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const user = await createUser(db, { phoneNumber: "+2348016700001", name: "Organiser", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Organiser reads", environment: "test" });
  owner = { actorUserId: user.id, workspaceId: workspace.id };
  const { definition, documentRules } = trainingAcademyTemplateDefinition();
  definition.pages.push({ key: "students", title: "Students", components: [
    { key: "find", type: "search_filter", binding: { recordKey: "student" }, columns: ["student_name"] },
    { key: "rows", type: "record_list", binding: { recordKey: "student" }, columns: ["student_name"] },
  ] });
  formKey = definition.forms[0]!.key;
  const draft = await createNeoApplicationDraft(db, { ...owner, key: "academy", name: "Academy", definition });
  definitionId = draft.id;
  const { digestSha256 } = await previewNeoApplicationDefinition(db, { ...owner, definitionId });
  const { version } = await publishNeoApplicationDefinition(db, { ...owner, definitionId, expectedDigest: digestSha256 });
  await sealNeoDocumentPolicy(db, { ...owner, versionId: version.id, rules: documentRules });
  instanceId = await openIntake("intake");
});
after(async () => { await db?.close(); });

async function openIntake(key: string) {
  const instance = await createProgrammeInstance(db, { ...owner, definitionId, key, name: "Intake" });
  await transitionProgrammeInstanceStatus(db, { ...owner, instanceId: instance.id, to: "open" });
  return instance.id;
}

// Runs onCall after each database call and counts them.
function tapped(inner: AppDatabase, onCall: (calls: number, sql: string, params?: unknown[]) => Promise<void> | void = () => {}) {
  const seen = { calls: 0 };
  const wrap = (target: AppDatabase): AppDatabase => new Proxy(target, { get(object, key) {
    if (key === "query" || key === "queryOne" || key === "execute") return async (sql: string, params?: unknown[]) => {
      const result = await object[key](sql, params);
      await onCall(++seen.calls, sql, params);
      return result;
    };
    if (key === "transaction") return (action: (tx: AppDatabase) => unknown) => object.transaction((tx) => action(wrap(tx)));
    const value: unknown = Reflect.get(object, key);
    return typeof value === "function" ? value.bind(object) : value;
  } });
  return { db: wrap(inner), seen };
}

test("the applicant documents page uses the same number of statements for any number of applicants", async () => {
  const { workspaceId } = owner;
  // In turn: approved with files, returned and recovered by staff, returned with no recorded correction, returned with a rejected copy.
  const kinds = ["approved", "recovered", "returned", "blocked"] as const;
  for (let n = 0; n < 16; n++) {
    const kind = kinds[n % 4]!;
    const files = kind === "returned" ? [] : ["school_letter", "photograph"].map((field, index) => ({ field, revision: id(1000 + n * 2 + index) }));
    await db.execute(`INSERT INTO neo_programme_submissions (id, workspace_id, instance_id, kind, record_key, answers_json, status, submitted_at, created_by_actor_type, created_at, updated_at)
      VALUES ($1, $2, $3, 'application', 'student', $4, $5, $6, 'public_token', $6, $6)`,
    [id(n), workspaceId, instanceId, JSON.stringify(Object.fromEntries(files.map(({ field, revision }) => [field, revision]))), kind === "approved" ? kind : "changes_requested", NOW]);
    await db.execute("INSERT INTO neo_form_drafts (workspace_id, instance_id, submission_id, form_key) VALUES ($1, $2, $3, $4)", [workspaceId, instanceId, id(n), formKey]);
    await db.execute("INSERT INTO neo_document_requests (id, workspace_id, instance_id, submission_id, created_at) VALUES ($1, $2, $3, $4, $5)", [id(500 + n), workspaceId, instanceId, id(n), NOW]);
    for (const { field, revision } of files) await db.execute(`INSERT INTO neo_document_revisions
      (id, workspace_id, request_id, field_key, operation_key, content_hash, status, storage_key, created_at, finalized_at, valid_until, retain_until, scan_state, scan_digest, legacy_copy_satisfied_at)
      VALUES ($1, $2, $3, $4, $1, $5, $6, $1, $7, $7, $8, $8, 'accepted', $5, $9)`,
    [revision, workspaceId, id(500 + n), field, "a".repeat(64), kind === "blocked" && field === "photograph" ? "rejected" : "accepted", NOW, LATER, kind === "approved" ? null : NOW]);
  }
  const read = async (limit: number) => {
    const tap = tapped(db);
    return { ...await listNeoDocumentApplicants(tap.db, owner.actorUserId, { workspaceId, instanceId, limit }), calls: tap.seen.calls };
  };
  const few = await read(4);
  const many = await read(16);
  assert.equal(many.calls, few.calls);
  assert.equal(many.items.length, 16);
  for (const [n, item] of many.items.entries()) {
    const expected = { requestId: id(500 + n), submissionId: id(n) };
    assert.deepEqual(item, [
      { ...expected, completion: "complete" },
      { ...expected, completion: "complete", canResubmitRecoveredForm: true },
      { ...expected, completion: "incomplete" },
      { ...expected, completion: "incomplete", documentBlockers: [{ fieldKey: "photograph", label: "Photograph", message: "Staff rejected this file.", applicantMayOmit: false }] },
    ][n % 4]);
  }
});

test("a table page reads the answers of its own rows, and a search reads them all", async () => {
  const tableId = await openIntake("table");
  // The oldest application cannot be parsed, so any read of its answers fails.
  await db.execute(`INSERT INTO neo_programme_submissions (id, workspace_id, instance_id, kind, record_key, answers_json, status, created_by_actor_type, created_at, updated_at)
    SELECT 'table-' || n, $1, $2, 'application', 'student', CASE WHEN n = 0 THEN 'unreadable' ELSE jsonb_build_object('student_name', 'Student ' || n)::text END,
      'draft', 'public_token', '2026-01-01T00:00:' || lpad(n::text, 2, '0') || '.000Z', $3 FROM generate_series(0, 40) n`, [owner.workspaceId, tableId, NOW]);
  const read = async (input: { offset?: number; search?: string }) => {
    const page = await loadNeoGeneratedPage(db, { ...owner, instanceId: tableId, pageKey: "students", ...input });
    const content = page.components.find(({ key }) => key === "rows")?.content;
    assert(content?.kind === "table");
    return content.table;
  };
  const first = await read({});
  assert.deepEqual(first.rows.map(([name]) => name), Array.from({ length: 25 }, (_, n) => `Student ${40 - n}`));
  assert.equal(first.hasNext, true);
  await assert.rejects(read({ offset: 25 }), { code: "22P02" });
  await assert.rejects(read({ search: "Student 4" }), { code: "22P02" });

  // Answers are parsed once for a row, not again for every cell. Long answers make the difference large.
  let plan = "";
  const { db: watched } = tapped(db, async (_calls, sql, params) => {
    if (!sql.startsWith("WITH entries AS")) return;
    plan += (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (VERBOSE) ${sql}`, params)).map((line) => line["QUERY PLAN"]).join("\n");
  });
  await loadNeoGeneratedPage(watched, { ...owner, instanceId: tableId, pageKey: "students" });
  assert.equal(plan.match(/(?:data|_json)\)::jsonb/g)?.length, 1, plan);
});

test("a report checks each definition once and needs every permission from one version of the role", async () => {
  const { workspaceId } = owner;
  const selection: NeoReportSelection = { instanceIds: [instanceId], metrics: ["revenue", "completion"] };
  const statements = async (metrics: NeoReportSelection["metrics"], manage: boolean) => {
    const tap = tapped(db);
    await authorizeNeoReport(tap.db, owner, { ...selection, metrics }, manage);
    return tap.seen.calls;
  };
  assert.equal(await statements(["revenue", "completion"], true), await statements(["completion"], false));

  const member = await createUser(db, { phoneNumber: "+2348016700002", name: "Staff", roles: ["buyer"] });
  const actor = { workspaceId, actorUserId: member.id };
  const roleId = randomUUID();
  await db.execute(`INSERT INTO neo_workspace_roles (id, workspace_id, key, name, permissions_json, is_system, created_at, updated_at)
    VALUES ($1, $2, 'report_staff', 'Report staff', '[]', 0, $3, $3)`, [roleId, workspaceId, NOW]);
  const memberId = randomUUID();
  await db.execute(`INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at) VALUES ($1, $2, $3, $4, 'active', $5, $5)`,
    [memberId, workspaceId, member.id, roleId, NOW]);
  await db.execute("INSERT INTO neo_workspace_member_scopes (member_id, scope_type, scope_ref) VALUES ($1, 'application', $2)", [memberId, definitionId]);
  const grant = (permissions: readonly NeoWorkspacePermission[]) =>
    db.execute("UPDATE neo_workspace_roles SET permissions_json = $1 WHERE id = $2", [JSON.stringify(permissions), roleId]);
  const allowed = async (target: AppDatabase, manage: boolean) => {
    try {
      await authorizeNeoReport(target, actor, selection, manage);
      return true;
    } catch (error) {
      assert(error instanceof NeoTenantIsolationError);
      assert.deepEqual([error.code, error.message], ["forbidden", "Access denied."]);
      return false;
    }
  };

  for (const { key, permissions } of NEO_WORKSPACE_ROLE_TEMPLATES) {
    await grant(permissions);
    for (const manage of [false, true]) {
      const needed: NeoWorkspacePermission[] = ["programme.read", "payment.read", "submission.read", ...(manage ? ["programme.manage" as const] : [])];
      assert.equal(await allowed(db, manage), needed.every((permission) => permissions.includes(permission)), `${key} manage=${manage}`);
    }
  }

  // Neither version of the role may read both metrics. No moment of change may add them together.
  for (let moment = 1; moment <= 12; moment++) {
    await grant(["programme.read", "payment.read"]);
    const tap = tapped(db, async (calls) => { if (calls === moment) await grant(["programme.read", "submission.read"]); });
    assert.equal(await allowed(tap.db, false), false, `role changed after call ${moment}`);
  }

  await grant(["programme.read", "payment.read", "submission.read"]);
  await db.execute("UPDATE neo_workspace_member_scopes SET scope_ref = 'another-definition' WHERE member_id = $1", [memberId]);
  assert.equal(await allowed(db, false), false);
});
