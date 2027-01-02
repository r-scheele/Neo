import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createNeoVerificationService } from "../src/neo-core/identity-verification";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, revokeNeoWorkspaceMember } from "../src/neo-core/membership";
import { createProgrammeInstance, createProgrammeSubmission } from "../src/neo-core/programme-runtime";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import type { ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability, type Observability } from "../src/shared/observability";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

function identifierMarkers(value: string) {
  const bytes = Buffer.from(value);
  const markers = new Set([value, encodeURIComponent(value), [...bytes].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")]);
  for (let start = 0; start <= value.length - 6; start += 1) markers.add(value.slice(start, start + 6));
  for (const encoding of ["base64", "base64url"] as const) {
    markers.add(bytes.toString(encoding));
    // When part of a larger encoded message, only whole triples inside the marker are stable.
    for (let start = 0; start < 3; start += 1) {
      const end = start + Math.floor((bytes.length - start) / 3) * 3;
      if (end - start >= 6) markers.add(bytes.subarray(start, end).toString(encoding));
    }
  }
  return [...markers];
}

test("application verification keeps evidence out of server logs, telemetry and planner input through success, rejection, retry and erasure", { timeout: 120_000 }, async (t) => {
  const db = openTestDatabase();
  let server: Server | undefined;
  const sessionSecret = "test-verification-session-secret";
  const evidence = {
    identityNumber: "90817263549",
    documentNumber: "DOC-QZ851942",
    documentImage: Buffer.from("synthetic-private-document-image-QZ8469"),
    name: "FixtureQuartz CypressFern",
    phone: "+2348095550163",
  };
  const canaries = {
    identityNumber: identifierMarkers(evidence.identityNumber),
    documentNumber: identifierMarkers(evidence.documentNumber),
    image: [evidence.documentImage.toString(), evidence.documentImage.toString("base64"), evidence.documentImage.toString("base64url"),
      JSON.stringify([...evidence.documentImage])],
    name: [evidence.name, ...evidence.name.split(" "), encodeURIComponent(evidence.name)],
    phone: identifierMarkers(evidence.phone),
  };
  const leaks = (value: unknown) => {
    const serialized = JSON.stringify(value, (_key, field) => field instanceof Error
      ? { ...field, message: field.message, stack: field.stack, cause: field.cause }
      : field).toLowerCase()
      // Random IDs and hashes can contain six of these digits by chance.
      .replace(/\b(?:[0-9a-f]{64}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/g, "");
    const found = Object.entries(canaries)
      .filter(([, markers]) => markers.some((marker) => serialized.includes(marker.toLowerCase())))
      .map(([label]) => label);
    if (new RegExp(`[*•]{2,}${evidence.identityNumber.slice(-4)}`).test(serialized)) found.push("maskedIdentityNumber");
    return found;
  };
  for (const [label, markers] of Object.entries(canaries)) {
    for (const marker of markers) assert.ok(leaks({ nested: [marker] }).includes(label));
  }
  for (const encoding of ["base64", "base64url"] as const) {
    for (const prefix of ["", "x", "xx"]) {
      const error = Buffer.from(prefix + JSON.stringify(evidence)).toString(encoding);
      assert.ok(leaks({ error }).includes("identityNumber"));
      assert.ok(leaks({ error }).includes("documentNumber"));
    }
  }
  assert.deepEqual(leaks({ summary: `*******${evidence.identityNumber.slice(-4)} ${evidence.documentNumber.slice(-6)}` }),
    ["documentNumber", "maskedIdentityNumber"]);

  try {
    await runMigrations(db);
    const owner = await createUser(db, { name: "Verification Desk", phoneNumber: "+2347012300164" });
    const applicant = await createUser(db, { name: evidence.name, phoneNumber: evidence.phone, roles: ["buyer"] });
    const stranger = await createUser(db, { name: "Other Workspace Owner", phoneNumber: "+2347023400165" });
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
      const participant = await verifiedHomesParticipant(db, phoneNumber);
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
        RUN_LIVE_INTEGRATION_TESTS: false, AUTH_SESSION_SECRET: sessionSecret,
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
      // Verification routes are Neo Core operations: one bounded operation event per request, no path or client ID.
      assert.ok(logs.some((entry) => {
        const event = entry as { event?: string; operation?: string; requestId?: string; path?: unknown };
        return event.event === "neo_core.operation" && event.operation === "application_review"
          && event.requestId === requestId && !("path" in event);
      }));
      const payload = await response.json() as {
        csrf: string; policyVersion: string; requestId: string; status: string; attempts: number; confirmation: string; error?: string;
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
    const skipped = await request();
    const previousReject = await http(skipped.path, ownerCookie, 200, { csrf: skipped.staffCsrf, action: "preview", decision: "reject" });
    const reject = await http(rejection.path, ownerCookie, 200, { csrf: rejection.staffCsrf, action: "preview", decision: "reject" });
    await http(success.path, ownerCookie, 409, { csrf: success.staffCsrf, action: "confirm", confirmation: reject.confirmation });
    assert.equal((await http(rejection.path, ownerCookie, 200, { csrf: rejection.staffCsrf, action: "confirm", confirmation: reject.confirmation })).status, "rejected");
    await http(skipped.path, ownerCookie, 409, { csrf: skipped.staffCsrf, action: "confirm", confirmation: previousReject.confirmation });
    assert.equal((await http(skipped.path, applicantCookie, 200)).status, "ready");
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

    const reviewer = await createUser(db, { name: "Document Reviewer", phoneNumber: "+2347034500166" });
    const role = await createNeoWorkspaceRole(db, {
      ...ownerScope, key: "verification_reviewer", name: "Verification reviewer", permissions: ["programme.manage", "verification.review"],
    });
    const reviewerInvitation = await createNeoWorkspaceInvitation(db, {
      ...ownerScope, invitedPhoneNumber: reviewer.phoneNumber, roleKey: role.key,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: reviewerInvitation.token });
    const reviewerCookie = await cookieFor(reviewer.phoneNumber);
    const shouldRefuse = { code: "forbidden", message: "You cannot approve or reject your own verification." };
    const verification = createNeoVerificationService(db, {
      reviewEvidence: async () => assert.fail("The evidence reader must not run for the applicant's own review"),
    });
    for (const [subject, cookie] of [[owner, ownerCookie], [reviewer, reviewerCookie]] as const) {
      const submission = await createProgrammeSubmission(db, {
        ...ownerScope, actorUserId: subject.id, instanceId: programme.id, kind: "application",
      });
      const ownCollection = `/workspace/programmes/${programme.id}/applications/${submission.id}/verification`;
      const staff = await http(ownCollection, ownerCookie, 200);
      const opened = await http(ownCollection, ownerCookie, 201, { ...openFields, csrf: staff.csrf, idempotencyKey: randomUUID() });
      const path = `${ownCollection}/${opened.requestId}`;
      const { csrf, policyVersion } = await http(path, cookie, 200);
      await http(path, cookie, 200, { csrf, action: "consent", decision: "grant", policyVersion });
      for (const decision of ["approve", "reject"] as const) {
        const preview = await http(path, cookie, 403, {
          csrf, action: "preview", decision, ...(decision === "approve" ? { evidenceRef: reviewRef } : {}),
        });
        assert.equal(preview.error, shouldRefuse.message);
        assert.equal(preview.confirmation, undefined);
      }
      const ref = { workspaceId: workspace.id, requestId: opened.requestId, application: { instanceId: programme.id, submissionId: submission.id } };
      await assert.rejects(verification.review(ref, subject.id, reviewRef), shouldRefuse);
      await assert.rejects(verification.reject(ref, subject.id), shouldRefuse);
      assert.equal((await http(path, cookie, 200)).status, "ready");
      assert.deepEqual(await db.query(
        "SELECT id FROM platform_pending_confirmations WHERE tenant_id = $1 AND subject_id = $2", [workspace.id, opened.requestId],
      ), []);
      const actions = await db.query<{ action: string }>(
        "SELECT action FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2 AND action IN ('neo.verification.verified', 'neo.verification.rejected')",
        [workspace.id, opened.requestId],
      );
      assert.deepEqual(actions, []);
    }

    await createMerchant(db, { ownerUserId: owner.id, businessName: "Verification Desk", category: "Services", whatsappNumber: owner.phoneNumber });
    const sellerChallenge = await createSellerAuthChallenge(db, owner.phoneNumber);
    const sellerSession = await verifySellerAuthChallenge(db, sellerChallenge.token);
    const sellerCookie = sellerSessionCookie(sellerSession, sessionSecret).split(";")[0]!;
    const sellerView = await http(manual.path.replace("/workspace/", "/seller/"), sellerCookie, 200);
    assert.equal(sellerView.status, "verified");
    assert.equal(sellerView.requestId, manual.id);
  } finally {
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await db.close();
  }
});
