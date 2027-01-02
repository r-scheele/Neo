import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { webResponseForRequest } from "../src/entry/web";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("seller application routes use the JSON planner transport and require an exact publish action from a delegated manager", async (t) => {
  const db = openTestDatabase();
  const env = {
    APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9350", AUTH_SESSION_SECRET: "mock-route-signing-secret",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: false, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    OPENAI_API_KEY: "mock-planner-key",
    NEO_MODEL_BUDGET: JSON.stringify({
      version: "neo-model-budget-v1", softPercent: 100,
      turn: { tokens: 40_000, costNanos: 100_000 }, goal: { tokens: 40_000, costNanos: 100_000 },
      primary: { model: "mock-model", maximumInputTokens: 32_000, maximumOutputTokens: 1_000, inputNanosPerToken: 1, outputNanosPerToken: 2 },
    }),
  };
  const description = "Create a football competition in Abuja for 32 teams. Allow up to 18 players per team. Charge ₦100,000 per team. Owner approval.";
  const reviewDescription = `${description} Review in the browser.`;
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.identity.description = "Football competition in Abuja";
  definition.scheduledActions = [];
  definition.forms[0]!.sections[1]!.repeatable!.min = 0;
  definition.capacity.participantLimits[0]!.minPerRecord = 0;
  const transport = t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const request = JSON.parse(String(init?.body));
    assert.equal(request.text.format.type, "json_object");
    assert.equal(request.model, "mock-model");
    assert.equal(request.max_output_tokens, 1_000);
    const turn = JSON.parse(request.input[1].content);
    assert.ok([description, reviewDescription].includes(turn.description));
    definition.roles = [turn.roles.find((role: { key: string }) => role.key === "owner")];
    definition.workflow.approvals = [{
      recordKey: "team", steps: [{ key: "organiser_review", label: "Organiser review", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 }],
    }];
    return Response.json({ output_text: JSON.stringify({ kind: "draft", definition }),
      usage: { input_tokens: 80, output_tokens: 50, total_tokens: 130 } });
  });
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348015000006", name: "Football organiser", roles: ["merchant_owner"] });
    const owner = await createUser(db, { phoneNumber: "+2348015000010", name: "League owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Abuja Football", environment: "test" });
    const manager = await createNeoWorkspaceRole(db, {
      actorUserId: owner.id, workspaceId: workspace.id, key: "programme_manager", name: "Programme manager",
      permissions: ["programme.manage"],
    });
    assert.deepEqual(manager.permissions, ["programme.manage"]);
    const { token } = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, roleKey: manager.key,
      invitedPhoneNumber: user.phoneNumber, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token });
    const address = await createAddress(db, {
      userId: user.id, recipientName: "Football organiser", phoneNumber: user.phoneNumber, line1: "Football Office", city: "Abuja", state: "FCT",
    });
    await createMerchant(db, {
      ownerUserId: user.id, pickupAddressId: address.id, whatsappNumber: user.phoneNumber,
      businessName: "Abuja Football", category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
    });
    const session = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, user.phoneNumber)).token);
    const cookie = sellerSessionCookie(session, env.AUTH_SESSION_SECRET);
    const post = (step: string, payload: unknown, sessionCookie: string | undefined = cookie, contentType = "application/json") =>
      webResponseForRequest(db, env, "POST", `/seller/programmes/${workspace.id}/create/${step}`, JSON.stringify(payload), {
        cookie: sessionCookie, contentType,
      });
    assert.equal((await post("preview", { description }, ""))?.status, 401);
    assert.equal((await post("preview", { description }, cookie, "text/plain"))?.status, 415);
    assert.equal(transport.mock.callCount(), 0);
    assert.equal(JSON.parse(String((await post("preview", { description: "help" }))?.body)).kind, "needs_input");
    assert.equal(JSON.parse(String((await post("preview", { description: "Create a registration" }))?.body)).kind, "needs_input");
    assert.equal(JSON.parse(String((await post("preview", { description }))?.body)).kind, "budget_unavailable");
    assert.equal(transport.mock.callCount(), 0);
    const now = Date.now();
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('planner-v1','planner',1,'Planner', '{"ai_units":50000}'),
             ('planner-v2','planner',2,'Limited planner', '{"ai_units":130}')`);
    const billing = createNeoWorkspaceBilling(db);
    await confirmTestBillingChange(billing, { workspaceId: workspace.id, actorUserId: owner.id, operationId: "test-plan", transition: {
      kind: "activate", planVersionId: "planner-v1",
      period: { startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 60_000).toISOString() },
    } });
    const preview = await post("preview", { description });
    assert.equal(preview?.status, 200);
    assert.equal(preview.headers?.["Cache-Control"], "private, no-store");
    const result = JSON.parse(String(preview.body));
    assert.equal(result.kind, "preview");
    assert.equal(result.preview.summary.maxRegistrations, 32);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(JSON.parse(String((await post("preview", { description }))?.body)).kind, "replay");
    assert.equal((await billing.check(workspace.id, "ai_units")).used, 130);
    await confirmTestBillingChange(billing, { workspaceId: workspace.id, actorUserId: owner.id, operationId: "test-quota",
      transition: { kind: "change_plan", planVersionId: "planner-v2" } });
    const denied = JSON.parse(String((await post("preview", { description: description + " Start next month." }))?.body));
    assert.equal(denied.kind, "plan_limit");
    assert.match(denied.message, /upgrade the workspace plan/);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal((await billing.check(workspace.id, "ai_units")).used, 130);
    assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions"), undefined);
    await confirmTestBillingChange(billing, { workspaceId: workspace.id, actorUserId: owner.id, operationId: "test-restore",
      transition: { kind: "change_plan", planVersionId: "planner-v1" } });

    await db.execute("UPDATE neo_workspaces SET locale = 'ha-NG' WHERE id = $1", [workspace.id]);
    const hausaEnv = { ...env, NEO_PUBLIC_REGISTRATION_COPY: JSON.stringify({ draftHausaWorkspaces: [workspace.id] }) };
    const formPreview = (description: string) => webResponseForRequest(db, hausaEnv, "POST", `/seller/programmes/${workspace.id}/create/preview`,
      new URLSearchParams({ description }).toString(), { cookie, contentType: "application/x-www-form-urlencoded" });
    const clarification = await formPreview("help");
    assert.match(String(clarification?.body), /<h2><span lang="en" dir="ltr">A few details are needed<\/span><\/h2>/);
    // A repeated turn in the same session is refused by the model budget, so the HTML review uses its own description.
    const reviewPage = await formPreview(reviewDescription);
    assert.equal(reviewPage?.status, 200);
    assert.match(String(reviewPage.body), /name="token"/);
    assert.equal(reviewPage.compress, false);
    assert.equal(reviewPage.headers?.["Cache-Control"], "private, no-store, no-transform");
    assert.equal(reviewPage.headers?.["Content-Language"], "ha-NG");
    for (const label of ["Up to 18 entries per team", "Record: Team", "Total payment limit: NGN 3,200,000.00"]) {
      assert.ok(String(reviewPage.body).includes(`<span lang="en" dir="ltr">${label}</span>`), label);
    }

    const reviewed = { ...result.publish, definition: result.preview.definition };
    assert.equal((await post("publish", { ...reviewed, action: "yes" }))?.status, 409);
    const published = await post("publish", reviewed);
    assert.equal(published?.status, 201);
    assert.equal(JSON.parse(String(published.body)).versionNumber, 1);
    assert.equal((await post("publish", reviewed))?.status, 409);
    assert.equal(transport.mock.callCount(), 2);
  } finally {
    await db.close();
  }
});
