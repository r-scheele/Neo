import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, readNeoPublicRegistrationStatus, recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { createProgrammeInstance, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

test("a capped programme link starts one guest draft and its status remains available after submission", async () => {
  const schema = `test_neo_portal_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let otherDb: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(db);
    const peer = otherDb = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const owner = await createUser(db, { phoneNumber: "+2348014700001", name: "Admissions Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Admissions Portal", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, {
      ...actor, key: "intake", name: "Intake", definition: NEO_TRAINING_ACADEMY_EXAMPLE,
    });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const intake = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake" });
    const another = await createProgrammeInstance(db, { ...application, key: "other-intake", name: "Other intake" });
    const programme = { ...actor, instanceId: intake.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const link = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: intake.id, capabilities: ["form.submit"],
      maxUses: 1, expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const operation = {
      workspaceId: workspace.id, instanceId: intake.id, pageKey: "enrolment", formKey: "student_registration",
      token: link.token, operationKey: randomUUID(), secret: "synthetic-public-registration-session-key",
    };
    await assert.rejects(createPublicNeoFormDraft(db, { ...operation, instanceId: another.id }));
    await assert.rejects(createPublicNeoFormDraft(db, { ...operation, pageKey: "overview" }));
    const [first, second] = await Promise.all([createPublicNeoFormDraft(db, operation), createPublicNeoFormDraft(peer, operation)]);
    assert.deepEqual([first.duplicate, second.duplicate].sort(), [false, true]);
    assert.equal(first.submissionId, second.submissionId);
    assert.equal(first.formToken, second.formToken);
    assert.equal(first.statusToken, second.statusToken);
    assert.notEqual(first.formToken, first.statusToken);
    await assert.rejects(createPublicNeoFormDraft(db, { ...operation, operationKey: randomUUID() }));
    assert.deepEqual(await db.query(
      "SELECT created_by_user_id, created_by_actor_type FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2",
      [workspace.id, intake.id],
    ), [{ created_by_user_id: null, created_by_actor_type: "public_token" }]);
    const own = { workspaceId: workspace.id, instanceId: intake.id, submissionId: first.submissionId };
    const editable = { ...own, token: first.formToken };
    const status = { ...own, token: first.statusToken };
    await assert.rejects(recoverNeoFormDraft(db, status));
    await assert.rejects(readNeoPublicRegistrationStatus(db, editable));
    await assert.rejects(readNeoPublicRegistrationStatus(db, { ...status, instanceId: another.id }));
    assert.equal((await recoverNeoFormDraft(db, editable)).revision, 1);
    const saved = await savePublicNeoFormDraft(db, {
      ...editable, expectedRevision: 1, answers: { student_details: {
        student_name: "Tomi Ade", guardian_phone: "+2348014700101", student_identifier: "NEO-ACAD-000099", programme: "senior",
      } },
    });
    const resumed = await recoverNeoFormDraft(peer, editable);
    assert.equal(resumed.revision, saved.revision);
    const submit = { ...editable, expectedRevision: resumed.revision };
    const receipt = await submitPublicNeoFormDraft(db, submit);
    assert.equal(receipt.status, "submitted");
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "closed" });
    assert.deepEqual(await submitPublicNeoFormDraft(peer, submit), receipt);
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: link.record.id });
    assert.deepEqual(await readNeoPublicRegistrationStatus(db, status), {
      submissionId: first.submissionId, status: "submitted", paymentStatus: "not_recorded", submittedAt: receipt.submittedAt,
    });
    const audit = JSON.stringify(await db.query(
      "SELECT metadata_json FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2",
      [workspace.id, first.submissionId],
    ));
    assert(!audit.includes(first.formToken) && !audit.includes(first.statusToken) && !audit.includes(operation.operationKey));

    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: another.id, to: "open" });
    const browserGrant = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: another.id, capabilities: ["form.submit"], maxUses: 1,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const server = createAppServer({
      db, env: { APP_ENV: "test", APP_URL: "http://127.0.0.1", AUTH_SESSION_SECRET: operation.secret, PROCESS_ROLE: "web",
        RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
        MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const base = `/register/${workspace.id}/${another.id}`;
      const join = `${base}/join?${new URLSearchParams({ token: browserGrant.token, page: "enrolment", form: "student_registration" })}`;
      const request = (path: string, cookie?: string, body?: URLSearchParams, method = body ? "POST" : "GET") =>
        fetch(origin + path, { method, redirect: "manual", headers: cookie ? { cookie } : undefined, body });
      const opened = await request(join);
      assert.equal(opened.status, 303);
      assert.equal(opened.headers.get("location"), `${base}/start`);
      assert.equal(opened.headers.get("referrer-policy"), "no-referrer");
      const landingCookie = opened.headers.get("set-cookie")!;
      assert.match(landingCookie, /HttpOnly; SameSite=Lax/);
      const startCookie = landingCookie.split(";")[0]!;
      assert.equal((await request(`${base}/start`, startCookie, new URLSearchParams({ csrf: "incorrect" }))).status, 403);
      const startPage = await request(`${base}/start`, startCookie);
      const startHtml = await startPage.text();
      assert.equal(startPage.status, 200);
      assert(!startHtml.includes(browserGrant.token));
      const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(name);
      const created = await request(`${base}/start`, startCookie, new URLSearchParams({ csrf: field(startHtml, "csrf") }));
      assert.equal(created.status, 303);
      const draftPath = created.headers.get("location")!;
      const draftCookie = created.headers.get("set-cookie")!.split(";")[0]!;
      const submissionId = draftPath.split("/").at(-1)!;
      const [formGrant, statusGrant] = draftCookie.slice(draftCookie.indexOf("=") + 1).split(".");
      assert.ok(formGrant && statusGrant);
      const resumePath = (formToken: string, statusToken: string) =>
        `${draftPath}/resume?${new URLSearchParams({ form: formToken, status: statusToken })}`;
      assert.equal((await request(draftPath)).status, 404);
      assert.equal((await request(draftPath, draftCookie, undefined, "DELETE")).status, 405);
      assert.equal((await request(draftPath.replace(another.id, intake.id), draftCookie)).status, 404);
      const draftResponse = await request(draftPath, draftCookie);
      assert.equal(draftResponse.status, 200);
      const html = await draftResponse.text();
      assert.match(html, /Save draft/);
      assert(!html.includes(draftCookie.split("=")[1]!));
      const answers = new URLSearchParams({
        csrf: field(html, "csrf"), revision: field(html, "revision"), action: "save",
        "answer.student_details.0.student_name": "Ada Bello", "answer.student_details.0.guardian_phone": "+2348014700300",
        "answer.student_details.0.student_identifier": "NEO-ACAD-000112", "answer.student_details.0.programme": "senior",
      });
      const savedResponse = await request(draftPath, draftCookie, answers);
      assert.equal(savedResponse.status, 303);
      const revoked = await issueNeoPublicAccessToken(db, {
        ...actor, scopeType: "submission", scopeRef: submissionId, capabilities: ["form.submit"], expiresAt: link.record.expiresAt,
      });
      await revokeNeoPublicAccessToken(db, { ...actor, tokenId: revoked.record.id });
      const readOnly = await request(resumePath(revoked.token, statusGrant));
      assert.equal(readOnly.status, 303);
      assert.equal(readOnly.headers.get("location"), draftPath);
      const readOnlyCookie = readOnly.headers.get("set-cookie")!.split(";")[0]!;
      const readOnlyPage = await request(draftPath, readOnlyCookie);
      assert.equal(readOnlyPage.status, 200);
      assert.doesNotMatch(await readOnlyPage.text(), /Ada Bello|Save draft|Submit saved draft/);
      assert.equal((await request(draftPath, readOnlyCookie, answers)).status, 403);
      assert.equal((await request(resumePath(formGrant, formGrant))).status, 404);
      const resumed = await request(resumePath(formGrant, statusGrant));
      assert.equal(resumed.status, 303);
      assert.equal(resumed.headers.get("set-cookie")!.split(";")[0], draftCookie);
      const resumedHtml = await (await request(draftPath, draftCookie)).text();
      assert.match(resumedHtml, /value="Ada Bello"/);
      const submitForm = new URLSearchParams({ csrf: field(resumedHtml, "csrf"), revision: field(resumedHtml, "revision"), action: "submit" });
      assert.equal((await request(draftPath, draftCookie, submitForm)).status, 303);
      assert.equal((await request(draftPath, draftCookie, submitForm)).status, 303);
      const statusHtml = await (await request(draftPath, draftCookie)).text();
      assert.match(statusHtml, /Registration status/);
      assert.match(statusHtml, /submitted/);
      assert.doesNotMatch(statusHtml, /Ada Bello|Tomi Ade|Save draft|Submit saved draft/);
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId, to: "changes_requested" });
      const changes = await request(draftPath, draftCookie);
      assert.equal(changes.status, 200);
      const changesHtml = await changes.text();
      assert.match(changesHtml, /changes requested/);
      assert.doesNotMatch(changesHtml, /Ada Bello|Save draft|Submit saved draft/);
      assert.equal((await request(draftPath, draftCookie, answers)).status, 404);
      const resumedChanges = await request(resumePath(formGrant, statusGrant));
      assert.equal(resumedChanges.status, 303);
      assert.equal(resumedChanges.headers.get("location"), draftPath);
      assert.equal(resumedChanges.headers.get("set-cookie")!.split(";")[0], readOnlyCookie);

      await db.execute(
        "UPDATE rate_limit_buckets SET request_count = 60, reset_at = $1 WHERE bucket_key = $2",
        [new Date(Date.now() + 60_000).toISOString(), "registration:127.0.0.1:GET:/register"],
      );
      const throttled = await request(draftPath, draftCookie);
      assert.equal(throttled.status, 429);
      assert.ok(Number(throttled.headers.get("retry-after")) > 0);
      assert.equal((await request(`/register/${workspace.id}/${intake.id}/start`)).status, 429);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    await otherDb?.close();
    await db.close();
  }
});
