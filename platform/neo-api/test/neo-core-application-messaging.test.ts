import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, dispatchNeoApplicationMessage,
  enqueueNeoApplicationMessage, handoffNeoApplicationMessages, inviteNeoMessageRecipient, listNeoApplicationMessageHistory, listNeoInAppMessages, receiveNeoMessageDeliveryEvent,
  setNeoMessageHandover, setNeoMessagePreference, type NeoApplicationMessageAdapter,
} from "../src/neo-core/application-messaging";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import { createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";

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

    const attempts = { whatsapp: 0, email: 0, sms: 0 };
    for (const channel of ["whatsapp", "email", "sms"] as const) {
      const routeKey = `sandbox_${channel}`;
      await configureNeoMessageChannel(db, { ...configure, channel, routeKey }, new Map([[routeKey, { workspaceId: workspace.id, channel }]]));
      await approveNeoMessageTemplate(db, { ...template, channel });
      await setNeoMessagePreference(db, { ...preferences, channel, consented: true });
      adapters.set(routeKey, {
        workspaceId: workspace.id, channel, maximumCostMinorUnits: 10,
        send: async (outbound) => {
          attempts[channel] += 1;
          assert.equal(outbound.recipientUserId, recipient.id);
          assert.equal(outbound.body, "Registration for Spring Intake.");
          if (channel === "sms") throw new Error("Synthetic acknowledgement lost.");
          if (channel === "email" && attempts.email === 1) return { status: "retry" };
          return { status: "accepted", providerReference: `test-${channel}-${outbound.idempotencyKey}`, costMinorUnits: 4 };
        },
        verifyDeliveryEvent: async (payload) => {
          const delivery = payload as { signature: string; status: "delivered" | "failed"; eventId: string; idempotencyKey?: string };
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
      assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, routeKey, delivered, adapters), { messageId: queued.messageId, duplicate: false });
      assert.equal((await getOutboxCommand(db, processed!.id)).status, "completed");
      assert.deepEqual(await receiveNeoMessageDeliveryEvent(db, routeKey, delivered, adapters), { messageId: queued.messageId, duplicate: true });
      await receiveNeoMessageDeliveryEvent(db, routeKey, { ...delivered, eventId: "later-failure", status: "failed" }, adapters);
      assert.deepEqual(await db.queryOne("SELECT status FROM neo_application_messages WHERE id = $1", [queued.messageId]), { status: "delivered" });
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
