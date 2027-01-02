import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { webResponseForRequest } from "../src/entry/web";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import { planNeoApplicationEdit, requestsUnpaidReport } from "../src/neo-core/application-edit-request";
import { createNeoApplicationDraft, publishNeoApplicationDefinition, replayNeoApplicationDefinitionVersion, updateNeoApplicationDraft } from "../src/neo-core/application-lifecycle";
import { getNeoRegistrationDocuments, sealNeoDocumentPolicy } from "../src/neo-core/document-collection";
import { createPublicNeoFormDraft, uploadPublicNeoFormDocument } from "../src/neo-core/form-drafts";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { educationConsultantDefinition, educationDocumentPolicy, educationForm } from "../src/neo-core/education-consultant";
import { createProgrammeInstance, getProgrammeInstance, getProgrammeSubmission, recordProgrammePaymentEvent, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { editionFixture, editTestEnv, seedApplicationEditor, seedApplicationFinance, syntheticSeller } from "./fixtures/neo-application-editing";

import { assertNeoPageBudget } from "./neo-core-web-budget-fixture";

test("structured edits derive their targets and warnings from the published definition", () => {
  const definition = editionFixture();
  const { digestSha256: digest } = compileNeoApplicationDefinition(definition);
  const base = {
    definition, digest, formKey: definition.forms[0]!.key, timezone: "Africa/Lagos",
    now: Date.parse("2026-12-17T16:00:00Z"),
  };
  const plan = (request: string) => planNeoApplicationEdit({ ...base, request });
  const added = plan("Add an accommodation question.");
  assert.ok(added.definition.records[0]!.fields.some(({ key, required }) => key === "accommodation" && !required));
  assert.deepEqual(added.affectedPages.map(({ key }) => key), ["registration"]);
  assert.deepEqual(added.migrationPaths, []);
  const optional = plan("Make photograph optional");
  assert.equal(optional.definition.records[0]!.fields.find(({ key }) => key === "photograph")?.required, false);
  assert.deepEqual(optional.migrationPaths, []);
  const removed = plan("Remove qualification field");
  assert.ok(!removed.definition.forms[0]!.sections[0]!.fields.includes("qualification"));
  assert.ok(removed.definition.records[0]!.fields.some(({ key }) => key === "qualification"));
  assert.deepEqual(removed.migrationPaths, ["forms.team_registration.sections.team_details.fields.qualification"]);
  const conditional = plan("Conditional school details for students");
  assert.deepEqual(conditional.definition.records[0]!.fields.find(({ key }) => key === "school_details")?.visibleWhen,
    { field: "applicant_type", op: "equals", value: "student" });
  assert.deepEqual(conditional.migrationPaths, ["records.team.fields.school_details.visibleWhen"]);
  assert.equal(plan("Close registration next Friday 6 pm").definition.capacity.registrationClosesAt, "2026-12-18T17:00:00.000Z");
  assert.equal(planNeoApplicationEdit({
    ...base, timezone: "America/New_York", now: Date.parse("2026-10-30T22:00:00Z"), request: "Close registration next Friday 6 pm",
  }).definition.capacity.registrationClosesAt, "2026-11-06T23:00:00.000Z");
  assert.throws(() => plan("Close registration 2027-02-30T18:00Z"), /future closing time/);
  const capacity = plan("Increase capacity to 50 teams");
  assert.equal(capacity.definition.capacity.maxRecords, 50);
  assert.equal(capacity.definition.capacity.maxAmountMinorUnits, definition.capacity.maxAmountMinorUnits);
  assert.deepEqual(capacity.compatibility.incompatiblePaths, ["capacity"]);
  assert.deepEqual(capacity.migrationPaths, []);
  assert.throws(() => plan("Increase capacity to 50 students"), /team registrations/i);
  assert.throws(() => plan("Add an accommodation question and remove qualification"), /one change/);
  assert.equal(requestsUnpaidReport("show everyone who has not completed payment"), true);
  assert.equal(requestsUnpaidReport("show unpaid participants and remove qualification"), false);
});

test("seller edit route protects confirmation, keeps old submissions, and reports without publication", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("The edit route must not contact a provider"));
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const { target, challenge, version, instance, submission, programme, addSubmission, formKey } = await seedApplicationEditor(db);
  const login = async (start: typeof challenge) => sellerSessionCookie(
    await verifySellerAuthChallenge(db, (await start()).token), editTestEnv.AUTH_SESSION_SECRET,
  );
  const cookie = await login(challenge);
  const otherCookie = await login((await syntheticSeller(db, "+2348015100002", "Other seller")).challenge);
  const readerCookie = await login((await seedApplicationFinance(db, target)).challenge);
  const workspaceBase = `/seller/programmes/${target.workspaceId}`;
  const base = `${workspaceBase}/definitions/${target.definitionId}/edit`;
  const reportHref = `${workspaceBase}/definitions/${target.definitionId}/payments`;
  const read = (path: string, cookie: string) => webResponseForRequest(db, editTestEnv, "GET", path, "", { cookie });
  const get = (path = "", session = cookie) => webResponseForRequest(db, editTestEnv, "GET", base + path, "", { cookie: session });
  const post = (step: string, payload: unknown, session = cookie) =>
    webResponseForRequest(db, editTestEnv, "POST", `${base}/${step}`, JSON.stringify(payload), {
      cookie: session, contentType: "application/json",
    });
  const state = () => db.queryOne(
    "SELECT latest_version_id, draft_digest_sha256, form_publish_requires_confirmation FROM neo_application_definitions WHERE id = $1",
    [target.definitionId],
  );
  const baseline = await state();
  assert.equal((await get())?.status, 200);
  assert.equal((await get("", ""))?.status, 401);
  assert.equal((await get("", readerCookie))?.status, 403);
  const generated = await read(`${workspaceBase}/${instance.id}/edit`, readerCookie);
  assert.equal(generated?.status, 200, String(generated?.body));
  assert.match(String(generated?.body), /Student enrolment/);
  assert.ok(String(generated?.body).includes(`href="${reportHref}"`));
  assert.equal((await read(reportHref, ""))?.status, 401);
  assert.equal((await read(reportHref, otherCookie))?.status, 403);
  assert.equal((await read(`${reportHref}?offset=0`, otherCookie))?.status, 403);
  const reportEntry = await read(reportHref, readerCookie);
  assert.equal(reportEntry?.status, 200);
  assert.ok(String(reportEntry?.body).includes(`href="${reportHref}?offset=0"`));
  const request = "Make photograph optional";
  const json = (response: Awaited<ReturnType<typeof post>>) => JSON.parse(String(response?.body));
  const previewRequest = { request, formKey };
  assert.equal((await post("preview", previewRequest, otherCookie))?.status, 403);
  assert.equal((await post("preview", previewRequest, readerCookie))?.status, 403);
  const review = json(await post("preview", previewRequest));
  assert.equal(review.kind, "preview");
  await db.execute("UPDATE neo_workspaces SET locale = 'ha-NG' WHERE id = $1", [target.workspaceId]);
  const reviewPage = await webResponseForRequest(db, {
    ...editTestEnv, NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({ draftHausaWorkspaces: [target.workspaceId] }),
  }, "POST", `${base}/preview`,
    new URLSearchParams(previewRequest).toString(), { cookie, contentType: "application/x-www-form-urlencoded" });
  assert.equal(reviewPage?.status, 200);
  assert.equal(reviewPage.compress, false);
  assert.equal(reviewPage?.headers?.["Content-Language"], "ha-NG");
  assert.match(reviewPage?.headers?.["Cache-Control"] ?? "", /no-store, no-transform/);
  assert.match(String(reviewPage?.body), /Duba canjin aikace-aikace/);
  assertNeoPageBudget(String(reviewPage?.body), 4_500, 2_000);
  await db.execute("UPDATE neo_workspaces SET locale = 'en-NG' WHERE id = $1", [target.workspaceId]);
  const publish = { ...previewRequest, ...review.publish };
  assert.equal((await post("publish", publish, readerCookie))?.status, 403);
  assert.equal((await post("publish", { ...publish, action: "decline" }))?.status, 409);
  assert.equal((await post("publish", publish, await login(challenge)))?.status, 409);
  assert.equal((await post("publish", publish, otherCookie))?.status, 403);
  assert.equal((await post("publish", { ...publish, token: publish.token.replace(/^\d+/, String(Date.now() - 60_000)) }))?.status, 409);
  assert.equal((await post("publish", { ...publish, request: "Add an accommodation question" }))?.status, 409);
  const removal = { request: "Remove qualification field", formKey };
  const blocked = json(await post("preview", removal));
  assert.ok(blocked.migrationPaths.length);
  assert.equal(blocked.publish, undefined);
  assert.equal((await post("publish", { ...publish, ...removal }))?.status, 409);
  assert.deepEqual(await state(), baseline);

  const paid = await addSubmission("Sade Bello");
  await recordProgrammePaymentEvent(db, {
    ...programme, submissionId: paid.id, providerEventKey: "synthetic-academy-payment",
    status: "verified", amountMinorUnits: 15_000_000, currency: "NGN",
  });
  const reportInput = { request: "Show everyone who has not completed payment", formKey };
  const report = json(await post("preview", reportInput));
  assert.equal(report.kind, "report");
  assert.deepEqual(report.rows.map(({ id }: { id: string }) => id), [submission.id]);
  assert.equal(report.publish, undefined);
  assert.equal((await post("preview", reportInput, otherCookie))?.status, 403);
  assert.deepEqual(json(await post("preview", reportInput, readerCookie)).rows, report.rows);
  const reportPage = await read(`${reportHref}?offset=0`, readerCookie);
  assert.equal(reportPage?.status, 200);
  assert.match(String(reportPage?.body), new RegExp(submission.id));
  assert.doesNotMatch(String(reportPage?.body), new RegExp(paid.id + "|Ada Okafor|Publish changes|Back to application editing"));
  assert.ok(String(reportPage?.body).includes(`href="${reportHref}">Back to incomplete payments`));
  assert.equal((await read(`${reportHref}?offset=10001`, readerCookie))?.status, 400);
  const previousPage = await read(`${reportHref}?offset=100`, readerCookie);
  assert.equal(previousPage?.status, 200);
  assert.ok(String(previousPage?.body).includes(`href="${reportHref}?offset=0">Previous results`));
  assert.equal((await post("preview", { ...reportInput, request: "Show unpaid participants and remove qualification" }))?.status, 400);
  assert.deepEqual(await state(), baseline);

  const competing = { request: "Add an accommodation question", formKey };
  const stale = { ...competing, ...json(await post("preview", competing)).publish };
  const result = await post("publish", publish);
  assert.equal(result?.status, 201, String(result?.body));
  assert.equal(json(result).versionNumber, 2);
  assert.notEqual(json(result).versionId, version.id);
  assert.equal((await post("publish", stale))?.status, 409);
  assert.equal((await post("publish", publish))?.status, 400);
  const old = await replayNeoApplicationDefinitionVersion(db, {
    actorUserId: target.actorUserId, workspaceId: target.workspaceId, versionId: version.id,
  });
  assert.equal(old.version.canonicalJson, version.canonicalJson);
  assert.match(String((await get(`?version=${version.id}`))?.body), /Published definition/);
  assert.deepEqual((await getProgrammeSubmission(db, { workspaceId: target.workspaceId, actorUserId: target.actorUserId, submissionId: submission.id })).answers, submission.answers);
  assert.equal((await getProgrammeInstance(db, programme)).versionId, instance.versionId);

  const capacityRequest = { request: "Increase capacity to 250 students", formKey };
  const capacityReview = json(await post("preview", capacityRequest));
  const capacityResult = await post("publish", { ...capacityRequest, ...capacityReview.publish });
  assert.equal(capacityResult?.status, 201, String(capacityResult?.body));
  assert.equal(json(capacityResult).versionNumber, 3);
  const future = await createProgrammeInstance(db, { ...target, key: "future-term", name: "Future term" });
  assert.equal(future.effectiveMaxApplications, 250);
  assert.equal((await getProgrammeInstance(db, programme)).effectiveMaxApplications, instance.effectiveMaxApplications);
  const next = { ...competing, ...json(await post("preview", competing)).publish };
  const separateDraft = structuredClone(old.version.definition);
  separateDraft.identity.description = "Unrelated draft changes";
  await updateNeoApplicationDraft(db, { ...target, definition: separateDraft });
  const keepDraft = await state();
  assert.equal((await post("publish", next))?.status, 409);
  assert.deepEqual(await state(), keepDraft);
});

test("capacity edit carries the sealed passport policy into future intakes", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("The edit and upload must not contact a provider"));
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const { owner, challenge } = await syntheticSeller(db, "+2348015100040", "Education Consultant");
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Education Consultancy", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: owner.id };
  const draft = await createNeoApplicationDraft(db, {
    ...actor, key: "education", name: "Education Applications", definition: educationConsultantDefinition,
  });
  const target = { ...actor, definitionId: draft.id };
  const { version } = await publishNeoApplicationDefinition(db, { ...target, expectedDigest: draft.draftDigestSha256 });
  await sealNeoDocumentPolicy(db, { ...actor, versionId: version.id, rules: educationDocumentPolicy });
  const policy = (id: string) => db.queryOne<{ rules_json: string; sealed_at: string }>(
    "SELECT rules_json, sealed_at FROM neo_document_policies WHERE workspace_id = $1 AND version_id = $2", [workspace.id, id],
  );
  const oldPolicy = await policy(version.id);
  assert.ok(oldPolicy);
  const cookie = sellerSessionCookie(await verifySellerAuthChallenge(db, (await challenge()).token), editTestEnv.AUTH_SESSION_SECRET);
  const post = (step: string, payload: unknown) => webResponseForRequest(db, editTestEnv, "POST",
    `/seller/programmes/${workspace.id}/definitions/${draft.id}/edit/${step}`,
    JSON.stringify(payload), { cookie, contentType: "application/json" },
  );
  const passport = "international_passport";
  async function startIntake(key: string) {
    const instance = await createProgrammeInstance(db, { ...target, key, name: key });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: instance.id, to: "open" });
    const link = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: instance.id, capabilities: ["form.submit", "document.upload"],
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const scope = { workspaceId: workspace.id, instanceId: instance.id };
    const registration = await createPublicNeoFormDraft(db, {
      ...scope, ...educationForm, token: link.token, operationKey: randomUUID(), secret: editTestEnv.AUTH_SESSION_SECRET,
    });
    return {
      instance, registration,
      documents: { ...scope, submissionId: registration.submissionId, token: registration.statusToken },
    };
  }

  const old = await startIntake("original");
  const oldChecklist = await getNeoRegistrationDocuments(db, old.documents);
  assert.ok(oldChecklist?.items.some((item) => item.fieldKey === passport && item.required && item.status === "missing"));
  async function prepareCapacity(capacity: number) {
    const input = { request: `Increase capacity to ${capacity} applicants`, formKey: educationForm.formKey };
    const preview = await post("preview", input);
    assert.equal(preview?.status, 200, String(preview?.body));
    return { ...input, ...JSON.parse(String(preview?.body)).publish };
  }
  const result = await post("publish", await prepareCapacity(650));
  assert.equal(result?.status, 201, String(result?.body));
  const { versionId } = JSON.parse(String(result?.body));
  const future = await startIntake("future");
  assert.equal(future.instance.versionId, versionId);
  assert.equal(future.instance.effectiveMaxApplications, 650);
  const checklist = await getNeoRegistrationDocuments(db, future.documents);
  assert.ok(checklist?.canUpload, "The new intake must open a public document request for uploads");
  assert.ok(checklist.items.some((item) => item.fieldKey === passport && item.required && item.status === "missing"));
  const payload = Buffer.from("%PDF-1.7\nSynthetic passport fixture.\n%%EOF\n");
  let written: Buffer | undefined;
  function missingUpload(): never {
    throw Object.assign(new Error("Missing synthetic upload"), { code: "ENOENT" });
  }
  const uploaded = await uploadPublicNeoFormDocument(db, {
    ...future.documents, requestId: checklist.requestId, formToken: future.registration.formToken,
    fieldKey: passport, operationKey: randomUUID(),
    file: { fileName: "synthetic-passport.pdf", contentType: "application/pdf", data: payload },
  }, {
    storage: {
      async put(_key, file) { written = file.data; },
      async get() { return written ?? missingUpload(); },
      async remove() { written = undefined; },
    },
    inspect: async () => "accepted",
  });
  assert.deepEqual(written, payload);
  assert.ok((await getNeoRegistrationDocuments(db, future.documents))?.items.some(
    (item) => item.fieldKey === passport && item.documentId === uploaded.documentId && item.status === "awaiting_review",
  ));
  assert.deepEqual(await policy(versionId), oldPolicy);
  assert.deepEqual(await policy(version.id), oldPolicy);
  assert.deepEqual(await getNeoRegistrationDocuments(db, old.documents), oldChecklist);
  const original = await getProgrammeInstance(db, { ...actor, instanceId: old.instance.id });
  assert.equal(original.versionId, version.id);
  assert.equal(original.effectiveMaxApplications, 500);

  const next = await prepareCapacity(800);
  const definitionState = () => db.queryOne(
    "SELECT latest_version_id, draft_digest_sha256 FROM neo_application_definitions WHERE id = $1", [draft.id],
  );
  const before = await definitionState();
  const versions = () => db.query(
    "SELECT id FROM neo_application_definition_versions WHERE definition_id = $1 ORDER BY version_number", [draft.id],
  );
  const beforeVersions = await versions();
  // Model a stored legacy policy whose passport rule no longer matches the definition.
  await db.execute("UPDATE neo_document_policies SET rules_json = $1 WHERE workspace_id = $2 AND version_id = $3",
    [JSON.stringify(educationDocumentPolicy.filter((rule) => rule.fieldKey !== passport)), workspace.id, versionId]);
  const blocked = await post("publish", next);
  assert.equal(blocked?.status, 409, String(blocked?.body));
  assert.match(String(blocked?.body), /compatible document policy/i);
  assert.deepEqual(await definitionState(), before);
  assert.deepEqual(await versions(), beforeVersions);
});
