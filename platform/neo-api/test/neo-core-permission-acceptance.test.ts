import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../whatsapp/neo-registration/src/registration";
import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition, retireNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { sealNeoDocumentPolicy } from "../src/neo-core/document-collection";
import {
  acceptNeoWorkspaceInvitation, changeNeoWorkspaceMemberRole, createNeoWorkspaceInvitation, NEO_MEMBERSHIP_ACTIONS,
  NEO_WORKSPACE_ROLE_TEMPLATES, reactivateNeoWorkspaceMember, revokeNeoWorkspaceInvitation, revokeNeoWorkspaceMember,
  suspendNeoWorkspaceMember,
} from "../src/neo-core/membership";
import { withNeoMonthlyReportOutbox } from "../src/neo-core/programme-report-schedules";
import { closeNeoProgrammeFromScheduledAction, createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken, NEO_PUBLIC_ACCESS_ACTIONS, revokeNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { recordNeoWorkspaceAuditEvent } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability } from "../src/shared/observability";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { syntheticPdf } from "./neo-core-public-document-fixture";
import { mockProgrammePaystack, programmeSandboxSecret } from "./neo-core-public-payment-fixture";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

const secret = "synthetic-permission-acceptance-session-key";
const origin = "http://127.0.0.1:9452";
const signingSecret = "synthetic-permission-acceptance-webhook";
const roles = [
  { key: "owner", read: true, manage: true, approve: true },
  { key: "administrator", read: true, manage: true, approve: true },
  { key: "reviewer", read: true, manage: false, approve: true },
  { key: "coordinator", read: true, manage: false, approve: false },
  { key: "customer", read: false, manage: false, approve: false },
] as const;
type Role = (typeof roles)[number]["key"];

const hidden = (html: string, field: string) => html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1] ?? assert.fail(field);
const cookieFrom = (reply: Response) => reply.headers.get("set-cookie")?.split(";")[0] ?? assert.fail("cookie");
const locationFrom = (reply: Response) => reply.headers.get("location") ?? assert.fail("location");

async function createSessions(db: AppDatabase, user: Awaited<ReturnType<typeof createUser>>) {
  // Give every user a valid seller session to isolate programme authorization.
  assert.ok(user.name);
  const address = await createAddress(db, {
    userId: user.id, recipientName: user.name, phoneNumber: user.phoneNumber, line1: "Local office", city: "Abuja", state: "FCT",
  });
  await createMerchant(db, {
    ownerUserId: user.id, pickupAddressId: address.id, whatsappNumber: user.phoneNumber,
    businessName: user.name, category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
  });
  const seller = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, user.phoneNumber)).token);
  const participant = await verifiedHomesParticipant(db, user.phoneNumber);
  const workspace = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: user.phoneNumber, platform: "web" });
  return {
    seller: sellerSessionCookie(seller, secret).split(";")[0]!,
    workspace: homesMobileSessionCookie(workspace.token).split(";")[0]!,
    sessionId: workspace.session.sessionId,
    participantId: participant.id,
  };
}

test("issue #152: one role matrix across generated surfaces and the durable worker", { timeout: 120_000 }, async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const users = new Map(await Promise.all(roles.map(async ({ key }, index) => [
    key, await createUser(db, { phoneNumber: `+23480145200${String(index).padStart(2, "0")}`, name: `Academy ${key}`, roles: ["merchant_owner"] }),
  ] as const)));
  const owner = users.get("owner")!;
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Riverside Academy", environment: "test" });
  const actor = { workspaceId: workspace.id, actorUserId: owner.id };
  const foreignWorkspace = await createNeoWorkspace(db, {
    actorUserId: users.get("customer")!.id, name: "Private other workspace", environment: "test",
  });
  const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  definition.records[0]!.fields.push({
    key: "school_letter", label: "School letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
  });
  definition.forms[0]!.sections[0]!.fields.push("school_letter");
  for (const { key, name, permissions } of NEO_WORKSPACE_ROLE_TEMPLATES.filter(({ key }) => key === "administrator" || key === "reviewer")) {
    definition.roles.push({ key, name, permissions: [...permissions] });
  }

  async function publish(key: string, ownerContext = actor, reviewers?: Role) {
    const data = structuredClone(definition);
    if (reviewers) {
      data.workflow.approvals = [{ recordKey: "student", steps: [
        { key: "review", label: "Admissions review", requiredApprovals: 1, reviewers: [{ roleKey: reviewers }] },
      ] }];
    }
    const draft = await createNeoApplicationDraft(db, { ...ownerContext, key, name: key, definition: data });
    const application = { ...ownerContext, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key, name: key });
    await transitionProgrammeInstanceStatus(db, { ...ownerContext, instanceId: instance.id, to: "open" });
    return { definitionId: draft.id, instanceId: instance.id, versionId: published.version.id };
  }
  const programme = await publish("riverside-admissions", actor, "reviewer");
  const other = await publish("staff-only-intake", actor, "owner");
  const foreign = await publish("foreign-private-intake", { workspaceId: foreignWorkspace.id, actorUserId: users.get("customer")!.id });
  const portalProgramme = await publish("riverside-registration");
  await sealNeoDocumentPolicy(db, {
    ...actor, versionId: portalProgramme.versionId,
    rules: [{ recordKey: "student", fieldKey: "school_letter", validityDays: 90, retentionDays: 120 }],
  });
  const adminProgramme = await publish("administrator-intake", actor, "administrator");
  for (const { instanceId } of [other, programme, adminProgramme]) {
    const submission = await createProgrammeSubmission(db, { ...actor, instanceId, kind: "application", answers: {} });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "submitted" });
  }
  const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
  const members = new Map<Role, string>();
  const invitations = new Map<Role, string>();
  const sessions = new Map<Role, Awaited<ReturnType<typeof createSessions>>>();
  for (const { key } of roles) {
    const user = users.get(key)!;
    sessions.set(key, await createSessions(db, user));
    if (key === "owner") continue;
    const { invitation, token } = await createNeoWorkspaceInvitation(db, {
      ...actor, roleKey: key, invitedPhoneNumber: user.phoneNumber, expiresAt,
      ...(key === "reviewer" || key === "coordinator" ? { scopes: [{ type: "application", ref: programme.definitionId }] } : {}),
    });
    const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token });
    invitations.set(key, invitation.id);
    members.set(key, member.id);
  }
  const { invitation: revokedInvitation, token: revokedInvitationToken } = await createNeoWorkspaceInvitation(db, {
    ...actor, actorUserId: users.get("administrator")!.id,
    roleKey: "reviewer", scopes: [{ type: "application", ref: programme.definitionId }],
    invitedPhoneNumber: "+2348014520099", expiresAt,
  });
  const grant = await issueNeoPublicAccessToken(db, {
    ...actor, scopeType: "programme", scopeRef: portalProgramme.instanceId, capabilities: ["form.submit", "document.upload", "payment.initiate"], expiresAt,
    label: "private-grant-label",
  });
  const register = `/register/${actor.workspaceId}/${portalProgramme.instanceId}`;
  const joinQuery = new URLSearchParams({ token: grant.token, page: "enrolment", form: "student_registration" });
  const forged = {
    actorUserId: actor.actorUserId, userId: actor.actorUserId, participantId: sessions.get("owner")!.participantId,
    ownerUserId: actor.actorUserId, workspaceId: foreignWorkspace.id, roleKey: "owner",
  };

  const route = {
    routeId: "permission-matrix", businessAccountId: "matrix-account", phoneNumberId: "matrix-number",
    tenantId: workspace.id, domain: NEO_REGISTRATION_DOMAIN, environment: "test", enabled: true,
    eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN,
    displayPhoneNumber: "unconfigured", credentialProfileId: "test", credentialVersion: "test",
    featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  };
  const env = {
    APP_ENV: "test", APP_URL: origin, AUTH_SESSION_SECRET: secret,
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    PAYSTACK_SECRET_KEY: programmeSandboxSecret, WHATSAPP_NUMBER_ROUTES: JSON.stringify([route]),
    NEO_WHATSAPP_REGISTRATION: JSON.stringify([{
      routeId: route.routeId, programmeKey: "riverside", instanceId: portalProgramme.instanceId,
      pageKey: "enrolment", formKey: "student_registration", programmeToken: grant.token,
    }]),
  } satisfies RuntimeEnv;
  const sent: WhatsAppOutboundMessage[] = [];
  const parser = createMetaWhatsAppProvider({ appSecret: signingSecret, accessToken: "synthetic-unused", phoneNumberId: route.phoneNumberId });
  const transport: WhatsAppProvider = {
    ...mockWhatsAppProvider, name: "meta",
    verifyWebhookSignature: parser.verifyWebhookSignature,
    sendMessage(message) {
      sent.push(message);
      return { providerMessageId: randomUUID(), rawPayload: {} };
    },
  };
  const blobs = new Map<string, Buffer>();
  let workerDone: (() => void) | undefined;
  const errors: string[] = [];
  const server = createAppServer({
    db, env, whatsappProvider: transport, inspectNeoDocument: async () => "accepted",
    observability: createObservability({ enabled: true, write: (line) => {
      const entry = JSON.parse(line);
      if (entry.event === "http.error") errors.push(entry.error);
    } }),
    uploadStorage: {
      get: async (key) => {
        const data = blobs.get(key);
        if (!data) throw Object.assign(new Error("Missing document"), { code: "ENOENT" });
        return data;
      },
      put: async (key, file) => { blobs.set(key, file.data); },
      remove: async (key) => { blobs.delete(key); },
    },
    workerEnabled: () => Boolean(workerDone),
    onWorkerStateChange(running) {
      if (running) return;
      workerDone?.();
      workerDone = undefined;
    },
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, "listening");
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let paymentCalls = 0;
  t.mock.method(globalThis, "fetch", mockProgrammePaystack(({ amount, currency }) => {
    assert.equal(amount, 5_000_000);
    assert.equal(currency, "NGN");
    paymentCalls += 1;
  }, local));
  const request = (path: string, cookie?: string, body?: URLSearchParams | FormData) =>
    fetch(local + path, { redirect: "manual", method: body ? "POST" : "GET", headers: cookie ? { cookie } : undefined, body });

  async function receive(command: string, fromPhoneNumber: string) {
    const id = randomUUID();
    const body = JSON.stringify({
      ...forged, eventId: id, providerMessageId: id, fromPhoneNumber, body: command, messageType: "text",
      channelAddress: { businessAccountId: route.businessAccountId, phoneNumberId: route.phoneNumberId },
      rawPayload: forged,
    } satisfies WhatsAppInboundWebhookEvent & typeof forged);
    const signature = `sha256=${createHmac("sha256", signingSecret).update(body).digest("hex")}`;
    assert.equal((await fetch(local + "/webhooks/whatsapp", {
      method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    })).status, 200);
    const count = sent.length;
    await new Promise<void>((resolve) => { workerDone = resolve; });
    assert.equal(sent.length, count + 1);
    assert.equal(sent.at(-1)?.toPhoneNumber, fromPhoneNumber);
    return sent.at(-1)!.body!;
  }

  const query = (id: string) => new URLSearchParams({ programme: id, metric: "completion" });
  const workflow = createNeoWorkflowEngine(db);
  const queue = (key: Role, instanceId = programme.instanceId) => workflow.listReviewQueue(
    { userId: users.get(key)!.id }, { workspaceId: actor.workspaceId, instanceId },
  );
  const reviewerTask = (await queue("reviewer"))[0]!;
  const ownerTask = (await queue("owner", other.instanceId))[0]!;
  const adminTask = (await queue("administrator", adminProgramme.instanceId))[0]!;
  const checks = new Map<Role, string>();
  for (const role of roles) await t.test(role.key, async () => {
    const { key, read, manage } = role;
    const cookies = sessions.get(key)!;
    for (const surface of ["seller", "workspace"] as const) {
      const cookie = cookies[surface];
      const path = `/${surface}/programmes/${actor.workspaceId}/${programme.instanceId}/enrolment`;
      const staffPage = await request(path, cookie);
      assert.equal(staffPage.status, read ? 200 : 404, `${surface} read`);
      assert.equal((await staffPage.text()).includes(">Change history</a>"), key === "owner");
      assert.equal((await request(`/${surface}/programmes/${workspace.id}/history`, cookie)).status, key === "owner" ? 200 : 404);
      const wrongApplication = await request(path.replace(programme.instanceId, other.instanceId), cookie);
      assert.equal(wrongApplication.status, manage ? 200 : 404, `${surface} other application`);
      const wrongTenant = await request(path.replace(programme.instanceId, foreign.instanceId), cookie);
      assert.equal(wrongTenant.status, 404, `${surface} other tenant`);
      const report = `/${surface}/reports/${actor.workspaceId}`;
      const response = await request(`${report}?${query(programme.instanceId)}&format=csv`, cookie);
      assert.equal(response.status, manage ? 200 : 404, `${surface} export`);
      if (manage) assert.match(response.headers.get("content-disposition") ?? "", /programme-report.csv/);
      const json = await request(`${report}?${query(programme.instanceId)}&format=json`, cookie);
      assert.equal(json.status, read ? 200 : 404, `${surface} JSON API read`);
      if (read) assert.equal(((await json.json()) as { rows: { instanceId: string }[] }).rows[0]?.instanceId, programme.instanceId);
    }

    const previewPath = `/seller/programmes/${actor.workspaceId}/create/preview`;
    const previewBody = { description: "Create a football competition in Abuja for 32 teams, 18 players, ₦100,000, organiser approval." };
    const planned = structuredClone(NEO_FOOTBALL_COMPETITION_EXAMPLE);
    planned.identity.slug = `permission-${key}`;
    planned.identity.description = "Football competition in Abuja";
    planned.scheduledActions = [];
    planned.roles = NEO_WORKSPACE_ROLE_TEMPLATES.filter(({ key }) => key === "owner")
      .map(({ key, name, permissions }) => ({ key, name, permissions: [...permissions] }));
    planned.workflow.approvals = [{ recordKey: "team", steps: [
      { key: "organiser_review", label: "Organiser review", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 },
    ] }];
    const options = {
      cookie: cookies.seller, contentType: "application/json",
      neoApplicationCreationPlanner: { name: "fixture", execute: async () => ({ kind: "draft", definition: planned }) },
    };
    const preview = await webResponseForRequest(db, env, "POST", previewPath, JSON.stringify(previewBody), options);
    assert.equal(preview?.status, manage ? 200 : 403, "API write permission");
    const asserted = await webResponseForRequest(db, env, "POST", previewPath, JSON.stringify({ ...previewBody, ...forged }), options);
    assert.equal(asserted?.status, 400, "API refuses asserted authority fields");
    if (manage) {
      const modelClaim = await webResponseForRequest(db, env, "POST", previewPath, JSON.stringify(previewBody), {
        ...options, neoApplicationCreationPlanner: {
          name: "fixture", execute: async () => ({ kind: "draft", definition: planned, ...forged }),
        },
      });
      assert.equal(modelClaim?.status, 200);
      assert.equal(JSON.parse(String(modelClaim?.body)).kind, "invalid_plan");
      const result = JSON.parse(String(preview?.body));
      assert.equal(result.kind, "preview");
      // The reviewed payload is bound to the real caller, including an administrator.
      const reply = await webResponseForRequest(db, env, "POST", previewPath.replace("preview", "publish"),
        JSON.stringify({ ...result.publish, definition: result.preview.definition }), options);
      assert.equal(reply?.status, 201);
      const { versionId } = JSON.parse(String(reply?.body));
      const version = await db.queryOne<{ published_by_user_id: string }>(
        "SELECT published_by_user_id FROM neo_application_definition_versions WHERE workspace_id = $1 AND id = $2",
        [actor.workspaceId, versionId],
      );
      assert.equal(version?.published_by_user_id, users.get(key)!.id);
    }

    const target = key === "owner" ? ownerTask : key === "administrator" ? adminTask : reviewerTask;
    const approvalActor = { userId: users.get(key)!.id, sessionId: cookies.sessionId };
    const approval = { workspaceId: actor.workspaceId, taskId: target.taskId, decision: "approve" as const };
    await assert.rejects(workflow.previewDecision(approvalActor, { ...approval, ...forged, workspaceId: actor.workspaceId }), { code: "invalid_input" });
    if (role.approve) {
      const review = await workflow.previewDecision(approvalActor, approval);
      assert.equal((await workflow.confirmDecision(approvalActor, {
        workspaceId: actor.workspaceId, taskId: target.taskId, token: review.token, confirmationId: review.id,
      })).submissionStatus, "approved");
    } else {
      await assert.rejects(workflow.previewDecision(approvalActor, approval), { code: "forbidden" });
    }
    if (key === "reviewer") {
      await assert.rejects(workflow.previewDecision(approvalActor, { ...approval, taskId: ownerTask.taskId }), { code: "forbidden" });
    }

    const schedule = query(programme.instanceId);
    for (const [field, value] of Object.entries(forged)) schedule.set(field, value);
    schedule.set("csrf", createHmac("sha256", secret).update(JSON.stringify([
      "neo-report", actor.workspaceId, cookies.sessionId,
    ])).digest("base64url"));
    assert.equal((await request(`/workspace/reports/${actor.workspaceId}/schedules`, cookies.workspace, schedule)).status,
      manage ? 303 : 404, "schedule uses the authenticated caller");

    const join = `${register}/join?${joinQuery}`;
    assert.equal((await request(`${register}/start`, cookies.workspace)).status, 404, "role is not a portal capability");
    assert.equal((await request(join, cookies.workspace)).status, 303, "join grant works independently of workspace role");
    assert.equal((await request(join.replace(portalProgramme.instanceId, other.instanceId), cookies.workspace)).status, 404);
    assert.equal((await request(join.replace(actor.workspaceId, foreignWorkspace.id), cookies.workspace)).status, 404);

    const message = await receive("REGISTER riverside", users.get(key)!.phoneNumber);
    const handoff = new URL(message.split("\n").at(-1)!);
    const exchange = handoff.pathname + handoff.search;
    const draft = await request(exchange);
    assert.equal(draft.status, 303);
    const draftPath = locationFrom(draft);
    assert.equal((await request(draftPath, cookieFrom(draft))).status, 200);
    assert.equal((await request(draftPath, cookies.workspace)).status, 404);
    assert.equal((await request(exchange.replace(actor.workspaceId, foreignWorkspace.id))).status, 404);
    assert.ok(![...checks.values()].includes(draftPath), "each verified WhatsApp sender has a distinct draft");
    checks.set(key, draftPath);
    assert.doesNotMatch(await receive("REGISTER staff-only-intake", users.get(key)!.phoneNumber), /https?:/);
  });

  assert.equal(checks.size, roles.length);

  await t.test("public capability follows its own draft through write, upload and sandbox payment", async () => {
    const entry = await request(`${register}/join?${joinQuery}`);
    const start = locationFrom(entry);
    const startCookie = cookieFrom(entry);
    const startPage = await (await request(start, startCookie)).text();
    const created = await request(start, startCookie, new URLSearchParams({ ...forged, csrf: hidden(startPage, "csrf") }));
    assert.equal(created.status, 303);
    const path = locationFrom(created);
    const cookie = cookieFrom(created);
    const submissionId = path.split("/").at(-1)!;
    const page = async () => await (await request(path, cookie)).text();
    const form = await page();
    const save = new URLSearchParams({
      ...forged, action: "save", revision: hidden(form, "revision"), csrf: hidden(form, "csrf"),
      "answer.student_details.0.student_name": "Ada Bello",
      "answer.student_details.0.guardian_phone": "+2348014520099",
      "answer.student_details.0.student_identifier": "NEO-ACAD-000111",
      "answer.student_details.0.programme": "senior",
    });
    assert.equal((await request(path, cookie, save)).status, 303);
    const saved = await db.queryOne<{ workspace_id: string; created_by_user_id: string | null; answers_json: string }>(
      "SELECT workspace_id, created_by_user_id, answers_json FROM neo_programme_submissions WHERE id = $1", [submissionId],
    );
    assert.equal(saved?.workspace_id, workspace.id);
    assert.equal(saved.created_by_user_id, null);
    assert.match(saved.answers_json, /Ada Bello/);
    assert.doesNotMatch(saved.answers_json, /actorUserId|participantId|ownerUserId/);

    const uploadSection = (await page()).match(/<form[^>]*action="[^"]+\/upload"[^>]*>([\s\S]*?)<\/form>/)?.[1] ?? assert.fail("upload form");
    const upload = new FormData();
    for (const [key, value] of Object.entries(forged)) upload.set(key, value);
    for (const field of ["csrf", "field", "uploadOperation"]) upload.set(field, hidden(uploadSection, field));
    upload.set("document", new Blob([new Uint8Array(syntheticPdf)], { type: "application/pdf" }), "school-letter.pdf");
    assert.equal((await request(`${path}/upload`, sessions.get("owner")!.workspace, upload)).status, 404);
    assert.equal((await request(`${path}/upload`, cookie, upload)).status, 303, errors.join("\n"));
    assert.equal(blobs.size, 1);

    const confirmation = await page();
    const submit = new URLSearchParams({ ...forged, action: "submit", revision: hidden(confirmation, "revision"), csrf: hidden(confirmation, "csrf") });
    assert.equal((await request(path, cookie, submit)).status, 303);
    const checkout = (await page()).match(/<form method="post" action="[^"]+\/checkout">([\s\S]*?)<\/form>/)?.[1] ?? assert.fail("checkout form");
    const payment = new URLSearchParams(forged);
    for (const field of ["csrf", "rule", "instalment", "checkout"]) payment.set(field, hidden(checkout, field));
    payment.set("submissionId", checks.get("owner")!.split("/").at(-1)!);
    assert.equal((await request(`${path}/checkout`, sessions.get("owner")!.workspace, payment)).status, 404);
    assert.equal(paymentCalls, 0);
    assert.equal((await request(`${path}/checkout`, cookie, payment)).status, 200);
    assert.equal(paymentCalls, 1);
    assert.equal((await db.queryOne<{ submission_id: string }>(
      "SELECT submission_id FROM neo_programme_payment_intents WHERE workspace_id = $1", [workspace.id],
    ))?.submission_id, submissionId);
  });

  await t.test("queued schedules recheck the stored recipient's scope when the worker runs", async () => {
    const schedules = await db.query<{ id: string; recipient_user_id: string; due: string }>(
      `SELECT c.id, s.recipient_user_id, c.next_attempt_at AS due FROM neo_report_schedules s
       JOIN neo_report_deliveries d ON d.workspace_id = s.workspace_id AND d.schedule_id = s.id
       JOIN outbox_commands c ON c.id = d.outbox_id ORDER BY c.next_attempt_at`,
    );
    assert.deepEqual(new Set(schedules.map(({ recipient_user_id }) => recipient_user_id)), new Set([owner.id, users.get("administrator")!.id]));
    await changeNeoWorkspaceMemberRole(db, {
      ...actor, memberId: members.get("administrator")!, roleKey: "administrator", scopes: [{ type: "application", ref: other.definitionId }],
    });
    const handlers = {
      inbox: () => undefined,
      outbox: () => { throw new Error("Expected the scheduled outbox worker."); },
      scheduledOutbox: withNeoMonthlyReportOutbox(buildNeoScheduledOutboxHandler({ closeProgramme: closeNeoProgrammeFromScheduledAction })),
    };
    // Other programme actions can fall due before the next monthly report.
    const due = schedules.at(-1)!.due;
    const remaining = new Set(schedules.map(({ id }) => id));
    const pending = await db.query("SELECT id FROM outbox_commands WHERE next_attempt_at <= $1", [due]);
    for (let i = 0; i < pending.length && remaining.size; i++) {
      const { outbox } = await runDurableWorkerOnce(db, handlers, { now: due });
      assert.equal(outbox?.status, "completed");
      remaining.delete(outbox.id);
    }
    assert.equal(remaining.size, 0);
    const delivered = await db.query<{ recipient_user_id: string; status: string; has_report: boolean }>(
      `SELECT s.recipient_user_id, d.status, d.report_json IS NOT NULL AS has_report
       FROM neo_report_schedules s JOIN neo_report_deliveries d ON d.workspace_id = s.workspace_id AND d.schedule_id = s.id
       WHERE d.status <> 'pending'`,
    );
    assert.deepEqual(new Map(delivered.map((item) => [item.recipient_user_id, [item.status, item.has_report]])), new Map([
      [owner.id, ["delivered", true]], [users.get("administrator")!.id, ["access_revoked", false]],
    ]));
  });

  await t.test("owner history reads immutable events with a bounded redacted projection", async () => {
    const path = `/workspace/programmes/${workspace.id}/history`;
    const ownerCookie = sessions.get("owner")!.workspace;
    const ownerLanding = await request("/workspace", ownerCookie);
    assert.match(await ownerLanding.text(), new RegExp(path));
    const memberId = members.get("administrator")!;
    await changeNeoWorkspaceMemberRole(db, {
      ...actor, memberId, roleKey: "administrator", scopes: [{ type: "application", ref: other.definitionId }],
    });
    await retireNeoApplicationDefinition(db, { ...actor, definitionId: other.definitionId });
    await revokeNeoPublicAccessToken(db, { ...actor, tokenId: grant.record.id });
    const coordinatorMembership = { ...actor, memberId: members.get("coordinator")! };
    await suspendNeoWorkspaceMember(db, coordinatorMembership);
    await reactivateNeoWorkspaceMember(db, coordinatorMembership);
    await revokeNeoWorkspaceMember(db, coordinatorMembership);
    await revokeNeoWorkspaceInvitation(db, { ...actor, invitationId: revokedInvitation.id });
    await changeNeoWorkspaceMemberRole(db, {
      ...actor, memberId: members.get("reviewer")!, roleKey: "coordinator", scopes: [{ type: "application", ref: programme.definitionId }],
    });
    await revokeNeoWorkspaceMember(db, { ...actor, memberId });
    // A historical scope is resolved against this workspace even if its reference exists elsewhere.
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: workspace.id, actor: { type: "user", userId: owner.id }, action: NEO_MEMBERSHIP_ACTIONS.memberRoleChanged,
      subjectType: "neo_workspace_member", subjectId: memberId,
      metadata: {
        before: { roleKey: "administrator", scopes: [{ type: "application", ref: foreign.definitionId }] },
        after: { roleKey: "administrator", scopes: [{ type: "application", ref: other.definitionId }] },
      },
    });
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: workspace.id, actor: { type: "user", userId: owner.id }, action: NEO_PUBLIC_ACCESS_ACTIONS.issued,
      subjectType: "neo_public_access_token", subjectId: "foreign-grant",
      metadata: { after: { scopeType: "programme", scopeRef: foreign.instanceId } },
    });
    // A historical payload may carry fields from an older producer. Allow only known display data.
    for (let index = 0; index < 51; index += 1) {
      await recordNeoWorkspaceAuditEvent(db, {
        workspaceId: workspace.id, actor: { type: "user", userId: owner.id }, action: "neo.workspace_role.updated",
        subjectType: "neo_workspace_role", subjectId: "opaque-subject",
        metadata: { after: { key: "reviewer", permissions: ["programme.read", "private@matrix.invalid"], displayName: "private@matrix.invalid",
          email: "email@matrix.invalid", internal: "sensitive-free-text", marker: index } },
      });
    }
    const view = await request(path, ownerCookie);
    assert.equal(view.status, 200);
    assert.equal(view.headers.get("cache-control"), "private, no-store");
    const firstPage = await view.text();
    assert.match(firstPage, /Role updated/);
    assert.match(firstPage, /Permissions: programme.read/);
    assert.doesNotMatch(firstPage, /matrix\.invalid|sensitive-free-text|opaque-subject|REDACTED|digest_sha256|actorUserId/);
    assert.equal((firstPage.match(/<li class="panel">/g) ?? []).length, 50);
    const olderLink = /href="([^"]+\?before=\d+)">Older changes/;
    const olderPages: string[] = [];
    let older = firstPage.match(olderLink)?.[1] ?? assert.fail("history cursor");
    while (older) {
      const response = await request(older, ownerCookie);
      assert.equal(response.status, 200);
      const page = await response.text();
      olderPages.push(page);
      older = page.match(olderLink)?.[1] ?? "";
    }
    const olderPage = olderPages.join("");
    assert.match(olderPage, /Application version published/);
    assert.match(olderPage, /riverside-admissions · Version 1/);
    const historyEntries = olderPage.split('</li>');
    const ownerMember = await db.queryOne<{ id: string }>(
      "SELECT id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspace.id, owner.id],
    );
    assert.ok(ownerMember);
    const reference = (id: string) => createHash("sha256").update(JSON.stringify([workspace.id, id])).digest("hex").slice(0, 10);
    const ownerChangedBy = `Changed by: User · ${reference(ownerMember.id)} (currently: owner)`;
    const narrowing = historyEntries.find((entry) => entry.includes("Whole workspace → Application: staff-only-intake"));
    assert.ok(narrowing, "history shows the previous and new scope in the same entry");
    assert.match(narrowing, /Affected member: administrator · [0-9a-f]{10}/);
    assert.ok(narrowing.includes(ownerChangedBy));
    assert.match(narrowing, /Member access changed/);
    const noChange = historyEntries.find((entry) => entry.includes("No access change"));
    assert.match(noChange ?? "", /Application: staff-only-intake → Application: staff-only-intake/);
    assert.match(olderPage, /Unavailable application → Application: staff-only-intake/);
    assert.ok(historyEntries.some((entry) => entry.includes("Application retired") && entry.includes("staff-only-intake")));
    for (const action of ["Public access grant issued", "Public access grant revoked"]) {
      const entry = historyEntries.find((candidate) => candidate.includes(action) && candidate.includes(`Grant · ${reference(grant.record.id)}`));
      assert.match(entry ?? "", /Grant scope: Programme · riverside-registration/);
      assert.match(entry ?? "", /Capabilities: .*form.submit/);
    }
    assert.match(olderPage, /Grant scope: Unavailable programme/);
    const applicationScope = "Application: riverside-admissions";
    const reviewerChangedBy = `Changed by: reviewer · ${reference(members.get("reviewer")!)}`;
    for (const [action, affected, changedBy, scope] of [
      ["Invitation created", `invitee: reviewer · ${reference(invitations.get("reviewer")!)}`, ownerChangedBy, applicationScope],
      ["Invitation created", `invitee: administrator · ${reference(invitations.get("administrator")!)}`, ownerChangedBy, "Whole workspace"],
      ["Invitation created", `invitee: reviewer · ${reference(revokedInvitation.id)}`, `Changed by: User · ${reference(memberId)} (currently: revoked)`, applicationScope],
      ["Invitation accepted", `invitee: administrator · ${reference(invitations.get("administrator")!)}`, `Changed by: administrator · ${reference(memberId)} (currently: revoked)`, "Whole workspace"],
      ["Invitation accepted", `invitee: reviewer · ${reference(invitations.get("reviewer")!)}`, reviewerChangedBy, applicationScope],
      ["Invitation revoked", `invitee: reviewer · ${reference(revokedInvitation.id)}`, ownerChangedBy, applicationScope],
      ["Member added", `member: reviewer · ${reference(members.get("reviewer")!)}`, reviewerChangedBy, applicationScope],
      ...["Member suspended", "Member reactivated", "Member access revoked"].map((action) =>
        [action, `member: coordinator · ${reference(coordinatorMembership.memberId)}`, ownerChangedBy, applicationScope]),
    ]) {
      const entry = historyEntries.find((candidate) => candidate.includes(`<h2>${action}</h2>`) && candidate.includes(`Affected ${affected}</p>`));
      assert.ok(entry, `missing ${action} detail for ${affected}`);
      assert.ok(entry.includes(`Scope: ${scope}</p>`), action);
      assert.ok(entry.includes(`${changedBy}</p>`), action);
    }
    assert.doesNotMatch(olderPage, /foreign-private-intake|report\.exported|matrix\.invalid|private-grant-label/);
    for (const privateValue of [
      ownerMember.id, ...members.values(), ...invitations.values(), revokedInvitation.id, revokedInvitationToken,
      ...Array.from(users.values()).flatMap((user) => [user.id, user.phoneNumber]), "+2348014520099",
      foreign.definitionId, foreign.instanceId, portalProgramme.instanceId, grant.token, grant.record.id,
    ]) {
      assert.ok(!olderPage.includes(privateValue), "history omits private values");
    }
    assert.equal((await request(`${path}?before=-1`, ownerCookie)).status, 400);
    assert.equal((await request(path)).status, 401);
    for (const { key } of roles.filter(({ key }) => key !== "owner")) {
      assert.equal((await request(path, sessions.get(key)!.workspace)).status, 404, key);
    }
    assert.equal((await request(path.replace(workspace.id, foreignWorkspace.id), ownerCookie)).status, 404);
    assert.equal((await request(path.replace("/workspace", "/seller"), sessions.get("owner")!.seller)).status, 200);
  });
});
