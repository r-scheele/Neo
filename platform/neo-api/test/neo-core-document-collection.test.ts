import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, createNeoCampaignMockAdapter,
  inviteNeoMessageRecipient, listNeoInAppMessages, receiveNeoMessageDeliveryEvent, setNeoMessagePreference,
} from "../src/neo-core/application-messaging";
import {
  checkLegacyNeoDocumentStorage, exportNeoDocumentChecklist, getEligibleNeoDocumentReminder, getNeoDocumentChecklist, getPublicNeoDocumentChecklist,
  handoffNeoDocumentReminder, listDueNeoDocumentReminders, listNeoDocumentsForReview, lookupNeoFormDocuments,
  openNeoDocumentRequest, purgeExpiredNeoDocuments, readNeoDocumentForReviewer, readPublicNeoDocument, requestLegacyNeoDocumentCopies, rescanLegacyNeoDocuments, reviewNeoDocument,
  sealNeoDocumentPolicy, uploadPublicNeoDocument,
} from "../src/neo-core/document-collection";
import { createNeoFormDraft, saveNeoFormDraft, savePublicNeoFormDraft, submitNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import {
  createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus, updateProgrammeSubmissionDraft,
} from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { UploadStorageTimeoutError, type UploadStorage } from "../src/shared/uploads";
import { seedPublicDocumentRegistration, syntheticPdf } from "./neo-core-public-document-fixture";

test("football applicants see configured document states and receive one replacement reminder per enabled channel", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348014800101", name: "Competition Organiser", roles: ["merchant_owner"] });
  const applicant = await createUser(db, { phoneNumber: "+2348014800102", name: "Team Manager", roles: ["buyer"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Football Office", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: owner.id };
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.records[0]!.fields.push({
    key: "club_letter", label: "Club letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
  });
  definition.forms[0]!.sections[0]!.fields.push("club_letter");
  const draft = await createNeoApplicationDraft(db, { ...actor, key: "football", name: "Football Competition", definition });
  const application = { ...actor, definitionId: draft.id };
  const preview = await previewNeoApplicationDefinition(db, application);
  const { version } = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
  await sealNeoDocumentPolicy(db, { ...actor, versionId: version.id, rules: [
    { recordKey: "team", fieldKey: "club_letter", validityDays: 60, retentionDays: 90 },
  ] });
  const instance = await createProgrammeInstance(db, {
    ...application, key: "spring", name: "Spring Football Cup", closesAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const programme = { ...actor, instanceId: instance.id };
  await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
  const join = await issueNeoPublicAccessToken(db, {
    ...actor, scopeType: "programme", scopeRef: instance.id, capabilities: ["form.submit", "document.upload"],
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  });

  const blobs = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async get(key) {
      const bytes = blobs.get(key);
      if (!bytes) throw Object.assign(new Error("Missing test document."), { code: "ENOENT" });
      return bytes;
    },
    async put(key, file) { blobs.set(key, file.data); },
    async remove(key) { blobs.delete(key); },
  };
  const env = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1", AUTH_SESSION_SECRET: "synthetic-football-registration-key",
    MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
    MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
  } as const;
  const portal = createAppServer({ db, env: { ...env, PROCESS_ROLE: "web" }, uploadStorage: storage, inspectNeoDocument: async () => "accepted" });
  portal.listen(0, "127.0.0.1");
  await once(portal, "listening");
  t.after(() => new Promise<void>((resolve, reject) => portal.close((error) => error ? reject(error) : resolve())));
  const address = portal.address();
  assert.ok(address && typeof address !== "string");
  const request = (path: string, cookie = "", body?: FormData | URLSearchParams) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: body ? "POST" : "GET", redirect: "manual", headers: { connection: "close", ...(cookie && { cookie }) }, body,
    });
  const hidden = (html: string, name: string) =>
    html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(`Missing form field ${name}`);
  const redirect = (response: Response) => {
    assert.equal(response.status, 303);
    const path = response.headers.get("location");
    assert.ok(path);
    return path;
  };
  const cookie = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? assert.fail("Missing registration cookie");
  const entry = await request(`/register/${workspace.id}/${instance.id}/join?${new URLSearchParams({
    token: join.token, page: "registration", form: "team_registration",
  })}`);
  const startPath = redirect(entry);
  const startCookie = cookie(entry);
  const startPage = await request(startPath, startCookie);
  const started = await request(startPath, startCookie, new URLSearchParams({ csrf: hidden(await startPage.text(), "csrf") }));
  const path = redirect(started);
  const applicantCookie = cookie(started);
  const scope = { ...programme, submissionId: path.split("/").at(-1)! };
  const view = async () => {
    const response = await request(path, applicantCookie);
    assert.equal(response.status, 200);
    return await response.text();
  };
  const registration = async (action: "save" | "submit", answers?: URLSearchParams) => {
    const html = await view();
    const body = new URLSearchParams(answers);
    body.set("action", action);
    body.set("csrf", hidden(html, "csrf"));
    body.set("revision", hidden(html, "revision"));
    const response = await request(path, applicantCookie, body);
    assert.ok(response.status === 303, await response.text());
  };
  const upload = async (contents: string) => {
    const uploadForm = (await view()).match(/<form[^>]*enctype="multipart\/form-data"[\s\S]*?<\/form>/)?.[0];
    assert.ok(uploadForm);
    const body = new FormData();
    for (const field of ["csrf", "field", "uploadOperation"]) body.set(field, hidden(uploadForm, field));
    const current = uploadForm.match(/name="currentDocument" value="([^"]+)"/)?.[1];
    if (current) body.set("currentDocument", current);
    body.set("document", new Blob([`%PDF-1.7\n${contents}\n%%EOF\n`], { type: "application/pdf" }), "club-letter.pdf");
    const response = await request(`${path}/upload`, applicantCookie, body);
    assert.ok(response.status === 303, await response.text());
  };

  assert.match(await view(), /Club letter<\/legend><p>Missing<\/p>/);
  const answers = new URLSearchParams({
    "answer.team_details.0.team_name": "Riverside FC", "answer.team_details.0.manager_phone": "+2348014800102",
  });
  for (let player = 0; player < 18; player += 1) {
    answers.set(`answer.players.${player}.player_name`, `Test Player ${player + 1}`);
    answers.set(`answer.players.${player}.player_age`, "21");
    answers.set(`answer.players.${player}.player_identifier`, `NEO-FB-${String(player + 1).padStart(5, "0")}`);
  }
  await registration("save", answers);
  await upload("Synthetic club letter");
  assert.match(await view(), /Club letter<\/legend><p>Awaiting review<\/p>/);
  await registration("submit");
  const documentRequest = await openNeoDocumentRequest(db, owner.id, scope);
  const document = documentRequest.checklist[0];
  assert.ok(document?.documentId);
  assert.equal(document.fieldKey, "club_letter");
  const review = { ...scope, requestId: documentRequest.requestId, documentId: document.documentId };
  await reviewNeoDocument(db, owner.id, { ...review, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted" });
  assert.match(await view(), /Club letter<\/legend><p>Accepted<\/p>/);

  await inviteNeoMessageRecipient(db, { ...scope, recipientUserId: applicant.id });
  const recipient = { workspaceId: workspace.id, actorUserId: applicant.id };
  await bindNeoMessageRecipient(db, { ...scope, ...recipient });
  const purpose = "document_replacement_requested";
  const body = "Please replace the requested document for {{programme_name}}.";
  const rendered = "Please replace the requested document for Spring Football Cup.";
  const whatsappRoute = "football_test_whatsapp";
  const mock = createNeoCampaignMockAdapter({ workspaceId: workspace.id, channel: "whatsapp", maximumCostMinorUnits: 0 });
  const adapters = new Map([[whatsappRoute, mock.adapter]]);
  for (const [channel, routeKey] of [["in_app", "football_in_app"], ["whatsapp", whatsappRoute]] as const) {
    await configureNeoMessageChannel(db, { ...actor, channel, routeKey, enabled: true, currency: "NGN", estimate: 0, limit: 0 },
      new Map([[routeKey, { workspaceId: workspace.id, channel }]]));
    await approveNeoMessageTemplate(db, { ...actor, versionId: version.id, channel, purpose, capabilityKey: "notifications", body });
    await setNeoMessagePreference(db, { ...recipient, channel, purpose, consented: true });
  }
  await reviewNeoDocument(db, owner.id, { ...review, expectedStatus: "accepted", expectedReviewSequence: 1, decision: "replacement_requested" });
  const reminder = await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_document_reminders WHERE request_id = $1 AND revision_id = $2 AND purpose = 'replacement_requested'",
    [review.requestId, review.documentId],
  );
  assert.ok(reminder);
  assert.equal(blobs.size, 1);
  await db.execute("UPDATE neo_document_revisions SET valid_until = $2, retain_until = $2 WHERE id = $1",
    [review.documentId, new Date().toISOString()]);

  const runWorker = async () => {
    const workerDb = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    let finished = false;
    const worker = createAppServer({
      db: workerDb, env: { ...env, PROCESS_ROLE: "worker" }, uploadStorage: storage, neoApplicationMockAdapters: adapters,
      workerEnabled: () => !finished, onWorkerStateChange: (running) => { finished = !running; },
    });
    worker.listen(0, "127.0.0.1");
    try {
      await once(worker, "listening");
      const deadline = performance.now() + 8_000;
      while (!finished) {
        assert.ok(performance.now() < deadline, "The composed worker should complete a cycle.");
        await delay(25);
      }
    } finally {
      await new Promise<void>((resolve, reject) => worker.close((error) => error ? reject(error) : resolve()));
      await workerDb.close();
    }
  };
  const deliveries = () => db.query<{ id: string; channel: string; status: string }>(
    `SELECT id, channel, status FROM neo_application_messages
     WHERE workspace_id = $1 AND submission_id = $2 AND source_kind = 'document_reminder' AND source_id = $3 ORDER BY channel`,
    [workspace.id, scope.submissionId, reminder.id],
  );
  const eligibility = () => getEligibleNeoDocumentReminder(db, { ...scope, reminderId: reminder.id, now: new Date().toISOString() });

  await runWorker();
  assert.equal(blobs.size, 0);
  assert.deepEqual(await db.queryOne("SELECT status, storage_key FROM neo_document_revisions WHERE id = $1", [review.documentId]),
    { status: "purged", storage_key: null });
  assert.equal((await eligibility())?.purpose, "replacement_requested");
  assert.match(await view(), /Club letter<\/legend><p>Replacement requested<\/p>/);
  const sent = await deliveries();
  assert.deepEqual(sent.map(({ channel, status }) => [channel, status]), [["in_app", "delivered"], ["whatsapp", "accepted"]]);
  assert.deepEqual(mock.sent.map(({ recipientUserId, body }) => ({ recipientUserId, body })), [{ recipientUserId: applicant.id, body: rendered }]);
  assert.deepEqual((await listNeoInAppMessages(db, recipient)).map(({ id, rendered_body }) => [id, rendered_body]), [[sent[0]!.id, rendered]]);

  const { idempotencyKey } = mock.sent[0]!;
  const receipt = mock.receipt({ eventId: "football-delivery", providerReference: idempotencyKey, idempotencyKey, status: "delivered" });
  assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, whatsappRoute, receipt, adapters), { messageId: sent[1]!.id, duplicate: false });
  await runWorker();
  assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, whatsappRoute, receipt, adapters), { messageId: sent[1]!.id, duplicate: true });
  assert.deepEqual(await deliveries(), sent.map((delivery) => ({ ...delivery, status: "delivered" })));
  assert.equal(mock.sent.length, 1);

  const registeredTeam = { ...actor, submissionId: scope.submissionId };
  await transitionProgrammeSubmissionStatus(db, { ...registeredTeam, to: "under_review" });
  await transitionProgrammeSubmissionStatus(db, { ...registeredTeam, to: "changes_requested" });
  await upload("Synthetic replacement club letter");
  assert.match(await view(), /Club letter<\/legend><p>Awaiting review<\/p>/);
  assert.equal(await eligibility(), undefined);
  assert.deepEqual(await db.queryOne("SELECT status, review_sequence FROM neo_document_revisions WHERE id = $1", [review.documentId]),
    { status: "purged", review_sequence: 2 });
});

test("a version-sealed checklist and missing reminder stay within the bound document request", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let concurrentDb: AppDatabase | undefined;
  try {
    await runMigrations(db);
    concurrentDb = openDatabase(testPostgresDatabaseUrl(), { schema });
    await concurrentDb.query("SELECT 1");
    const owner = await createUser(db, { phoneNumber: "+2348014800001", name: "Admissions Lead", roles: ["merchant_owner"] });
    const outsider = await createUser(db, { phoneNumber: "+2348014800002", name: "Other Office", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Admissions Office", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.records[0]!.fields.push({
      key: "school_letter", label: "School letter", type: "file_upload", required: true, allowedMimeTypes: ["application/pdf"],
      visibleWhen: { field: "programme", op: "equals", value: "junior" },
    });
    definition.forms[0]!.sections[0]!.fields.push("school_letter");
    definition.forms.push({
      key: "quick_intake", title: "Quick intake", recordKey: "student",
      sections: [{ key: "quick_details", fields: ["student_name", "programme"] }],
    });
    definition.workflow.approvals = [{
      recordKey: "student", requiredReviewedDocumentFields: ["school_letter"],
      steps: [{ key: "admissions_check", label: "Admissions check", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 }],
    }];
    const draft = await createNeoApplicationDraft(db, { ...manager, key: "academy", name: "Training Academy", definition });
    const application = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const policy = { ...manager, versionId: published.version.id, rules: [
      { recordKey: "student", fieldKey: "school_letter", validityDays: 90, retentionDays: 120 },
    ] };
    const firstPolicy = await sealNeoDocumentPolicy(db, policy);
    assert.deepEqual(await sealNeoDocumentPolicy(db, policy), firstPolicy);
    await assert.rejects(sealNeoDocumentPolicy(db, { ...policy, rules: [{ ...policy.rules[0]!, retentionDays: 121 }] }), { code: "conflict" });

    const instance = await createProgrammeInstance(db, { ...application, key: "admissions", name: "Admissions" });
    const programme = { ...manager, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const scope = { workspaceId: workspace.id, instanceId: instance.id };
    const junior = await createNeoFormDraft(db, owner.id, { ...scope, formKey: "student_registration" });
    const juniorDraft = { ...scope, submissionId: junior.submissionId };
    const hidden = await openNeoDocumentRequest(db, owner.id, juniorDraft);
    assert.deepEqual(hidden.checklist, []);
    const saved = await saveNeoFormDraft(db, owner.id, {
      ...juniorDraft, expectedRevision: junior.revision, answers: { student_details: { programme: "junior" } },
    });
    const senior = await createProgrammeSubmission(db, { ...programme, kind: "application", answers: { programme: "senior" } });
    await assert.rejects(openNeoDocumentRequest(db, outsider.id, juniorDraft), { code: "not_found" });
    const first = await openNeoDocumentRequest(db, owner.id, juniorDraft);
    assert.equal(hidden.requestId, first.requestId);
    const second = await openNeoDocumentRequest(db, owner.id, { ...scope, submissionId: senior.id });
    assert.deepEqual(first.checklist.map(({ fieldKey, status }) => [fieldKey, status]), [["school_letter", "missing"]]);
    assert.deepEqual(second.checklist, []);
    assert.equal((await openNeoDocumentRequest(db, owner.id, juniorDraft)).requestId, first.requestId);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_document_reminders WHERE workspace_id = $1", [workspace.id]), { count: 1 });

    const request = { ...juniorDraft, requestId: first.requestId };
    const quick = await createNeoFormDraft(db, owner.id, { ...scope, formKey: "quick_intake" });
    const quickDraft = { ...scope, submissionId: quick.submissionId };
    const quickSaved = await saveNeoFormDraft(db, owner.id, { ...quickDraft, expectedRevision: quick.revision, answers: { quick_details: { student_name: "Nora David", programme: "junior" } } });
    const quickRequest = await openNeoDocumentRequest(db, owner.id, quickDraft);
    assert.deepEqual(quickRequest.checklist, []);
    assert.deepEqual(await db.query("SELECT id FROM neo_document_reminders WHERE request_id = $1", [quickRequest.requestId]), []);
    const engine = createNeoWorkflowEngine(db);
    const approver = { userId: owner.id, sessionId: "admissions-review" };
    async function confirmApproval(submissionId: string) {
      const task = (await engine.listReviewQueue(approver, scope)).find((item) => item.submissionId === submissionId);
      assert.ok(task);
      const ref = { workspaceId: scope.workspaceId, taskId: task.taskId };
      const preview = await engine.previewDecision(approver, { ...ref, decision: "approve" });
      return () => engine.confirmDecision(approver, { ...ref, confirmationId: preview.id, token: preview.token });
    }
    const seniorForm = await createNeoFormDraft(db, owner.id, { ...scope, formKey: "student_registration" });
    const seniorFormRef = { ...scope, submissionId: seniorForm.submissionId };
    const seniorSaved = await saveNeoFormDraft(db, owner.id, {
      ...seniorFormRef, expectedRevision: seniorForm.revision,
      answers: { student_details: {
        student_name: "Reni Ade", guardian_phone: "+2348014800098", student_identifier: "NEO-ACAD-000002", programme: "senior",
      } },
    });
    assert.equal((await submitNeoFormDraft(db, owner.id, { ...seniorFormRef, expectedRevision: seniorSaved.revision })).status, "submitted");
    const approveSenior = await confirmApproval(seniorForm.submissionId);
    await assert.doesNotReject(async () => {
      assert.equal((await approveSenior()).submissionStatus, "approved");
    }, "A senior whose letter question is hidden can be approved");
    assert.equal((await submitNeoFormDraft(db, owner.id, { ...quickDraft, expectedRevision: quickSaved.revision })).status, "submitted");
    const approveQuick = await confirmApproval(quick.submissionId);
    assert.equal((await approveQuick()).submissionStatus, "approved", "A question omitted from the submitted form does not block approval");

    const memberOnly = await createNeoWorkspaceRole(db, {
      ...manager, key: "members_only", name: "Membership administrator", permissions: ["workspace.manage_members"],
    });
    const invite = await createNeoWorkspaceInvitation(db, {
      ...manager, invitedPhoneNumber: "+2348014800002", roleKey: memberOnly.key,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: outsider.id, token: invite.token });
    const linkRequest = {
      ...manager, scopeType: "document_request" as const, scopeRef: first.requestId,
      capabilities: ["status.read_own", "document.download_own"] as const,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await assert.rejects(issueNeoPublicAccessToken(db, { ...linkRequest, actorUserId: outsider.id }), { code: "forbidden" });
    await assert.rejects(issueNeoPublicAccessToken(db, { ...linkRequest, scopeRef: "nonexistent" }), { code: "not_found" });
    const token = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: first.requestId, capabilities: ["status.read_own"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.deepEqual((await getPublicNeoDocumentChecklist(db, { ...request, token: token.token })).checklist, first.checklist);
    assert.deepEqual((await getNeoDocumentChecklist(db, owner.id, request)).checklist, first.checklist);
    await assert.rejects(getPublicNeoDocumentChecklist(db, { ...request, submissionId: senior.id, token: token.token }), { code: "not_found" });
    await assert.rejects(getPublicNeoDocumentChecklist(db, { ...request, requestId: second.requestId, token: token.token }), { code: "invalid_token" });
    await revokeNeoPublicAccessToken(db, { ...manager, tokenId: token.record.id });
    await assert.rejects(getPublicNeoDocumentChecklist(db, { ...request, token: token.token }), { code: "invalid_token" });

    const missing = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_reminders WHERE workspace_id = $1 AND request_id = $2 AND purpose = 'missing'",
      [workspace.id, first.requestId],
    );
    const eligible = (reminderId: string) => getEligibleNeoDocumentReminder(db, { ...scope, reminderId, now: new Date().toISOString() });
    assert.equal((await eligible(missing!.id))?.purpose, "missing");
    assert.deepEqual((await listDueNeoDocumentReminders(db, { workspaceId: workspace.id, now: new Date().toISOString() }))
      .map(({ reminderId }) => reminderId), [missing!.id]);
    await updateProgrammeSubmissionDraft(db, { ...manager, submissionId: senior.id, answers: { programme: "junior" } });
    const directReminder = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_reminders WHERE request_id = $1 AND purpose = 'missing'", [second.requestId],
    );
    assert.ok(directReminder);
    assert.equal((await eligible(directReminder.id))?.purpose, "missing");

    const uploadLink = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: first.requestId, capabilities: ["document.upload", "document.download_own"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(), maxUses: 12,
    });
    const singleUseLink = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: first.requestId, capabilities: ["document.upload"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(), maxUses: 1,
    });
    const files = new Map<string, Buffer>();
    let readCount = 0;
    let writeCount = 0;
    let deleteBlocked = false;
    const storage: UploadStorage = {
      async get(key) {
        readCount += 1;
        const data = files.get(key);
        if (!data) throw Object.assign(new Error("Missing in-memory file."), { code: "ENOENT" });
        return data;
      },
      async put(key, file) {
        writeCount += 1;
        files.set(key, file.data);
      },
      async remove(key) {
        if (deleteBlocked) throw new Error("Mock storage unavailable.");
        files.delete(key);
      },
    };
    const services = { storage, inspect: async () => "accepted" as const };
    const file = { fileName: "school-letter.pdf", contentType: "application/pdf", data: Buffer.from("%PDF-1.7\nSynthetic school letter") };
    const upload = {
      ...request, token: singleUseLink.token, fieldKey: "school_letter", operationKey: "letter-first-upload", file,
    };
    await assert.rejects(uploadPublicNeoDocument(db, { ...upload, requestId: second.requestId }, services), { code: "invalid_token" });
    assert.equal(readCount + writeCount, 0);
    const infected = { ...upload, operationKey: "synthetic-infected" };
    await assert.rejects(uploadPublicNeoDocument(db, infected, { storage, inspect: async () => "infected" }),
      { code: "invalid_file", state: "infected" });
    await assert.rejects(uploadPublicNeoDocument(db, infected, { storage, inspect: async () => assert.fail("Terminal refusal must not rescan") }),
      { state: "infected" });

    const scanRecord = (op: string) => db.queryOne<{ id: string; scan_state: string; scan_attempts: number; scan_digest: string | null }>(
      "SELECT id, scan_state, scan_attempts, scan_digest FROM neo_document_revisions WHERE request_id = $1 AND operation_key = $2",
      [request.requestId, op],
    );
    assert.equal((await scanRecord(infected.operationKey))?.scan_state, "infected");
    const transient = { ...upload, operationKey: "synthetic-transient" };
    const pendingReader = concurrentDb;
    await assert.rejects(uploadPublicNeoDocument(db, transient, { storage, inspect: async () => {
      const stage = await scanRecord(transient.operationKey);
      assert.equal(stage?.scan_state, "pending");
      assert.equal(stage!.scan_digest, null);
      const ref = { ...request, documentId: stage!.id };
      await assert.rejects(readNeoDocumentForReviewer(pendingReader, storage, owner.id, ref), { state: "pending" });
      await assert.rejects(readPublicNeoDocument(pendingReader, storage, { ...ref, token: uploadLink.token }), { state: "pending" });
      return "pending";
    } }), { state: "pending" });
    await assert.rejects(uploadPublicNeoDocument(db, transient, { storage, inspect: async () => { throw new Error("Synthetic scan failure"); } }),
      { state: "failed" });
    await assert.rejects(uploadPublicNeoDocument(db, transient, { storage, inspect: async () => "timed_out" }), { state: "timed_out" });
    await assert.rejects(uploadPublicNeoDocument(db, transient, services), { state: "exhausted" });
    assert.equal((await scanRecord(transient.operationKey))?.scan_attempts, 3);
    await assert.rejects(uploadPublicNeoDocument(db, { ...upload, operationKey: "missing-scanner" }, { storage }), { state: "unavailable" });
    assert.equal((await scanRecord("missing-scanner"))?.scan_state, "unavailable");
    assert.equal(readCount + writeCount, 0);
    const quarantineCleanup = { workspaceId: workspace.id, now: new Date(Date.now() + 16 * 60_000).toISOString() };
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, quarantineCleanup), { removed: 3, retry: 0 });
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, quarantineCleanup), { removed: 0, retry: 0 });
    const swapped = { ...upload, operationKey: "synthetic-storage-swap" };
    await assert.rejects(uploadPublicNeoDocument(db, swapped, { ...services, storage: {
      ...storage,
      async put(key, saved) {
        await storage.put(key, { ...saved, data: Buffer.from("%PDF-1.7\nSynthetic storage swap") });
      },
    } }), { code: "conflict" });
    assert.equal((await scanRecord(swapped.operationKey))?.scan_digest, null);
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, quarantineCleanup), { removed: 1, retry: 0 });
    assert.equal(files.size, 0);
    writeCount = 0;
    const [firstDocument, retryReceipt] = await Promise.all([
      uploadPublicNeoDocument(db, upload, services),
      uploadPublicNeoDocument(concurrentDb, upload, services),
    ]);
    assert.deepEqual(retryReceipt, firstDocument);
    const clearance = await scanRecord(upload.operationKey);
    assert.equal(clearance?.scan_state, "accepted");
    assert.equal(clearance?.scan_attempts, 1);
    assert.match(clearance!.scan_digest!, /^[a-f0-9]{64}$/);
    assert.equal(firstDocument.status, "awaiting_review");
    assert.deepEqual(await uploadPublicNeoDocument(db, upload, services), firstDocument);
    await assert.rejects(uploadPublicNeoDocument(db, { ...upload, operationKey: "different-operation" }, services), { code: "invalid_token" });
    await assert.rejects(uploadPublicNeoDocument(db, { ...upload, token: uploadLink.token }, services), { code: "not_found" });
    assert.equal(writeCount, 1);
    await assert.rejects(db.execute("DELETE FROM neo_document_requests WHERE id = $1", [request.requestId]), { code: "23514" });
    assert.equal(await eligible(missing!.id), undefined);
    assert.equal((await lookupNeoFormDocuments(db, request)).get(firstDocument.documentId)?.fieldKey, "school_letter");
    const formLink = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "submission", scopeRef: junior.submissionId, capabilities: ["form.submit"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(), maxUses: 1,
    });
    const attached = await savePublicNeoFormDraft(db, {
      ...juniorDraft, token: formLink.token, expectedRevision: saved.revision,
      answers: { student_details: {
        student_name: "Tomi Ade", guardian_phone: "+2348014800099", student_identifier: "NEO-ACAD-000001",
        programme: "junior", school_letter: firstDocument.documentId,
      } },
    });
    assert.equal((attached.answers.student_details as Record<string, unknown>).school_letter, firstDocument.documentId);
    assert.equal((await submitPublicNeoFormDraft(db, { ...juniorDraft, token: formLink.token, expectedRevision: attached.revision })).status, "submitted");
    const approveJunior = await confirmApproval(junior.submissionId);
    await assert.rejects(approveJunior(), /Accept the current submitted documents/);
    await assert.rejects(listNeoDocumentsForReview(db, outsider.id, scope), { code: "forbidden" });
    await assert.rejects(exportNeoDocumentChecklist(db, outsider.id, request), { code: "forbidden" });
    const queue = await listNeoDocumentsForReview(db, owner.id, { ...scope, limit: 1 });
    assert.deepEqual(queue.items.map(({ documentId }) => documentId), [firstDocument.documentId]);
    assert.deepEqual((await listNeoDocumentsForReview(db, owner.id, { ...scope, after: firstDocument.documentId })).items, []);
    const manifest = await exportNeoDocumentChecklist(db, owner.id, request);
    assert.deepEqual(manifest.documents, [{
      fieldKey: "school_letter", label: "School letter", required: true, status: "awaiting_review",
      documentId: firstDocument.documentId, validUntil: firstDocument.validUntil,
    }]);

    const publicFileRef = { ...request, documentId: firstDocument.documentId, token: uploadLink.token };
    assert.deepEqual((await readPublicNeoDocument(db, storage, publicFileRef)).data, file.data);
    const [objectKey] = files.keys();
    files.set(objectKey, Buffer.from("%PDF-1.7\nSynthetic changed stored bytes"));
    await assert.rejects(readPublicNeoDocument(db, storage, publicFileRef), { state: "changed" });
    await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef), { state: "changed" });
    files.set(objectKey, file.data);

    await db.execute("UPDATE neo_document_revisions SET status = 'accepted', scan_state = NULL, scan_digest = NULL, scan_attempts = 0 WHERE id = $1", [firstDocument.documentId]);
    const readsBeforeLegacy = readCount;
    await assert.rejects(readPublicNeoDocument(db, storage, publicFileRef), { state: "legacy" });
    await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef), { state: "legacy" });
    await assert.rejects(uploadPublicNeoDocument(db, upload, services), { state: "legacy" });
    assert.equal(readCount, readsBeforeLegacy);
    const legacy = (await getNeoDocumentChecklist(db, owner.id, request)).checklist[0];
    assert.equal(legacy?.status, "accepted");
    assert.deepEqual(legacy?.scan, { state: "check_pending" });
    assert.equal(legacy?.documentId, firstDocument.documentId);
    assert.equal(legacy?.reviewSequence, 0);
    assert.equal((await lookupNeoFormDocuments(db, request)).has(firstDocument.documentId), false);
    await assert.rejects(approveJunior(), /Accept the current submitted documents/);
    await assert.rejects(reviewNeoDocument(db, owner.id, {
      ...request, documentId: firstDocument.documentId, expectedStatus: "accepted", expectedReviewSequence: 0, decision: "accepted",
    }), { state: "legacy" });
    const legacyStart = new Date();
    const rescanScope = { workspaceId: workspace.id, now: legacyStart.toISOString() };
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "unavailable" }, rescanScope)).stopped, "scanner_unavailable");
    assert.equal((await scanRecord(upload.operationKey))?.scan_attempts, 0);
    assert.equal((await rescanLegacyNeoDocuments(concurrentDb, services, rescanScope)).cleared, 0);
    await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef), { state: "legacy" });
    const retry = { ...rescanScope, now: new Date(legacyStart.getTime() + 300_001).toISOString() };
    let cleanScans = 0;
    const synthetic = { storage, inspect: async () => {
      cleanScans++;
      return "accepted" as const;
    } };
    const concurrentRescans = await Promise.all([
      rescanLegacyNeoDocuments(db, synthetic, retry),
      rescanLegacyNeoDocuments(concurrentDb, synthetic, retry),
    ]);
    assert.equal(cleanScans, 1);
    assert.equal(concurrentRescans.reduce((total, item) => total + item.cleared, 0), 1);
    assert.deepEqual((await readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef)).data, file.data);
    await assert.rejects(db.execute("UPDATE neo_document_revisions SET scan_state = 'infected', scan_digest = NULL WHERE id = $1",
      [firstDocument.documentId]), { code: "23514" });
    await db.execute("UPDATE neo_document_revisions SET status = 'awaiting_review' WHERE id = $1", [firstDocument.documentId]);
    const temporaryReadLink = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: request.requestId, capabilities: ["document.download_own"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const remote = concurrentDb;
    const revokedStorage = {
      ...storage,
      async get(key: string) {
        const bytes = await storage.get(key);
        await revokeNeoPublicAccessToken(remote, { ...manager, tokenId: temporaryReadLink.record.id });
        return bytes;
      },
    };
    await assert.rejects(readPublicNeoDocument(db, revokedStorage, { ...publicFileRef, token: temporaryReadLink.token }), { code: "invalid_token" });
    const reviewer = await createUser(db, { phoneNumber: "+2348014800003", name: "Document Reviewer", roles: ["buyer"] });
    const readerRole = await createNeoWorkspaceRole(db, {
      ...manager, key: "document_reader", name: "Document reader", permissions: ["document.read"],
    });
    const readerInvite = await createNeoWorkspaceInvitation(db, {
      ...manager, invitedPhoneNumber: "+2348014800003", roleKey: readerRole.key,
      scopes: [{ type: "application", ref: draft.id }], expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: readerInvite.token });
    assert.deepEqual((await readNeoDocumentForReviewer(db, storage, reviewer.id, publicFileRef)).data, file.data);
    const separate = await createNeoApplicationDraft(db, { ...manager, key: "separate", name: "Separate Application", definition });
    const separateRef = { ...manager, definitionId: separate.id };
    const separatePreview = await previewNeoApplicationDefinition(db, separateRef);
    await publishNeoApplicationDefinition(db, { ...separateRef, expectedDigest: separatePreview.digestSha256 });
    const separateInstance = await createProgrammeInstance(db, { ...separateRef, key: "separate", name: "Separate Intake" });
    await transitionProgrammeInstanceStatus(db, { ...manager, instanceId: separateInstance.id, to: "open" });
    const separateSubmission = await createProgrammeSubmission(db, { ...manager, instanceId: separateInstance.id, kind: "application" });
    const foreign = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Foreign Office", environment: "test" });
    const readsBeforeDenials = readCount;
    await assert.rejects(readNeoDocumentForReviewer(db, storage, reviewer.id, {
      ...publicFileRef, instanceId: separateInstance.id, submissionId: separateSubmission.id,
    }), { code: "forbidden" });
    await assert.rejects(readNeoDocumentForReviewer(db, storage, outsider.id, { ...publicFileRef, workspaceId: foreign.id }), { code: "not_found" });
    assert.equal(readCount, readsBeforeDenials);
    await reviewNeoDocument(db, owner.id, {
      ...request, documentId: firstDocument.documentId, expectedStatus: "awaiting_review", expectedReviewSequence: 0,
      decision: "replacement_requested",
    });
    assert.deepEqual((await listNeoDocumentsForReview(db, owner.id, scope)).items, []);
    const replacementReminder = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_reminders WHERE workspace_id = $1 AND revision_id = $2 AND purpose = 'replacement_requested'",
      [workspace.id, firstDocument.documentId],
    );
    assert.equal((await eligible(replacementReminder!.id))?.purpose, "replacement_requested");
    const handoff = { ...scope, reminderId: replacementReminder!.id, now: new Date().toISOString() };
    await db.execute("CREATE TABLE test_document_delivery_queue (reminder_id TEXT PRIMARY KEY)");
    const enqueue = async (tx: typeof db, reminder: { reminderId: string }) => {
      await tx.execute("INSERT INTO test_document_delivery_queue VALUES ($1)", [reminder.reminderId]);
    };
    await assert.rejects(handoffNeoDocumentReminder(db, handoff, async (tx, reminder) => {
      await enqueue(tx, reminder);
      throw new Error("Mock queue unavailable.");
    }), /Mock queue unavailable/);
    assert.deepEqual(await db.query("SELECT * FROM test_document_delivery_queue"), []);
    // A competing worker already selected this reminder before the first reservation failed.
    const after = (ms: number) => ({ ...handoff, now: new Date(Date.parse(handoff.now) + ms).toISOString() });
    assert.equal(await handoffNeoDocumentReminder(db, handoff, async () => false), false);
    assert.equal(await handoffNeoDocumentReminder(db, after(30_000), enqueue), false);
    assert.deepEqual(await db.query("SELECT * FROM test_document_delivery_queue"), []);
    assert.deepEqual(await Promise.all([
      handoffNeoDocumentReminder(db, after(60_000), enqueue),
      handoffNeoDocumentReminder(db, after(60_000), enqueue),
    ]), [true, false]);
    assert.deepEqual(await db.query("SELECT * FROM test_document_delivery_queue"), [{ reminder_id: replacementReminder!.id }]);
    assert.equal((await eligible(replacementReminder!.id))?.purpose, "replacement_requested");
    const acceptDecision = {
      ...request, documentId: firstDocument.documentId, expectedStatus: "replacement_requested", expectedReviewSequence: 1,
      decision: "accepted",
    } as const;
    await reviewNeoDocument(db, owner.id, acceptDecision);
    assert.equal((await approveJunior()).submissionStatus, "approved");
    await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL, scan_attempts = 0 WHERE id = $1", [firstDocument.documentId]);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "unsupported" }, { workspaceId: workspace.id }))
      .reasons.unsupported, 1);
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { workspaceId: workspace.id, apply: true })).requested, 0);
    const finalized = (await getNeoDocumentChecklist(db, owner.id, request)).checklist[0];
    assert.equal(finalized?.status, "accepted");
    assert.equal(finalized?.reviewSequence, 2);
    assert.equal(finalized?.scan, undefined);
    assert.equal((await approveJunior()).submissionStatus, "approved");
    await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef), { state: "legacy_unavailable" });
    await db.execute("UPDATE neo_document_revisions SET scan_state = 'accepted', scan_digest = content_hash, legacy_scan_reason = NULL WHERE id = $1",
      [firstDocument.documentId]);
    const replacementDecision = {
      ...request, documentId: firstDocument.documentId, expectedStatus: "accepted", expectedReviewSequence: 2,
      decision: "replacement_requested",
    } as const;
    await reviewNeoDocument(db, owner.id, replacementDecision);
    await reviewNeoDocument(db, owner.id, replacementDecision);
    const laterReplacement = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_reminders WHERE request_id = $1 AND purpose = 'replacement_requested' AND review_sequence = 3",
      [request.requestId],
    );
    assert.ok(laterReplacement && laterReplacement.id !== replacementReminder!.id);
    await assert.rejects(reviewNeoDocument(db, owner.id, acceptDecision), { code: "conflict" });
    assert.equal((await getNeoDocumentChecklist(db, owner.id, request)).checklist[0]?.reviewSequence, 3);
    assert.equal(await eligible(replacementReminder!.id), undefined);
    assert.equal(await eligible(laterReplacement.id), undefined);
    assert.equal(await handoffNeoDocumentReminder(db, { ...handoff, reminderId: laterReplacement.id, now: new Date().toISOString() }, async () => {
      assert.fail("An approved application cannot send a replacement reminder");
    }), false);
    const replacementUpload = {
      ...upload, token: uploadLink.token, operationKey: "letter-replacement", expectedRevisionId: firstDocument.documentId,
      file: { ...file, data: Buffer.from("%PDF-1.7\nSynthetic replacement") },
    };
    const duringUpload = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "document_request", scopeRef: request.requestId, capabilities: ["document.upload"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(), maxUses: 1,
    });
    const verifier = concurrentDb;
    await assert.rejects(uploadPublicNeoDocument(db, {
      ...replacementUpload, token: duringUpload.token, operationKey: "revoked-replacement",
    }, {
      ...services, inspect: async () => {
        await revokeNeoPublicAccessToken(verifier, { ...manager, tokenId: duringUpload.record.id });
        return "accepted";
      },
    }), { code: "invalid_token" });
    assert.equal((await getNeoDocumentChecklist(db, owner.id, request)).checklist[0]?.documentId, firstDocument.documentId);
    const abandoned = await db.queryOne<{ id: string; scan_digest: string | null }>(
      "UPDATE neo_document_revisions SET created_at = $1 WHERE request_id = $2 AND operation_key = 'revoked-replacement' RETURNING id, scan_digest",
      [new Date(Date.now() - 16 * 60_000).toISOString(), request.requestId]);
    assert.ok(abandoned);
    assert.equal(abandoned.scan_digest, null);
    const cleanupWorker = createAppServer({
      db, uploadStorage: storage, env: {
        APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "worker", RUN_LIVE_INTEGRATION_TESTS: false,
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
        MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
      },
    });
    cleanupWorker.listen(0, "127.0.0.1");
    await once(cleanupWorker, "listening");
    try {
      const deadline = performance.now() + 8_000;
      // Authorization can stop the blob write while leaving a staging revision to purge.
      while (!await db.queryOne("SELECT id FROM neo_document_revisions WHERE id = $1 AND status = 'purged'", [abandoned.id])) {
        assert.ok(performance.now() < deadline, "The worker purges the abandoned replacement revision.");
        await delay(25);
      }
      assert.equal(files.size, 1);
    } finally {
      await new Promise<void>((resolve, reject) => cleanupWorker.close((error) => error ? reject(error) : resolve()));
    }
    const secondDocument = await uploadPublicNeoDocument(db, replacementUpload, services);
    assert.notEqual(secondDocument.documentId, firstDocument.documentId);
    assert.equal(await eligible(replacementReminder!.id), undefined);
    assert.equal((await lookupNeoFormDocuments(db, request)).has(firstDocument.documentId), false);
    await assert.rejects(readPublicNeoDocument(db, storage, publicFileRef), { code: "not_found" });
    assert.deepEqual((await readNeoDocumentForReviewer(db, storage, owner.id, publicFileRef)).data, file.data);

    await revokeNeoPublicAccessToken(db, { ...manager, tokenId: uploadLink.record.id });
    const beforeRead = readCount;
    await assert.rejects(readPublicNeoDocument(db, storage, { ...publicFileRef, documentId: secondDocument.documentId }), { code: "invalid_token" });
    assert.equal(readCount, beforeRead);
    const expiry = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_document_reminders WHERE workspace_id = $1 AND revision_id = $2 AND purpose = 'missing'",
      [workspace.id, secondDocument.documentId],
    );
    const expiryReminder = { ...scope, reminderId: expiry!.id, now: secondDocument.validUntil };
    assert.equal(await getEligibleNeoDocumentReminder(db, {
      ...expiryReminder, now: new Date(Date.parse(secondDocument.validUntil) - 1).toISOString(),
    }), undefined);
    assert.equal((await getEligibleNeoDocumentReminder(db, expiryReminder))?.purpose, "missing");
    t.mock.timers.enable({ apis: ["Date"], now: new Date(secondDocument.validUntil) });
    try {
      await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, { ...request, documentId: secondDocument.documentId }),
        { code: "not_found" });
    } finally {
      t.mock.timers.reset();
    }
    const purge = { workspaceId: workspace.id, now: new Date(Date.parse(secondDocument.validUntil) + 31 * 86_400_000).toISOString() };
    const silent: UploadStorage = { ...storage, async remove() { throw new UploadStorageTimeoutError(); } };
    assert.deepEqual(await purgeExpiredNeoDocuments(db, silent, purge), { removed: 0, retry: 1 }, "storage that does not answer ends the round");
    deleteBlocked = true;
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, purge), { removed: 0, retry: 1 });
    await assert.rejects(readNeoDocumentForReviewer(db, storage, owner.id, { ...request, documentId: secondDocument.documentId }), { code: "not_found" });
    deleteBlocked = false;
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, purge), { removed: 0, retry: 0 });
    const cleanupRun = { now: new Date(Date.parse(purge.now) + 60_000).toISOString(), limit: 5 };
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, cleanupRun), { removed: 2, retry: 0 });
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, cleanupRun), { removed: 0, retry: 0 });
    assert.equal(files.size, 0);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_document_review_events WHERE workspace_id = $1", [workspace.id]), { count: 3 });
    await db.execute("DELETE FROM neo_document_requests WHERE id = $1", [request.requestId]);
    assert.equal(await db.queryOne("SELECT id FROM neo_document_requests WHERE id = $1", [request.requestId]), undefined);
  } finally {
    await concurrentDb?.close();
    await db.close();
  }
});

test("legacy rescans separate storage verification, results, and operator requests", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  const { actor, programme } = await seedPublicDocumentRegistration(db);
  const submission = await createProgrammeSubmission(db, { ...programme, kind: "application", answers: { programme: "senior" } });
  const { requestId } = await openNeoDocumentRequest(db, actor.actorUserId, { ...programme, submissionId: submission.id });
  const id = randomUUID();
  const anchor = randomUUID();
  const digest = createHash("sha256").update(syntheticPdf).digest("hex");
  const key = (revision: string) => `neo-core/${actor.workspaceId}/documents/${revision}`;
  const clock = Date.now();
  const at = (minutes: number) => new Date(clock + minutes * 60_000).toISOString();
  const objects = new Map<string, Buffer>();
  async function seed(revision: string, field: string, state: "accepted" | null = null, finalized = at(0)) {
    await db.execute(
      `INSERT INTO neo_document_revisions
       (id, workspace_id, request_id, field_key, operation_key, content_hash, status, storage_key,
        display_name, content_type, size_bytes, created_at, finalized_at, valid_until, retain_until, scan_state, scan_digest)
       VALUES ($1,$2,$3,$4,$1,$5,'accepted',$6,'synthetic.pdf','application/pdf',$7,$8,$8,$9,$9,$10,$11)`,
      [revision, actor.workspaceId, requestId, field, digest, key(revision), syntheticPdf.length, finalized, at(1440), state, state ? digest : null],
    );
    objects.set(key(revision), syntheticPdf);
  }
  await seed(id, "school_letter");
  await seed(anchor, "supporting_letter", "accepted");
  const storage = { async get(blobKey: string) {
    const data = objects.get(blobKey);
    if (!data) throw Object.assign(new Error("Synthetic missing file"), { code: "ENOENT" });
    return data;
  } };
  const status = () => db.queryOne(
    "SELECT status, scan_state, scan_attempts, legacy_scan_reason, legacy_scan_retry_at FROM neo_document_revisions WHERE id = $1", [id],
  );
  const empty = { status: "accepted", scan_state: null, scan_attempts: 0, legacy_scan_reason: null, legacy_scan_retry_at: null };
  const reset = () => db.execute(
    `UPDATE neo_document_revisions SET status = 'accepted', scan_state = NULL, scan_digest = NULL, scan_attempts = 0,
     legacy_scan_reason = NULL, legacy_scan_retry_at = NULL, replaced_at = NULL, legacy_copy_prior_status = NULL,
     legacy_copy_satisfied_at = NULL, legacy_loss_confirmed_at = NULL, legacy_recovery_attempted = FALSE WHERE id = $1`, [id],
  );
  const recordedEvents = () => db.query("SELECT decision FROM neo_document_review_events WHERE revision_id = $1", [id]);
  const recordReminder = () => db.query("SELECT purpose FROM neo_document_reminders WHERE revision_id = $1", [id]);
  const apply = (readable = storage) => requestLegacyNeoDocumentCopies(db, readable, { ...actor, apply: true });
  const clean = async () => "accepted" as const;

  await t.test("wrong storage refuses both commands and unconfirmed missing files recover", async () => {
    const wrong = { async get() { throw Object.assign(new Error("Wrong volume"), { code: "ENOENT" }); } };
    await assert.rejects(rescanLegacyNeoDocuments(db, { storage: wrong, inspect: clean }, actor), { code: "unavailable" });
    await assert.rejects(apply(wrong), { code: "unavailable" });
    assert.deepEqual(await status(), empty);
    objects.delete(key(id));
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(0) })).reasons.missing, 1);
    assert.equal((await status())?.legacy_scan_reason, "missing");
    assert.deepEqual(await recordedEvents(), []);
    assert.deepEqual(await recordReminder(), []);
    await assert.rejects(requestLegacyNeoDocumentCopies(db, storage, actor), /1 missing/);
    const confirmedLoss = { documentIds: [id], operator: actor.actorUserId, reason: "Synthetic loss confirmed by the operator" };
    const wrongOperator = await createUser(db, { phoneNumber: "+2348014700512", name: "Outside Reviewer", roles: ["merchant_owner"] });
    await assert.rejects(checkLegacyNeoDocumentStorage(db, storage, actor.workspaceId, {
      confirmedLoss: { ...confirmedLoss, operator: wrongOperator.id },
    }), { code: "forbidden" });
    const preview = await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss });
    assert.equal(preview.reasons.missing, 1);
    assert.deepEqual(preview.confirmedLoss, confirmedLoss);
    assert.equal(preview.requested, 0);
    assert.deepEqual(await recordedEvents(), []);
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss, apply: true })).requested, 1);
    assert.equal((await status())?.status, "replacement_requested");
    const reminder = await db.queryOne<{ id: string }>("SELECT id FROM neo_document_reminders WHERE revision_id = $1", [id]);
    assert.ok(reminder);
    await db.execute("UPDATE neo_document_reminders SET handed_off_at = $2 WHERE id = $1", [reminder.id, at(0)]);
    const lossAudit = await db.queryOne<{ actor_user_id: string; metadata_json: string }>(
      `SELECT actor_user_id, metadata_json FROM neo_workspace_audit_events
       WHERE workspace_id = $1 AND subject_id = $2 AND action = 'neo.document.legacy_copy_requested'`,
      [actor.workspaceId, id],
    );
    assert.equal(lossAudit?.actor_user_id, actor.actorUserId);
    assert.equal(JSON.parse(lossAudit!.metadata_json).confirmedLoss, confirmedLoss.reason);
    const confirmationAudit = await db.queryOne<{ actor_user_id: string; metadata_json: string }>(
      `SELECT actor_user_id, metadata_json FROM neo_workspace_audit_events
       WHERE workspace_id = $1 AND subject_id = $2 AND action = 'neo.document.legacy_loss_confirmed'`, [actor.workspaceId, id],
    );
    assert.equal(confirmationAudit?.actor_user_id, actor.actorUserId);
    assert.equal(JSON.parse(confirmationAudit!.metadata_json).reason, confirmedLoss.reason);
    objects.set(key(id), syntheticPdf);
    assert.equal((await apply()).requested, 0);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(6) })).cleared, 1);
    assert.equal((await status())?.legacy_scan_reason, null);
    assert.equal((await status())?.status, "accepted");
    assert.deepEqual(await recordReminder(), []);
    assert.equal(await getEligibleNeoDocumentReminder(db, { ...programme, reminderId: reminder.id, now: at(6) }), undefined);
    await reset();
  });

  await t.test("storage faults are not missing files and scanner outages do not spend attempts", async () => {
    for (const name of ["NoSuchBucket", "AccessDenied", "TimeoutError", "NotFound"]) {
      let targetReads = 0;
      const unavailable = { async get(blobKey: string) {
        if (blobKey === key(id) && ++targetReads > 1) throw Object.assign(new Error("Synthetic storage outage"), { name });
        return storage.get(blobKey);
      } };
      const result = await rescanLegacyNeoDocuments(db, { storage: unavailable, inspect: clean }, actor);
      assert.equal(result.stopped, "storage_unavailable");
      assert.equal((await status())?.legacy_scan_reason, null);
      assert.equal((await status())?.scan_attempts, 0);
      await reset();
    }
    for (const minutes of [0, 6, 12, 18]) {
      assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "unavailable" },
        { ...actor, now: at(minutes) })).stopped, "scanner_unavailable");
      assert.equal((await status())?.scan_attempts, 0);
    }
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(24) })).cleared, 1);
    await reset();
  });

  await t.test("changed bytes before or after scanning cannot earn clearance", async () => {
    const changed = Buffer.from("%PDF-1.7\nSynthetic different document");
    let scanned = 0;
    const verifier = async () => { scanned++; return "accepted" as const; };
    objects.set(key(id), changed);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: verifier }, actor)).reasons.changed, 1);
    assert.equal(scanned, 0);
    assert.equal((await status())?.scan_state, null);
    objects.set(key(id), syntheticPdf);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: verifier }, { ...actor, now: at(6) })).cleared, 1);
    await reset();
    const result = await rescanLegacyNeoDocuments(db, { storage, inspect: async () => {
      objects.set(key(id), changed);
      return "accepted";
    } }, actor);
    assert.equal(result.reasons.changed, 1);
    assert.equal((await status())?.scan_state, null);
    objects.set(key(id), syntheticPdf);
    await reset();
  });

  await t.test("exhausted files do not reach the scanner again", async () => {
    let attempts = 0;
    for (const minutes of [0, 6, 12]) {
      await rescanLegacyNeoDocuments(db, { storage, inspect: async () => { attempts++; return "timed_out"; } },
        { ...actor, now: at(minutes) });
    }
    const exhausted = await rescanLegacyNeoDocuments(db, { storage, inspect: async () => { attempts++; return "unavailable"; } },
      { ...actor, now: at(18) });
    assert.equal(attempts, 3);
    assert.equal(exhausted.stopped, null);
    assert.equal((await status())?.scan_attempts, 3);
    assert.equal((await status())?.scan_state, null);
    await reset();
  });

  await t.test("a recovered original gets one extra attempt after exhaustion", async () => {
    const observe = async () => db.queryOne("SELECT scan_state, scan_attempts, legacy_recovery_attempted FROM neo_document_revisions WHERE id = $1", [id]);
    const exhausted = () => db.execute("UPDATE neo_document_revisions SET scan_attempts = 3, legacy_scan_reason = 'missing' WHERE id = $1", [id]);
    await exhausted();
    objects.delete(key(id));
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(0) })).reasons.missing, 1);
    assert.deepEqual(await observe(), { scan_state: null, scan_attempts: 3, legacy_recovery_attempted: false });
    objects.set(key(id), syntheticPdf);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "pending" }, { ...actor, now: at(6) })).pending, 1);
    assert.deepEqual(await observe(), { scan_state: null, scan_attempts: 3, legacy_recovery_attempted: true });
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(12) })).cleared, 0);
    const resetOne = await db.execute(
      `UPDATE neo_document_revisions SET scan_attempts = 0, legacy_scan_retry_at = NULL, legacy_recovery_attempted = FALSE
       WHERE workspace_id = $1 AND id = $2 AND scan_state IS NULL AND scan_attempts = 3
         AND (legacy_scan_reason IS NULL OR legacy_scan_reason IN ('missing', 'changed'))
         AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested')
         AND valid_until > $3 AND retain_until > $3`,
      [actor.workspaceId, id, at(12)],
    );
    assert.equal(Number(resetOne.changes), 1);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(12) })).cleared, 1);
    await reset();
    await exhausted();
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(18) })).cleared, 1);
    assert.deepEqual(await observe(), { scan_state: "accepted", scan_attempts: 3, legacy_recovery_attempted: true });
    await reset();
    await db.execute("UPDATE neo_document_revisions SET status = 'rejected', scan_attempts = 3 WHERE id = $1", [id]);
    objects.delete(key(id));
    const confirmedLoss = { documentIds: [id], operator: actor.actorUserId, reason: "Synthetic confirmed loss after exhaustion" };
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss, apply: true })).requested, 0);
    assert.equal((await status())?.legacy_scan_reason, null);
    objects.set(key(id), syntheticPdf);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, now: at(24) })).cleared, 1);
    assert.equal((await status())?.status, "rejected");
    await reset();
  });

  await t.test("a refused rescan never requests copies of rejected or replaced revisions", async () => {
    await db.execute("UPDATE neo_document_revisions SET status = 'rejected' WHERE id = $1", [id]);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "infected" }, actor)).reasons.infected, 1);
    assert.equal((await apply()).requested, 0);
    assert.equal((await status())?.status, "rejected");
    await reset();
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: async () => "infected" }, actor)).reasons.infected, 1);
    const replacedDuringCheck = { async get(blobKey: string) {
      if (blobKey === key(id)) await db.execute("UPDATE neo_document_revisions SET replaced_at = $2 WHERE id = $1", [id, at(0)]);
      return storage.get(blobKey);
    } };
    assert.equal((await apply(replacedDuringCheck)).requested, 0);
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, actor)).reasons.infected, 0);
    assert.deepEqual(await recordedEvents(), [{ decision: "replacement_requested" }]);
    assert.deepEqual(await recordReminder(), []);
  });

  await t.test("one matching file cannot hide a stale copy or a digest mismatch", async () => {
    await reset();
    objects.set(key(id), Buffer.from("%PDF-1.7\nSynthetic wrong contents"));
    await assert.rejects(apply(), /1 matched, 0 missing, 1 changed/);
    assert.equal((await status())?.scan_state, null);
    assert.deepEqual(await recordReminder(), []);
    objects.set(key(id), syntheticPdf);
  });

  await t.test("a scanner outage stops before inspecting other files", async () => {
    await reset();
    await db.execute("UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL WHERE id = $1", [anchor]);
    let calls = 0;
    const stopped = await rescanLegacyNeoDocuments(db, { storage, inspect: async () => {
      calls++;
      return "unavailable";
    } }, actor);
    assert.equal(stopped.stopped, "scanner_unavailable");
    assert.equal(calls, 1);
    assert.equal((await status())?.scan_attempts, 0);
    await db.execute("UPDATE neo_document_revisions SET scan_state = 'accepted', scan_digest = content_hash, legacy_scan_retry_at = NULL WHERE id = $1", [anchor]);
    await reset();
  });

  await t.test("the operator previews at most five candidates and can page past a skipped file", async () => {
    const candidates = Array.from({ length: 6 }, () => randomUUID()).sort();
    for (const [index, revision] of candidates.entries()) await seed(revision, `synthetic_${index}`);
    await db.execute("UPDATE neo_document_revisions SET legacy_scan_reason = 'infected' WHERE id = ANY($1::text[])", [candidates]);
    const preview = await requestLegacyNeoDocumentCopies(db, storage, actor);
    assert.equal(preview.reasons.infected, 5);
    assert.equal(preview.nextAfter, candidates[4]);
    assert.equal(preview.requested, 0);
    await db.execute("UPDATE neo_document_revisions SET legacy_scan_reason = 'changed' WHERE id = $1", [candidates[0]]);
    const skipped = await requestLegacyNeoDocumentCopies(db, storage, actor);
    assert.deepEqual(skipped.skipped, [{ documentId: candidates[0], reason: "storage_changed" }]);
    assert.equal(skipped.nextAfter, candidates[4]);
    const tail = await requestLegacyNeoDocumentCopies(db, storage, { ...actor, after: skipped.nextAfter });
    assert.equal(tail.reasons.infected, 1);
    assert.equal(tail.nextAfter, undefined);
    await db.execute("UPDATE neo_document_revisions SET scan_state = 'accepted', scan_digest = content_hash, legacy_scan_reason = NULL WHERE id = ANY($1::text[])", [candidates]);
  });

  await t.test("the operator command refuses stale storage and interrupts the scanner group", async (signals) => {
    await reset();
    const complete = await mkdtemp(join(tmpdir(), "neo-512-complete-"));
    const stale = await mkdtemp(join(tmpdir(), "neo-512-stale-"));
    t.after(() => Promise.all([complete, stale].map((directory) => rm(directory, { recursive: true, force: true }))));
    const store = async (directory: string, objectKey: string, bytes: Buffer) => {
      const path = join(directory, objectKey);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    };
    for (const [objectKey, bytes] of objects) await store(complete, objectKey, bytes);
    await store(stale, key(anchor), syntheticPdf);
    const pidFile = join(complete, "scanner-pid");
    const executable = join(complete, "synthetic-scanner");
    await writeFile(executable,
      `#!/bin/sh\ntrap '' TERM\n/bin/cat >/dev/null\nprintf '%s' "$$" > '${pidFile}'\nexec /bin/sleep 30\n`, { mode: 0o700 });
    const command = resolve("scripts/rescan-legacy-documents.ts");
    const args = ["--import", "tsx", command];
    const env = {
      APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), NEO_TEST_POSTGRES_SCHEMA: schema,
      MOCK_UPLOAD_PROVIDER: "true", NEO_DOCUMENT_LEGACY_RESCAN: "1", NEO_DOCUMENT_SCANNER_PATH: executable,
      PRIVATE_UPLOAD_DIR: stale,
    };
    await assert.rejects(promisify(execFile)(process.execPath, [...args, "request-copies", actor.workspaceId, "--apply"], { env }),
      /Document storage check failed/);
    await assert.rejects(promisify(execFile)(process.execPath, [...args, "scan", actor.workspaceId], {
      env: { ...env, PRIVATE_UPLOAD_DIR: complete, NEO_DOCUMENT_SCANNER_PATH: join(executable, "not-a-directory") },
    }), /Document inspection is unavailable/);
    assert.equal((await status())?.scan_attempts, 0);
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      await signals.test(signal, async () => {
        await rm(pidFile, { force: true });
        await db.execute("UPDATE neo_document_revisions SET legacy_scan_retry_at = NULL WHERE id = $1", [id]);
        const child = spawn(process.execPath, [...args, "scan", actor.workspaceId], {
          env: { ...env, PRIVATE_UPLOAD_DIR: complete }, stdio: ["ignore", "ignore", "ignore"],
        });
        const exited = once(child, "exit");
        let pid = 0;
        try {
          const deadline = Date.now() + 15_000;
          while (!pid && Date.now() < deadline && child.exitCode === null) {
            pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
            if (!pid) await delay(25);
          }
          assert.ok(pid, "The synthetic scanner started");
          assert.equal(child.kill(signal), true);
          assert.deepEqual(await Promise.race([exited, delay(3_000, "operator did not exit")]), [1, null]);
          const scannerState = async () => {
            try {
              const { stdout } = await promisify(execFile)("/bin/ps", ["-o", "stat=", "-p", String(pid)]);
              return stdout.trim();
            } catch (error) {
              if ((error as { code?: number }).code !== 1) throw error;
              return "";
            }
          };
          const stoppedBy = Date.now() + 1_000;
          let state = await scannerState();
          while (state && !state.startsWith("Z") && Date.now() < stoppedBy) {
            await delay(10);
            state = await scannerState();
          }
          assert.ok(!state || state.startsWith("Z"), "The synthetic scanner stopped");
          assert.equal((await status())?.scan_attempts, 0);
        } finally {
          child.kill("SIGTERM");
          if (pid) {
            try { process.kill(-pid, "SIGKILL"); } catch { /* The synthetic scanner already stopped. */ }
          }
        }
      });
    }
  });

  await t.test("the previous release's purge query removes the scan fields", async () => {
    await db.execute("UPDATE neo_document_revisions SET status = 'purge_pending' WHERE id = $1", [anchor]);
    // The deployed release does not know about the added clearance columns.
    await db.execute(
      `UPDATE neo_document_revisions SET status = 'purged', purged_at = $1, storage_key = NULL,
         display_name = NULL, content_type = NULL, size_bytes = NULL, content_hash = NULL, cleanup_not_before = NULL,
         operation_key = NULL, uploaded_by_token_id = NULL, capacity_reserved = FALSE
       WHERE workspace_id = $2 AND id = $3 AND status = 'purge_pending'`, [at(0), actor.workspaceId, anchor],
    );
    assert.deepEqual(await db.queryOne(
      "SELECT status, scan_digest, scan_attempts, scan_state, storage_key, display_name FROM neo_document_revisions WHERE id = $1", [anchor],
    ), { status: "purged", scan_digest: null, scan_attempts: 0, scan_state: null, storage_key: null, display_name: null });
    await assert.rejects(db.execute("UPDATE neo_document_revisions SET scan_state = 'accepted' WHERE id = $1", [anchor]), { code: "23514" });
  });

  await t.test("request application rechecks a final decision inside the write transaction", async () => {
    await reset();
    await db.execute("UPDATE neo_document_revisions SET legacy_scan_reason = 'infected' WHERE id = $1", [id]);
    let reads = 0;
    const deciding = { async get(blobKey: string) {
      if (blobKey === key(id) && ++reads === 3) {
        await db.execute("UPDATE neo_programme_submissions SET status = 'approved', submitted_at = $2, decided_at = $2 WHERE id = $1",
          [submission.id, at(0)]);
      }
      return storage.get(blobKey);
    } };
    const events = await recordedEvents();
    const result = await apply(deciding);
    assert.equal(reads, 3);
    assert.equal(result.reasons.infected, 1);
    assert.equal(result.requested, 0);
    assert.deepEqual(result.skipped, [{ documentId: id, reason: "revision_changed" }]);
    assert.deepEqual(await recordedEvents(), events);
    assert.deepEqual(await recordReminder(), []);
    await db.execute("UPDATE neo_programme_submissions SET status = 'draft', submitted_at = NULL, decided_at = NULL WHERE id = $1", [submission.id]);
  });

  await t.test("a staff decision racing recovery takes precedence over the system request", async () => {
    await reset();
    const expected = await db.queryOne<{ review_sequence: number }>("SELECT review_sequence FROM neo_document_revisions WHERE id = $1", [id]);
    const confirmedLoss = { documentIds: [id], operator: actor.actorUserId, reason: "Synthetic original absent" };
    objects.delete(key(id));
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss, apply: true })).requested, 1);
    const systemSequence = expected!.review_sequence + 1;
    const decision = { ...programme, submissionId: submission.id, requestId, documentId: id, expectedStatus: "replacement_requested" as const,
      expectedReviewSequence: systemSequence, decision: "replacement_requested" as const };
    objects.set(key(id), syntheticPdf);
    let markerAfterReview: { legacy_copy_prior_status: string | null } | undefined;
    const result = await rescanLegacyNeoDocuments(db, { storage, inspect: async () => {
      assert.equal((await reviewNeoDocument(db, actor.actorUserId, decision)).reviewSequence, systemSequence + 1);
      markerAfterReview = await db.queryOne("SELECT legacy_copy_prior_status FROM neo_document_revisions WHERE id = $1", [id]);
      return "accepted";
    } }, actor);
    assert.equal(result.cleared, 1);
    assert.deepEqual(markerAfterReview, { legacy_copy_prior_status: null });
    assert.deepEqual(await db.queryOne(
      "SELECT status, legacy_copy_prior_status, legacy_copy_satisfied_at, review_sequence FROM neo_document_revisions WHERE id = $1", [id],
    ), { status: "replacement_requested", legacy_copy_prior_status: null, legacy_copy_satisfied_at: null, review_sequence: systemSequence + 1 });
    assert.deepEqual(await db.queryOne(
      "SELECT reviewer_user_id FROM neo_document_review_events WHERE revision_id = $1 ORDER BY review_sequence DESC LIMIT 1", [id],
    ), { reviewer_user_id: actor.actorUserId });
    // A stale prior-status marker alone does not make a later staff request system-owned.
    await db.execute(
      `UPDATE neo_document_revisions SET scan_state = NULL, scan_digest = NULL, legacy_scan_reason = 'missing',
         legacy_copy_prior_status = 'accepted' WHERE id = $1`, [id],
    );
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, actor)).cleared, 1);
    assert.deepEqual(await db.queryOne("SELECT status, review_sequence FROM neo_document_revisions WHERE id = $1", [id]),
      { status: "replacement_requested", review_sequence: systemSequence + 1 });
  });

  await t.test("recovery cannot withdraw a system request for an already replaced revision", async () => {
    await reset();
    const confirmedLoss = { documentIds: [id], operator: actor.actorUserId, reason: "Synthetic original absent" };
    objects.delete(key(id));
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss, apply: true })).requested, 1);
    await db.execute("UPDATE neo_document_revisions SET replaced_at = $2 WHERE id = $1", [id, at(0)]);
    const replacement = randomUUID();
    await seed(replacement, "school_letter", "accepted", at(1));
    objects.set(key(id), syntheticPdf);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, actor)).cleared, 1);
    assert.deepEqual(await db.queryOne(
      "SELECT status, scan_state, replaced_at, legacy_copy_satisfied_at FROM neo_document_revisions WHERE id = $1", [id],
    ), { status: "replacement_requested", scan_state: "accepted", replaced_at: at(0), legacy_copy_satisfied_at: null });
    assert.deepEqual(await db.queryOne(
      "SELECT id FROM neo_document_revisions WHERE request_id = $1 AND field_key = 'school_letter' AND replaced_at IS NULL", [requestId],
    ), { id: replacement });
  });

  await t.test("the strict storage check independently samples the newest and lowest IDs", async () => {
    const byId = "00000000-0000-4000-8000-000000000001";
    const newest = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await seed(byId, "sample_old", null, at(-1));
    await seed(newest, "sample_new", null, at(10));
    const confirm = { operator: actor.actorUserId, reason: "Synthetic loss confirmation", documentIds: [newest] };
    await assert.rejects(checkLegacyNeoDocumentStorage(db, storage, actor.workspaceId, { confirmedLoss: confirm }), /Could not confirm loss/);
    for (const revision of [byId, newest]) {
      objects.delete(key(revision));
      await assert.rejects(requestLegacyNeoDocumentCopies(db, storage, actor), new RegExp(`1 missing.*${revision}`));
      objects.set(key(revision), syntheticPdf);
    }
  });

  await t.test("recorded losses can be handled across batches without naming them again", async () => {
    const lost = Array.from({ length: 11 }, (_, index) => `00000000-0000-4000-9000-${String(index + 1).padStart(12, "0")}`);
    for (const [index, revision] of lost.entries()) await seed(revision, `loss_${index}`, null, at(30 + index));
    const confirm = { operator: actor.actorUserId, reason: "Synthetic bulk loss confirmation" };
    for (const revision of lost) objects.delete(key(revision));
    await assert.rejects(checkLegacyNeoDocumentStorage(db, storage, actor.workspaceId, {
      confirmedLoss: { ...confirm, documentIds: lost },
    }), /Confirm up to ten specific lost documents/);
    await assert.rejects(requestLegacyNeoDocumentCopies(db, storage, {
      ...actor, confirmedLoss: { ...confirm, documentIds: lost.slice(0, 10) }, apply: true,
    }), /Recorded 10 confirmed storage losses.*1 missing.*No copies were requested/);
    assert.deepEqual(await db.queryOne(
      `SELECT COUNT(*) AS count FROM neo_document_revisions WHERE id = ANY($1::text[]) AND status = 'replacement_requested'`, [lost],
    ), { count: 0 });
    const last = lost[10]!;
    await db.execute("UPDATE neo_document_revisions SET legacy_scan_retry_at = $2 WHERE id = ANY($1::text[])", [lost.slice(0, 10), at(5)]);
    assert.equal((await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, limit: 10, now: at(0) })).reasons.missing, 1);
    await assert.rejects(requestLegacyNeoDocumentCopies(db, storage, actor), new RegExp(`1 missing.*${last}`));
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, {
      ...actor, confirmedLoss: { ...confirm, documentIds: [last] }, apply: true,
    })).requested, 5);
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, apply: true })).requested, 5);
    assert.equal((await requestLegacyNeoDocumentCopies(db, storage, { ...actor, apply: true })).requested, 1);
    const requested = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_document_revisions WHERE id = ANY($1::text[]) AND status = 'replacement_requested'", [lost],
    );
    assert.equal(requested?.count, 11);
  });

  await t.test("a confirmed loss preserves terminal verdicts and a returned original can still be scanned", async () => {
    await db.execute(`UPDATE neo_document_revisions SET legacy_scan_retry_at = $2
      WHERE workspace_id = $1 AND legacy_loss_confirmed_at IS NOT NULL`, [actor.workspaceId, at(120)]);
    const verdicts = ["infected", "unsupported"] as const;
    const terminal = verdicts.map(() => randomUUID());
    for (const [index, revision] of terminal.entries()) {
      await seed(revision, `terminal_${index}`);
      await db.execute("UPDATE neo_document_revisions SET legacy_scan_reason = $2 WHERE id = $1", [revision, verdicts[index]]);
      objects.delete(key(revision));
    }
    const lost = { operator: actor.actorUserId, reason: "Synthetic confirmed loss", documentIds: terminal };
    const requested = await requestLegacyNeoDocumentCopies(db, storage, { ...actor, confirmedLoss: lost, apply: true });
    assert.equal(requested.requested, 2);
    assert.equal(requested.reasons.infected, 1);
    assert.equal(requested.reasons.unsupported, 1);
    for (const revision of terminal) objects.set(key(revision), syntheticPdf);
    await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, limit: 10 });
    for (const [index, revision] of terminal.entries()) {
      assert.deepEqual(await db.queryOne(
        "SELECT legacy_scan_reason, scan_state, status FROM neo_document_revisions WHERE id = $1", [revision],
      ), { legacy_scan_reason: verdicts[index], scan_state: null, status: "replacement_requested" });
    }
    const returned = randomUUID();
    await seed(returned, "returned_before_request");
    objects.delete(key(returned));
    let reads = 0;
    const returning = { async get(blobKey: string) {
      if (blobKey === key(returned) && ++reads === 2) objects.set(blobKey, syntheticPdf);
      return storage.get(blobKey);
    } };
    const result = await requestLegacyNeoDocumentCopies(db, returning, {
      ...actor, confirmedLoss: { ...lost, documentIds: [returned] }, apply: true,
    });
    assert.equal(result.requested, 0);
    assert.deepEqual(result.skipped, [{ documentId: returned, reason: "rescan_available" }]);
    await rescanLegacyNeoDocuments(db, { storage, inspect: clean }, { ...actor, limit: 10 });
    assert.deepEqual(await db.queryOne("SELECT scan_state, status FROM neo_document_revisions WHERE id = $1", [returned]),
      { scan_state: "accepted", status: "accepted" });
  });

});
