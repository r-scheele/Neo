import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  exportNeoDocumentChecklist, getEligibleNeoDocumentReminder, getNeoDocumentChecklist, getPublicNeoDocumentChecklist,
  handoffNeoDocumentReminder, listDueNeoDocumentReminders, listNeoDocumentsForReview, lookupNeoFormDocuments,
  openNeoDocumentRequest, purgeExpiredNeoDocuments, readNeoDocumentForReviewer, readPublicNeoDocument, reviewNeoDocument,
  sealNeoDocumentPolicy, uploadPublicNeoDocument,
} from "../src/neo-core/document-collection";
import { createNeoFormDraft, saveNeoFormDraft, savePublicNeoFormDraft, submitNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import {
  createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus, updateProgrammeSubmissionDraft,
} from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";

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
    await assert.rejects(uploadPublicNeoDocument(db, upload, { ...services, inspect: async () => "rejected" }), { code: "invalid_file" });
    assert.equal(readCount + writeCount, 0);
    const [firstDocument, retryReceipt] = await Promise.all([
      uploadPublicNeoDocument(db, upload, services),
      uploadPublicNeoDocument(concurrentDb, upload, services),
    ]);
    assert.deepEqual(retryReceipt, firstDocument);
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
    assert.equal((await eligible(laterReplacement.id))?.purpose, "replacement_requested");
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
    await db.execute("UPDATE neo_document_revisions SET created_at = $1 WHERE request_id = $2 AND operation_key = 'revoked-replacement'",
      [new Date(Date.now() - 16 * 60_000).toISOString(), request.requestId]);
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
      while (files.size !== 1) {
        assert.ok(performance.now() < deadline, "The worker removes the abandoned replacement blob.");
        await delay(25);
      }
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
    deleteBlocked = true;
    const purge = { workspaceId: workspace.id, now: new Date(Date.parse(secondDocument.validUntil) + 31 * 86_400_000).toISOString() };
    assert.deepEqual(await purgeExpiredNeoDocuments(db, storage, purge), { removed: 0, retry: 2 });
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
