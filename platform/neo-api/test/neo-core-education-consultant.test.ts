import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import {
  exportNeoDocumentChecklist, getEligibleNeoDocumentReminder, getPublicNeoDocumentChecklist,
  listDueNeoDocumentReminders, listNeoDocumentApplicants, listNeoDocumentsForReview, openNeoDocumentRequest, purgeExpiredNeoDocuments,
  readNeoDocumentForReviewer, readPublicNeoDocument, reviewNeoDocument, sealNeoDocumentPolicy, uploadPublicNeoDocument,
} from "../src/neo-core/document-collection";
import {
  createPublicNeoFormDraft, readNeoPublicRegistrationStatus, recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft,
} from "../src/neo-core/form-drafts";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createProgrammeInstance, getProgrammeSubmission, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import {
  educationChecklist, educationConsultantDefinition, educationDocumentPolicy, educationForm, educationReviewerPermissions,
} from "./neo-core-education-consultant-fixture";

const day = 86_400_000;

test("education consultant intake resumes uploads, routes review, and exports the accepted checklist", async (t) => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_155_${randomUUID().replaceAll("-", "")}`;
  let db = openDatabase(url, { schema, dropSchemaOnClose: false });
  t.after(async () => {
    try {
      await db.close();
    } finally {
      const cleanup = openDatabase(url, { schema, dropSchemaOnClose: true });
      try {
        await cleanup.query("SELECT 1");
      } finally {
        await cleanup.close();
      }
    }
  });
  await runMigrations(db);

  const expiresAt = new Date(Date.now() + day).toISOString();
  const owner = await createUser(db, { phoneNumber: "+2348015500001", name: "Education Consultant", roles: ["merchant_owner"] });
  const reviewer = await createUser(db, { phoneNumber: "+2348015500002", name: "Admissions Reviewer", roles: ["buyer"] });
  const outsider = await createUser(db, { phoneNumber: "+2348015500003", name: "Separate Consultant", roles: ["merchant_owner"] });

  async function createIntake(actorUserId: string, name: string) {
    const workspace = await createNeoWorkspace(db, { actorUserId, name, environment: "test" });
    return createIntakeInWorkspace({ workspaceId: workspace.id, actorUserId }, "education_applications");
  }

  async function createIntakeInWorkspace(staff: { workspaceId: string; actorUserId: string }, key: string) {
    const draft = await createNeoApplicationDraft(db, {
      ...staff, key, name: "Education Applications", definition: educationConsultantDefinition,
    });
    const application = { ...staff, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const { version } = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    await sealNeoDocumentPolicy(db, { ...staff, versionId: version.id, rules: educationDocumentPolicy });
    const instance = await createProgrammeInstance(db, { ...application, key: `${key}_autumn`, name: "Autumn Intake" });
    await transitionProgrammeInstanceStatus(db, { ...staff, instanceId: instance.id, to: "open" });
    return { staff, definitionId: draft.id, scope: { workspaceId: staff.workspaceId, instanceId: instance.id } };
  }

  const intake = await createIntake(owner.id, "Education Consultancy");
  const { staff, scope, definitionId } = intake;
  const foreign = await createIntake(outsider.id, "Separate Education Consultancy");
  const role = await createNeoWorkspaceRole(db, {
    ...staff, key: "document_reviewer", name: "Document reviewer", permissions: educationReviewerPermissions,
  });
  const invite = await createNeoWorkspaceInvitation(db, {
    ...staff, roleKey: role.key, invitedPhoneNumber: "+2348015500002", expiresAt,
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invite.token });

  async function startApplicant(intake: typeof foreign, name: string) {
    const link = await issueNeoPublicAccessToken(db, {
      ...intake.staff, scopeType: "programme", scopeRef: intake.scope.instanceId,
      capabilities: ["form.submit"], expiresAt, maxUses: 1,
    });
    const registration = await createPublicNeoFormDraft(db, {
      ...intake.scope, pageKey: educationForm.pageKey, formKey: educationForm.formKey,
      token: link.token, operationKey: randomUUID(), secret: "synthetic-education-registration-session-key",
    });
    const submission = { ...intake.scope, submissionId: registration.submissionId };
    const form = { ...submission, token: registration.formToken };
    await savePublicNeoFormDraft(db, {
      ...form, expectedRevision: 1, answers: { [educationForm.sectionKey]: { applicant_name: name } },
    });
    const opened = await openNeoDocumentRequest(db, intake.staff.actorUserId, submission);
    const request = { ...submission, requestId: opened.requestId };
    const grant = await issueNeoPublicAccessToken(db, {
      ...intake.staff, scopeType: "document_request", scopeRef: opened.requestId,
      capabilities: ["status.read_own", "document.upload", "document.download_own"], expiresAt,
    });
    return { name, registration, form, request, grant, publicRequest: { ...request, token: grant.token } };
  }

  // Complete the middle submission so the incomplete filter must continue across a skipped row.
  const localApplicants = [
    await startApplicant(intake, "Amara Okafor"),
    await startApplicant(intake, "Tomi Ade"),
    await startApplicant(intake, "Kemi Bello"),
  ].sort((a, b) => a.request.submissionId.localeCompare(b.request.submissionId));
  const [otherApplicant, applicant, lastApplicant] = localApplicants;
  const foreignApplicant = await startApplicant(foreign, "Zainab Bello");
  const { request, publicRequest } = applicant;
  const checklist = () => getPublicNeoDocumentChecklist(db, publicRequest);
  assert.deepEqual((await checklist()).checklist.map(({ fieldKey, label, required, status }) => [fieldKey, label, required, status]),
    educationChecklist.map(([key, label]) => [key, label, true, "missing"]));

  async function due(now: string) {
    const reminders = await listDueNeoDocumentReminders(db, { workspaceId: scope.workspaceId, now, limit: 100 });
    return (await Promise.all(reminders.map((reminder) => getEligibleNeoDocumentReminder(db, reminder))))
      .flatMap((reminder) => reminder ? [reminder] : []);
  }
  const beforeRestart = await due(new Date().toISOString());
  assert.equal(beforeRestart.length, 21);
  for (const { request: { requestId: id } } of localApplicants) {
    assert.deepEqual(beforeRestart.filter(({ requestId }) => requestId === id).map(({ fieldKey, purpose }) => [fieldKey, purpose]).sort(),
      educationChecklist.map(([fieldKey]) => [fieldKey, "missing"]));
  }

  const files = new Map<string, Buffer>();
  const storage: UploadStorage = {
    async put(key, file) { files.set(key, file.data); },
    async get(key) {
      const data = files.get(key);
      if (!data) throw Object.assign(new Error("Missing synthetic file"), { code: "ENOENT" });
      return data;
    },
    async remove(key) { assert.equal(files.delete(key), true); },
  };
  const services = { storage, inspect: async () => "accepted" as const };
  function uploadInput(target: typeof publicRequest, fieldKey: string, expectedRevisionId?: string) {
    const operationKey = randomUUID();
    return {
      ...target, fieldKey, operationKey, expectedRevisionId,
      file: { fileName: `${fieldKey}.pdf`, contentType: "application/pdf", data: Buffer.from(`%PDF-1.7\nSynthetic file ${operationKey}`) },
    };
  }
  const passport = "international_passport";
  const original = uploadInput(publicRequest, passport);
  for (const target of [otherApplicant, foreignApplicant]) {
    await assert.rejects(getPublicNeoDocumentChecklist(db, { ...target.request, token: applicant.grant.token }), { code: "invalid_token" });
    await assert.rejects(uploadPublicNeoDocument(db, { ...original, ...target.request }, services), { code: "invalid_token" });
  }
  await assert.rejects(uploadPublicNeoDocument(db, { ...original, token: applicant.registration.statusToken }, services), { code: "invalid_token" });
  await assert.rejects(uploadPublicNeoDocument(db, {
    ...original, file: { ...original.file, data: Buffer.from("Not a PDF") },
  }, services), { code: "invalid_file" });
  assert.equal(files.size, 0);
  const first = await uploadPublicNeoDocument(db, original, services);
  const foreignFile = await uploadPublicNeoDocument(db, uploadInput(foreignApplicant.publicRequest, passport), services);
  const firstRead = { ...publicRequest, documentId: first.documentId };
  assert.deepEqual((await readPublicNeoDocument(db, storage, firstRead)).data, original.file.data);

  await db.close();
  db = openDatabase(url, { schema, dropSchemaOnClose: false });
  assert.deepEqual((await recoverNeoFormDraft(db, applicant.form)).answers, {
    [educationForm.sectionKey]: { applicant_name: applicant.name },
  });
  assert.equal((await checklist()).checklist.find(({ fieldKey }) => fieldKey === passport)?.status, "awaiting_review");
  assert.deepEqual((await due(new Date().toISOString())).map(({ reminderId }) => reminderId).sort(),
    beforeRestart.filter(({ requestId, fieldKey }) => requestId !== request.requestId || fieldKey !== passport)
      .map(({ reminderId }) => reminderId).sort());
  const review = {
    ...request, documentId: first.documentId, expectedStatus: "awaiting_review", expectedReviewSequence: 0,
    decision: "replacement_requested",
  } as const;
  await assert.rejects(reviewNeoDocument(db, outsider.id, review), { code: "not_found" });
  await assert.rejects(exportNeoDocumentChecklist(db, outsider.id, request), { code: "not_found" });
  await assert.rejects(listNeoDocumentApplicants(db, outsider.id, scope), { code: "not_found" });
  await assert.rejects(listNeoDocumentApplicants(db, reviewer.id, foreign.scope), { code: "not_found" });
  await assert.rejects(listNeoDocumentApplicants(db, reviewer.id, {
    ...scope, instanceId: foreign.scope.instanceId,
  }), { code: "not_found" });
  await assert.rejects(readNeoDocumentForReviewer(db, storage, reviewer.id, {
    ...foreignApplicant.request, documentId: foreignFile.documentId,
  }), { code: "not_found" });
  const readOnly = await createNeoWorkspaceRole(db, {
    ...staff, key: "document_reader", name: "Document reader", permissions: ["document.read"],
  });
  const readOnlyInvite = await createNeoWorkspaceInvitation(db, {
    ...staff, roleKey: readOnly.key, invitedPhoneNumber: "+2348015500003", expiresAt,
    scopes: [{ type: "application", ref: definitionId }],
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: outsider.id, token: readOnlyInvite.token });
  await assert.rejects(reviewNeoDocument(db, outsider.id, review), { code: "forbidden" });
  const secondIntake = await createIntakeInWorkspace(staff, "second_education_application");
  assert.notEqual(secondIntake.definitionId, definitionId);
  assert.deepEqual(await listNeoDocumentApplicants(db, owner.id, secondIntake.scope), { items: [], nextCursor: undefined });
  await assert.rejects(listNeoDocumentApplicants(db, outsider.id, secondIntake.scope), { code: "forbidden" });
  const programmeReader = await createUser(db, { phoneNumber: "+2348015500004", name: "Programme Reader", roles: ["buyer"] });
  const programmeRole = await createNeoWorkspaceRole(db, {
    ...staff, key: "programme_reader", name: "Programme reader", permissions: ["programme.read"],
  });
  const programmeInvite = await createNeoWorkspaceInvitation(db, {
    ...staff, roleKey: programmeRole.key, invitedPhoneNumber: "+2348015500004", expiresAt,
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: programmeReader.id, token: programmeInvite.token });
  await assert.rejects(listNeoDocumentApplicants(db, programmeReader.id, scope), { code: "forbidden" });
  assert.deepEqual((await listNeoDocumentsForReview(db, reviewer.id, scope)).items.map(({ submissionId, documentId }) => [submissionId, documentId]),
    [[request.submissionId, first.documentId]]);
  assert.deepEqual((await readNeoDocumentForReviewer(db, storage, reviewer.id, firstRead)).data, original.file.data);
  assert.equal((await reviewNeoDocument(db, reviewer.id, review)).status, "replacement_requested");
  assert.equal((await checklist()).checklist.find(({ fieldKey }) => fieldKey === passport)?.status, "replacement_requested");
  assert.ok((await due(new Date().toISOString())).some(({ requestId, fieldKey, purpose }) =>
    requestId === request.requestId && fieldKey === passport && purpose === "replacement_requested"));
  const replaced = await uploadPublicNeoDocument(db, uploadInput(publicRequest, passport, first.documentId), services);
  assert.notEqual(replaced.documentId, first.documentId);
  const currentRead = { ...publicRequest, documentId: replaced.documentId };
  const foreignRead = { ...foreignApplicant.publicRequest, documentId: foreignFile.documentId };
  assert.ok((await readPublicNeoDocument(db, storage, currentRead)).data.length);
  assert.ok((await readPublicNeoDocument(db, storage, foreignRead)).data.length);
  await assert.rejects(readPublicNeoDocument(db, storage, {
    ...currentRead, token: otherApplicant.grant.token,
  }), { code: "invalid_token" });
  await assert.rejects(readPublicNeoDocument(db, storage, {
    ...foreignRead, token: applicant.grant.token,
  }), { code: "invalid_token" });
  const uploadOnly = await issueNeoPublicAccessToken(db, {
    ...staff, scopeType: "document_request", scopeRef: request.requestId, capabilities: ["document.upload"], expiresAt,
  });
  await assert.rejects(readPublicNeoDocument(db, storage, { ...currentRead, token: uploadOnly.token }), { code: "invalid_token" });
  const downloadOnly = await issueNeoPublicAccessToken(db, {
    ...staff, scopeType: "document_request", scopeRef: request.requestId, capabilities: ["document.download_own"], expiresAt,
  });
  const revocableRead = { ...currentRead, token: downloadOnly.token };
  assert.deepEqual((await readPublicNeoDocument(db, storage, revocableRead)).data,
    (await readPublicNeoDocument(db, storage, currentRead)).data);
  await revokeNeoPublicAccessToken(db, { ...staff, tokenId: downloadOnly.record.id });
  await assert.rejects(readPublicNeoDocument(db, storage, revocableRead), { code: "invalid_token" });
  assert.ok((await readPublicNeoDocument(db, storage, currentRead)).data.length);
  await assert.rejects(readPublicNeoDocument(db, storage, firstRead), { code: "not_found" });
  assert.equal((await due(new Date().toISOString())).some(({ purpose }) => purpose === "replacement_requested"), false);

  const uploaded = [replaced];
  for (const [fieldKey] of educationChecklist) {
    if (fieldKey !== passport) uploaded.push(await uploadPublicNeoDocument(db, uploadInput(publicRequest, fieldKey), services));
  }
  const queue = await listNeoDocumentsForReview(db, reviewer.id, scope);
  assert.deepEqual(queue.items.map(({ documentId }) => documentId).sort(), uploaded.map(({ documentId }) => documentId).sort());
  for (const document of queue.items) {
    await reviewNeoDocument(db, reviewer.id, {
      ...request, documentId: document.documentId, expectedStatus: "awaiting_review",
      expectedReviewSequence: document.reviewSequence, decision: "accepted",
    });
  }
  await db.close();
  db = openDatabase(url, { schema, dropSchemaOnClose: false });
  assert.deepEqual((await listNeoDocumentsForReview(db, reviewer.id, scope)).items, []);
  const completed = await exportNeoDocumentChecklist(db, owner.id, request);
  const other = await exportNeoDocumentChecklist(db, owner.id, otherApplicant.request);
  const byField = new Map(uploaded.map((document) => [document.fieldKey, document]));
  const exportedDocuments = educationChecklist.map(([fieldKey, label]) => ({ fieldKey, label, required: true }));
  const versionId = (await checklist()).versionId;
  assert.deepEqual(completed, {
    requestId: request.requestId, submissionId: request.submissionId, versionId,
    documents: exportedDocuments.map((field) => ({
      ...field, status: "accepted", documentId: byField.get(field.fieldKey)?.documentId,
      validUntil: byField.get(field.fieldKey)?.validUntil,
    })),
  });
  assert.deepEqual(other, {
    requestId: otherApplicant.request.requestId, submissionId: otherApplicant.request.submissionId, versionId,
    documents: exportedDocuments.map((field) => ({ ...field, status: "missing" })),
  });

  const summary = ({ requestId, submissionId }: typeof request, completion: "complete" | "incomplete") =>
    ({ requestId, submissionId, completion });
  const completeItem = summary(request, "complete");
  const incompleteItem = summary(otherApplicant.request, "incomplete");
  const lastItem = summary(lastApplicant.request, "incomplete");
  assert.deepEqual(await listNeoDocumentApplicants(db, outsider.id, scope),
    { items: [incompleteItem, completeItem, lastItem], nextCursor: undefined });
  assert.deepEqual(await listNeoDocumentApplicants(db, reviewer.id, { ...scope, limit: 2 }),
    { items: [incompleteItem, completeItem], nextCursor: completeItem.submissionId });
  assert.deepEqual(await listNeoDocumentApplicants(db, reviewer.id, { ...scope, limit: 2, after: completeItem.submissionId }),
    { items: [lastItem], nextCursor: undefined });

  const incompletePage = { ...scope, completion: "incomplete", limit: 1 } as const;
  const firstPage = await listNeoDocumentApplicants(db, outsider.id, incompletePage);
  assert.deepEqual(firstPage, { items: [incompleteItem], nextCursor: incompleteItem.submissionId });
  const secondPage = await listNeoDocumentApplicants(db, outsider.id, { ...incompletePage, after: firstPage.nextCursor });
  assert.deepEqual(secondPage, { items: [], nextCursor: completeItem.submissionId });
  assert.deepEqual(await listNeoDocumentApplicants(db, outsider.id, { ...incompletePage, after: secondPage.nextCursor }),
    { items: [lastItem], nextCursor: undefined });

  const completePage = { ...scope, completion: "complete", limit: 1 } as const;
  const firstCompletePage = await listNeoDocumentApplicants(db, reviewer.id, completePage);
  assert.deepEqual(firstCompletePage, { items: [], nextCursor: incompleteItem.submissionId });
  const secondCompletePage = await listNeoDocumentApplicants(db, reviewer.id, { ...completePage, after: firstCompletePage.nextCursor });
  assert.deepEqual(secondCompletePage, { items: [completeItem], nextCursor: completeItem.submissionId });
  assert.deepEqual(await listNeoDocumentApplicants(db, reviewer.id, { ...completePage, after: secondCompletePage.nextCursor }),
    { items: [], nextCursor: undefined });
  assert.deepEqual(await listNeoDocumentApplicants(db, outsider.id, { ...foreign.scope, completion: "complete" }),
    { items: [], nextCursor: undefined });
  assert.deepEqual(await listNeoDocumentApplicants(db, outsider.id, { ...foreign.scope, completion: "incomplete" }),
    { items: [summary(foreignApplicant.request, "incomplete")], nextCursor: undefined });
  await assert.rejects(listNeoDocumentApplicants(db, reviewer.id, { ...scope, limit: 0 }), { code: "conflict" });

  const secondApplicant = await startApplicant(secondIntake, "Ife Musa");
  const workspaceProgramme = ({ workspaceId, instanceId }: typeof scope) => `/workspace/programmes/${workspaceId}/${instanceId}`;
  const applicantsPath = (target: typeof scope) => `${workspaceProgramme(target)}/document-checklists/applicants`;
  const download = (target: typeof request) => `${applicantsPath(target)}/${target.submissionId}/${target.requestId}`;
  const env = {
    APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9355", AUTH_SESSION_SECRET: "synthetic-education-portal-secret",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  };
  async function cookieFor(phoneNumber: string) {
    const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber });
    const { token } = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
    return homesMobileSessionCookie(token).split(";")[0];
  }
  const ownerCookie = await cookieFor(owner.phoneNumber);
  const reviewerCookie = await cookieFor(reviewer.phoneNumber);
  const scopedReaderCookie = await cookieFor(outsider.phoneNumber);
  const programmeCookie = await cookieFor(programmeReader.phoneNumber);
  const readWeb = async (path: string, cookie?: string) => {
    const response = await webResponseForRequest(db, env, "GET", path, undefined, { cookie });
    assert.ok(response);
    return { ...response, html: String(response.body) };
  };
  const listPath = applicantsPath(scope);
  const entry = await readWeb(`${workspaceProgramme(scope)}/${educationForm.pageKey}`, ownerCookie);
  assert.equal(entry.status, 200);
  assert.ok(entry.html.includes(`href="${listPath}">Applicant documents`));

  const workspaceEntry = await readWeb("/workspace", scopedReaderCookie);
  assert.equal(workspaceEntry.status, 200);
  assert.equal(workspaceEntry.headers?.["Cache-Control"], "private, no-store");
  const applicantLinks = (html: string) => [...html.matchAll(/href="([^"]+)">Applicant documents<\/a>/g)].map((match) => match[1]);
  assert.deepEqual(applicantLinks(workspaceEntry.html).sort(), [listPath, applicantsPath(foreign.scope)].sort());
  assert.ok(!workspaceEntry.html.includes(secondIntake.scope.instanceId));
  const reviewerEntry = await readWeb("/workspace", reviewerCookie);
  assert.equal(reviewerEntry.status, 200);
  assert.deepEqual(applicantLinks(reviewerEntry.html).sort(), [listPath, applicantsPath(secondIntake.scope)].sort());
  assert.ok(!reviewerEntry.html.includes(foreign.scope.workspaceId));
  assert.equal((await readWeb("/workspace")).status, 401);
  const programmeEntry = await readWeb("/workspace", programmeCookie);
  assert.equal(programmeEntry.status, 200);
  assert.deepEqual(applicantLinks(programmeEntry.html), []);
  assert.match(programmeEntry.html, /No applicant document lists/);
  const programmePage = `${workspaceProgramme(scope)}/${educationForm.pageKey}`;
  assert.equal((await readWeb(programmePage, scopedReaderCookie)).status, 404);
  assert.equal((await readWeb(programmePage, reviewerCookie)).status, 404);
  assert.equal((await readWeb(programmePage, programmeCookie)).status, 200);

  const all = await readWeb(applicantLinks(workspaceEntry.html).find((href) => href === listPath)!, scopedReaderCookie);
  assert.equal(all.status, 200);
  for (const item of [incompleteItem, completeItem, lastItem]) assert.ok(all.html.includes(item.submissionId));
  const filterAction = all.html.match(/<form action="([^"]+)" method="get">/)?.[1];
  assert.equal(filterAction, listPath);
  const filtered = await readWeb(`${filterAction}?completion=complete&limit=1`, scopedReaderCookie);
  const nextLink = (html: string) => html.match(/href="([^"]+)">Next page<\/a>/)?.[1]?.replaceAll("&amp;", "&");
  assert.equal(filtered.status, 200);
  assert.match(filtered.html, /No matches on this page/);
  assert.ok(!filtered.html.includes(download(otherApplicant.request)));
  const next = nextLink(filtered.html);
  assert.equal(next, `${listPath}?completion=complete&limit=1&after=${incompleteItem.submissionId}`);
  const matched = await readWeb(next, scopedReaderCookie);
  assert.equal(matched.status, 200);
  assert.match(matched.html, /value="complete" selected/);
  assert.ok(matched.html.includes(download(request)));
  assert.ok(!matched.html.includes(download(lastApplicant.request)));
  const last = nextLink(matched.html);
  assert.equal(last, `${listPath}?completion=complete&limit=1&after=${completeItem.submissionId}`);
  const terminal = await readWeb(last, scopedReaderCookie);
  assert.match(terminal.html, /No matching applicants on this page/);
  assert.equal(nextLink(terminal.html), undefined);
  assert.equal((await readWeb(`${listPath}?completion=incomplete`, scopedReaderCookie)).html.includes(download(request)), false);
  for (const query of ["limit=101", "limit=0", "after=invalid", "completion=pending"]) {
    assert.equal((await readWeb(`${listPath}?${query}`, scopedReaderCookie)).status, 400);
  }

  const exportLink = matched.html.match(/href="([^"]+)">Export checklist<\/a>/)?.[1];
  assert.equal(exportLink, download(request));
  const exported = await readWeb(exportLink, scopedReaderCookie);
  assert.equal(exported.status, 200);
  assert.equal(exported.contentType, "application/json; charset=utf-8");
  assert.equal(exported.headers?.["Content-Disposition"], 'attachment; filename="document-checklist.json"');
  assert.equal(exported.headers?.["Cache-Control"], "private, no-store");
  assert.deepEqual(JSON.parse(exported.html), completed);
  for (const path of [listPath, download(request)]) {
    assert.equal((await readWeb(path)).status, 401);
    assert.equal((await readWeb(path, programmeCookie)).status, 404);
  }
  for (const path of [applicantsPath(secondIntake.scope), download(secondApplicant.request)]) {
    assert.equal((await readWeb(path, ownerCookie)).status, 200);
    assert.equal((await readWeb(path, scopedReaderCookie)).status, 404);
  }
  for (const path of [applicantsPath(foreign.scope), download(foreignApplicant.request)]) {
    const denied = await readWeb(path, ownerCookie);
    assert.equal(denied.status, 404);
    assert.ok(!denied.html.includes(foreignApplicant.request.submissionId));
  }
  assert.equal((await readWeb(download({ ...request, requestId: otherApplicant.request.requestId }), scopedReaderCookie)).status, 404);

  assert.deepEqual((await checklist()).checklist.map(({ documentId, status }) => [documentId, status]),
    completed.documents.map(({ documentId, status }) => [documentId, status]));
  const draft = await recoverNeoFormDraft(db, applicant.form);
  const attached = await savePublicNeoFormDraft(db, {
    ...applicant.form, expectedRevision: draft.revision,
    answers: { [educationForm.sectionKey]: {
      applicant_name: applicant.name, ...Object.fromEntries(uploaded.map(({ fieldKey, documentId }) => [fieldKey, documentId])),
    } },
  });
  await submitPublicNeoFormDraft(db, { ...applicant.form, expectedRevision: attached.revision });
  assert.equal((await readNeoPublicRegistrationStatus(db, { ...scope, submissionId: request.submissionId,
    token: applicant.registration.statusToken })).status, "submitted");
  assert.equal((await getProgrammeSubmission(db, { ...staff, submissionId: request.submissionId })).status, "submitted");
  await assert.rejects(getProgrammeSubmission(db, { ...foreign.staff, submissionId: request.submissionId }), { code: "not_found" });

  const warningAt = Date.parse(replaced.validUntil) - 7 * day;
  const passportReminders = async (now: number) => (await due(new Date(now).toISOString()))
    .filter(({ requestId, fieldKey }) => requestId === request.requestId && fieldKey === passport).map(({ purpose }) => purpose);
  assert.deepEqual(await passportReminders(warningAt - 1), []);
  assert.deepEqual(await passportReminders(warningAt), ["expires_soon"]);
  assert.deepEqual(await passportReminders(Date.parse(replaced.validUntil)), ["missing"]);
  const retainedKey = `neo-core/${scope.workspaceId}/documents/${replaced.documentId}`;
  const foreignKey = `neo-core/${foreign.scope.workspaceId}/documents/${foreignFile.documentId}`;
  assert.ok(files.has(retainedKey));
  t.mock.timers.enable({ apis: ["Date"], now: new Date(replaced.validUntil) });
  try {
    await assert.rejects(readNeoDocumentForReviewer(db, storage, reviewer.id, {
      ...request, documentId: replaced.documentId,
    }), { code: "not_found" });
    assert.deepEqual(await listNeoDocumentApplicants(db, reviewer.id, { ...scope, completion: "complete" }),
      { items: [], nextCursor: undefined });
  } finally {
    t.mock.timers.reset();
  }
  const cutoff = ({ validUntil }: typeof replaced) => Date.parse(validUntil) + 30 * day;
  const revisions = [first, ...uploaded];
  const purge = (now: number) => purgeExpiredNeoDocuments(db, storage, {
    workspaceId: scope.workspaceId, now: new Date(now).toISOString(),
  });
  const firstCutoff = Math.min(...revisions.map(cutoff));
  assert.deepEqual(await purge(firstCutoff - 1), { removed: 0, retry: 0 });
  const dueAtCutoff = revisions.filter((revision) => cutoff(revision) === firstCutoff);
  assert.deepEqual(await purge(firstCutoff), { removed: dueAtCutoff.length, retry: 0 });
  for (const revision of revisions) {
    assert.equal(files.has(`neo-core/${scope.workspaceId}/documents/${revision.documentId}`), cutoff(revision) > firstCutoff);
  }
  assert.deepEqual(await purge(Math.max(...revisions.map(cutoff))), { removed: revisions.length - dueAtCutoff.length, retry: 0 });
  assert.deepEqual([...files.keys()], [foreignKey]);
  await assert.rejects(readNeoDocumentForReviewer(db, storage, reviewer.id, { ...request, documentId: replaced.documentId }), { code: "not_found" });
  assert.equal((await checklist()).checklist.find(({ fieldKey }) => fieldKey === passport)?.status, "missing");
  await revokeNeoPublicAccessToken(db, { ...staff, tokenId: applicant.grant.record.id });
  await assert.rejects(getPublicNeoDocumentChecklist(db, publicRequest), { code: "invalid_token" });
  await assert.rejects(uploadPublicNeoDocument(db, uploadInput(publicRequest, passport), services), { code: "invalid_token" });

  const audit = await listNeoWorkspaceAuditEvents(db, { ...staff, limit: 100 });
  for (const [action, subjectId] of [
    ["neo.document.uploaded", first.documentId], ["neo.document.reviewed", first.documentId],
    ["neo.document.uploaded", replaced.documentId], ["neo.document.reviewed", replaced.documentId],
    ["neo.document_checklist.exported", request.requestId], ["neo.document.purged", replaced.documentId],
  ]) {
    assert.ok(audit.some((event) => event.action === action && event.subjectId === subjectId), action);
  }
  assert.equal((await verifyNeoWorkspaceAuditChain(db, staff)).valid, true);
});
