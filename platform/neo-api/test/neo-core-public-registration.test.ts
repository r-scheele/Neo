import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { publicRegistrationCopy } from "../src/entry/neo-public-registration-copy";
import { neoPublicRegistrationResponse } from "../src/entry/neo-public-registration";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, readNeoPublicRegistrationStatus, readNeoPublicRegistrationForm, recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { createProgrammeInstance, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { seedPublicDocumentRegistration } from "./neo-core-public-document-fixture";

import { assertNeoPageBudget } from "./neo-core-web-budget-fixture";

test("web copy discloses unsupported browser languages and keeps kobo precise", () => {
  const fallback = publicRegistrationCopy(undefined, { locale: "en-NG", timezone: "Africa/Lagos" }, "fr-CA");
  assert.equal(fallback.locale, "en-NG");
  assert.match(fallback.notices.map(({ value }) => value).join(" "), /The requested language is unavailable/);
  assert.equal(fallback.money("900719925474099301", "NGN"), "NGN 9,007,199,254,740,993.01");
  assert.equal(fallback.money(-1, "NGN"), "NGN -0.01");
});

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
    assert.deepEqual(Object.keys(await readNeoPublicRegistrationForm(db, operation)).sort(), ["description", "title"]);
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
    assert.equal(Object.hasOwn(saved.answers.student_details!, "student_identifier"), false);
    const resumed = await recoverNeoFormDraft(peer, editable);
    assert.equal(resumed.revision, saved.revision);
    assert.equal(Object.hasOwn(resumed.answers.student_details!, "student_identifier"), false);
    const submit = { ...editable, expectedRevision: resumed.revision };
    const receipt = await submitPublicNeoFormDraft(db, submit);
    assert.equal(receipt.status, "submitted");
    const issuedIdentifier = (id: string) => db.queryOne<{ identifier: string }>(
      "SELECT answers_json::jsonb ->> 'student_identifier' AS identifier FROM neo_programme_submissions WHERE id = $1",
      [id],
    );
    assert.deepEqual(await issuedIdentifier(first.submissionId), { identifier: "NEO-ACAD-000001" });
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
    const optedInWorkspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Hausa pilot", environment: "test" });
    const server = createAppServer({
      db, env: { APP_ENV: "test", APP_URL: "http://127.0.0.1", AUTH_SESSION_SECRET: operation.secret, PROCESS_ROLE: "web",
        NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({ draftHausaWorkspaces: [optedInWorkspace.id] }),
        RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
        MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true },
    });
    server.listen(Number(process.env.NEO_TEST_PUBLIC_REGISTRATION_PORT ?? 0), "127.0.0.1");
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
      assertNeoPageBudget(startHtml, 2_250, 1_150);
      const startHeaders = { cookie: startCookie, "Accept-Language": "en;q=0.3, ha-NG;q=0.9" };
      const compressedRequest = await fetch(`${origin}${base}/start`, { headers: { ...startHeaders, "Accept-Encoding": "gzip", "Sec-Fetch-Site": "same-origin" } });
      assert.equal(compressedRequest.headers.get("content-encoding"), "gzip");
      assert.equal(compressedRequest.headers.get("content-language"), "en");
      assert.equal(compressedRequest.headers.get("cache-control"), "private, no-store");
      assert.match(compressedRequest.headers.get("vary") ?? "", /Accept-Language, Accept-Encoding/);
      const english = await compressedRequest.text();
      assert.match(english, /Start registration/);
      assert.doesNotMatch(english, /Fara rajista|Hausa translations are draft placeholders/);
      for (const headers of [
        { "Accept-Encoding": "gzip;q=0,*;q=1" },
        { "Accept-Encoding": "gzip", "Sec-Fetch-Site": "cross-site" },
      ]) {
        const identity = await fetch(`${origin}${base}/start`, { headers: { cookie: startCookie, ...headers } });
        assert.equal(identity.headers.get("content-encoding"), null);
        await identity.text();
      }
      assert(!startHtml.includes(browserGrant.token));
      assert.doesNotMatch(startHtml, /Programme fees|Tuition|₦150,000/i);
      async function localized(path: string, cookie: string, configuration: string, acceptLanguage?: string) {
        const response = await neoPublicRegistrationResponse(db, readEnv({
          APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), AUTH_SESSION_SECRET: operation.secret,
          NEO_PUBLIC_REGISTRATION_COPY: configuration,
        }), "GET", path.split("/").filter(Boolean), new URLSearchParams(), { cookie, acceptLanguage });
        assert.equal(response.status, 200);
        assert.ok(typeof response.body === "string");
        return { ...response, body: response.body };
      }
      const hausa = await localized(`${base}/start`, startCookie, JSON.stringify({
        draftHausaWorkspaces: [workspace.id],
      }), "ha-NG");
      assert.equal(hausa.headers?.["Content-Language"], "ha-NG");
      assert.match(hausa.body, /Fara rajista/);
      assert.match(hausa.body, /<span lang="ha" dir="ltr">Fassarorin Hausa na gwaji ne/);
      assert.match(hausa.body, /<span lang="en" dir="ltr">Hausa translations are draft placeholders/);
      const invalidZone = await localized(`${base}/start`, startCookie, JSON.stringify({
        locale: "ha-NG", draftHausaWorkspaces: [workspace.id], timeZone: "Mars/Base",
      }));
      assert.equal(invalidZone.headers?.["Content-Language"], "ha-NG");
      assert.match(invalidZone.body, /The configured timezone is unavailable/);
      assert.doesNotMatch(invalidZone.body, /The configured language is unavailable/);
      const blockedHausa = await localized(`${base}/start`, startCookie, JSON.stringify({
        locale: "ha-NG", draftHausaWorkspaces: [optedInWorkspace.id], messages: { "ui.start": "Fara rajista" },
      }));
      assert.equal(blockedHausa.headers?.["Content-Language"], "en-NG");
      assert.match(blockedHausa.body, /Start registration/);
      assert.doesNotMatch(blockedHausa.body, /Fara rajista/);
      const dataKey = `data.${workspace.id}.${another.id}.form.student_registration`;
      const configuration = JSON.stringify({
        locale: "fr-FR", timeZone: "Pacific/Honolulu", messages: {
          "ui.start": "Commencer", "ui.status": "État du dossier", "ui.submittedAt": "Envoyé le",
          "status.application.submitted": "Envoyé",
          [`${dataKey}.title`]: "Inscription <élève>",
          [`${dataKey}.field.student_name`]: "Nom de l’élève",
          [`${dataKey}.field.programme.option.senior`]: "Programme avancé",
          [`${dataKey}.fee.tuition`]: "Frais de scolarité",
          "ui.checkAnswers": "Vérifiez vos réponses",
          "ui.answersNotSaved": "Vos réponses n’ont pas été enregistrées.",
          "validation.maxLength": "{label} ne peut pas dépasser {limit} caractères <maximum>.",
          "validation.required": "{label} est obligatoire.",
        },
      });
      const translatedStart = await localized(`${base}/start`, startCookie, configuration);
      assert.equal(translatedStart.headers?.["Content-Language"], "fr-FR");
      assert.match(translatedStart.body, /lang="fr-FR" dir="ltr"/);
      assert.match(translatedStart.body, /Inscription &lt;élève&gt;/);
      assert.match(translatedStart.body, /Commencer/);
      assert.doesNotMatch(translatedStart.body, /Frais de scolarité|Tuition|NGN/i);
      for (const invalid of ['{"locale":"zz-ZZ"}', '{"locale":"fr-FR"}', '{']) {
        const fallback = await localized(`${base}/start`, startCookie, invalid);
        assert.equal(fallback.headers?.["Content-Language"], "en-NG");
        assert.match(fallback.body, /The configured language is unavailable/);
        assert.match(fallback.body, /Start registration/);
      }
      const rtl = await localized(`${base}/start`, startCookie,
        JSON.stringify({ locale: "ar-NG", dir: "rtl", messages: { "ui.start": "ابدأ التسجيل" } }));
      assert.match(rtl.body, /lang="ar-NG" dir="rtl"/);
      assert.match(rtl.body, /ابدأ التسجيل/);
      const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(name);
      assert.notEqual(field(startHtml, "csrf"), field(await (await request(`${base}/start`, startCookie)).text(), "csrf"));
      const created = await request(`${base}/start`, startCookie, new URLSearchParams({ csrf: field(hausa.body, "csrf") }));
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
      assert.match(html, /continue from your last saved draft/);
      assert.match(html, /<label for="answer\.student_details\.0\.student_name">/);
      assert.doesNotMatch(html, /Student ID|student_identifier/);
      assert.doesNotMatch(html, /<(script|img|link|iframe)\b/);
      assert.ok(Buffer.byteLength(html) < 8_000);
      const translatedDraft = await localized(draftPath, draftCookie, configuration);
      assert.match(translatedDraft.body, /Nom de l’élève/);
      assert.match(translatedDraft.body, /value="senior">Programme avancé/);
      assert(!html.includes(draftCookie.split("=")[1]!));
      const answers = new URLSearchParams({
        csrf: field(html, "csrf"), revision: field(html, "revision"), action: "save",
        "answer.student_details.0.student_name": "Ada Bello", "answer.student_details.0.guardian_phone": "+2348014700300",
        "answer.student_details.0.student_identifier": "NEO-ACAD-000112", "answer.student_details.0.programme": "senior",
      });
      const invalid = new URLSearchParams(answers);
      invalid.set("answer.student_details.0.student_name", "<".repeat(121));
      const invalidResponse = await request(draftPath, draftCookie, invalid);
      const invalidHtml = await invalidResponse.text();
      assert.equal(invalidResponse.status, 400);
      async function frenchPost(body: URLSearchParams, catalog = configuration) {
        const response = await neoPublicRegistrationResponse(db, readEnv({
          APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), AUTH_SESSION_SECRET: operation.secret,
          NEO_PUBLIC_REGISTRATION_COPY: catalog,
        }), "POST", draftPath.split("/").filter(Boolean), new URLSearchParams(), {
          body: body.toString(), contentType: "application/x-www-form-urlencoded", cookie: draftCookie,
        });
        assert.equal(response.status, 400);
        assert.equal(response.headers?.["Content-Language"], "fr-FR");
        assert.ok(typeof response.body === "string");
        return response.body.match(/role="alert"[^>]*>(.*?)<\/(?:div|p)>/s)?.[1] ?? assert.fail("Missing alert");
      }
      const alert = await frenchPost(invalid);
      assert.match(alert, /Nom de l’élève ne peut pas dépasser 120 caractères &lt;maximum&gt;\./);
      assert.doesNotMatch(alert, /student_name|exceeds|lang="en"/);
      const fallback = await frenchPost(invalid, JSON.stringify({
        locale: "fr-FR", messages: { "ui.checkAnswers": "Vérifiez vos réponses", [`${dataKey}.field.student_name`]: "Nom de l’élève" },
      }));
      assert.match(fallback, /<span lang="en" dir="ltr"><span lang="fr-FR" dir="ltr">Nom de l’élève<\/span> exceeds 120 characters\.<\/span>/);
      const prematureSubmit = new URLSearchParams({ csrf: field(html, "csrf"), revision: "1", action: "submit" });
      assert.match(await frenchPost(prematureSubmit), /Nom de l’élève est obligatoire/);
      assert.match(invalidHtml, /role="alert" tabindex="-1" autofocus/);
      assert.match(invalidHtml, /Your latest answers were not saved/);
      assert.ok(invalidHtml.includes(`value="${"&lt;".repeat(121)}"`));
      assert.match(invalidHtml, /value="\+2348014700300"/);
      assert.doesNotMatch(await (await request(draftPath, draftCookie)).text(), /2348014700300/);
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
      assert.deepEqual(await issuedIdentifier(submissionId), { identifier: "NEO-ACAD-000002" });
      const statusHtml = await (await request(draftPath, draftCookie)).text();
      assertNeoPageBudget(statusHtml, 4_000, 1_550);
      assert.match(statusHtml, /Registration status/);
      assert.match(statusHtml, /submitted/);
      const translatedStatus = await localized(draftPath, draftCookie, configuration);
      assert.match(translatedStatus.body, /État du dossier/);
      assert.match(translatedStatus.body, /<dd>Envoyé<\/dd>/);
      const submittedAt = statusHtml.match(/<time datetime="([^"]+)">/)?.[1] ?? assert.fail("Missing submission time");
      const formatted = new Intl.DateTimeFormat("fr-FR", {
        dateStyle: "medium", timeStyle: "short", timeZone: "Pacific/Honolulu",
      }).format(new Date(submittedAt));
      assert.ok(translatedStatus.body.includes(formatted));
      assert.doesNotMatch(translatedStatus.body, /Ada Bello/);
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

      const documentFixture = await seedPublicDocumentRegistration(db);
      const documentJoin = await request(await documentFixture.join(true));
      const documentStartPath = documentJoin.headers.get("location")!;
      const documentStartCookie = documentJoin.headers.get("set-cookie")!.split(";")[0]!;
      const documentStart = await (await request(documentStartPath, documentStartCookie)).text();
      const documentCreated = await request(documentStartPath, documentStartCookie,
        new URLSearchParams({ csrf: field(documentStart, "csrf") }));
      const documentPath = documentCreated.headers.get("location")!;
      const documentCookie = documentCreated.headers.get("set-cookie")!.split(";")[0]!;
      const documentData = `data.${documentFixture.actor.workspaceId}.${documentFixture.programme.instanceId}`;
      const documentCopy = JSON.stringify({ locale: "fr-FR", messages: {
        "ui.start": "Commencer",
        "validation.required": "{label} est obligatoire.",
        [`${documentData}.document.school_letter`]: "Lettre <scolaire>",
      } });
      const documentDraft = await localized(documentPath, documentCookie, documentCopy);
      assert.match(documentDraft.body, /<legend>Lettre &lt;scolaire&gt;<\/legend>/);
      const savedDocumentDraft = await request(documentPath, documentCookie, new URLSearchParams({
        ...Object.fromEntries(answers),
        csrf: field(documentDraft.body, "csrf"), revision: field(documentDraft.body, "revision"),
      }));
      assert.equal(savedDocumentDraft.status, 303);
      const savedDocumentPage = await localized(documentPath, documentCookie, documentCopy);
      const missingDocument = await neoPublicRegistrationResponse(db, readEnv({
        APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), AUTH_SESSION_SECRET: operation.secret,
        NEO_PUBLIC_REGISTRATION_COPY: documentCopy,
      }), "POST", documentPath.split("/").filter(Boolean), new URLSearchParams(), {
        body: new URLSearchParams({
          csrf: field(savedDocumentPage.body, "csrf"), revision: field(savedDocumentPage.body, "revision"), action: "submit",
        }).toString(), contentType: "application/x-www-form-urlencoded", cookie: documentCookie,
      });
      assert.equal(missingDocument.status, 400);
      assert.equal(typeof missingDocument.body, "string");
      assert.match(String(missingDocument.body), /role="alert">Lettre &lt;scolaire&gt; est obligatoire\.<\/p>/);

      await db.execute(
        `UPDATE rate_limit_buckets SET request_count = 60, reset_at = $1
         WHERE split_part(bucket_key, ':', 1) = 'registration' AND split_part(bucket_key, ':', 3) = 'GET'`,
        [new Date(Date.now() + 60_000).toISOString()],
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
