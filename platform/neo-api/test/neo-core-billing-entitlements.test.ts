import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser } from "../src/commerce/commerce";
import { webResponseForRequest } from "../src/entry/web";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { createPublicNeoFormDraft, recoverNeoFormDraft, savePublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { closeNeoProgrammeFromScheduledAction, createProgrammeInstance, getProgrammeInstance, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { purgeExpiredNeoDocuments } from "../src/neo-core/document-collection";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory, type ChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { seedPublicDocumentRegistration, syntheticPdf } from "./neo-core-public-document-fixture";

const env = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1",
  AUTH_SESSION_SECRET: "synthetic-billing-registration-secret",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
} as const;

async function createWorkspace(db: AppDatabase, phoneNumber: string) {
  const owner = await createUser(db, { phoneNumber, name: "Admissions Lead", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Training Academy", environment: "test" });
  return { workspaceId: workspace.id, actorUserId: owner.id };
}

async function activatePlan(db: AppDatabase, actor: Awaited<ReturnType<typeof createWorkspace>>) {
  await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits) VALUES
    ('starter-v1', 'starter', 1, 'Starter', '{"automation_runs":1, "messages":1}'),
    ('starter-v2', 'starter', 2, 'Starter', '{"automation_runs":2, "messages":2}')`);
  const billing = createNeoWorkspaceBilling(db);
  await confirmTestBillingChange(billing, { ...actor, operationId: "activate", transition: {
    kind: "activate", planVersionId: "starter-v1",
    period: { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() },
  } });
  return billing;
}

test("public uploads race for the last bytes, replay adopted reservations, and isolate cleanup retries", async () => {
  const db = openTestDatabase();
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const fixture = await seedPublicDocumentRegistration(db);
    const { actor } = fixture;
    const isolated = await seedPublicDocumentRegistration(db, "+2348014700166");
    const blobs = new Map<string, Buffer>();
    let removable = false;
    let writable = true;
    let inspections = 0;
    const uploadStorage = {
      async get(key: string) {
        const blob = blobs.get(key);
        if (!blob) throw Object.assign(new Error("Missing fixture blob"), { code: "ENOENT" });
        return blob;
      },
      async put(key: string, file: { data: Buffer }) {
        if (!writable) throw new Error("Fixture store outage");
        blobs.set(key, file.data);
      },
      async remove(key: string) {
        if (!removable) throw new Error("Fixture cleanup outage");
        blobs.delete(key);
      },
    };
    async function prepareUpload({ actor, programme, join } = fixture, connection = db) {
      const link = new URL(await join(true), env.APP_URL);
      const draft = await createPublicNeoFormDraft(db, {
        ...programme, pageKey: "enrolment", formKey: "student_registration", token: link.searchParams.get("token")!,
        operationKey: randomUUID(), secret: env.AUTH_SESSION_SECRET,
      });
      const path = `/register/${actor.workspaceId}/${programme.instanceId}/draft/${draft.submissionId}`;
      const resume = await webResponseForRequest(db, env, "GET", `${path}/resume?${new URLSearchParams({
        form: draft.formToken, status: draft.statusToken,
      })}`);
      const cookie = resume?.headers?.["Set-Cookie"]?.split(";")[0];
      assert.ok(cookie);
      const form = new FormData();
      form.set("field", "school_letter");
      form.set("uploadOperation", randomUUID());
      form.set("document", new Blob([new Uint8Array(syntheticPdf)], { type: "application/pdf" }), "school-letter.pdf");
      form.set("csrf", createHmac("sha256", env.AUTH_SESSION_SECRET)
        .update(JSON.stringify(["neo-portal-csrf", `${path}/upload`, cookie.slice(cookie.indexOf("=") + 1)])).digest("base64url"));
      const request = new Request(new URL(`${path}/upload`, env.APP_URL), { method: "POST", body: form });
      const body = Buffer.from(await request.arrayBuffer());
      return () => webResponseForRequest(connection, env, "POST", `${path}/upload`, body, {
        cookie, contentType: request.headers.get("content-type")!, uploadStorage,
        async inspectNeoDocument() { inspections++; return "accepted"; },
      });
    }
    const first = await prepareUpload();
    writable = false;
    await assert.rejects(first(), /Fixture store outage/);
    assert.equal(blobs.size, 0);
    const now = new Date();
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('storage-v1', 'storage', 1, 'Storage fixture', $1)`, [JSON.stringify({ storage_bytes: syntheticPdf.length })]);
    const billing = createNeoWorkspaceBilling(db);
    await confirmTestBillingChange(billing, { ...actor, operationId: "start-storage", transition: {
      kind: "activate", planVersionId: "storage-v1", period: {
        startsAt: new Date(now.getTime() - 60_000).toISOString(), endsAt: new Date(now.getTime() + 3_600_000).toISOString(),
      },
    } });
    assert.equal((await billing.check(actor.workspaceId, "storage_bytes")).used, syntheticPdf.length);
    writable = true;
    assert.equal((await first())?.status, 303);
    assert.equal((await first())?.status, 303);
    const second = await prepareUpload();
    const denied = await second();
    assert.equal(denied?.status, 409);
    assert.match(String(denied.body), /Contact the programme organiser to upload your document/);
    assert.equal(inspections, 3);
    assert.equal(blobs.size, 1);
    const cutoff = new Date(now.getTime() + 1_000);
    await db.execute("UPDATE neo_document_revisions SET retain_until = $1, valid_until = $1 WHERE workspace_id = $2 AND capacity_reserved",
      [now.toISOString(), actor.workspaceId]);
    assert.deepEqual(await purgeExpiredNeoDocuments(db, uploadStorage, { ...actor, now: cutoff.toISOString() }), { removed: 0, retry: 1 });
    assert.equal((await billing.check(actor.workspaceId, "storage_bytes")).used, syntheticPdf.length);
    assert.equal((await second())?.status, 409);
    removable = true;
    const other = await prepareUpload(isolated);
    assert.equal((await other())?.status, 303);
    await db.execute("UPDATE neo_document_revisions SET retain_until = $1, valid_until = $1 WHERE workspace_id = $2",
      [cutoff.toISOString(), isolated.actor.workspaceId]);
    await db.execute(`CREATE FUNCTION reject_fixture_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.source = 'neo_document_purge' THEN RAISE EXCEPTION 'Fixture ledger outage'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER reject_fixture_release BEFORE INSERT ON neo_billing_usage_events FOR EACH ROW EXECUTE FUNCTION reject_fixture_release()`);
    const later = new Date(cutoff.getTime() + 120_000).toISOString();
    const observed: string[] = [];
    assert.deepEqual(await purgeExpiredNeoDocuments(db, uploadStorage, { now: later, onRetry: (error) => {
      observed.push((error as Error).message);
    } }), { removed: 1, retry: 1 });
    assert.match(observed.join(), /Fixture ledger outage/);
    assert.equal(blobs.size, 0);
    assert.equal((await billing.check(actor.workspaceId, "storage_bytes")).used, syntheticPdf.length);
    await db.execute("DROP TRIGGER reject_fixture_release ON neo_billing_usage_events");
    assert.deepEqual(await purgeExpiredNeoDocuments(db, uploadStorage, { ...actor, now: later }), { removed: 0, retry: 0 });
    const retryAt = new Date(Date.parse(later) + 120_000).toISOString();
    assert.deepEqual(await purgeExpiredNeoDocuments(db, uploadStorage, { ...actor, now: retryAt }), { removed: 1, retry: 0 });
    assert.equal((await billing.check(actor.workspaceId, "storage_bytes")).used, 0);
    const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const third = await prepareUpload(fixture, peer);
    const raced = await Promise.all([second(), third()]);
    assert.deepEqual(raced.map((response) => response?.status).sort(), [303, 409]);
    assert.equal((await billing.check(actor.workspaceId, "storage_bytes")).used, syntheticPdf.length);
    const replay = raced[0]?.status === 303 ? second : third;
    assert.equal((await replay())?.status, 303);
    assert.equal(blobs.size, 1);
    const usage = (await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage;
    assert.deepEqual(usage?.find(({ metric }) => metric === "storage_bytes"), {
      metric: "storage_bytes", units: String(syntheticPdf.length), evidenceCount: 3,
    });
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("web registration and the scheduled worker share the limit for real automation runs", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const actor = await createWorkspace(db, "+2348016600011");
    const billing = await activatePlan(db, actor);
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.workflow.approvals = [{ recordKey: "student", steps: [
      { key: "owner_check", label: "Check registration", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1 },
    ] }];
    definition.scheduledActions = [{ key: "close", trigger: { type: "before_deadline" }, action: { type: "close_registration" } }];
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "academy", name: "Academy", definition });
    const programme = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, programme);
    await publishNeoApplicationDefinition(db, { ...programme, expectedDigest: preview.digestSha256 });
    const closesAt = new Date(Date.now() + 120_000).toISOString();
    const firstInstance = await createProgrammeInstance(db, { ...programme, key: "first", name: "First intake" });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: firstInstance.id, to: "open", closesAt });

    async function preparedRegistration(index: number) {
      const instanceId = firstInstance.id;
      const base = `/register/${actor.workspaceId}/${instanceId}`;
      const link = await issueNeoPublicAccessToken(db, {
        ...actor, scopeType: "programme", scopeRef: instanceId, capabilities: ["form.submit"],
        expiresAt: new Date(Date.now() + 90_000).toISOString(),
      });
      const form = await createPublicNeoFormDraft(db, {
        workspaceId: actor.workspaceId, instanceId, pageKey: "enrolment", formKey: "student_registration",
        token: link.token, operationKey: randomUUID(), secret: env.AUTH_SESSION_SECRET,
      });
      const ref = { workspaceId: actor.workspaceId, instanceId, submissionId: form.submissionId, token: form.formToken };
      await savePublicNeoFormDraft(db, { ...ref, expectedRevision: 1, answers: { student_details: {
        student_name: "Ada Bello", guardian_phone: `+234801660010${index}`, student_identifier: `NEO-ACAD-00010${index}`, programme: "senior",
      } } });
      const path = `${base}/draft/${form.submissionId}`;
      const cookie = (await webResponseForRequest(db, env, "GET", `${path}/resume?${new URLSearchParams({
        form: form.formToken, status: form.statusToken,
      })}`))?.headers?.["Set-Cookie"]?.split(";")[0];
      assert.ok(cookie);
      const response = await webResponseForRequest(db, env, "GET", path, undefined, { cookie });
      assert.equal(response?.status, 200);
      const html = String(response?.body);
      const field = (name: string) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? assert.fail(name);
      const body = new URLSearchParams({ csrf: field("csrf"), revision: field("revision"), action: "submit" }).toString();
      return { ref, submit: () => webResponseForRequest(db, env, "POST", path, body, { cookie, contentType: "application/x-www-form-urlencoded" }) };
    }

    const first = await preparedRegistration(1);
    assert.equal((await first.submit())?.status, 303);
    assert.equal((await first.submit())?.status, 303);
    const second = await preparedRegistration(2);
    const denied = await second.submit();
    assert.equal(denied?.status, 409);
    assert.match(String(denied.body), /Contact the programme organiser/);
    assert.equal((await recoverNeoFormDraft(db, second.ref)).status, "draft");
    assert.deepEqual((await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage, [
      { metric: "automation_runs", units: "1", evidenceCount: 1 },
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);

    let retryClosure = true;
    const handlers = {
      inbox: () => undefined, outbox: () => assert.fail("Expected a scheduled command."),
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        async closeProgramme(tx, input) {
          const closed = await closeNeoProgrammeFromScheduledAction(tx, input);
          if (closed && retryClosure) {
            retryClosure = false;
            throw new TransientProviderError("Synthetic retry after recording the closure");
          }
          return closed;
        },
      }),
    };
    const blocked = await runDurableWorkerOnce(db, handlers, { now: closesAt });
    assert.deepEqual(blocked.outbox?.response, { outcome: "billing_limit_reached" });
    assert.equal((await getProgrammeInstance(db, { ...actor, instanceId: firstInstance.id })).status, "open");

    await confirmTestBillingChange(billing, { ...actor, operationId: "raise-limit", transition: { kind: "change_plan", planVersionId: "starter-v2" } });
    const secondInstance = await createProgrammeInstance(db, { ...programme, key: "second", name: "Second intake" });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: secondInstance.id, to: "open", closesAt });
    const failed = await runDurableWorkerOnce(db, handlers, { now: closesAt });
    assert.equal(failed.outbox?.status, "retry");
    assert.equal((await getProgrammeInstance(db, { ...actor, instanceId: secondInstance.id })).status, "open");
    assert.deepEqual((await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage, [
      { metric: "automation_runs", units: "1", evidenceCount: 1 },
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);
    const retryAt = failed.outbox.nextAttemptAt;
    const completed = await runDurableWorkerOnce(db, handlers, { now: retryAt });
    assert.deepEqual(completed.outbox?.response, { outcome: "registration_closed" });
    assert.equal((await getProgrammeInstance(db, { ...actor, instanceId: secondInstance.id })).status, "closed");
    assert.equal((await runDurableWorkerOnce(db, handlers, { now: retryAt })).outbox, undefined);
    assert.deepEqual((await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage, [
      { metric: "automation_runs", units: "2", evidenceCount: 2 },
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);
  } finally {
    await db.close();
  }
});

test("a verified WhatsApp route meters a message once across meter and provider retries and preserves direct delivery without a plan", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const actor = await createWorkspace(db, "+2348016600021");
    const legacy = await createWorkspace(db, "+2348016600022");
    const billing = await activatePlan(db, actor);
    function route(tenantId: string, suffix: string): ChannelRoute {
      return {
        schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: `commerce-${suffix}`,
        channel: "whatsapp", provider: "mock", accountId: "mock-waba", addressId: `mock-phone-${suffix}`,
        tenantId, domain: "commerce", environment: "test",
        eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1",
        operationalProfile: { displayAddress: `+234801660020${suffix}`, credentialProfileId: "test-credentials",
          credentialVersion: "test-v1", featureProfileId: "test-features", templateProfileId: "test-templates",
          flowProfileId: "test-flows", evidenceProfileId: "test-evidence" },
        enabled: true,
      };
    }
    const meteredRoute = route(actor.workspaceId, "1");
    const legacyRoute = route(legacy.workspaceId, "2");
    const channelRoutes = createChannelRouteDirectory(meteredRoute, legacyRoute);
    const deliveries: Array<string | undefined> = [];
    const provider = { ...mockWhatsAppProvider, sendMessage(message: Parameters<typeof mockWhatsAppProvider.sendMessage>[0]) {
      deliveries.push(message.commandContext?.commandId);
      if (deliveries.length === 1) throw new TransientProviderError("Synthetic retry");
      return mockWhatsAppProvider.sendMessage(message);
    } };
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
    });
    function receive(channel: ChannelRoute, index: number) {
      const rawBody = JSON.stringify({
        eventId: `billing-${index}`, providerMessageId: `wamid-billing-${index}`, fromPhoneNumber: `+234801660030${index}`,
        messageType: "text", body: "hello", channelAddress: { businessAccountId: channel.accountId, phoneNumberId: channel.addressId },
      });
      return receiveWhatsAppCallback(db, {
        provider, rawBody, signature: createMockWhatsAppSignature(rawBody), channelRoutes, environment: "test",
      });
    }
    assert.equal((await receive(meteredRoute, 1)).event.tenantId, actor.workspaceId);
    assert.equal((await receive(meteredRoute, 1)).duplicate, true);
    await db.execute(`CREATE FUNCTION reject_billing_usage() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic deadlock' USING ERRCODE = '40P01'; END;
    $$`);
    await db.execute(`CREATE TRIGGER reject_billing_usage BEFORE INSERT ON neo_billing_usage_events
      FOR EACH ROW EXECUTE FUNCTION reject_billing_usage()`);
    const meterFailure = await runDurableWorkerOnce(db, handlers);
    assert.equal(meterFailure.outbox?.status, "retry");
    assert.equal(meterFailure.outbox?.errorType, "TransientProviderError");
    assert.deepEqual(deliveries, []);
    assert.deepEqual(await db.query("SELECT operation_id FROM neo_billing_usage_events WHERE metric = 'messages'"), []);

    await db.execute("DROP TRIGGER reject_billing_usage ON neo_billing_usage_events");
    const failed = await runDurableWorkerOnce(db, handlers, { now: meterFailure.outbox.nextAttemptAt });
    assert.equal(failed.outbox?.status, "retry");
    assert.ok(failed.outbox?.id);
    assert.equal(failed.outbox.id, meterFailure.outbox.id);
    const retry = await runDurableWorkerOnce(db, handlers, { now: failed.outbox.nextAttemptAt });
    assert.equal(retry.outbox?.status, "completed");
    assert.deepEqual(deliveries, [failed.outbox.id, failed.outbox.id]);
    assert.deepEqual((await billing.readStatement(actor.workspaceId, actor.actorUserId))?.usage, [
      { metric: "messages", units: "1", evidenceCount: 1 },
      { metric: "team_seats", units: "1", evidenceCount: 1 },
    ]);

    await receive(meteredRoute, 2);
    const denied = await runDurableWorkerOnce(db, handlers);
    assert.equal(denied.outbox?.status, "dead_letter");
    assert.equal(denied.outbox?.errorType, "NeoBillingEntitlementError");
    assert.equal(deliveries.length, 2);
    await receive(legacyRoute, 3);
    const grandfathered = await runDurableWorkerOnce(db, handlers);
    assert.equal(grandfathered.inbox?.status, "completed");
    assert.equal(grandfathered.outbox, undefined);
    assert.deepEqual(deliveries, [failed.outbox.id, failed.outbox.id, undefined]);
    assert.equal(await billing.readStatement(legacy.workspaceId, legacy.actorUserId), undefined);
    assert.deepEqual(await db.query("SELECT workspace_id, operation_id FROM neo_billing_usage_events WHERE metric = 'messages'"), [
      { workspace_id: actor.workspaceId, operation_id: failed.outbox.id },
    ]);
  } finally {
    await db.close();
  }
});
