import assert from "node:assert/strict";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { webResponseForRequest } from "../src/entry/web";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("seller application routes use the JSON planner transport and require an exact publish action from a delegated manager", async (t) => {
  const db = openTestDatabase();
  const env = {
    APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9350", AUTH_SESSION_SECRET: "mock-route-signing-secret",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: false, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    OPENAI_API_KEY: "mock-planner-key",
  };
  const description = "Create a football competition in Abuja for 32 teams, 18 players, ₦100,000, organiser approval.";
  const definition = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
  definition.identity.description = "Football competition in Abuja";
  definition.scheduledActions = [];
  const transport = t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const request = JSON.parse(String(init?.body));
    assert.equal(request.text.format.type, "json_object");
    const turn = JSON.parse(request.input[1].content);
    assert.equal(turn.description, description);
    definition.roles = [turn.roles.find((role: { key: string }) => role.key === "owner")];
    definition.workflow.approvals = [{
      recordKey: "team", steps: [{ key: "organiser_review", label: "Organiser review", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 }],
    }];
    return Response.json({ output_text: JSON.stringify({ kind: "draft", definition }) });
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
    const preview = await post("preview", { description });
    assert.equal(preview?.status, 200);
    assert.equal(preview.headers?.["Cache-Control"], "private, no-store");
    const result = JSON.parse(String(preview.body));
    assert.equal(result.kind, "preview");
    assert.equal(result.preview.summary.maxRegistrations, 32);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(await db.queryOne("SELECT id FROM neo_application_definitions"), undefined);

    const reviewPage = await webResponseForRequest(db, env, "POST", `/seller/programmes/${workspace.id}/create/preview`,
      new URLSearchParams({ description }).toString(), { cookie, contentType: "application/x-www-form-urlencoded" });
    assert.equal(reviewPage?.status, 200);
    assert.match(String(reviewPage.body), /name="token"/);
    assert.equal(reviewPage.compress, false);
    assert.equal(reviewPage.headers?.["Cache-Control"], "private, no-store, no-transform");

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
