import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, revokeNeoWorkspaceMember } from "../src/neo-core/membership";
import { createProgrammeInstance, createProgrammeSubmission } from "../src/neo-core/programme-runtime";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import type { ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability, type Observability } from "../src/shared/observability";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";

test("application verification keeps evidence out of server logs, telemetry and planner input through success, rejection, retry and erasure", { timeout: 120_000 }, async (t) => {
  const db = openTestDatabase();
  let server: Server | undefined;
  const evidence = {
    identityNumber: "90817263549",
    documentNumber: "DOC-QZ851942",
    documentImage: Buffer.from("synthetic-private-document-image-QZ8469"),
    name: "FixtureQuartz CypressFern",
    phone: "+2348095550163",
  };
  const canaries = {
    identityNumber: evidence.identityNumber,
    documentNumber: evidence.documentNumber,
    imageText: evidence.documentImage.toString(),
    imageBase64: evidence.documentImage.toString("base64"),
    imageBytes: JSON.stringify([...evidence.documentImage]),
    fullName: evidence.name,
    firstName: "FixtureQuartz",
    lastName: "CypressFern",
    phone: evidence.phone,
    phoneDigits: evidence.phone.slice(1),
  };
  const leaks = (value: unknown) => {
    const serialized = JSON.stringify(value, (_key, field) => field instanceof Error
      ? { ...field, message: field.message, stack: field.stack, cause: field.cause }
      : field).toLowerCase();
    return Object.entries(canaries).filter(([, marker]) => serialized.includes(marker.toLowerCase())).map(([label]) => label);
  };
  for (const [label, marker] of Object.entries(canaries)) assert.ok(leaks({ nested: [marker] }).includes(label));

  try {
    await runMigrations(db);
    const owner = await createUser(db, { name: "Verification Desk", phoneNumber: "+2348095550164" });
    const applicant = await createUser(db, { name: evidence.name, phoneNumber: evidence.phone, roles: ["buyer"] });
    const stranger = await createUser(db, { name: "Other Workspace Owner", phoneNumber: "+2348095550165" });
    await createNeoWorkspace(db, { actorUserId: stranger.id, name: "Other Workspace", environment: "test" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Verification Workspace", environment: "test" });
    const ownerScope = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, {
      ...ownerScope, key: "league", name: "League", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const definition = { ...ownerScope, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, definition);
    const { version } = await publishNeoApplicationDefinition(db, { ...definition, expectedDigest: preview.digestSha256 });
    const programme = await createProgrammeInstance(db, { ...definition, versionId: version.id, key: "season", name: "Season" });
    const invitation = await createNeoWorkspaceInvitation(db, {
      ...ownerScope, invitedPhoneNumber: applicant.phoneNumber, roleKey: "administrator",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: applicant.id, token: invitation.token });
    const application = await createProgrammeSubmission(db, {
      ...ownerScope, actorUserId: applicant.id, instanceId: programme.id, kind: "application",
    });
    await revokeNeoWorkspaceMember(db, { ...ownerScope, memberId: member.id });

    async function cookieFor(phoneNumber: string) {
      const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber });
      const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
      return homesMobileSessionCookie(session.token).split(";")[0]!;
    }
    const ownerCookie = await cookieFor(owner.phoneNumber);
    const applicantCookie = await cookieFor(applicant.phoneNumber);
    const strangerCookie = await cookieFor(stranger.phoneNumber);

    const logs: unknown[] = [];
    const telemetry: unknown[] = [];
    const plannerInputs: ConversationPlannerInput[] = [];
    const sink = createObservability({ enabled: true, write: (line) => logs.push(JSON.parse(line)) });
    const observability: Observability = {
      ...sink,
      recordHttpRequest(input) {
        telemetry.push(structuredClone(input));
        sink.recordHttpRequest(input);
      },
      recordProviderEvent(input) {
        telemetry.push(input);
        sink.recordProviderEvent(input);
      },
    };
    for (const method of ["log", "info", "warn", "error"] as const) {
      t.mock.method(console, method, (...args: unknown[]) => logs.push(args.map((argument) =>
        argument instanceof Error ? argument.stack : argument)));
    }

    let now = new Date();
    const successRef = randomUUID();
    const reviewRef = randomUUID();
    const retryRef = randomUUID();
    const mockDocuments = new Map<string, typeof evidence>([successRef, reviewRef, retryRef].map((reference) => [reference, evidence]));
    const providerCalls: string[] = [];
    let reviewCalls = 0;
    server = createAppServer({
      db, observability,
      env: {
        APP_ENV: "test", APP_URL: "http://127.0.0.1:9463", DATABASE_URL: testPostgresDatabaseUrl(),
        RUN_LIVE_INTEGRATION_TESTS: false, AUTH_SESSION_SECRET: "test-verification-session-secret",
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_NIN_PROVIDER: true,
        MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
      },
      neoApplicationVerification: {
        clock: () => now,
        async checkEvidence(context, reference) {
          const document = mockDocuments.get(reference);
          if (!document) return undefined;
          assert.equal(document.name, evidence.name);
          assert.equal(document.phone, evidence.phone);
          assert.equal(document.identityNumber, evidence.identityNumber);
          assert.equal(document.documentNumber, evidence.documentNumber);
          assert.deepEqual(document.documentImage, evidence.documentImage);
          assert.equal(context.subjectUserId, applicant.id);
          assert.deepEqual(context.application, { instanceId: programme.id, submissionId: application.id });
          providerCalls.push(reference);
          const result = reference === reviewRef ? "review"
            : reference === retryRef && providerCalls.filter((call) => call === retryRef).length === 1 ? "retry" : "verified";
          return { workspaceId: workspace.id, requestId: context.requestId, result, rawEvidence: document };
        },
        async reviewEvidence(_tx, context, reference) {
          if (!mockDocuments.has(reference)) return undefined;
          reviewCalls += 1;
          return { workspaceId: workspace.id, requestId: context.requestId, result: reference === reviewRef ? "verified" : "rejected" };
        },
      },
      conversationPlanner: {
        ...mockConversationPlanner,
        plan(input) {
          plannerInputs.push(structuredClone(input));
          return mockConversationPlanner.plan(input);
        },
      },
    });
    server.listen(9463, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:9463";
    const collection = `/workspace/programmes/${programme.id}/applications/${application.id}/verification`;
    async function http(path: string, cookie: string, expected: number, fields?: Record<string, string>) {
      const response = await fetch(origin + path, {
        headers: { cookie, "x-request-id": evidence.identityNumber },
        ...(fields ? { method: "POST", body: new URLSearchParams(fields) } : {}),
      });
      assert.equal(response.status, expected, `${fields?.action ?? "read"} status`);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const requestId = response.headers.get("x-request-id");
      assert.ok(requestId?.startsWith("req_"), "verification must generate its own request ID");
      assert.ok(telemetry.some((entry) => (entry as { requestId?: string }).requestId === requestId));
      assert.ok(logs.some((entry) => (entry as { event?: string; requestId?: string }).event === "http.request"
        && (entry as { requestId?: string }).requestId === requestId));
      const payload = await response.json() as {
        csrf: string; policyVersion: string; requestId: string; status: string; attempts: number; confirmation: string;
      };
      assert.deepEqual(leaks(payload), [], "HTTP response contains private fixture data");
      return payload;
    }
    await http(collection, "", 401);
    await http(collection, strangerCookie, 404);
    await http(`${collection}/${evidence.documentNumber}`, applicantCookie, 404);
    const opening = await http(collection, ownerCookie, 200);
    const openFields = { csrf: opening.csrf, action: "open", idempotencyKey: randomUUID(), kind: "document" };
    await http(collection, strangerCookie, 403, openFields);
    await http(collection, ownerCookie, 400, { ...openFields, workspaceId: workspace.id });
    await http(collection, ownerCookie, 413, { ...openFields, idempotencyKey: "x".repeat(8192) });

    async function request() {
      const opened = await http(collection, ownerCookie, 201, { ...openFields, idempotencyKey: randomUUID() });
      assert.equal(opened.status, "awaiting_consent");
      const id = opened.requestId;
      const path = `${collection}/${id}`;
      const read = await http(path, applicantCookie, 200);
      const { csrf } = read;
      const consent = await http(path, applicantCookie, 200, { csrf, action: "consent", decision: "grant", policyVersion: read.policyVersion });
      assert.equal(consent.status, "ready");
      const staff = await http(path, ownerCookie, 200);
      return { id, path, csrf, staffCsrf: staff.csrf };
    }

    async function assertPrivate(phase: string, id: string, auditAction: string) {
      assert.equal(plannerInputs.length, ["success", "rejection", "retry", "erasure"].indexOf(phase), "verification itself must bypass AI");
      const body = `Could you find cooking supplies for me? Fixture check ${phase}.`;
      const raw = JSON.stringify({ eventId: `planner-${phase}`, providerMessageId: `msg-${phase}`, fromPhoneNumber: evidence.phone, messageType: "text", body });
      const response = await fetch(origin + "/webhooks/whatsapp", {
        method: "POST", body: raw,
        headers: { "content-type": "application/json", "x-neo-whatsapp-signature": createMockWhatsAppSignature(raw) },
      });
      assert.equal(response.status, 200);
      for (let i = 0; i < 150 && !plannerInputs.some((input) => input.body === body); i += 1) await delay(40);
      assert.ok(plannerInputs.some((input) => input.body === body), `planner capture did not observe the ${phase} control message`);
      const audit = await db.query<{ action: string }>("SELECT * FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2", [workspace.id, id]);
      assert.ok(audit.some((event) => event.action === `neo.verification.${auditAction}`), `${phase} audit event was not recorded`);
      const lifecycle = await db.query("SELECT * FROM platform_lifecycle_events");
      for (const [channel, captured] of Object.entries({ logs, telemetry, plannerInputs, audit, lifecycle })) {
        assert.deepEqual(leaks(captured), [], `${phase} ${channel} contains private fixture data`);
      }
    }

    const success = await request();
    await http(success.path, strangerCookie, 404);
    await http(success.path, ownerCookie, 404, { csrf: success.staffCsrf, action: "check", evidenceRef: successRef });
    await http(success.path, applicantCookie, 404, { csrf: success.csrf, action: "preview", decision: "erase" });
    await http(success.path, applicantCookie, 400, { csrf: success.csrf, action: "check", evidenceRef: JSON.stringify(evidence) });
    assert.equal((await http(success.path, applicantCookie, 200, { csrf: success.csrf, action: "check", evidenceRef: successRef })).status, "verified");
    await assertPrivate("success", success.id, "verified");

    const rejection = await request();
    assert.equal((await http(rejection.path, applicantCookie, 200, { csrf: rejection.csrf, action: "check", evidenceRef: reviewRef })).status, "review");
    await http(rejection.path, ownerCookie, 409, { csrf: rejection.staffCsrf, action: "confirm" });
    const reject = await http(rejection.path, ownerCookie, 200, { csrf: rejection.staffCsrf, action: "preview", decision: "reject" });
    await http(success.path, ownerCookie, 409, { csrf: success.staffCsrf, action: "confirm", confirmation: reject.confirmation });
    assert.equal((await http(rejection.path, ownerCookie, 200, { csrf: rejection.staffCsrf, action: "confirm", confirmation: reject.confirmation })).status, "rejected");
    await assertPrivate("rejection", rejection.id, "rejected");

    const retry = await request();
    const checkRetry = { csrf: retry.csrf, action: "check", evidenceRef: retryRef };
    assert.equal((await http(retry.path, applicantCookie, 200, checkRetry)).status, "retry");
    await http(retry.path, applicantCookie, 409, checkRetry);
    now = new Date(now.getTime() + 60_001);
    const retried = await http(retry.path, applicantCookie, 200, checkRetry);
    assert.equal(retried.status, "verified");
    assert.equal(retried.attempts, 2);
    await assertPrivate("retry", retry.id, "retry");

    const manual = await request();
    assert.equal((await http(manual.path, applicantCookie, 200, { csrf: manual.csrf, action: "check", evidenceRef: reviewRef })).status, "review");
    const contradictsApproval = await http(manual.path, ownerCookie, 200, { csrf: manual.staffCsrf, action: "preview", decision: "approve", evidenceRef: retryRef });
    await http(manual.path, ownerCookie, 409, { csrf: manual.staffCsrf, action: "confirm", confirmation: contradictsApproval.confirmation, evidenceRef: retryRef });
    assert.equal((await http(manual.path, applicantCookie, 200)).status, "review");
    const approve = await http(manual.path, ownerCookie, 200, { csrf: manual.staffCsrf, action: "preview", decision: "approve", evidenceRef: reviewRef });
    const approveFields = { csrf: manual.staffCsrf, action: "confirm", confirmation: approve.confirmation };
    await http(manual.path, ownerCookie, 400, { ...approveFields, evidenceRef: retryRef });
    assert.equal((await http(manual.path, ownerCookie, 200, { ...approveFields, evidenceRef: reviewRef })).status, "verified");
    assert.equal(reviewCalls, 2);

    const erase = await http(success.path, ownerCookie, 200, { csrf: success.staffCsrf, action: "preview", decision: "erase" });
    const eraseFields = { csrf: success.staffCsrf, action: "confirm", confirmation: erase.confirmation };
    const execute = db.execute.bind(db);
    const fault = t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("DELETE FROM neo_verification_requests")) throw new Error(JSON.stringify(evidence));
      return await execute(sql, params);
    });
    await http(success.path, ownerCookie, 500, eraseFields);
    fault.mock.restore();
    assert.ok(logs.some((entry) => (entry as { event?: string }).event === "neo.verification.error"));
    assert.equal((await http(success.path, ownerCookie, 200, eraseFields)).status, "erased");
    await http(success.path, ownerCookie, 409, eraseFields);
    await http(success.path, applicantCookie, 404);
    assert.equal(await db.queryOne("SELECT id FROM neo_verification_attempts WHERE request_id = $1", [success.id]), undefined);
    assert.deepEqual(providerCalls, [successRef, reviewRef, retryRef, retryRef, reviewRef]);
    await assertPrivate("erasure", success.id, "erased");
  } finally {
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await db.close();
  }
});
