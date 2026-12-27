import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";

import { createUser } from "../src/commerce/commerce";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { createProgrammeInstance, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { NeoWorkspaceAuditError, recordNeoWorkspaceAuditEvent, verifyNeoWorkspaceAuditChain, withNeoWorkspaceAuditBatch } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";

const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
let db: AppDatabase;
let peer: AppDatabase;
let actor: { actorUserId: string; workspaceId: string };
let definitionId: string;

before(async () => {
  db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const owner = await createUser(db, { phoneNumber: "+2348014900001", name: "Tournament Lead", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Team Registration", environment: "test" });
  actor = { actorUserId: owner.id, workspaceId: workspace.id };
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.forms[0]!.duplicateParticipantField = "player_identifier";
  definition.forms[0]!.sections[1]!.repeatable = { min: 2, max: 20 };
  Object.assign(definition.capacity.participantLimits[0]!, { minPerRecord: 2, maxPerRecord: 20 });
  definition.capacity.maxRecords = 2;
  const draft = await createNeoApplicationDraft(db, { ...actor, key: "tournament", name: "Tournament", definition });
  definitionId = draft.id;
  const preview = await previewNeoApplicationDefinition(db, { ...actor, definitionId });
  await publishNeoApplicationDefinition(db, { ...actor, definitionId, expectedDigest: preview.digestSha256 });
});
after(async () => {
  await peer?.close();
  await db?.close();
});

async function openProgramme(key: string) {
  const instance = await createProgrammeInstance(db, { ...actor, definitionId, key, name: key, closesAt: expiresAt });
  await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: instance.id, to: "open" });
  const link = await issueNeoPublicAccessToken(db, {
    ...actor, scopeType: "programme", scopeRef: instance.id, capabilities: ["form.submit"], expiresAt, maxUses: 20,
  });
  return { key, instanceId: instance.id, token: link.token };
}
type Programme = Awaited<ReturnType<typeof openProgramme>>;

const roster = (team: string, size: number) => Array.from({ length: size }, (_, index) => ({
  player_name: `Player ${index}`, player_age: 22, player_identifier: `NEO-FB-${team}-${index}`,
}));
const answers = (team: string, players: ReturnType<typeof roster>) => ({
  team_details: { team_name: `Team ${team}`, manager_phone: "+2348014900002" }, players,
});

async function prepareTeam(programme: Programme, team: string, players: ReturnType<typeof roster>) {
  const scope = { workspaceId: actor.workspaceId, instanceId: programme.instanceId };
  const draft = await createPublicNeoFormDraft(db, {
    ...scope, pageKey: "registration", formKey: "team_registration", token: programme.token,
    operationKey: randomUUID(), secret: "synthetic-team-registration-session-key",
  });
  const form = { ...scope, submissionId: draft.submissionId, token: draft.formToken };
  const { revision } = await savePublicNeoFormDraft(db, { ...form, expectedRevision: 1, answers: answers(team, players) });
  return { ...form, expectedRevision: revision };
}

const players = (submissionId: string) => db.query<{ id: string; participant_index: number; status: string; identifier: string }>(
  `SELECT id, participant_index, status, answers_json::jsonb ->> 'player_identifier' AS identifier FROM neo_programme_submissions
   WHERE workspace_id = $1 AND parent_submission_id = $2 ORDER BY participant_index, created_at`, [actor.workspaceId, submissionId]);
const events = () => db.query<{ action: string; subject_id: string }>(
  "SELECT action, subject_id FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number", [actor.workspaceId]);
const verified = () => verifyNeoWorkspaceAuditChain(db, actor);

/** Passes every statement through the hook first. */
function watched(source: AppDatabase, hook: (sql: string, connection: AppDatabase) => void | Promise<void>): AppDatabase {
  return new Proxy(source, { get(target, property) {
    if (property === "query" || property === "queryOne" || property === "execute") {
      return async (sql: string, params?: unknown[]) => { await hook(sql, target); return await target[property](sql, params); };
    }
    if (property === "transaction") {
      return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction((tx) => action(watched(tx, hook)));
    }
    const value = Reflect.get(target, property) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("a team registration takes the same number of statements for every roster size", async () => {
  const programme = await openProgramme("statements");
  const counts: number[] = [];
  for (const size of [2, 18]) {
    const team = await prepareTeam(programme, `count${size}`, roster(`count${size}`, size));
    const before = (await events()).length;
    const statements: string[] = [];
    await submitPublicNeoFormDraft(watched(db, (sql) => { statements.push(sql); }), team);
    counts.push(statements.length);
    assert.equal(statements.filter((sql) => sql.includes("INSERT INTO neo_workspace_audit_events")).length, 1);
    const saved = await players(team.submissionId);
    assert.deepEqual(saved.map(({ participant_index, status, identifier }) => [participant_index, status, identifier]),
      roster(`count${size}`, size).map((player, index) => [index, "draft", player.player_identifier]));
    const added = (await events()).slice(before);
    assert.deepEqual(added.slice(0, size), saved.map(({ id }) => ({ action: "neo.programme_submission.created", subject_id: id })));
    assert.deepEqual(added.slice(size).map(({ action }) => action), ["neo.schedule.queued", "neo.programme_submission.transitioned"]);
  }
  assert.equal(counts[0], counts[1]);
  assert.ok(counts[1]! <= 40, `one registration took ${counts[1]} statements`);
  assert.equal((await verified()).valid, true);
});

test("an error or a lost connection at any point leaves no part of the team, and the team can submit again", async () => {
  const programme = await openProgramme("rollback");
  const team = await prepareTeam(programme, "rollback", roster("rollback", 18));
  const before = await verified();
  const untouched = async () => {
    assert.deepEqual(await players(team.submissionId), []);
    assert.deepEqual(await verified(), before);
    assert.deepEqual(await db.queryOne(
      `SELECT s.status, s.submitted_at, f.ready_to_submit, t.used_count FROM neo_programme_submissions s
       JOIN neo_form_drafts f ON f.submission_id = s.id JOIN neo_public_registration_starts r ON r.submission_id = s.id
       JOIN neo_public_access_tokens t ON t.id = r.form_grant_id WHERE s.id = $1`, [team.submissionId],
    ), { status: "draft", submitted_at: null, ready_to_submit: false, used_count: 0 });
  };
  await db.execute(`CREATE FUNCTION fail_player() RETURNS TRIGGER AS $$ BEGIN RAISE EXCEPTION 'injected player failure'; END; $$ LANGUAGE plpgsql`);
  for (const index of [0, 9, 17]) {
    await db.execute(`CREATE TRIGGER fail_player BEFORE INSERT ON neo_programme_submissions FOR EACH ROW WHEN (NEW.participant_index = ${index}) EXECUTE FUNCTION fail_player()`);
    await assert.rejects(submitPublicNeoFormDraft(db, team), /injected player failure/);
    await db.execute("DROP TRIGGER fail_player ON neo_programme_submissions");
    await untouched();
  }
  for (const late of ["INSERT INTO neo_workspace_audit_events", "INSERT INTO neo_scheduled_actions", "INSERT INTO neo_form_submission_receipts"]) {
    await assert.rejects(submitPublicNeoFormDraft(watched(db, (sql) => {
      if (sql.includes(late)) throw new Error("injected late failure");
    }), team), /injected late failure/);
    await untouched();
  }
  for (const point of ["INSERT INTO neo_programme_submissions", "INSERT INTO neo_workspace_audit_events"]) {
    let dropped = false;
    await assert.rejects(submitPublicNeoFormDraft(watched(db, async (sql, connection) => {
      if (dropped || !sql.includes(point)) return;
      dropped = true;
      const backend = await connection.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await peer.queryOne("SELECT pg_terminate_backend($1)", [backend!.pid]);
    }), team));
    assert.equal(dropped, true);
    await untouched();
  }
  assert.equal((await submitPublicNeoFormDraft(db, team)).status, "submitted");
  assert.equal((await players(team.submissionId)).length, 18);
});

test("duplicate players, a repeated submit, a full programme and a closed programme keep their answers", async () => {
  const programme = await openProgramme("refusals");
  const first = await prepareTeam(programme, "first", roster("first", 18));
  const receipt = await submitPublicNeoFormDraft(db, first);
  const after = await verified();
  assert.deepEqual(await submitPublicNeoFormDraft(peer, first), receipt);
  assert.deepEqual(await verified(), after);

  const inside = await prepareTeam(programme, "inside", roster("inside", 3).map((player) => ({ ...player, player_identifier: "NEO-FB-same" })));
  await assert.rejects(submitPublicNeoFormDraft(db, inside), { code: "invalid_input", message: "The roster contains duplicate participant identifiers." });
  const shared = await prepareTeam(programme, "shared", [...roster("shared", 4), roster("first", 18)[17]!]);
  await assert.rejects(submitPublicNeoFormDraft(db, shared), { code: "conflict", message: "A matching registration already exists." });

  const [left, right] = [await prepareTeam(programme, "left", roster("left", 18)), await prepareTeam(programme, "right", roster("right", 18))];
  const race = await Promise.allSettled([submitPublicNeoFormDraft(db, left), submitPublicNeoFormDraft(peer, right)]);
  assert.deepEqual(race.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  const lost = race.findIndex(({ status }) => status === "rejected");
  const refusal = (race[lost] as PromiseRejectedResult).reason as { code: string; message: string };
  assert.deepEqual([refusal.code, refusal.message], ["capacity_full", "Programme capacity is full."]);
  assert.deepEqual(await players([left, right][lost]!.submissionId), []);

  await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: programme.instanceId, to: "closed" });
  await assert.rejects(submitPublicNeoFormDraft(db, [left, right][lost]!), { code: "closed", message: "This programme is closed to form changes." });
  assert.equal((await verified()).valid, true);
});

test("a correction keeps the players that stay, adds the new ones and withdraws the rest", async () => {
  const programme = await openProgramme("corrections");
  const team = await prepareTeam(programme, "fix", roster("fix", 10));
  await submitPublicNeoFormDraft(db, team);
  const original = await players(team.submissionId);
  let revision = team.expectedRevision;
  const correct = async (next: ReturnType<typeof roster>) => {
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: team.submissionId, to: "changes_requested" });
    const { token } = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: team.submissionId, capabilities: ["form.submit"], expiresAt, maxUses: 1,
    });
    revision = (await savePublicNeoFormDraft(db, { ...team, token, expectedRevision: revision, answers: answers("fix", next) })).revision;
    const before = (await events()).length;
    await submitPublicNeoFormDraft(db, { ...team, token, expectedRevision: revision });
    return (await events()).slice(before).map(({ action, subject_id }) => [action.replace("neo.programme_submission.", ""), subject_id]);
  };
  const grown = await correct(roster("fix", 13));
  const larger = await players(team.submissionId);
  assert.deepEqual(larger.slice(0, 10).map(({ id }) => id), original.map(({ id }) => id));
  assert.deepEqual(larger.map(({ participant_index }) => participant_index), Array.from({ length: 13 }, (_, index) => index));
  assert.deepEqual(grown.slice(0, 13), larger.map(({ id }, index) => [index < 10 ? "updated" : "created", id]));

  const reduced = await correct(roster("other", 8));
  const smaller = await players(team.submissionId);
  assert.deepEqual(smaller.map(({ id, status }) => [id, status]), larger.map(({ id }, index) => [id, index < 8 ? "draft" : "withdrawn"]));
  assert.deepEqual(smaller.slice(0, 8).map(({ identifier }) => identifier), roster("other", 8).map((player) => player.player_identifier));
  assert.deepEqual(reduced.slice(0, 13), [
    ...larger.slice(8).map(({ id }) => ["transitioned", id]), ...larger.slice(0, 8).map(({ id }) => ["updated", id]),
  ]);
  assert.equal((await verified()).valid, true);
});

test("teams of two programmes and single audit writers at the same time leave one valid chain", async () => {
  const programmes = [await openProgramme("chain-a"), await openProgramme("chain-b")];
  const teams = [];
  for (const programme of programmes) for (const name of ["x", "y"]) {
    teams.push(await prepareTeam(programme, `${programme.key}-${name}`, roster(`${programme.key}-${name}`, 18)));
  }
  const before = await verified();
  const single = (source: AppDatabase, subjectId: string) => recordNeoWorkspaceAuditEvent(source, {
    workspaceId: actor.workspaceId, actor: { type: "system" }, action: "test.single", subjectType: "test", subjectId,
  });
  await Promise.all([
    ...teams.map((team, index) => submitPublicNeoFormDraft(index % 2 ? db : peer, team)),
    ...Array.from({ length: 12 }, (_, index) => single(index % 2 ? db : peer, `single-${index}`)),
  ]);
  const chain = await verified();
  assert.equal(chain.valid, true);
  // Each team adds 18 players, one scheduled notice and its own transition.
  assert.equal(chain.count, before.count + 4 * 20 + 12);
  const subjects = (await events()).slice(before.count).map(({ subject_id }) => subject_id);
  for (const team of teams) {
    const ids = (await players(team.submissionId)).map(({ id }) => id);
    const start = subjects.indexOf(ids[0]!);
    assert.deepEqual(subjects.slice(start, start + 18), ids);
    assert.equal(subjects[start + 19], team.submissionId);
  }
});

test("an audit batch keeps the order of nested writers and leaves other workspaces and failures alone", async () => {
  const other = await createNeoWorkspace(db, { actorUserId: actor.actorUserId, name: "Other workspace", environment: "test" });
  const record = (workspaceId: string, subjectId: string) => recordNeoWorkspaceAuditEvent(db, {
    workspaceId, actor: { type: "system" }, action: "test.batch", subjectType: "test", subjectId, metadata: { label: `a "quoted" \\ {value}, ${subjectId}` },
  });
  const before = await verified();
  const recorded = await withNeoWorkspaceAuditBatch(db, actor.workspaceId, async (tx) => {
    const first = await record(actor.workspaceId, "one");
    await record(other.id, "elsewhere");
    const inner = await withNeoWorkspaceAuditBatch(tx, actor.workspaceId, async () => await record(actor.workspaceId, "two"));
    return [first, inner, ...await Promise.all([record(actor.workspaceId, "three"), record(actor.workspaceId, "four")])];
  });
  assert.deepEqual(recorded.map(({ sequenceNumber, subjectId }) => [sequenceNumber, subjectId]),
    ["one", "two", "three", "four"].map((subject, index) => [before.count + index + 1, subject]));
  assert.equal(recorded[0]!.previousDigest, before.lastDigest);
  assert.deepEqual(await verified(), { valid: true, count: before.count + 4, lastDigest: recorded[3]!.digestSha256 });
  assert.deepEqual(await db.query("SELECT subject_id FROM neo_workspace_audit_events WHERE workspace_id = $1 AND action = 'test.batch'", [other.id]),
    [{ subject_id: "elsewhere" }]);
  await assert.rejects(withNeoWorkspaceAuditBatch(db, actor.workspaceId, async () => {
    await record(actor.workspaceId, "lost");
    throw new Error("stop");
  }), /stop/);
  await assert.rejects(withNeoWorkspaceAuditBatch(db, "missing-workspace", async () => await record("missing-workspace", "none")),
    (error: unknown) => error instanceof NeoWorkspaceAuditError && error.code === "not_found");
  assert.equal((await verified()).count, before.count + 4);
});

test("an audit batch never reports an event it did not save, and a caught failure keeps the events of the rows that stay", async () => {
  const record = (subjectId: string) => recordNeoWorkspaceAuditEvent(db, {
    workspaceId: actor.workspaceId, actor: { type: "system" }, action: "test.guard", subjectType: "test", subjectId,
  });
  const before = await verified();
  let late: Promise<unknown> | undefined;
  await withNeoWorkspaceAuditBatch(db, actor.workspaceId, async () => {
    late = record("late");
    late.catch(() => undefined);
  });
  await assert.rejects(late!);
  assert.deepEqual(await verified(), before);

  await db.transaction(async (tx) => {
    await assert.rejects(withNeoWorkspaceAuditBatch(tx, actor.workspaceId, async () => {
      await record("kept");
      throw new Error("stop");
    }), /stop/);
  });
  const { valid, count } = await verified();
  assert.deepEqual([valid, count], [true, before.count + 1]);
  assert.equal((await events()).at(-1)!.subject_id, "kept");
});
