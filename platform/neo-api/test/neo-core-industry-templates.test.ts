import "./support/block-network";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { compileNeoApplicationDraft } from "../src/neo-core/application-definition";
import { replayNeoApplicationDefinitionVersion } from "../src/neo-core/application-lifecycle";
import { educationConsultantDefinition } from "../src/neo-core/education-consultant";
import { compileIndustryExtension, industryTemplateCatalogue, resolveIndustryTemplate } from "../src/neo-core/industry-template-catalogue";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, suspendNeoWorkspaceMember } from "../src/neo-core/membership";
import { createProgrammeInstance, getProgrammeInstance } from "../src/neo-core/programme-runtime";
import { listNeoWorkspaceAuditEvents } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

test("template and extension contracts reject unknown versions and invalid references", () => {
  const catalogue = industryTemplateCatalogue();
  assert.equal(catalogue.contractVersion, 1);
  const planned = catalogue.templates.filter(({ status }) => status === "planned");
  assert.deepEqual(planned.map(({ id }) => id), [
    "membership-association", "appointment-booking", "event-management", "property-management", "solar-aftercare",
  ]);
  for (const { id } of planned) assert.equal(resolveIndustryTemplate(id, 1), undefined);
  assert.equal(resolveIndustryTemplate("football-competition", 2), undefined);
  assert.throws(() => compileIndustryExtension(educationConsultantDefinition, { contractVersion: 2 as 1 }), /Unsupported industry extension/);
  assert.throws(() => compileIndustryExtension(educationConsultantDefinition, {
    contractVersion: 1, documentRules: [{ recordKey: "applicant", fieldKey: "unknown", validityDays: 1, retentionDays: 1 }],
  }), /upload question/);
  assert.throws(() => compileIndustryExtension(educationConsultantDefinition, {
    contractVersion: 1, roles: [{ key: "reviewer", name: "Document reviewer", permissions: ["document.read"] }],
  }), /must match the application definition/);
  assert.equal(compileIndustryExtension(educationConsultantDefinition), undefined);
  assert.deepEqual(compileNeoApplicationDraft(educationConsultantDefinition).definition.payments.rules, []);
  assert.throws(() => compileNeoApplicationDraft({
    ...educationConsultantDefinition,
    capabilities: [...educationConsultantDefinition.capabilities, { key: "payments", kind: "payment", required: true }],
  }), /A payment capability requires/);
});

test("generic application engine cannot import or branch on industry templates", () => {
  const templateTerms = /industry[-_]?template|football|academy|education|consultant|group[-_]?travel|membership[-_]?association|appointment[-_]?booking|event[-_]?management|property[-_]?management|solar[-_]?aftercare/i;
  const identityContractLines = new Set([
    'identity: { name: string; type: "programme" | "academy" | "document_collection" | "group_travel" | "custom"; slug?: string; description?: string };',
    'const type = enumValue(identity.type, "$.identity.type", ["programme", "academy", "document_collection", "group_travel", "custom"] as const);',
  ]);
  function violations(source: string, allowIdentityContract = false) {
    return source.split("\n").map((line) => line.trim()).filter((line) =>
      templateTerms.test(line) && !(allowIdentityContract && identityContractLines.has(line)));
  }
  const domainModules = new Map([
    ["application-creation-terms.ts", "Natural-language intake recognises example wording before building a definition."],
    ["application-examples.ts", "Declarative scenario definitions."],
    ["education-consultant.ts", "Education intake definition and document policy."],
    ["football-competition.ts", "Football definition and document policy."],
    ["group-travel.ts", "Travel definition, roles and document policy."],
    ["training-academy.ts", "Academy definition and document policy."],
    ["industry-template-catalogue.ts", "Template package and extension registration."],
    ["industry-template-onboarding.ts", "Template selection and setup before entering the generic engine."],
  ]);
  const root = new URL("../src/neo-core/", import.meta.url);
  const files = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".ts"));
  assert.ok(files.some(({ name }) => name === "document-templates.ts"));
  for (const [name] of domainModules) assert.ok(files.some((file) => file.name === name), name);

  const seededBranch = '\nif (definition.identity.type === "academy") throw new Error();';
  assert.notEqual(violations('import { travel } from "./group-travel";').length, 0);
  for (const { name } of files) {
    if (domainModules.has(name)) continue;
    const source = readFileSync(new URL(name, root), "utf8");
    const allowIdentityContract = name === "application-definition.ts";
    assert.deepEqual(violations(source, allowIdentityContract), [], name);
    assert.deepEqual(violations(source + seededBranch, allowIdentityContract), [seededBranch.trim()], name);
  }
});

const env = {
  APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9469", AUTH_SESSION_SECRET: "synthetic-template-route-secret",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
};

async function createSeller(db: AppDatabase, name: string, phone: string) {
  const user = await createUser(db, { name, phoneNumber: phone, roles: ["merchant_owner"] });
  const address = await createAddress(db, {
    userId: user.id, recipientName: name, phoneNumber: phone, line1: "Registration Office", city: "Abuja", state: "FCT",
  });
  await createMerchant(db, {
    ownerUserId: user.id, pickupAddressId: address.id, whatsappNumber: phone, businessName: name,
    category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
  });
  return { user, signIn: async () => sellerSessionCookie(
    await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, phone)).token), env.AUTH_SESSION_SECRET,
  ) };
}

test("the HTTP template routes resolve seller sessions and enforce workspace access", async (t) => {
  const db = openTestDatabase();
  const server = createAppServer({ db, env: { ...env, PROCESS_ROLE: "web" } });
  t.after(async () => {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    await db.close();
  });
  await runMigrations(db);
  const seller = await createSeller(db, "Northside Education", "+2348016900003");
  const outsider = await createSeller(db, "Westside Education", "+2348016900004");
  const workspace = await createNeoWorkspace(db, { actorUserId: seller.user.id, name: "Northside Education", environment: "test" });
  await createNeoWorkspace(db, { actorUserId: outsider.user.id, name: "Westside Education", environment: "test" });
  const sellerCookie = (await seller.signIn()).split(";")[0]!;
  const outsiderCookie = (await outsider.signIn()).split(";")[0]!;
  const path = `/seller/programmes/${workspace.id}/templates`;
  const input = { templateId: "education-document-collection", version: 1, key: "education-intake", paymentAmounts: [] };

  await t.test("missing session secret returns sign-in before consulting the resolver", async () => {
    const response = await webResponseForRequest(db, { ...env, AUTH_SESSION_SECRET: undefined }, "POST",
      path + "/preview", JSON.stringify(input), {
        cookie: sellerCookie, contentType: "application/json",
        resolveNeoSession: async () => assert.fail("The template route must not resolve a session without a secret"),
      });
    assert.equal(response?.status, 401);
    assert.deepEqual(JSON.parse(String(response?.body)), { message: "Sign in to set up a template." });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(step: "preview" | "confirm", body: unknown, status: number, cookie?: string) {
    const headers = new Headers({ "content-type": "application/json" });
    if (cookie) headers.set("cookie", cookie);
    const response = await fetch(origin + path + "/" + step, { method: "POST", headers, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }

  await post("preview", input, 401);
  await post("preview", input, 403, outsiderCookie);
  assert.equal(await db.queryOne("SELECT id FROM platform_pending_confirmations WHERE domain = 'neo-industry-template'"), undefined);

  const review = await post("preview", input, 200, sellerCookie);
  assert.ok(review && typeof review === "object" && "confirm" in review);
  const { confirm } = review;
  await post("confirm", confirm, 401);
  await post("confirm", confirm, 403, outsiderCookie);
  assert.equal(await db.queryOne("SELECT id FROM neo_programme_instances"), undefined);

  const created = await post("confirm", confirm, 201, sellerCookie);
  assert.ok(created && typeof created === "object" && "instanceId" in created && typeof created.instanceId === "string");
  const instance = await getProgrammeInstance(db, { workspaceId: workspace.id, actorUserId: seller.user.id, instanceId: created.instanceId });
  assert.equal(instance.key, input.key);
  assert.equal(instance.status, "draft");
});

test("four industry templates onboard through the authenticated PostgreSQL application engine", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const version = await db.queryOne<{ version: string }>("SELECT current_setting('server_version_num') AS version");
  assert.equal(Math.floor(Number(version?.version) / 10_000), 17);

  const owner = await createSeller(db, "Programme manager", "+2348016900001");
  const alternate = await createSeller(db, "Second manager", "+2348016900002");
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.user.id, name: "Learning and travel workspace", environment: "test" });
  const foreign = await createNeoWorkspace(db, { actorUserId: owner.user.id, name: "Separate workspace", environment: "test" });
  const scope = { workspaceId: workspace.id, actorUserId: owner.user.id };
  const cookie = await owner.signIn();
  const alternateCookie = await alternate.signIn();
  const role = await createNeoWorkspaceRole(db, { ...scope, key: "templates_manager", name: "Templates manager", permissions: ["programme.manage"] });
  const { token: invite } = await createNeoWorkspaceInvitation(db, {
    ...scope, roleKey: role.key, invitedPhoneNumber: alternate.user.phoneNumber, expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: alternate.user.id, token: invite });
  const request = async (status: number, options: { step?: string; body?: unknown; workspaceId?: string; session?: string; contentType?: string } = {}) => {
    const { step, body, workspaceId = workspace.id, session = cookie, contentType = "application/json" } = options;
    const response = await webResponseForRequest(db, env, step ? "POST" : "GET",
      `/seller/programmes/${workspaceId}/templates${step ? "/" + step : ""}`,
      body === undefined ? undefined : JSON.stringify(body), { cookie: session, contentType });
    assert.equal(response?.status, status, String(response?.body));
    assert.equal(response?.headers?.["Cache-Control"], "private, no-store");
    return JSON.parse(String(response?.body));
  };
  const paymentAmounts = {
    "football-competition": [1_250_000],
    "training-academy": [2_000_000, 3_000_000, 4_000_000],
    "education-document-collection": [],
    "group-travel": [700_000, 900_000],
  } as const;
  const previewBody = (templateId: keyof typeof paymentAmounts, key: string) => ({
    templateId, version: 1, key, paymentAmounts: paymentAmounts[templateId],
  });
  const preview = (templateId: keyof typeof paymentAmounts, key: string, session = cookie) => request(200, {
    step: "preview", session, body: previewBody(templateId, key),
  });
  const previewRows = (workspaceId: string, actorUserId: string) => db.query(
    "SELECT id FROM platform_pending_confirmations WHERE tenant_id = $1 AND actor_id = $2 AND domain = 'neo-industry-template' ORDER BY id",
    [workspaceId, actorUserId],
  );

  await request(401, { session: "" });
  await request(403, { session: alternateCookie, workspaceId: foreign.id });
  await t.test("preview denies a foreign workspace without recording a confirmation", async () => {
    await request(403, { step: "preview", workspaceId: foreign.id, session: alternateCookie, body: previewBody("football-competition", "foreign") });
    assert.deepEqual(await previewRows(foreign.id, alternate.user.id), []);
  });
  const catalogue = await request(200);
  assert.deepEqual(catalogue, industryTemplateCatalogue());
  for (const id of ["solar-aftercare", "unknown"]) {
    await request(404, { step: "preview", body: { ...previewBody("football-competition", "unavailable"), templateId: id } });
  }
  await request(404, { step: "preview", body: { ...previewBody("football-competition", "wrong-version"), version: 2 } });
  await request(400, { step: "preview", body: previewBody("football-competition", "invalid/key") });
  await request(400, { step: "preview", body: { ...previewBody("football-competition", "spoof"), workspaceId: foreign.id } });
  await request(415, { step: "preview", contentType: "text/plain", body: {} });

  for (const amounts of [undefined, [], [0], [-1], [12.5], [1_000_000_000_000], [1, 2]]) {
    await request(400, { step: "preview", body: { ...previewBody("football-competition", "invalid-price"), paymentAmounts: amounts } });
  }
  await request(400, { step: "preview", body: { ...previewBody("education-document-collection", "unexpected-fee"), paymentAmounts: [1] } });

  const stale = await preview("training-academy", "stale");
  await db.execute(`UPDATE platform_pending_confirmations
    SET canonical_payload_json = jsonb_set(canonical_payload_json::jsonb, '{packageDigest}', to_jsonb($2::text))::text
    WHERE tenant_id = $1 AND domain = 'neo-industry-template' AND status = 'awaiting_confirmation'`, [workspace.id, "0".repeat(64)]);
  assert.equal((await request(409, { step: "confirm", body: stale.confirm })).message, "The template changed. Review it again.");
  assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions"), undefined);

  const expired = await preview("football-competition", "expired");
  await db.execute("UPDATE platform_pending_confirmations SET expires_at = $1 WHERE tenant_id = $2 AND domain = 'neo-industry-template'",
    [new Date(Date.now() - 1_000).toISOString(), workspace.id]);
  await request(409, { step: "confirm", body: expired.confirm });

  const original = await preview("football-competition", "league");
  const { confirm: footballConfirm } = await preview("football-competition", "league");
  assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions"), undefined);
  assert.equal(await db.queryOne("SELECT id FROM neo_programme_instances"), undefined);
  await request(409, { step: "confirm", body: original.confirm });
  await request(409, { step: "confirm", body: footballConfirm, workspaceId: foreign.id });
  await request(409, { step: "confirm", body: footballConfirm, session: alternateCookie });
  await request(409, { step: "confirm", body: footballConfirm, session: await owner.signIn() });
  await request(409, { step: "confirm", body: { ...footballConfirm, templateId: "training-academy" } });
  await request(400, { step: "confirm", body: { ...footballConfirm, key: "another-key" } });

  // A manager can preview the terms but cannot create a workspace role without that separate permission.
  const delegated = await preview("group-travel", "rollback", alternateCookie);
  await request(403, { step: "confirm", body: delegated.confirm, session: alternateCookie });
  assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions"), undefined);
  assert.equal(await db.queryOne("SELECT id FROM neo_workspace_roles WHERE key = 'travel_reviewer'"), undefined);
  const suspended = await preview("training-academy", "suspended", alternateCookie);
  await suspendNeoWorkspaceMember(db, { ...scope, memberId: member.id });
  await request(403, { step: "confirm", body: suspended.confirm, session: alternateCookie });
  await t.test("preview denies a suspended member without recording a confirmation", async () => {
    const before = await previewRows(workspace.id, alternate.user.id);
    await request(403, { step: "preview", session: alternateCookie, body: previewBody("training-academy", "suspended-new") });
    assert.deepEqual(await previewRows(workspace.id, alternate.user.id), before);
  });

  const cases = [
    ["football-competition", "league", "Abuja Football Competition", "team_registration", 32, 1],
    ["training-academy", "intake", "Training Academy", "student_registration", 200, 2],
    ["education-document-collection", "education", "Education Applications", "applicant_registration", 500, 7],
    ["group-travel", "summer-trip", "Group Travel", "travel_booking", 24, 1],
  ] as const;
  for (const [id, key, name, form, capacity, documents] of cases) {
    await t.test(id, async () => {
      const review = await preview(id, key);
      assert.equal(review.preview.name, name);
      assert.equal(review.preview.programmeStatus, "draft");
      assert.ok(review.preview.onboarding.length);
      assert.equal(review.preview.extension.contractVersion, 1);
      const reviewedFees = review.preview.definition.payments.rules.flatMap(
        (rule: { amountMinorUnits: number; instalments?: { amountMinorUnits: number }[] }) =>
          (rule.instalments ?? [rule]).map(({ amountMinorUnits }) => amountMinorUnits),
      );
      assert.deepEqual(reviewedFees, paymentAmounts[id]);
      if (id === "football-competition" || id === "training-academy") {
        assert.equal(review.preview.definition.capacity.maxAmountMinorUnits,
          capacity * paymentAmounts[id].reduce<number>((total, amount) => total + amount, 0));
      }
      const created = await request(201, { step: "confirm", body: review.confirm });
      const instance = await getProgrammeInstance(db, { ...scope, instanceId: created.instanceId });
      assert.deepEqual([instance.key, instance.name, instance.status, instance.effectiveMaxApplications], [key, name, "draft", capacity]);
      const replay = await replayNeoApplicationDefinitionVersion(db, { ...scope, versionId: created.versionId });
      assert.equal(replay.version.definitionId, created.definitionId);
      assert.deepEqual(replay.version.definition, review.preview.definition);
      assert.ok(replay.version.definition.forms.some(({ key }) => key === form));
      const policy = await db.queryOne<{ rules_json: string }>("SELECT rules_json FROM neo_document_policies WHERE workspace_id = $1 AND version_id = $2", [workspace.id, created.versionId]);
      assert.deepEqual(JSON.parse(policy!.rules_json), review.preview.extension.documentRules);
      assert.equal(review.preview.extension.documentRules.length, documents);
      const audit = (await listNeoWorkspaceAuditEvents(db, scope)).find(({ action, subjectId }) =>
        action === "neo.industry_template.instantiated" && subjectId === created.instanceId);
      assert.deepEqual(audit?.metadata.after, {
        templateId: id, templateVersion: 1, templateContractVersion: 1, extensionContractVersion: 1,
        definitionId: created.definitionId, versionId: created.versionId,
      });
      await request(409, { step: "confirm", body: review.confirm });
    });
  }

  const duplicate = await preview("football-competition", "league");
  await request(409, { step: "confirm", body: duplicate.confirm });
  assert.equal(Number((await db.queryOne<{ count: string }>("SELECT count(*) FROM neo_programme_instances WHERE workspace_id = $1", [workspace.id]))?.count), 4);
  assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions WHERE workspace_id = $1", [foreign.id]), undefined);

  const league = await db.queryOne<{ id: string }>("SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND key = 'league'", [workspace.id]);
  await createProgrammeInstance(db, { ...scope, definitionId: league!.id, key: "reserved", name: "Reserved key" });
  const lateConflict = await preview("education-document-collection", "reserved");
  const before = await db.queryOne("SELECT count(*) FROM neo_document_policies WHERE workspace_id = $1", [workspace.id]);
  await request(409, { step: "confirm", body: lateConflict.confirm });
  assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND key = 'reserved'", [workspace.id]), undefined);
  assert.deepEqual(await db.queryOne("SELECT count(*) FROM neo_document_policies WHERE workspace_id = $1", [workspace.id]), before);

});
