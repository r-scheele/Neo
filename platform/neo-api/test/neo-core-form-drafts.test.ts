import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createNeoFormDraft, recoverNeoFormDraft, saveNeoFormDraft, savePublicNeoFormDraft, submitNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { createProgrammeInstance, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";

test("a submission token recovers the bound version and draft revision after reconnect", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let reconnected: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014400002", name: "Tournament Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Tournament Registration", environment: "test" });
    const manager = { actorUserId: owner.id, workspaceId: workspace.id };
    const registrationClosesAt = "2096-06-01T12:00:00.000Z";
    const draftDefinition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    draftDefinition.capacity.registrationClosesAt = registrationClosesAt;
    draftDefinition.forms[0]!.duplicateFields = ["team_name"];
    draftDefinition.records[0]!.fields.push(
      { key: "signature", label: "Manager signature", type: "file_upload", required: false, uploadCapture: "signature", allowedMimeTypes: ["image/png"] },
      { key: "local_players", label: "Local players", type: "number", required: false },
      { key: "guest_players", label: "Guest players", type: "number", required: false },
      { key: "squad_total", label: "Squad total", type: "number", required: true, calculateSumOf: ["local_players", "guest_players"] },
    );
    draftDefinition.forms[0]!.sections[0]!.fields.push("signature", "local_players", "guest_players", "squad_total");
    const reviewer = () => ({ reviewers: [{ roleKey: "reviewer" }], requiredApprovals: 1 });
    draftDefinition.workflow.approvals = [{ recordKey: "team", steps: [
      { ...reviewer(), key: "team_check", label: "Team check" },
      { ...reviewer(), key: "roster_check", label: "Roster check", when: { field: "squad_total", op: "gte", value: 18 } },
    ] }];
    const definition = await createNeoApplicationDraft(db, {
      ...manager, key: "tournament", name: "Tournament", definition: draftDefinition,
    });
    const preview = await previewNeoApplicationDefinition(db, { ...manager, definitionId: definition.id });
    const published = await publishNeoApplicationDefinition(db, {
      ...manager, definitionId: definition.id, expectedDigest: preview.digestSha256,
    });
    const instance = await createProgrammeInstance(db, {
      ...manager, definitionId: definition.id, key: "tournament", name: "Tournament",
    });
    assert.equal(instance.closesAt, registrationClosesAt);
    await transitionProgrammeInstanceStatus(db, { ...manager, instanceId: instance.id, to: "open" });
    const programme = { workspaceId: workspace.id, instanceId: instance.id };
    const draft = await createNeoFormDraft(db, owner.id, { ...programme, formKey: "team_registration" });
    assert.equal(draft.versionId, published.version.id);
    assert.equal(draft.revision, 1);

    const ref = { ...programme, submissionId: draft.submissionId };
    const answers = {
      team_details: { team_name: "Abuja Stars", manager_phone: "+2348014400003", local_players: 14, guest_players: 4 },
      players: [{ player_name: "Tomi Ade", player_age: 19, player_identifier: "NEO-FB-01234" }],
    };
    const save = { ...ref, expectedRevision: 1, answers };
    assert.equal((await saveNeoFormDraft(db, owner.id, save)).revision, 2);
    await assert.rejects(saveNeoFormDraft(db, owner.id, save), { code: "conflict" });

    const tokenInput = { ...manager, capabilities: ["form.submit"] as const, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const programmeToken = await issueNeoPublicAccessToken(db, { ...tokenInput, scopeType: "programme", scopeRef: instance.id });
    const draftToken = await issueNeoPublicAccessToken(db, { ...tokenInput, scopeType: "submission", scopeRef: draft.submissionId, maxUses: 1 });
    reconnected = openDatabase(testPostgresDatabaseUrl(), { schema });
    await reconnected.query("SELECT 1");
    await assert.rejects(recoverNeoFormDraft(reconnected, { ...ref, token: programmeToken.token }), { code: "invalid_token" });
    await assert.rejects(recoverNeoFormDraft(reconnected, { ...ref, submissionId: "foreign-submission", token: draftToken.token }), { code: "invalid_token" });
    await assert.rejects(recoverNeoFormDraft(reconnected, { ...ref, workspaceId: "other-workspace", token: draftToken.token }), { code: "invalid_token" });

    const recovered = await recoverNeoFormDraft(reconnected, { ...ref, token: draftToken.token });
    assert.deepEqual(recovered.answers, { team_details: answers.team_details, players: answers.players.map((player) => ({ ...player })) });
    assert.equal(recovered.versionId, published.version.id);
    assert.equal(recovered.revision, 2);
    assert.equal((await recoverNeoFormDraft(reconnected, { ...ref, token: draftToken.token })).revision, 2);
    await assert.rejects(savePublicNeoFormDraft(reconnected, { ...save, expectedRevision: 2, token: programmeToken.token }), { code: "invalid_token" });
    assert.equal((await savePublicNeoFormDraft(reconnected, { ...save, expectedRevision: 2, token: draftToken.token })).revision, 3);
    assert.equal((await recoverNeoFormDraft(reconnected, { ...ref, token: draftToken.token })).revision, 3);
    await revokeNeoPublicAccessToken(db, { ...manager, tokenId: draftToken.record.id });
    await assert.rejects(recoverNeoFormDraft(reconnected, { ...ref, token: draftToken.token }), { code: "invalid_token" });

    await assert.rejects(transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: draft.submissionId, to: "submitted" }), { code: "invalid_transition" });
    await assert.rejects(submitNeoFormDraft(db, owner.id, { ...ref, expectedRevision: 3 }), { path: "players" });
    const duplicateRoster = Array.from({ length: 18 }, () => answers.players[0]!);
    await saveNeoFormDraft(db, owner.id, { ...ref, expectedRevision: 3, answers: { ...answers, players: duplicateRoster } });
    await assert.rejects(submitNeoFormDraft(db, owner.id, { ...ref, expectedRevision: 4 }), /duplicate participant identifiers/);

    const completeRoster = Array.from({ length: 18 }, (_, index) => ({
      ...answers.players[0]!, player_identifier: `NEO-FB-${10000 + index}`,
    }));
    const ready = { ...answers, team_details: { ...answers.team_details, signature: "upload-123" }, players: completeRoster };
    const uploadLookup = async (_db: AppDatabase, scope: typeof ref) => {
      assert.deepEqual(scope, ref);
      return new Map([["upload-123", { name: "signature.png", mimeType: "image/png", sizeBytes: 300 }]]);
    };
    await assert.rejects(saveNeoFormDraft(db, owner.id, { ...ref, expectedRevision: 4, answers: ready }), { path: "team_details.signature" });
    await saveNeoFormDraft(db, owner.id, { ...ref, expectedRevision: 4, answers: ready }, uploadLookup);
    const submission = { ...ref, expectedRevision: 5 };
    await assert.rejects(submitPublicNeoFormDraft(db, { ...submission, token: programmeToken.token }), { code: "invalid_token" });
    await assert.rejects(submitPublicNeoFormDraft(db, { ...submission, token: draftToken.token }), { code: "invalid_token" });
    const submissionToken = await issueNeoPublicAccessToken(db, {
      ...tokenInput, scopeType: "submission", scopeRef: draft.submissionId, maxUses: 1,
    });
    const expiredToken = await issueNeoPublicAccessToken(db, {
      ...tokenInput, scopeType: "submission", scopeRef: draft.submissionId,
      now: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await assert.rejects(submitPublicNeoFormDraft(db, { ...submission, token: expiredToken.token }), { code: "invalid_token" });
    await assert.rejects(submitPublicNeoFormDraft(db, { ...submission, token: submissionToken.token }), { path: "team_details.signature" });
    const submitted = await Promise.all([db, reconnected].map((connection) =>
      submitPublicNeoFormDraft(connection, { ...submission, token: submissionToken.token }, uploadLookup)));
    assert.deepEqual(submitted.map((record) => [record.submissionId, record.status]), [[draft.submissionId, "submitted"], [draft.submissionId, "submitted"]]);
    assert.equal(submitted[0]?.submittedAt, submitted[1]?.submittedAt);
    const useCount = () => db.queryOne<{ used_count: number }>(
      "SELECT used_count FROM neo_public_access_tokens WHERE workspace_id = $1 AND id = $2",
      [workspace.id, submissionToken.record.id],
    );
    assert.deepEqual(await useCount(), { used_count: 1 });
    await assert.rejects(submitPublicNeoFormDraft(db, {
      ...submission, expectedRevision: 6, token: submissionToken.token,
    }), { code: "invalid_token" });
    const transitionAudits = await db.query<{ actor_type: string; actor_user_id: string | null }>(
      "SELECT actor_type, actor_user_id FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2 AND action = 'neo.programme_submission.transitioned'",
      [workspace.id, draft.submissionId],
    );
    assert.deepEqual(transitionAudits, [{ actor_type: "public_token", actor_user_id: null }]);
    const approval = await db.queryOne<{ count: number; steps: string[]; input_total: string }>(
      `SELECT COUNT(*) OVER () AS count, step_keys AS steps, answers_json::jsonb ->> 'squad_total' AS input_total
       FROM neo_workflow_runs WHERE workspace_id = $1 AND submission_id = $2`,
      [workspace.id, draft.submissionId],
    );
    assert.deepEqual(approval, { count: 1, steps: ["team_check", "roster_check"], input_total: "18" });
    const participants = await db.query<{ id: string; answers_json: string; created_by_user_id: string | null; created_by_actor_type: string }>(
      "SELECT id, answers_json, created_by_user_id, created_by_actor_type FROM neo_programme_submissions WHERE workspace_id = $1 AND parent_submission_id = $2 ORDER BY participant_index",
      [workspace.id, draft.submissionId],
    );
    assert.deepEqual(participants.map((player) => JSON.parse(player.answers_json).player_identifier), completeRoster.map((player) => player.player_identifier));
    assert.ok(participants.every((row) => row.created_by_actor_type === "public_token" && row.created_by_user_id === null));
    await assert.rejects(transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: participants[0]!.id, to: "withdrawn" }), { code: "invalid_transition" });

    const repeatedTeam = await createNeoFormDraft(db, owner.id, { ...programme, formKey: "team_registration" });
    const repeatedRef = { ...programme, submissionId: repeatedTeam.submissionId };
    await saveNeoFormDraft(db, owner.id, {
      ...repeatedRef, expectedRevision: 1,
      answers: { ...answers, team_details: { ...answers.team_details, team_name: "ABUJA STARS" }, players: completeRoster },
    });
    await assert.rejects(submitNeoFormDraft(db, owner.id, { ...repeatedRef, expectedRevision: 2 }), { code: "conflict" });
    const duplicate = await db.queryOne<{ ready_to_submit: boolean; duplicate_key: string | null }>(
      "SELECT ready_to_submit, duplicate_key FROM neo_form_drafts WHERE workspace_id = $1 AND submission_id = $2",
      [workspace.id, repeatedRef.submissionId],
    );
    assert.deepEqual(duplicate, { ready_to_submit: false, duplicate_key: null });

    // Existing forms keep their own duplicate policy, including reuse across rosters.
    await saveNeoFormDraft(db, owner.id, {
      ...repeatedRef, expectedRevision: 2,
      answers: { ...answers, team_details: { ...answers.team_details, team_name: "Kano Stars" }, players: completeRoster },
    });
    assert.equal((await submitNeoFormDraft(db, owner.id, { ...repeatedRef, expectedRevision: 3 })).status, "submitted");

    await transitionProgrammeInstanceStatus(db, { ...manager, instanceId: instance.id, to: "closed" });
    assert.deepEqual(await submitPublicNeoFormDraft(reconnected, { ...submission, token: submissionToken.token }), submitted[0]);
    assert.deepEqual(await useCount(), { used_count: 1 });
    await revokeNeoPublicAccessToken(db, { ...manager, tokenId: submissionToken.record.id });
    await assert.rejects(submitPublicNeoFormDraft(db, { ...submission, token: submissionToken.token }), { code: "invalid_token" });
    await assert.rejects(saveNeoFormDraft(db, owner.id, { ...save, expectedRevision: 2 }), { code: "closed" });
    await assert.rejects(savePublicNeoFormDraft(db, { ...save, token: draftToken.token }), { code: "invalid_token" });
  } finally {
    await reconnected?.close();
    await db.close();
  }
});
