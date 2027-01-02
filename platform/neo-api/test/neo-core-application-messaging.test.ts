import "./support/block-network";
import { readWorkspaceOperationTrace } from "../src/neo-core/operation-telemetry";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { NEO_REGISTRATION_DOMAIN, NEO_REGISTRATION_EVENTS, NEO_REGISTRATION_TURN } from "../../../whatsapp/neo-registration/src/registration";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, dispatchNeoApplicationMessage,
  enqueueNeoApplicationMessage, handoffNeoApplicationMessages, inviteNeoMessageRecipient, listNeoApplicationMessageHistory, listNeoInAppMessages, receiveNeoMessageDeliveryEvent,
  setNeoMessageHandover, setNeoMessagePreference, type NeoApplicationMessageAdapter,
} from "../src/neo-core/application-messaging";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import { closeNeoProgrammeFromScheduledAction, createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus,
  transitionProgrammeSubmissionStatus, updateProgrammeSubmissionDraft } from "../src/neo-core/programme-runtime";
import { openNeoDocumentRequest, sealNeoDocumentPolicy } from "../src/neo-core/document-collection";
import { handoffNeoScheduledMessage, isNeoProgrammeMessageSourceEligible, sweepNeoDocumentMessages } from "../src/neo-core/programme-message-sources";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("the shared signed WhatsApp webhook reconciles application sends without sending again", { timeout: 45_000 }, async (t) => {
  const db = openTestDatabase();
  let server: ReturnType<typeof createAppServer> | undefined;
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348015800101", name: "Admissions Lead", roles: ["merchant_owner"] });
    const applicant = await createUser(db, { phoneNumber: "+2348015800102", name: "Applicant" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Spring Academy", environment: "test" });
    const other = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Other Academy", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "intake", name: "Intake", definition: NEO_TRAINING_ACADEMY_EXAMPLE });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "spring", name: "Spring Intake" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const submission = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const scope = { ...programme, submissionId: submission.id };
    await inviteNeoMessageRecipient(db, { ...scope, recipientUserId: applicant.id });
    await bindNeoMessageRecipient(db, { ...scope, actorUserId: applicant.id });

    const route = {
      routeId: "academy-registration", businessAccountId: "test-account", phoneNumberId: "test-number",
      tenantId: workspace.id, domain: NEO_REGISTRATION_DOMAIN, environment: "test", enabled: true,
      eventContractVersion: NEO_REGISTRATION_EVENTS, turnContractVersion: NEO_REGISTRATION_TURN,
      displayPhoneNumber: "+2348015800103", credentialProfileId: "test", credentialVersion: "test",
      featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
    };
    const otherRoute = { ...route, routeId: "other-registration", businessAccountId: "other-account", phoneNumberId: "other-number",
      tenantId: other.id, displayPhoneNumber: "+2348015800104" };
    const recipient = applicant.phoneNumber.slice(1);
    const sent = new Map<string, string>();
    let sendAttempts = 0;
    const adapter: NeoApplicationMessageAdapter = {
      workspaceId: workspace.id, channel: "whatsapp", maximumCostMinorUnits: 0, receiptCorrelation: "idempotency_key",
      async send(message) {
        sendAttempts += 1;
        assert.equal(message.recipientUserId, applicant.id);
        assert.equal(message.body, "Registration for Spring Intake.");
        const providerReference = `wamid.${message.idempotencyKey.slice(-32)}==`;
        sent.set(message.idempotencyKey, providerReference);
        return sent.size === 1 ? { status: "accepted", providerReference } : { status: "reconciling" };
      },
      async verifyDeliveryEvent(payload) {
        // The ingress verifies the envelope. The mock also binds each provider ID to its send key.
        const event = payload as Awaited<ReturnType<NeoApplicationMessageAdapter["verifyDeliveryEvent"]>>;
        return { ...event, providerReference: sent.get(event.idempotencyKey) ?? "unmatched" };
      },
    };
    const adapters = new Map([[route.routeId, adapter]]);
    const messaging = { channel: adapter.channel, purpose: "registration" };
    await configureNeoMessageChannel(db, { ...actor, channel: adapter.channel, routeKey: route.routeId,
      enabled: true, currency: "NGN", estimate: 0, limit: 0 }, adapters);
    await approveNeoMessageTemplate(db, { ...actor, ...messaging, versionId: published.version.id,
      capabilityKey: "notifications", body: "Registration for {{programme_name}}." });
    await setNeoMessagePreference(db, { ...actor, ...messaging, actorUserId: applicant.id, consented: true });
    for (const occurrenceKey of ["accepted", "uncertain", "failed"]) {
      await enqueueNeoApplicationMessage(db, { ...scope, ...messaging, capabilityKey: "notifications", occurrenceKey });
    }
    const secret = "mock-application-message-webhook";
    const metaParser = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "unused-test-token", phoneNumberId: route.phoneNumberId });
    let transportSends = 0;
    const whatsappProvider = { ...metaParser, sendMessage() { transportSends += 1; throw new Error("No transport calls in this fixture."); } };
    server = createAppServer({ db, whatsappProvider, neoApplicationMessageAdapters: adapters, env: {
      APP_ENV: "test", APP_URL: "https://test.invalid", AUTH_SESSION_SECRET: "synthetic-application-message-session-secret",
      RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
      MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([route, otherRoute]),
    } });
    server.listen(Number(process.env.NEO_APPLICATION_MESSAGE_TEST_PORT ?? 0), "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const jobs = () => db.query<{ message: string; command: string; idempotency_key: string; attempts: number }>(
      `SELECT m.status AS message, c.status AS command, c.idempotency_key, c.attempts
       FROM neo_application_messages m JOIN outbox_commands c ON c.id = m.outbox_id ORDER BY m.occurrence_key`,
    );
    let before = await jobs();
    for (let check = 0; check < 100 && (sent.size < 3 || before.some(({ command }) => command === "processing")); check += 1) {
      await delay(50);
      before = await jobs();
    }
    assert.deepEqual(before.map(({ message, command, attempts }) => [message, command, attempts]), [
      ["accepted", "completed", 1], ["reconciling", "reconciling", 1], ["reconciling", "reconciling", 1],
    ]);
    const [accepted, failed, uncertain] = before.map(({ idempotency_key }) => ({
      id: sent.get(idempotency_key), biz_opaque_callback_data: idempotency_key, recipient_id: recipient, status: "delivered",
    }));
    assert.ok(accepted!.id && failed!.id && uncertain!.id);

    const post = async (statuses: object[], from = route, signed = true) => {
      const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: from.businessAccountId, changes: [{
        field: "messages", value: { metadata: { phone_number_id: from.phoneNumberId }, statuses },
      }] }] });
      const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/whatsapp`, {
        method: "POST", body, headers: signed ? { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } : {},
      });
      await response.json();
      return response.status;
    };
    const snapshot = async () => ({
      jobs: await jobs(),
      receipts: await db.query("SELECT * FROM neo_application_message_delivery_events ORDER BY provider_event_id"),
      audit: await db.queryOne("SELECT COUNT(*) AS count FROM neo_workspace_audit_events"),
      inbox: await db.queryOne("SELECT COUNT(*) AS count FROM inbox_events"),
      sends: sendAttempts,
      transportSends,
    });
    const unchanged = await snapshot();
    assert.equal(unchanged.sends, 3);
    assert.equal(await post([uncertain!], route, false), 401);
    assert.equal(await post([{ ...uncertain, id: accepted!.id }]), 200);
    assert.equal(await post([{ ...uncertain, recipient_id: owner.phoneNumber.slice(1) }]), 200);
    assert.equal(await post([uncertain!], otherRoute), 200);
    assert.equal(await post([{ ...uncertain, status: "sent" }]), 200);
    assert.deepEqual(await snapshot(), unchanged);

    assert.equal(await post([accepted!, { ...failed, status: "failed" }, uncertain!]), 200);
    const settled = await snapshot();
    assert.deepEqual(settled.jobs.map(({ message, command, attempts }) => [message, command, attempts]), [
      ["delivered", "completed", 1], ["failed", "dead_letter", 1], ["delivered", "completed", 1],
    ]);
    assert.equal(settled.receipts.length, 3);
    assert.equal(settled.sends, 3);
    assert.equal(settled.transportSends, 0);
    assert.equal(await post([accepted!, { ...failed, status: "failed" }, uncertain!]), 200);
    assert.equal(await post([{ ...uncertain, status: "read" }]), 200);
    assert.deepEqual(await snapshot(), settled);
    t.diagnostic("Three mock sends settled over the signed WhatsApp endpoint. Unsigned, swapped and replayed statuses caused no writes or sends.");
  } finally {
    if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await db.close();
  }
});

test("message enqueue uses the verified recipient, approved template, opt-in, budget and durable operation", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348015800001", name: "Message Lead", roles: ["merchant_owner"] });
    const recipient = await createUser(db, { phoneNumber: "+2348015800002", name: "Applicant", roles: ["buyer"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Programme Office", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "intake", name: "Programme intake", definition: NEO_TRAINING_ACADEMY_EXAMPLE });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "spring", name: "Spring Intake" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const applicant = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const submission = { ...programme, submissionId: applicant.id };
    const purpose = { channel: "in_app" as const, purpose: "registration" };
    const template = { ...actor, ...purpose, versionId: published.version.id, capabilityKey: "notifications", body: "Registration for {{programme_name}}." };
    await assert.rejects(approveNeoMessageTemplate(db, { ...template, body: "{{submission_answers}}" }), { code: "invalid_input" });
    const approved = await approveNeoMessageTemplate(db, template);
    assert.equal(await approveNeoMessageTemplate(db, template), approved);
    await assert.rejects(approveNeoMessageTemplate(db, { ...template, body: "A changed message." }), { code: "conflict" });
    const message = { ...submission, ...purpose, capabilityKey: template.capabilityKey, occurrenceKey: "confirmation-first" };
    await assert.rejects(enqueueNeoApplicationMessage(db, message), { code: "blocked" });
    const token = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: applicant.id, capabilities: ["status.read_own"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const statusLinkHolder = { ...submission, token: token.token };
    await assert.rejects(bindNeoMessageRecipient(db, statusLinkHolder), { code: "not_found" });
    await assert.rejects(inviteNeoMessageRecipient(db, { ...submission, actorUserId: recipient.id, recipientUserId: recipient.id }), { code: "forbidden" });
    await inviteNeoMessageRecipient(db, { ...submission, recipientUserId: recipient.id });
    await assert.rejects(bindNeoMessageRecipient(db, submission), { code: "not_found" });
    await assert.rejects(enqueueNeoApplicationMessage(db, message), { code: "blocked" });
    await bindNeoMessageRecipient(db, { ...submission, actorUserId: recipient.id });
    await bindNeoMessageRecipient(db, { ...submission, actorUserId: recipient.id });
    await assert.rejects(inviteNeoMessageRecipient(db, { ...submission, recipientUserId: owner.id }), { code: "conflict" });
    const configure = { ...actor, routeKey: "sandbox_in_app", enabled: true, currency: "NGN", estimate: 10, limit: 10, channel: purpose.channel };
    const routes = new Map([[configure.routeKey, { channel: configure.channel, workspaceId: workspace.id }]]);
    await assert.rejects(configureNeoMessageChannel(db, configure, new Map()), { code: "invalid_input" });
    await configureNeoMessageChannel(db, configure, routes);
    const preferences = { workspaceId: workspace.id, actorUserId: recipient.id, ...purpose };
    await setNeoMessagePreference(db, { ...preferences, consented: false });
    await assert.rejects(enqueueNeoApplicationMessage(db, message), { code: "blocked" });
    await setNeoMessagePreference(db, { ...preferences, consented: true });
    await setNeoMessageHandover(db, { ...submission, held: true });
    await assert.rejects(enqueueNeoApplicationMessage(db, message), { code: "blocked" });
    await setNeoMessageHandover(db, { ...submission, held: false });
    const first = await enqueueNeoApplicationMessage(db, message);
    assert.deepEqual(await enqueueNeoApplicationMessage(db, message), { messageId: first.messageId, duplicate: true });
    await assert.rejects(enqueueNeoApplicationMessage(db, { ...message, occurrenceKey: "over-budget" }), { code: "blocked" });
    assert.deepEqual(await db.queryOne(
      `SELECT command.tenant_id, command.canonical_payload_json::jsonb AS payload, message.estimated_minor_units AS reserved
       FROM neo_application_messages message JOIN outbox_commands command ON command.id = message.outbox_id WHERE message.id = $1`,
      [first.messageId],
    ), { tenant_id: workspace.id, payload: { messageId: first.messageId }, reserved: 10 });

    const adapters = new Map<string, NeoApplicationMessageAdapter>();
    const handlers = { inbox: () => undefined, outbox: (command: Parameters<typeof dispatchNeoApplicationMessage>[1]) =>
      dispatchNeoApplicationMessage(db, command, adapters) };
    await setNeoMessagePreference(db, { ...preferences, consented: false });
    const suppressed = await runDurableWorkerOnce(db, handlers);
    assert.deepEqual(suppressed.outbox?.response, { outcome: "suppressed" });
    await setNeoMessagePreference(db, { ...preferences, consented: true });
    const inApp = await enqueueNeoApplicationMessage(db, { ...message, occurrenceKey: "in-app-confirmation" });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "delivered" });
    const inbox = await listNeoInAppMessages(db, { workspaceId: workspace.id, actorUserId: recipient.id });
    assert.equal(inbox[0]?.id, inApp.messageId);
    assert.equal(inbox[0]?.rendered_body, "Registration for Spring Intake.");
    assert.deepEqual(await listNeoInAppMessages(db, actor), []);
    const reminder = {
      ...submission, capabilityKey: template.capabilityKey, purpose: purpose.purpose,
      source: { kind: "document_reminder" as const, id: "reminder-1", versionId: published.version.id },
    };
    const reminderMessages = await handoffNeoApplicationMessages(db, reminder);
    assert.equal(reminderMessages.length, 1);
    assert.deepEqual(await handoffNeoApplicationMessages(db, reminder), reminderMessages);
    let checkedSource = false;
    const stale = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (command) => dispatchNeoApplicationMessage(db, command, adapters, undefined, async (_tx, source) => {
        checkedSource = true;
        assert.equal(source.id, "reminder-1");
        assert.equal(source.submissionId, applicant.id);
        return false;
      }),
    });
    assert.equal(checkedSource, true);
    assert.deepEqual(stale.outbox?.response, { outcome: "suppressed" });

    const otherWorkspace = await createNeoWorkspace(db, {
      actorUserId: owner.id, name: "Other Programme Office", environment: "test",
    });
    const attempts = { whatsapp: 0, email: 0, sms: 0 };
    for (const channel of ["whatsapp", "email", "sms"] as const) {
      const routeKey = `sandbox_${channel}`;
      await configureNeoMessageChannel(db, { ...configure, channel, routeKey }, new Map([[routeKey, { workspaceId: workspace.id, channel }]]));
      await approveNeoMessageTemplate(db, { ...template, channel });
      await setNeoMessagePreference(db, { ...preferences, channel, consented: true });
      adapters.set(routeKey, {
        workspaceId: workspace.id, channel, receiptCorrelation: "idempotency_key", maximumCostMinorUnits: 10,
        send: async (outbound) => {
          attempts[channel] += 1;
          assert.equal(outbound.recipientUserId, recipient.id);
          assert.equal(outbound.body, "Registration for Spring Intake.");
          if (channel === "sms") throw new Error("Synthetic acknowledgement lost.");
          if (channel === "email" && attempts.email === 1) return { status: "retry" };
          return { status: "accepted", providerReference: `test-${channel}-${outbound.idempotencyKey}`, costMinorUnits: 4 };
        },
        verifyDeliveryEvent: async (payload) => {
          const delivery = payload as { signature: string; status: "delivered" | "failed"; eventId: string; idempotencyKey: string };
          if (delivery.signature !== `synthetic-${channel}`) throw new Error("Invalid mock signature.");
          return { status: delivery.status, eventId: delivery.eventId,
            providerReference: `test-${channel}-${delivery.idempotencyKey}`, idempotencyKey: delivery.idempotencyKey };
        },
      });
      const queued = await enqueueNeoApplicationMessage(db, { ...message, channel, occurrenceKey: `notify-${channel}` });
      let processed = (await runDurableWorkerOnce(db, handlers)).outbox;
      if (channel === "email") {
        assert.equal(processed?.status, "retry");
        assert.equal((await runDurableWorkerOnce(db, handlers)).outbox, undefined);
        processed = (await runDurableWorkerOnce(db, handlers, { now: processed!.nextAttemptAt })).outbox;
      }
      assert.equal(processed?.status, channel === "sms" ? "reconciling" : "completed");
      if (channel === "sms") {
        await assert.rejects(resolveOutboxReconciliation(db, processed!.id, {
          outcome: "failed", note: "Fixture without signed evidence", actor: { actorType: "admin", actorId: owner.id },
        }), /requires a verified delivery receipt/);
      }
      const delivered = {
        signature: `synthetic-${channel}`, eventId: "delivery-1", status: "delivered",
        idempotencyKey: processed?.idempotencyKey,
      };
      await assert.rejects(receiveNeoMessageDeliveryEvent(db, routeKey, { ...delivered, signature: "invalid" }, adapters), /Invalid mock signature/);
      await assert.rejects(receiveNeoMessageDeliveryEvent(db, routeKey, {
        ...delivered, idempotencyKey: undefined,
      }, adapters), { code: "invalid_input" });
      if (channel === "sms") {
        const otherAdapter = { ...adapters.get(routeKey)!, workspaceId: otherWorkspace.id };
        const otherRoutes = new Map([[routeKey, otherAdapter]]);
        await configureNeoMessageChannel(db, { ...configure, workspaceId: otherWorkspace.id, routeKey, channel }, otherRoutes);
        await assert.rejects(receiveNeoMessageDeliveryEvent(db, routeKey, delivered, otherRoutes), { code: "not_found" });
        assert.equal((await getOutboxCommand(db, processed!.id)).status, "reconciling");
      }
      assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, routeKey, delivered, adapters), { messageId: queued.messageId, duplicate: false });
      assert.equal((await getOutboxCommand(db, processed!.id)).status, "completed");
      assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, routeKey, delivered, adapters), { messageId: queued.messageId, duplicate: true });
      await receiveNeoMessageDeliveryEvent(db, routeKey, { ...delivered, eventId: "later-failure", status: "failed" }, adapters);
      assert.deepEqual(await db.queryOne("SELECT status FROM neo_application_messages WHERE id = $1", [queued.messageId]), { status: "delivered" });
      if (channel === "whatsapp") {
        await configureNeoMessageChannel(db, { ...configure, channel, routeKey, limit: 20 }, adapters);
        const allowed = new Set([recipient.phoneNumber]);
        const queuedBeforeRemoval = await enqueueNeoApplicationMessage(db, { ...message, channel, occurrenceKey: "recipient-removed-from-staging" });
        allowed.delete(recipient.phoneNumber);
        const blocked = await runDurableWorkerOnce(db, { ...handlers, outbox: (command) =>
          dispatchNeoApplicationMessage(db, command, adapters, undefined, undefined, undefined, { recipients: allowed }) });
        assert.equal(blocked.outbox?.status, "dead_letter");
        assert.equal(blocked.outbox?.providerReference, undefined);
        assert.deepEqual(await db.queryOne("SELECT status, provider_reference FROM neo_application_messages WHERE id = $1",
          [queuedBeforeRemoval.messageId]), { status: "failed", provider_reference: null });
        const audit = await db.queryOne<{ metadata_json: string }>(
          "SELECT metadata_json FROM neo_workspace_audit_events WHERE subject_id = $1 AND metadata_json::jsonb ->> 'outcome' = $2",
          [queuedBeforeRemoval.messageId, "staging_recipient_refused"],
        );
        assert.deepEqual(JSON.parse(audit!.metadata_json), { channel: "whatsapp", outcome: "staging_recipient_refused" });
        assert.equal(attempts.whatsapp, 1);
      }
    }
    assert.deepEqual(attempts, { whatsapp: 1, email: 2, sms: 1 });
    const history = await listNeoApplicationMessageHistory(db, submission);
    assert.equal(history.filter(({ status }) => status === "delivered").length, 4);
    await assert.rejects(listNeoApplicationMessageHistory(db, { ...submission, actorUserId: recipient.id }));

    const emailPolicy = { ...configure, channel: "email" as const, routeKey: "sandbox_email", estimate: 5, limit: 50 };
    const emailRoutes = new Map([[emailPolicy.routeKey, { workspaceId: workspace.id, channel: emailPolicy.channel }]]);
    await configureNeoMessageChannel(db, emailPolicy, emailRoutes);
    const multiChannel = { ...reminder, source: { ...reminder.source, id: "multi-channel" }, purpose: "documents" };
    for (const channel of ["email", "in_app"] as const) {
      await setNeoMessagePreference(db, { ...preferences, channel, purpose: "documents", consented: true });
      await approveNeoMessageTemplate(db, { ...template, purpose: "documents", channel });
    }
    const [multichannel, duplicate] = await Promise.all([
      handoffNeoApplicationMessages(db, multiChannel),
      handoffNeoApplicationMessages(db, multiChannel),
      configureNeoMessageChannel(db, emailPolicy, emailRoutes),
    ]);
    assert.equal(multichannel.length, 2);
    assert.deepEqual(duplicate, multichannel);
    for (let index = 0; index < multichannel.length; index += 1) {
      const sent = await runDurableWorkerOnce(db, { ...handlers, outbox: (command) =>
        dispatchNeoApplicationMessage(db, command, adapters, undefined, async () => true) });
      assert.equal(sent.outbox?.status, "completed");
    }

    const whatsappPolicy = { ...configure, channel: "whatsapp" as const, routeKey: "sandbox_whatsapp", estimate: 5, limit: 15 };
    const whatsappRoutes = new Map([[whatsappPolicy.routeKey, { workspaceId: workspace.id, channel: whatsappPolicy.channel }]]);
    await configureNeoMessageChannel(db, whatsappPolicy, whatsappRoutes);
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    let laterSends = 0;
    adapters.set(whatsappPolicy.routeKey, {
      ...adapters.get(whatsappPolicy.routeKey)!, maximumCostMinorUnits: 5,
      verifyDeliveryEvent: async (event) => event as {
        status: "delivered"; eventId: string; providerReference: string; idempotencyKey: string;
      },
      send: async ({ idempotencyKey }) => {
        laterSends += 1;
        const webhookDb = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema, dropSchemaOnClose: false });
        try {
          await receiveNeoMessageDeliveryEvent(webhookDb, whatsappPolicy.routeKey, {
            status: "delivered", eventId: "receipt-before-ack", providerReference: "priced-whatsapp", idempotencyKey,
          }, adapters);
        } finally {
          await webhookDb.close();
        }
        return { status: "accepted", providerReference: "priced-whatsapp", costMinorUnits: 8 };
      },
    });
    const whatsapp = { ...message, channel: whatsappPolicy.channel };
    const priced = await enqueueNeoApplicationMessage(db, { ...whatsapp, occurrenceKey: "priced-whatsapp" });
    await enqueueNeoApplicationMessage(db, { ...whatsapp, occurrenceKey: "priced-whatsapp-2" });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "delivered" });
    assert.deepEqual(await db.queryOne("SELECT status, actual_minor_units FROM neo_application_messages WHERE id = $1", [priced.messageId]),
      { status: "delivered", actual_minor_units: 8 });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "suppressed" });
    assert.equal(laterSends, 1);

    await configureNeoMessageChannel(db, { ...whatsappPolicy, limit: 100 }, whatsappRoutes);
    await enqueueNeoApplicationMessage(db, { ...whatsapp, occurrenceKey: "withdraw-consent-before-dispatch" });
    const afterReservation = (run: () => Promise<unknown>) => {
      let first = true;
      return new Proxy(db, {
        get(target, key) {
          if (key === "transaction") return async <T>(work: (tx: AppDatabase) => Promise<T>) => {
            const value = await target.transaction(work);
            if (first) {
              first = false;
              await run();
            }
            return value;
          };
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const revoked = await runDurableWorkerOnce(db, { ...handlers, outbox: (command) => {
      const withRevocation = afterReservation(() => setNeoMessagePreference(db, { ...preferences, channel: "whatsapp", consented: false }));
      return dispatchNeoApplicationMessage(withRevocation, command, adapters);
    } });
    assert.deepEqual(revoked.outbox?.response, { outcome: "suppressed" });
    assert.equal(laterSends, 1);
    await setNeoMessagePreference(db, { ...preferences, channel: "whatsapp", consented: true });
    await enqueueNeoApplicationMessage(db, { ...whatsapp, occurrenceKey: "lease-expiry-before-dispatch" });
    await runDurableWorkerOnce(db, { ...handlers, outbox: (command) => {
      const withTakeover = afterReservation(async () => {
        await db.execute("UPDATE outbox_commands SET lease_expires_at = $2 WHERE id = $1", [command.id, "2000-01-01T00:00:00.000Z"]);
        assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, "reconciling");
      });
      return dispatchNeoApplicationMessage(withTakeover, command, adapters);
    } });
    assert.equal(laterSends, 1);

    const email = { ...message, channel: "email" as const };
    const savedEmailAdapter = adapters.get(emailPolicy.routeKey)!;
    adapters.set(emailPolicy.routeKey, {
      ...savedEmailAdapter, verifyDeliveryEvent: undefined,
    } as unknown as NeoApplicationMessageAdapter);
    await enqueueNeoApplicationMessage(db, { ...email, occurrenceKey: "no-receipt-verifier" });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "suppressed" });
    const sendsBefore = attempts.email;
    adapters.set(emailPolicy.routeKey, {
      ...savedEmailAdapter, receiptCorrelation: undefined,
    } as unknown as NeoApplicationMessageAdapter);
    await enqueueNeoApplicationMessage(db, { ...email, occurrenceKey: "reference-only-receipts" });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "suppressed" });
    assert.equal(attempts.email, sendsBefore);
    adapters.set(emailPolicy.routeKey, savedEmailAdapter);

    await enqueueNeoApplicationMessage(db, { ...email, occurrenceKey: "db-write-fails-after-acceptance" });
    await db.execute(`CREATE FUNCTION reject_test_message_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'accepted' THEN RAISE EXCEPTION 'Synthetic result persistence failed'; END IF;
        RETURN NEW;
      END;
    $$`);
    await db.execute(`CREATE TRIGGER test_message_acceptance_failure BEFORE UPDATE ON neo_application_messages
      FOR EACH ROW EXECUTE FUNCTION reject_test_message_acceptance()`);
    const awaitingReceipt = (await runDurableWorkerOnce(db, handlers)).outbox!;
    assert.equal(awaitingReceipt.status, "reconciling");
    await db.execute("DROP TRIGGER test_message_acceptance_failure ON neo_application_messages");
    await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, {
      signature: "synthetic-email", eventId: "failed-after-persistence-error", status: "failed",
      idempotencyKey: awaitingReceipt.idempotencyKey,
    }, adapters);
    const failed = await getOutboxCommand(db, awaitingReceipt.id);
    assert.equal(failed.status, "dead_letter");
    assert.equal(failed.reconciliationStatus, "failed");
    assert.deepEqual(await db.queryOne("SELECT status FROM neo_application_messages WHERE outbox_id = $1", [failed.id]), { status: "failed" });
    await assert.rejects(resolveOutboxReconciliation(db, failed.id, {
      outcome: "succeeded", providerReference: `test-email-${failed.idempotencyKey}`,
      note: "Fixture without verified delivery", actor: { actorType: "admin", actorId: owner.id },
    }), /without matching local/);
    const lateDelivery = {
      signature: "synthetic-email", eventId: "delivery-after-failure", status: "delivered", idempotencyKey: failed.idempotencyKey,
    };
    await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, lateDelivery, adapters);
    assert.equal((await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, lateDelivery, adapters)).duplicate, true);
    const recovered = await getOutboxCommand(db, failed.id);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.reconciliationStatus, "succeeded");
    const trace = await readWorkspaceOperationTrace(db, { ...actor, traceId: failed.traceId });
    assert.equal(trace?.traceId, recovered.traceId);
    assert.deepEqual(trace?.stages.filter(({ kind }) => kind === "provider_result").map(({ status }) => status).sort(),
      ["delivered", "failed"]);
    assert.doesNotMatch(JSON.stringify(trace), /synthetic-email|failed-after-persistence-error|delivery-after-failure|test-email-/);
    const audits = await db.query<{ before_snapshot: string; after_snapshot: string }>(
      "SELECT before_snapshot, after_snapshot FROM audit_logs WHERE entity_id = $1 AND action LIKE 'outbox.reconciliation_%'", [failed.id],
    );
    assert.equal(audits.length, 2);
    for (const row of audits) {
      for (const snapshot of [row.before_snapshot, row.after_snapshot]) {
        assert.deepEqual(Object.keys(JSON.parse(snapshot)).sort(), ["reconciliationStatus", "status"]);
      }
    }
    assert.deepEqual(await db.queryOne("SELECT status FROM neo_application_messages WHERE outbox_id = $1", [failed.id]), { status: "delivered" });
    assert.deepEqual(await db.query(
      `SELECT receipt.status FROM neo_application_message_delivery_events receipt
       JOIN neo_application_messages message ON message.id = receipt.message_id
       WHERE message.outbox_id = $1 ORDER BY receipt.provider_event_id`, [failed.id],
    ), [{ status: "delivered" }, { status: "failed" }]);

    await enqueueNeoApplicationMessage(db, { ...email, occurrenceKey: "receipt-between-ambiguity-and-queue-settlement" });
    type DeliveredFixture = {
      status: "delivered"; eventId: string; providerReference: string; idempotencyKey: string; costMinorUnits?: number;
    };
    adapters.set(emailPolicy.routeKey, {
      ...savedEmailAdapter,
      send: async () => ({ status: "reconciling" }),
      verifyDeliveryEvent: async (event) => event as DeliveredFixture,
    });
    let arrived: DeliveredFixture | undefined;
    const settled = (await runDurableWorkerOnce(db, { ...handlers, outbox: async (command) => {
      try {
        return await dispatchNeoApplicationMessage(db, command, adapters);
      } catch (error) {
        assert.equal((await getOutboxCommand(db, command.id)).status, "processing");
        arrived = { status: "delivered", eventId: "during-settlement", providerReference: "settled-email", idempotencyKey: command.idempotencyKey };
        await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, arrived, adapters);
        throw error;
      }
    } })).outbox!;
    assert.equal(settled.status, "completed");
    assert.equal(settled.reconciliationStatus, "succeeded");
    assert(arrived);
    assert.equal((await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, arrived, adapters)).duplicate, true);
    const evidence = { ...arrived, eventId: "later-price", costMinorUnits: 2 };
    await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, evidence, adapters);
    assert.deepEqual(await db.queryOne("SELECT status, actual_minor_units FROM neo_application_messages WHERE outbox_id = $1", [settled.id]),
      { status: "delivered", actual_minor_units: 2 });
    assert.deepEqual(await db.queryOne(
      "SELECT cost_minor_units FROM neo_application_message_delivery_events WHERE workspace_id = $1 AND provider_event_id = 'later-price'",
      [workspace.id],
    ), { cost_minor_units: 2 });

    adapters.set(emailPolicy.routeKey, {
      ...savedEmailAdapter,
      send: async ({ idempotencyKey }) => {
        const providerReference = `test-email-${idempotencyKey}`;
        const separateConnection = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema, dropSchemaOnClose: false });
        try {
          await assert.rejects(receiveNeoMessageDeliveryEvent(separateConnection, emailPolicy.routeKey, {
            signature: "invalid", status: "failed", eventId: `failed-${idempotencyKey}`, idempotencyKey,
          }, adapters), /Invalid mock signature/);
          await receiveNeoMessageDeliveryEvent(separateConnection, emailPolicy.routeKey, {
            signature: "synthetic-email", status: "failed", eventId: `failed-${idempotencyKey}`, idempotencyKey,
          }, adapters);
        } finally {
          await separateConnection.close();
        }
        return { status: "accepted", providerReference, costMinorUnits: 2 };
      },
    });
    for (const when of ["before-settlement", "after-settlement"] as const) {
      await enqueueNeoApplicationMessage(db, { ...email, occurrenceKey: `early-failure-${when}` });
      const deliver = async (idempotencyKey: string) => {
        const receipt = { status: "delivered", eventId: `delivered-${idempotencyKey}`, idempotencyKey };
        await assert.rejects(receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, { ...receipt, signature: "invalid" }, adapters),
          /Invalid mock signature/);
        return await receiveNeoMessageDeliveryEvent(db, emailPolicy.routeKey, { ...receipt, signature: "synthetic-email" }, adapters);
      };
      const result = (await runDurableWorkerOnce(db, { ...handlers, outbox: async (command) => {
        try {
          return await dispatchNeoApplicationMessage(db, command, adapters);
        } catch (error) {
          if (when === "before-settlement") await deliver(command.idempotencyKey);
          throw error;
        }
      } })).outbox!;
      assert.equal(result.status, when === "before-settlement" ? "completed" : "dead_letter");
      assert.equal(result.reconciliationStatus, "none");
      if (when === "after-settlement") await deliver(result.idempotencyKey);
      assert.equal((await getOutboxCommand(db, result.id)).status, "completed");
      assert.deepEqual(await db.queryOne("SELECT status FROM neo_application_messages WHERE outbox_id = $1", [result.id]), { status: "delivered" });
    }
  } finally {
    await db.close();
  }
});

test("scheduled actions and document reminders send through the same consented queue and recheck the source", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348015800003", name: "Admissions Lead", roles: ["merchant_owner"] });
    const applicant = await createUser(db, { phoneNumber: "+2348015800004", name: "Academy Applicant", roles: ["buyer"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Admissions", environment: "test" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.records[0]!.fields.push({
      key: "school_letter", label: "School letter", type: "file_upload", required: true,
      allowedMimeTypes: ["application/pdf"], visibleWhen: { field: "programme", op: "equals", value: "junior" },
    });
    definition.forms[0]!.sections[0]!.fields.push("school_letter");
    definition.capacity.participantLimits = [{ key: "student_participants", recordKey: "student", minPerRecord: 0, maxPerRecord: 12 }];
    definition.scheduledActions = [
      { key: "submission_notice", trigger: { type: "after_submission", offsetDays: 0 },
        action: { type: "notify", capability: "notifications" } },
      { key: "rejection_notice", trigger: { type: "on_stage", stageKey: "rejected", offsetDays: 0 },
        action: { type: "notify", capability: "notifications" } },
    ];
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "admissions", name: "Admissions", definition });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const versionId = published.version.id;
    await sealNeoDocumentPolicy(db, { ...actor, versionId, rules: [
      { recordKey: "student", fieldKey: "school_letter", validityDays: 90, retentionDays: 120 },
    ] });
    const instance = await createProgrammeInstance(db, { ...application, key: "spring", name: "Spring intake" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const channel = "in_app";
    const routeKey = "in_app_admissions";
    await configureNeoMessageChannel(db, { ...actor, channel, routeKey, enabled: true, currency: "NGN", estimate: 0, limit: 0 },
      new Map([[routeKey, { workspaceId: workspace.id, channel }]]));
    for (const [purpose, body] of [
      ["submission_notice", "We received your application for {{programme_name}}."],
      ["rejection_notice", "Your application for {{programme_name}} was declined."],
      ["document_missing", "Your checklist for {{programme_name}} has a missing document."],
    ]) {
      await approveNeoMessageTemplate(db, { ...actor, versionId, channel, purpose, capabilityKey: "notifications", body });
      await setNeoMessagePreference(db, { workspaceId: workspace.id, actorUserId: applicant.id, channel, purpose, consented: true });
    }
    const bindJunior = async () => {
      const submission = await createProgrammeSubmission(db, { ...programme, kind: "application", answers: { programme: "junior" } });
      const scope = { ...programme, submissionId: submission.id };
      await inviteNeoMessageRecipient(db, { ...scope, recipientUserId: applicant.id });
      await bindNeoMessageRecipient(db, { ...scope, actorUserId: applicant.id });
      await openNeoDocumentRequest(db, owner.id, scope);
      return scope;
    };
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Other Admissions", environment: "test" });
    const other = { ...actor, workspaceId: otherWorkspace.id };
    const otherDraft = await createNeoApplicationDraft(db, { ...other, key: "other", name: "Other Admissions", definition });
    const otherApplication = { ...other, definitionId: otherDraft.id };
    const otherPreview = await previewNeoApplicationDefinition(db, otherApplication);
    const otherPublished = await publishNeoApplicationDefinition(db, { ...otherApplication, expectedDigest: otherPreview.digestSha256 });
    await sealNeoDocumentPolicy(db, { ...other, versionId: otherPublished.version.id, rules: [
      { recordKey: "student", fieldKey: "school_letter", validityDays: 90, retentionDays: 120 },
    ] });
    const otherInstance = await createProgrammeInstance(db, { ...otherApplication, key: "autumn", name: "Autumn intake" });
    const unsupportedScope = { ...other, instanceId: otherInstance.id };
    await transitionProgrammeInstanceStatus(db, { ...unsupportedScope, to: "open" });
    const parent = await createProgrammeSubmission(db, { ...unsupportedScope, kind: "application", answers: { programme: "senior" } });
    for (let index = 0; index < 10; index += 1) {
      const participant = await createProgrammeSubmission(db, {
        ...unsupportedScope, kind: "participant", parentSubmissionId: parent.id, answers: { programme: "junior" },
      });
      await openNeoDocumentRequest(db, owner.id, { ...unsupportedScope, submissionId: participant.id });
    }
    const unsupported = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM neo_document_reminders WHERE workspace_id = $1 AND handed_off_at IS NULL", [otherWorkspace.id],
    );
    assert.equal(unsupported?.count, 10);
    const scheduled = await bindJunior();
    const canBecomeStale = await bindJunior();
    await transitionProgrammeSubmissionStatus(db, {
      ...actor, submissionId: scheduled.submissionId, to: "submitted",
    });
    const sweepAt = Date.now();
    const sweep = (elapsed = 0) => sweepNeoDocumentMessages(db, { now: new Date(sweepAt + elapsed).toISOString(), limit: 5 });
    const counts = await Promise.all([sweep(), sweep()]);
    assert.equal(counts[0]! + counts[1]!, 2);
    for (const elapsed of [30_000, 60_000, 90_000]) assert.equal(await sweep(elapsed), 0);
    const untouched = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM neo_document_reminders
       WHERE workspace_id = $1 AND handed_off_at IS NULL AND next_check_at IS NULL`, [otherWorkspace.id],
    );
    assert.equal(untouched?.count, 10);
    await updateProgrammeSubmissionDraft(db, { ...actor, submissionId: canBecomeStale.submissionId, answers: { programme: "senior" } });
    const handlers = {
      inbox: () => undefined,
      outbox: (command: Parameters<typeof dispatchNeoApplicationMessage>[1]) =>
        dispatchNeoApplicationMessage(db, command, undefined, undefined, isNeoProgrammeMessageSourceEligible),
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction, handoff: handoffNeoScheduledMessage,
      }),
    };
    for (let work = 0; work < 4; work += 1) {
      assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, "completed");
    }
    assert.equal((await runDurableWorkerOnce(db, handlers)).outbox, undefined);
    const schedule = await db.queryOne<{ trace_id: string }>(
      `SELECT command.trace_id FROM neo_scheduled_actions action
       JOIN outbox_commands command ON command.tenant_id = action.workspace_id AND command.id = action.outbox_id
       WHERE action.workspace_id = $1 AND action.submission_id = $2 AND action.rule_key = 'submission_notice'`,
      [workspace.id, scheduled.submissionId],
    );
    assert.ok(schedule);
    const trace = await readWorkspaceOperationTrace(db, { ...actor, traceId: schedule.trace_id });
    assert.deepEqual(trace?.stages.filter(({ status }) => status === "completed").map(({ capability }) => capability).sort(),
      ["messaging", "schedule"]);
    assert.deepEqual(
      (await listNeoInAppMessages(db, { workspaceId: workspace.id, actorUserId: applicant.id })).map((message) => message.rendered_body).sort(),
      ["We received your application for Spring intake.", "Your checklist for Spring intake has a missing document."],
    );
    assert.deepEqual(await db.queryOne(
      "SELECT status FROM neo_application_messages WHERE submission_id = $1 AND source_kind = 'document_reminder'", [canBecomeStale.submissionId],
    ), { status: "suppressed" });
    for (const to of ["under_review", "rejected"] as const) {
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: scheduled.submissionId, to });
    }
    for (let work = 0; work < 2; work += 1) {
      assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, "completed");
    }
    const rejection = (await listNeoInAppMessages(db, { workspaceId: workspace.id, actorUserId: applicant.id }))
      .find((message) => message.rendered_body?.includes("declined"));
    assert.equal(rejection?.rendered_body, "Your application for Spring intake was declined.");

    const pending = await bindJunior();
    const documentPreference = { workspaceId: workspace.id, actorUserId: applicant.id, channel: "in_app" as const, purpose: "document_missing" };
    await setNeoMessagePreference(db, { ...documentPreference, consented: false });
    const attemptedAt = Date.now();
    const sweepPending = (elapsed: number) =>
      sweepNeoDocumentMessages(db, { now: new Date(attemptedAt + elapsed).toISOString(), limit: 5 });
    assert.equal(await sweepPending(0), 0);
    await setNeoMessagePreference(db, { ...documentPreference, consented: true });
    assert.equal(await sweepPending(30_000), 0);
    assert.equal(await sweepPending(60_000), 1);
    assert.equal(await sweepPending(90_000), 0);
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "delivered" });
    assert.deepEqual(await db.queryOne(
      "SELECT status FROM neo_application_messages WHERE submission_id = $1 AND source_kind = 'document_reminder'", [pending.submissionId],
    ), { status: "delivered" });

    // A scheduled action is billable only when a recipient can actually be queued.
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('notice-v1', 'notice', 1, 'Notice', '{"automation_runs":2}')`);
    const billing = createNeoWorkspaceBilling(db);
    await confirmTestBillingChange(billing, { ...actor, operationId: "activate", transition: {
      kind: "activate", planVersionId: "notice-v1",
      period: { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() },
    } });
    const submit = async (instanceId: string, bind = true) => {
      const row = await createProgrammeSubmission(db, { ...actor, instanceId, kind: "application", answers: { programme: "senior" } });
      const scope = { ...actor, instanceId, submissionId: row.id };
      if (bind) {
        await inviteNeoMessageRecipient(db, { ...scope, recipientUserId: applicant.id });
        await bindNeoMessageRecipient(db, { ...scope, actorUserId: applicant.id });
      }
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: row.id, to: "submitted" });
    };
    await submit(instance.id, false);
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "delivery_unavailable" });
    assert.deepEqual((await billing.readStatement(workspace.id, owner.id))?.usage, [
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);
    await submit(instance.id);
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "handed_off" });

    const summer = await createProgrammeInstance(db, { ...application, key: "summer", name: "Summer intake" });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: summer.id, to: "open" });
    await submit(summer.id);
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    const peer = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema, dropSchemaOnClose: false });
    try {
      // Hold the channel during Spring delivery while Summer waits to hand off on another connection.
      let handoff: ReturnType<typeof runDurableWorkerOnce> | undefined;
      const delivery = await runDurableWorkerOnce(db, { ...handlers, outbox: command => db.transaction(async tx => {
        await tx.queryOne("SELECT channel FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = 'in_app' FOR UPDATE", [workspace.id]);
        handoff = runDurableWorkerOnce(peer, handlers, { workerId: "summer" });
        const until = Date.now() + 5000;
        while (!await tx.queryOne("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))")) {
          if (Date.now() > until) throw new Error("Summer worker did not reach channel lock");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return dispatchNeoApplicationMessage(tx, command, undefined, undefined, isNeoProgrammeMessageSourceEligible);
      }) });
      assert.ok(handoff);
      assert.deepEqual((await handoff).outbox?.response, { outcome: "handed_off" });
      assert.deepEqual(delivery.outbox?.response, { outcome: "delivered" }, JSON.stringify(delivery.outbox));
    } finally {
      await peer.close();
    }
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "delivered" });
    await submit(instance.id);
    assert.deepEqual((await runDurableWorkerOnce(db, handlers)).outbox?.response, { outcome: "billing_limit_reached" });
    assert.equal((await runDurableWorkerOnce(db, handlers)).outbox, undefined);
    assert.deepEqual((await billing.readStatement(workspace.id, owner.id))?.usage, [
      { metric: "automation_runs", units: "2", evidenceCount: 2 },
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);
  } finally {
    await db.close();
  }
});
