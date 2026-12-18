import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { renderNeoGeneratedPage } from "../src/entry/neo-programme-pages";
import { publicRegistrationCopy, workspaceWebCopy } from "../src/entry/neo-public-registration-copy";

import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie, revokeHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { compileNeoApplicationDefinition, compileNeoApplicationDraft, type NeoApplicationDefinition, type NeoPageComponentDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { loadNeoGeneratedPage, loadNeoPublicGeneratedPage } from "../src/neo-core/generated-pages";
import { createGenericRecord, queryGenericRecords } from "../src/neo-core/generic-records";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, updateNeoWorkspaceRole } from "../src/neo-core/membership";
import { NEO_PAGE_COLUMN_COMPONENTS, NEO_PAGE_COMPONENT_CONTRACT, NEO_PAGE_COMPONENT_TYPES } from "../src/neo-core/page-component-contract";
import { createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { assertNeoPageBudget, assertNeoWireBudget } from "./neo-core-web-budget-fixture";

test("staff direction falls back when Intl.Locale has no textInfo", (t) => {
  if (Object.hasOwn(Intl.Locale.prototype, "textInfo")) t.mock.getter(Intl.Locale.prototype, "textInfo", () => undefined);
  if (Object.hasOwn(Intl.Locale.prototype, "getTextInfo")) t.mock.method(Intl.Locale.prototype, "getTextInfo", () => undefined);
  const staffCopy = (locale: string) => workspaceWebCopy(JSON.stringify({ locale, messages: { "web.Programme": "Programme" } }),
    { locale, timezone: "Africa/Lagos" });
  const copy = staffCopy("ar-NG");
  assert.equal(copy.locale, "ar-NG");
  assert.equal(copy.direction, "rtl");
  // The script decides when the runtime reports no direction.
  assert.equal(staffCopy("pa-Arab").direction, "rtl");
  assert.equal(staffCopy("sd-Deva").direction, "ltr");
  assert.equal(workspaceWebCopy().direction, "ltr");
});

test("copy overrides without a locale apply only to English pages", () => {
  const workspaceId = "copy-workspace";
  const config = { draftHausaWorkspaces: [workspaceId], messages: { "web.Programme": "English programme", "ui.start": "Begin registration" } };
  const raw = JSON.stringify(config);
  const english = { locale: "en-NG", timezone: "Africa/Lagos" };
  const hausa = { ...english, locale: "ha-NG" };
  assert.equal(workspaceWebCopy(raw, english, workspaceId).web("Programme"), "English programme");
  assert.equal(publicRegistrationCopy(raw, english, undefined, workspaceId).ui("start"), "Begin registration");
  assert.equal(workspaceWebCopy(raw, hausa, workspaceId).web("Programme"), "Shiri");
  assert.equal(publicRegistrationCopy(raw, hausa, undefined, workspaceId).ui("start"), "Fara rajista");
});

test("workspace data copy without a locale still applies on opted-in Hausa pages", () => {
  const workspaceId = "copy-workspace";
  const key = `data.${workspaceId}.instance.page.overview.title`;
  const raw = JSON.stringify({ draftHausaWorkspaces: [workspaceId], messages: { [key]: "Gasar Abuja", "web.Programme": "English programme" } });
  const hausa = { locale: "ha-NG", timezone: "Africa/Lagos" };
  const staff = workspaceWebCopy(raw, hausa, workspaceId);
  assert.equal(staff.locale, "ha-NG");
  assert.equal(staff.text(key, "Overview"), "Gasar Abuja");
  assert.equal(staff.web("Programme"), "Shiri");
  const applicant = publicRegistrationCopy(raw, hausa, undefined, workspaceId);
  assert.equal(applicant.locale, "ha-NG");
  assert.equal(applicant.text(key, "Overview"), "Gasar Abuja");
});

async function createTestProgramme(db: AppDatabase, actor: { actorUserId: string; workspaceId: string },
  key: string, definition: NeoApplicationDefinition) {
  const draft = await createNeoApplicationDraft(db, { ...actor, key, name: definition.identity.name, definition });
  const application = { ...actor, definitionId: draft.id };
  const preview = await previewNeoApplicationDefinition(db, application);
  await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
  const instance = await createProgrammeInstance(db, { ...application, key, name: definition.identity.name });
  return { ...actor, instanceId: instance.id, definitionId: draft.id };
}

test("new page definitions reject unsupported layouts, bindings and properties", () => {
  const invalid = [
    { type: "raw_html" }, { html: "<script>text</script>" }, { layout: "arbitrary" },
    { capability: "payments" }, { type: "record_list", binding: { recordKey: "team" }, columns: ["manager_phone"] },
  ];
  for (const properties of invalid) {
    const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    Object.assign(definition.pages[0]!.components[0]!, properties);
    assert.throws(() => compileNeoApplicationDraft(definition), { name: "NeoApplicationDefinitionError" });
  }
});

test("both programmes render controlled components with session, workspace, role and data boundaries", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014500001", name: "Programme Owner", roles: ["merchant_owner"] });
    const reader = await createUser(db, { phoneNumber: "+2348014500002", name: "Team Reviewer", roles: ["buyer"] });
    const limited = await createUser(db, { phoneNumber: "+2348014500003", name: "Programme Visitor", roles: ["buyer"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Programme Workspace", environment: "test" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const stranger = await createNeoWorkspace(db, { actorUserId: reader.id, name: "Another Workspace", environment: "test" });
    const football = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    football.workflow.approvals = [
      { recordKey: "team", steps: [{ key: "roster_check", label: "Check roster", requiredApprovals: 1, reviewers: [{ roleKey: "reviewer" }] }] },
    ];
    football.capacity.participantLimits[0]!.minPerRecord = 0;
    const bindings = { formKey: "team_registration", recordKey: "team", paymentRuleKey: "team_fee", workflowStageKey: "submitted" };
    const components = NEO_PAGE_COMPONENT_TYPES.map((type): NeoPageComponentDefinition => {
      const binding = NEO_PAGE_COMPONENT_CONTRACT[type].binding;
      return {
        key: type, type, title: type.replaceAll("_", " "), ...(binding ? { binding: { [binding]: bindings[binding] } } : {}),
        ...(NEO_PAGE_COLUMN_COMPONENTS.has(type) ? { columns: ["team_name"] } : {}),
      };
    });
    football.pages.push({ key: "overview", title: "Competition Overview", components },
      { key: "payments", title: "Registration Payments",
        components: structuredClone(components.filter(({ type }) => type === "financial_summary" || type === "payment")) });
    const legacy = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    legacy.pages.push({ key: "legacy-binding", title: "Legacy binding", components: [{
        key: "records", type: "record_list", binding: { recordKey: "team", formKey: "team_registration" },
      }] });
    assert.throws(() => compileNeoApplicationDraft(legacy), { code: "invalid_value" });
    const historical = compileNeoApplicationDefinition(legacy);
    const priorDigest = "5bafb78db732f00f9ee6c8004e09b8ef76bb597013d82abb903fc7f30a8d45a4";
    assert.equal(historical.digestSha256, priorDigest);
    const legacyDraft = await createNeoApplicationDraft(db, {
      ...actor, key: "legacy-cup", name: "Legacy Cup", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const historicalVersion = randomUUID();
    await db.execute(
      `INSERT INTO neo_application_definition_versions
       (id, workspace_id, definition_id, version_number, contract_version, digest_sha256, definition_json, published_by_user_id, published_at)
       VALUES ($1,$2,$3,1,1,$4,$5,$6,$7)`,
      [historicalVersion, workspace.id, legacyDraft.id, priorDigest, historical.canonicalJson, owner.id, new Date().toISOString()],
    );
    const legacyInstance = await createProgrammeInstance(db, {
      ...actor, definitionId: legacyDraft.id, versionId: historicalVersion, key: "legacy-cup", name: "Legacy Cup",
    });
    assert.equal((await loadNeoGeneratedPage(db, {
      ...actor, instanceId: legacyInstance.id, pageKey: "legacy-binding",
    })).title, "Legacy binding");
    football.records[0]!.fields.push({
      key: "proof", label: "Private upload", type: "file_upload", required: false,
      allowedMimeTypes: ["application/pdf"], maxFileSizeBytes: 1_000_000,
    });
    football.forms[0]!.sections[0]!.fields.push("proof");
    football.forms[0]!.sections[1]!.step = 2;
    const competition = await createTestProgramme(db, actor, "football", football);
    const { definitionId, ...programme } = competition;
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", closesAt: "2035-01-01T00:00:00.000Z" });
    const team = await createProgrammeSubmission(db, { ...programme, kind: "application", answers: {
      team_name: "Abuja Stars", manager_phone: "+2348014500999", proof: "https://internal.example/private-upload",
    } });
    for (const value of ["https://private.example/file", { private: "nested-secret" }]) {
      await createProgrammeSubmission(db, { ...programme, kind: "application", answers: { team_name: value } });
    }
    await createGenericRecord(db, { ...programme, recordType: "team", data: {
      team_name: "Private Stars Record", manager_phone: "+2348014500123", player_name: "Player",
      player_age: 18, player_identifier: "NEO-FB-00001",
    } });
    const page = await loadNeoGeneratedPage(db, { ...programme, pageKey: "overview", search: "Stars" });
    assert.deepEqual(page.components.map(({ type }) => type), NEO_PAGE_COMPONENT_TYPES);
    const expectedKinds = ["text", "form", "table", "summary", "summary", "form", "summary", "summary",
      "summary", "approvals", "profiles", "timeline", "board", "search", "navigation", "form", "summary"];
    const renderedContract = [
      /<h2>text<\/h2>/, /<fieldset disabled>/, /<th scope="col">Team name<\/th>/, /<dt>Submitted<\/dt>/,
      /NGN 100,000\.00/, /type="file"/, /<meter /, /Registration closes/, /Verified payments/,
      /No approvals assigned to you/, /<dt>Team name<\/dt>/, /No workflow events yet/, /<h3>Draft<\/h3>/,
      /<input type="search"/, /aria-label="Programme pages"/, /<legend>Team details<\/legend>/, /<dt>Submitted<\/dt>/,
    ];
    for (const [index, type] of NEO_PAGE_COMPONENT_TYPES.entries()) {
      assert.equal(page.components[index]?.content.kind, expectedKinds[index], type);
      assert.match(renderNeoGeneratedPage({ ...page, components: [page.components[index]!] }, "/workspace/programmes/w/p", "overview"),
        renderedContract[index]!, type);
    }
    await assert.rejects(loadNeoGeneratedPage(db, { ...programme, pageKey: "overview", actorUserId: limited.id }), { code: "forbidden" });
    // Assigned approvals link to the review queue; an empty list or a preview offers no link.
    const approvals = page.components.find(({ content }) => content.kind === "approvals")!;
    const assigned = { ...page, components: [{ ...approvals, content: { kind: "approvals" as const, entries: [{ label: "Team · Review", dueAt: null }] } }] };
    const reviewsHref = "/workspace/reviews/w%20s/p";
    assert.match(renderNeoGeneratedPage(assigned, "/workspace/programmes/w/p", "overview", undefined, reviewsHref),
      /<li>Team · Review<\/li><\/ul><p><a href="\/workspace\/reviews\/w%20s\/p">Review applications<\/a><\/p>/);
    const dueAt = "2026-12-18T14:00:00.000Z";
    const copy = workspaceWebCopy(JSON.stringify({ draftHausaWorkspaces: [actor.workspaceId] }),
      { locale: "ha-NG", timezone: "America/New_York" }, actor.workspaceId);
    const dated = { ...assigned, components: [{ ...assigned.components[0]!,
      content: { kind: "approvals" as const, entries: [{ label: "Team · Review", dueAt }] } }] };
    const localisedApprovals = renderNeoGeneratedPage(dated, "/workspace/programmes/w/p", "overview", undefined, reviewsHref, copy);
    assert.match(localisedApprovals, /<span lang="en" dir="ltr">Due<\/span>/);
    assert.match(localisedApprovals, /<a href="\/workspace\/reviews\/w%20s\/p"><span lang="en" dir="ltr">Review applications<\/span><\/a>/);
    assert.ok(localisedApprovals.includes(`<time datetime="${dueAt}">${copy.date(dueAt)}</time>`));
    assert.doesNotMatch(renderNeoGeneratedPage(assigned, "/workspace/programmes/w/p", "overview"), /Review applications/);
    assert.doesNotMatch(renderNeoGeneratedPage({ ...page, components: [approvals] }, "/workspace/programmes/w/p", "overview", undefined, reviewsHref),
      /Review applications/);
    const html = renderNeoGeneratedPage(page, "/seller/programmes/workspace/instance", "overview");
    assert.match(html, /Abuja Stars/);
    assert.match(html, /Private Stars Record/);
    assert.match(html, /NGN 100,000\.00/);
    assert.match(html, /<h3>Step 2<\/h3>/);
    assert.match(html, /Maximum file size 1,000,000 bytes/);
    assert.match(html, /href="\/seller\/programmes\/workspace\/instance\/registration"/);
    assert.doesNotMatch(html, /internal\.example|private\.example|nested-secret|2348014500999/);
    assert.match(html, /<dt>Refunds<\/dt><dd>NGN 0\.00<\/dd>/);
    assert.match(html, /<dt>Net received<\/dt><dd>NGN 0\.00<\/dd>/);
    for (const search of ["private.example", "nested-secret", "2348014500999"]) {
      const filtered = await loadNeoGeneratedPage(db, { ...programme, pageKey: "overview", search });
      const records = filtered.components.find(({ type }) => type === "record_list")?.content;
      assert.deepEqual(records, { kind: "table", table: { headers: ["Team name"], rows: [], hasNext: false } });
    }
    assert.doesNotMatch(renderNeoGeneratedPage(await loadNeoGeneratedPage(db, {
      ...programme, pageKey: "overview", search: "Other city",
    }), "/seller/programmes/workspace/instance", "overview"), /Abuja Stars/);
    await assert.rejects(loadNeoGeneratedPage(db, { ...programme, pageKey: "overview", offset: 10_001 }), { code: "invalid_page" });
    const expiry = new Date(Date.now() + 120_000).toISOString();
    const registration = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "programme", scopeRef: programme.instanceId, capabilities: ["form.submit"], expiresAt: expiry,
    });
    const registrationPage = await loadNeoPublicGeneratedPage(db, {
      ...programme, kind: "registration", pageKey: "registration", formKey: "team_registration", token: registration.token,
    });
    assert.deepEqual(registrationPage.components.map(({ type }) => type), ["text", "form"]);
    assert.doesNotMatch(JSON.stringify(registrationPage), /team_fee|Competition Overview|"payments"|"pages"/);
    const status = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: team.id, capabilities: ["status.read_own"], expiresAt: expiry,
    });
    const publicStatus = { ...programme, pageKey: "status", kind: "status" as const, submissionId: team.id, token: status.token };
    assert.deepEqual((await loadNeoPublicGeneratedPage(db, publicStatus)).components[0]?.content, {
      kind: "summary", items: [{ label: "Registration status", value: "Draft" }],
    });
    await assert.rejects(loadNeoPublicGeneratedPage(db, { ...publicStatus, submissionId: "another-submission" }));
    await assert.rejects(loadNeoPublicGeneratedPage(db, { ...publicStatus, pageKey: "overview" }));
    await assert.rejects(loadNeoPublicGeneratedPage(db, { ...publicStatus, token: `x${status.token}` }));
    await assert.rejects(loadNeoPublicGeneratedPage(db, { ...publicStatus, instanceId: legacyInstance.id }));
    const expired = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: team.id, capabilities: ["status.read_own"],
      now: "2025-01-01T00:00:00.000Z", expiresAt: "2025-01-01T00:01:00.000Z",
    });
    await assert.rejects(loadNeoPublicGeneratedPage(db, { ...publicStatus, token: expired.token }));
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: status.record.id });
    await assert.rejects(loadNeoPublicGeneratedPage(db, publicStatus));
    const entry = { ...programme, pageKey: "overview" };
    const invitation = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: "+2348014500002", roleKey: "reviewer",
      scopes: [{ type: "application", ref: definitionId }], expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reader.id, token: invitation.token });
    const reviewer = await loadNeoGeneratedPage(db, { ...entry, actorUserId: reader.id });
    assert(reviewer.components.some(({ type }) => type === "record_list"));
    assert(reviewer.components.every(({ type }) => type !== "payment" && type !== "financial_summary"));
    const reviewerTable = await loadNeoGeneratedPage(db, { ...entry, actorUserId: reader.id, search: "Stars" });
    assert.match(JSON.stringify(reviewerTable), /Abuja Stars/);
    assert.match(JSON.stringify(reviewerTable), /Private Stars Record/);
    const reviewerRecords = await queryGenericRecords(db, { ...programme, actorUserId: reader.id, recordType: "team" });
    assert.equal(reviewerRecords.total, 1);
    await assert.rejects(queryGenericRecords(db, {
      ...programme, instanceId: legacyInstance.id, actorUserId: reader.id, recordType: "team",
    }), { code: "forbidden" });
    const visitorRole = await createNeoWorkspaceRole(db, { ...actor, key: "page_visitor", name: "Programme visitor", permissions: ["programme.read"] });
    const visitor = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: limited.phoneNumber, roleKey: "page_visitor",
      scopes: [{ type: "application", ref: definitionId }], expiresAt: expiry,
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: limited.id, token: visitor.token });
    assert.deepEqual((await loadNeoGeneratedPage(db, { ...entry, actorUserId: limited.id })).components.map(({ type }) => type),
      ["text", "form", "calendar", "navigation", "registration"]);
    const corePermissions = ["programme.read", "submission.read", "submission.review"] as const;
    for (const [permission, component] of [
      ["document.read", "upload"], ["customer.read", "customer_profile"], ["submission.approve", "approval_card"],
    ] as const) {
      await updateNeoWorkspaceRole(db, { ...actor, roleId: visitorRole.id, permissions: [...corePermissions, permission] });
      const visible = (await loadNeoGeneratedPage(db, { ...entry, actorUserId: limited.id })).components.map(({ type }) => type);
      assert(visible.includes(component), permission);
      assert(visible.filter((type) => ["upload", "customer_profile", "approval_card"].includes(type)).length === 1);
    }
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: team.id, to: "submitted" });
    const reviewArgs = { ...entry, actorUserId: reader.id };
    const approval = (await loadNeoGeneratedPage(db, reviewArgs)).components.find(({ type }) => type === "approval_card");
    assert(approval?.content.kind === "approvals");
    assert.deepEqual(approval.content.entries.map(({ label }) => label), ["Check roster"]);
    const engine = createNeoWorkflowEngine(db);
    const workflowActor = { userId: reader.id, sessionId: "workspace-review-fixture" };
    const task = (await engine.listReviewQueue(workflowActor, { workspaceId: workspace.id, instanceId: programme.instanceId }))
      .find(({ submissionId }) => submissionId === team.id)!;
    const taskRef = { workspaceId: workspace.id, taskId: task.taskId };
    const decision = await engine.previewDecision(workflowActor, { ...taskRef, decision: "approve" });
    await engine.confirmDecision(workflowActor, { ...taskRef, confirmationId: decision.id, token: decision.token });
    const timeline = (await loadNeoGeneratedPage(db, reviewArgs)).components.find(({ type }) => type === "status_timeline");
    assert(timeline?.content.kind === "timeline" && timeline.content.entries.some(({ label }) => label === "approve"));
    await assert.rejects(loadNeoGeneratedPage(db, { ...entry, actorUserId: reader.id, pageKey: "payments" }), { code: "forbidden" });
    await assert.rejects(loadNeoGeneratedPage(db, { ...entry, workspaceId: stranger.id }), { code: "not_found" });

    const academy = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    academy.pages.push({ key: "overview", title: "Academy Overview", components: [
      { key: "students", type: "record_list", title: "Students", binding: { recordKey: "student" }, columns: ["student_name"] },
      { key: "tuition", type: "payment", title: "Tuition", binding: { paymentRuleKey: "tuition" } },
    ] });
    const academyInstance = await createTestProgramme(db, actor, "academy", academy);
    await assert.rejects(loadNeoGeneratedPage(db, { ...entry, instanceId: academyInstance.instanceId, actorUserId: reader.id }), { code: "forbidden" });
    const academyPage = await loadNeoGeneratedPage(db, { ...entry, instanceId: academyInstance.instanceId });
    assert.deepEqual(academyPage.components.map(({ type }) => type), ["record_list", "payment"]);
    assert.match(renderNeoGeneratedPage(academyPage, "/seller/programmes/workspace/academy", "overview"), /NGN 50,000\.00/);
    const staffParts = ["workspace", "programmes", workspace.id, programme.instanceId, "overview"];
    const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber: reader.phoneNumber });
    const staff = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: reader.phoneNumber, platform: "web" });
    const staffCookie = homesMobileSessionCookie(staff.token).split(";")[0];
    const env = {
      APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9145", AUTH_SESSION_SECRET: "local-generated-page-fixture-secret",
      RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
      MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    };
    const readAsStaff = async (parts: string[], session = staffCookie) =>
      (await webResponseForRequest(db, env, "GET", `/${parts.join("/")}?q=Stars&record=team`, undefined, { cookie: session }))!;
    assert.equal((await readAsStaff(staffParts, "")).status, 401);
    const staffPage = await readAsStaff(staffParts);
    assert.equal(staffPage.status, 200);
    assertNeoPageBudget(String(staffPage.body), 22_000, 5_000);
    assert.match(String(staffPage.body), /Abuja Stars/);
    assert.equal(staffPage.compress, true);
    await assertNeoWireBudget(createAppServer({ db, env: { ...env, PROCESS_ROLE: "web" } }),
      `/${staffParts.join("/")}?q=Stars&record=team`, staffCookie!, 5_000, /Abuja Stars/);
    const localised = async (draftHausaWorkspaces = [workspace.id]) => (await webResponseForRequest(db, { ...env, NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({
      locale: "ar-NG", dir: "rtl", timeZone: "Pacific/Honolulu",
      draftHausaWorkspaces,
      messages: { "web.Programme reports": "تقارير", [`data.${workspace.id}.${programme.instanceId}.page.overview.title`]: "Competition <overview>" },
    }) }, "GET", `/${staffParts.join("/")}`, undefined, { cookie: staffCookie }))!;
    await db.execute("UPDATE neo_workspaces SET locale = 'ha-NG', timezone = 'America/New_York' WHERE id = $1", [workspace.id]);
    const withoutOptIn = await localised([academyInstance.instanceId]);
    assert.equal(withoutOptIn.headers?.["Content-Language"], "en-NG");
    assert.doesNotMatch(String(withoutOptIn.body), /Rahotannin shiri/);
    const hausa = await localised();
    assert.equal(hausa.headers?.["Content-Language"], "ha-NG");
    assert.match(String(hausa.body), /Competition &lt;overview&gt;/);
    assert.match(String(hausa.body), /<html lang="ha-NG" dir="ltr">/);
    assert.match(String(hausa.body), /Rahotannin shiri/);
    assert.match(String(hausa.body), /<span lang="en" dir="ltr">Search records<\/span>/);
    assert.match(String(hausa.body), /aria-label="Programme pages"/);
    assert.doesNotMatch(String(hausa.body), /aria-label="<span|تقارير/);
    const closesAt = "2035-01-01T00:00:00.000Z";
    assert.ok(String(hausa.body).includes(new Intl.DateTimeFormat("ha-NG", {
      dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York",
    }).format(new Date(closesAt))));
    await db.execute("UPDATE neo_workspaces SET timezone = 'Mars/Base' WHERE id = $1", [workspace.id]);
    const invalidZone = await localised();
    assert.equal(invalidZone.headers?.["Content-Language"], "ha-NG");
    assert.match(String(invalidZone.body), /The configured timezone is unavailable/);
    assert.doesNotMatch(String(invalidZone.body), /The configured language is unavailable/);
    assert.ok(String(invalidZone.body).includes(new Intl.DateTimeFormat("ha-NG", {
      dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos",
    }).format(new Date(closesAt))));
    await db.execute("UPDATE neo_workspaces SET locale = 'zz-ZZ', timezone = 'Africa/Lagos' WHERE id = $1", [workspace.id]);
    const fallback = await localised();
    assert.equal(fallback.headers?.["Content-Language"], "en-NG");
    assert.match(String(fallback.body), /The configured language is unavailable/);
    await db.execute("UPDATE neo_workspaces SET locale = 'en-NG', timezone = 'Africa/Lagos' WHERE id = $1", [workspace.id]);
    assert.doesNotMatch(String(staffPage.body), /Verified payments|Refunds|Net received|NGN 100,000/);
    assert.equal((await readAsStaff(["workspace", "programmes", workspace.id, academyInstance.instanceId, "overview"])).status, 404);
    await revokeHomesMobileSession(db, { sessionId: staff.session.sessionId, participantId: participant.id });
    assert.equal((await readAsStaff(staffParts)).status, 401);

    const address = await createAddress(db, {
      userId: owner.id, recipientName: "Programme Office", phoneNumber: owner.phoneNumber, line1: "Programme Office", city: "Abuja", state: "FCT",
    });
    await createMerchant(db, {
      ownerUserId: owner.id, pickupAddressId: address.id, whatsappNumber: owner.phoneNumber,
      businessName: "Programme Office", category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
    });
    const session = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, owner.phoneNumber)).token);
    const signingSecret = env.AUTH_SESSION_SECRET;
    const cookie = sellerSessionCookie(session, signingSecret).split(";")[0];
    const baseParts = ["seller", "programmes", workspace.id, programme.instanceId, "overview"];
    const readAsSeller = async (parts: string[], requestCookie: string | undefined, method = "GET") =>
      (await webResponseForRequest(db, env, method, `/${parts.join("/")}?q=stars`, undefined, { cookie: requestCookie }))!;
    assert.equal((await readAsSeller(baseParts, undefined)).status, 401);
    assert.equal((await readAsSeller(baseParts, cookie, "POST")).status, 405);
    const response = await readAsSeller(baseParts, cookie);
    assert.equal(response.status, 200);
    assert.equal(response.headers?.["Cache-Control"], "private, no-store");
    assert.match(String(response.body), /Competition Overview/);
    const previewPage = await readAsSeller(["seller", "programmes", workspace.id, "preview", definitionId, "overview"], cookie);
    assert.equal(previewPage.status, 200);
    assert.match(String(previewPage.body), /<th scope="col">Team name<\/th>/);
    assert.doesNotMatch(String(previewPage.body), /Abuja Stars|local-generated-page-fixture-secret/);
    await db.execute(
      `INSERT INTO neo_programme_submissions
       (id, workspace_id, instance_id, kind, record_key, answers_json, status, created_by_user_id, created_at, updated_at)
       SELECT 'pagination-' || n, $1, $2, 'application', 'team',
         jsonb_build_object('team_name', 'Pagination Team ' || n)::text, 'draft', $3, $4, $4
       FROM generate_series(1, 26) n`,
      [workspace.id, programme.instanceId, owner.id, new Date().toISOString()],
    );
    const pagination = { ...entry, search: "Pagination Team", searchRecord: "team" };
    const first = await loadNeoGeneratedPage(db, pagination);
    const second = await loadNeoGeneratedPage(db, { ...pagination, offset: 25 });
    const table = (value: typeof first) => value.components.find(({ key }) => key === "record_list")?.content;
    const firstTable = table(first);
    const secondTable = table(second);
    assert(firstTable?.kind === "table" && firstTable.table.rows.length === 25 && firstTable.table.hasNext);
    assert(secondTable?.kind === "table" && secondTable.table.rows.length === 1 && !secondTable.table.hasNext);
    assert(firstTable.table.rows.every(([label]) => label !== secondTable.table.rows[0]?.[0]));
    assert.match(renderNeoGeneratedPage(first, "/workspace/programmes/w/p", "overview"), /offset=25&amp;q=Pagination\+Team&amp;record=team/);
  } finally {
    await db.close();
  }
});
