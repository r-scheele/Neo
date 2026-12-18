import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { createHomesMobileSession, HOMES_MOBILE_DEFAULT_TENANT_ID, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { ABUJA_FOOTBALL_DOCUMENT_RULES, abujaFootballCompetitionDefinition } from "../src/neo-core/football-competition";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { openNeoDocumentRequest, reviewNeoDocument, sealNeoDocumentPolicy, uploadPublicNeoDocument } from "../src/neo-core/document-collection";
import { createPublicNeoFormDraft, readNeoPublicRegistrationStatus, recoverNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { loadNeoGeneratedPage } from "../src/neo-core/generated-pages";
import { parseCsv } from "../src/neo-core/generic-records";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, type NeoWorkspacePermission } from "../src/neo-core/membership";
import { createNeoProgrammeSandboxPaystackProvider, exportNeoProgrammePaymentSummary, receiveNeoProgrammePaymentWebhook, startNeoProgrammeSandboxCheckout } from "../src/neo-core/programme-payment-intents";
import { closeNeoProgrammeFromScheduledAction, createProgrammeInstance, decideProgrammeCapacityChange, getProgrammeCapacitySummary, getProgrammeInstance, NEO_PROGRAMME_LIFECYCLE_ACTIONS, proposeProgrammeCapacityChange, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkflowEngine } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../whatsapp/neo-registration/src/registration";

const DAY = 86_400_000;
const AUTH_SECRET = "synthetic-abuja-registration-session";
const PAYMENT_SECRET = "sk_test_abuja_synthetic";
const FORM = { pageKey: "registration", formKey: "team_registration" };
const TEAM_FEE = 10_000_000;

function answers(team: number) {
  return {
    team_details: { team_name: `Abuja Team ${team}`, manager_phone: `+23480530${String(team).padStart(5, "0")}` },
    players: Array.from({ length: 18 }, (_, index) => ({
      player_name: `Player ${index + 1}`,
      player_age: 22,
      player_identifier: `NEO-FB-${String(team * 100 + index).padStart(5, "0")}`,
    })),
  };
}

function makeStorage(): UploadStorage {
  const files = new Map<string, Buffer>();
  return {
    async put(key, file) { files.set(key, file.data); },
    async get(key) {
      const file = files.get(key);
      if (!file) throw Object.assign(new Error("Missing synthetic file."), { code: "ENOENT" });
      return file;
    },
    async remove(key) { files.delete(key); },
  };
}

function field(html: string, key: string) {
  return html.match(new RegExp(`name="${key}" value="([^"]+)"`))?.[1] ?? assert.fail(`missing ${key}`);
}

test("Abuja football registration, mock collection, organiser decisions and PostgreSQL recovery", async (t) => {
  const databaseUrl = testPostgresDatabaseUrl();
  const schema = `test_football_${randomUUID().replaceAll("-", "")}`;
  const open = () => openDatabase(databaseUrl, { schema, dropSchemaOnClose: false });
  let db = open();
  let peer: AppDatabase | undefined;
  let server: ReturnType<typeof createAppServer> | undefined;
  const actualFetch = globalThis.fetch;
  let checkoutCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === origin) {
      const headers = new Headers(init?.headers);
      headers.set("connection", "close");
      return actualFetch(input, { ...init, headers });
    }
    assert.equal(url.href, "https://api.paystack.co/transaction/initialize");
    assert.equal(init?.method, "POST");
    const checkout = JSON.parse(String(init?.body));
    assert.equal(checkout.amount, TEAM_FEE);
    assert.equal(checkout.currency, "NGN");
    assert.equal(checkout.metadata.orderNumber, checkout.reference);
    checkoutCalls++;
    return Response.json({ status: true, data: {
      reference: checkout.reference, authorization_url: "https://checkout.paystack.com/synthetic-abuja",
    } });
  });

  let origin = "";
  const messages: WhatsAppOutboundMessage[] = [];
  const whatsappSecret = "football-test-webhook";
  let workerDone: (() => void) | undefined;
  async function startServer(options: { secret?: false; copy?: object; whatsapp?: { routes: string; programmes: string } } = {}) {
    const port = Number(process.env.NEO_FOOTBALL_TEST_PORT ?? 0);
    server = createAppServer({
      db,
      ...(options.whatsapp && {
        whatsappProvider: {
          ...mockWhatsAppProvider, name: "meta" as const,
          verifyWebhookSignature: (body: string, signature: string | undefined) =>
            signature === `sha256=${createHmac("sha256", whatsappSecret).update(body).digest("hex")}`,
          sendMessage(message: WhatsAppOutboundMessage) {
            messages.push(message);
            return { providerMessageId: `mock-football-${messages.length}`, rawPayload: {} };
          },
        },
        workerEnabled: () => Boolean(workerDone),
        onWorkerStateChange(running: boolean) {
          if (running) return;
          const done = workerDone;
          workerDone = undefined;
          done?.();
        },
      }),
      env: {
        APP_ENV: "test", APP_URL: `http://127.0.0.1${port ? `:${port}` : ""}`, AUTH_SESSION_SECRET: options.secret === false ? undefined : AUTH_SECRET,
        PROCESS_ROLE: options.whatsapp ? undefined : "web",
        NEO_PUBLIC_REGISTRATION_COPY: options.copy ? JSON.stringify(options.copy) : undefined,
        WHATSAPP_NUMBER_ROUTES: options.whatsapp?.routes, NEO_WHATSAPP_REGISTRATION: options.whatsapp?.programmes,
        RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, PAYSTACK_SECRET_KEY: PAYMENT_SECRET,
        MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
      },
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(port, "127.0.0.1", resolve);
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function stopServer() {
    if (!server?.listening) return;
    const stopped = once(server, "close");
    server.close();
    await stopped;
  }

  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348053009001", name: "Competition administrator", roles: ["merchant_owner"] });
    const organiser = await createUser(db, { phoneNumber: "+2348053009002", name: "Football organiser", roles: ["merchant_owner"] });
    const outsider = await createUser(db, { phoneNumber: "+2348053009003", name: "Other organisation", roles: ["merchant_owner"] });
    const secondOrganiser = await createUser(db, { phoneNumber: "+2348053009004", name: "Assistant organiser", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Abuja Football Office", environment: "test" });
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Other Football Office", environment: "test" });
    const ownerScope = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = abujaFootballCompetitionDefinition();
    const organiserRole = definition.roles.find(({ key }) => key === "organiser")!;
    const role = await createNeoWorkspaceRole(db, { ...ownerScope, ...organiserRole, permissions: organiserRole.permissions as NeoWorkspacePermission[] });
    const draft = await createNeoApplicationDraft(db, { ...ownerScope, key: definition.identity.slug!, name: definition.identity.name, definition });
    const application = { ...ownerScope, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    await sealNeoDocumentPolicy(db, { ...ownerScope, versionId: published.version.id, rules: ABUJA_FOOTBALL_DOCUMENT_RULES });

    const now = Date.now();
    const closingDay = new Date(now + 3 * DAY);
    closingDay.setUTCHours(12, 0, 0, 0);
    const closesAt = closingDay.toISOString();
    const closingTime = (offset: number) => new Date(closingDay.getTime() + offset).toISOString();
    const expiry = new Date(now + 4 * DAY).toISOString();
    const instance = await createProgrammeInstance(db, { ...application, key: "abuja", name: definition.identity.name, closesAt });
    const scope = { workspaceId: workspace.id, instanceId: instance.id };
    const programme = { ...ownerScope, instanceId: instance.id };
    assert.equal((await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" })).effectiveMaxApplications, 32);
    for (const member of [organiser, secondOrganiser]) {
      const invitation = await createNeoWorkspaceInvitation(db, {
        ...ownerScope, invitedPhoneNumber: member.phoneNumber, roleKey: role.key,
        scopes: [{ type: "application", ref: draft.id }], expiresAt: expiry,
      });
      await acceptNeoWorkspaceInvitation(db, { actorUserId: member.id, token: invitation.token });
    }
    const reviewer = { userId: organiser.id, sessionId: "football-organiser-test" };
    const link = await issueNeoPublicAccessToken(db, {
      ...ownerScope, scopeType: "programme", scopeRef: instance.id, capabilities: ["form.submit"], expiresAt: expiry, maxUses: 64,
    });
    const startInput = { ...scope, ...FORM, token: link.token, secret: AUTH_SECRET };
    const start = (target = scope, token = link.token) => createPublicNeoFormDraft(db, { ...startInput, ...target, token, operationKey: randomUUID() });
    type PublicDraft = Pick<Awaited<ReturnType<typeof start>>, "submissionId" | "formToken" | "statusToken">;
    const formScope = (subject: PublicDraft, target = scope) => ({ ...target, submissionId: subject.submissionId, token: subject.formToken });
    const status = (subject: PublicDraft) => readNeoPublicRegistrationStatus(db, { ...formScope(subject), token: subject.statusToken });
    const provider = createNeoProgrammeSandboxPaystackProvider(PAYMENT_SECRET);
    const checkout = (submissionId: string, actorUserId = owner.id, target = scope, now?: string) => startNeoProgrammeSandboxCheckout(db, {
      ...target, actorUserId, submissionId, ruleKey: "team_fee", operationKey: "team-fee", now,
    }, { environment: "test", provider });
    type Payment = Awaited<ReturnType<typeof checkout>>;
    function receipt(payment: Payment, id: number, orderId = payment.id, confirmedAt = new Date().toISOString()) {
      const rawBody = JSON.stringify({ event: "charge.success", data: {
        id, reference: payment.providerReference, status: "success", amount: payment.amountMinorUnits,
        currency: payment.currency, paid_at: confirmedAt,
        metadata: { orderId, orderNumber: payment.providerReference },
      } });
      return { rawBody, signature: createHmac("sha512", PAYMENT_SECRET).update(rawBody).digest("hex") };
    }
    async function previewDecision(submissionId: string, decision: "approve" | "request_changes" | "reject", reason?: string) {
      const engine = createNeoWorkflowEngine(db);
      const task = (await engine.listReviewQueue(reviewer, { ...scope, limit: 100 })).find((entry) => entry.submissionId === submissionId);
      assert.ok(task, "submission must appear in its organiser review queue");
      const ref = { workspaceId: workspace.id, taskId: task.taskId };
      const preview = await engine.previewDecision(reviewer, { ...ref, decision, reason });
      const confirmation = { ...ref, confirmationId: preview.id, token: preview.token };
      return (connection = db) => createNeoWorkflowEngine(connection).confirmDecision(reviewer, confirmation);
    }
    async function decide(submissionId: string, decision: "approve" | "request_changes" | "reject", reason?: string) {
      return (await previewDecision(submissionId, decision, reason))();
    }
    const services = { storage: makeStorage(), inspect: async () => "accepted" as const };
    async function letter(subject: PublicDraft, accept = true, target = scope) {
      const bound = { ...target, submissionId: subject.submissionId };
      const request = await openNeoDocumentRequest(db, owner.id, bound);
      assert.deepEqual(request.checklist.map(({ fieldKey, status }) => [fieldKey, status]), [["eligibility_letter", "missing"]]);
      const uploadGrant = await issueNeoPublicAccessToken(db, {
        ...ownerScope, scopeType: "document_request", scopeRef: request.requestId,
        capabilities: ["document.upload"], maxUses: 1, expiresAt: expiry,
      });
      const requestScope = { ...bound, requestId: request.requestId };
      const received = await uploadPublicNeoDocument(db, {
        ...requestScope, token: uploadGrant.token, fieldKey: "eligibility_letter", operationKey: "letter",
        file: { fileName: "eligibility.pdf", contentType: "application/pdf", data: Buffer.from("%PDF-1.7\nSynthetic eligibility letter") },
      }, services);
      assert.equal(received.status, "awaiting_review");
      const document = { ...requestScope, documentId: received.documentId };
      if (accept) {
        assert.equal((await reviewNeoDocument(db, owner.id, {
          ...document, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted",
        })).status, "accepted");
      }
      return document;
    }
    async function save(subject: PublicDraft, revision: number, supplied: ReturnType<typeof answers>, documentId: string, target = scope) {
      const bound = formScope(subject, target);
      const saved = await savePublicNeoFormDraft(db, {
        ...bound, expectedRevision: revision,
        answers: { ...supplied, team_details: { ...supplied.team_details, eligibility_letter: documentId } },
      });
      return { ...bound, expectedRevision: saved.revision };
    }
    async function prepare(team: number | ReturnType<typeof answers>, target = scope, token = link.token) {
      const subject = await start(target, token);
      const { documentId } = await letter(subject, true, target);
      const supplied = typeof team === "number" ? answers(team) : team;
      return { subject, submit: await save(subject, 1, supplied, documentId, target) };
    }
    const duplicateError = { code: "conflict", message: "A matching registration already exists." };
    const withdraw = (subject: PublicDraft) => transitionProgrammeSubmissionStatus(db, {
      ...ownerScope, submissionId: subject.submissionId, to: "withdrawn",
    });

    await startServer();
    const register = `/register/${workspace.id}/${instance.id}`;
    const join = `${register}/join?${new URLSearchParams({ token: link.token, page: FORM.pageKey, form: FORM.formKey })}`;
    const request = (path: string, cookie?: string, body?: URLSearchParams, headers?: Record<string, string>) => fetch(origin + path, {
      redirect: "manual", method: body ? "POST" : "GET", headers: { ...headers, ...(cookie && { cookie }) }, body,
    });
    const opened = await request(join);
    assert.equal(opened.status, 303);
    const startCookie = opened.headers.get("set-cookie")!.split(";")[0]!;
    const entry = await (await request(`${register}/start`, startCookie)).text();
    assert.match(entry, /Abuja Football Competition/);
    const started = await request(`${register}/start`, startCookie, new URLSearchParams({ csrf: field(entry, "csrf") }));
    assert.equal(started.status, 303);
    const draftPath = started.headers.get("location")!;
    const draftCookie = started.headers.get("set-cookie")!.split(";")[0]!;
    const [formToken, statusToken] = draftCookie.slice(draftCookie.indexOf("=") + 1).split(".");
    assert.ok(formToken && statusToken);
    const first = { submissionId: draftPath.split("/").at(-1)!, formToken, statusToken };
    assert.equal((await request(draftPath)).status, 404);
    const formHtml = await (await request(draftPath, draftCookie)).text();
    assert.equal([...formHtml.matchAll(/name="answer\.players\.\d+\.player_name"/g)].length, 18);
    const withoutLetter = await savePublicNeoFormDraft(db, {
      ...formScope(first), expectedRevision: 1, answers: answers(1),
    });
    await assert.rejects(submitPublicNeoFormDraft(db, {
      ...formScope(first), expectedRevision: withoutLetter.revision,
    }), { path: "team_details.eligibility_letter" });
    const firstDocument = await letter(first, false);
    const firstLetter = firstDocument.documentId;
    const incomplete = await save(first, withoutLetter.revision, { ...answers(1), players: answers(1).players.slice(0, 17) }, firstLetter);
    await assert.rejects(submitPublicNeoFormDraft(db, incomplete), { path: "players" });
    const repeatedPlayers = answers(1).players;
    repeatedPlayers[1]!.player_identifier = repeatedPlayers[0]!.player_identifier;
    const duplicatePlayer = await save(first, incomplete.expectedRevision, { ...answers(1), players: repeatedPlayers }, firstLetter);
    await assert.rejects(submitPublicNeoFormDraft(db, duplicatePlayer), /duplicate participant identifiers/);
    const complete = await save(first, duplicatePlayer.expectedRevision, answers(1), firstLetter);

    // Recreate the HTTP server and its database worker before completing the draft.
    await stopServer();
    await db.close();
    db = open();
    peer = open();
    await startServer();
    const recovered = await recoverNeoFormDraft(db, formScope(first));
    assert.equal(recovered.revision, complete.expectedRevision);
    const resumed = await (await request(draftPath, draftCookie)).text();
    assert.match(resumed, /Abuja Team 1/);
    // The letter appears with its review state once the document request exists.
    assert.match(resumed, /<legend>Team eligibility letter<\/legend><p>Awaiting review · Required/);
    assert.equal(checkoutCalls, 0);
    await assert.rejects(checkout(first.submissionId), { code: "unavailable" });
    const submitted = await request(draftPath, draftCookie, new URLSearchParams({
      csrf: field(resumed, "csrf"), revision: field(resumed, "revision"), action: "submit",
    }));
    assert.equal(submitted.status, 303);
    assert.equal((await status(first)).status, "submitted");
    await assert.rejects(checkout(first.submissionId, outsider.id), { code: "forbidden" });
    await assert.rejects(readNeoPublicRegistrationStatus(db, { ...scope, workspaceId: otherWorkspace.id, submissionId: first.submissionId, token: statusToken! }));

    const sameName = answers(81);
    sameName.team_details.team_name = "  ABUJA TEAM 1  ";
    const duplicateName = await prepare(sameName);
    await assert.rejects(submitPublicNeoFormDraft(db, duplicateName.submit), duplicateError);

    const samePlayer = answers(82);
    samePlayer.players[0]!.player_identifier = answers(1).players[0]!.player_identifier;
    const duplicateRoster = await prepare(samePlayer);
    await assert.rejects(submitPublicNeoFormDraft(db, duplicateRoster.submit), duplicateError);

    const separate = await createProgrammeInstance(db, { ...application, key: "abuja-second", name: "Second competition", closesAt });
    const separateScope = { ...scope, instanceId: separate.id };
    await transitionProgrammeInstanceStatus(db, { ...ownerScope, instanceId: separate.id, to: "open" });
    const separateLink = await issueNeoPublicAccessToken(db, {
      ...ownerScope, scopeType: "programme", scopeRef: separate.id, capabilities: ["form.submit"], expiresAt: expiry, maxUses: 2,
    });
    const sameTeamElsewhere = await prepare(1, separateScope, separateLink.token);
    assert.equal((await submitPublicNeoFormDraft(peer, sameTeamElsewhere.submit)).status, "submitted");
    const otherTeam = await prepare(2, separateScope, separateLink.token);
    assert.equal((await submitPublicNeoFormDraft(peer, otherTeam.submit)).status, "submitted");
    const closingCheckout = await checkout(sameTeamElsewhere.subject.submissionId, owner.id, separateScope, closingTime(-20 * 60_000));
    const onTimeCheckout = await checkout(otherTeam.subject.submissionId, owner.id, separateScope, closingTime(-20 * 60_000));
    const closingReceipt = receipt(closingCheckout, 153091, closingCheckout.id, closingTime(-9 * 60_000));
    const onTimeReceipt = receipt(onTimeCheckout, 153092, onTimeCheckout.id, closingTime(-11 * 60_000));
    const manualDelivery = new Date(closingTime(-8 * 60_000));
    const separateProgramme = { ...ownerScope, instanceId: separate.id };
    await transitionProgrammeInstanceStatus(db, { ...separateProgramme, to: "closed", now: closingTime(-10 * 60_000) });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, onTimeReceipt, manualDelivery),
      { intentId: onTimeCheckout.id, disposition: "allocated", duplicate: false });
    const beforeLateClosure = await getProgrammeCapacitySummary(db, separateProgramme);
    assert.equal(beforeLateClosure.occupiedApplications, 2);
    const checkoutCallsAtClosure = checkoutCalls;
    await assert.rejects(checkout(sameTeamElsewhere.subject.submissionId, owner.id, separateScope, manualDelivery.toISOString()), { code: "unavailable" });
    assert.equal(checkoutCalls, checkoutCallsAtClosure);
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, closingReceipt, manualDelivery),
      { intentId: closingCheckout.id, disposition: "refund_review", duplicate: false });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(peer, provider, closingReceipt, manualDelivery),
      { intentId: closingCheckout.id, disposition: "refund_review", duplicate: true });
    assert.deepEqual(await getProgrammeCapacitySummary(db, separateProgramme), beforeLateClosure);
    const closedTeam = (await exportNeoProgrammePaymentSummary(db, separateProgramme)).rows
      .find(({ submissionId }) => submissionId === sameTeamElsewhere.subject.submissionId);
    assert.equal(closedTeam?.submissionStatus, "submitted");
    assert.equal(closedTeam?.verifiedMinorUnits, 0);
    assert.ok(closedTeam!.pendingReconciliation > 0);
    const corrections = await decide(first.submissionId, "request_changes", "Correct the roster.");
    assert.equal(corrections.submissionStatus, "changes_requested");
    await assert.rejects(recoverNeoFormDraft(db, formScope(first)), { code: "invalid_token" });
    const editGrant = await issueNeoPublicAccessToken(db, {
      ...ownerScope, scopeType: "submission", scopeRef: first.submissionId, capabilities: ["form.submit"],
      maxUses: 1, expiresAt: expiry,
    });
    const resumedEdit = await request(`${draftPath}/resume?${new URLSearchParams({ form: editGrant.token, status: statusToken })}`);
    assert.equal(resumedEdit.status, 303);
    const editCookie = resumedEdit.headers.get("set-cookie")!.split(";")[0]!;
    const editHtml = await (await request(draftPath, editCookie)).text();
    const corrected = answers(1);
    corrected.players[0]!.player_name = "Corrected Player";
    corrected.players[0]!.player_identifier = "NEO-FB-corrected";
    corrected.players[1]!.player_name = "=1+1";
    const edit = new URLSearchParams({ csrf: field(editHtml, "csrf"), revision: field(editHtml, "revision"), action: "save" });
    for (const [key, value] of Object.entries(corrected.team_details)) edit.set(`answer.team_details.0.${key}`, value);
    for (const [index, row] of corrected.players.entries()) {
      for (const [key, value] of Object.entries(row)) edit.set(`answer.players.${index}.${key}`, String(value));
    }
    assert.equal((await request(draftPath, editCookie, edit)).status, 303);
    const updated = await (await request(draftPath, editCookie)).text();
    assert.match(updated, /Corrected Player/);
    await assert.rejects(submitPublicNeoFormDraft(db, duplicateRoster.submit), duplicateError);
    assert.equal((await request(draftPath, editCookie, new URLSearchParams({
      csrf: field(updated, "csrf"), revision: field(updated, "revision"), action: "submit",
    }))).status, 303);
    assert.equal((await status(first)).status, "submitted");
    assert.equal((await submitPublicNeoFormDraft(db, duplicateRoster.submit)).status, "submitted");
    const withdrawingCheckout = await checkout(duplicateRoster.subject.submissionId);
    const withdrawingReceipt = receipt(withdrawingCheckout, 153082);
    await withdraw(duplicateRoster.subject);
    await assert.rejects(transitionProgrammeSubmissionStatus(db, { ...ownerScope, submissionId: first.submissionId, to: "approved" }),
      { code: "invalid_transition" });
    const firstPayment = await checkout(first.submissionId);
    // The invited organiser decides over HTTP with their WhatsApp workspace session.
    async function workspaceCookie(phoneNumber: string) {
      const participant = await getOrCreateHomesParticipant(db, { tenantId: HOMES_MOBILE_DEFAULT_TENANT_ID, phoneNumber });
      const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
      return homesMobileSessionCookie(session.token).split(";")[0]!;
    }
    const organiserCookie = await workspaceCookie(organiser.phoneNumber);
    const outsiderCookie = await workspaceCookie(outsider.phoneNumber);
    await createMerchant(db, { ownerUserId: owner.id, businessName: "Abuja Football Office", category: "Sports", whatsappNumber: owner.phoneNumber });
    const sellerCookie = sellerSessionCookie(await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, owner.phoneNumber)).token), AUTH_SECRET).split(";")[0]!;
    const reviews = `/workspace/reviews/${workspace.id}/${instance.id}`;
    const dashboardPath = `/workspace/programmes/${workspace.id}/${instance.id}/organiser_dashboard`;
    assert.equal((await request(reviews)).status, 401);
    assert.equal((await request(reviews, outsiderCookie)).status, 404);
    const queue = await (await request(reviews, organiserCookie)).text();
    const taskPath = queue.match(new RegExp(`${first.submissionId}</td>[\\s\\S]*?href="([^"]+)">Review`))?.[1]
      ?? assert.fail("the first team must appear in the organiser review queue");
    assert.equal((await request(taskPath, outsiderCookie)).status, 404);
    assert.match(await (await request(dashboardPath, organiserCookie)).text(), new RegExp(`href="${reviews}">Review applications`));
    const gzip = { "Accept-Encoding": "gzip", "Sec-Fetch-Site": "same-origin" };
    const cardResponse = await request(taskPath, organiserCookie, undefined, gzip);
    assert.equal(cardResponse.status, 200);
    assert.equal(cardResponse.headers.get("content-encoding"), "gzip");
    assert.equal(cardResponse.headers.get("cache-control"), "private, no-store");
    assert.equal(cardResponse.headers.get("vary"), "Accept-Encoding, Sec-Fetch-Site");
    const card = await cardResponse.text();
    assert.match(card, /Abuja Team 1/);
    assert.match(card, /Players · 18/);
    await db.execute("UPDATE neo_workspaces SET locale = 'ha-NG' WHERE id = $1", [workspace.id]);
    const withoutHausaOptIn = await request(taskPath, organiserCookie);
    assert.equal(withoutHausaOptIn.headers.get("content-language"), "en-NG");
    assert.doesNotMatch(await withoutHausaOptIn.text(), /Fassarorin Hausa/);
    await stopServer();
    const hausaCopy = { locale: "ha-NG", draftHausaWorkspaces: [workspace.id], messages: {
      [`data.${workspace.id}.${instance.id}.page.organiser_dashboard.component.team_statuses.summary.Approved`]: "An amince",
      "web.Export approved team roster (CSV)": "Fitar da jerin ’yan wasan da aka amince da su (CSV)",
      "web.Roster unavailable": "Babu jerin ’yan wasa",
    } };
    await startServer({ copy: hausaCopy });
    const crossSiteCard = await request(taskPath, organiserCookie, undefined, { ...gzip, "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossSiteCard.status, 200);
    assert.equal(crossSiteCard.headers.get("content-encoding"), null);
    assert.equal(crossSiteCard.headers.get("cache-control"), "private, no-store");
    assert.equal(crossSiteCard.headers.get("vary"), "Accept-Encoding, Sec-Fetch-Site");
    assert.equal(crossSiteCard.headers.get("content-language"), "ha-NG");
    const localisedCard = await crossSiteCard.text();
    assert.match(localisedCard, /<html lang="ha-NG" dir="ltr">/);
    assert.match(localisedCard, /<span lang="en" dir="ltr">Preview decision<\/span>/);
    assert.match(localisedCard, /<title lang="en" dir="ltr">Organiser review · Neo<\/title>/);
    assert.match(localisedCard, /<h1><span lang="en" dir="ltr">Organiser review<\/span><\/h1>/);
    assert.match(localisedCard, /<h3><span lang="en" dir="ltr">Players<\/span> · 18<\/h3>/);
    assert.match(localisedCard, /<th scope="col"><span lang="en" dir="ltr">Player name<\/span><\/th>/);
    assert.match(localisedCard, /<dt><span lang="en" dir="ltr">Team name<\/span><\/dt>/);
    assert.match(await (await request(reviews, organiserCookie)).text(), /<td><span lang="en" dir="ltr">Organiser review<\/span><\/td>/);
    const hausaDashboard = await request(`${dashboardPath}?record=team&status=approved`, organiserCookie);
    assert.equal(hausaDashboard.status, 200);
    assert.equal(hausaDashboard.headers.get("content-language"), "ha-NG");
    const hausaDashboardHtml = await hausaDashboard.text();
    assert.match(hausaDashboardHtml, /<dt>An amince<\/dt>/);
    assert.match(hausaDashboardHtml, /<option value="approved" selected>An amince<\/option>/);
    assert.match(hausaDashboardHtml, /<option value="" lang="en" dir="ltr">All statuses<\/option>/);
    assert.match(hausaDashboardHtml, /<option value="submitted" lang="en" dir="ltr">Submitted<\/option>/);
    const hausaRosterPath = hausaDashboardHtml.match(/href="([^"]+)">Fitar da jerin ’yan wasan da aka amince da su \(CSV\)/)?.[1]
      ?? assert.fail("missing translated roster link");
    const unavailableRoster = await request(hausaRosterPath.replace(instance.id, "missing"), await workspaceCookie(owner.phoneNumber));
    assert.equal(unavailableRoster.status, 404);
    assert.equal(unavailableRoster.headers.get("cache-control"), "private, no-store");
    assert.match(await unavailableRoster.text(), /<h1>Babu jerin ’yan wasa<\/h1>/);
    assert.equal((await request(hausaRosterPath, outsiderCookie)).headers.get("content-language"), "en-NG");
    const secondOrganiserCookie = await workspaceCookie(secondOrganiser.phoneNumber);
    const secondCard = await request(taskPath, secondOrganiserCookie);
    assert.equal(secondCard.status, 200);
    const secondCsrf = field(await secondCard.text(), "csrf");
    assert.equal((await request(`${taskPath}/preview`, organiserCookie,
      new URLSearchParams({ csrf: secondCsrf, decision: "approve" }))).status, 403, "another organiser session's token must be refused");
    await db.execute("UPDATE neo_workspaces SET locale = 'en-NG' WHERE id = $1", [workspace.id]);
    const csrf = field(card, "csrf");
    const alternateCsrf = field(localisedCard, "csrf");
    assert.match(csrf, /^[A-Za-z0-9_-]{86}$/);
    assert.match(alternateCsrf, /^[A-Za-z0-9_-]{86}$/);
    assert.notEqual(csrf, alternateCsrf);
    assert.equal((await request(`${taskPath}/preview`, organiserCookie)).status, 405);
    assert.equal((await request(`${taskPath}/confirm`, organiserCookie)).status, 405);
    assert.equal((await request(taskPath, organiserCookie, new URLSearchParams())).status, 405);
    assert.equal((await request(reviews, organiserCookie, new URLSearchParams())).status, 405);
    const malformedReview = (body: string, contentType: string) => fetch(origin + `${taskPath}/preview`, {
      method: "POST", headers: { cookie: organiserCookie, "content-type": contentType }, body,
    });
    assert.equal((await malformedReview("{}", "application/json")).status, 400);
    assert.equal((await malformedReview(`reason=${"x".repeat(8192)}`, "application/x-www-form-urlencoded")).status, 400);
    await stopServer();
    await startServer({ secret: false });
    assert.equal((await request(reviews)).status, 503);
    await stopServer();
    await startServer();
    assert.equal((await request(`${taskPath}/preview`, organiserCookie, new URLSearchParams({ csrf: "forged", decision: "approve" }))).status, 403);
    const tamperedCsrf = (alternateCsrf[0] === "A" ? "B" : "A") + alternateCsrf.slice(1);
    assert.equal((await request(`${taskPath}/preview`, organiserCookie, new URLSearchParams({ csrf: tamperedCsrf, decision: "approve" }))).status, 403);
    const previewed = await request(`${taskPath}/preview`, organiserCookie, new URLSearchParams({ csrf: alternateCsrf, decision: "approve" }), gzip);
    assert.equal(previewed.status, 200);
    assert.equal(previewed.headers.get("content-encoding"), null);
    assert.equal(previewed.headers.get("cache-control"), "private, no-store, no-transform");
    let previewHtml = await previewed.text();
    assert.match(field(previewHtml, "csrf"), /^[A-Za-z0-9_-]{86}$/);
    assert.notEqual(field(previewHtml, "csrf"), alternateCsrf);
    const previewFirst = async () => (await request(`${taskPath}/preview`, organiserCookie, new URLSearchParams({ csrf: field(card, "csrf"), decision: "approve" }))).text();
    const confirmWith = (html: string, overrides: Record<string, string> = {}) => request(`${taskPath}/confirm`, organiserCookie, new URLSearchParams({
      csrf: field(html, "csrf"), confirmation: field(html, "confirmation"), token: field(html, "token"), ...overrides,
    }));
    const confirmFirst = () => confirmWith(previewHtml);
    assert.equal((await confirmWith(previewHtml, { token: "A".repeat(43) })).status, 404);
    assert.equal((await confirmWith(previewHtml, { confirmation: randomUUID() })).status, 404);
    // A newer preview replaces the older one, and an expired preview cannot be confirmed.
    const replacement = await previewFirst();
    const replaced = await confirmWith(previewHtml);
    assert.equal(replaced.status, 409);
    assert.match(await replaced.text(), /This preview is no longer valid/);
    await db.execute("UPDATE platform_pending_confirmations SET expires_at = $1 WHERE id = $2",
      [new Date(Date.now() - 1000).toISOString(), field(replacement, "confirmation")]);
    const expired = await confirmWith(replacement);
    assert.equal(expired.status, 409);
    assert.match(await expired.text(), /This preview is no longer valid/);
    previewHtml = await previewFirst();
    // Sessions and URLs from another area or programme never reach the task.
    assert.equal((await request(taskPath, sellerCookie)).status, 401);
    assert.equal((await request(taskPath.replace(instance.id, separate.id), organiserCookie)).status, 404);
    const submittedOnly = await request(`${reviews}?stage=submitted`, organiserCookie);
    assert.equal(submittedOnly.status, 200);
    assert.match(await submittedOnly.text(), new RegExp(first.submissionId));
    assert.doesNotMatch(await (await request(`${reviews}?stage=under_review`, organiserCookie)).text(), new RegExp(first.submissionId));
    assert.equal((await request(`${reviews}?stage=bogus`, organiserCookie)).status, 400);
    assert.equal((await request(`${reviews}?offset=-1`, organiserCookie)).status, 400);
    const taskId = taskPath.split("/").at(-1)!;
    await db.execute("UPDATE neo_workflow_tasks SET due_at = $1 WHERE id = $2",
      [new Date(Date.now() - 1000).toISOString(), taskId]);
    const missedDeadline = await request(`${taskPath}/preview`, organiserCookie, new URLSearchParams({ csrf: field(card, "csrf"), decision: "approve" }));
    assert.equal(missedDeadline.status, 409);
    assert.match(await missedDeadline.text(), /The review deadline has passed/);
    await db.execute("UPDATE neo_workflow_tasks SET due_at = NULL WHERE id = $1", [taskId]);
    const unpaid = await confirmFirst();
    assert.equal(unpaid.status, 409);
    assert.match(await unpaid.text(), /Complete verified payment/);
    assert.equal((await status(first)).status, "submitted");
    assert.equal(firstPayment.amountMinorUnits, TEAM_FEE);
    const confirmation = receipt(firstPayment, 153001);
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, { ...confirmation, signature: "invalid" }), { code: "invalid_signature" });
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, receipt(firstPayment, 153001, randomUUID())), { code: "not_found" });
    assert.notEqual((await status(first)).paymentStatus, "verified");
    const paymentCallback = await fetch(origin + "/webhooks/neo-core/paystack", {
      method: "POST", headers: { "x-paystack-signature": confirmation.signature }, body: confirmation.rawBody,
    });
    assert.equal(paymentCallback.status, 200);
    assert.deepEqual(await paymentCallback.json(), { ok: true, duplicate: false });
    assert.equal((await receiveNeoProgrammePaymentWebhook(peer, provider, confirmation)).duplicate, true);
    assert.equal((await status(first)).paymentStatus, "verified");
    const unreviewed = await confirmFirst();
    assert.equal(unreviewed.status, 409);
    assert.match(await unreviewed.text(), /Accept the current submitted documents/);
    assert.equal((await status(first)).status, "submitted");
    const reviewedLetter = await reviewNeoDocument(db, owner.id, {
      ...firstDocument, expectedStatus: "awaiting_review", expectedReviewSequence: 0, decision: "accepted",
    });
    assert.equal(reviewedLetter.status, "accepted");
    // A double submit of the same confirmation records one decision and shows the same result.
    for (const approval of await Promise.all([confirmFirst(), confirmFirst()])) {
      assert.equal(approval.status, 200);
      assert.match(await approval.text(), /Decision recorded[\s\S]*<dd>Approved<\/dd>[\s\S]*<dd>Approved<\/dd>/);
    }
    // Seller sessions reach the same pages; the owner holds no organiser review task.
    const sellerQueue = await request(`/seller/reviews/${workspace.id}/${instance.id}`, sellerCookie);
    assert.equal(sellerQueue.status, 200);
    assert.match(await sellerQueue.text(), /No applications are waiting for your review/);
    assert.equal((await request(`/seller/reviews/${workspace.id}/${instance.id}`, organiserCookie)).status, 401);
    const history = await createNeoWorkflowEngine(db).listApprovalHistory(reviewer, { ...scope, submissionId: first.submissionId });
    assert.deepEqual(history.map(({ event }) => event), ["approve", "request_changes"]);

    const racingName = answers(84);
    racingName.team_details.team_name = " ABUJA TEAM 83 ";
    const racer = answers(85);
    const racingPlayer = answers(86);
    racer.players[0]!.player_identifier = "NEO-FB-Race";
    racingPlayer.players[0]!.player_identifier = "NEO-FB-race";
    for (const [left, right] of [[answers(83), racingName], [racer, racingPlayer]] as const) {
      const contenders = [await prepare(left), await prepare(right)];
      const attempts: PromiseSettledResult<Awaited<ReturnType<typeof submitPublicNeoFormDraft>>>[] = await Promise.allSettled([
        submitPublicNeoFormDraft(db, contenders[0]!.submit), submitPublicNeoFormDraft(peer, contenders[1]!.submit),
      ]);
      assert.deepEqual(attempts.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
      const loser = attempts.findIndex(({ status }) => status === "rejected");
      const failure = attempts[loser] as PromiseRejectedResult;
      assert.equal(failure.reason.code, duplicateError.code);
      assert.equal(failure.reason.message, duplicateError.message);
      assert.equal((await status(contenders[loser]!.subject)).status, "draft");
      assert.equal((await status(contenders[1 - loser]!.subject)).status, "submitted");
      await withdraw(contenders[1 - loser]!.subject);
      assert.equal((await submitPublicNeoFormDraft(peer, contenders[loser]!.submit)).status, "submitted");
      await withdraw(contenders[loser]!.subject);
    }

    // A delayed signed charge on a rejected team cannot reinstate its place.
    const rejected = await prepare(80);
    await submitPublicNeoFormDraft(db, rejected.submit);
    const pending = await checkout(rejected.subject.submissionId);
    await createMerchant(db, { ownerUserId: organiser.id, businessName: "Abuja Organisers", category: "Sports", whatsappNumber: organiser.phoneNumber });
    const organiserSellerCookie = sellerSessionCookie(
      await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, organiser.phoneNumber)).token), AUTH_SECRET,
    ).split(";")[0]!;
    const rejectQueue = await (await request(reviews.replace("/workspace/", "/seller/"), organiserSellerCookie)).text();
    const rejectPath = rejectQueue.match(new RegExp(`${rejected.subject.submissionId}</td>[\\s\\S]*?href="([^"]+)">Review`))?.[1]
      ?? assert.fail("the rejected team must appear in the organiser review queue");
    const rejectCard = await (await request(rejectPath, organiserSellerCookie)).text();
    assert.equal((await request(`${rejectPath.replace("/seller/", "/workspace/")}/preview`, organiserCookie,
      new URLSearchParams({ csrf, decision: "reject", reason: "Registration rejected." }))).status, 403, "another task's token must be refused");
    const rejectPreview = await request(`${rejectPath}/preview`, organiserSellerCookie, new URLSearchParams({
      csrf: field(rejectCard, "csrf"), decision: "reject", reason: "  Registration\n rejected <late>.  ",
    }));
    assert.equal(rejectPreview.status, 200);
    const rejectPreviewHtml = await rejectPreview.text();
    assert.match(rejectPreviewHtml, /<dd>Reject<\/dd>[\s\S]*<dd>Registration rejected &lt;late&gt;\.<\/dd>/);
    const rejectResult = await request(`${rejectPath}/confirm`, organiserSellerCookie, new URLSearchParams({
      csrf: field(rejectPreviewHtml, "csrf"), confirmation: field(rejectPreviewHtml, "confirmation"), token: field(rejectPreviewHtml, "token"),
    }));
    assert.equal(rejectResult.status, 200);
    assert.match(await rejectResult.text(), /Decision recorded[\s\S]*<dd>Rejected<\/dd>/);
    assert.equal((await status(rejected.subject)).status, "rejected");
    const rejectHistory = await createNeoWorkflowEngine(db).listApprovalHistory(reviewer, { ...scope, submissionId: rejected.subject.submissionId });
    assert.deepEqual(rejectHistory.map(({ event, reason }) => [event, reason]), [["reject", "Registration rejected <late>."]]);
    const delayed = receipt(pending, 153080);

    async function payAndApprove(subject: PublicDraft, number: number) {
      const payment = await checkout(subject.submissionId);
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, receipt(payment, 153000 + number))).disposition, "allocated");
      assert.equal((await decide(subject.submissionId, "approve")).submissionStatus, "approved");
    }
    for (let number = 2; number <= 30; number += 1) {
      const team = await prepare(number);
      await submitPublicNeoFormDraft(db, team.submit);
      await payAndApprove(team.subject, number);
    }
    const team31 = await prepare(31);
    await submitPublicNeoFormDraft(db, team31.submit);
    const capacityPayment = await checkout(team31.subject.submissionId);
    const capacityReceipt = receipt(capacityPayment, 153031);
    const reduction = await proposeProgrammeCapacityChange(db, { ...programme, proposedMaxApplications: 31 });
    const [reduced, allocated] = await Promise.all([
      decideProgrammeCapacityChange(db, { ...programme, changeId: reduction.id, decision: "approved" }),
      receiveNeoProgrammePaymentWebhook(peer, provider, capacityReceipt),
    ]);
    assert.equal(reduced.status, "approved");
    assert.equal(allocated.disposition, "allocated");
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, capacityReceipt)).duplicate, true);
    const reducedTotals = await getProgrammeCapacitySummary(db, programme);
    assert.equal(reducedTotals.effectiveMaxApplications, 31);
    assert.equal(reducedTotals.occupiedApplications, 1);
    assert.equal(reducedTotals.acceptedApplications, 30);
    assert.equal(reducedTotals.availableApplications, 0);
    assert.equal((await status(team31.subject)).paymentStatus, "verified");
    const reducedFinance = await exportNeoProgrammePaymentSummary(db, programme);
    assert.equal(reducedFinance.maximumMinorUnits, 31 * TEAM_FEE);
    assert.equal(reducedFinance.rows.find(({ submissionId }) => submissionId === team31.subject.submissionId)?.verifiedMinorUnits, TEAM_FEE);
    assert.equal((await decide(team31.subject.submissionId, "approve")).submissionStatus, "approved");

    await assert.rejects(proposeProgrammeCapacityChange(db, { ...programme, proposedMaxApplications: 33 }), /published maximum/);
    const restore = await proposeProgrammeCapacityChange(db, { ...programme, proposedMaxApplications: 32 });
    await decideProgrammeCapacityChange(db, { ...programme, changeId: restore.id, decision: "approved" });
    const [team32, team33] = [await prepare(32), await prepare(33)];
    const decrease = await proposeProgrammeCapacityChange(db, { ...programme, proposedMaxApplications: 30 });
    await assert.rejects(decideProgrammeCapacityChange(db, { ...programme, changeId: decrease.id, decision: "approved" }), { code: "conflict" });
    await decideProgrammeCapacityChange(db, { ...programme, changeId: decrease.id, decision: "rejected" });
    // Simulate a proposal saved by an older runtime before the approval-time check.
    const legacyChangeId = randomUUID();
    const proposalTime = new Date().toISOString();
    await db.execute(
      `INSERT INTO neo_programme_capacity_changes
         (id, workspace_id, instance_id, proposed_max_applications, status, proposed_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, 33, 'proposed', $4, $5, $5)`,
      [legacyChangeId, workspace.id, instance.id, owner.id, proposalTime],
    );
    const [ceilingDecision, ...finalPlaces] = await Promise.allSettled([
      decideProgrammeCapacityChange(db, { ...programme, changeId: legacyChangeId, decision: "approved" }),
      submitPublicNeoFormDraft(peer, team32.submit), submitPublicNeoFormDraft(peer, team33.submit),
    ]);
    assert.equal(ceilingDecision.status, "rejected");
    assert.match(ceilingDecision.reason.message, /published maximum/);
    await decideProgrammeCapacityChange(db, { ...programme, changeId: legacyChangeId, decision: "rejected" });
    assert.equal((await getProgrammeInstance(db, programme)).effectiveMaxApplications, 32);
    assert.deepEqual(finalPlaces.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
    const losingIndex = finalPlaces.findIndex(({ status }) => status === "rejected");
    const failure = finalPlaces[losingIndex] as PromiseRejectedResult;
    assert.equal(failure.reason.code, "capacity_full");
    const contenders = [team32, team33];
    const denied = contenders[losingIndex]!.subject;
    const permitted = contenders[1 - losingIndex]!.subject;
    const callsBeforeDenied = checkoutCalls;
    await assert.rejects(checkout(denied.submissionId), { code: "unavailable" });
    assert.equal(checkoutCalls, callsBeforeDenied);
    assert.equal((await status(denied)).status, "draft");
    await assert.rejects(checkout(permitted.submissionId, owner.id, scope, closingTime(-30_000)), {
      code: "unavailable", message: "There is not enough time to start checkout before registration closes.",
    });
    assert.equal(checkoutCalls, callsBeforeDenied);
    const finalPayment = await checkout(permitted.submissionId, owner.id, scope, closingTime(-15 * 60_000));
    assert.equal(finalPayment.expiresAt, closesAt);
    const finalReceipt = receipt(finalPayment, 153032, finalPayment.id, closingTime(-30_000));

    // The released place is already filled when the rejected team's receipt arrives.
    const delayedReceipt = await receiveNeoProgrammePaymentWebhook(db, provider, delayed);
    assert.equal(delayedReceipt.disposition, "refund_review");
    assert.equal((await receiveNeoProgrammePaymentWebhook(peer, provider, delayed)).duplicate, true);
    const rejectedStatus = await status(rejected.subject);
    assert.equal(rejectedStatus.status, "rejected");
    assert.notEqual(rejectedStatus.paymentStatus, "verified");
    const rejectedFinance = async () => (await exportNeoProgrammePaymentSummary(db, programme)).rows
      .find(({ submissionId }) => submissionId === rejected.subject.submissionId);
    assert.equal((await rejectedFinance())?.verifiedMinorUnits, 0);
    assert.equal((await rejectedFinance())?.pendingReconciliation, 2);
    const fullCapacityBeforeWithdrawalReceipt = await getProgrammeCapacitySummary(db, programme);
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, withdrawingReceipt),
      { intentId: withdrawingCheckout.id, disposition: "refund_review", duplicate: false });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(peer, provider, withdrawingReceipt),
      { intentId: withdrawingCheckout.id, disposition: "refund_review", duplicate: true });
    assert.equal((await status(duplicateRoster.subject)).status, "withdrawn");
    assert.notEqual((await status(duplicateRoster.subject)).paymentStatus, "verified");
    assert.deepEqual(await getProgrammeCapacitySummary(db, programme), fullCapacityBeforeWithdrawalReceipt);
    const rawBody = JSON.stringify({ event: "refund.processed", data: {
      transaction: { id: 153080, reference: pending.providerReference }, refund_reference: "rejected-team-153080",
      refund_amount: TEAM_FEE, currency: pending.currency,
    } });
    const refund = { rawBody, signature: createHmac("sha512", PAYMENT_SECRET).update(rawBody).digest("hex") };
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, refund),
      { intentId: pending.id, disposition: "refund_reconciled", duplicate: false });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(peer, provider, refund),
      { intentId: pending.id, disposition: "refund_reconciled", duplicate: true });
    assert.deepEqual(await db.queryOne(
      "SELECT status, provider_state FROM neo_programme_payment_intents WHERE id = $1", [pending.id],
    ), { status: "cancelled", provider_state: "fully_refunded" });

    const handoffs: string[] = [];
    const handlers = { inbox: () => undefined, outbox: () => undefined, scheduledOutbox: buildNeoScheduledOutboxHandler({
      closeProgramme: closeNeoProgrammeFromScheduledAction,
      handoff: async (_db, event) => { if (event.submissionId === first.submissionId) handoffs.push(event.ruleKey); },
    }) };
    async function drain(dueAt: string) {
      for (let index = 0; index < 200; index++) {
        const outcome = (await runDurableWorkerOnce(db, handlers, { now: dueAt })).outbox;
        if (!outcome) return;
        assert.ok(outcome.status === "completed" || outcome.status === "pending", outcome.status);
      }
      assert.fail("scheduled action queue did not drain");
    }
    await drain(new Date().toISOString());
    assert.ok(handoffs.includes("payment_confirmation"));
    assert.ok(handoffs.includes("approval_confirmation"));
    assert.ok(!handoffs.includes("registration_follow_up"));
    await drain(new Date(now + DAY + 60_000).toISOString());
    assert.equal(handoffs.filter((rule) => rule === "registration_follow_up").length, 1);
    assert.notEqual((await status(permitted)).paymentStatus, "verified");
    await drain(closesAt);
    assert.equal((await getProgrammeInstance(db, programme)).status, "closed");
    const closedTotals = await getProgrammeCapacitySummary(db, programme);
    assert.equal(closedTotals.effectiveMaxApplications, 32);
    assert.equal(closedTotals.occupiedApplications, 1);
    assert.equal(closedTotals.acceptedApplications, 31);
    assert.equal(closedTotals.availableApplications, 0);
    const finalDelivery = new Date(closingTime(20_000));
    assert.equal((await receiveNeoProgrammePaymentWebhook(peer, provider, finalReceipt, finalDelivery)).disposition, "allocated");
    assert.equal((await status(permitted)).paymentStatus, "verified");
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, finalReceipt, finalDelivery)).duplicate, true);
    assert.equal((await decide(permitted.submissionId, "approve")).submissionStatus, "approved");

    const totals = await getProgrammeCapacitySummary(db, programme);
    assert.equal(totals.acceptedApplications, 32);
    assert.equal(totals.occupiedApplications, 0);
    assert.equal(totals.acceptedParticipants, 576);
    assert.equal(totals.availableApplications, 0);
    assert.equal(totals.maxParticipants, 576);
    assert.equal(totals.acceptedAmountMinorUnits, 320_000_000);
    assert.equal(totals.verifiedPaymentCount, 32);
    const roster = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM neo_programme_submissions team
       JOIN neo_programme_submissions player ON player.workspace_id = team.workspace_id AND player.instance_id = team.instance_id
         AND player.parent_submission_id = team.id AND player.kind = 'participant'
       WHERE team.workspace_id = $1 AND team.instance_id = $2 AND team.status = 'approved'`, [workspace.id, instance.id],
    );
    assert.equal(roster?.count, 576);
    const dashboard = { ...programme, pageKey: "organiser_dashboard", search: "Abuja Team 31" };
    const filtered = await loadNeoGeneratedPage(db, dashboard);
    const teamTable = filtered.components.find(({ key }) => key === "teams")?.content;
    assert.ok(teamTable?.kind === "table");
    assert.deepEqual(teamTable.table.rows, [["Abuja Team 31"]]);
    assert.ok(filtered.components.some(({ key, content }) => key === "team_statuses" && content.kind === "summary"
      && content.items.some(({ label, value }) => label === "Approved" && value === 32)));
    await assert.rejects(loadNeoGeneratedPage(db, { ...dashboard, actorUserId: outsider.id }));
    const approved = await request(`${dashboardPath}?record=team&status=approved&q=Abuja+Team+31`, organiserCookie);
    assert.equal(approved.status, 200);
    const approvedHtml = await approved.text();
    assert.match(approvedHtml, /<option value="approved" selected>Approved<\/option>/);
    assert.match(approvedHtml, /<td>Abuja Team 31<\/td>/);
    assert.equal([...approvedHtml.matchAll(/<td>Abuja Team/g)].length, 1);
    assert.match(await (await request(`${dashboardPath}?status=rejected&q=Abuja+Team+31`, organiserCookie)).text(), /No matching records/);
    assert.match(await (await request(`${dashboardPath}?status=withdrawn`, organiserCookie)).text(), /<td>Abuja Team 82<\/td>/);
    assert.equal((await request(`${dashboardPath}?status=invalid`, organiserCookie)).status, 400);
    const paged = await (await request(`${dashboardPath}?status=approved`, organiserCookie)).text();
    assert.match(paged, /offset=25&amp;record=team&amp;status=approved">Next records/);
    const rosterPath = approvedHtml.match(/href="([^"]+)">Export approved team roster \(CSV\)/)?.[1] ?? assert.fail("missing roster link");
    assert.equal((await request(rosterPath)).status, 401);
    assert.equal((await request(rosterPath, outsiderCookie)).status, 404);
    assert.equal((await request(rosterPath.replace(workspace.id, otherWorkspace.id), organiserCookie)).status, 404);
    const viewerInvitation = await createNeoWorkspaceInvitation(db, {
      ...ownerScope, invitedPhoneNumber: outsider.phoneNumber, roleKey: "reviewer",
      scopes: [{ type: "application", ref: draft.id }], expiresAt: expiry,
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: outsider.id, token: viewerInvitation.token });
    const viewerDashboard = await request(dashboardPath, outsiderCookie);
    assert.equal(viewerDashboard.status, 200);
    assert.doesNotMatch(await viewerDashboard.text(), /Export approved team roster/);
    assert.equal((await request(rosterPath, outsiderCookie)).status, 404);
    const rosterResponse = await request(rosterPath, organiserCookie);
    assert.equal(rosterResponse.status, 200);
    assert.match(rosterResponse.headers.get("content-disposition") ?? "", /attachment; filename="approved-team-roster.csv"/);
    assert.match(rosterResponse.headers.get("cache-control") ?? "", /no-store/);
    const rosterCsv = parseCsv(await rosterResponse.text());
    assert.deepEqual(rosterCsv.headers, ["Team name", "Player name", "Player age", "Player ID"]);
    assert.equal(rosterCsv.rows.length, 576);
    assert.deepEqual(rosterCsv.rows.find((row) => row[3] === "NEO-FB-corrected"), ["Abuja Team 1", "Corrected Player", "22", "NEO-FB-corrected"]);
    assert.equal(rosterCsv.rows.find((row) => row[3] === "NEO-FB-00101")?.[1], "'=1+1");
    assert.ok(rosterCsv.rows.every((row) => !["Abuja Team 80", "Abuja Team 82"].includes(row[0]!)));
    const otherRoster = await request(rosterPath.replace(instance.id, separate.id), organiserCookie);
    assert.equal(otherRoster.status, 200);
    assert.deepEqual(parseCsv(await otherRoster.text()).rows, []);
    assert.ok(await db.queryOne(
      "SELECT 1 FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2 AND action = 'neo.record.exported'",
      [workspace.id, instance.id],
    ));
    const exported = await exportNeoProgrammePaymentSummary(db, programme);
    assert.equal(exported.maximumMinorUnits, 320_000_000);
    const rejectedPayment = exported.rows.find((row) => row.submissionId === rejected.subject.submissionId);
    assert.equal(rejectedPayment?.verifiedMinorUnits, 0);
    assert.equal(rejectedPayment?.pendingReconciliation, 0);
    const lastPayment = exported.rows.find(({ submissionId }) => submissionId === permitted.submissionId);
    assert.equal(lastPayment?.verifiedMinorUnits, TEAM_FEE);
    assert.equal(lastPayment?.pendingReconciliation, 0);
    assert.deepEqual(exported.rows.filter((row) => row.pendingReconciliation > 0).map(({ submissionId, verifiedMinorUnits }) =>
      [submissionId, verifiedMinorUnits]), [[duplicateRoster.subject.submissionId, 0]]);
    assert.equal(exported.rows.filter((row) => row.submissionStatus === "approved")
      .reduce((sum, row) => sum + row.verifiedMinorUnits, 0), 320_000_000);
    const audit = await db.query<{ action: string; metadata_json: string }>(
      "SELECT action, metadata_json FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2",
      [workspace.id, first.submissionId],
    );
    assert.ok(audit.some(({ action }) => action === NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionTransitioned));
    assert.ok(audit.every(({ metadata_json }) => !metadata_json.includes(first.formToken) && !metadata_json.includes(first.statusToken)));

    assert.equal((await request(join)).status, 404);
    const statusPage = await (await request(draftPath, draftCookie)).text();
    assert.match(statusPage, /approved/);
    assert.match(statusPage, /verified/);

    // The same football definition can open a registration through the unified WhatsApp webhook.
    const whatsappInstance = await createProgrammeInstance(db, { ...application, key: "abuja-whatsapp", name: definition.identity.name, closesAt });
    const whatsappScope = { workspaceId: workspace.id, instanceId: whatsappInstance.id };
    await transitionProgrammeInstanceStatus(db, { ...ownerScope, instanceId: whatsappInstance.id, to: "open" });
    const whatsappGrant = await issueNeoPublicAccessToken(db, {
      ...ownerScope, scopeType: "programme", scopeRef: whatsappInstance.id, capabilities: ["form.submit"], expiresAt: expiry, maxUses: 1,
    });
    const route = {
      routeId: "football-registration", businessAccountId: "mock-registration-account", phoneNumberId: "mock-registration-number",
      tenantId: workspace.id, domain: NEO_REGISTRATION_DOMAIN, environment: "test", enabled: true,
      eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN,
      displayPhoneNumber: "unconfigured", credentialProfileId: "test", credentialVersion: "test",
      featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
    };
    await stopServer();
    await startServer({ whatsapp: {
      routes: JSON.stringify([route]),
      programmes: JSON.stringify([{ routeId: route.routeId, programmeKey: "abuja", ...whatsappScope, ...FORM, programmeToken: whatsappGrant.token }]),
    } });
    const whatsappPhone = "+2348053009040";
    async function receiveWhatsApp(body: string) {
      const eventId = randomUUID();
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: whatsappPhone, messageType: "text", body,
        channelAddress: { businessAccountId: route.businessAccountId, phoneNumberId: route.phoneNumberId } });
      const response = await fetch(origin + "/webhooks/whatsapp", {
        method: "POST", body: rawBody, headers: { "content-type": "application/json",
          "x-hub-signature-256": `sha256=${createHmac("sha256", whatsappSecret).update(rawBody).digest("hex")}` },
      });
      assert.equal(response.status, 200, await response.text());
      await new Promise<void>((resolve) => { workerDone = resolve; });
      const message = messages.at(-1);
      assert.equal(message?.toPhoneNumber, whatsappPhone);
      assert.equal(message.channelAddress?.routeId, route.routeId);
      const link = new URL(message.body!.split("\n").at(-1)!);
      return request(link.pathname + link.search);
    }
    const whatsappHandoff = await receiveWhatsApp("register abuja");
    assert.equal(whatsappHandoff.status, 303);
    const whatsappPath = whatsappHandoff.headers.get("location")!;
    assert.match(whatsappPath, new RegExp(`^/register/${workspace.id}/${whatsappInstance.id}/draft/[^?]+$`));
    const whatsappCookie = whatsappHandoff.headers.get("set-cookie")!.split(";")[0]!;
    const [whatsappForm, whatsappStatus] = whatsappCookie.slice(whatsappCookie.indexOf("=") + 1).split(".");
    assert.ok(whatsappForm && whatsappStatus);
    const whatsappDraft = { submissionId: whatsappPath.split("/").at(-1)!, formToken: whatsappForm, statusToken: whatsappStatus };
    const whatsappPage = await request(whatsappPath, whatsappCookie);
    assert.equal(whatsappPage.status, 200);
    assert.match(await whatsappPage.text(), /Abuja Football Competition/);
    const whatsappLetter = await letter(whatsappDraft, true, whatsappScope);
    await submitPublicNeoFormDraft(db, await save(whatsappDraft, 1, answers(40), whatsappLetter.documentId, whatsappScope));
    const statusHandoff = await receiveWhatsApp("status abuja");
    assert.equal(statusHandoff.status, 303);
    assert.equal(statusHandoff.headers.get("location"), whatsappPath);
    const whatsappStatusCookie = statusHandoff.headers.get("set-cookie")!.split(";")[0]!;
    assert.match(whatsappStatusCookie, /=status\./);
    const whatsappStatusPage = await request(whatsappPath, whatsappStatusCookie);
    assert.equal(whatsappStatusPage.status, 200);
    assert.match(await whatsappStatusPage.text(), /<dd>submitted<\/dd>/i);
    assert.equal((await request(whatsappPath, whatsappStatusCookie, new URLSearchParams({ action: "submit" }))).status, 403);
    assert.equal((await verifyNeoWorkspaceAuditChain(db, ownerScope)).valid, true);
  } finally {
    try {
      await stopServer();
    } finally {
      await Promise.all([db.close(), peer?.close()]);
      const cleanup = openDatabase(databaseUrl, { schema, dropSchemaOnClose: true });
      await cleanup.close();
    }
  }
});
