import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { openNeoDocumentRequest, reviewNeoDocument, sealNeoDocumentPolicy, uploadPublicNeoDocument } from "../src/neo-core/document-collection";
import { downloadNeoDocument, generateNeoDocument } from "../src/neo-core/documents";
import { createNeoFormDraft, saveNeoFormDraft, submitNeoFormDraft } from "../src/neo-core/form-drafts";
import {
  createNeoProgrammeSandboxPaystackProvider, exportNeoProgrammePaymentSummary, getNeoProgrammePaymentPlan,
  receiveNeoProgrammePaymentWebhook, reserveNeoProgrammePayment,
} from "../src/neo-core/programme-payment-intents";
import {
  closeNeoProgrammeFromScheduledAction, createProgrammeInstance, getProgrammeCapacitySummary, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus,
} from "../src/neo-core/programme-runtime";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { createUploadStorageFromEnv } from "../src/shared/uploads";
import { syntheticPdf } from "./neo-core-public-document-fixture";
import { programmeSandboxSecret, signedProgrammeCapture } from "./neo-core-public-payment-fixture";

const portrait = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1wAAAAASUVORK5CYII=", "base64");

test("academy enrolment, verified tuition, reminders and student ID survive process restart alongside football", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = "test_academy_" + randomUUID().replaceAll("-", "");
  const storageDirectory = await mkdtemp(join(tmpdir(), "neo-academy-"));
  const db = openDatabase(url, { schema, dropSchemaOnClose: false });
  const storage = createUploadStorageFromEnv(readEnv({
    APP_ENV: "test", DATABASE_URL: url, PRIVATE_UPLOAD_DIR: storageDirectory, MOCK_UPLOAD_PROVIDER: "true",
  }));
  let closed = false;
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014700154", name: "Admissions Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Training Academy", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const { workspaceId, actorUserId } = actor;
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    const record = definition.records[0]!;
    const form = definition.forms[0]!;
    const documentFields = ["school_letter", "photograph"];
    record.fields.push(
      { key: "school_letter", label: "Qualification evidence", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"] },
      { key: "photograph", label: "Photograph", type: "file_upload", required: true, allowedMimeTypes: ["image/png"] },
      { key: "qualification", label: "Highest qualification", type: "text", required: true },
      { key: "learning_schedule", label: "Preferred schedule", type: "select", required: true,
        options: [{ value: "weekday", label: "Weekdays" }, { value: "weekend", label: "Weekends" }] },
    );
    form.sections[0]!.fields.push(...documentFields, "qualification", "learning_schedule");
    definition.workflow.approvals = [{
      recordKey: record.key, requiredReviewedDocumentFields: documentFields, requiresVerifiedPayment: true,
      steps: [{ key: "admissions_review", label: "Admissions review", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 }],
    }];
    const academy = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Three-month coding bootcamp", definition });
    const academyRef = { ...actor, definitionId: academy.id };
    const academyPreview = await previewNeoApplicationDefinition(db, academyRef);
    const published = await publishNeoApplicationDefinition(db, { ...academyRef, expectedDigest: academyPreview.digestSha256 });
    await sealNeoDocumentPolicy(db, { ...actor, versionId: published.version.id, rules: documentFields.map((fieldKey) =>
      ({ recordKey: record.key, fieldKey, validityDays: 90, retentionDays: 120 })) });
    const intake = await createProgrammeInstance(db, { ...academyRef, key: "intake", name: "Intake" });
    const instanceId = intake.id;
    const programme = { ...actor, instanceId };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const football = await createNeoApplicationDraft(db, {
      ...actor, key: "league", name: "League", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const application = { ...actor, definitionId: football.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const league = await createProgrammeInstance(db, { ...application, key: "season", name: "Season", closesAt: "2096-06-01T12:00:00.000Z" });

    const draft = await createNeoFormDraft(db, actorUserId, { workspaceId, instanceId, formKey: "student_registration" });
    const { submissionId } = draft;
    const ref = { workspaceId, instanceId, submissionId };
    const student = {
      student_name: "Reni Ade", guardian_phone: "+2348015400001", qualification: "Secondary school", learning_schedule: "weekend",
    };
    const save = (expectedRevision: number, choice: string, documents = {}) => saveNeoFormDraft(db, actorUserId, {
      ...ref, expectedRevision, answers: { student_details: {
        ...student, programme: choice, ...documents,
      } },
    });
    await assert.rejects(save(draft.revision, "striker"), { name: "NeoFormValidationError" });
    const incomplete = await save(draft.revision, "senior");
    const submit = (expectedRevision: number) => submitNeoFormDraft(db, actorUserId, { ...ref, expectedRevision });
    await assert.rejects(submit(incomplete.revision), { name: "NeoFormValidationError" });
    const { requestId, checklist } = await openNeoDocumentRequest(db, actorUserId, ref);
    assert.deepEqual(checklist.filter(({ required, status }) => required && status === "missing").map(({ fieldKey }) => fieldKey).sort(),
      [...documentFields].sort());
    const grant = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "document_request", scopeRef: requestId, capabilities: ["document.upload"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const upload = (fieldKey: string, fileName: string, contentType: string, data: Buffer) =>
      uploadPublicNeoDocument(db, {
        ...ref, requestId, token: grant.token, fieldKey, operationKey: fieldKey, file: { fileName, contentType, data },
      }, { storage, inspect: async () => "accepted" });
    const letter = await upload("school_letter", "letter.pdf", "application/pdf", syntheticPdf);
    const photo = await upload("photograph", "portrait.png", "image/png", portrait);
    const saved = await save(incomplete.revision, "senior", { school_letter: letter.documentId, photograph: photo.documentId });
    const submitted = await submit(saved.revision);
    assert.equal(submitted.status, "submitted");
    const identifier = submitted.answers.student_identifier;
    assert.equal(identifier, "NEO-ACAD-000001");
    assert.equal((await submit(saved.revision)).answers.student_identifier, identifier);
    const decisionActor = { userId: actorUserId, sessionId: "academy-admissions-test" };
    const engine = createNeoWorkflowEngine(db);
    const queue = await engine.listReviewQueue(decisionActor, { workspaceId, instanceId, limit: 10 });
    assert.equal(queue.length, 1);
    assert.equal(queue[0]!.submissionId, submissionId);
    const task = { workspaceId, taskId: queue[0]!.taskId };
    const approve = async () => {
      const preview = await engine.previewDecision(decisionActor, { ...task, decision: "approve" });
      return await engine.confirmDecision(decisionActor, { ...task, confirmationId: preview.id, token: preview.token });
    };
    await assert.rejects(approve(), /Complete verified payment/);

    const identity = { ...programme, submissionId };
    const plan = await getNeoProgrammePaymentPlan(db, identity);
    assert.deepEqual(plan.slots.map(slot => [slot.instalmentKey, slot.outstandingMinorUnits]), [
      ["first", 5_000_000], ["second", 5_000_000], ["third", 5_000_000],
    ]);
    assert.deepEqual(plan.slots.map(slot => (Date.parse(slot.dueAt!) - Date.parse(submitted.submittedAt!)) / 86_400_000), [0, 30, 60]);
    const capacity = await getProgrammeCapacitySummary(db, programme);
    const maximum = capacity.effectiveMaxApplications * plan.slots.reduce((total, slot) => total + slot.amountMinorUnits, 0);
    assert.equal(maximum, 3_000_000_000);
    const provider = createNeoProgrammeSandboxPaystackProvider(programmeSandboxSecret);
    const reminders: string[] = [];
    const handlers = {
      inbox: () => undefined, outbox: () => undefined,
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async (_tx, action) => {
          assert.equal(action.submissionId, submissionId);
          assert.equal(action.ruleKey, "instalment_reminder");
          reminders.push(action.actionId);
        },
      }),
    };
    const runReminder = async (now: string) => {
      assert.equal((await runDurableWorkerOnce(db, handlers, { now })).outbox?.status, "completed");
    };
    const reminderAt = (slot: typeof plan.slots[number]) => new Date(Date.parse(slot.dueAt!) - 3 * 86_400_000).toISOString();
    const scheduled = await db.query<{ id: string; instalment_key: string; due_at: string }>(
      "SELECT id, instalment_key, due_at FROM neo_scheduled_actions WHERE submission_id = $1 AND rule_key = 'instalment_reminder' ORDER BY due_at",
      [submissionId],
    );
    assert.deepEqual(scheduled.map(({ instalment_key, due_at }) => ({ instalment_key, due_at })), plan.slots.map(slot => ({ instalment_key: slot.instalmentKey, due_at: reminderAt(slot) })));
    for (const [index, slot] of plan.slots.entries()) {
      assert.ok(slot.instalmentKey);
      const intent = await reserveNeoProgrammePayment(db, {
        ...identity, provider: "paystack", ruleKey: "tuition", instalmentKey: slot.instalmentKey, operationKey: "pay-" + index,
      });
      const { body, signature } = signedProgrammeCapture({
        id: intent.id, provider_reference: intent.providerReference, amount_minor_units: intent.amountMinorUnits, currency: intent.currency,
      }, 15401 + index);
      const receive = (rawBody: string) => receiveNeoProgrammePaymentWebhook(db, provider, { rawBody, signature }, new Date());
      await assert.rejects(receive(body + " "), { code: "invalid_signature" });
      const report = async () => (await exportNeoProgrammePaymentSummary(db, programme)).rows[0]!;
      assert.equal((await report()).verifiedMinorUnits, index * 5_000_000);
      assert.equal((await receive(body)).disposition, "allocated");
      assert.equal((await receive(body)).duplicate, true);
      assert.equal((await report()).outstandingMinorUnits, (2 - index) * 5_000_000);
      if (index === 0) {
        await runReminder(new Date().toISOString());
        assert.deepEqual(reminders, []);
        await runReminder(reminderAt(plan.slots[1]!));
        assert.deepEqual(reminders, [scheduled[1]!.id]);
      }
    }
    await assert.rejects(approve(), /Accept the current submitted documents/);
    for (const { documentId } of [letter, photo]) {
      assert.equal((await reviewNeoDocument(db, actorUserId, {
        ...ref, requestId, documentId, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted",
      })).status, "accepted");
    }
    await approve();
    const command = { source: { instanceId, submissionId, kind: "student_id" as const }, operationKey: "student-card" };
    const card = await generateNeoDocument(db, actor, command);
    const season = { ...actor, instanceId: league.id };
    await transitionProgrammeInstanceStatus(db, { ...season, to: "open" });
    const team = await createNeoFormDraft(db, actorUserId, { workspaceId, instanceId: league.id, formKey: "team_registration" });
    const teamRef = { workspaceId, instanceId: league.id, submissionId: team.submissionId };
    const roster = await saveNeoFormDraft(db, actorUserId, { ...teamRef, expectedRevision: team.revision, answers: {
      team_details: { team_name: "Abuja Stars", manager_phone: "+2348015400003" },
      players: Array.from({ length: 18 }, (_, index) => ({
        player_name: "Ade " + index, player_age: 19, player_identifier: "NEO-FB-" + (10000 + index),
      })),
    } });
    await submitNeoFormDraft(db, actorUserId, { ...teamRef, expectedRevision: roster.revision });
    assert.deepEqual((await exportNeoProgrammePaymentSummary(db, season)).rows.map(row => row.submissionId), [team.submissionId]);
    await assert.rejects(getNeoProgrammePaymentPlan(db, { ...season, submissionId }), { code: "not_found" });
    await assert.rejects(getNeoProgrammePaymentPlan(db, { ...programme, submissionId: team.submissionId }), { code: "not_found" });
    const outsider = await createUser(db, { phoneNumber: "+2348015400002", name: "Other registrar", roles: ["merchant_owner"] });
    const phone = "+2348015400004";
    const reviewer = await createUser(db, { phoneNumber: phone, name: "League reviewer", roles: ["buyer"] });
    const role = await createNeoWorkspaceRole(db, {
      ...actor, key: "league_reviewer", name: "League reviewer",
      permissions: ["workspace.read", "programme.read", "submission.read", "document.read", "payment.read"],
    });
    const invite = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: phone, roleKey: role.key,
      scopes: [{ type: "application", ref: football.id }], expiresAt: new Date(Date.now() + 120_000).toISOString() });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invite.token });
    assert.equal((await exportNeoProgrammePaymentSummary(db, { ...season, actorUserId: reviewer.id })).rows.length, 1);
    await assert.rejects(exportNeoProgrammePaymentSummary(db, { ...programme, actorUserId: reviewer.id }), { code: "forbidden" });
    await assert.rejects(downloadNeoDocument(db, { workspaceId, versionId: card.versionId, actorUserId: reviewer.id }), { code: "forbidden" });
    await db.close();
    closed = true;
    await promisify(execFile)(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./neo-core-academy-recovery.ts", import.meta.url)), JSON.stringify({
      schema, programme, submissionId, card, identifier, reminderId: scheduled[2]!.id, outsiderId: outsider.id, now: reminderAt(plan.slots[2]!),
      storageDirectory, requestId, letterId: letter.documentId,
    })], { timeout: 30_000 });
  } finally {
    if (!closed) await db.close();
    await openDatabase(url, { schema, dropSchemaOnClose: true }).close();
    await rm(storageDirectory, { recursive: true, force: true });
  }
});

test("published numbering shares a sequence across concurrent intakes and reserves rejected and corrected IDs", async () => {
  const schema = "test_numbering_" + randomUUID().replaceAll("-", "");
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const concurrent = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    peer = concurrent;
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.identity.type = "programme";
    const field = definition.records[0]!.fields.find(item => item.type === "identifier")!;
    field.identifierPrefix = "REG-";
    field.identifierPadding = 3;
    for (const phoneNumber of ["+2348015400005", "+2348015400006"]) {
      const owner = await createUser(db, { phoneNumber, name: "Admissions lead", roles: ["merchant_owner"] });
      const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Academy", environment: "test" });
      const actor = { workspaceId: workspace.id, actorUserId: owner.id };
      const draft = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Academy", definition });
      const application = { ...actor, definitionId: draft.id };
      const preview = await previewNeoApplicationDefinition(db, application);
      await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
      const instance = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake" });
      const next = await createProgrammeInstance(db, { ...application, key: "next-intake", name: "Next intake" });
      await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: instance.id, to: "open" });
      await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: next.id, to: "open" });
      const details = { guardian_phone: phoneNumber, programme: "senior" };
      const prepare = async (connection: AppDatabase, instanceId: string, name: string) => {
        const scope = { workspaceId: workspace.id, instanceId };
        const form = await createNeoFormDraft(connection, owner.id, { ...scope, formKey: "student_registration" });
        const ref = { ...scope, submissionId: form.submissionId };
        const saved = await saveNeoFormDraft(connection, owner.id, { ...ref, expectedRevision: form.revision,
          answers: { student_details: { student_name: name, ...details } } });
        return async () => {
          const row = await submitNeoFormDraft(connection, owner.id, { ...ref, expectedRevision: saved.revision });
          return { ref, revision: saved.revision, identifier: row.answers.student_identifier };
        };
      };
      const legacy = await (await prepare(db, instance.id, "Tomi Ade"))();
      assert.equal(legacy.identifier, "REG-001");
      const rejected = { ...actor, submissionId: legacy.ref.submissionId };
      await transitionProgrammeSubmissionStatus(db, { ...rejected, to: "under_review" });
      await transitionProgrammeSubmissionStatus(db, { ...rejected, to: "rejected" });
      // Migration 128 can leave this anchor unknown while submitted_at remains set.
      await db.execute("UPDATE neo_programme_submissions SET first_submitted_at = NULL WHERE workspace_id = $1 AND id = $2",
        [workspace.id, legacy.ref.submissionId]);
      const submitFirst = await prepare(db, instance.id, "Nora David");
      const submitNext = await prepare(concurrent, next.id, "Osas Alex");
      const registrations = await Promise.all([submitFirst(), submitNext()]);
      assert.deepEqual(registrations.map(({ identifier }) => identifier).sort(), ["REG-002", "REG-003"]);

      const corrected = registrations.find(({ identifier }) => identifier === "REG-002")!;
      const decision = { ...actor, submissionId: corrected.ref.submissionId };
      await transitionProgrammeSubmissionStatus(db, { ...decision, to: "changes_requested" });
      const saveCorrection = (identifier?: string) => saveNeoFormDraft(db, owner.id, {
        ...corrected.ref, expectedRevision: corrected.revision,
        answers: { student_details: { ...details, student_name: "Updated name", ...(identifier && { student_identifier: identifier }) } },
      });
      for (const replacement of ["REG-003", "REG-090"]) {
        await assert.rejects(saveCorrection(replacement), /An issued identifier cannot be changed/);
      }
      const saved = await saveCorrection();
      assert.deepEqual({ ...saved.answers.student_details }, { ...details, student_name: "Updated name", student_identifier: "REG-002" });
      assert.equal((await (await prepare(concurrent, next.id, "Mara Ade"))()).identifier, "REG-004");
      const resubmitted = await submitNeoFormDraft(db, owner.id, { ...corrected.ref, expectedRevision: saved.revision });
      assert.equal(resubmitted.answers.student_identifier, "REG-002");
      await transitionProgrammeSubmissionStatus(db, { ...decision, to: "approved" });
      const card = await generateNeoDocument(db, actor, {
        source: { instanceId: corrected.ref.instanceId, submissionId: corrected.ref.submissionId, kind: "student_id" },
        operationKey: "identity-card",
      });
      assert.match((await downloadNeoDocument(db, { ...actor, versionId: card.versionId })).body, /Updated name.*REG-002/s);
    }
  } finally {
    await peer?.close();
    await db.close();
  }
});
